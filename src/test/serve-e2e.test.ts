import * as assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { readServeInfo } from "../core/serve/protocol";
import { cacheDirFor } from "../core/util";
import { dotnetOrNull } from "./deltas-helper";

/**
 * `impact serve` end to end with real builds, warm testhosts and hot
 * patches, through the real CLI (`node out/cli.js`) on the small scaffold
 * fixture: the daemon's answers are byte-identical to in-process runs, a
 * run made by another impact process is noticed (no stale green), a client
 * killed mid-run releases the shadow lock, and SIGTERM leaves no testhost,
 * vstest.console or delta service behind.
 */

const CLI = path.join(__dirname, "..", "cli.js");
const SCAFFOLD = path.join(__dirname, "..", "..", "bench", "scaffold.mjs");

function cli(root: string, args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", env: process.env, timeout: 10 * 60_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function descendantsOf(pid: number): number[] {
  if (process.platform !== "linux") return [];
  const kids = new Map<number, number[]>();
  for (const e of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const st = fs.readFileSync(`/proc/${e}/stat`, "utf8");
      const ppid = Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]);
      if (!kids.has(ppid)) kids.set(ppid, []);
      kids.get(ppid)!.push(Number(e));
    } catch {
      /* gone */
    }
  }
  const out: number[] = [];
  const q = [pid];
  while (q.length) for (const c of kids.get(q.shift()!) ?? []) out.push(c), q.push(c);
  return out;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("impact serve end to end: identical results, foreign runs noticed, clean exits", { timeout: 15 * 60_000 }, async () => {
  if (!dotnetOrNull()) return;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-serve-e2e-")));
  const support = path.join(root, "src", "Core", "Support.cs");
  let daemonPid = 0;
  try {
    execFileSync(process.execPath, [SCAFFOLD, root, "small"], { stdio: "ignore" });
    assert.equal(cli(root, ["build-map"]).code, 0);
    const original = fs.readFileSync(support, "utf8");
    const edit = (n: number, boom = false) =>
      fs.writeFileSync(
        support,
        original.replace(/int n = x \+ \d+;/, `int n = x + ${n};${boom ? ' if (x > 0) throw new System.Exception("boom");' : ""}`)
      );
    const run = (...extra: string[]) => cli(root, ["run", "src/Core/Support.cs", ...extra]);

    // Daemon up (detached, returns when ready).
    const det = cli(root, ["serve", "--detach"]);
    assert.equal(det.code, 0, det.stderr);
    daemonPid = readServeInfo(root)!.pid;

    edit(2);
    const first = run();
    assert.equal(first.code, 0, first.stderr);
    edit(3);
    assert.equal(run().code, 0); // first emit (warm-up)
    edit(4);
    const hot = run();
    assert.equal(hot.code, 0);
    const log = () => fs.readFileSync(path.join(cacheDirFor(root), "serve.log"), "utf8");
    assert.match(log().trim().split("\n").filter((l) => l.includes("timing:")).pop()!, /fastpath=hit/);

    // Identical JSON report and exit code, daemon vs in-process, passing and
    // failing. Only the run's duration and the diagnostic fastPath differ.
    const report = (r: { stdout: string }) => {
      const j = JSON.parse(r.stdout);
      delete j.summary.durationMs;
      delete j.fastPath;
      return j;
    };
    edit(41);
    const greenDaemon = run("--format", "json");
    const greenInproc = run("--format", "json", "--no-daemon");
    assert.equal(greenDaemon.code, 0);
    assert.equal(greenInproc.code, 0);
    assert.equal(JSON.parse(greenDaemon.stdout).fastPath, "hit");
    assert.deepEqual(report(greenDaemon), report(greenInproc));
    edit(5, true);
    const redDaemon = run("--format", "json");
    const redInproc = run("--format", "json", "--no-daemon");
    assert.equal(redDaemon.code, 1);
    assert.equal(redInproc.code, 1);
    assert.equal(report(redDaemon).status, "failed");
    assert.deepEqual(report(redDaemon), report(redInproc));

    // The in-process run above built the shadow behind the daemon's back
    // (and the daemon hot-patched "boom" into its hosts before that). Fix
    // the code: the daemon must notice the foreign build and report green
    // from current code, never a leftover verdict.
    edit(6);
    const fixed = run();
    assert.equal(fixed.code, 0, fixed.stdout + fixed.stderr);
    assert.match(log(), /dropping warm state — another process/);
    edit(7, true);
    assert.equal(run().code, 1, "a red edit after the reset is red");
    edit(8);
    assert.equal(run().code, 0);

    // Client killed mid-run (a build-path edit: a .csproj change) -> lock released.
    const csproj = path.join(root, "src", "Core", "Core.csproj");
    fs.writeFileSync(csproj, fs.readFileSync(csproj, "utf8").replace("</Project>", "<!-- touched --></Project>"));
    const client = spawn(process.execPath, [CLI, "run", "src/Core/Core.csproj"], { cwd: root, stdio: "ignore" });
    const lockFile = path.join(cacheDirFor(root), "shadow.lock");
    const t0 = Date.now();
    while (!fs.existsSync(lockFile) && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(lockFile), "run took the lock");
    client.kill("SIGKILL");
    const t1 = Date.now();
    while (fs.existsSync(lockFile) && Date.now() - t1 < 60_000) await new Promise((r) => setTimeout(r, 100));
    assert.equal(fs.existsSync(lockFile), false, "lock released after the client died");
    const after = run();
    assert.equal(after.code, 0, after.stdout + after.stderr);

    // Status reports memory; SIGTERM frees every child.
    const st = cli(root, ["serve", "--status"]);
    assert.equal(st.code, 0);
    assert.match(st.stdout, /memory\s+\d+ MB resident in \d+ process/);
    const kids = descendantsOf(daemonPid);
    assert.ok(process.platform !== "linux" || kids.length > 0, "daemon has warm children");
    process.kill(daemonPid, "SIGTERM");
    const t2 = Date.now();
    while (alive(daemonPid) && Date.now() - t2 < 30_000) await new Promise((r) => setTimeout(r, 100));
    assert.equal(alive(daemonPid), false);
    // SIGKILLed grandchildren can linger a moment as zombies until reaped.
    const t3 = Date.now();
    while (kids.some(alive) && Date.now() - t3 < 10_000) await new Promise((r) => setTimeout(r, 100));
    for (const k of kids) assert.equal(alive(k), false, `child ${k} outlived the daemon`);
    assert.equal(readServeInfo(root), null);
    daemonPid = 0;
  } finally {
    if (daemonPid && alive(daemonPid)) process.kill(daemonPid, "SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  }
});

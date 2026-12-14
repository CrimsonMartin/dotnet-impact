import * as assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { readServeInfo } from "../core/serve/protocol";
import { cacheDirFor } from "../core/util";
import { dotnetOrNull } from "./deltas-helper";

/**
 * A hung test, end to end through the real CLI and SDK, with the test-run
 * timeout shortened (IMPACT_TEST_TIMEOUT): the run that used to come back
 * `passed` with 0/0/0 after ten minutes is `not-verified`/`timeout`, exit 3
 * under --strict (0 without it), and leaves no test host behind — in
 * process (--no-daemon, plain dotnet test) and through `impact serve`
 * (warm vstest sessions). Legitimate zero-pass runs (an all-skipped class)
 * still pass; a class the map names but the tests no longer have is
 * `no-results`.
 */

const CLI = path.join(__dirname, "..", "cli.js");
const SCAFFOLD = path.join(__dirname, "..", "..", "bench", "scaffold.mjs");
const TIMEOUT_S = 15;

function cli(root: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 10 * 60_000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - t0 };
}

/** Processes whose command line mentions `dir` (Linux only; [] elsewhere). */
function processesUnder(dir: string): string[] {
  if (process.platform !== "linux") return [];
  const out: string[] = [];
  for (const e of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(e) || Number(e) === process.pid) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${e}/cmdline`, "utf8").split("\0").join(" ");
      if (cmd.includes(dir) && /testhost|vstest|\.dll/.test(cmd)) out.push(`${e}: ${cmd}`);
    } catch {
      /* exited */
    }
  }
  return out;
}

async function settle(pred: () => boolean, ms: number): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 200));
}

/** The small scaffold plus a hanging class (src/Core/Slow.cs), an all-skipped one (src/Core/Skippy.cs) and a data file. */
function hangFixture(root: string): void {
  execFileSync(process.execPath, [SCAFFOLD, root, "small"], { stdio: "ignore" });
  const core = path.join(root, "src", "Core");
  const slow = path.join(core, "Slow.cs");
  const skippy = path.join(core, "Skippy.cs");
  fs.writeFileSync(slow, "namespace Core;\n\npublic static class Slow\n{\n    public static int Wait(int ms) { System.Threading.Thread.Sleep(ms); return 1; }\n}\n");
  fs.writeFileSync(skippy, "namespace Core;\n\npublic static class Skippy\n{\n    public static int Value() => 1;\n}\n");
  const tests = path.join(root, "tests", "T0");
  fs.writeFileSync(
    path.join(tests, "HangTests.cs"),
    "using Xunit;\n\nnamespace T0;\n\npublic class HangTests\n{\n    [Fact]\n    public void Hangs()\n    {\n" +
      "        Assert.Equal(1, Core.Slow.Wait(600_000));\n    }\n}\n"
  );
  fs.writeFileSync(
    path.join(tests, "SkipTests.cs"),
    "using Xunit;\n\nnamespace T0;\n\npublic class SkipTests\n{\n    [Fact(Skip = \"not yet\")]\n    public void Later()\n    {\n" +
      "        Assert.Equal(1, Core.Skippy.Value());\n    }\n}\n"
  );
  fs.writeFileSync(path.join(tests, "data.txt"), "1\n");
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "hang"], { cwd: root });
  const map = cli(root, ["build-map"]);
  assert.equal(map.code, 0, map.stderr.slice(-3000));
}

function killLeftovers(root: string, daemonPid: number): void {
  if (daemonPid) {
    try {
      process.kill(daemonPid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  for (const p of processesUnder(root)) {
    try {
      process.kill(Number(p.split(":")[0]), "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

test("a hung test is never a pass: not-verified/timeout in process and via impact serve; skips still pass", { timeout: 20 * 60_000 }, async () => {
  if (!dotnetOrNull()) return;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-evidence-e2e-")));
  let daemonPid = 0;
  try {
    hangFixture(root);
    const core = path.join(root, "src", "Core");
    const slow = path.join(core, "Slow.cs");
    const skippy = path.join(core, "Skippy.cs");
    const touch = (file: string, n: number) => fs.appendFileSync(file, `// edit ${n}\n`);
    const env = { IMPACT_TEST_TIMEOUT: String(TIMEOUT_S) };

    // In process: plain build + dotnet test, killed on the test-run timeout.
    touch(slow, 1);
    const hung = cli(root, ["run", "src/Core/Slow.cs", "--format", "json", "--strict", "--no-daemon"], env);
    assert.equal(hung.code, 3, hung.stdout + hung.stderr.slice(-3000));
    const h = JSON.parse(hung.stdout);
    assert.equal(h.status, "not-verified");
    assert.equal(h.reason, "timeout");
    assert.deepEqual(h.ranClasses, ["T0.HangTests"]);
    assert.match(h.detail, new RegExp(`dotnet test of tests/T0/T0\\.csproj ran longer than the ${TIMEOUT_S} s test-run timeout`));
    assert.ok(hung.ms < 5 * 60_000, `bounded by the test-run timeout (took ${hung.ms} ms)`);
    await settle(() => processesUnder(root).length === 0, 10_000);
    assert.deepEqual(processesUnder(root), [], "no test host outlives the timeout");

    const soft = cli(root, ["run", "src/Core/Slow.cs", "--no-daemon"], env);
    assert.equal(soft.code, 0, "without --strict a not-verified run exits 0");
    assert.equal(soft.stdout, "", "no pass line");
    assert.match(soft.stderr, /NOT VERIFIED \(timeout\): dotnet test of tests\/T0\/T0\.csproj ran longer than/);

    // Skipped results are evidence: an all-skipped class passes.
    touch(skippy, 1);
    const skipped = cli(root, ["run", "src/Core/Skippy.cs", "--format", "json", "--strict", "--no-daemon"], env);
    assert.equal(skipped.code, 0, skipped.stdout + skipped.stderr.slice(-3000));
    const s = JSON.parse(skipped.stdout);
    assert.equal(s.status, "passed");
    assert.deepEqual(s.ranClasses, ["T0.SkipTests"]);
    assert.deepEqual([s.summary.passed, s.summary.failed, s.summary.skipped], [0, 0, 1]);

    // A class the map still names but the project no longer has: no-results.
    const mapFile = path.join(cacheDirFor(root), "impact-map.json");
    const m = JSON.parse(fs.readFileSync(mapFile, "utf8"));
    m.entries["T0.GoneTests"] = { ...m.entries["T0.SkipTests"], files: ["src/Core/Gone.cs"] };
    fs.writeFileSync(mapFile, JSON.stringify(m));
    fs.writeFileSync(path.join(core, "Gone.cs"), "namespace Core;\n\npublic static class Gone { }\n");
    const gone = cli(root, ["run", "src/Core/Gone.cs", "--format", "json", "--strict", "--no-daemon"], env);
    assert.equal(gone.code, 3, gone.stdout + gone.stderr.slice(-3000));
    const g = JSON.parse(gone.stdout);
    assert.equal(g.status, "not-verified");
    assert.equal(g.reason, "no-results");
    assert.match(g.detail, /no test results for 1 selected class\(es\): T0\.GoneTests/);

    // Through the daemon: warm vstest sessions, the helper's run timeout.
    const det = cli(root, ["serve", "--detach"], env);
    assert.equal(det.code, 0, det.stderr);
    daemonPid = readServeInfo(root)!.pid;
    touch(slow, 2);
    const served = cli(root, ["run", "src/Core/Slow.cs", "--format", "json", "--strict"], env);
    assert.equal(served.code, 3, served.stdout + served.stderr.slice(-3000));
    const d = JSON.parse(served.stdout);
    assert.equal(d.status, "not-verified");
    assert.equal(d.reason, "timeout");
    assert.match(d.detail, new RegExp(`ran longer than the ${TIMEOUT_S} s test-run timeout`));
    assert.match(d.detail, /T0\.HangTests/);
    // The daemon recovers: the next run of other tests is a real pass.
    touch(skippy, 2);
    const after = cli(root, ["run", "src/Core/Skippy.cs", "--format", "json", "--strict"], env);
    assert.equal(after.code, 0, after.stdout + after.stderr.slice(-3000));
    assert.equal(JSON.parse(after.stdout).status, "passed");
    assert.equal(cli(root, ["serve", "--stop"]).code, 0);
    await settle(() => readServeInfo(root) === null, 30_000);
    daemonPid = 0;
    await settle(() => processesUnder(root).length === 0, 15_000);
    assert.deepEqual(processesUnder(root), [], "no test host outlives the daemon");
  } finally {
    killLeftovers(root, daemonPid);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  }
});

/** Classes of tests/T0 with a file-capture observation, and when each was observed. */
function observedClasses(root: string): Record<string, number> {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(cacheDirFor(root), "file-edges.json"), "utf8"));
    const out: Record<string, number> = {};
    for (const p of Object.values(data.projects ?? {}) as Array<{ csproj: string; classes: Record<string, { t: number }> }>) {
      if (!/tests\/T0\/T0\.csproj$/i.test(p.csproj)) continue;
      for (const [cls, o] of Object.entries(p.classes)) out[cls] = o.t;
    }
    return out;
  } catch {
    return {};
  }
}

test("with file capture on, a timed-out run is killed whole and observes nothing", { timeout: 20 * 60_000, skip: process.platform !== "linux" }, async () => {
  if (!dotnetOrNull()) return;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-evidence-capture-")));
  let daemonPid = 0;
  try {
    hangFixture(root);
    const env = { IMPACT_TEST_TIMEOUT: String(TIMEOUT_S), IMPACT_FILE_CAPTURE: "1" };
    const touch = (rel: string, n: number) => fs.appendFileSync(path.join(root, rel), `// edit ${n}\n`);

    // Control: capture works here — a completed run observes its class.
    touch("src/Core/Skippy.cs", 1);
    const skipped = cli(root, ["run", "src/Core/Skippy.cs", "--format", "json", "--strict", "--no-daemon"], env);
    assert.equal(skipped.code, 0, skipped.stdout + skipped.stderr.slice(-3000));
    const control = observedClasses(root);
    assert.ok(Object.keys(control).some((c) => /SkipTests/.test(c)), `capture observed the completed class: ${JSON.stringify(control)}`);

    // In process, with the capture hook in the killed test host.
    touch("src/Core/Slow.cs", 1);
    const hung = cli(root, ["run", "src/Core/Slow.cs", "--format", "json", "--strict", "--no-daemon"], env);
    assert.equal(hung.code, 3, hung.stdout + hung.stderr.slice(-3000));
    assert.equal(JSON.parse(hung.stdout).reason, "timeout");
    await settle(() => processesUnder(root).length === 0, 10_000);
    assert.deepEqual(processesUnder(root), [], "no capture-hooked test host outlives the timeout");
    assert.deepEqual(observedClasses(root), control, "the killed run observed nothing");

    // Through the daemon: a data-file change runs the whole project in a
    // warm session; the other classes report, HangTests hangs. Nothing of
    // that killed process may become an observation.
    const det = cli(root, ["serve", "--detach"], env);
    assert.equal(det.code, 0, det.stderr);
    daemonPid = readServeInfo(root)!.pid;
    fs.appendFileSync(path.join(root, "tests", "T0", "data.txt"), "2\n");
    const whole = cli(root, ["run", "tests/T0/data.txt", "--format", "json", "--strict"], env);
    assert.equal(whole.code, 3, whole.stdout + whole.stderr.slice(-3000));
    const w = JSON.parse(whole.stdout);
    assert.equal(w.status, "not-verified");
    assert.equal(w.reason, "timeout");
    assert.deepEqual(observedClasses(root), control, "partial results of a timed-out project are not observations");
    assert.equal(cli(root, ["serve", "--stop"]).code, 0);
    await settle(() => readServeInfo(root) === null, 30_000);
    daemonPid = 0;
    await settle(() => processesUnder(root).length === 0, 15_000);
    assert.deepEqual(processesUnder(root), [], "no capture-hooked test host outlives the daemon");
  } finally {
    killLeftovers(root, daemonPid);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  }
});

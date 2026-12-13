import * as assert from "node:assert/strict";
import { ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parseCliArgs } from "../core/cliArgs";
import { emptyReport, RunReport } from "../core/cliRun";
import { acquireShadowLock, waitForShadowLock } from "../core/lock";
import { Runner } from "../core/runner";
import { connect, delegateRun, discover } from "../core/serve/client";
import { Coherence } from "../core/serve/coherence";
import { ServeDaemon } from "../core/serve/daemon";
import { buildId, encode, endpointFor, readServeInfo, serveInfoPath } from "../core/serve/protocol";
import { executeRunServed } from "../core/serve/serveCli";
import { cacheDirFor } from "../core/util";

/**
 * `impact serve` lifecycle without dotnet: daemons run with residents off
 * and a scripted executeRun, so every failure mode (crash, hang, queueing,
 * version skew, idle exit, SIGTERM, repo removal) is exercised in seconds.
 * serve-e2e.test.ts covers the same daemon with real builds and testhosts.
 */

const OUT = path.join(__dirname, "..");

function gitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-serve-"));
  fs.mkdirSync(path.join(root, "src", "Lib"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "Lib", "Lib.csproj"), `<Project Sdk="Microsoft.NET.Sdk"></Project>`);
  fs.writeFileSync(path.join(root, "src", "Lib", "A.cs"), "namespace Lib; public class A {}");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  return fs.realpathSync(root);
}

function cleanup(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
}

const passedReport = (extra: Partial<RunReport> = {}): RunReport => ({
  ...emptyReport(),
  status: "passed",
  summary: { passed: 3, failed: 0, skipped: 0, durationMs: 1 },
  ranClasses: ["Lib.Tests.ATests"],
  changedFiles: ["src/Lib/A.cs"],
  ...extra,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(pred: () => boolean, ms: number, what: string): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) assert.fail(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A daemon in its own process (crash, SIGTERM and idle tests need a real
 * process to kill). `mode` picks the scripted executeRun.
 */
function childDaemon(root: string, mode: string, idleMinutes = 0): Promise<{ proc: ChildProcess; extra: string[] }> {
  const script = path.join(os.tmpdir(), `impact-serve-child-${process.pid}-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(
    script,
    `
const { spawn } = require("child_process");
const { ServeDaemon } = require(${JSON.stringify(path.join(OUT, "core/serve/daemon.js"))});
const { emptyReport } = require(${JSON.stringify(path.join(OUT, "core/cliRun.js"))});
const mode = ${JSON.stringify(mode)};
const d = new ServeDaemon(${JSON.stringify(root)}, {
  idleMinutes: ${idleMinutes},
  residents: false,
  log: () => undefined,
  executeImpl: async (runner, opts) => {
    if (mode === "crash") {
      opts.onProgress && opts.onProgress("running 1 mapped test classes");
      setTimeout(() => process.kill(process.pid, "SIGKILL"), 100);
      return new Promise(() => undefined);
    }
    if (mode === "hang") {
      process.stdout.write("RUNNING\\n");
      return new Promise(() => undefined);
    }
    if (mode === "spawn") {
      // Stand-in for a testhost: a child the daemon must not leave behind.
      const c = spawn("sleep", ["300"], { stdio: "ignore" });
      process.stdout.write("CHILD " + c.pid + "\\n");
    }
    return { ...emptyReport(), status: "passed", summary: { passed: 1, failed: 0, skipped: 0, durationMs: 1 } };
  },
});
d.start().then(() => process.stdout.write("READY\\n"), (e) => { process.stdout.write("FAIL " + e.message + "\\n"); process.exit(1); });
d.exited.then((c) => process.exit(c));
`
  );
  const proc = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
  const extra: string[] = [];
  return new Promise((resolve, reject) => {
    let buf = "";
    proc.stdout!.on("data", (c) => {
      buf += c;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line === "READY") resolve({ proc, extra });
        else if (line.startsWith("FAIL")) reject(new Error(line));
        else extra.push(line);
      }
    });
    proc.on("exit", () => fs.rmSync(script, { force: true }));
  });
}

const runArgs = parseCliArgs(["run", "src/Lib/A.cs"]);

test("served run returns the daemon's report and replays its progress in order", async () => {
  const root = gitRepo();
  const d = new ServeDaemon(root, {
    idleMinutes: 0,
    residents: false,
    embedded: true,
    log: () => undefined,
    executeImpl: async (_r, opts) => {
      opts.onProgress?.("running 1 mapped test classes");
      opts.onProgress?.("second line");
      assert.deepEqual(opts.files, ["src/Lib/A.cs"]);
      assert.equal(opts.waitLockMs, 1234);
      return passedReport();
    },
  });
  await d.start();
  try {
    const progress: string[] = [];
    const report = await executeRunServed(runArgs, new Runner(root), {
      files: ["src/Lib/A.cs"],
      cwd: root,
      waitLockMs: 1234,
      onProgress: (l) => progress.push(l),
    });
    assert.deepEqual(report, passedReport());
    assert.deepEqual(progress, ["running 1 mapped test classes", "second line"]);
    // --no-daemon bypasses: the in-process run sees no map.
    const bypass = await executeRunServed(parseCliArgs(["run", "--no-daemon"]), new Runner(root), { files: ["src/Lib/A.cs"], cwd: root });
    assert.equal(bypass.reason, "no-map");
  } finally {
    await d.shutdown("test");
    cleanup(root);
  }
});

test("socket and discovery file are owner-only; a wrong token is refused", async () => {
  const root = gitRepo();
  const d = new ServeDaemon(root, { idleMinutes: 0, residents: false, embedded: true, log: () => undefined });
  await d.start();
  try {
    const info = readServeInfo(root)!;
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(serveInfoPath(root)).mode & 0o077, 0, "serve.json readable by others");
      assert.equal(fs.statSync(path.dirname(info.endpoint)).mode & 0o077, 0, "socket dir reachable by others");
    }
    assert.equal(await connect({ ...info, token: "x".repeat(info.token.length) }), null);
    const good = await connect(info);
    assert.ok(good, "right token connects");
    good!.close();
  } finally {
    await d.shutdown("test");
    cleanup(root);
  }
});

test("daemon crash mid-run: client falls back in-process, never a pass", { timeout: 60_000 }, async () => {
  const root = gitRepo();
  const { proc } = await childDaemon(root, "crash");
  try {
    const progress: string[] = [];
    const t0 = Date.now();
    const report = await executeRunServed(runArgs, new Runner(root), {
      files: ["src/Lib/A.cs"],
      cwd: root,
      onProgress: (l) => progress.push(l),
    });
    // The in-process run gave the verdict (this repo has no map), and the
    // dead daemon's half-run printed nothing.
    assert.equal(report.status, "not-verified");
    assert.equal(report.reason, "no-map");
    assert.deepEqual(progress, []);
    assert.ok(Date.now() - t0 < 20_000, "fallback was not prompt");
    await until(() => proc.exitCode !== null || proc.signalCode !== null, 5_000, "crashed daemon to exit");
    // Next client: stale serve.json is cleaned up, no daemon found.
    assert.equal((await discover(root)).state, "none");
    assert.equal(readServeInfo(root), null);
  } finally {
    proc.kill("SIGKILL");
    cleanup(root);
  }
});

test("hung daemon (stopped process): client gives up on heartbeats and runs in-process", { timeout: 60_000 }, async () => {
  const root = gitRepo();
  const { proc, extra } = await childDaemon(root, "hang");
  const prev = process.env.IMPACT_SERVE_HEARTBEAT_TIMEOUT_MS;
  process.env.IMPACT_SERVE_HEARTBEAT_TIMEOUT_MS = "1500";
  try {
    const pending = executeRunServed(runArgs, new Runner(root), { files: ["src/Lib/A.cs"], cwd: root });
    await until(() => extra.includes("RUNNING"), 10_000, "run to start");
    proc.kill("SIGSTOP"); // no heartbeats, socket stays open
    const report = await pending;
    assert.equal(report.reason, "no-map", "in-process verdict");
  } finally {
    if (prev === undefined) delete process.env.IMPACT_SERVE_HEARTBEAT_TIMEOUT_MS;
    else process.env.IMPACT_SERVE_HEARTBEAT_TIMEOUT_MS = prev;
    proc.kill("SIGCONT");
    proc.kill("SIGKILL");
    cleanup(root);
  }
});

test("client gone mid-run: the run is cancelled and the shadow lock released", { timeout: 30_000 }, async () => {
  const root = gitRepo();
  let sawAbort: unknown;
  const d = new ServeDaemon(root, {
    idleMinutes: 0,
    residents: false,
    embedded: true,
    log: () => undefined,
    executeImpl: async (runner, opts) => {
      const release = await waitForShadowLock(runner.repoRoot, { waitMs: 5_000 });
      try {
        await new Promise<void>((resolve) => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
        sawAbort = opts.signal!.reason;
        return { ...emptyReport(), reason: "cancelled" };
      } finally {
        release?.();
      }
    },
  });
  await d.start();
  try {
    const conn = (await connect(readServeInfo(root)!))!;
    conn.sock.write(encode({ type: "run", opts: { files: ["src/Lib/A.cs"], cwd: root } }));
    const lockFile = path.join(cacheDirFor(root), "shadow.lock");
    await until(() => fs.existsSync(lockFile), 5_000, "run to take the lock");
    conn.sock.destroy(); // the client process dies
    await until(() => !fs.existsSync(lockFile), 5_000, "lock release");
    assert.equal(sawAbort, "cancelled");
    await until(() => !d.status().busy, 5_000, "daemon idle again");
    // The daemon serves the next client normally.
    const free = await acquireShadowLock(root, 0);
    assert.ok(free, "lock acquirable by another process");
    free!();
  } finally {
    await d.shutdown("test");
    cleanup(root);
  }
});

test("two clients at once: the second queues; over its lock budget it runs in-process", { timeout: 30_000 }, async () => {
  const root = gitRepo();
  let n = 0;
  const d = new ServeDaemon(root, {
    idleMinutes: 0,
    residents: false,
    embedded: true,
    log: () => undefined,
    executeImpl: async () => {
      const mine = ++n;
      await sleep(800);
      return passedReport({ ranClasses: [`run${mine}`] });
    },
  });
  await d.start();
  try {
    const opts = { files: ["src/Lib/A.cs"], cwd: root };
    const [a, b] = await Promise.all([
      executeRunServed(runArgs, new Runner(root), opts),
      sleep(100).then(() => executeRunServed(runArgs, new Runner(root), { ...opts, waitLockMs: 5_000 })),
    ]);
    assert.deepEqual(a.ranClasses, ["run1"]);
    assert.deepEqual(b.ranClasses, ["run2"], "second client was queued and then served");

    // Budget shorter than the run ahead: bounded wait, then the in-process path.
    const t0 = Date.now();
    const [c, e] = await Promise.all([
      executeRunServed(runArgs, new Runner(root), opts),
      sleep(100).then(() => executeRunServed(runArgs, new Runner(root), { ...opts, waitLockMs: 200 })),
    ]);
    assert.equal(c.status, "passed");
    assert.equal(e.reason, "no-map", "in-process verdict after the queue budget");
    assert.ok(Date.now() - t0 < 5_000);
    await until(() => !d.status().busy && d.status().queued === 0, 5_000, "queue to drain");
  } finally {
    await d.shutdown("test");
    cleanup(root);
  }
});

test("stale serve.json + socket: discovery cleans up and a new daemon starts", async () => {
  const root = gitRepo();
  try {
    const dead = spawn(process.execPath, ["-e", ""]);
    await new Promise((r) => dead.on("exit", r));
    const endpoint = endpointFor(root);
    fs.mkdirSync(path.dirname(endpoint), { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") fs.writeFileSync(endpoint, "");
    fs.mkdirSync(cacheDirFor(root), { recursive: true });
    fs.writeFileSync(
      serveInfoPath(root),
      JSON.stringify({ protocol: 1, build: "old", version: "0", pid: dead.pid, endpoint, token: "t", repoRoot: root, startedAt: "", idleMinutes: 15 })
    );
    fs.writeFileSync(path.join(cacheDirFor(root), "serve.lock"), String(dead.pid));
    assert.equal((await discover(root)).state, "none");
    assert.equal(readServeInfo(root), null, "stale serve.json removed");
    // A live pid that does not answer is left alone (pid reuse): bypass, no kill.
    fs.writeFileSync(
      serveInfoPath(root),
      JSON.stringify({ protocol: 1, build: "x", version: "0", pid: process.pid, endpoint: endpoint + ".nope", token: "t", repoRoot: root, startedAt: "", idleMinutes: 15 })
    );
    assert.equal((await discover(root)).state, "unresponsive");
    assert.equal(await delegateRun(root, { files: [] }, { autoStart: false, note: () => undefined }), null);
    fs.rmSync(serveInfoPath(root));

    const d = new ServeDaemon(root, { idleMinutes: 0, residents: false, embedded: true, log: () => undefined });
    await d.start(); // stale socket file and stale serve.lock do not block it
    const found = await discover(root);
    assert.equal(found.state, "running");
    if (found.state === "running") found.conn.close();
    await d.shutdown("test");
    assert.equal(readServeInfo(root), null);
    if (process.platform !== "win32") assert.equal(fs.existsSync(endpoint), false, "socket removed");
  } finally {
    cleanup(root);
  }
});

test("one daemon per repo: a second start is refused while the first runs", async () => {
  const root = gitRepo();
  const a = new ServeDaemon(root, { idleMinutes: 0, residents: false, embedded: true, log: () => undefined });
  await a.start();
  try {
    const b = new ServeDaemon(root, { idleMinutes: 0, residents: false, embedded: true, log: () => undefined });
    await assert.rejects(b.start(), /already running/);
    assert.equal(readServeInfo(root)!.pid, process.pid);
  } finally {
    await a.shutdown("test");
    cleanup(root);
  }
});

test("daemon from another Impact build: client stops it and runs in-process", { timeout: 60_000 }, async () => {
  const root = gitRepo();
  // An "old" daemon: speaks the stop message but reports another build.
  const script = path.join(os.tmpdir(), `impact-serve-old-${process.pid}.js`);
  fs.writeFileSync(
    script,
    `
const net = require("net"); const fs = require("fs"); const path = require("path");
const P = require(${JSON.stringify(path.join(OUT, "core/serve/protocol.js"))});
const root = ${JSON.stringify(root)};
const ep = P.endpointFor(root);
P.ensurePrivateSocketDir(ep);
try { fs.rmSync(ep, { force: true }); } catch {}
const srv = net.createServer((s) => {
  let buf = "";
  s.on("data", (c) => {
    buf += c;
    for (const line of buf.split("\\n").slice(0, -1)) {
      const m = JSON.parse(line);
      if (m.type === "hello") s.write(JSON.stringify({ type: "welcome", protocol: 0, build: "0.0.1+old", version: "0.0.1", pid: process.pid }) + "\\n");
      if (m.type === "stop") { s.end(JSON.stringify({ type: "stopping" }) + "\\n"); srv.close(); setTimeout(() => process.exit(0), 50); }
      if (m.type === "run") { s.write(JSON.stringify({ type: "done", report: { status: "passed" } }) + "\\n"); }
    }
    buf = buf.slice(buf.lastIndexOf("\\n") + 1);
  });
});
srv.listen(ep, () => {
  P.writeServeInfo(root, { protocol: 0, build: "0.0.1+old", version: "0.0.1", pid: process.pid, endpoint: ep, token: "tok", repoRoot: root, startedAt: "", idleMinutes: 15 });
  process.stdout.write("READY\\n");
});
`
  );
  const old = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise<void>((resolve) => old.stdout!.on("data", (c) => String(c).includes("READY") && resolve()));
    assert.equal((await discover(root)).state, "mismatch");
    const notes: string[] = [];
    const served = await delegateRun(root, { files: ["src/Lib/A.cs"], cwd: root }, { autoStart: false, note: (s) => notes.push(s) });
    assert.equal(served, null, "never trusts another build's report");
    assert.match(notes.join(""), /stopping daemon pid/);
    await until(() => old.exitCode !== null, 10_000, "old daemon to exit");
    assert.equal(readServeInfo(root), null);
    assert.notEqual(buildId(), "0.0.1+old");
  } finally {
    old.kill("SIGKILL");
    fs.rmSync(script, { force: true });
    cleanup(root);
  }
});

test("idle timeout: the daemon exits and leaves no child behind", { timeout: 60_000 }, async () => {
  const root = gitRepo();
  const { proc, extra } = await childDaemon(root, "spawn", 0.02); // 1.2 s
  try {
    const r = await executeRunServed(runArgs, new Runner(root), { files: ["src/Lib/A.cs"], cwd: root });
    assert.equal(r.status, "passed");
    const child = Number(extra.find((l) => l.startsWith("CHILD "))!.split(" ")[1]);
    assert.ok(alive(child));
    await until(() => proc.exitCode !== null, 20_000, "idle exit");
    await until(() => !alive(child), 5_000, "child to be gone");
    assert.equal(readServeInfo(root), null, "serve.json removed");
    assert.equal(fs.existsSync(path.join(cacheDirFor(root), "serve.lock")), false, "serve.lock released");
  } finally {
    proc.kill("SIGKILL");
    cleanup(root);
  }
});

test("SIGTERM: the daemon cleans up its socket, discovery file and children", { timeout: 60_000 }, async () => {
  if (process.platform === "win32") return;
  const root = gitRepo();
  const { proc, extra } = await childDaemon(root, "spawn");
  try {
    await executeRunServed(runArgs, new Runner(root), { files: ["src/Lib/A.cs"], cwd: root });
    const child = Number(extra.find((l) => l.startsWith("CHILD "))!.split(" ")[1]);
    const endpoint = readServeInfo(root)!.endpoint;
    proc.kill("SIGTERM");
    await until(() => proc.exitCode !== null, 15_000, "exit on SIGTERM");
    assert.equal(proc.exitCode, 0);
    assert.equal(alive(child), false, "child killed");
    assert.equal(readServeInfo(root), null);
    assert.equal(fs.existsSync(endpoint), false);
  } finally {
    proc.kill("SIGKILL");
    cleanup(root);
  }
});

test("repository deleted or moved under the daemon: it shuts down", { timeout: 30_000 }, async () => {
  const root = gitRepo();
  const d = new ServeDaemon(root, { idleMinutes: 0, residents: false, embedded: true, log: () => undefined, healthMs: 100 });
  await d.start();
  try {
    fs.renameSync(root, `${root}-moved`);
    const code = await Promise.race([d.exited, sleep(10_000).then(() => "timeout")]);
    assert.equal(code, 0);
    assert.equal(readServeInfo(root), null);
  } finally {
    await d.shutdown("test");
    fs.rmSync(`${root}-moved`, { recursive: true, force: true });
    cleanup(root);
  }
});

/** A Runner whose shadow work is stubbed: attach() wraps these. */
function stubRunner(root: string, calls: { changed: string[][]; released: number }): Runner {
  const r = new Runner(root);
  r.prepare = async () => ({ repoRoot: root, dir: root });
  r.runAffected = async (aff) => {
    calls.changed.push([...aff.changedFiles]);
    return { ok: true, cancelled: false, ranClasses: aff.classes, fallbackProjects: [], outcomes: [], output: "" };
  };
  r.releaseWarmProcesses = () => {
    calls.released++;
  };
  // Pretend hosts are live so the baseline is kept.
  (r as unknown as { hotpatch: unknown }).hotpatch = { hasLiveHosts: () => true };
  return r;
}

async function coherentRun(c: Coherence, r: Runner, files: string[]): Promise<void> {
  const h = c.attach(r);
  const release = await acquireShadowLock(r.repoRoot, 0);
  try {
    await r.prepare();
    await r.runAffected({ classes: ["X"], fallbackProjects: [], changedFiles: files });
  } finally {
    release?.();
  }
  h.finish(true);
}

test("coherence: files changed outside the request join the fast path; selection untouched", async () => {
  const root = gitRepo();
  try {
    const c = new Coherence(root, () => undefined);
    const calls = { changed: [] as string[][], released: 0 };
    await coherentRun(c, stubRunner(root, calls), ["src/Lib/A.cs"]);
    // Another process edits B.cs (and A.cs); the agent only names A.cs.
    fs.writeFileSync(path.join(root, "src", "Lib", "B.cs"), "namespace Lib; public class B {}");
    fs.writeFileSync(path.join(root, "src", "Lib", "A.cs"), "namespace Lib; public class A { int x; }");
    await coherentRun(c, stubRunner(root, calls), ["src/Lib/A.cs"]);
    assert.deepEqual(calls.changed[1], ["src/Lib/A.cs", "src/Lib/B.cs"]);
    assert.equal(calls.released, 0);
    // Nothing changed since: no extras.
    await coherentRun(c, stubRunner(root, calls), ["src/Lib/A.cs"]);
    assert.deepEqual(calls.changed[2], ["src/Lib/A.cs"]);
  } finally {
    cleanup(root);
  }
});

test("coherence: another lock holder, a foreign build or a moved HEAD drops warm state", async () => {
  const root = gitRepo();
  try {
    const c = new Coherence(root, () => undefined);
    const calls = { changed: [] as string[][], released: 0 };
    await coherentRun(c, stubRunner(root, calls), ["src/Lib/A.cs"]);
    await coherentRun(c, stubRunner(root, calls), ["src/Lib/A.cs"]);
    assert.equal(calls.released, 0, "own consecutive runs keep warm state");

    // Another process held the shadow lock in between (stamp it as a stranger).
    fs.writeFileSync(path.join(cacheDirFor(root), "shadow.lock.last"), "99999:someoneelse");
    await coherentRun(c, stubRunner(root, calls), ["src/Lib/A.cs"]);
    assert.equal(calls.released, 1);
    assert.equal(c.foreignResets, 1);

    await coherentRun(c, stubRunner(root, calls), ["src/Lib/A.cs"]); // re-baseline
    // An older Impact (no hand-over stamp) rebuilt: bookkeeping changed.
    fs.writeFileSync(path.join(cacheDirFor(root), "own-stamps.json"), "{}");
    await coherentRun(c, stubRunner(root, calls), ["src/Lib/A.cs"]);
    assert.equal(calls.released, 2);

    await coherentRun(c, stubRunner(root, calls), ["src/Lib/A.cs"]);
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "move"], {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
    await coherentRun(c, stubRunner(root, calls), ["src/Lib/A.cs"]);
    assert.equal(calls.released, 3, "HEAD moved");
    assert.equal(c.foreignResets, 3);

    // A cancelled run drops warm state too (hosts may be mid-push).
    const r = stubRunner(root, calls);
    const h = c.attach(r);
    await r.prepare();
    h.finish(false);
    assert.equal(calls.released, 4);
    assert.equal(c.tracking, false);
  } finally {
    cleanup(root);
  }
});

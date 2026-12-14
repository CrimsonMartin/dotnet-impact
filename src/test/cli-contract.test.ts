import * as assert from "node:assert/strict";
import { ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { cacheDirFor } from "../core/util";

/**
 * The agent/hook contract of `impact run` (docs/cli.md), driven through the
 * real binary: exit codes 0/1/2/3, the one-object JSON report, --strict,
 * --timeout, --wait-lock, signals, and the robustness cases an agent or a
 * hook runner hits in practice. A fake `dotnet` (IMPACT_DOTNET) stands in
 * for the SDK wherever the test is about the CLI rather than about tests
 * passing, so these stay fast; the last test runs the real SDK.
 */

const CLI = path.join(__dirname, "..", "cli.js");
const POSIX = process.platform !== "win32";
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

function gitIn(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" });
}

function scaffold(dirName = "impact-contract-", opts: { commit?: boolean } = {}): string {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), dirName));
  const root = path.join(parent, "repo");
  fs.mkdirSync(path.join(root, "src", "Lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests", "T"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "Lib", "Lib.csproj"), `<Project Sdk="Microsoft.NET.Sdk"></Project>`);
  fs.writeFileSync(path.join(root, "src", "Lib", "A.cs"), "namespace Lib; public class A {}");
  fs.writeFileSync(path.join(root, "src", "Lib", "B.cs"), "namespace Lib; public class B {}");
  fs.writeFileSync(
    path.join(root, "tests", "T", "T.csproj"),
    `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>` +
      `<PackageReference Include="xunit" Version="2.9.0" />` +
      `<ProjectReference Include="../../src/Lib/Lib.csproj" />` +
      `</ItemGroup></Project>`
  );
  fs.writeFileSync(path.join(root, "tests", "T", "ATests.cs"), "namespace Lib.Tests; public class ATests {}");
  gitIn(root, "init", "-q", "-b", "main");
  if (opts.commit !== false) {
    gitIn(root, "add", "-A");
    gitIn(root, "commit", "-qm", "init");
  }
  return root;
}

function seedMap(root: string, entries?: Record<string, string[]>): void {
  const rows: Record<string, unknown> = {};
  for (const [cls, files] of Object.entries(entries ?? { "Lib.Tests.ATests": ["src/Lib/A.cs"] })) {
    rows[cls] = { csproj: "tests/T/T.csproj", files, source: "coverage", updatedAt: new Date().toISOString() };
  }
  fs.mkdirSync(cacheDirFor(root), { recursive: true });
  fs.writeFileSync(path.join(cacheDirFor(root), "impact-map.json"), JSON.stringify({ version: 1, entries: rows }));
}

function cleanup(root: string): void {
  try {
    execFileSync("git", ["worktree", "prune"], { cwd: root, stdio: "ignore" });
  } catch {
    /* not a repo any more */
  }
  fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
}

/**
 * A stand-in dotnet: logs its args, exits 0 (a build that succeeds, a test
 * run that reports nothing). FAKE_DOTNET_SLEEP makes it hang with a child
 * process, whose pid lands in FAKE_DOTNET_CHILD — so a test can check the
 * CLI killed the whole tree, not just its direct child.
 */
function fakeDotnet(): { exe: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impact-fake-dotnet-"));
  const exe = path.join(dir, "dotnet");
  fs.writeFileSync(
    exe,
    [
      "#!/bin/sh",
      'if [ -n "$FAKE_DOTNET_LOG" ]; then echo "$*" >> "$FAKE_DOTNET_LOG"; fi',
      'if [ -n "$FAKE_DOTNET_SLEEP" ]; then',
      '  sleep "$FAKE_DOTNET_SLEEP" &',
      '  echo $! > "$FAKE_DOTNET_CHILD"',
      "  wait",
      "fi",
      // A hung test: only `dotnet test` sleeps, with a child process.
      'if [ "$1" = "test" ] && [ -n "$FAKE_DOTNET_TEST_SLEEP" ]; then',
      '  sleep "$FAKE_DOTNET_TEST_SLEEP" &',
      '  echo $! > "$FAKE_DOTNET_CHILD"',
      "  wait",
      "fi",
      // `dotnet test` reports one passing ATests result in a TRX, as the real
      // one would: a run without results is not a pass (FAKE_DOTNET_NO_TRX).
      'if [ "$1" = "test" ] && [ -z "$FAKE_DOTNET_NO_TRX" ]; then',
      '  prev=""; rd=""',
      '  for a in "$@"; do if [ "$prev" = "--results-directory" ]; then rd="$a"; fi; prev="$a"; done',
      '  if [ -n "$rd" ]; then',
      '    mkdir -p "$rd"',
      `    echo '<TestRun><Results><UnitTestResult testName="Lib.Tests.ATests.Works" testId="1" outcome="Passed" /></Results></TestRun>' > "$rd/fake.trx"`,
      "  fi",
      "fi",
      "exit 0",
      "",
    ].join("\n")
  );
  fs.chmodSync(exe, 0o755);
  return { exe, dir };
}

interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  ms: number;
}

function spawnCli(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = {}
): { child: ChildProcess; done: Promise<CliResult> } {
  const t0 = Date.now();
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, ...env } });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (d) => (stdout += d));
  child.stderr!.on("data", (d) => (stderr += d));
  const done = new Promise<CliResult>((resolve) =>
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr, ms: Date.now() - t0 }))
  );
  return { child, done };
}

function cli(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<CliResult> {
  return spawnCli(cwd, args, env).done;
}

/** stdout must be exactly one JSON object (one line) — the --format json promise. */
function oneJson(r: CliResult): any {
  const lines = r.stdout.split("\n").filter((l) => l.length > 0);
  assert.equal(lines.length, 1, `stdout must be exactly one JSON line, got:\n${r.stdout}\nstderr:\n${r.stderr}`);
  const obj = JSON.parse(lines[0]);
  assert.equal(obj.schema, 1);
  return obj;
}

const KEY_ORDER = [
  "schema",
  "status",
  "reason",
  "detail",
  "summary",
  "failures",
  "buildErrors",
  "ranClasses",
  "fallbackProjects",
  "changedFiles",
  "fastPath",
  "autoMap",
];

function assertKeyOrder(obj: Record<string, unknown>): void {
  const keys = Object.keys(obj);
  const expected = KEY_ORDER.filter((k) => keys.includes(k));
  assert.deepEqual(keys, expected, "report keys come in the documented order");
  assert.deepEqual(Object.keys(obj.summary as object), ["passed", "failed", "skipped", "durationMs"]);
}

async function waitFor(pred: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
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

const lockFile = (root: string) => path.join(cacheDirFor(root), "shadow.lock");

// ---------------------------------------------------------------------------
// Exit codes, strict mode, JSON shape
// ---------------------------------------------------------------------------

test("no map with --no-build-map: JSON not-verified/no-map; exit 0 by default, 3 under --strict and its --ci alias", async () => {
  const root = scaffold();
  try {
    const soft = await cli(root, ["run", "--no-build-map", "--format", "json", "src/Lib/A.cs"]);
    assert.equal(soft.code, 0);
    const r = oneJson(soft);
    assertKeyOrder(r);
    assert.equal(r.status, "not-verified");
    assert.equal(r.reason, "no-map");
    assert.deepEqual(r.changedFiles, ["src/Lib/A.cs"]);
    assert.match(soft.stderr, /^$/, "JSON mode keeps stderr free of the human warning");

    for (const flag of ["--strict", "--ci"]) {
      const strict = await cli(root, ["run", flag, "--no-build-map", "src/Lib/A.cs"]);
      assert.equal(strict.code, 3, `${flag}: not verified must be distinguishable from a test failure`);
      assert.match(strict.stderr, /NOT VERIFIED \(no-map\)/);
      assert.match(strict.stderr, new RegExp(`failing \\(${flag}\\)`));
    }
    const human = await cli(root, ["run", "src/Lib/A.cs"], { IMPACT_NO_AUTO_MAP: "1" });
    assert.equal(human.code, 0);
    assert.match(human.stderr, /NOT VERIFIED \(no-map\).*skipping/);
    assert.equal(human.stdout, "", "nothing on stdout when nothing ran");
  } finally {
    cleanup(root);
  }
});

test("nothing affected is verified: clean tree and an unmapped non-source change exit 0 even under --strict", async () => {
  const root = scaffold();
  try {
    // A clean tree needs neither the map nor the lock.
    const clean = await cli(root, ["run", "--strict", "--format", "json"]);
    assert.equal(clean.code, 0, clean.stderr);
    const c = oneJson(clean);
    assert.equal(c.status, "nothing-affected");
    assert.deepEqual(c.changedFiles, []);

    seedMap(root);
    fs.writeFileSync(path.join(root, "README.md"), "docs\n");
    const docs = await cli(root, ["run", "--strict", "--format", "json"]);
    assert.equal(docs.code, 0, docs.stderr);
    const d = oneJson(docs);
    assert.equal(d.status, "nothing-affected");
    assert.deepEqual(d.changedFiles, ["README.md"]);
    const human = await cli(root, ["run", "--strict"]);
    assert.equal(human.stdout.trim(), "no tests affected by this change");
  } finally {
    cleanup(root);
  }
});

test("usage errors exit 2; under --format json still exactly one JSON object", async () => {
  const root = scaffold();
  try {
    seedMap(root);
    const cases: string[][] = [
      ["run", "--format", "json", "--bogus"],
      ["run", "--format", "json", "--timeout", "abc"],
      ["run", "--format", "json", "--timeout", "0"],
      ["run", "--format", "json", "--wait-lock", "-1"],
      ["run", "--format", "json", "--base", "no-such-ref"],
      ["run", "--format", "json", "src/Lib/A.cs", "--staged"],
    ];
    for (const args of cases) {
      const r = await cli(root, args);
      assert.equal(r.code, 2, `${args.join(" ")} → 2; stderr: ${r.stderr}`);
      const j = oneJson(r);
      assert.equal(j.status, "not-verified");
      assert.equal(j.reason, "usage");
    }
    const typo = await cli(root, ["run", "--base", "orgin/main"]);
    assert.equal(typo.code, 2);
    assert.match(typo.stderr, /--base orgin\/main: unknown revision/);
    assert.equal(typo.stdout, "");
    const unknown = await cli(root, ["run", "--jsno"]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /unknown flag: --jsno/);
    const yaml = await cli(root, ["run", "--format", "yaml"]);
    assert.equal(yaml.code, 2);
    assert.match(yaml.stderr, /--format yaml is not valid \(expected: text, json\)/);
  } finally {
    cleanup(root);
  }
});

test("not a git repo: exit 1 (internal, unchanged) by default, 3 under --strict; JSON names the reason", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impact-nongit-"));
  try {
    const soft = await cli(dir, ["run", "--format", "json"]);
    assert.equal(soft.code, 1);
    assert.equal(oneJson(soft).reason, "not-a-git-repo");
    const strict = await cli(dir, ["run", "--strict"]);
    assert.equal(strict.code, 3);
    assert.match(strict.stderr, /not inside a git repository/);
    const status = await cli(dir, ["status"]);
    assert.equal(status.code, 1, "other commands keep their exit 1");
    const doctor = await cli(dir, ["doctor", "--format", "json"]);
    assert.equal(doctor.code, 0);
    const d = JSON.parse(doctor.stdout);
    assert.equal(d.repoRoot, null);
    assert.match(d.repoError, /not inside a git repository/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no dotnet: clear message, not-verified/dotnet-missing; exit 3 under --strict, 0 otherwise", async () => {
  const root = scaffold();
  try {
    seedMap(root);
    const env = { IMPACT_DOTNET: path.join(os.tmpdir(), "no-such-dir", "dotnet") };
    const strict = await cli(root, ["run", "--strict", "src/Lib/A.cs"], env);
    assert.equal(strict.code, 3);
    assert.match(strict.stderr, /NOT VERIFIED \(dotnet-missing\).*dotnet executable was not found/s);
    assert.match(strict.stderr, /IMPACT_DOTNET/);
    const json = await cli(root, ["run", "--format", "json", "src/Lib/A.cs"], env);
    assert.equal(json.code, 0);
    const j = oneJson(json);
    assert.equal(j.reason, "dotnet-missing");
    assert.deepEqual(j.ranClasses, ["Lib.Tests.ATests"], "the selection is still reported");
    assert.equal(fs.existsSync(lockFile(root)), false, "no lock taken for a run that cannot start");
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// Lock: --wait-lock, dead holders, concurrent runs
// ---------------------------------------------------------------------------

test("lock held by a live process: --wait-lock 0 answers at once; exit 3 strict / 0 soft", async () => {
  const root = scaffold();
  const holder = execFile("sleep", ["120"]);
  try {
    seedMap(root);
    fs.writeFileSync(lockFile(root), String(holder.pid));
    const fake = fakeDotnet();
    const strict = await cli(root, ["run", "--strict", "--wait-lock", "0", "--format", "json", "src/Lib/A.cs"], {
      IMPACT_DOTNET: fake.exe,
    });
    assert.equal(strict.code, 3);
    assert.equal(oneJson(strict).reason, "lock-busy");
    assert.ok(strict.ms < 8000, `--wait-lock 0 must not wait the default 10 s (took ${strict.ms} ms)`);
    const soft = await cli(root, ["run", "--wait-lock", "0", "src/Lib/A.cs"], { IMPACT_DOTNET: fake.exe });
    assert.equal(soft.code, 0);
    assert.match(soft.stderr, /NOT VERIFIED \(lock-busy\)/);
    assert.equal(fs.readFileSync(lockFile(root), "utf8"), String(holder.pid), "the holder keeps its lock");
    fs.rmSync(fake.dir, { recursive: true, force: true });
  } finally {
    holder.kill();
    cleanup(root);
  }
});

test("lock left by a dead process is reclaimed; --wait-lock waits for a live holder to finish", { skip: !POSIX }, async () => {
  const root = scaffold();
  const fake = fakeDotnet();
  try {
    seedMap(root);
    // A pid that is certainly dead: a child we already reaped.
    const dead = spawn("true");
    await new Promise((r) => dead.on("close", r));
    fs.writeFileSync(lockFile(root), String(dead.pid));
    const reclaimed = await cli(root, ["run", "--strict", "--wait-lock", "0", "--format", "json", "src/Lib/A.cs"], {
      IMPACT_DOTNET: fake.exe,
    });
    assert.equal(reclaimed.code, 0, reclaimed.stderr);
    assert.equal(oneJson(reclaimed).status, "passed");
    assert.equal(fs.existsSync(lockFile(root)), false, "released after the run");

    // A live holder that lets go after ~1.5 s: --wait-lock 30 gets the lock.
    const holder = execFile("sleep", ["1.5"]);
    fs.writeFileSync(lockFile(root), String(holder.pid));
    const waited = await cli(root, ["run", "--strict", "--wait-lock", "30", "--format", "json", "src/Lib/A.cs"], {
      IMPACT_DOTNET: fake.exe,
    });
    assert.equal(waited.code, 0, waited.stderr);
    assert.equal(oneJson(waited).status, "passed");
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
    cleanup(root);
  }
});

test("two runs at once: the second skips (lock-busy) or waits (--wait-lock) — never runs concurrently", { skip: !POSIX }, async () => {
  const root = scaffold();
  const fake = fakeDotnet();
  const childFile = path.join(fake.dir, "child.pid");
  try {
    seedMap(root);
    const first = spawnCli(root, ["run", "--strict", "--format", "json", "src/Lib/A.cs"], {
      IMPACT_DOTNET: fake.exe,
      FAKE_DOTNET_SLEEP: "3",
      FAKE_DOTNET_CHILD: childFile,
    });
    await waitFor(() => fs.existsSync(childFile), 30_000);
    const busy = await cli(root, ["run", "--strict", "--wait-lock", "0", "--format", "json", "src/Lib/A.cs"], {
      IMPACT_DOTNET: fake.exe,
    });
    assert.equal(busy.code, 3);
    assert.equal(oneJson(busy).reason, "lock-busy");
    const patient = await cli(root, ["run", "--strict", "--wait-lock", "60", "--format", "json", "src/Lib/A.cs"], {
      IMPACT_DOTNET: fake.exe,
    });
    assert.equal(patient.code, 0, patient.stderr);
    assert.equal(oneJson(patient).status, "passed");
    const f = await first.done;
    assert.equal(f.code, 0, f.stderr);
    assert.equal(oneJson(f).status, "passed");
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// --timeout and signals
// ---------------------------------------------------------------------------

test("--timeout: aborts, kills the whole child tree, releases the lock, reports not-verified/timeout", { skip: !POSIX }, async () => {
  const root = scaffold();
  const fake = fakeDotnet();
  const childFile = path.join(fake.dir, "child.pid");
  try {
    seedMap(root);
    const r = await cli(root, ["run", "--strict", "--timeout", "3", "--format", "json", "src/Lib/A.cs"], {
      IMPACT_DOTNET: fake.exe,
      FAKE_DOTNET_SLEEP: "300",
      FAKE_DOTNET_CHILD: childFile,
    });
    assert.equal(r.code, 3, r.stderr);
    const j = oneJson(r);
    assert.equal(j.status, "not-verified");
    assert.equal(j.reason, "timeout");
    assert.ok(r.ms < 30_000, `timeout honoured (took ${r.ms} ms)`);
    const grandchild = Number(fs.readFileSync(childFile, "utf8"));
    await waitFor(() => !alive(grandchild), 5000);
    assert.equal(fs.existsSync(lockFile(root)), false, "lock released");

    const soft = await cli(root, ["run", "--timeout", "0.5", "src/Lib/A.cs"], {
      IMPACT_DOTNET: fake.exe,
      FAKE_DOTNET_SLEEP: "300",
      FAKE_DOTNET_CHILD: childFile,
    });
    assert.equal(soft.code, 0, "without --strict a timeout warns and exits 0");
    assert.match(soft.stderr, /NOT VERIFIED \(timeout\)/);
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
    cleanup(root);
  }
});

test("dotnet test exiting 0 without any results is not a pass: not-verified/no-results, exit 3 strict / 0 soft", { skip: !POSIX }, async () => {
  const root = scaffold();
  const fake = fakeDotnet();
  try {
    seedMap(root);
    const env = { IMPACT_DOTNET: fake.exe, FAKE_DOTNET_NO_TRX: "1" };
    const r = await cli(root, ["run", "--strict", "--format", "json", "src/Lib/A.cs"], env);
    assert.equal(r.code, 3, r.stderr);
    const j = oneJson(r);
    assert.equal(j.status, "not-verified");
    assert.equal(j.reason, "no-results");
    assert.match(j.detail, /without writing any test results/);
    assert.match(j.detail, /Lib\.Tests\.ATests/);
    assert.deepEqual(j.summary.passed + j.summary.failed + j.summary.skipped, 0);
    const soft = await cli(root, ["run", "src/Lib/A.cs"], env);
    assert.equal(soft.code, 0, "without --strict a not-verified run warns and exits 0");
    assert.match(soft.stderr, /NOT VERIFIED \(no-results\)/);
    assert.equal(soft.stdout, "", "nothing on stdout: no pass line");
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
    cleanup(root);
  }
});

test("a test run past IMPACT_TEST_TIMEOUT: killed with its children, not-verified/timeout naming the limit", { skip: !POSIX }, async () => {
  const root = scaffold();
  const fake = fakeDotnet();
  const childFile = path.join(fake.dir, "child.pid");
  try {
    seedMap(root);
    const r = await cli(root, ["run", "--strict", "--format", "json", "src/Lib/A.cs"], {
      IMPACT_DOTNET: fake.exe,
      IMPACT_TEST_TIMEOUT: "2",
      FAKE_DOTNET_TEST_SLEEP: "300",
      FAKE_DOTNET_CHILD: childFile,
    });
    assert.equal(r.code, 3, r.stderr);
    const j = oneJson(r);
    assert.equal(j.status, "not-verified");
    assert.equal(j.reason, "timeout");
    assert.match(j.detail, /dotnet test of tests\/T\/T\.csproj ran longer than the 2 s test-run timeout \(IMPACT_TEST_TIMEOUT\)/);
    assert.ok(r.ms < 30_000, `the test-run timeout is honoured (took ${r.ms} ms)`);
    const grandchild = Number(fs.readFileSync(childFile, "utf8"));
    await waitFor(() => !alive(grandchild), 5000);
    assert.equal(fs.existsSync(lockFile(root)), false, "lock released");
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
    cleanup(root);
  }
});

for (const [sig, code] of [
  ["SIGTERM", 143],
  ["SIGINT", 130],
] as const) {
  test(`${sig} during a run: children killed, lock released, JSON emitted, shadow reusable`, { skip: !POSIX }, async () => {
    const root = scaffold();
    const fake = fakeDotnet();
    const childFile = path.join(fake.dir, "child.pid");
    try {
      seedMap(root);
      const run = spawnCli(root, ["run", "--strict", "--format", "json", "src/Lib/A.cs"], {
        IMPACT_DOTNET: fake.exe,
        FAKE_DOTNET_SLEEP: "300",
        FAKE_DOTNET_CHILD: childFile,
      });
      await waitFor(() => fs.existsSync(childFile), 30_000);
      const grandchild = Number(fs.readFileSync(childFile, "utf8"));
      run.child.kill(sig);
      const r = await run.done;
      assert.equal(r.code, code, r.stderr);
      const j = oneJson(r);
      assert.equal(j.reason, "interrupted");
      await waitFor(() => !alive(grandchild), 5000);
      assert.equal(fs.existsSync(lockFile(root)), false, "lock released");

      // The next run takes the lock and the shadow as if nothing happened.
      const next = await cli(root, ["run", "--strict", "--format", "json", "src/Lib/A.cs"], { IMPACT_DOTNET: fake.exe });
      assert.equal(next.code, 0, next.stderr);
      assert.equal(oneJson(next).status, "passed");
    } finally {
      fs.rmSync(fake.dir, { recursive: true, force: true });
      cleanup(root);
    }
  });
}

test("a stale index.lock or a broken shadow left by a killed git is recovered", { skip: !POSIX }, async () => {
  const root = scaffold();
  const fake = fakeDotnet();
  try {
    seedMap(root);
    const ok = await cli(root, ["run", "--strict", "src/Lib/A.cs"], { IMPACT_DOTNET: fake.exe });
    assert.equal(ok.code, 0, ok.stderr);
    const shadow = path.join(cacheDirFor(root), "shadow");
    const gitdir = fs.readFileSync(path.join(shadow, ".git"), "utf8").match(/gitdir:\s*(.+)/)![1].trim();
    fs.writeFileSync(path.join(gitdir, "index.lock"), "");
    gitIn(root, "commit", "--allow-empty", "-qm", "move HEAD so the shadow must check out");
    const afterLock = await cli(root, ["run", "--strict", "src/Lib/A.cs"], { IMPACT_DOTNET: fake.exe });
    assert.equal(afterLock.code, 0, afterLock.stderr);

    // A shadow whose HEAD no longer resolves is recreated.
    fs.writeFileSync(path.join(shadow, ".git"), "gitdir: /nonexistent/worktree\n");
    const afterBreak = await cli(root, ["run", "--strict", "src/Lib/A.cs"], { IMPACT_DOTNET: fake.exe });
    assert.equal(afterBreak.code, 0, afterBreak.stderr);
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// Selection robustness
// ---------------------------------------------------------------------------

test("run and affected from a subdirectory: relative file args resolve against the cwd", { skip: !POSIX }, async () => {
  const root = scaffold();
  const fake = fakeDotnet();
  try {
    seedMap(root);
    const sub = path.join(root, "src", "Lib");
    const aff = await cli(sub, ["affected", "--format", "json", "A.cs"]);
    assert.equal(aff.code, 0, aff.stderr);
    assert.deepEqual(JSON.parse(aff.stdout).changedFiles, ["src/Lib/A.cs"]);
    const run = await cli(sub, ["run", "--strict", "--format", "json", "A.cs"], { IMPACT_DOTNET: fake.exe });
    assert.equal(run.code, 0, run.stderr);
    const j = oneJson(run);
    assert.deepEqual(j.changedFiles, ["src/Lib/A.cs"]);
    assert.deepEqual(j.ranClasses, ["Lib.Tests.ATests"]);
    // Git-derived selection from a subdirectory is still repo-relative.
    fs.appendFileSync(path.join(sub, "A.cs"), "\n// edit\n");
    const derived = await cli(sub, ["affected", "--format", "json"]);
    assert.deepEqual(JSON.parse(derived.stdout).classes, ["Lib.Tests.ATests"]);
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
    cleanup(root);
  }
});

test("paths with spaces and non-ASCII characters: repo dir and file names", async () => {
  const root = scaffold("impact contract ü ");
  try {
    const name = "src/Lib/Ünï côde file.cs";
    fs.writeFileSync(path.join(root, name), "namespace Lib; public class U {}");
    gitIn(root, "add", "-A");
    gitIn(root, "commit", "-qm", "unicode");
    seedMap(root, { "Lib.Tests.ATests": ["src/Lib/A.cs"], "Lib.Tests.UTests": [name] });
    const byArg = await cli(root, ["affected", "--format", "json", name]);
    assert.equal(byArg.code, 0, byArg.stderr);
    assert.deepEqual(JSON.parse(byArg.stdout).classes, ["Lib.Tests.UTests"]);
    const byAbs = await cli(root, ["affected", "--format", "json", path.join(root, name)]);
    assert.deepEqual(JSON.parse(byAbs.stdout).classes, ["Lib.Tests.UTests"]);
    fs.appendFileSync(path.join(root, name), "\n// edit\n");
    const derived = await cli(root, ["affected", "--format", "json"]);
    const d = JSON.parse(derived.stdout);
    assert.deepEqual(d.changedFiles, [name], "git's -z output is used unquoted");
    assert.deepEqual(d.classes, ["Lib.Tests.UTests"]);
    const run = await cli(root, ["run", "--format", "json", "--wait-lock", "0"], {
      IMPACT_DOTNET: path.join(os.tmpdir(), "no-such-dir", "dotnet"),
    });
    assert.deepEqual(oneJson(run).changedFiles, [name]);
  } finally {
    cleanup(root);
  }
});

test("file args outside the repo are ignored with a note; only-outside args mean nothing affected", async () => {
  const root = scaffold();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "impact-outside-"));
  try {
    seedMap(root);
    const stray = path.join(outside, "Other.cs");
    fs.writeFileSync(stray, "class Other {}");
    const r = await cli(root, ["run", "--strict", "--format", "json", stray, "../../etc/passwd"]);
    assert.equal(r.code, 0, r.stderr);
    const j = oneJson(r);
    assert.equal(j.status, "nothing-affected");
    assert.match(r.stderr, /ignoring 2 path\(s\) outside the repository/);
    const mixed = await cli(root, ["affected", "--format", "json", stray, "src/Lib/A.cs"]);
    assert.deepEqual(JSON.parse(mixed.stdout).changedFiles, ["src/Lib/A.cs"]);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    cleanup(root);
  }
});

test("deleted and renamed files: as args and from git still select the tests that covered them", async () => {
  const root = scaffold();
  try {
    seedMap(root);
    fs.rmSync(path.join(root, "src", "Lib", "A.cs"));
    const deleted = await cli(root, ["affected", "--format", "json", "src/Lib/A.cs"]);
    assert.deepEqual(JSON.parse(deleted.stdout).classes, ["Lib.Tests.ATests"]);
    const derivedDel = await cli(root, ["affected", "--format", "json"]);
    assert.deepEqual(JSON.parse(derivedDel.stdout).classes, ["Lib.Tests.ATests"]);
    gitIn(root, "checkout", "--", "src/Lib/A.cs");
    gitIn(root, "mv", "src/Lib/A.cs", "src/Lib/A2.cs");
    const renamed = await cli(root, ["affected", "--format", "json"]);
    const r = JSON.parse(renamed.stdout);
    assert.ok(r.changedFiles.includes("src/Lib/A.cs"), "rename origin is part of the change set");
    // The new path is unmapped, so its test project runs in full (which
    // covers ATests; the class itself is folded into the project run).
    assert.deepEqual(r.projects, ["T"]);
  } finally {
    cleanup(root);
  }
});

test("detached HEAD and no upstream/remote: default selection is the dirty tree; doctor says so", async () => {
  const root = scaffold();
  try {
    seedMap(root);
    gitIn(root, "checkout", "-q", "--detach");
    fs.appendFileSync(path.join(root, "src", "Lib", "A.cs"), "\n// edit\n");
    const r = await cli(root, ["affected", "--format", "json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).classes, ["Lib.Tests.ATests"]);
    const doctor = await cli(root, ["doctor", "--format", "json"]);
    const d = JSON.parse(doctor.stdout);
    assert.equal(d.head.detached, true);
    assert.equal(d.base.ref, null);
    assert.equal(d.base.source, "none");
    const text = await cli(root, ["doctor"]);
    assert.match(text.stdout, /base:\s+none detected/);
    assert.match(text.stdout, /\(detached\)/);
  } finally {
    cleanup(root);
  }
});

test("shallow clone without the merge base: --base cannot be diffed → not-verified, never a silent pass", async () => {
  const origin = scaffold();
  const cloneParent = fs.mkdtempSync(path.join(os.tmpdir(), "impact-shallow-"));
  const clone = path.join(cloneParent, "repo");
  try {
    gitIn(origin, "checkout", "-q", "-b", "feature");
    fs.appendFileSync(path.join(origin, "src", "Lib", "A.cs"), "\n// feature\n");
    gitIn(origin, "commit", "-qam", "feature edit");
    gitIn(origin, "checkout", "-q", "main");
    fs.writeFileSync(path.join(origin, "README.md"), "main moved\n");
    gitIn(origin, "add", "-A");
    gitIn(origin, "commit", "-qm", "main moves on");
    execFileSync("git", ["clone", "-q", "--depth", "1", "--branch", "feature", `file://${origin}`, clone]);
    gitIn(clone, "fetch", "-q", "--depth", "1", "origin", "main:refs/remotes/origin/main");
    seedMap(clone);

    const r = await cli(clone, ["run", "--strict", "--format", "json", "--base", "origin/main"]);
    assert.equal(r.code, 3, r.stderr);
    const j = oneJson(r);
    assert.equal(j.reason, "base-diff-failed");
    assert.match(j.detail, /cannot diff origin\/main\.\.\.HEAD/);
    const aff = await cli(clone, ["affected", "--base", "origin/main"]);
    assert.match(aff.stderr, /warning: cannot diff origin\/main\.\.\.HEAD/);
    const doctor = JSON.parse((await cli(clone, ["doctor", "--format", "json"])).stdout);
    assert.equal(doctor.head.shallow, true);
  } finally {
    fs.rmSync(cacheDirFor(clone), { recursive: true, force: true });
    fs.rmSync(cloneParent, { recursive: true, force: true });
    cleanup(origin);
  }
});

test("repo with no commits: affected works, run reports no-commits, build-map explains, doctor says so", { skip: !POSIX }, async () => {
  const root = scaffold("impact-unborn-", { commit: false });
  const fake = fakeDotnet();
  try {
    const cold = await cli(root, ["run", "--strict", "--format", "json", "--no-build-map"]);
    assert.equal(cold.code, 3);
    assert.equal(oneJson(cold).reason, "no-map");
    // The automatic map build needs a commit to build: it says so up front.
    const auto = await cli(root, ["run", "--strict", "--format", "json"], { IMPACT_DOTNET: fake.exe });
    assert.equal(auto.code, 3);
    assert.equal(oneJson(auto).reason, "no-commits");
    seedMap(root);
    const aff = await cli(root, ["affected", "--format", "json"]);
    assert.equal(aff.code, 0, aff.stderr);
    // Everything is untracked, unmapped files included: the project runs in full.
    assert.deepEqual(JSON.parse(aff.stdout).projects, ["T"]);
    const run = await cli(root, ["run", "--strict", "--format", "json"], { IMPACT_DOTNET: fake.exe });
    assert.equal(run.code, 3, run.stderr);
    assert.equal(oneJson(run).reason, "no-commits");
    const bm = await cli(root, ["build-map", "--refresh"]);
    assert.equal(bm.code, 1);
    assert.match(bm.stderr, /no commits yet/);
    const doctor = await cli(root, ["doctor"]);
    assert.match(doctor.stdout, /HEAD:\s+no commits yet/);
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
    cleanup(root);
  }
});

test("no .NET projects: run says nothing affected / no map; doctor counts 0 projects", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "impact-noproj-"));
  const root = path.join(parent, "repo");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "index.js"), "1\n");
  gitIn(root, "init", "-q");
  gitIn(root, "add", "-A");
  gitIn(root, "commit", "-qm", "init");
  try {
    fs.appendFileSync(path.join(root, "index.js"), "2\n");
    const r = await cli(root, ["run", "--strict", "--format", "json"]);
    assert.equal(r.code, 3);
    assert.equal(oneJson(r).reason, "no-map");
    seedMap(root);
    const mapped = await cli(root, ["run", "--strict", "--format", "json"]);
    assert.equal(mapped.code, 0, mapped.stderr);
    assert.equal(oneJson(mapped).status, "nothing-affected");
    const d = JSON.parse((await cli(root, ["doctor", "--format", "json"])).stdout);
    assert.deepEqual(d.projects, { total: 0, test: 0 });
  } finally {
    cleanup(root);
  }
});

test("stdout closed early (EPIPE): no crash, no stack trace, exit code unaffected", async () => {
  const root = scaffold();
  try {
    const many: Record<string, string[]> = {};
    for (let i = 0; i < 5000; i++) many[`Lib.Tests.Generated.SomeLongishTestClassName${i}`] = ["src/Lib/A.cs"];
    seedMap(root, many);
    const { child, done } = spawnCli(root, ["affected", "src/Lib/A.cs"]);
    child.stdout!.once("data", () => child.stdout!.destroy());
    const r = await done;
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /EPIPE|Error|at /);
  } finally {
    cleanup(root);
  }
});

test("very large change sets: 20 000 file args and 3 000 untracked files", { skip: !POSIX }, async () => {
  const root = scaffold();
  const fake = fakeDotnet();
  try {
    seedMap(root);
    const args = Array.from({ length: 20_000 }, (_, i) => `src/Gen/F${i}.txt`);
    const aff = await cli(root, ["affected", "--format", "json", "src/Lib/A.cs", ...args]);
    assert.equal(aff.code, 0, aff.stderr);
    const a = JSON.parse(aff.stdout);
    assert.deepEqual(a.classes, ["Lib.Tests.ATests"]);
    assert.equal(a.changedFiles.length, 20_001);
    assert.ok(aff.ms < 30_000, `took ${aff.ms} ms`);

    fs.mkdirSync(path.join(root, "src", "Gen"), { recursive: true });
    for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(root, "src", "Gen", `G${i}.txt`), "x");
    fs.appendFileSync(path.join(root, "src", "Lib", "A.cs"), "\n// edit\n");
    const run = await cli(root, ["run", "--strict", "--format", "json"], { IMPACT_DOTNET: fake.exe });
    assert.equal(run.code, 0, run.stderr);
    const j = oneJson(run);
    assert.equal(j.status, "passed");
    assert.equal(j.changedFiles.length, 3001);
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
    cleanup(root);
  }
});

test("doctor: map, lock holder, base and dotnet in text and JSON", async () => {
  const root = scaffold();
  const holder = execFile("sleep", ["60"]);
  try {
    seedMap(root);
    fs.writeFileSync(lockFile(root), String(holder.pid));
    const r = await cli(root, ["doctor", "--format", "json"]);
    assert.equal(r.code, 0, r.stderr);
    const d = JSON.parse(r.stdout);
    assert.equal(d.schema, 1);
    assert.equal(d.repoRoot, fs.realpathSync(root));
    assert.equal(d.cacheDir, cacheDirFor(fs.realpathSync(root)));
    assert.equal(d.map.present, true);
    assert.equal(d.map.classes, 1);
    assert.equal(typeof d.map.ageSeconds, "number");
    assert.deepEqual(d.lock, { held: true, pid: holder.pid, ageSeconds: d.lock.ageSeconds, stale: false });
    assert.ok("version" in d.dotnet && "path" in d.dotnet);
    assert.equal(d.sessions.usedByCli, false);
    const text = await cli(root, ["doctor"]);
    assert.match(text.stdout, new RegExp(`lock:\\s+held by pid ${holder.pid}`));
    assert.match(text.stdout, /map:\s+1 test classes/);
    const bad = await cli(root, ["doctor", "--format", "lines"]);
    assert.equal(bad.code, 2);
  } finally {
    holder.kill();
    cleanup(root);
  }
});

// ---------------------------------------------------------------------------
// Real SDK: passed / failed / build-failed with locations
// ---------------------------------------------------------------------------

test("real run: JSON passed, failed (file:line), build-failed (buildErrors); human output compact", { timeout: 900_000 }, async () => {
  const { dotnetOrNull } = await import("./deltas-helper");
  if (!dotnetOrNull()) return;
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "impact-contract-real-"));
  const root = path.join(parent, "repo");
  fs.mkdirSync(path.join(root, "src", "Calc"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests", "Calc.Tests"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "Calc", "Calc.csproj"),
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>'
  );
  const calc = path.join(root, "src", "Calc", "Calc.cs");
  const GOOD = "namespace Calc;\n\npublic static class Calculator\n{\n    public static int Add(int a, int b)\n    {\n        return a + b;\n    }\n}\n";
  fs.writeFileSync(calc, GOOD);
  fs.writeFileSync(
    path.join(root, "tests", "Calc.Tests", "Calc.Tests.csproj"),
    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework><IsPackable>false</IsPackable></PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />
    <PackageReference Include="xunit" Version="2.9.0" />
    <PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" />
    <ProjectReference Include="../../src/Calc/Calc.csproj" />
  </ItemGroup>
</Project>`
  );
  fs.writeFileSync(
    path.join(root, "tests", "Calc.Tests", "CalcTests.cs"),
    "using Xunit;\n\nnamespace Calc.Tests;\n\npublic class CalcTests\n{\n    [Fact]\n    public void Adds()\n    {\n        Assert.Equal(5, Calc.Calculator.Add(2, 3));\n    }\n}\n"
  );
  gitIn(root, "init", "-q");
  gitIn(root, "add", "-A");
  gitIn(root, "commit", "-qm", "init");
  fs.mkdirSync(cacheDirFor(root), { recursive: true });
  fs.writeFileSync(
    path.join(cacheDirFor(root), "impact-map.json"),
    JSON.stringify({
      version: 1,
      entries: {
        "Calc.Tests.CalcTests": {
          csproj: "tests/Calc.Tests/Calc.Tests.csproj",
          files: ["src/Calc/Calc.cs"],
          source: "coverage",
          updatedAt: new Date().toISOString(),
        },
      },
    })
  );
  try {
    const green = await cli(root, ["run", "--strict", "--format", "json", "src/Calc/Calc.cs"]);
    assert.equal(green.code, 0, green.stderr.slice(0, 2000));
    const g = oneJson(green);
    assertKeyOrder(g);
    assert.equal(g.status, "passed");
    assert.equal(g.summary.passed, 1);
    assert.equal(g.fastPath, "off", "the CLI wires no warm sessions");
    assert.deepEqual(g.ranClasses, ["Calc.Tests.CalcTests"]);
    const greenText = await cli(root, ["run", "src/Calc/Calc.cs"]);
    assert.match(greenText.stdout, /^1\/1 passed \(1 classes, [\d.]+s\)\n$/, "one line on success");

    fs.writeFileSync(calc, GOOD.replace("return a + b;", "return a - b;"));
    const red = await cli(root, ["run", "--strict", "--format", "json", "src/Calc/Calc.cs"]);
    assert.equal(red.code, 1, red.stderr.slice(0, 2000));
    const r = oneJson(red);
    assert.equal(r.status, "failed");
    assert.equal(r.summary.failed, 1);
    assert.equal(r.failures.length, 1);
    assert.equal(r.failures[0].class, "Calc.Tests.CalcTests");
    assert.match(r.failures[0].test, /Adds/);
    assert.equal(r.failures[0].file, "tests/Calc.Tests/CalcTests.cs");
    assert.equal(r.failures[0].line, 10, "the assert line from the stack trace");
    assert.match(r.failures[0].message, /Assert\.Equal\(\) Failure/);
    assert.ok(r.failures[0].message.length <= 520);
    const redText = await cli(root, ["run", "src/Calc/Calc.cs"]);
    assert.equal(redText.code, 1);
    assert.match(redText.stdout, /FAIL \S*Adds\s+tests\/Calc\.Tests\/CalcTests\.cs:10/);

    fs.writeFileSync(calc, GOOD.replace("return a + b;", "return a + b"));
    const broken = await cli(root, ["run", "--strict", "--format", "json", "src/Calc/Calc.cs"]);
    assert.equal(broken.code, 1, broken.stderr.slice(0, 2000));
    const b = oneJson(broken);
    assert.equal(b.status, "build-failed");
    assert.ok(b.buildErrors.length >= 1, JSON.stringify(b));
    assert.equal(b.buildErrors[0].file, "src/Calc/Calc.cs");
    assert.equal(b.buildErrors[0].line, 7);
    assert.equal(b.buildErrors[0].code, "CS1002");
    const brokenText = await cli(root, ["run", "src/Calc/Calc.cs"]);
    assert.match(brokenText.stdout, /BUILD FAILED\nsrc\/Calc\/Calc\.cs:7:\d+: error CS1002/);
  } finally {
    cleanup(root);
  }
});

test("--version prints the package version and --help prints usage, both exit 0", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")) as { version: string };
  for (const flag of ["--version", "-v", "version"]) {
    const r = await cli(os.tmpdir(), [flag]);
    assert.equal(r.code, 0, flag);
    assert.equal(r.stdout.trim(), pkg.version, flag);
  }
  for (const flag of ["--help", "-h", "help"]) {
    const r = await cli(os.tmpdir(), [flag]);
    assert.equal(r.code, 0, flag);
    assert.match(r.stdout, /^usage: impact /, flag);
    assert.equal(r.stderr, "", flag);
  }
});

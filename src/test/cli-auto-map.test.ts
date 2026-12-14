import * as assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parseCliArgs, validateCommandArgs } from "../core/cliArgs";
import { gitHookScript } from "../core/cliInit";
import { emptyReport, executeRun, orderedReport, planRun, RunReport } from "../core/cliRun";
import { Runner } from "../core/runner";
import { ServeDaemon } from "../core/serve/daemon";
import { readServeInfo } from "../core/serve/protocol";
import { executeRunServed } from "../core/serve/serveCli";
import { cacheDirFor } from "../core/util";
import { dotnetOrNull } from "./deltas-helper";

/**
 * `impact run` in a checkout without an impact map builds the map first
 * (seeding from a sibling checkout when there is one) and returns a real
 * verdict, instead of not-verified/no-map. --no-build-map and
 * IMPACT_NO_AUTO_MAP=1 keep the old answer. The real-SDK tests drive the
 * CLI binary on the small scaffold fixture: concurrent first runs, a seeded
 * worktree, --timeout during the map build and the resumed run after it, a
 * compile error, and the `impact serve` daemon path.
 */

const CLI = path.join(__dirname, "..", "cli.js");
const SCAFFOLD = path.join(__dirname, "..", "..", "bench", "scaffold.mjs");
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

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

function cli(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<CliResult> {
  const t0 = Date.now();
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, ...env } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - t0 })));
}

/** stdout must be exactly one JSON object (one line): the --format json promise. */
function oneJson(r: CliResult): RunReport {
  const lines = r.stdout.split("\n").filter((l) => l.length > 0);
  assert.equal(lines.length, 1, `stdout must be exactly one JSON line, got:\n${r.stdout}\nstderr:\n${r.stderr}`);
  const obj = JSON.parse(lines[0]);
  assert.equal(obj.schema, 1);
  return obj;
}

/** A committed repo with a test project but no impact map (no dotnet needed). */
function tinyRepo(): string {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "impact-automap-"));
  const root = path.join(parent, "repo");
  fs.mkdirSync(path.join(root, "src", "Lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests", "T"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "Lib", "Lib.csproj"), `<Project Sdk="Microsoft.NET.Sdk"></Project>`);
  fs.writeFileSync(path.join(root, "src", "Lib", "A.cs"), "namespace Lib; public class A {}");
  fs.writeFileSync(
    path.join(root, "tests", "T", "T.csproj"),
    `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>` +
      `<PackageReference Include="xunit" Version="2.9.0" />` +
      `<ProjectReference Include="../../src/Lib/Lib.csproj" />` +
      `</ItemGroup></Project>`
  );
  fs.writeFileSync(path.join(root, "tests", "T", "ATests.cs"), "namespace Lib.Tests; public class ATests {}");
  gitIn(root, "init", "-q", "-b", "main");
  gitIn(root, "add", "-A");
  gitIn(root, "commit", "-qm", "init");
  return fs.realpathSync(root);
}

/** The small scaffold fixture (real SDK), committed, no map. */
function scaffoldRepo(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-automap-real-")));
  execFileSync(process.execPath, [SCAFFOLD, root, "small"], { stdio: "ignore" });
  return root;
}

function dropCache(root: string): void {
  fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  try {
    execFileSync("git", ["worktree", "prune"], { cwd: root, stdio: "ignore" });
  } catch {
    /* not a repo any more */
  }
}

function cleanup(root: string, parentToo = false): void {
  dropCache(root);
  fs.rmSync(parentToo ? path.dirname(root) : root, { recursive: true, force: true });
}

/**
 * A directory holding a `dotnet` that waits `seconds` before it becomes the
 * real one (POSIX). Kept outside the repository's working tree.
 */
function slowDotnetDir(root: string, seconds: number): string {
  const found = dotnetOrNull();
  const real = found === "dotnet" ? execFileSync("sh", ["-c", "command -v dotnet"], { encoding: "utf8" }).trim() : found!;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impact-slow-dotnet-"));
  slowDotnetDirs.set(root, dir);
  const shim = path.join(dir, "dotnet");
  fs.writeFileSync(shim, `#!/bin/sh\nsleep ${seconds}\nexec '${real.replace(/'/g, "'\\''")}' "$@"\n`);
  fs.chmodSync(shim, 0o755);
  return dir;
}
const slowDotnetDirs = new Map<string, string>();

const SUPPORT = "src/Core/Support.cs";
function editSupport(root: string, n: number, boom = false): void {
  const file = path.join(root, SUPPORT);
  const text = fs.readFileSync(file, "utf8");
  fs.writeFileSync(
    file,
    text.replace(
      /int n = x \+ \d+;( if \(x > 0\) throw new System\.Exception\("boom"\);)?/,
      `int n = x + ${n};${boom ? ' if (x > 0) throw new System.Exception("boom");' : ""}`
    )
  );
}

// ---------------------------------------------------------------------------
// No dotnet needed
// ---------------------------------------------------------------------------

test("--no-build-map is a run flag (and only a run flag)", () => {
  assert.deepEqual(validateCommandArgs(parseCliArgs(["run", "--no-build-map", "a.cs"])), []);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["build-map", "--no-build-map"])), ["--no-build-map is not valid for build-map"]);
});

test("opt-out keeps the old answer: --no-build-map and IMPACT_NO_AUTO_MAP=1 report not-verified/no-map", async () => {
  const root = tinyRepo();
  try {
    for (const [args, env] of [
      [["--no-build-map"], {}],
      [[], { IMPACT_NO_AUTO_MAP: "1" }],
    ] as Array<[string[], NodeJS.ProcessEnv]>) {
      const strict = await cli(root, ["run", "--strict", "--format", "json", ...args, "src/Lib/A.cs"], env);
      assert.equal(strict.code, 3, strict.stderr);
      const r = oneJson(strict);
      assert.equal(r.status, "not-verified");
      assert.equal(r.reason, "no-map");
      assert.match(r.detail ?? "", /impact build-map/);
      assert.equal(r.autoMap, undefined);
      assert.equal(strict.stderr, "", "JSON mode: nothing on stderr when nothing was built");
      const soft = await cli(root, ["run", ...args, "src/Lib/A.cs"], env);
      assert.equal(soft.code, 0);
      assert.match(soft.stderr, /NOT VERIFIED \(no-map\).*impact build-map/);
    }
    assert.equal(fs.existsSync(path.join(cacheDirFor(root), "shadow")), false, "the opt-out never touched the shadow");
  } finally {
    cleanup(root, true);
  }
});

test("hooks never build the map: the Claude Code hook reports no-map, generated git hooks pass --no-build-map", async () => {
  const root = tinyRepo();
  try {
    const file = path.join(root, "src", "Lib", "A.cs");
    fs.appendFileSync(file, "\n// edit\n");
    const payload = JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: file }, cwd: root });
    const res = spawnSync(process.execPath, [CLI, "hook", "claude-code", "--timeout", "30", "--no-daemon"], {
      input: payload,
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.decision, undefined, "not a block");
    assert.match(out.hookSpecificOutput.additionalContext, /not verified \(no-map.*does not build it.*`impact run` once/);
    assert.equal(fs.existsSync(path.join(cacheDirFor(root), "shadow")), false, "nothing was built");
    for (const kind of ["pre-commit", "pre-push"] as const) assert.match(gitHookScript(kind, "impact"), / --no-build-map$/m);
  } finally {
    cleanup(root, true);
  }
});

test("hooks without a map: a json edit outside every project stays silent, project content gets the no-map note", async () => {
  const root = tinyRepo();
  try {
    fs.mkdirSync(path.join(root, ".claude"));
    fs.mkdirSync(path.join(root, "docs"));
    const files = {
      stray: [path.join(root, "package.json"), path.join(root, ".claude", "settings.json"), path.join(root, "docs", "openapi.json")],
      content: path.join(root, "src", "Lib", "appsettings.json"),
    };
    for (const f of [...files.stray, files.content]) fs.writeFileSync(f, "{}\n");
    const hook = (file: string) =>
      spawnSync(process.execPath, [CLI, "hook", "claude-code", "--timeout", "30", "--no-daemon"], {
        input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: file }, cwd: root }),
        encoding: "utf8",
        timeout: 120_000,
      });
    for (const f of files.stray) {
      const res = hook(f);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, "", f);
    }
    const res = hook(files.content);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.decision, undefined, "not a block");
    assert.match(out.hookSpecificOutput.additionalContext, /edit to src\/Lib\/appsettings\.json was not verified \(no-map/);
  } finally {
    cleanup(root, true);
  }
});

test("planRun: a checkout without a map needs the map build only when autoMap is on", async () => {
  const root = tinyRepo();
  try {
    const off = await planRun(new Runner(root), { files: ["src/Lib/A.cs"], cwd: root });
    assert.equal(off.kind, "decided");
    assert.equal(off.kind === "decided" && off.report.reason, "no-map");
    if (dotnetOrNull()) {
      const on = await planRun(new Runner(root), { files: ["src/Lib/A.cs"], cwd: root, autoMap: true });
      assert.equal(on.kind, "needs-map");
      assert.deepEqual(on.kind === "needs-map" && on.changed, ["src/Lib/A.cs"]);
    }
    // Nothing changed: verified without building anything.
    const clean = await planRun(new Runner(root), { cwd: root, autoMap: true });
    assert.equal(clean.kind === "decided" && clean.report.status, "nothing-affected");
  } finally {
    cleanup(root, true);
  }
});

test("autoMap with no test projects: no-map without building (nothing to map)", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "impact-automap-noproj-"));
  const root = path.join(parent, "repo");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "index.js"), "1\n");
  gitIn(root, "init", "-q");
  gitIn(root, "add", "-A");
  gitIn(root, "commit", "-qm", "init");
  try {
    fs.appendFileSync(path.join(root, "index.js"), "2\n");
    const r = await executeRun(new Runner(root), { autoMap: true });
    assert.equal(r.reason, "no-map");
    assert.match(r.detail ?? "", /no test projects/);
    assert.equal(fs.existsSync(path.join(cacheDirFor(root), "shadow")), false);
  } finally {
    cleanup(root, true);
  }
});

test("the JSON report: autoMap is an optional trailing field, schema stays 1", () => {
  const r = orderedReport({
    ...emptyReport(),
    status: "passed",
    fastPath: "off",
    autoMap: { action: "built", classes: 3, durationMs: 1200 },
  });
  assert.equal(r.schema, 1);
  assert.deepEqual(Object.keys(r).slice(-2), ["fastPath", "autoMap"]);
  assert.deepEqual(r.autoMap, { action: "built", classes: 3, durationMs: 1200 });
  assert.equal("autoMap" in orderedReport(emptyReport()), false);
});

test("daemon: map-build progress is relayed live, other progress replayed with the report", async () => {
  const root = tinyRepo();
  const events: string[] = [];
  let releaseRun: () => void = () => undefined;
  const gate = new Promise<void>((r) => (releaseRun = r));
  const d = new ServeDaemon(root, {
    idleMinutes: 0,
    residents: false,
    embedded: true,
    log: () => undefined,
    executeImpl: async (_r, opts) => {
      assert.equal(opts.autoMap, true, "autoMap travels to the daemon");
      opts.onProgress?.("impact map [0s]: building solution", true);
      await gate;
      opts.onProgress?.("running 1 mapped test classes");
      return { ...emptyReport(), status: "passed", autoMap: { action: "built", classes: 1, durationMs: 5 } };
    },
  });
  await d.start();
  try {
    const running = executeRunServed(parseCliArgs(["run", "src/Lib/A.cs"]), new Runner(root), {
      files: ["src/Lib/A.cs"],
      cwd: root,
      autoMap: true,
      onProgress: (l, live) => events.push(`${live ? "live" : "replay"}: ${l}`),
    });
    // The live line arrives while the run is still going.
    const t0 = Date.now();
    while (events.length === 0 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(events, ["live: impact map [0s]: building solution"]);
    releaseRun();
    const report = await running;
    assert.equal(report.status, "passed");
    assert.equal(report.autoMap?.action, "built");
    assert.deepEqual(events, ["live: impact map [0s]: building solution", "replay: running 1 mapped test classes"]);
  } finally {
    releaseRun();
    await d.shutdown("test");
    cleanup(root, true);
  }
});

// ---------------------------------------------------------------------------
// Real SDK
// ---------------------------------------------------------------------------

test(
  "fresh checkout, real SDK: concurrent first runs build the map once and both return real verdicts; then a seeded worktree",
  { timeout: 20 * 60_000, skip: !POSIX },
  async () => {
    if (!dotnetOrNull()) return;
    const root = scaffoldRepo();
    let wt: string | undefined;
    try {
      editSupport(root, 2, true); // every test of T0 runs Support.Do: they fail
      const args = ["run", "--strict", "--format", "json", "--no-daemon", "--wait-lock", "900", SUPPORT];
      const [a, b] = await Promise.all([cli(root, args), cli(root, args)]);
      const ra = oneJson(a);
      const rb = oneJson(b);
      for (const [r, res] of [
        [ra, a],
        [rb, b],
      ] as const) {
        assert.equal(r.status, "failed", `${JSON.stringify(r)}\n${res.stderr.slice(-3000)}`);
        assert.equal(res.code, 1);
        assert.ok(r.summary.failed > 0);
      }
      const builders = [ra, rb].filter((r) => r.autoMap);
      assert.equal(builders.length, 1, "exactly one of the two runs built the map");
      assert.equal(builders[0].autoMap!.action, "built");
      assert.ok(builders[0].autoMap!.classes > 0);
      const builderErr = ra.autoMap ? a.stderr : b.stderr;
      assert.match(builderErr, /no impact map for this checkout yet; building it once/);
      assert.match(builderErr, /impact map \[\d+s\]: built: \d+ test classes/);
      assert.deepEqual(ra.ranClasses, rb.ranClasses);

      // The map is there now: the next run neither builds nor announces it.
      editSupport(root, 3);
      const green = await cli(root, args);
      const g = oneJson(green);
      assert.equal(g.status, "passed", green.stderr.slice(-3000));
      assert.equal(green.code, 0);
      assert.equal(g.autoMap, undefined);
      assert.doesNotMatch(green.stderr, /impact map/);

      // A new worktree of the same repository: its first run seeds from this
      // checkout's cache, then (re)builds what the seed could not vouch for.
      wt = path.join(path.dirname(root), `${path.basename(root)}-wt`);
      gitIn(root, "worktree", "add", "-q", "--detach", wt, "HEAD");
      editSupport(wt, 4);
      const first = await cli(wt, args);
      const f = oneJson(first);
      assert.equal(f.status, "passed", first.stderr.slice(-3000));
      assert.ok(f.autoMap, "the worktree's first run created its map");
      assert.ok(["built", "seeded"].includes(f.autoMap!.action));
      assert.match(first.stderr, /seeded from /, "seeded from the sibling checkout");
    } finally {
      if (wt) {
        dropCache(wt);
        fs.rmSync(wt, { recursive: true, force: true });
      }
      cleanup(root);
    }
  }
);

test(
  "fresh checkout, real SDK: --timeout during the map build is not-verified/timeout; the next run resumes and reports a compile error as build-failed",
  { timeout: 20 * 60_000, skip: !POSIX },
  async () => {
    if (!dotnetOrNull()) return;
    const root = scaffoldRepo();
    try {
      editSupport(root, 2);
      // With a warm build server the whole map build of this fixture can end
      // within a few seconds, and a timeout that lands after it reports the
      // run, not the map build. A dotnet that starts late keeps the first
      // build step in flight when the budget runs out.
      const cut = await cli(root, ["run", "--strict", "--format", "json", "--no-daemon", "--timeout", "4", SUPPORT], {
        PATH: `${slowDotnetDir(root, 8)}${path.delimiter}${process.env.PATH ?? ""}`,
      });
      const c = oneJson(cut);
      assert.equal(c.status, "not-verified", JSON.stringify(c));
      assert.equal(c.reason, "timeout");
      assert.match(c.detail ?? "", /impact map build/, cut.stderr.slice(-3000));
      assert.equal(cut.code, 3);
      assert.ok(cut.ms < (4 + 45 + 15) * 1000, `ended within the timeout + 45 s grace (${cut.ms} ms)`);
      assert.match(cut.stderr, /building it once/, "the map build was announced on stderr");
      assert.equal(fs.existsSync(path.join(cacheDirFor(root), "shadow.lock")), false, "lock released");

      // Resume, now with a compile error in the changed file.
      const file = path.join(root, SUPPORT);
      const good = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, good.replace(/int n = x \+ \d+;/, "int n = x + 5"));
      const broken = await cli(root, ["run", "--strict", "--format", "json", "--no-daemon", SUPPORT]);
      const b = oneJson(broken);
      assert.equal(b.status, "build-failed", `${JSON.stringify(b)}\n${broken.stderr.slice(-3000)}`);
      assert.equal(broken.code, 1);
      assert.ok(b.buildErrors.some((e) => e.file === SUPPORT && e.code === "CS1002"), JSON.stringify(b.buildErrors));

      // Fixed: a verified pass.
      fs.writeFileSync(file, good);
      editSupport(root, 6);
      const fixed = await cli(root, ["run", "--strict", "--format", "json", "--no-daemon", SUPPORT]);
      const fx = oneJson(fixed);
      assert.equal(fx.status, "passed", `${JSON.stringify(fx)}\n${fixed.stderr.slice(-3000)}`);
      assert.equal(fixed.code, 0);
    } finally {
      const shim = slowDotnetDirs.get(root);
      if (shim) fs.rmSync(shim, { recursive: true, force: true });
      cleanup(root);
    }
  }
);

test(
  "fresh checkout, real SDK, run --daemon: the daemon builds the map, progress streams live, real verdict",
  { timeout: 20 * 60_000, skip: !POSIX },
  async () => {
    if (!dotnetOrNull()) return;
    const root = scaffoldRepo();
    try {
      editSupport(root, 2, true);
      const r = await cli(root, ["run", "--strict", "--format", "json", "--daemon", SUPPORT]);
      const j = oneJson(r);
      assert.equal(j.status, "failed", `${JSON.stringify(j)}\n${r.stderr.slice(-3000)}`);
      assert.equal(r.code, 1);
      assert.equal(j.autoMap?.action, "built");
      assert.ok(readServeInfo(root), "a daemon was started for the run");
      assert.doesNotMatch(r.stderr, /running in-process|daemon unavailable/, "the daemon gave the verdict");
      // Relayed live from the daemon (cliRun progress lines marked live).
      assert.match(r.stderr, /no impact map for this checkout yet/);
      assert.match(r.stderr, /impact map \[\d+s\]: built: /);

      editSupport(root, 3);
      const green = await cli(root, ["run", "--strict", "--format", "json", "--daemon", SUPPORT]);
      const g = oneJson(green);
      assert.equal(g.status, "passed", green.stderr.slice(-3000));
      assert.equal(g.autoMap, undefined);
    } finally {
      await cli(root, ["serve", "--stop"]);
      cleanup(root);
    }
  }
);

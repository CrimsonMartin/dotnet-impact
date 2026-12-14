import * as assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { RunReport } from "../core/cliRun";
import { cacheDirFor } from "../core/util";
import { dotnetOrNull } from "./deltas-helper";

/**
 * A Directory.Build.props next to the solution, real SDK, real processes.
 * It sits above every project directory, so no project owns it: `impact run`
 * used to answer nothing-affected (exit 0) and build nothing for an edit to
 * it, and later runs reused binaries built without it. Now the edit rebuilds
 * the projects it applies to and runs their test projects in full, through
 * the CLI and through the Claude Code hook, while an unrelated json at the
 * repository root still runs nothing.
 */

const CLI = path.join(__dirname, "..", "cli.js");
const SCAFFOLD = path.join(__dirname, "..", "..", "bench", "scaffold.mjs");
const POSIX = process.platform !== "win32";
const VCS_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cli(cwd: string, args: string[], stdin?: string): Promise<CliResult> {
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env: process.env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.stdin.end(stdin ?? "");
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
}

function oneJson(r: CliResult): RunReport {
  const lines = r.stdout.split("\n").filter((l) => l.length > 0);
  assert.equal(lines.length, 1, `stdout must be exactly one JSON line, got:\n${r.stdout}\nstderr:\n${r.stderr.slice(-3000)}`);
  return JSON.parse(lines[0]);
}

const PROPS = "Directory.Build.props";
const EMPTY_PROPS = "<Project>\n  <PropertyGroup>\n  </PropertyGroup>\n</Project>\n";
const FLIP_PROPS =
  "<Project>\n  <PropertyGroup>\n    <DefineConstants>$(DefineConstants);IMPACT_FLIP</DefineConstants>\n  </PropertyGroup>\n</Project>\n";

/** The small scaffold, with Support.Do (which every T0 test calls) throwing when IMPACT_FLIP is defined. */
function scaffold(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-shared-build-e2e-")));
  execFileSync(process.execPath, [SCAFFOLD, root, "small"], { stdio: "ignore" });
  fs.writeFileSync(path.join(root, PROPS), EMPTY_PROPS);
  const support = path.join(root, "src", "Core", "Support.cs");
  fs.writeFileSync(
    support,
    fs
      .readFileSync(support, "utf8")
      .replace(
        /(int n = x \+ 1;\s*return n;)/,
        '\n#if IMPACT_FLIP\n        throw new System.InvalidOperationException("flipped");\n#else\n        $1\n#endif\n'
      )
  );
  assert.match(fs.readFileSync(support, "utf8"), /#if IMPACT_FLIP/);
  const vcs = (...args: string[]) => execFileSync("git", args, { cwd: root, env: { ...process.env, ...VCS_ENV }, stdio: "ignore" });
  vcs("add", "-A");
  vcs("commit", "-qm", "props");
  return root;
}

function cleanup(root: string): void {
  fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test(
  "real SDK: an edit to a Directory.Build.props above every project rebuilds them and runs their tests; a repo-root json runs nothing",
  { timeout: 20 * 60_000, skip: !POSIX },
  async () => {
    if (!dotnetOrNull()) return;
    const root = scaffold();
    try {
      const map = await cli(root, ["build-map"]);
      assert.equal(map.code, 0, map.stderr.slice(-3000));
      const run = (...files: string[]) => cli(root, ["run", "--strict", "--format", "json", "--no-daemon", ...files]);

      // An unrelated json at the repository root: still nothing affected.
      fs.writeFileSync(path.join(root, "renovate.json"), "{}");
      const unrelated = await run("renovate.json");
      const u = oneJson(unrelated);
      assert.equal(u.status, "nothing-affected", JSON.stringify(u));
      assert.equal(unrelated.code, 0);
      assert.deepEqual(u.fallbackProjects, []);

      // The props flips the #if: every T0 test now throws. Before the fix:
      // nothing-affected, exit 0.
      fs.writeFileSync(path.join(root, PROPS), FLIP_PROPS);
      const red = await run(PROPS);
      const r = oneJson(red);
      assert.equal(r.status, "failed", `${JSON.stringify(r)}\n${red.stderr.slice(-3000)}`);
      assert.equal(red.code, 1);
      assert.deepEqual(r.fallbackProjects, ["T0"]);
      assert.ok(r.summary.failed >= 10, JSON.stringify(r.summary));
      assert.match(r.failures[0].message, /flipped/);
      assert.match(r.detail ?? "", /shared MSBuild\/SDK settings changed \(Directory\.Build\.props\)/);

      // Back: rebuilt again, green.
      await tick();
      fs.writeFileSync(path.join(root, PROPS), EMPTY_PROPS);
      const green = await run(PROPS);
      const g = oneJson(green);
      assert.equal(g.status, "passed", `${JSON.stringify(g)}\n${green.stderr.slice(-3000)}`);
      assert.equal(green.code, 0);
      assert.ok(g.summary.passed >= 10);

      // Flipped again, and a run that names only a test file: the props is
      // not part of the selection, but Core's freshness stamp covers it, so
      // Core is rebuilt instead of reusing the dll built without the flag.
      await tick();
      fs.writeFileSync(path.join(root, PROPS), FLIP_PROPS);
      fs.appendFileSync(path.join(root, "tests", "T0", "T0_0Tests.cs"), "\n// touched\n");
      const named = await run("tests/T0/T0_0Tests.cs");
      const n = oneJson(named);
      assert.equal(n.status, "failed", `${JSON.stringify(n)}\n${named.stderr.slice(-3000)}`);
      assert.match(n.failures[0].message, /flipped/);

      // The Claude Code hook after an agent's edit to the props: blocks with the failures.
      fs.writeFileSync(path.join(root, PROPS), FLIP_PROPS.replace("IMPACT_FLIP", "IMPACT_FLIP;OTHER"));
      const payload = (file: string) =>
        JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", cwd: root, tool_input: { file_path: path.join(root, file) } });
      const hook = await cli(root, ["hook", "claude-code", "--no-daemon"], payload(PROPS));
      assert.equal(hook.code, 0, hook.stderr.slice(-3000));
      const out = JSON.parse(hook.stdout);
      assert.equal(out.decision, "block", hook.stdout);
      assert.match(out.reason, /affected test\(s\) failed after the edit to Directory\.Build\.props/);
      // ...and stays silent for the unrelated json (outside every project).
      const quiet = await cli(root, ["hook", "claude-code", "--no-daemon"], payload("renovate.json"));
      assert.equal(quiet.code, 0);
      assert.equal(quiet.stdout.trim(), "");
    } finally {
      cleanup(root);
    }
  }
);

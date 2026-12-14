import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { claudeCodeHook, editedFile, hookOutputFor, HookRunReport, isRelevantFile, parseReport, RunImpact, shouldRunFor } from "../core/cliHook";
import { editKind } from "../core/editKinds";
import { inputClass } from "../core/inputs";

/**
 * `impact hook claude-code`: the PostToolUse payload in, Claude Code's hook
 * output contract out (https://code.claude.com/docs/en/hooks). The run
 * itself is injected; the last tests drive the real command as Claude Code
 * would, through stdin.
 */

const CLI = path.join(__dirname, "..", "cli.js");

const payload = (file: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    session_id: "abc123",
    transcript_path: "/tmp/t.jsonl",
    cwd: "/repo",
    permission_mode: "default",
    hook_event_name: "PostToolUse",
    tool_name: "Edit",
    tool_input: { file_path: file, old_string: "a", new_string: "b" },
    tool_response: { filePath: file, success: true },
    tool_use_id: "toolu_01",
    ...extra,
  });

/** A /repo checkout whose src/ holds .NET projects (the run decision's file system lookups, faked). */
const repo = {
  repoRootOf: (f: string) => (f.startsWith("/repo/") ? "/repo" : undefined),
  underProject: (f: string) => f.startsWith("/repo/src/"),
  inProject: (f: string) => f.startsWith("/repo/src/"),
};

const report = (r: Partial<HookRunReport>): HookRunReport => ({
  schema: 1,
  status: "passed",
  summary: { passed: 3, failed: 0, skipped: 0, durationMs: 1200 },
  failures: [],
  buildErrors: [],
  ...r,
});

test("C# sources, MSBuild and solution files are code; any other file is content, judged by place and project items", () => {
  for (const f of ["/r/A.cs", "/r/a.CS", "/r/P.csproj", "/r/Directory.Build.props", "/r/x.targets", "/r/S.sln", "/r/S.slnx"]) {
    assert.ok(isRelevantFile(f), f);
    assert.equal(editKind(f), "code", f);
  }
  // Any extension: a test can read any file its project copies to the output.
  for (const f of ["/r/appsettings.json", "/r/App.config", "/r/Strings.resx", "/r/data.XML", "/r/Index.razor", "/r/Views/Home.cshtml", "/r/rates.txt", "/r/logo.pdf", "/r/x.ts", "/r/Dockerfile"]) {
    assert.ok(isRelevantFile(f), f);
    assert.equal(editKind(f), "content", f);
  }
  // Non-input names pass the name check (a project's item may name them);
  // the decision drops them unless one does (see shouldRunFor below).
  for (const f of ["/r/README.md", "/r/package.json", "/r/.gitignore"]) assert.equal(editKind(f), "content", f);
  assert.equal(editKind("/r/src/bin/x.txt", "/r"), undefined, "build output never");
  assert.equal(editedFile(JSON.parse(payload("/r/A.cs"))), "/r/A.cs");
  assert.equal(editedFile({ tool_name: "Bash", tool_input: { command: "ls" } }), undefined);
  assert.equal(editedFile(null), undefined);
});

test("the hook reacts to every kind the runner's project fallback handles (one shared rule, inputs.ts)", () => {
  for (const ext of ["cs", "csproj", "props", "targets", "config", "resx", "json", "xml", "razor", "cshtml", "txt", "pdf", "png", "dat", "sql"]) {
    assert.equal(inputClass(["src", "Lib"], `x.${ext}`), "input", ext);
    assert.ok(isRelevantFile(`/r/src/Lib/x.${ext}`), ext);
  }
  for (const name of ["README.md", "LICENSE", "CHANGELOG.md", ".gitignore", "package.json", "x.swp"]) {
    assert.equal(inputClass(["src", "Lib"], name, true), "listed-only", `${name} at a project root`);
  }
  assert.equal(inputClass(["src", "Lib", "Fixtures"], "readme.md", false), "input", "documentation names deeper down may be data");
  assert.equal(inputClass(["src", "Lib", "Fixtures"], ".gitignore", false), "listed-only");
  assert.equal(inputClass(["src", "Lib", ".vscode"], "launch.json"), "listed-only");
  assert.equal(inputClass(["src", "Lib", "obj"], "x.cs"), "never");
});

test("project content runs only inside a .NET project; code under a project or solution; build output, node_modules and dot dirs never", () => {
  const deps = {
    repoRootOf: (f: string) => (f.startsWith("/r/") ? "/r" : f.startsWith("/home/u/.claude/worktrees/w/") ? "/home/u/.claude/worktrees/w" : undefined),
    inProject: (f: string) => f.includes("/src/"),
    underProject: (f: string) => !f.startsWith("/r/web/"),
  };
  assert.ok(shouldRunFor("/r/src/Web/appsettings.json", deps));
  assert.ok(shouldRunFor("/r/src/Web/Pages/Index.cshtml", deps));
  assert.ok(shouldRunFor("/home/u/.claude/worktrees/w/src/Web/appsettings.json", deps), "dot dirs above the repo root do not count");
  assert.ok(!shouldRunFor("/r/docs/data.json", deps), "content outside every project");
  assert.ok(!shouldRunFor("/elsewhere/src/x.json", deps), "content outside any repository");
  assert.ok(!shouldRunFor("/r/src/Web/package.json", deps), "JavaScript toolchain json");
  assert.ok(!shouldRunFor("/r/src/Web/ClientApp/tsconfig.json", deps));
  assert.ok(!shouldRunFor("/r/src/Web/ClientApp/node_modules/x/data.json", deps));
  assert.ok(!shouldRunFor("/r/src/Web/bin/Debug/net8.0/appsettings.json", deps));
  assert.ok(!shouldRunFor("/r/src/Web/obj/project.assets.json", deps));
  assert.ok(!shouldRunFor("/r/src/.claude/settings.json", deps), "dot directories");
  assert.ok(!shouldRunFor("/r/src/Web/.vscode/launch.json", deps));
  assert.ok(shouldRunFor("/r/src/Web/Data/rates.txt", deps), "data file of any extension in a project");
  assert.ok(shouldRunFor("/r/src/Web/Data/logo.pdf", deps));
  assert.ok(!shouldRunFor("/r/src/Web/README.md", deps), "documentation no item names");
  assert.ok(!shouldRunFor("/r/src/Web/.gitignore", deps));
  assert.ok(!shouldRunFor("/r/docs/notes.txt", deps), "data outside every project that no item names");
  assert.ok(!shouldRunFor("/r/web/site.cs", deps), "code outside every .NET project and solution");
  assert.ok(!shouldRunFor("/elsewhere/A.cs", deps), "code outside a repository");
  assert.ok(!shouldRunFor("/r/src/obj/Gen.cs", deps), "build output");
  assert.ok(shouldRunFor("/r/.build/Tools.cs", deps), "code in a dot directory keeps running, as before");
  assert.equal(editKind("/home/u/bin/repo/src/Web/appsettings.json", "/home/u/bin/repo"), "content", "bin above the root does not count");
});

test("project content inside a project runs; stray json and tool settings do not even start a run", async () => {
  const seen: string[] = [];
  const runImpact: RunImpact = async (file) => {
    seen.push(file);
    return report({ status: "not-verified", reason: "no-map" });
  };
  const opts = { runImpact, repoRootOf: (f: string) => (f.startsWith("/repo/") ? "/repo" : undefined), inProject: (f: string) => f.startsWith("/repo/src/") };
  for (const f of ["/repo/package.json", "/repo/.claude/settings.json", "/repo/docs/openapi.json", "/repo/src/Web/package.json", "/repo/src/Web/bin/x.json"]) {
    const res = await claudeCodeHook(payload(f), opts);
    assert.deepEqual(res, { code: 0, stdout: "", stderr: "" }, f);
  }
  assert.deepEqual(seen, [], "no run, so no no-map note either");
  const res = await claudeCodeHook(payload("src/Web/appsettings.json"), opts);
  assert.deepEqual(seen, [path.resolve("/repo", "src/Web/appsettings.json")]);
  assert.match(JSON.parse(res.stdout).hookSpecificOutput.additionalContext, /edit to src\/Web\/appsettings\.json was not verified \(no-map/);
});

test("the real file system: a project file anywhere above the edit, up to the repository root", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-hook-kinds-")));
  try {
    fs.mkdirSync(path.join(root, ".git"));
    fs.mkdirSync(path.join(root, "src", "Web", "Resources"), { recursive: true });
    fs.mkdirSync(path.join(root, "docs"));
    fs.writeFileSync(path.join(root, "Shop.sln"), "");
    fs.writeFileSync(path.join(root, "src", "Web", "Web.csproj"), "<Project />");
    const seen: string[] = [];
    const runImpact: RunImpact = async (file) => {
      seen.push(file);
      return report({ status: "nothing-affected" });
    };
    const at = (...p: string[]) => path.join(root, ...p);
    for (const f of [at("src", "Web", "appsettings.json"), at("src", "Web", "Resources", "Strings.resx")]) {
      await claudeCodeHook(payload(f, { cwd: root }), { runImpact });
    }
    for (const f of [at("docs", "data.json"), at("global.xml"), at("package.json")]) {
      await claudeCodeHook(payload(f, { cwd: root }), { runImpact });
    }
    assert.deepEqual(seen, [at("src", "Web", "appsettings.json"), at("src", "Web", "Resources", "Strings.resx")], "a solution alone does not make content relevant");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an irrelevant edit returns at once without running anything", async () => {
  let called = false;
  const runImpact: RunImpact = async () => {
    called = true;
    return report({});
  };
  const res = await claudeCodeHook(payload("/repo/README.md"), { runImpact });
  assert.deepEqual(res, { code: 0, stdout: "", stderr: "" });
  const bash = await claudeCodeHook(JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "rm x.cs" } }), { runImpact });
  assert.equal(bash.stdout, "");
  assert.equal(called, false);
});

test("the edited file is passed as the single positional, with the time budget", async () => {
  const seen: Array<{ file: string; timeoutS: number; cwd: string; daemon?: boolean }> = [];
  const runImpact: RunImpact = async (file, opts) => {
    seen.push({ file, ...opts });
    return report({ status: "nothing-affected", summary: { passed: 0, failed: 0, skipped: 0, durationMs: 5 } });
  };
  const res = await claudeCodeHook(payload("src/Lib/A.cs"), { ...repo, runImpact, timeoutS: 90 });
  assert.equal(res.code, 0);
  assert.equal(res.stdout, "", "nothing affected: nothing to tell the agent");
  assert.deepEqual(seen, [{ file: path.resolve("/repo", "src/Lib/A.cs"), timeoutS: 90, cwd: path.resolve("/repo", "src/Lib"), daemon: true }]);
  await claudeCodeHook(payload("src/Lib/A.cs"), { ...repo, runImpact, timeoutS: 90, daemon: false });
  assert.equal(seen[1].daemon, false, "--no-daemon reaches the run");
});

test("failures block with a compact summary next to the tool result", async () => {
  const r = report({
    status: "failed",
    summary: { passed: 8, failed: 2, skipped: 1, durationMs: 4000 },
    failures: [
      { test: "Lib.Tests.ATests.Adds", class: "Lib.Tests.ATests", message: "Assert.Equal() Failure\n  Expected: 3\n  Actual:   4", file: "tests/T/ATests.cs", line: 12 },
      { test: "Lib.Tests.ATests.Subtracts", class: "Lib.Tests.ATests", message: "boom" },
    ],
  });
  const res = await claudeCodeHook(payload("/repo/src/Lib/A.cs"), { ...repo, runImpact: async () => r });
  assert.equal(res.code, 0, "JSON output is only read on exit 0");
  const out = JSON.parse(res.stdout);
  assert.equal(out.decision, "block");
  assert.equal(
    out.reason,
    "impact: 2 of 11 affected test(s) failed after the edit to src/Lib/A.cs.\n" +
      "- Lib.Tests.ATests.Adds (tests/T/ATests.cs:12): Assert.Equal() Failure Expected: 3 Actual: 4\n" +
      "- Lib.Tests.ATests.Subtracts: boom"
  );
});

test("build errors block; long lists are capped", () => {
  const errs = Array.from({ length: 20 }, (_, i) => ({ file: "src/Lib/A.cs", line: i + 1, column: 5, code: "CS1002", message: "; expected" }));
  const out = hookOutputFor(report({ status: "build-failed", buildErrors: errs }), "src/Lib/A.cs")!;
  assert.equal(out.decision, "block");
  assert.match(out.reason!, /^impact: the build failed after the edit to src\/Lib\/A\.cs; affected tests did not run\./);
  assert.match(out.reason!, /- src\/Lib\/A\.cs\(1,5\): CS1002 ; expected/);
  assert.match(out.reason!, /- … 5 more$/);
});

test("passes and not-verified runs add context without blocking", () => {
  const pass = hookOutputFor(report({}), "A.cs")!;
  assert.equal(pass.decision, undefined);
  assert.equal(pass.hookSpecificOutput!.hookEventName, "PostToolUse");
  assert.equal(pass.hookSpecificOutput!.additionalContext, "impact: 3 affected test(s) passed after the edit to A.cs.");
  const nv = hookOutputFor(report({ status: "not-verified", reason: "no-map", detail: "no impact map yet" }), "A.cs")!;
  assert.equal(nv.decision, undefined);
  assert.match(nv.hookSpecificOutput!.additionalContext, /not verified \(no-map: no impact map yet\)\. .*impact build-map.* No tests ran/);
});

test("parseReport takes the report line even after progress output", () => {
  assert.equal(parseReport('running 3 classes\n{"schema":1,"status":"passed"}\n')!.status, "passed");
  assert.equal(parseReport("not json"), undefined);
  assert.equal(parseReport('{"other":1}'), undefined);
});

test("impact hook claude-code as a process: irrelevant file is a silent exit 0, bad stdin exits 1", () => {
  const quiet = spawnSync(process.execPath, [CLI, "hook", "claude-code"], { input: payload("/repo/README.md"), encoding: "utf8" });
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout, "");
  const bad = spawnSync(process.execPath, [CLI, "hook", "claude-code"], { input: "not json", encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /stdin is not the hook JSON/);
  const usage = spawnSync(process.execPath, [CLI, "hook", "cursor"], { input: "{}", encoding: "utf8" });
  assert.equal(usage.status, 2);
});

test("impact hook claude-code as a process: a run that cannot verify reports it without blocking", () => {
  // A .cs file of a project in a repository without commits or an impact
  // map: the run cannot happen (a file outside every repository or project
  // starts no run at all).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impact-hook-"));
  try {
    spawnSync("git", ["init", "-q", dir]);
    fs.writeFileSync(path.join(dir, "A.csproj"), "<Project />");
    const file = path.join(dir, "A.cs");
    fs.writeFileSync(file, "class A {}");
    const res = spawnSync(process.execPath, [CLI, "hook", "claude-code", "--timeout", "30", "--no-daemon"], {
      input: payload(file, { cwd: dir }),
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.decision, undefined);
    assert.match(out.hookSpecificOutput.additionalContext, /was not verified/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

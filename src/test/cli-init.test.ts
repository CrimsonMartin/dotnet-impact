import * as assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  agentSnippet,
  mergeClaudeSettings,
  mergeLintStaged,
  mergePiSettings,
  mergePreCommitConfig,
  parseInitArgs,
  planInit,
  unifiedDiff,
  upsertMarkedBlock,
} from "../core/cliInit";

const execFileAsync = promisify(execFile);
const CLI = path.join(__dirname, "..", "cli.js");

/**
 * `impact init`: idempotent, merging, never overwriting a file it does not
 * own without --force, and --dry-run writes nothing. Pure merge helpers
 * first, then the command end to end on a throwaway git repo.
 */

function gitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-init-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}

async function init(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const r = await execFileAsync(process.execPath, [CLI, "init", "--command", "impact", ...args], { cwd });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (err) {
    const e = err as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

/** Every file under root except .git internals other than hooks. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(root, p);
      const inGit = rel === ".git" || rel.startsWith(`.git${path.sep}`);
      const inHooks = rel.startsWith(path.join(".git", "hooks"));
      if (e.isDirectory()) {
        if (!inGit || rel === ".git" || inHooks) walk(p);
      } else if ((!inGit || inHooks) && !rel.endsWith(".sample")) {
        out[rel] = fs.readFileSync(p, "utf8");
      }
    }
  };
  walk(root);
  return out;
}

test("upsertMarkedBlock appends once and replaces in place", () => {
  const block = "<!-- impact:begin -->\nX\n<!-- impact:end -->\n";
  const first = upsertMarkedBlock("# Title\n\nmine\n", block, "<!-- impact:begin -->", "<!-- impact:end -->");
  assert.equal(first, "# Title\n\nmine\n\n" + block);
  assert.equal(upsertMarkedBlock(first, block, "<!-- impact:begin -->", "<!-- impact:end -->"), first);
  const updated = upsertMarkedBlock(first + "after\n", block.replace("X", "Y"), "<!-- impact:begin -->", "<!-- impact:end -->");
  assert.equal(updated, "# Title\n\nmine\n\n<!-- impact:begin -->\nY\n<!-- impact:end -->\nafter\n");
});

test("mergeClaudeSettings keeps foreign settings and hooks, updates its own entry", () => {
  const existing = JSON.stringify(
    {
      permissions: { allow: ["Bash(npm test)"] },
      hooks: {
        PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "prettier --write" }] }],
        Stop: [{ hooks: [{ type: "command", command: "echo done" }] }],
      },
    },
    null,
    4
  );
  const merged = JSON.parse(mergeClaudeSettings(existing, "impact", 240));
  assert.deepEqual(merged.permissions, { allow: ["Bash(npm test)"] });
  assert.equal(merged.hooks.Stop[0].hooks[0].command, "echo done");
  assert.equal(merged.hooks.PostToolUse.length, 2);
  assert.equal(merged.hooks.PostToolUse[0].hooks[0].command, "prettier --write");
  assert.deepEqual(merged.hooks.PostToolUse[1], {
    matcher: "Edit|MultiEdit|Write",
    hooks: [{ type: "command", command: "impact hook claude-code --timeout 240", timeout: 330 }],
  });
  // indentation of the user's file is kept
  assert.match(mergeClaudeSettings(existing, "impact", 240), /^ {4}"permissions"/m);

  const again = mergeClaudeSettings(mergeClaudeSettings(existing, "impact", 240), "impact", 240);
  assert.equal(again, mergeClaudeSettings(existing, "impact", 240), "idempotent");
  const retimed = JSON.parse(mergeClaudeSettings(again, "npx --yes dotnet-impact", 60));
  assert.equal(retimed.hooks.PostToolUse.length, 2, "updated in place, not duplicated");
  assert.equal(retimed.hooks.PostToolUse[1].hooks[0].command, "npx --yes dotnet-impact hook claude-code --timeout 60");
  const noDaemon = JSON.parse(mergeClaudeSettings(again, "impact", 240, true));
  assert.equal(noDaemon.hooks.PostToolUse[1].hooks[0].command, "impact hook claude-code --timeout 240 --no-daemon");
  assert.throws(() => mergeClaudeSettings("{ // comment\n}", "impact", 240));
});

test("mergeLintStaged adds the task once and composes with an existing glob task", () => {
  const glob = "*.{cs,csproj,props,targets,sln,slnx}";
  assert.deepEqual(mergeLintStaged({ "*.js": "eslint" }, "impact"), { "*.js": "eslint", [glob]: "impact run --no-build-map" });
  const once = mergeLintStaged({}, "impact");
  assert.deepEqual(mergeLintStaged(once, "impact"), once);
  assert.deepEqual(mergeLintStaged({ [glob]: "dotnet format --include" }, "impact"), {
    [glob]: ["dotnet format --include", "impact run --no-build-map"],
  });
});

test("mergePreCommitConfig appends under repos with the file's indentation, refuses odd layouts", () => {
  const existing = "repos:\n-   repo: https://github.com/pre-commit/pre-commit-hooks\n    rev: v4.6.0\n    hooks:\n    -   id: trailing-whitespace\n";
  const merged = mergePreCommitConfig(existing, "impact")!;
  assert.ok(merged.startsWith(existing));
  assert.match(merged, /^# impact:begin/m);
  assert.match(merged, /^- repo: local$/m);
  assert.match(merged, /entry: impact run --no-build-map$/m);
  assert.match(merged, /require_serial: true/);
  assert.equal(mergePreCommitConfig(merged, "impact"), merged, "idempotent");
  assert.match(mergePreCommitConfig(merged, "npx --yes dotnet-impact")!, /entry: npx --yes dotnet-impact run --no-build-map$/m);
  assert.equal(mergePreCommitConfig("repos:\n  - repo: x\nci:\n  autofix: false\n", "impact"), undefined);
  assert.equal(mergePreCommitConfig("default_stages: [commit]\n", "impact"), undefined);
  assert.match(mergePreCommitConfig(undefined, "impact")!, /^repos:\n {2}# impact:begin/);
});

test("parseInitArgs: needs an option, validates values", () => {
  assert.ok(parseInitArgs([]).errors[0].includes("at least one"));
  assert.deepEqual(parseInitArgs(["--git-hook", "post-merge"]).errors, ["--git-hook post-merge is not valid (expected: pre-commit, pre-push)"]);
  assert.deepEqual(parseInitArgs(["--ci", "gitlab"]).errors, ["--ci gitlab is not valid (expected: github)"]);
  assert.deepEqual(parseInitArgs(["--ci"]).errors, ["--ci requires a value"]);
  assert.deepEqual(parseInitArgs(["--claude-code", "x"]).errors, ["init does not take arguments: x"]);
  assert.deepEqual(parseInitArgs(["--claude-code", "--dry-run"]).opts, { claudeCode: true, dryRun: true });
});

test("agent snippet names the exit codes and statuses agents act on", () => {
  const s = agentSnippet("impact", "generic");
  for (const needle of ["--strict", "--format json", "exit 0", "exit 1", "exit 2", "exit 3", "not-verified", "build-failed", "nothing-affected", "build-map"]) {
    assert.ok(s.includes(needle), needle);
  }
});

test("unifiedDiff shows changed lines with context", () => {
  const d = unifiedDiff("a\nb\nc\n", "a\nB\nc\n", "f.txt");
  assert.match(d, /^--- a\/f\.txt\n\+\+\+ b\/f\.txt/);
  assert.match(d, /^-b$/m);
  assert.match(d, /^\+B$/m);
});

test("planInit: an existing foreign git hook is a conflict unless --force", () => {
  const root = gitRepo();
  try {
    const hooksDir = path.join(root, ".git", "hooks");
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, "pre-commit"), "#!/bin/sh\nmake lint\n");
    const [c] = planInit({ repoRoot: root, hooksDir }, { command: "impact", gitHook: "pre-commit" });
    assert.equal(c.action, "conflict");
    const [f] = planInit({ repoRoot: root, hooksDir }, { command: "impact", gitHook: "pre-commit", force: true });
    assert.equal(f.action, "update");
    assert.equal(f.mode, 0o755);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("impact init end to end: dry run writes nothing, second run is a no-op, user content survives", async () => {
  const root = gitRepo();
  try {
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "# House rules\n\nUse tabs.\n");
    fs.mkdirSync(path.join(root, ".claude"));
    fs.writeFileSync(path.join(root, ".claude", "settings.json"), '{\n  "model": "opus"\n}\n');
    fs.writeFileSync(path.join(root, "package.json"), '{\n  "name": "x",\n  "lint-staged": { "*.md": "prettier --write" }\n}\n');
    const all = ["--claude-code", "--agents-md", "--git-hook", "pre-push", "--lint-staged", "--pre-commit-config", "--ci", "github"];

    const before = snapshot(root);
    const dry = await init(root, [...all, "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /would update CLAUDE\.md/);
    assert.match(dry.stdout, /^\+\s+"command": "impact hook claude-code --timeout 240",$/m);
    assert.deepEqual(snapshot(root), before, "--dry-run wrote something");

    const real = await init(root, all);
    assert.equal(real.code, 0, real.stdout + real.stderr);
    const after = snapshot(root);
    assert.ok(after["CLAUDE.md"].startsWith("# House rules\n\nUse tabs.\n\n<!-- impact:begin -->"));
    const settings = JSON.parse(after[path.join(".claude", "settings.json")]);
    assert.equal(settings.model, "opus");
    assert.equal(settings.hooks.PostToolUse[0].hooks[0].command, "impact hook claude-code --timeout 240");
    const pkg = JSON.parse(after["package.json"]);
    assert.equal(pkg["lint-staged"]["*.md"], "prettier --write");
    assert.equal(pkg["lint-staged"]["*.{cs,csproj,props,targets,sln,slnx}"], "impact run --no-build-map");
    assert.ok(!(".lintstagedrc.json" in after), "package.json config is used when present");
    assert.match(after["AGENTS.md"], /impact run <edited files> --daemon --strict --format json/);
    assert.match(after[path.join(".git", "hooks", "pre-push")], /^exec impact run --no-build-map$/m);
    if (process.platform !== "win32") {
      assert.ok(fs.statSync(path.join(root, ".git", "hooks", "pre-push")).mode & 0o100, "hook is executable");
    }
    assert.match(after[".pre-commit-config.yaml"], /id: impact/);
    assert.match(after[path.join(".github", "workflows", "impact.yml")], /impact run --base \$\{\{ github\.event\.pull_request\.base\.sha \}\} --strict/);

    const again = await init(root, all);
    assert.equal(again.code, 0);
    assert.doesNotMatch(again.stdout, /^(created|updated)/m);
    assert.deepEqual(snapshot(root), after, "second run changed files");

    // A workflow the user edited is not overwritten without --force.
    const wf = path.join(root, ".github", "workflows", "impact.yml");
    fs.appendFileSync(wf, "# mine\n");
    const edited = await init(root, ["--ci", "github"]);
    assert.equal(edited.code, 1);
    assert.match(edited.stdout, /skipped\s+\.github\/workflows\/impact\.yml/);
    assert.match(edited.stdout, /^-# mine$/m);
    assert.ok(fs.readFileSync(wf, "utf8").endsWith("# mine\n"));
    const forced = await init(root, ["--ci", "github", "--force"]);
    assert.equal(forced.code, 0);
    assert.ok(!fs.readFileSync(wf, "utf8").includes("# mine"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("impact init honours core.hooksPath", async () => {
  const root = gitRepo();
  try {
    execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: root });
    const r = await init(root, ["--git-hook", "pre-commit"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(fs.readFileSync(path.join(root, ".githooks", "pre-commit"), "utf8"), /exec impact run --staged --no-build-map$/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("impact init: usage errors exit 2", async () => {
  const root = gitRepo();
  try {
    const r = await init(root, []);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /usage: impact init/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergePiSettings adds dotnet-impact to pi's packages once and keeps the rest", () => {
  assert.equal(mergePiSettings(undefined), '{\n  "packages": [\n    "npm:dotnet-impact"\n  ]\n}\n');
  const existing = '{\n    "theme": "dark",\n    "packages": ["npm:@foo/bar"]\n}\n';
  const merged = mergePiSettings(existing);
  assert.deepEqual(JSON.parse(merged), { theme: "dark", packages: ["npm:@foo/bar", "npm:dotnet-impact"] });
  assert.match(merged, /^ {4}"theme"/m, "indentation kept");
  assert.equal(mergePiSettings(merged), merged, "idempotent");
  for (const ours of ['"npm:dotnet-impact@0.6.0"', '{ "source": "npm:dotnet-impact", "skills": [] }']) {
    const text = `{ "packages": [${ours}] }`;
    assert.equal(JSON.parse(mergePiSettings(text)).packages.length, 1, `${ours} is already ours`);
  }
  assert.throws(() => mergePiSettings('{ "packages": "npm:x" }'), /not an array/);
  assert.throws(() => mergePiSettings("[1]"), /not a JSON object/);
});

test("impact init --pi: writes .pi/settings.json, dry run writes nothing, re-run unchanged, broken JSON is a conflict", async () => {
  const root = gitRepo();
  try {
    const dry = await init(root, ["--pi", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /would create \.pi\/settings\.json/);
    assert.ok(!fs.existsSync(path.join(root, ".pi")), "--dry-run wrote something");
    const real = await init(root, ["--pi"]);
    assert.equal(real.code, 0, real.stdout + real.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, ".pi", "settings.json"), "utf8")), { packages: ["npm:dotnet-impact"] });
    const again = await init(root, ["--pi"]);
    assert.match(again.stdout, /unchanged\s+\.pi\/settings\.json/);
    fs.writeFileSync(path.join(root, ".pi", "settings.json"), "{ not json");
    const broken = await init(root, ["--pi"]);
    assert.equal(broken.code, 1);
    assert.match(broken.stdout, /skipped\s+\.pi\/settings\.json: .*pi install -l npm:dotnet-impact/);
    assert.equal(fs.readFileSync(path.join(root, ".pi", "settings.json"), "utf8"), "{ not json");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

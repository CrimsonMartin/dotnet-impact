import * as fs from "fs";
import * as path from "path";
import { DEFAULT_HOOK_TIMEOUT_S, HOOK_SETTINGS_HEADROOM_S } from "./cliHook";
import { CODE_EXTENSIONS, SOLUTION_EXTENSIONS } from "./editKinds";
import { git } from "./util";

/**
 * `impact init`: wire a repository up for git hooks and coding agents.
 *
 * Rules every writer below follows:
 *  - idempotent: a second run with the same options changes nothing;
 *  - merge, don't replace: JSON settings are merged key by key, Markdown and
 *    YAML get a marked block that later runs update in place, package.json
 *    only gains a key;
 *  - a file that exists, isn't ours and can't be merged safely is left
 *    alone; the diff of what would have been written is shown and `--force`
 *    is required to overwrite it;
 *  - every change to an existing file prints its diff, and `--dry-run`
 *    prints all of them and writes nothing.
 */

export const GIT_HOOKS = ["pre-commit", "pre-push"] as const;
export type GitHookKind = (typeof GIT_HOOKS)[number];

export interface InitOptions {
  gitHook?: GitHookKind;
  lintStaged?: boolean;
  preCommitConfig?: boolean;
  claudeCode?: boolean;
  agentsMd?: boolean;
  /** pi: the dotnet-impact package (CLI + pi extension) in .pi/settings.json. */
  pi?: boolean;
  ci?: "github";
  dryRun?: boolean;
  force?: boolean;
  /** How generated files invoke the CLI, e.g. "impact" or "npx --yes dotnet-impact". */
  command: string;
  /** Seconds a Claude Code hook run may take (impact's own budget). */
  hookTimeoutS?: number;
  /** Claude Code hook without the `impact serve` daemon. */
  noDaemon?: boolean;
}

export type ChangeAction = "create" | "update" | "unchanged" | "conflict";

export interface PlannedChange {
  /** Absolute path. */
  file: string;
  action: ChangeAction;
  before?: string;
  after?: string;
  /** Executable bit (git hooks). */
  mode?: number;
  /** Why it is a conflict, or a hint for the user. */
  note?: string;
}

const MD_BEGIN = "<!-- impact:begin -->";
const MD_END = "<!-- impact:end -->";
const YAML_BEGIN = "# impact:begin (managed by `impact init`)";
const YAML_END = "# impact:end";
const HOOK_MARKER = "# impact:managed";

/**
 * The file filter of the generated lint-staged and pre-commit.com entries:
 * C#, MSBuild and solution files. Deliberately not the wider set the agent
 * hooks react to (editKinds.ts): the lint-staged glob is the config key, so
 * changing it would leave existing entries behind as duplicates on re-init.
 */
const INIT_FILTER_EXTENSIONS = [...CODE_EXTENSIONS, ...SOLUTION_EXTENSIONS];
const EXT_GLOB = `*.{${INIT_FILTER_EXTENSIONS.map((e) => e.slice(1)).join(",")}}`;
const EXT_REGEX = `\\.(${INIT_FILTER_EXTENSIONS.map((e) => e.slice(1)).join("|")})$`;

// ---------------------------------------------------------------------------
// content
// ---------------------------------------------------------------------------

/**
 * Generated hooks never build a missing impact map (`impact run` does by
 * default): a commit or push must not wait minutes for a checkout's first
 * map build. Without a map they warn and let the operation through.
 */
const HOOK_RUN_FLAGS = "--no-build-map";

export function gitHookScript(kind: GitHookKind, command: string): string {
  const run =
    kind === "pre-commit"
      ? `${command} run --staged ${HOOK_RUN_FLAGS}`
      : // The default selection (auto-detected base...HEAD plus the dirty
        // tree) is what a push is about to publish.
        `${command} run ${HOOK_RUN_FLAGS}`;
  return [
    "#!/bin/sh",
    HOOK_MARKER,
    `# Runs the .NET tests affected by this ${kind === "pre-commit" ? "commit" : "push"} (dotnet-impact).`,
    "# Infrastructure (no impact map yet, another run in progress) warns and lets",
    "# the operation through; failing tests or a failed build stop it. The hook",
    "# never builds a missing map (--no-build-map); `impact run` or",
    "# `impact build-map` once does.",
    "# Skip once with --no-verify.",
    `exec ${run}`,
    "",
  ].join("\n");
}

/** The agent instructions block for CLAUDE.md / AGENTS.md. */
export function agentSnippet(command: string, flavor: "claude" | "generic"): string {
  const lines = [
    MD_BEGIN,
    "## Tests: run the affected ones with impact",
    "",
    "This repository uses [Impact](https://github.com/CrimsonMartin/dotnet-impact) to select",
    "and run only the .NET tests a change affects (in a shadow worktree; your files are not built over).",
    "",
  ];
  if (flavor === "claude") {
    lines.push(
      "- A PostToolUse hook in `.claude/settings.json` runs the affected tests after every edit of a",
      `  ${INIT_FILTER_EXTENSIONS.join("/")} file, or of any other file a .NET project contains or links`,
      "  (data, content, resources), and reports failures next to the edit result",
      "  (through the `impact serve` daemon, which keeps test hosts warm; `impact serve --stop` ends it).",
      "  A failure there means the tests affected by that edit fail now: fix the code (or the test, if",
      "  the behaviour change is intended) before moving on."
    );
  } else {
    lines.push(
      `- After editing C# or project files, run \`${command} run <edited files> --daemon --strict --format json\`.`,
      "  `--daemon` starts the `impact serve` daemon on first use (warm test hosts, ~1 GB resident,",
      "  exits after 15 idle minutes; `impact serve --stop` ends it) so later runs take well under a second."
    );
  }
  lines.push(
    `- Before declaring the work done, run \`${command} run --strict --format json\` (everything this`,
    "  branch changed plus uncommitted edits) and act on the result:",
    "  - exit 0, `passed` / `nothing-affected`: verified, nothing to do.",
    "  - exit 1, `failed`: fix what `failures` lists (test, file, line, message).",
    "    `build-failed`: fix `buildErrors` first; no tests ran.",
    "  - exit 3, `not-verified`: no tests ran (`reason`: `no-map` → run",
    `    \`${command} build-map\` once; \`lock-busy\` → another run is active, retry; \`timeout\` → retry with`,
    "    a larger `--timeout` or fewer files, unless `detail` names the test-run timeout: a test hangs;",
    "    `no-results` → selected tests reported no result). Do not report the change as tested.",
    "  - The first `run` in a checkout without an impact map (a new worktree) builds the map first,",
    "    seeded from another checkout when possible: once, about a solution build plus test discovery;",
    "    progress goes to stderr and the report carries `autoMap`. Allow it a generous `--timeout`.",
    "  - exit 2: the command line was wrong.",
    "- Selection is a bet on the impact map: if a change is reflection- or config-driven, also run",
    "  `dotnet test` for the project before finishing.",
    MD_END
  );
  return lines.join("\n") + "\n";
}

export function preCommitBlock(command: string, itemIndent: string): string {
  const i = itemIndent;
  const j = `${i}  `;
  const k = `${j}  `;
  return [
    `${i}${YAML_BEGIN}`,
    `${i}- repo: local`,
    `${j}hooks:`,
    `${j}  - id: impact`,
    `${k}  name: impact (affected .NET tests)`,
    `${k}  entry: ${command} run ${HOOK_RUN_FLAGS}`,
    `${k}  language: system`,
    `${k}  files: '${EXT_REGEX}'`,
    `${k}  pass_filenames: true`,
    // pre-commit splits filenames into parallel batches otherwise; batches
    // would queue on the shadow lock and each pay its own build.
    `${k}  require_serial: true`,
    `${i}${YAML_END}`,
  ].join("\n");
}

export function githubWorkflow(command: string, npmSpec = ownNpmSpec()): string {
  const install = command === "impact" || command.startsWith("npx")
    ? [`      - run: npm install -g ${npmSpec}`, ""]
    : [];
  const cmd = command.startsWith("npx") ? "impact" : command;
  return [
    "# Affected-only .NET tests on pull requests (dotnet-impact).",
    "# Generated by `impact init --ci github`; see",
    "# https://github.com/CrimsonMartin/dotnet-impact/blob/master/docs/ci.md",
    "name: affected-tests",
    "on: pull_request",
    "",
    "jobs:",
    "  affected:",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 45",
    "    steps:",
    "      - uses: actions/checkout@v5",
    "        with:",
    "          fetch-depth: 0          # --base needs the PR base commit reachable",
    "",
    "      - uses: actions/setup-dotnet@v5",
    "        with:",
    "          dotnet-version: 10.0.x",
    "      - uses: actions/setup-node@v5",
    "        with:",
    "          node-version: 24",
    ...install,
    "      # All impact state lives under ~/.impact/<repo>-<hash>; the hash covers the",
    "      # checkout path, which is stable on GitHub runners. The shadow worktree wires",
    "      # absolute paths into the previous runner and is recreated instead.",
    "      - name: Restore impact map",
    "        uses: actions/cache@v4",
    "        with:",
    "          path: |",
    "            ~/.impact",
    "            !~/.impact/*/shadow",
    "          key: impact-${{ runner.os }}-${{ hashFiles('**/*.csproj', '**/*.sln', '**/*.slnx') }}",
    "          restore-keys: impact-${{ runner.os }}-",
    "",
    "      - name: Build impact map (first run only)",
    `        run: ${cmd} build-map --if-missing`,
    "",
    "      - name: Run affected tests",
    `        run: ${cmd} run --base \${{ github.event.pull_request.base.sha }} --strict`,
    "",
  ].join("\n");
}

/**
 * `dotnet-impact@<version>` when running from the published package (CI
 * should pin what was tested locally), plain `dotnet-impact` from a checkout,
 * whose manifest is the extension's.
 */
export function ownNpmSpec(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
    if (pkg.name === "dotnet-impact" && typeof pkg.version === "string") return `dotnet-impact@${pkg.version}`;
  } catch {
    /* fall through */
  }
  return "dotnet-impact";
}

// ---------------------------------------------------------------------------
// merging
// ---------------------------------------------------------------------------

/** Replace the marked block, or append it (separated by a blank line). */
export function upsertMarkedBlock(existing: string | undefined, block: string, begin: string, end: string): string {
  if (existing === undefined || existing.trim() === "") return block;
  const b = existing.indexOf(begin);
  const e = b >= 0 ? existing.indexOf(end, b) : -1;
  if (b >= 0 && e >= 0) {
    // Keep the indentation that precedes the begin marker out of the slice.
    const lineStart = existing.lastIndexOf("\n", b) + 1;
    const lineEnd = existing.indexOf("\n", e);
    const tail = lineEnd >= 0 ? existing.slice(lineEnd + 1) : "";
    const blockText = block.endsWith("\n") ? block : `${block}\n`;
    return existing.slice(0, lineStart) + blockText + tail;
  }
  const sep = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  return existing + sep + (block.endsWith("\n") ? block : `${block}\n`);
}

interface ClaudeHookEntry {
  type: string;
  command: string;
  timeout?: number;
  [k: string]: unknown;
}
interface ClaudeMatcherGroup {
  matcher?: string;
  hooks?: ClaudeHookEntry[];
  [k: string]: unknown;
}

export const CLAUDE_MATCHER = "Edit|MultiEdit|Write";

export function claudeHookCommand(command: string, timeoutS: number, noDaemon = false): string {
  return `${command} hook claude-code --timeout ${timeoutS}${noDaemon ? " --no-daemon" : ""}`;
}

/**
 * Merge the PostToolUse entry into .claude/settings.json text. An existing
 * impact entry (any command containing "hook claude-code") is updated in
 * place; everything else is kept as is. Throws on unparseable JSON.
 */
export function mergeClaudeSettings(
  existing: string | undefined,
  command: string,
  timeoutS: number,
  noDaemon = false
): string {
  const settings: Record<string, unknown> = existing && existing.trim() ? JSON.parse(existing) : {};
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    throw new Error("settings.json is not a JSON object");
  }
  const hooks = (settings.hooks ??= {}) as Record<string, unknown>;
  if (typeof hooks !== "object" || Array.isArray(hooks)) throw new Error('"hooks" is not an object');
  const post = (hooks.PostToolUse ??= []) as ClaudeMatcherGroup[];
  if (!Array.isArray(post)) throw new Error('"hooks.PostToolUse" is not an array');
  const entry: ClaudeHookEntry = {
    type: "command",
    command: claudeHookCommand(command, timeoutS, noDaemon),
    // Claude Code's own limit, in seconds: impact's budget plus headroom
    // for the abort grace, process start and the report.
    timeout: timeoutS + HOOK_SETTINGS_HEADROOM_S,
  };
  let found = false;
  for (const group of post) {
    for (const h of group.hooks ?? []) {
      if (typeof h.command === "string" && h.command.includes("hook claude-code")) {
        found = true;
        h.type = entry.type;
        h.command = entry.command;
        h.timeout = entry.timeout;
      }
    }
  }
  if (!found) post.push({ matcher: CLAUDE_MATCHER, hooks: [entry] });
  const indent = existing ? detectIndent(existing) : 2;
  return JSON.stringify(settings, null, indent) + "\n";
}

/** The pi package source `impact init --pi` adds (unpinned, so `pi update --extensions` moves it). */
export const PI_PACKAGE_SOURCE = "npm:dotnet-impact";

/**
 * Add the dotnet-impact package to pi's project settings text
 * (.pi/settings.json, `packages`: strings or `{source, ...}` objects; pi
 * docs, packages.md). An existing dotnet-impact entry, pinned or filtered,
 * is left as it is. Throws on unparseable JSON.
 */
export function mergePiSettings(existing: string | undefined): string {
  const settings: Record<string, unknown> = existing && existing.trim() ? JSON.parse(existing) : {};
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    throw new Error("settings.json is not a JSON object");
  }
  const packages = (settings.packages ??= []) as unknown[];
  if (!Array.isArray(packages)) throw new Error('"packages" is not an array');
  const isOurs = (p: unknown) => {
    const src = typeof p === "string" ? p : p && typeof p === "object" ? (p as { source?: unknown }).source : undefined;
    return typeof src === "string" && /^npm:dotnet-impact(@|$)/.test(src);
  };
  if (!packages.some(isOurs)) packages.push(PI_PACKAGE_SOURCE);
  const indent = existing ? detectIndent(existing) : 2;
  return JSON.stringify(settings, null, indent) + "\n";
}

function detectIndent(json: string): number {
  const m = json.match(/^( +)"/m);
  return m ? m[1].length : 2;
}

/**
 * Add the lint-staged task to a JSON config object (package.json's
 * "lint-staged" key or .lintstagedrc.json). An existing task for the same
 * glob that already runs impact is kept.
 */
export function mergeLintStaged(config: Record<string, unknown>, command: string): Record<string, unknown> {
  const task = `${command} run ${HOOK_RUN_FLAGS}`;
  const current = config[EXT_GLOB];
  if (current === undefined) return { ...config, [EXT_GLOB]: task };
  const list = Array.isArray(current) ? current : [current];
  if (list.some((t) => typeof t === "string" && /\bimpact\b.*\brun\b/.test(t))) return config;
  return { ...config, [EXT_GLOB]: [...list, task] };
}

/**
 * Append the pre-commit.com block to an existing config, or update it.
 * Returns undefined when the file's layout is not one we can extend safely
 * (no top-level `repos:` list, or another top-level key after it).
 */
export function mergePreCommitConfig(existing: string | undefined, command: string): string | undefined {
  if (existing === undefined || existing.trim() === "") {
    return `repos:\n${preCommitBlock(command, "  ")}\n`;
  }
  const lines = existing.split("\n");
  const reposIdx = lines.findIndex((l) => /^repos:\s*(#.*)?$/.test(l));
  if (reposIdx < 0) return undefined;
  const firstItem = lines.slice(reposIdx + 1).find((l) => /^\s*-\s/.test(l));
  const indent = firstItem ? firstItem.match(/^(\s*)-/)![1] : "  ";
  if (existing.includes(YAML_BEGIN)) {
    return upsertMarkedBlock(existing, preCommitBlock(command, indent), YAML_BEGIN, YAML_END);
  }
  const laterTopLevel = lines.slice(reposIdx + 1).some((l) => /^[^\s#-]/.test(l));
  if (laterTopLevel) return undefined;
  if (/^repos:\s*\[\s*\]\s*$/m.test(existing)) return undefined;
  const body = existing.replace(/\n*$/, "\n");
  return body + preCommitBlock(command, indent) + "\n";
}

// ---------------------------------------------------------------------------
// planning + applying
// ---------------------------------------------------------------------------

function read(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function change(file: string, before: string | undefined, after: string, extra: Partial<PlannedChange> = {}): PlannedChange {
  const action: ChangeAction = before === undefined ? "create" : before === after ? "unchanged" : "update";
  return { file, action, before, after, ...extra };
}

function conflict(file: string, before: string | undefined, after: string, note: string, force?: boolean): PlannedChange {
  if (force) return { ...change(file, before, after), note: `overwritten (--force): ${note}` };
  return { file, action: "conflict", before, after, note };
}

export interface InitContext {
  repoRoot: string;
  /** Resolved hooks dir (`git rev-parse --git-path hooks`, honours core.hooksPath). */
  hooksDir: string;
}

export function planInit(ctx: InitContext, opts: InitOptions): PlannedChange[] {
  const { repoRoot } = ctx;
  const cmd = opts.command;
  const timeoutS = opts.hookTimeoutS ?? DEFAULT_HOOK_TIMEOUT_S;
  const plan: PlannedChange[] = [];

  if (opts.gitHook) {
    const file = path.join(ctx.hooksDir, opts.gitHook);
    const before = read(file);
    const after = gitHookScript(opts.gitHook, cmd);
    const entry =
      before === undefined || before.includes(HOOK_MARKER)
        ? change(file, before, after)
        : conflict(file, before, after, `an existing ${opts.gitHook} hook; add \`${cmd} run${opts.gitHook === "pre-commit" ? " --staged" : ""}\` to it, or pass --force`, opts.force);
    if (entry.action !== "conflict") entry.mode = 0o755;
    plan.push(entry);
  }

  if (opts.lintStaged) {
    const pkgFile = path.join(repoRoot, "package.json");
    const pkgText = read(pkgFile);
    const pkg = pkgText ? safeJson(pkgText) : undefined;
    const rcJson = path.join(repoRoot, ".lintstagedrc.json");
    const rcPlain = path.join(repoRoot, ".lintstagedrc");
    const others = [".lintstagedrc.yaml", ".lintstagedrc.yml", ".lintstagedrc.js", ".lintstagedrc.cjs", ".lintstagedrc.mjs", "lint-staged.config.js", "lint-staged.config.cjs", "lint-staged.config.mjs"]
      .map((f) => path.join(repoRoot, f))
      .filter((f) => fs.existsSync(f));
    const snippet = JSON.stringify({ [EXT_GLOB]: `${cmd} run` }, null, 2);
    if (pkg && typeof pkg["lint-staged"] === "object" && pkg["lint-staged"] !== null) {
      const merged = mergeLintStaged(pkg["lint-staged"] as Record<string, unknown>, cmd);
      plan.push(change(pkgFile, pkgText, JSON.stringify({ ...pkg, "lint-staged": merged }, null, detectIndent(pkgText!)) + "\n"));
    } else if (fs.existsSync(rcJson) || (fs.existsSync(rcPlain) && safeJson(read(rcPlain)!) !== undefined)) {
      const file = fs.existsSync(rcJson) ? rcJson : rcPlain;
      const text = read(file)!;
      const cfg = safeJson(text);
      if (cfg) plan.push(change(file, text, JSON.stringify(mergeLintStaged(cfg, cmd), null, detectIndent(text)) + "\n"));
      else plan.push({ file, action: "conflict", before: text, note: `not valid JSON; add this task yourself:\n${snippet}` });
    } else if (others.length > 0 || fs.existsSync(rcPlain)) {
      const file = others[0] ?? rcPlain;
      plan.push({ file, action: "conflict", before: read(file), note: `lint-staged config in a format impact does not edit; add this task:\n${snippet}` });
    } else {
      plan.push(change(rcJson, undefined, JSON.stringify(mergeLintStaged({}, cmd), null, 2) + "\n", {
        note: "lint-staged runs from a pre-commit hook (husky or similar); install it if you have not",
      }));
    }
  }

  if (opts.preCommitConfig) {
    const file = path.join(repoRoot, ".pre-commit-config.yaml");
    const before = read(file);
    const merged = mergePreCommitConfig(before, cmd);
    if (merged !== undefined) plan.push(change(file, before, merged, { note: before === undefined ? "then run `pre-commit install`" : undefined }));
    else
      plan.push({
        file,
        action: "conflict",
        before,
        note: `layout impact does not edit automatically; add under repos:\n${preCommitBlock(cmd, "  ")}`,
      });
  }

  if (opts.claudeCode) {
    const file = path.join(repoRoot, ".claude", "settings.json");
    const before = read(file);
    try {
      plan.push(change(file, before, mergeClaudeSettings(before, cmd, timeoutS, opts.noDaemon)));
    } catch (err) {
      plan.push({
        file,
        action: "conflict",
        before,
        note: `${(err as Error).message}; add this under hooks.PostToolUse yourself:\n` +
          JSON.stringify({ matcher: CLAUDE_MATCHER, hooks: [{ type: "command", command: claudeHookCommand(cmd, timeoutS, opts.noDaemon), timeout: timeoutS + HOOK_SETTINGS_HEADROOM_S }] }, null, 2),
      });
    }
    const md = path.join(repoRoot, "CLAUDE.md");
    const mdBefore = read(md);
    plan.push(change(md, mdBefore, upsertMarkedBlock(mdBefore, agentSnippet(cmd, "claude"), MD_BEGIN, MD_END)));
  }

  if (opts.agentsMd) {
    const md = path.join(repoRoot, "AGENTS.md");
    const before = read(md);
    plan.push(change(md, before, upsertMarkedBlock(before, agentSnippet(cmd, "generic"), MD_BEGIN, MD_END)));
  }

  if (opts.pi) {
    const file = path.join(repoRoot, ".pi", "settings.json");
    const before = read(file);
    try {
      plan.push(
        change(file, before, mergePiSettings(before), {
          note: "pi installs the package once the project is trusted; or `pi install npm:dotnet-impact` for every project",
        })
      );
    } catch (err) {
      plan.push({
        file,
        action: "conflict",
        before,
        note: `${(err as Error).message}; add "${PI_PACKAGE_SOURCE}" to its "packages" yourself, or run \`pi install -l ${PI_PACKAGE_SOURCE}\``,
      });
    }
  }

  if (opts.ci === "github") {
    const file = path.join(repoRoot, ".github", "workflows", "impact.yml");
    const before = read(file);
    const after = githubWorkflow(cmd);
    if (before === undefined || before === after) plan.push(change(file, before, after));
    else plan.push(conflict(file, before, after, "the workflow exists and differs; pass --force to replace it", opts.force));
  }

  return plan;
}

function safeJson(text: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Minimal unified diff (whole-file hunk context of 3 lines), for review output. */
export function unifiedDiff(before: string | undefined, after: string, label: string): string {
  const a = before === undefined ? [] : before.split("\n");
  const b = after.split("\n");
  // LCS table; files here are small (configs, snippets).
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops: Array<{ t: " " | "-" | "+"; s: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: " ", s: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push({ t: "-", s: a[i++] });
    else ops.push({ t: "+", s: b[j++] });
  }
  while (i < n) ops.push({ t: "-", s: a[i++] });
  while (j < m) ops.push({ t: "+", s: b[j++] });
  const keep = new Set<number>();
  ops.forEach((op, k) => {
    if (op.t !== " ") for (let d = -3; d <= 3; d++) keep.add(k + d);
  });
  const out = [`--- ${before === undefined ? "/dev/null" : `a/${label}`}`, `+++ b/${label}`];
  let gap = false;
  ops.forEach((op, k) => {
    if (keep.has(k)) {
      if (gap) out.push("@@ … @@");
      gap = false;
      out.push(`${op.t}${op.s}`);
    } else gap = true;
  });
  return out.join("\n");
}

export function applyPlan(plan: PlannedChange[]): void {
  for (const c of plan) {
    if (c.action !== "create" && c.action !== "update") continue;
    fs.mkdirSync(path.dirname(c.file), { recursive: true });
    fs.writeFileSync(c.file, c.after!);
    if (c.mode !== undefined) fs.chmodSync(c.file, c.mode);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const INIT_USAGE = [
  "usage: impact init [options] [--dry-run] [--force] [--command <cmd>]",
  "  --git-hook pre-commit|pre-push   install a git hook (honours core.hooksPath)",
  "  --lint-staged                    add a lint-staged task (package.json or .lintstagedrc.json)",
  "  --pre-commit-config              add a local hook to .pre-commit-config.yaml (pre-commit.com)",
  "  --claude-code                    PostToolUse hook in .claude/settings.json + CLAUDE.md section",
  "  --agents-md                      AGENTS.md section for other coding agents",
  "  --pi                             pi: the dotnet-impact package (CLI + extension) in .pi/settings.json",
  "  --ci github                      .github/workflows/impact.yml (affected tests on PRs)",
  "  --hook-timeout <seconds>         time budget for the Claude Code hook run (default 240)",
  "  --no-daemon                      Claude Code hook without the impact serve daemon",
  "  --command <cmd>                  how generated files call impact (default: impact if on PATH,",
  "                                   else npx --yes dotnet-impact)",
  "  --dry-run                        show the diffs, write nothing",
  "  --force                          overwrite files impact cannot merge (diff shown first)",
].join("\n");

export interface ParsedInit {
  opts?: Omit<InitOptions, "command"> & { command?: string };
  errors: string[];
}

export function parseInitArgs(argv: string[]): ParsedInit {
  const errors: string[] = [];
  const o: Omit<InitOptions, "command"> & { command?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) {
        errors.push(`${a} requires a value`);
        return undefined;
      }
      i++;
      return v;
    };
    switch (a) {
      case "--git-hook": {
        const v = val();
        if (v !== undefined) {
          if ((GIT_HOOKS as readonly string[]).includes(v)) o.gitHook = v as GitHookKind;
          else errors.push(`--git-hook ${v} is not valid (expected: ${GIT_HOOKS.join(", ")})`);
        }
        break;
      }
      case "--ci": {
        const v = val();
        if (v !== undefined) {
          if (v === "github") o.ci = "github";
          else errors.push(`--ci ${v} is not valid (expected: github)`);
        }
        break;
      }
      case "--hook-timeout": {
        const v = val();
        if (v !== undefined) {
          if (/^[1-9]\d*$/.test(v)) o.hookTimeoutS = Number(v);
          else errors.push(`--hook-timeout ${v} is not valid (expected: a positive integer)`);
        }
        break;
      }
      case "--command": {
        const v = val();
        if (v !== undefined) {
          if (/[\n\r]/.test(v) || v.trim() === "") errors.push("--command must be a single non-empty line");
          else o.command = v.trim();
        }
        break;
      }
      case "--lint-staged":
        o.lintStaged = true;
        break;
      case "--pre-commit-config":
        o.preCommitConfig = true;
        break;
      case "--claude-code":
        o.claudeCode = true;
        break;
      case "--no-daemon":
        o.noDaemon = true;
        break;
      case "--agents-md":
        o.agentsMd = true;
        break;
      case "--pi":
        o.pi = true;
        break;
      case "--dry-run":
        o.dryRun = true;
        break;
      case "--force":
        o.force = true;
        break;
      default:
        errors.push(a.startsWith("--") ? `unknown flag: ${a}` : `init does not take arguments: ${a}`);
    }
  }
  if (errors.length === 0 && !(o.gitHook || o.lintStaged || o.preCommitConfig || o.claudeCode || o.agentsMd || o.pi || o.ci)) {
    errors.push("init needs at least one of --git-hook, --lint-staged, --pre-commit-config, --claude-code, --agents-md, --pi, --ci");
  }
  return errors.length ? { errors } : { opts: o, errors };
}

/**
 * "impact" when this very CLI is what `impact` on PATH resolves to (a global
 * or linked install), otherwise the npx form that works without installing.
 */
export function defaultCommand(env: NodeJS.ProcessEnv = process.env): string {
  const self = safeRealpath(path.join(__dirname, "..", "cli.js"));
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".CMD;.EXE").split(";") : [""];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `impact${ext.toLowerCase()}`);
      if (!fs.existsSync(candidate)) continue;
      if (safeRealpath(candidate) === self) return "impact";
      // npm's Windows shims are scripts that name the target; accept them.
      if (process.platform === "win32" && read(candidate)?.includes("dotnet-impact")) return "impact";
    }
  }
  return "npx --yes dotnet-impact";
}

function safeRealpath(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

export async function runInitCommand(argv: string[], cwd = process.cwd()): Promise<number> {
  const parsed = parseInitArgs(argv);
  if (!parsed.opts) {
    for (const e of parsed.errors) console.error(e);
    console.error(INIT_USAGE);
    return 2;
  }
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) {
    console.error("not inside a git repository");
    return 1;
  }
  const repoRoot = path.resolve(top.stdout.trim());
  const hooksRes = await git(repoRoot, ["rev-parse", "--git-path", "hooks"]);
  const hooksDir = path.resolve(repoRoot, hooksRes.stdout.trim() || path.join(".git", "hooks"));
  const opts: InitOptions = { ...parsed.opts, command: parsed.opts.command ?? defaultCommand() };

  const plan = planInit({ repoRoot, hooksDir }, opts);
  const rel = (f: string) => path.relative(repoRoot, f).split(path.sep).join("/") || f;
  let conflicts = 0;
  for (const c of plan) {
    const label = rel(c.file);
    if (c.action === "unchanged") {
      console.log(`unchanged  ${label}`);
      continue;
    }
    if (c.action === "conflict") {
      conflicts++;
      console.log(`skipped    ${label}: ${c.note}`);
      if (c.after !== undefined) console.log(unifiedDiff(c.before, c.after, label));
      continue;
    }
    const verb = opts.dryRun ? (c.action === "create" ? "would create" : "would update") : c.action === "create" ? "created" : "updated";
    console.log(`${verb.padEnd(10)} ${label}${c.note ? ` (${c.note})` : ""}`);
    // A new file's whole content is shown on --dry-run only; edits to
    // existing files always show their diff.
    if (c.action === "update" || opts.dryRun) console.log(unifiedDiff(c.before, c.after!, label));
  }
  if (!opts.dryRun) applyPlan(plan);
  console.log(`\ncommand used in generated files: ${opts.command}  (override with --command)`);
  if (opts.dryRun) console.log("dry run: nothing written");
  return conflicts > 0 ? 1 : 0;
}

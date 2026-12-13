import { spawn } from "child_process";
import * as path from "path";
import { EDIT_EXTENSIONS, editKind, findRepoRoot, inDotnetProject } from "./editKinds";

/**
 * `impact hook claude-code`: a Claude Code PostToolUse hook in one command.
 *
 * Claude Code runs the hook after every matching tool call and writes one
 * JSON object to its stdin (https://code.claude.com/docs/en/hooks, section
 * "PostToolUse"): `hook_event_name`, `tool_name`, `tool_input` (for
 * Write/Edit: `file_path`, absolute), `tool_response`, `cwd`, `session_id`.
 *
 * What goes back, per the same page:
 *  - exit 0 + JSON on stdout is parsed. For PostToolUse, top-level
 *    `decision: "block"` with `reason` puts the reason next to the tool
 *    result for Claude; `hookSpecificOutput.additionalContext` adds a
 *    system reminder. Plain stdout is not shown to Claude for this event.
 *  - exit 2 shows stderr to Claude; any other code is a non-blocking error
 *    the user sees, Claude does not.
 * So this command always exits 0 with JSON when it has something to say,
 * and exits 1 only for its own malfunctions (bad stdin), which must not be
 * mistaken by the agent for a test result.
 *
 * Fast and safe by construction: anything that is not a C# source, an
 * MSBuild or solution file, or project content inside a .NET project
 * (editKinds.ts: the file kinds the runner's project fallback handles)
 * returns before a Runner, a git call or a dotnet process exists; the
 * edited file is passed as the single positional argument (never
 * interpolated into a shell); the run is `--strict --format json`, bounded by `--timeout`, and waits for a concurrent run's lock
 * instead of reporting it as busy. It never builds a missing impact map
 * (`--no-build-map`): a checkout's first map build is minutes of solution
 * build and test discovery, not something to hide in a per-edit hook.
 *
 * Runs go through `impact serve` by default (`--daemon`: started on the
 * first edit, warm test hosts and hot patching afterwards, docs/serve.md),
 * because this is the per-edit loop the daemon exists for. `--no-daemon`
 * opts out. A daemon that cannot start or fails mid-run makes the CLI run
 * in-process within the same --timeout; the hook only ever reports what a
 * run returned, so a daemon failure cannot turn into a pass.
 */

/** File types whose edit can change test outcomes (editKinds.ts). */
export const HOOK_EXTENSIONS = EDIT_EXTENSIONS;

export const DEFAULT_HOOK_TIMEOUT_S = 240;

/**
 * Seconds between impact's own --timeout and the hard kill of the child:
 * after an abort the CLI allows a run 45 s to wind down before it reports
 * the timeout itself, and the report must win over the kill.
 */
export const HOOK_KILL_GRACE_S = 60;
/**
 * Seconds Claude Code's own `timeout` (settings.json) adds on top of
 * impact's --timeout: the kill grace plus process start and the report.
 */
export const HOOK_SETTINGS_HEADROOM_S = 90;

/** The documented `impact run --format json` report (schema 1), as far as the hook reads it. */
export interface HookRunReport {
  schema?: number;
  status: "passed" | "failed" | "build-failed" | "nothing-affected" | "not-verified";
  reason?: string;
  detail?: string;
  summary?: { passed: number; failed: number; skipped: number; durationMs: number };
  failures?: Array<{ test: string; class?: string; message?: string; file?: string; line?: number }>;
  buildErrors?: Array<{ file: string; line: number; column: number; code: string; message: string }>;
}

export interface HookOutput {
  decision?: "block";
  reason?: string;
  suppressOutput?: boolean;
  hookSpecificOutput?: { hookEventName: "PostToolUse"; additionalContext: string };
}

/** The edited file named by a PostToolUse payload, if the tool edits files. */
export function editedFile(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const p = payload as { tool_input?: Record<string, unknown> };
  const fp = p.tool_input?.file_path;
  return typeof fp === "string" && fp.length > 0 ? fp : undefined;
}

/** Whether the file's kind can change test outcomes (no file system access; see shouldRunFor). */
export function isRelevantFile(file: string): boolean {
  return editKind(file) !== undefined;
}

export interface EditFilterDeps {
  repoRootOf?: (file: string) => string | undefined;
  inProject?: (file: string, root: string) => boolean;
}

/**
 * Whether an edit to `abs` should start a run. Code (C#, MSBuild, solution
 * files) always does, as before. Project content (json, xml, config, resx,
 * razor, cshtml) only inside a git repository and under a .NET project
 * file, which is the runner's own rule for such files: anything else would
 * either come back nothing-affected or, in a checkout without an impact
 * map, put the no-map note on every package.json or settings edit.
 * Build output, node_modules, dot directories (.claude, .vscode, .github)
 * and JavaScript toolchain json never do.
 */
export function shouldRunFor(abs: string, deps: EditFilterDeps = {}): boolean {
  if (!isRelevantFile(abs)) return false;
  const root = (deps.repoRootOf ?? findRepoRoot)(abs);
  const kind = editKind(abs, root);
  if (kind === "code") return true;
  if (kind !== "content" || !root) return false;
  return (deps.inProject ?? inDotnetProject)(abs, root);
}

const MAX_LISTED = 15;
const MAX_REASON_CHARS = 6000;

function oneLine(s: string | undefined, max = 300): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Turn a run report into what Claude sees. Failures block (the reason is
 * the compact failure list); passes leave one factual line of context;
 * not-verified says plainly that nothing was verified, without blocking.
 */
export function hookOutputFor(report: HookRunReport, file: string): HookOutput | undefined {
  const rel = file;
  const s = report.summary ?? { passed: 0, failed: 0, skipped: 0, durationMs: 0 };
  const context = (text: string): HookOutput => ({
    suppressOutput: true,
    hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text },
  });
  switch (report.status) {
    case "nothing-affected":
      return undefined;
    case "passed":
      return context(
        `impact: ${s.passed} affected test(s) passed after the edit to ${rel}` +
          (s.skipped ? ` (${s.skipped} skipped)` : "") +
          "."
      );
    case "not-verified": {
      const hint =
        report.reason === "no-map"
          ? " This checkout has no impact map yet and the hook does not build it (a one-time step of about a" +
            " solution build plus test discovery); run `impact run` once (it builds the map) or `impact build-map`."
          : report.reason === "timeout"
            ? " The run hit the hook's time budget."
            : "";
      return context(
        `impact: the edit to ${rel} was not verified (${report.reason ?? "unknown"}` +
          (report.detail ? `: ${oneLine(report.detail, 200)}` : "") +
          `).${hint} No tests ran for it.`
      );
    }
    case "build-failed": {
      const errs = report.buildErrors ?? [];
      const lines = errs
        .slice(0, MAX_LISTED)
        .map((e) => `- ${e.file}(${e.line},${e.column}): ${e.code} ${oneLine(e.message)}`);
      if (errs.length > MAX_LISTED) lines.push(`- … ${errs.length - MAX_LISTED} more`);
      if (lines.length === 0 && report.detail) lines.push(oneLine(report.detail, 1000));
      return block(`impact: the build failed after the edit to ${rel}; affected tests did not run.\n${lines.join("\n")}`);
    }
    case "failed": {
      const fails = report.failures ?? [];
      const lines = fails.slice(0, MAX_LISTED).map((f) => {
        const where = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
        return `- ${f.test}${where}: ${oneLine(f.message)}`;
      });
      if (fails.length > MAX_LISTED) lines.push(`- … ${fails.length - MAX_LISTED} more`);
      if (lines.length === 0 && report.detail) lines.push(oneLine(report.detail, 1000));
      const total = s.passed + s.failed + s.skipped;
      return block(
        `impact: ${s.failed} of ${total} affected test(s) failed after the edit to ${rel}.\n${lines.join("\n")}`
      );
    }
  }
  return undefined;
}

function block(reason: string): HookOutput {
  const r = reason.length > MAX_REASON_CHARS ? `${reason.slice(0, MAX_REASON_CHARS - 1)}…` : reason;
  return { decision: "block", reason: r };
}

export interface HookRunOptions {
  /** Seconds; passed to `impact run --timeout` and `--wait-lock`. */
  timeoutS: number;
  cwd: string;
  /** Use (and auto-start) the `impact serve` daemon; default true. */
  daemon?: boolean;
}

export type RunImpact = (file: string, opts: HookRunOptions) => Promise<HookRunReport>;

/** Spawn this package's own CLI for the run, so hook and CLI never drift apart. */
export const spawnImpactRun: RunImpact = (file, opts) =>
  new Promise((resolve) => {
    const cli = path.join(__dirname, "..", "cli.js");
    const args = [
      cli,
      "run",
      file,
      "--strict",
      "--format",
      "json",
      "--timeout",
      String(opts.timeoutS),
      "--wait-lock",
      String(opts.timeoutS),
      opts.daemon === false ? "--no-daemon" : "--daemon",
      // A checkout's first map build takes as long as a solution build plus
      // test discovery: never inside a per-edit hook. The hook says how to
      // create the map instead (hookOutputFor, no-map).
      "--no-build-map",
    ];
    const child = spawn(process.execPath, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    // Backstop if the CLI overruns its own --timeout (it should not).
    const killer = setTimeout(() => child.kill("SIGTERM"), (opts.timeoutS + HOOK_KILL_GRACE_S) * 1000);
    child.on("error", (err) => {
      clearTimeout(killer);
      resolve({ status: "not-verified", reason: "internal-error", detail: err.message });
    });
    child.on("close", (code, signal) => {
      clearTimeout(killer);
      const report = parseReport(stdout);
      if (report) return resolve(report);
      if (signal) return resolve({ status: "not-verified", reason: "timeout", detail: `impact run killed (${signal})` });
      resolve({
        status: "not-verified",
        reason: code === 2 ? "usage" : "internal-error",
        detail: oneLine(stderr || stdout, 500) || `impact run exited ${code}`,
      });
    });
  });

/** The last JSON object line on stdout (progress may precede it). */
export function parseReport(stdout: string): HookRunReport | undefined {
  const lines = stdout.trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const obj = JSON.parse(t);
      if (obj && typeof obj.status === "string") return obj as HookRunReport;
    } catch {
      /* not the report */
    }
  }
  return undefined;
}

export interface HookResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The whole hook as a pure-ish function: stdin text in, process result out. */
export async function claudeCodeHook(
  stdinText: string,
  opts: { timeoutS?: number; daemon?: boolean; runImpact?: RunImpact } & EditFilterDeps = {}
): Promise<HookResult> {
  let payload: unknown;
  try {
    payload = JSON.parse(stdinText);
  } catch {
    return { code: 1, stdout: "", stderr: "impact hook claude-code: stdin is not the hook JSON\n" };
  }
  const file = editedFile(payload);
  if (!file || !isRelevantFile(file)) return { code: 0, stdout: "", stderr: "" };
  const cwdField = (payload as { cwd?: unknown }).cwd;
  const cwd = typeof cwdField === "string" && cwdField ? cwdField : process.cwd();
  const abs = path.resolve(cwd, file);
  if (!shouldRunFor(abs, opts)) return { code: 0, stdout: "", stderr: "" };
  const report = await (opts.runImpact ?? spawnImpactRun)(abs, {
    timeoutS: opts.timeoutS ?? DEFAULT_HOOK_TIMEOUT_S,
    cwd: path.dirname(abs),
    daemon: opts.daemon ?? true,
  });
  const shown = path.relative(cwd, abs) || abs;
  const out = hookOutputFor(report, shown.startsWith("..") ? abs : shown);
  return { code: 0, stdout: out ? `${JSON.stringify(out)}\n` : "", stderr: "" };
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (data += d));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

export const HOOK_USAGE =
  "usage: impact hook claude-code [--timeout <seconds>] [--no-daemon]   (reads the hook JSON on stdin)";

/** `impact hook <kind> [...]` from the CLI. */
export async function runHookCommand(argv: string[]): Promise<number> {
  const [kind, ...rest] = argv;
  let timeoutS = DEFAULT_HOOK_TIMEOUT_S;
  let daemon = true;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--timeout" && /^[1-9]\d*$/.test(rest[i + 1] ?? "")) {
      timeoutS = Number(rest[++i]);
    } else if (rest[i] === "--no-daemon") {
      daemon = false;
    } else {
      console.error(`unknown or invalid argument: ${rest[i]}`);
      console.error(HOOK_USAGE);
      return 2;
    }
  }
  if (kind !== "claude-code") {
    console.error(HOOK_USAGE);
    return 2;
  }
  const res = await claudeCodeHook(await readStdin(), { timeoutS, daemon });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res.code;
}

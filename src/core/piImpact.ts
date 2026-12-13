import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { HOOK_EXTENSIONS, HOOK_KILL_GRACE_S, HookRunReport, hookOutputFor, parseReport } from "./cliHook";

/**
 * The logic behind the pi extension (src/pi/extension.ts), kept free of any
 * pi import so it compiles and tests without pi installed.
 *
 * Flow: pi's `tool_result` event reports each finished `edit`/`write` call;
 * the session collects the C# and MSBuild files among them, grouped by git
 * repository. At `turn_end` (after every tool call of the assistant message
 * has finished, before the next model request) the batch runs once per
 * repository: `impact run <files> --strict --format json --no-build-map`.
 * Failures come back as one compact message for the model; passes, nothing
 * affected and not-verified results cost no tokens, except one note per
 * session when the checkout has no impact map, and one line when a repo
 * that was failing passes again.
 */

/** pi's built-in tools that change files, and where their input names the file. */
export const PI_EDIT_TOOLS = ["edit", "write"];

/** Default `--timeout` (seconds) of a run after an edit; IMPACT_PI_TIMEOUT overrides. */
export const PI_EDIT_TIMEOUT_S = 180;
/** Default `--timeout` of an on-demand run (`/impact`, the `impact_run` tool); it may build the map. */
export const PI_EXPLICIT_TIMEOUT_S = 900;

export function isRelevantFile(file: string): boolean {
  return HOOK_EXTENSIONS.includes(path.extname(file).toLowerCase());
}

/** The absolute file an edit/write tool call changed, if any. */
export function editedPath(toolName: string, input: unknown, cwd: string): string | undefined {
  if (!PI_EDIT_TOOLS.includes(toolName) || !input || typeof input !== "object") return undefined;
  const p = (input as { path?: unknown }).path;
  if (typeof p !== "string" || p.trim() === "") return undefined;
  // Built-in tools strip a leading @ that some models put on paths.
  return path.resolve(cwd, p.trim().replace(/^@/, ""));
}

/** The git work tree containing `file` (a `.git` dir or worktree file), without spawning git. */
export function findRepoRoot(file: string, exists: (p: string) => boolean = fs.existsSync): string | undefined {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (exists(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const PROJECT_FILE = /\.(csproj|fsproj|vbproj|sln|slnx)$/i;

/**
 * Whether `file` sits under a .NET project or solution of `root`: some
 * directory from the file's up to the repo root holds a project or solution
 * file. A handful of readdirs, cached by the caller per directory.
 */
export function underDotnetProject(file: string, root: string, readdir: (dir: string) => string[] = safeReaddir): boolean {
  let dir = path.dirname(path.resolve(file));
  const top = path.resolve(root);
  for (;;) {
    if (readdir(dir).some((n) => PROJECT_FILE.test(n))) return true;
    if (dir === top) return false;
    const parent = path.dirname(dir);
    if (parent === dir || !isInside(parent, top)) return false;
    dir = parent;
  }
}

/** Whether a repo looks like .NET from its top levels (depth 0..2), for registering the tool. */
export function repoLooksDotnet(root: string, readdir: (dir: string) => string[] = safeReaddir): boolean {
  const skip = new Set([".git", "node_modules", "bin", "obj", ".vs", ".idea", "packages"]);
  let level = [path.resolve(root)];
  for (let depth = 0; depth <= 2 && level.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      for (const name of readdir(dir)) {
        if (PROJECT_FILE.test(name)) return true;
        if (depth < 2 && !skip.has(name) && !name.startsWith(".")) next.push(path.join(dir, name));
      }
    }
    level = next.slice(0, 200);
  }
  return false;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// ---------------------------------------------------------------------------
// the CLI
// ---------------------------------------------------------------------------

export interface ImpactCli {
  command: string;
  /** Arguments before `run ...` (the cli.js path when run through node). */
  prefix: string[];
  /** Run through a shell (npm's .cmd shims on Windows). */
  shell?: boolean;
}

/**
 * The CLI to run. Inside the dotnet-impact package (`pi install
 * npm:dotnet-impact`) that is the package's own out/cli.js, which matches
 * the extension's version and needs nothing on PATH; otherwise `impact` on
 * PATH.
 */
export function resolveCli(
  opts: { siblingCli?: string; env?: NodeJS.ProcessEnv; exists?: (p: string) => boolean; node?: string } = {}
): ImpactCli | undefined {
  const exists = opts.exists ?? fs.existsSync;
  const env = opts.env ?? process.env;
  if (opts.siblingCli && exists(opts.siblingCli)) {
    // Under a compiled (bun) pi, process.execPath is pi itself, not node.
    const node = opts.node ?? ((process.versions as Record<string, string | undefined>).bun ? "node" : process.execPath);
    return { command: node, prefix: [opts.siblingCli] };
  }
  const win = process.platform === "win32";
  const exts = win ? (env.PATHEXT ?? ".CMD;.EXE").split(";").map((e) => e.toLowerCase()) : [""];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `impact${ext}`);
      if (exists(candidate)) return { command: candidate, prefix: [], shell: win && /\.(cmd|bat)$/i.test(candidate) };
    }
  }
  return undefined;
}

export interface PiRunOptions {
  /** Repository root; the run's cwd. */
  cwd: string;
  timeoutS: number;
  /** Allow `impact run` to build a missing map (on-demand runs only). */
  buildMap: boolean;
  signal?: AbortSignal;
}

/** `impact run` arguments. No --daemon/--no-daemon: the CLI applies IMPACT_DAEMON / IMPACT_NO_DAEMON itself. */
export function runArgs(files: string[], opts: Pick<PiRunOptions, "timeoutS" | "buildMap">): string[] {
  const args = ["run", ...files, "--strict", "--format", "json", "--timeout", String(opts.timeoutS), "--wait-lock", String(opts.timeoutS)];
  if (!opts.buildMap) args.push("--no-build-map");
  return args;
}

export type PiRunImpact = (files: string[], opts: PiRunOptions) => Promise<HookRunReport>;

/** Spawn the CLI and read its one JSON report; anything else becomes not-verified. */
export function spawnPiRun(cli: ImpactCli): PiRunImpact {
  return (files, opts) =>
    new Promise((resolve) => {
      const args = [...cli.prefix, ...runArgs(files, opts)];
      const child = spawn(cli.command, cli.shell ? args.map(quoteForShell) : args, {
        cwd: opts.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        shell: cli.shell ?? false,
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
      const kill = () => child.kill("SIGTERM");
      // Backstop if the CLI overruns its own --timeout (it should not).
      const killer = setTimeout(kill, (opts.timeoutS + HOOK_KILL_GRACE_S) * 1000);
      opts.signal?.addEventListener("abort", kill, { once: true });
      const done = (r: HookRunReport) => {
        clearTimeout(killer);
        opts.signal?.removeEventListener("abort", kill);
        resolve(r);
      };
      child.on("error", (err) => done({ status: "not-verified", reason: "internal-error", detail: err.message }));
      child.on("close", (code, sig) => {
        const report = parseReport(stdout);
        if (report) return done(report);
        if (opts.signal?.aborted) return done({ status: "not-verified", reason: "aborted", detail: "cancelled" });
        if (sig) return done({ status: "not-verified", reason: "timeout", detail: `impact run killed (${sig})` });
        done({
          status: "not-verified",
          reason: code === 2 ? "usage" : "internal-error",
          detail: (stderr || stdout).replace(/\s+/g, " ").trim().slice(0, 500) || `impact run exited ${code}`,
        });
      });
    });
}

function quoteForShell(a: string): string {
  return /^[\w./:\\=-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------
// messages
// ---------------------------------------------------------------------------

export const NO_MAP_NOTE =
  "impact: this checkout has no impact map yet, so C# edits are not being tested. Call the impact_run tool once" +
  " (the user can type /impact) to build it: about a solution build plus test discovery. Later edits are then" +
  " tested automatically.";

export function filesLabel(files: string[], cwd: string): string {
  const shown = files.map((f) => {
    const rel = path.relative(cwd, f);
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : f;
  });
  if (shown.length === 1) return shown[0];
  const head = shown.slice(0, 5).join(", ");
  return `${shown.length} files (${head}${shown.length > 5 ? ", …" : ""})`;
}

/** One short line for the pi footer; never sent to the model. */
export function statusLine(report: HookRunReport): string {
  const s = report.summary;
  switch (report.status) {
    case "passed":
      return `impact: ${s?.passed ?? 0} passed`;
    case "nothing-affected":
      return "impact: nothing affected";
    case "failed":
      return `impact: ${s?.failed ?? 0} failed`;
    case "build-failed":
      return "impact: build failed";
    default:
      return `impact: not verified (${report.reason ?? "unknown"})`;
  }
}

/**
 * The compact failure message (test, file:line, first line of the message,
 * build errors; capped), the same text the Claude Code hook blocks with.
 */
export function failureMessage(report: HookRunReport, label: string): string | undefined {
  if (report.status !== "failed" && report.status !== "build-failed") return undefined;
  if (label) return hookOutputFor(report, label)?.reason;
  // A run over the whole working tree has no file to name.
  return hookOutputFor(report, "\0")?.reason?.replace(" after the edit to \0", "");
}

/** What an on-demand run (`/impact`, `impact_run`) shows: always one answer. */
export function explicitRunText(report: HookRunReport, label: string): string {
  const fail = failureMessage(report, label);
  if (fail) return fail;
  const s = report.summary ?? { passed: 0, failed: 0, skipped: 0, durationMs: 0 };
  const where = label ? ` for ${label}` : "";
  const auto = (report as { autoMap?: { action?: string } }).autoMap?.action;
  const mapNote = auto ? ` (impact map ${auto} first)` : "";
  switch (report.status) {
    case "passed":
      return `impact: ${s.passed} affected test(s) passed${where}${s.skipped ? ` (${s.skipped} skipped)` : ""}${mapNote}.`;
    case "nothing-affected":
      return `impact: no test is affected by the changes${where}${mapNote}.`;
    default: {
      const detail = report.detail ? `: ${report.detail.replace(/\s+/g, " ").trim().slice(0, 200)}` : "";
      const hint =
        report.reason === "timeout"
          ? " Retry, or set IMPACT_PI_EXPLICIT_TIMEOUT higher."
          : report.reason === "lock-busy"
            ? " Another impact run holds this repository; retry shortly."
            : "";
      return `impact: not verified (${report.reason ?? "unknown"}${detail}); no tests ran.${hint}`;
    }
  }
}

// ---------------------------------------------------------------------------
// session state
// ---------------------------------------------------------------------------

export interface TurnOutput {
  /** Text for the model (one custom message), if it needs to know anything. */
  message?: string;
  /** The message reports failures: make sure the model sees it in a next request. */
  failing: boolean;
  /** Footer status for the user. */
  status?: string;
  /** One-time user notice (missing CLI). */
  notice?: string;
}

export interface PiImpactState {
  /** Repository roots whose last run failed. */
  failing: string[];
  noMapNoted: boolean;
}

/** The state of the last impact message on a session branch (entries oldest first). */
export function stateFromEntries(entries: unknown[], customType: string): PiImpactState | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as { type?: string; customType?: string; details?: { state?: PiImpactState } } | null;
    if (e && e.type === "custom_message" && e.customType === customType && e.details?.state) return e.details.state;
  }
  return undefined;
}

export interface PiImpactDeps {
  /** undefined when no CLI can be found. */
  resolveCli: () => ImpactCli | undefined;
  runFor: (cli: ImpactCli) => PiRunImpact;
  env?: NodeJS.ProcessEnv;
  repoRootOf?: (file: string) => string | undefined;
  isDotnet?: (file: string, root: string) => boolean;
}

export function envTimeout(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const v = env[name];
  return v && /^[1-9]\d*$/.test(v) ? Number(v) : fallback;
}

/**
 * Per-session state: the batch of edited files waiting for the turn to end,
 * the once-per-session notes, which repos are failing, and a per-repo queue
 * so the extension never has two impact processes on one repository.
 */
export class PiImpactSession {
  private pending = new Map<string, Set<string>>();
  private failing = new Set<string>();
  private queues = new Map<string, Promise<unknown>>();
  private noMapNoted = false;
  private missingCliNoted = false;
  private dotnetCache = new Map<string, boolean>();
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly deps: PiImpactDeps) {
    this.env = deps.env ?? process.env;
  }

  /** Record a finished tool call; cheap and synchronous. Returns whether it was queued. */
  onToolResult(toolName: string, input: unknown, isError: boolean, cwd: string): boolean {
    if (isError) return false;
    const file = editedPath(toolName, input, cwd);
    if (!file || !isRelevantFile(file)) return false;
    const root = (this.deps.repoRootOf ?? findRepoRoot)(file);
    if (!root || !isInside(file, root)) return false;
    const key = `${root}\0${path.dirname(file)}`;
    let dotnet = this.dotnetCache.get(key);
    if (dotnet === undefined) {
      dotnet = (this.deps.isDotnet ?? underDotnetProject)(file, root);
      this.dotnetCache.set(key, dotnet);
    }
    if (!dotnet) return false;
    let set = this.pending.get(root);
    if (!set) this.pending.set(root, (set = new Set()));
    set.add(file);
    return true;
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  /**
   * What survives a pi restart or `/resume`: stored in the `details` of each
   * impact message (pi's documented state pattern: rebuild from the session
   * branch on session_start), so a resumed session still says "pass again"
   * and does not repeat the no-map note.
   */
  snapshot(): PiImpactState {
    return { failing: [...this.failing].sort(), noMapNoted: this.noMapNoted };
  }

  restore(state: unknown): void {
    if (!state || typeof state !== "object") return;
    const s = state as Partial<PiImpactState>;
    if (Array.isArray(s.failing)) this.failing = new Set(s.failing.filter((r): r is string => typeof r === "string"));
    if (typeof s.noMapNoted === "boolean") this.noMapNoted = s.noMapNoted;
  }

  /** Run everything edited since the last turn end: one run per repository. */
  async onTurnEnd(cwd: string, signal?: AbortSignal): Promise<TurnOutput> {
    if (this.pending.size === 0) return { failing: false };
    const cli = this.deps.resolveCli();
    if (!cli) {
      this.pending.clear();
      if (this.missingCliNoted) return { failing: false };
      this.missingCliNoted = true;
      return {
        failing: false,
        notice:
          "impact: C# edits are not being tested: no `impact` CLI found. `npm install -g dotnet-impact`," +
          " or install the extension with `pi install npm:dotnet-impact`.",
      };
    }
    const batches = [...this.pending];
    this.pending.clear();
    const timeoutS = envTimeout(this.env, "IMPACT_PI_TIMEOUT", PI_EDIT_TIMEOUT_S);
    const messages: string[] = [];
    const statuses: string[] = [];
    let failing = false;
    for (const [root, set] of batches) {
      const files = [...set].sort();
      const report = await this.serialized(root, () =>
        this.deps.runFor(cli)(files, { cwd: root, timeoutS, buildMap: false, signal })
      );
      if (report.status === "not-verified" && report.reason === "aborted") {
        // Esc during the run: keep the files for the next turn end.
        const again = this.pending.get(root) ?? new Set<string>();
        for (const f of files) again.add(f);
        this.pending.set(root, again);
        statuses.push("impact: cancelled");
        continue;
      }
      statuses.push(statusLine(report));
      const label = filesLabel(files, cwd);
      const fail = failureMessage(report, label);
      if (fail) {
        failing = true;
        this.failing.add(root);
        messages.push(fail);
      } else if (report.status === "passed" || report.status === "nothing-affected") {
        if (this.failing.delete(root)) {
          const n = report.summary?.passed ?? 0;
          messages.push(
            report.status === "passed"
              ? `impact: the affected tests pass again after the edit to ${label} (${n} passed).`
              : `impact: no test is affected by the edit to ${label}; the earlier failures were not re-run.`
          );
        }
      } else if (report.reason === "no-map" && !this.noMapNoted) {
        this.noMapNoted = true;
        messages.push(NO_MAP_NOTE);
      }
      // Other not-verified results (lock busy, timeout, no dotnet, ...)
      // only show in the footer: nothing for the model to act on.
    }
    return { failing, message: messages.length ? messages.join("\n\n") : undefined, status: statuses.join(" | ") || undefined };
  }

  /** An on-demand run (`/impact`, the tool). No files = the whole working-tree change set. */
  async runExplicit(root: string, files: string[], cwd: string, signal?: AbortSignal): Promise<{ text: string; report?: HookRunReport }> {
    const cli = this.deps.resolveCli();
    if (!cli) return { text: "impact: no `impact` CLI found. Install it with `npm install -g dotnet-impact`." };
    const timeoutS = envTimeout(this.env, "IMPACT_PI_EXPLICIT_TIMEOUT", PI_EXPLICIT_TIMEOUT_S);
    const report = await this.serialized(root, () => this.deps.runFor(cli)(files, { cwd: root, timeoutS, buildMap: true, signal }));
    if (report.status === "failed" || report.status === "build-failed") this.failing.add(root);
    else if (report.status === "passed" || report.status === "nothing-affected") this.failing.delete(root);
    return { text: explicitRunText(report, files.length ? filesLabel(files, cwd) : ""), report };
  }

  /** Chain `fn` after whatever this extension is already running for `root`. */
  private serialized<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(root) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.queues.set(root, tail);
    void tail.then(() => {
      if (this.queues.get(root) === tail) this.queues.delete(root);
    });
    return next;
  }
}

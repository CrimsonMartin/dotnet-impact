import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { BuildDiagnostic } from "./buildDiagnostics";
import { cliChangeSet } from "./changeset";
import { locateClasses, locateMethod, stripNesting } from "./locate";
import { waitForShadowLock } from "./lock";
import { fallbackDetail, testProjects } from "./projects";
import type { AffectedSet, DiagnosticsEvent, RunGap, RunResult, Runner } from "./runner";
import { seedDisabledByEnv } from "./siblings";
import { classesWithoutResults, failureLocation, TestOutcome } from "./trx";
import { cacheDirFor, git, locateDotnet, toRepoRelative } from "./util";

/**
 * The body of `impact run`, free of process.exit and console: it returns the
 * report the CLI renders (JSON or human) and maps to an exit code. A
 * long-lived host (`impact serve`) calls executeRun with its own warm Runner.
 *
 * The report shape is a published contract (docs/cli.md): fields are only
 * ever added, `schema` bumps on any incompatible change.
 */

export const RUN_REPORT_SCHEMA = 1 as const;

export type RunStatus = "passed" | "failed" | "build-failed" | "nothing-affected" | "not-verified";

/**
 * Why a run is not-verified, as a stable machine code. `detail` carries the
 * human sentence.
 */
export type NotVerifiedReason =
  | "no-map"
  | "lock-busy"
  | "timeout"
  | "no-results"
  | "interrupted"
  | "cancelled"
  | "dotnet-missing"
  | "no-commits"
  | "base-diff-failed"
  | "not-a-git-repo"
  | "usage"
  | "internal-error";

export interface RunFailure {
  /** Test name as the framework reports it (theory cases keep their arguments). */
  test: string;
  class: string;
  message: string;
  /** Repo-relative, forward slashes. */
  file?: string;
  /** 1-based. */
  line?: number;
}

export interface RunBuildError {
  /** Repo-relative when inside the repo, forward slashes. */
  file: string;
  /** 1-based; 0 for project-level diagnostics without a span. */
  line: number;
  column: number;
  code: string;
  message: string;
}

export interface RunSummary {
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
}

export interface RunReport {
  schema: typeof RUN_REPORT_SCHEMA;
  status: RunStatus;
  reason?: NotVerifiedReason;
  detail?: string;
  summary: RunSummary;
  failures: RunFailure[];
  buildErrors: RunBuildError[];
  ranClasses: string[];
  fallbackProjects: string[];
  changedFiles: string[];
  fastPath?: "hit" | "miss" | "off";
  /**
   * Present when this run created the checkout's impact map first (the
   * checkout had none): "built" by a map build, or "seeded" from a sibling
   * checkout's cache with nothing left to recompute. Absent otherwise.
   */
  autoMap?: AutoMapInfo;
  /**
   * Changed data files (non-code project inputs) and what file capture made
   * of each (docs/file-capture.md). Absent when no such file changed or
   * file capture is off.
   */
  dataFiles?: DataFileInfo[];
}

export interface DataFileInfo {
  /** Repo-relative, forward slashes. */
  file: string;
  /** Test projects narrowed to the classes seen reading the file: project name -> classes run. */
  narrowed?: Record<string, number>;
  /** Test projects that ran in full anyway: project name -> why. */
  fullProjects?: Record<string, string>;
}

/** The report's dataFiles from a selection's input files (only those file capture had a say on). */
export function dataFilesOf(affected: Pick<AffectedSet, "inputFiles">): DataFileInfo[] | undefined {
  const out: DataFileInfo[] = [];
  for (const i of affected.inputFiles ?? []) {
    if (!i.narrowed && !i.reasons) continue;
    out.push({
      file: i.file,
      ...(i.narrowed ? { narrowed: i.narrowed } : {}),
      ...(i.reasons ? { fullProjects: i.reasons } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

export interface AutoMapInfo {
  action: "built" | "seeded";
  /** Test classes in the map afterwards. */
  classes: number;
  /** Wall time of the map step (seeding included). */
  durationMs: number;
}

export interface ExecuteRunOptions {
  /** Explicit files (absolute, or relative to `cwd`); skips git selection. */
  files?: string[];
  /** Resolves relative `files`; defaults to the repo root. */
  cwd?: string;
  base?: string;
  staged?: boolean;
  /** Abort to stop the run; `signal.reason` (a NotVerifiedReason string) names why. */
  signal?: AbortSignal;
  /** How long to wait for the shadow lock (default 10 s). */
  waitLockMs?: number;
  /** false: the caller already holds the shadow lock. */
  lock?: boolean;
  /**
   * When the checkout has no impact map: seed it from a sibling checkout if
   * possible, build it, then run (instead of reporting not-verified/no-map).
   * Off unless set; the CLI sets it unless --no-build-map or
   * IMPACT_NO_AUTO_MAP=1.
   */
  autoMap?: boolean;
  /** Parallel test listings for the automatic map build (default: CPUs - 2, 1..12, as build-map). */
  mapParallel?: number;
  /**
   * Progress lines (the CLI writes them to stderr). `live` marks lines of the
   * automatic map build, which `impact serve` relays as they happen instead
   * of with the report.
   */
  onProgress?: (line: string, live?: boolean) => void;
}

/** Failure messages are cut here: agents pay per token. */
export const MAX_MESSAGE_CHARS = 500;
/** Lists are capped; `summary` still counts everything. */
export const MAX_LISTED = 100;

export function emptyReport(): RunReport {
  return {
    schema: RUN_REPORT_SCHEMA,
    status: "not-verified",
    summary: { passed: 0, failed: 0, skipped: 0, durationMs: 0 },
    failures: [],
    buildErrors: [],
    ranClasses: [],
    fallbackProjects: [],
    changedFiles: [],
  };
}

/**
 * Rebuild a report with the documented key order, dropping undefined
 * optionals, so JSON output is byte-stable for the same result.
 */
export function orderedReport(r: RunReport): RunReport {
  const out: Record<string, unknown> = { schema: r.schema, status: r.status };
  if (r.reason !== undefined) out.reason = r.reason;
  if (r.detail !== undefined) out.detail = r.detail;
  out.summary = {
    passed: r.summary.passed,
    failed: r.summary.failed,
    skipped: r.summary.skipped,
    durationMs: r.summary.durationMs,
  };
  out.failures = r.failures.map((f) => {
    const o: Record<string, unknown> = { test: f.test, class: f.class, message: f.message };
    if (f.file !== undefined) o.file = f.file;
    if (f.line !== undefined) o.line = f.line;
    return o;
  });
  out.buildErrors = r.buildErrors.map((e) => ({
    file: e.file,
    line: e.line,
    column: e.column,
    code: e.code,
    message: e.message,
  }));
  out.ranClasses = r.ranClasses;
  out.fallbackProjects = r.fallbackProjects;
  out.changedFiles = r.changedFiles;
  if (r.fastPath !== undefined) out.fastPath = r.fastPath;
  if (r.autoMap !== undefined)
    out.autoMap = { action: r.autoMap.action, classes: r.autoMap.classes, durationMs: r.autoMap.durationMs };
  if (r.dataFiles !== undefined)
    out.dataFiles = r.dataFiles.map((d) => ({
      file: d.file,
      ...(d.narrowed ? { narrowed: d.narrowed } : {}),
      ...(d.fullProjects ? { fullProjects: d.fullProjects } : {}),
    }));
  return out as unknown as RunReport;
}

export function notVerified(reason: NotVerifiedReason, detail: string, base?: Partial<RunReport>): RunReport {
  return { ...emptyReport(), ...base, status: "not-verified", reason, detail };
}

/**
 * Exit code for a report (docs/cli.md): 0 verified pass or nothing affected,
 * 1 tests or build failed, 3 not verified under strict. Without strict a
 * not-verified run exits 0 (hooks never block on infrastructure), except
 * internal errors and not-a-git-repo, which keep their historical 1.
 */
export function exitCodeFor(report: RunReport, strict: boolean): number {
  switch (report.status) {
    case "passed":
    case "nothing-affected":
      return 0;
    case "failed":
    case "build-failed":
      return 1;
    default:
      if (report.reason === "usage") return 2;
      if (strict) return 3;
      return report.reason === "internal-error" || report.reason === "not-a-git-repo" ? 1 : 0;
  }
}

export function truncateMessage(msg: string, max = MAX_MESSAGE_CHARS): string {
  const clean = msg.replace(/\r\n/g, "\n").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max).trimEnd()}… (truncated)`;
}

function abortCode(signal: AbortSignal | undefined): NotVerifiedReason {
  const r = signal?.reason;
  if (r === "timeout" || r === "interrupted") return r;
  return "cancelled";
}

function abortDetail(code: NotVerifiedReason): string {
  if (code === "timeout") return "time budget (--timeout) ran out before the run finished";
  if (code === "interrupted") return "interrupted by a signal before the run finished";
  return "the run was cancelled";
}

/** Repo-relative when inside the repo; otherwise the path as given (forward slashes). */
function relOrAbs(repoRoot: string, file: string): string {
  const rel = toRepoRelative(repoRoot, file);
  return rel.startsWith("../") || path.isAbsolute(rel) ? file.split(path.sep).join("/") : rel;
}

function insideRel(repoRoot: string, abs: string): string | undefined {
  const rel = toRepoRelative(repoRoot, abs);
  return rel === "" || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel) ? undefined : rel;
}

/**
 * File arguments → repo-relative paths. Relative paths resolve against `cwd`
 * (hooks run from the repo root, people from subdirectories); absolute ones
 * pass through. A path reached through a symlink (macOS /tmp, a symlinked
 * checkout) is retried on its real path, or its parent's for a deleted file.
 * Paths outside the repository can't affect its tests and come back in
 * `outside`.
 */
export function resolveFileArgs(
  repoRoot: string,
  cwd: string,
  files: string[]
): { inside: string[]; outside: string[] } {
  const inside: string[] = [];
  const outside: string[] = [];
  const real = (p: string): string | undefined => {
    try {
      return fs.realpathSync(p);
    } catch {
      return undefined;
    }
  };
  const realRoot = real(repoRoot) ?? repoRoot;
  for (const f of files) {
    const abs = path.resolve(cwd, f);
    let rel = insideRel(repoRoot, abs);
    if (rel === undefined) {
      const r = real(abs) ?? (real(path.dirname(abs)) ? path.join(real(path.dirname(abs))!, path.basename(abs)) : undefined);
      if (r) rel = insideRel(realRoot, r);
    }
    if (rel === undefined) outside.push(f);
    else inside.push(rel);
  }
  return { inside, outside };
}

/**
 * Wait for `p`, but stop waiting when `signal` aborts. Returns undefined on
 * abort; `p` keeps running (callers that must not leave it half-done give it
 * a grace period via settleWithin).
 */
async function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (!signal) return p;
  if (signal.aborted) return undefined;
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([p, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    p.catch(() => undefined),
    new Promise((r) => {
      timer = setTimeout(r, ms);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/**
 * Leftovers a killed run can leave in the shadow worktree (a git process
 * killed mid-checkout): a stale index.lock blocks every later checkout, and
 * a shadow whose HEAD no longer resolves can't be reused. Only called under
 * the shadow lock, so no other impact process is using the shadow.
 */
export async function recoverShadow(repoRoot: string): Promise<void> {
  const dir = path.join(cacheDirFor(repoRoot), "shadow");
  const dotGit = path.join(dir, ".git");
  if (!fs.existsSync(dotGit)) return;
  try {
    const pointer = fs.readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+?)\s*$/m);
    if (pointer) fs.rmSync(path.join(pointer[1], "index.lock"), { force: true });
  } catch {
    /* not a worktree pointer file */
  }
  const head = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head.code !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    await git(repoRoot, ["worktree", "prune"]);
  }
}

/** Build errors still standing at the end of the run, per project. */
function collectBuildErrors(events: Map<string, BuildDiagnostic[]>, repoRoot: string): RunBuildError[] {
  const out: RunBuildError[] = [];
  for (const diags of events.values()) {
    for (const d of diags) {
      if (d.severity !== "error") continue;
      const spanless = d.startLine === 0 && d.startCol === 0 && !/\.(cs|fs|vb|razor|cshtml)$/i.test(d.file);
      out.push({
        file: relOrAbs(repoRoot, d.file),
        line: spanless ? 0 : d.startLine + 1,
        column: spanless ? 0 : d.startCol + 1,
        code: d.code,
        message: truncateMessage(d.message),
      });
    }
  }
  out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
  return out;
}

function methodName(test: string): string {
  return test.replace(/\(.*\)$/s, "").split(".").pop() ?? test;
}

/**
 * Failures with a source location: the stack frame inside the repo first
 * (trx.failureLocation), else the test method's declaration found by
 * scanning its project's sources (locate.ts).
 */
function failuresOf(
  outcomes: TestOutcome[],
  runner: Runner,
  shadowDir: string | undefined
): RunFailure[] {
  const repoRoot = runner.repoRoot;
  const located = new Map<string, Map<string, { file: string; line: number }>>();
  const classIndex = (csprojRel: string) => {
    let idx = located.get(csprojRel);
    if (!idx) {
      idx = locateClasses(path.join(repoRoot, path.dirname(csprojRel)));
      located.set(csprojRel, idx);
    }
    return idx;
  };
  const out: RunFailure[] = [];
  for (const o of outcomes) {
    if (o.passed || o.skipped) continue;
    const f: RunFailure = {
      test: o.method,
      class: o.classFqn,
      message: truncateMessage(o.message ?? ""),
    };
    const loc = o.stackTrace ? failureLocation(o.stackTrace, repoRoot, shadowDir) : undefined;
    if (loc) {
      f.file = toRepoRelative(repoRoot, loc.file);
      f.line = loc.line;
    } else {
      const csproj = runner.map.entry(o.classFqn)?.csproj;
      if (csproj) {
        const cls = classIndex(csproj).get(stripNesting(o.classFqn));
        if (cls) {
          const line = locateMethod(cls.file, methodName(o.method));
          f.file = toRepoRelative(repoRoot, cls.file);
          f.line = (line ?? cls.line) + 1;
        }
      }
    }
    out.push(f);
  }
  return out;
}

function fastPathOf(log: string | undefined): RunReport["fastPath"] {
  const m = log?.match(/fastpath=(hit|miss|off)/);
  return m ? (m[1] as "hit" | "miss" | "off") : undefined;
}

/**
 * Run the tests affected by a change set and return the report. Never
 * throws: unexpected errors come back as not-verified/internal-error.
 */
export async function executeRun(runner: Runner, opts: ExecuteRunOptions = {}, plan?: RunPlan): Promise<RunReport> {
  const t0 = Date.now();
  const finish = (r: RunReport): RunReport => {
    r.summary.durationMs = Date.now() - t0;
    return orderedReport(r);
  };
  try {
    return finish(await executeRunInner(runner, opts, plan));
  } catch (e) {
    return finish(notVerified("internal-error", e instanceof Error ? e.message : String(e)));
  }
}

/**
 * The part of a run decided without the shadow: selection, the map, and the
 * preconditions. Either the final report (nothing affected, no map, no
 * dotnet, no commits, base diff failed, aborted) or the affected set that
 * needs the shadow lock, a build and tests.
 */
export type RunPlan =
  | { kind: "decided"; report: RunReport }
  | { kind: "needs-shadow"; affected: AffectedSet; base: Partial<RunReport> }
  /** No map yet and opts.autoMap: build it under the shadow lock, then select from `changed`. */
  | { kind: "needs-map"; changed: string[]; base: Partial<RunReport> };

/**
 * Plan a run without touching the shadow (no lock, no build). Passing the
 * plan to executeRun continues from it, so nothing is selected twice.
 * `impact run --daemon` plans first and starts a daemon only for a plan
 * that needs the shadow: a daemon can serve nothing else.
 */
export async function planRun(runner: Runner, opts: ExecuteRunOptions = {}): Promise<RunPlan> {
  const decided = (report: RunReport): RunPlan => ({ kind: "decided", report });
  const repoRoot = runner.repoRoot;
  const progress = opts.onProgress ?? (() => undefined);
  const signal = opts.signal;
  if (signal?.aborted) return decided(notVerified(abortCode(signal), abortDetail(abortCode(signal))));

  // --- selection (no lock, no shadow) ---
  let changed: string[];
  if (opts.files && opts.files.length > 0) {
    const { inside, outside } = resolveFileArgs(repoRoot, opts.cwd ?? repoRoot, opts.files);
    changed = inside;
    if (outside.length > 0) {
      progress(
        `ignoring ${outside.length} path(s) outside the repository: ${outside.slice(0, 3).join(", ")}` +
          (outside.length > 3 ? ", …" : "")
      );
    }
  } else {
    const sel = await cliChangeSet(repoRoot, { base: opts.base, staged: opts.staged });
    if (sel.error) return decided(notVerified("base-diff-failed", sel.error, { changedFiles: sel.files }));
    changed = sel.files;
  }
  if (changed.length === 0) {
    return decided({ ...emptyReport(), status: "nothing-affected", detail: "no changes detected" });
  }

  if (runner.map.classCount === 0) {
    const changedFiles = changed.map((f) => f.split(path.sep).join("/"));
    if (!opts.autoMap) {
      return decided(
        notVerified(
          "no-map",
          "no impact map yet and the automatic map build is off (--no-build-map, IMPACT_NO_AUTO_MAP=1): " +
            "run `impact build-map` first",
          { changedFiles }
        )
      );
    }
    // Nothing to map, nothing to build it for: say so instead of building
    // the solution on every run.
    if (testProjects(runner.projectGraph()).length === 0) {
      return decided(
        notVerified("no-map", "no impact map yet, and no test projects were found to build one from", { changedFiles })
      );
    }
    const pre = await preconditions(repoRoot, { changedFiles });
    if (pre) return decided(pre);
    return { kind: "needs-map", changed, base: { changedFiles } };
  }
  const affected = runner.computeAffected(changed);
  const base: Partial<RunReport> = {
    ranClasses: affected.classes,
    fallbackProjects: affected.fallbackProjects.map((p) => p.name),
    changedFiles: affected.changedFiles,
  };
  if (affected.classes.length === 0 && affected.fallbackProjects.length === 0) {
    return decided({ ...emptyReport(), ...base, status: "nothing-affected", detail: "no tests affected by this change" });
  }

  // --- preconditions for actually running ---
  const pre = await preconditions(repoRoot, base);
  if (pre) return decided(pre);
  return { kind: "needs-shadow", affected, base };
}

/** What must hold before anything is built: a dotnet to build with, a HEAD to build. */
async function preconditions(repoRoot: string, base: Partial<RunReport>): Promise<RunReport | undefined> {
  if (!locateDotnet()) {
    return notVerified(
      "dotnet-missing",
      "the dotnet executable was not found (PATH, DOTNET_ROOT, ~/.dotnet, system locations); " +
        "install the .NET SDK or set IMPACT_DOTNET to its path",
      base
    );
  }
  const head = await git(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head.code !== 0) {
    return notVerified("no-commits", "the repository has no commits yet; impact runs tests against HEAD + your changes", base);
  }
  return undefined;
}

/**
 * How long an aborted automatic map build may take to stop before the lock
 * is released anyway. The CLI kills its process tree on abort, so its builds
 * end at once; in a daemon the build step in flight runs to completion (no
 * further step starts) and the shadow lock stays held until it has.
 */
const MAP_ABORT_SETTLE_MS = 10 * 60 * 1000;

/** Runner log lines about seeding a new cache (siblings.ts), shown during the map build. */
const SEED_LOG_RE = /^(seeded from |seed: |cache: removed )/;

type AutoMapOutcome = { kind: "ready"; autoMap?: AutoMapInfo } | { kind: "report"; report: RunReport };

/**
 * The automatic map build of `impact run` in a checkout without a map,
 * under the shadow lock: prepare the shadow (which seeds a brand-new cache
 * from a sibling checkout, siblings.ts), and unless the seed left a map with
 * nothing to recompute, discover and build the map exactly as
 * `impact build-map` does. Abortable between steps; what finished (builds,
 * test listings) is kept, so a run cut off by --timeout leaves the next one
 * less to do.
 */
async function autoBuildMap(runner: Runner, opts: ExecuteRunOptions, base: Partial<RunReport>): Promise<AutoMapOutcome> {
  const signal = opts.signal;
  const progress = opts.onProgress ?? (() => undefined);
  const usable = () => runner.map.classCount > 0 && runner.map.seededClasses().length === 0;
  // Another process may have built it while this one waited for the lock
  // (its map build also seeds learned bindings).
  runner.map.reload();
  if (usable()) {
    runner.bindings.reload();
    return { kind: "ready" };
  }

  const t0 = Date.now();
  const secs = () => `${((Date.now() - t0) / 1000).toFixed(0)}s`;
  const say = (m: string) => progress(`impact map [${secs()}]: ${m}`, true);
  const graph = runner.projectGraph();
  progress(
    "impact: no impact map for this checkout yet; building it once before running tests " +
      `(${graph.projects.size} projects, ${testProjects(graph).length} test projects). ` +
      "This takes about as long as a solution build plus test discovery (minutes on a large repository); " +
      "later runs reuse the map. Opt out with --no-build-map.",
    true
  );
  const prevLog = runner.logSink;
  runner.logSink = (m) => {
    if (SEED_LOG_RE.test(m)) say(m);
    prevLog(m);
  };
  const cancelled = () => signal?.aborted === true;
  const parallel = opts.mapParallel ?? Math.max(1, Math.min(12, os.cpus().length - 2));
  const work = (async (): Promise<{ action: "built" | "seeded"; failed: string[] } | null> => {
    const seeding = runner.seedFromSiblings && !seedDisabledByEnv();
    say(`preparing the shadow worktree${seeding ? " (seeded from another checkout of this repository when there is one)" : ""}`);
    await runner.prepare();
    if (usable()) return { action: "seeded", failed: [] };
    if (cancelled()) return null;
    const discovered = await runner.discoverAll({ parallel, onPhase: say, shouldCancel: cancelled });
    if (cancelled()) return null;
    const res = await runner.buildMap({ discovered, onPhase: say, shouldCancel: cancelled });
    if (cancelled()) return null;
    return { action: "built", failed: res.failed };
  })();
  try {
    const out = await untilAborted(work, signal);
    if (!out) {
      // Let the step in flight stop (or finish) before the lock goes.
      await settleWithin(work, MAP_ABORT_SETTLE_MS);
      const code = abortCode(signal);
      say(`stopped after ${secs()}`);
      return {
        kind: "report",
        report: notVerified(
          code,
          `${abortDetail(code)}: the one-time impact map build for this checkout was still running after ${secs()}. ` +
            "Builds and test listings that finished are kept, so the next `impact run` continues from there; " +
            "give it a larger --timeout, or run `impact build-map` once.",
          base
        ),
      };
    }
    if (out.failed.length > 0) {
      say(`incomplete (${out.failed.join("; ")}); the run builds the affected projects and reports their errors`);
    }
    const autoMap: AutoMapInfo = { action: out.action, classes: runner.map.classCount, durationMs: Date.now() - t0 };
    say(`${out.action}: ${autoMap.classes} test classes in ${secs()}; running the affected tests`);
    return { kind: "ready", autoMap };
  } finally {
    runner.logSink = prevLog;
  }
}

async function executeRunInner(runner: Runner, opts: ExecuteRunOptions, given?: RunPlan): Promise<RunReport> {
  const repoRoot = runner.repoRoot;
  const progress = opts.onProgress ?? (() => undefined);
  const signal = opts.signal;
  const plan = given ?? (await planRun(runner, opts));
  if (plan.kind === "decided") return plan.report;
  if (signal?.aborted) return notVerified(abortCode(signal), abortDetail(abortCode(signal)), plan.base);

  // --- shadow lock ---
  let release: (() => void) | null = () => undefined;
  if (opts.lock !== false) {
    release = await waitForShadowLock(repoRoot, { signal, waitMs: opts.waitLockMs ?? 10_000 });
    if (!release) {
      if (signal?.aborted) return notVerified(abortCode(signal), abortDetail(abortCode(signal)), plan.base);
      return notVerified(
        "lock-busy",
        plan.kind === "needs-map"
          ? "another impact process holds the shadow worktree (in a new checkout: most likely building the impact map); " +
              "retry, or wait for it with --wait-lock <s>"
          : "another impact process holds the shadow worktree",
        plan.base
      );
    }
  }
  try {
    await recoverShadow(repoRoot);
    let affected: AffectedSet;
    let base: Partial<RunReport>;
    let autoMap: AutoMapInfo | undefined;
    if (plan.kind === "needs-map") {
      const built = await autoBuildMap(runner, opts, plan.base);
      if (built.kind === "report") return built.report;
      autoMap = built.autoMap;
      affected = runner.computeAffected(plan.changed);
      base = {
        ranClasses: affected.classes,
        fallbackProjects: affected.fallbackProjects.map((p) => p.name),
        changedFiles: affected.changedFiles,
        autoMap,
      };
      if (signal?.aborted) return notVerified(abortCode(signal), abortDetail(abortCode(signal)), base);
      if (affected.classes.length === 0 && affected.fallbackProjects.length === 0) {
        return { ...emptyReport(), ...base, status: "nothing-affected", detail: "no tests affected by this change" };
      }
    } else {
      ({ affected, base } = plan);
    }
    progress(
      `running ${affected.classes.length} mapped test classes` +
        (affected.fallbackProjects.length
          ? ` + ${affected.fallbackProjects.length} full project(s) (${affected.buildFiles ? "shared MSBuild settings changed" : "unmapped files"})`
          : "")
    );
    // prepare() has no signal: on abort stop waiting, but give its git work
    // a grace period so a half-done checkout isn't left behind.
    const preparing = runner.prepare();
    const shadow = await untilAborted(preparing, signal);
    if (!shadow) {
      await settleWithin(preparing, 30_000);
      return notVerified(abortCode(signal), abortDetail(abortCode(signal)), base);
    }

    // Capture diagnostics and the timing line, chaining any host sinks.
    const diagnostics = new Map<string, BuildDiagnostic[]>();
    const prevDiag = runner.diagnosticsSink;
    const prevLog = runner.logSink;
    let timing: string | undefined;
    runner.diagnosticsSink = (e: DiagnosticsEvent) => {
      if (e.kind === "set") diagnostics.set(e.projectRel, e.diagnostics);
      else diagnostics.delete(e.projectRel);
      prevDiag(e);
    };
    runner.logSink = (m: string) => {
      if (m.startsWith("timing: fastpath=")) timing = m;
      prevLog(m);
    };
    let result: RunResult;
    try {
      result = await runner.runAffected(affected, signal);
    } finally {
      runner.diagnosticsSink = prevDiag;
      runner.logSink = prevLog;
    }
    const report = reportFrom(runner, result, affected.changedFiles, collectBuildErrors(diagnostics, repoRoot), shadow.dir, {
      aborted: signal?.aborted === true ? abortCode(signal) : undefined,
      fastPath: fastPathOf(timing),
      why: fallbackDetail(affected),
    });
    const dataFiles = dataFilesOf(affected);
    return { ...report, ...(autoMap ? { autoMap } : {}), ...(dataFiles && !report.reason ? { dataFiles } : {}) };
  } finally {
    release();
  }
}

/** What decides a finished run's status (reportFrom; unit-tested on its own). */
export interface RunVerdictInput {
  ok: boolean;
  outcomes: TestOutcome[];
  /** Mapped classes the run selected; each needs at least one result. */
  ranClasses: string[];
  gaps?: RunGap[];
  output: string;
  buildErrors: number;
  aborted?: NotVerifiedReason;
}

export interface RunVerdict {
  status: Exclude<RunStatus, "nothing-affected">;
  reason?: NotVerifiedReason;
  detail?: string;
}

function listed(items: string[], max = 5): string {
  return items.slice(0, max).join(", ") + (items.length > max ? `, … (${items.length} in all)` : "");
}

/**
 * The status of a run that selected tests. `passed` needs positive
 * evidence: a result for every selected class, and every invocation (whole
 * projects included) finished within its time limit having reported. A
 * failure that did come back still makes the run `failed`, even when other
 * parts timed out: the code is broken either way.
 */
export function runVerdict(r: RunVerdictInput): RunVerdict {
  if (r.aborted) return { status: "not-verified", reason: r.aborted, detail: abortDetail(r.aborted) };
  const failed = r.outcomes.filter((o) => !o.passed && !o.skipped).length;
  const buildSkips = r.outcomes.some((o) => o.skipped && o.message === "build failed");
  const gaps = r.gaps ?? [];
  const timeouts = gaps.filter((g) => g.kind === "timeout");
  const silent = gaps.filter((g) => g.kind === "no-results");
  const missing = classesWithoutResults(r.ranClasses, r.outcomes);
  const unverified = [
    ...timeouts.map((g) => g.detail),
    ...silent.map((g) => g.detail),
    ...(missing.length > 0 ? [`no test results for ${missing.length} selected class(es): ${listed(missing)}`] : []),
  ];
  if (r.buildErrors > 0 || (buildSkips && !r.ok)) return { status: "build-failed" };
  if (failed > 0) {
    return unverified.length > 0
      ? { status: "failed", detail: truncateMessage(`also not verified: ${unverified.join("; ")}`, 2000) }
      : { status: "failed" };
  }
  if (timeouts.length > 0) {
    return { status: "not-verified", reason: "timeout", detail: truncateMessage(unverified.join("; "), 2000) };
  }
  if (!r.ok) {
    // Nonzero exit with no failing test and no build error: a crashed test
    // host or a run that produced no results. The code may be broken.
    return {
      status: "failed",
      detail: truncateMessage(r.output.trim().split(/\r?\n/).slice(-20).join("\n"), 2000) || "test run failed",
    };
  }
  if (unverified.length > 0) {
    // What the test runner itself said (a filter that matched nothing, a
    // test host that failed to start) is the only lead there is.
    const said = r.output.trim().split(/\r?\n/).slice(-12).join("\n").trim();
    return {
      status: "not-verified",
      reason: "no-results",
      detail: truncateMessage(
        `${unverified.join("; ")}. The tests may not have run (a test host that died or was killed, ` +
          "a class renamed since the impact map was built: `impact build-map --refresh`)" +
          (said ? `\nLast test runner output:\n${said}` : ""),
        2000
      ),
    };
  }
  return { status: "passed" };
}

function reportFrom(
  runner: Runner,
  result: RunResult,
  changedFiles: string[],
  buildErrors: RunBuildError[],
  shadowDir: string,
  extra: { aborted?: NotVerifiedReason; fastPath?: RunReport["fastPath"]; why?: string }
): RunReport {
  const failed = result.outcomes.filter((o) => !o.passed && !o.skipped);
  const skipped = result.outcomes.filter((o) => o.skipped);
  // Deterministic order: test frameworks report in completion order, which
  // differs run to run (and between dotnet test and warm sessions), and the
  // report must be identical for the same result (impact serve, docs/serve.md).
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const failures = failuresOf(failed, runner, shadowDir).sort(
    (a, b) => cmp(a.class, b.class) || cmp(a.test, b.test) || cmp(a.message, b.message)
  );
  const r: RunReport = {
    ...emptyReport(),
    summary: {
      passed: result.outcomes.length - failed.length - skipped.length,
      failed: failed.length,
      skipped: skipped.length,
      durationMs: 0,
    },
    failures: failures.slice(0, MAX_LISTED),
    buildErrors: buildErrors.slice(0, MAX_LISTED),
    ranClasses: result.ranClasses,
    fallbackProjects: result.fallbackProjects,
    changedFiles,
    fastPath: extra.fastPath,
  };
  const verdict = runVerdict({
    ok: result.ok,
    outcomes: result.outcomes,
    ranClasses: result.ranClasses,
    gaps: result.gaps,
    output: result.output,
    buildErrors: buildErrors.length,
    aborted: extra.aborted,
  });
  const out: RunReport = { ...r, ...verdict };
  // Why whole projects ran (a shared MSBuild file changed), unless the
  // detail already says something about the run.
  if (extra.why && out.detail === undefined) out.detail = extra.why;
  return out;
}

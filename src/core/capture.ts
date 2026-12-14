import * as fs from "fs";
import * as path from "path";
import { canonClass, ProjectRun } from "./fileEdges";
import { isCodeName, isIgnoredDir } from "./inputs";
import { matchesItem, slashPath } from "./items";
import { projectFingerprints, projectForFile, ProjectGraph, ProjectInfo } from "./projects";
import { ensureSharedHelper } from "./sharedHelpers";
import type { TestOutcome } from "./trx";
import { cacheDirFor } from "./util";

/**
 * File capture (docs/file-capture.md): learn which test classes open which
 * data files by observing file opens inside the test processes, so a
 * changed data file can run only those classes (fileEdges.ts narrowFor).
 *
 * The helper (helper-capture/) is a DOTNET_STARTUP_HOOKS assembly that
 * patches the runtime's file-open entry points with Harmony in a private
 * load context and writes one JSON-lines file per test process into
 * <cache>/capture. This module builds it, produces the environment every
 * run path injects (runsettings for warm vstest sessions, process env for
 * Testing Platform apps, `dotnet test -e` on the build path), reads the
 * files after a run and turns them into per-class observations.
 *
 * Harmony is loaded only in processes that carry the hook, and only while
 * capture is on. The warm coverage fleet never carries it.
 */

export const CAPTURE_DIR = "capture";
/** Capture default when neither the setting nor IMPACT_FILE_CAPTURE says otherwise. */
export const FILE_CAPTURE_DEFAULT = true;

/**
 * Whether file capture is on: IMPACT_FILE_CAPTURE=0/1 wins, then the
 * dotnetImpact.fileCapture setting (the extension passes it), then the default.
 */
export function fileCaptureOn(setting?: boolean): boolean {
  const env = process.env.IMPACT_FILE_CAPTURE;
  if (env === "0" || env === "false" || env === "off") return false;
  if (env === "1" || env === "true" || env === "on") return true;
  return setting ?? FILE_CAPTURE_DEFAULT;
}

export function captureDirFor(repoRoot: string): string {
  return path.join(cacheDirFor(repoRoot), CAPTURE_DIR);
}

/** helper-capture/ next to the compiled code (repo checkout, VSIX and npm package alike). */
export function captureSrcDir(): string {
  return path.join(__dirname, "..", "..", "helper-capture");
}

const builds = new Map<string, Promise<string | undefined>>();

/** The built capture hook dll (one shared, content-addressed build), or undefined when it cannot be built. */
export function ensureCaptureHook(log: (m: string) => void = () => undefined, srcDir: string = captureSrcDir()): Promise<string | undefined> {
  let p = builds.get(srcDir);
  if (!p) {
    p = (async () => {
      try {
        const files = fs
          .readdirSync(srcDir)
          .filter((f) => f.endsWith(".cs") || f.endsWith(".csproj"))
          .sort();
        const source = files.map((f) => `${f}\n${fs.readFileSync(path.join(srcDir, f)).toString("base64")}`).join("\n");
        const built = await ensureSharedHelper({
          name: "ImpactCapture",
          csproj: path.join(srcDir, "ImpactCapture.csproj"),
          source,
          log,
          isUsable: (dir) => fs.existsSync(path.join(dir, "0Harmony.dll")) && fs.existsSync(path.join(dir, "harmony3", "0Harmony.dll")),
        });
        if (!built) log("file capture: helper build failed; data-file changes run whole projects");
        return built?.dll;
      } catch (e) {
        log(`file capture: helper unavailable (${e instanceof Error ? e.message : String(e)})`);
        return undefined;
      }
    })();
    builds.set(srcDir, p);
    void p.then((dll) => {
      if (!dll) builds.delete(srcDir); // retry next time
    });
  }
  return p;
}

/**
 * Environment that turns capture on in a test process. `existingHooks` is
 * a DOTNET_STARTUP_HOOKS value already in effect (the hot-patch hook); the
 * capture hook is appended to it.
 */
export function captureEnv(repoRoot: string, hookDll: string, existingHooks?: string): Record<string, string> {
  const cache = cacheDirFor(repoRoot);
  const env: Record<string, string> = {
    DOTNET_STARTUP_HOOKS: existingHooks ? `${existingHooks}${path.delimiter}${hookDll}` : hookDll,
    IMPACT_CAPTURE_DIR: path.join(cache, CAPTURE_DIR),
    IMPACT_CAPTURE_ROOTS: [...new Set([path.resolve(repoRoot), path.join(cache, "shadow")].flatMap(withReal))].join("|"),
  };
  // Test seam (docs/file-capture.md): simulate an unsupported runtime.
  if (process.env.IMPACT_CAPTURE_FORCE_FAIL) env.IMPACT_CAPTURE_FORCE_FAIL = process.env.IMPACT_CAPTURE_FORCE_FAIL;
  return env;
}

/** `dotnet test` arguments that set `env` for the test host only. */
export function dotnetTestEnvArgs(env: Record<string, string> | null | undefined): string[] {
  if (!env) return [];
  return Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
}

/** RunSettings EnvironmentVariables elements for `env` (XML-escaped). */
export function runsettingsEnv(env: Record<string, string>): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return Object.entries(env)
    .map(([k, v]) => `  <${k}>${esc(v)}</${k}>`)
    .join("\n");
}

// ---- reading capture files ---------------------------------------------------

export interface CaptureRecord {
  k: "o" | "d" | "m";
  t: number;
  p?: string;
  c?: string;
  f?: string;
}

export interface CaptureProcess {
  key: string;
  pid: number;
  base?: string;
  /** File patches applied and no failure recorded. */
  ok: boolean;
  fail?: string;
  dirs: boolean;
  frameworks: Array<{ n: string; ok: boolean; why?: string }>;
  /** Records at or after the requested time. */
  records: CaptureRecord[];
  lastWrite: number;
  /** When the process started (header). */
  started: number;
  /** Canonical class -> first time it was marked in this process (whole lifetime). */
  firstMarker: Map<string, number>;
}

interface FileState {
  offset: number;
  partial: string;
  pid: number;
  base?: string;
  open: number;
  dirs: boolean;
  fail?: string;
  frameworks: Map<string, { n: string; ok: boolean; why?: string }>;
  records: CaptureRecord[];
  mtime: number;
  started: number;
  firstMarker: Map<string, number>;
}

/** Parsed state per capture file, kept for the life of the process so warm hosts' files are read incrementally. */
const states = new Map<string, FileState>();
/** Records older than this are dropped from memory (a run is ingested right after it ends). */
const KEEP_MS = 30 * 60 * 1000;
const FILE_RE = /^cap-(\d+)-(\d+)(?:-\d+)?\.jsonl$/;

function readFileState(file: string, st: fs.Stats): FileState {
  let s = states.get(file);
  if (!s || st.size < s.offset) {
    s = { offset: 0, partial: "", pid: 0, open: 0, dirs: false, frameworks: new Map(), records: [], mtime: 0, started: 0, firstMarker: new Map() };
    states.set(file, s);
  }
  s.mtime = st.mtimeMs;
  if (st.size > s.offset) {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(st.size - s.offset);
      const n = fs.readSync(fd, buf, 0, buf.length, s.offset);
      s.offset += n;
      const text = s.partial + buf.subarray(0, n).toString("utf8");
      const lines = text.split("\n");
      s.partial = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        let r: Record<string, unknown>;
        try {
          r = JSON.parse(line);
        } catch {
          continue;
        }
        switch (r.k) {
          case "h":
            s.pid = Number(r.pid) || s.pid;
            s.started = Number(r.t) || s.started;
            if (typeof r.base === "string") s.base = r.base;
            break;
          case "p":
            s.open = Number(r.open) || 0;
            s.dirs = r.dir === true;
            break;
          case "fail":
            s.fail = String(r.why ?? "unknown");
            break;
          case "fw":
            s.frameworks.set(String(r.n), { n: String(r.n), ok: r.ok === true, ...(r.why ? { why: String(r.why) } : {}) });
            break;
          case "m":
            if (typeof r.c === "string" && !s.firstMarker.has(canonClass(r.c))) s.firstMarker.set(canonClass(r.c), Number(r.t));
            s.records.push(r as unknown as CaptureRecord);
            break;
          case "o":
          case "d":
            s.records.push(r as unknown as CaptureRecord);
            break;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  const cutoff = Date.now() - KEEP_MS;
  if (s.records.length > 0 && s.records[0].t < cutoff) s.records = s.records.filter((r) => r.t >= cutoff);
  return s;
}

/** Processes with capture files written at or after `since`, with their records from `since` on. */
export function readCapture(dir: string, since: number): CaptureProcess[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  // A process's parts are read together (its first part holds the markers
  // of earlier runs), when any part was written during the window.
  const parts = new Map<string, Array<{ name: string; m: RegExpMatchArray; st: fs.Stats }>>();
  const recent = new Set<string>();
  for (const name of names) {
    const m = name.match(FILE_RE);
    if (!m) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(path.join(dir, name));
    } catch {
      continue;
    }
    const k = `${m[1]}-${m[2]}`;
    const list = parts.get(k) ?? [];
    list.push({ name, m, st });
    parts.set(k, list);
    if (st.mtimeMs >= since - 2000) recent.add(k);
  }
  const byKey = new Map<string, CaptureProcess>();
  for (const { name, m, st } of [...recent].flatMap((k) => parts.get(k)!)) {
    const file = path.join(dir, name);
    let s: FileState;
    try {
      s = readFileState(file, st);
    } catch {
      continue;
    }
    const key = `${m[1]}-${m[2]}`;
    const p = byKey.get(key) ?? {
      key,
      pid: Number(m[1]),
      ok: false,
      dirs: false,
      frameworks: [],
      records: [],
      lastWrite: 0,
      started: s.started,
      firstMarker: new Map<string, number>(),
    };
    p.base ??= s.base;
    p.fail ??= s.fail;
    if (s.open > 0) {
      p.ok = true;
      p.dirs = s.dirs;
    }
    for (const f of s.frameworks.values()) if (!p.frameworks.some((x) => x.n === f.n)) p.frameworks.push(f);
    for (const r of s.records) if (r.t >= since) p.records.push(r);
    if (s.started && (!p.started || s.started < p.started)) p.started = s.started;
    for (const [c, t] of s.firstMarker) if ((p.firstMarker.get(c) ?? Infinity) > t) p.firstMarker.set(c, t);
    p.lastWrite = Math.max(p.lastWrite, st.mtimeMs);
    byKey.set(key, p);
  }
  for (const p of byKey.values()) if (p.fail) p.ok = false;
  return [...byKey.values()];
}

/**
 * Remove capture files of processes that are gone and have not written for
 * `maxAgeMs`. Never throws.
 */
export function sweepCapture(dir: string, maxAgeMs = 6 * 60 * 60 * 1000, now = Date.now()): number {
  let removed = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    const m = name.match(FILE_RE);
    if (!m) continue;
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs < maxAgeMs) continue;
      let alive = false;
      try {
        process.kill(Number(m[1]), 0);
        alive = true;
      } catch (e) {
        alive = (e as NodeJS.ErrnoException).code === "EPERM";
      }
      if (alive) continue;
      fs.rmSync(file, { force: true });
      states.delete(file);
      removed++;
    } catch {
      /* in use (Windows) or gone */
    }
  }
  return removed;
}

// ---- mapping opened paths to source files -------------------------------------

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";
const key = (p: string) => (CASE_INSENSITIVE ? p.toLowerCase() : p);

/** A path and, when it differs, its real path (macOS: /var is /private/var; a symlinked cache). */
export function withReal(p: string): string[] {
  try {
    const real = fs.realpathSync.native(p);
    return real === p ? [p] : [p, real];
  } catch {
    return [p];
  }
}

/** `p` relative to `root` or to the root's real path. */
function underAny(root: string, p: string): string | undefined {
  for (const r of withReal(root)) {
    const rel = under(r, p);
    if (rel !== undefined) return rel;
  }
  return undefined;
}

function under(root: string, p: string): string | undefined {
  const r = slashPath(path.resolve(root)).replace(/\/+$/, "");
  const f = slashPath(p).replace(/\/+$/, "");
  if (key(f) === key(r)) return "";
  if (key(f).startsWith(key(r) + "/")) return f.slice(r.length + 1);
  return undefined;
}

/**
 * Maps paths a test process opened to repository files, for one test
 * project:
 *
 * - under its output directory (the process's AppContext.BaseDirectory): a
 *   copy made by the build. The output-relative path is matched against the
 *   target path of every input file of the project and the projects it
 *   references (relative to the owning project directory, or its Link /
 *   LinkBase); without an exact target match, every input file with the
 *   same name (several candidates: all of them, over-attributing never
 *   under-selects);
 * - elsewhere under the shadow worktree or the repository: that file;
 * - anything else (other build output, temp files): unmapped, ignored. A
 *   data file whose opens cannot be mapped stays unobserved, so a change to
 *   it runs the whole project.
 */
export class CaptureMapper {
  private targets: Map<string, Set<string>> | undefined;
  private names: Map<string, Set<string>> | undefined;
  private dirTargets: Map<string, Set<string>> | undefined;

  constructor(
    private readonly repoRoot: string,
    private readonly shadowDir: string,
    private readonly graph: ProjectGraph,
    /** The test project and every project it references (repo tree). */
    private readonly closure: ProjectInfo[],
    private readonly fingerprints: (q: ProjectInfo) => Map<string, string> = (q) => projectFingerprints(repoRoot, q)
  ) {}

  private index(): void {
    if (this.targets) return;
    const targets = new Map<string, Set<string>>();
    const names = new Map<string, Set<string>>();
    const dirTargets = new Map<string, Set<string>>();
    const add = (m: Map<string, Set<string>>, k: string, v: string) => {
      const kk = key(k);
      let s = m.get(kk);
      if (!s) m.set(kk, (s = new Set()));
      s.add(v);
    };
    const addTarget = (target: string, rel: string) => {
      const t = target.replace(/\\/g, "/").replace(/^\/+/, "");
      add(targets, t, rel);
      const td = t.includes("/") ? t.slice(0, t.lastIndexOf("/")) : "";
      const sd = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      if (td) add(dirTargets, td, sd);
    };
    const files = new Set<string>();
    for (const q of this.closure) for (const rel of this.fingerprints(q).keys()) files.add(rel);
    for (const rel of files) {
      const abs = path.join(this.repoRoot, rel);
      add(names, path.basename(rel), rel);
      const owner = projectForFile(this.graph, abs);
      if (owner) addTarget(slashPath(path.relative(owner.dir, abs)), rel);
      else addTarget(path.basename(rel), rel);
    }
    for (const q of this.closure) {
      for (const it of q.items ?? []) {
        if (!it.resolved || (!it.link && !it.linkBase)) continue;
        for (const rel of files) {
          const abs = path.join(this.repoRoot, rel);
          if (!matchesItem(it, abs)) continue;
          const name = path.basename(rel);
          const ext = path.extname(name);
          const fromBase = it.base ? slashPath(path.relative(it.base, abs)) : name;
          const recursiveDir = fromBase.includes("/") ? fromBase.slice(0, fromBase.lastIndexOf("/") + 1) : "";
          if (it.link) {
            addTarget(
              it.link
                .replace(/%\(RecursiveDir\)/gi, recursiveDir)
                .replace(/%\(Filename\)/gi, name.slice(0, name.length - ext.length))
                .replace(/%\(Extension\)/gi, ext),
              rel
            );
          }
          if (it.linkBase) addTarget(`${it.linkBase.replace(/\\/g, "/").replace(/\/+$/, "")}/${fromBase}`, rel);
        }
      }
    }
    this.targets = targets;
    this.names = names;
    this.dirTargets = dirTargets;
  }

  /** Repository files (repo-relative) behind an opened path; [] when unmapped. */
  file(opened: string, base: string | undefined): string[] {
    const out = this.outputRelative(opened, base);
    if (out !== undefined) {
      if (out === "") return [];
      this.index();
      const exact = this.targets!.get(key(out));
      if (exact && exact.size > 0) return [...exact];
      return [...(this.names!.get(key(path.posix.basename(out))) ?? [])];
    }
    return this.sourcePath(opened);
  }

  /** Repository directories behind a listed directory; [] when unmapped. */
  dir(opened: string, base: string | undefined): string[] {
    const out = this.outputRelative(opened, base);
    if (out !== undefined) {
      if (out === "") return []; // the whole output: nothing to narrow by
      this.index();
      return [...(this.dirTargets!.get(key(out)) ?? [])];
    }
    return this.sourcePath(opened);
  }

  private readonly reals = new Map<string, string[]>();
  /** A path in every spelling the process may have used: as given, real (/private/var on macOS, the long form of an 8.3 name on Windows). */
  private spellings(p: string): string[] {
    let s = this.reals.get(p);
    if (!s) {
      s = withReal(p);
      if (s.length === 1) {
        // A file deleted since: resolve its directory instead.
        const real = withReal(path.dirname(p)).pop()!;
        const joined = path.join(real, path.basename(p));
        if (joined !== p) s = [p, joined];
      }
      this.reals.set(p, s);
    }
    return s;
  }

  /** `opened` relative to the process's output directory `base`, comparing every spelling of both. */
  private outputRelative(opened: string, base: string | undefined): string | undefined {
    if (base === undefined) return undefined;
    const direct = underAny(base, opened);
    if (direct !== undefined) return direct;
    for (const b of withReal(base)) {
      for (const o of this.spellings(opened)) {
        const rel = under(b, o);
        if (rel !== undefined) return rel;
      }
    }
    return undefined;
  }

  private sourcePath(opened: string): string[] {
    let rel: string | undefined;
    for (const o of this.spellings(opened)) {
      rel = underAny(this.shadowDir, o) ?? underAny(this.repoRoot, o);
      if (rel !== undefined) break;
    }
    if (rel === undefined || rel === "") return [];
    if (rel.split("/").some((s) => isIgnoredDir(s))) return [];
    return [rel];
  }
}

// ---- ingest --------------------------------------------------------------------

export interface IngestProject {
  /** Repo-relative csproj. */
  csproj: string;
  /** The test project and the projects it references (repo tree). */
  closure: ProjectInfo[];
  /** Output directories of its built test assemblies (one per TFM; the shadow's). */
  outputDirs: string[];
  /** Ran without a class filter. */
  full: boolean;
  /** Every invocation of the project exited 0. */
  ok: boolean;
  outcomes: TestOutcome[];
  /** Currently discovered classes (for a full run: those without outcomes ran nothing). */
  discovered: string[];
}

/**
 * Observations of one run, per test project, from the capture files
 * written since `since` (the run's start, also each observation's time).
 * A class counts as observed when a process of its project with capture
 * applied marked it and the run produced its outcomes (or only skips); on a
 * full run without failures, discovered classes with no outcome ran nothing.
 */
export function ingestCapture(opts: {
  repoRoot: string;
  shadowDir: string;
  graph: ProjectGraph;
  since: number;
  t: number;
  projects: IngestProject[];
  dir?: string;
  /** projectFingerprints, memoized by the caller (the runner's per-sync walk). */
  fingerprints?: (q: ProjectInfo) => Map<string, string>;
}): ProjectRun[] {
  const fingerprints = opts.fingerprints ?? ((q: ProjectInfo) => projectFingerprints(opts.repoRoot, q));
  const procs = readCapture(opts.dir ?? captureDirFor(opts.repoRoot), opts.since);
  if (procs.length === 0) return [];
  const runs: ProjectRun[] = [];
  const norm = (d: string) => key(slashPath(withReal(path.resolve(d)).pop()!).replace(/\/+$/, ""));
  for (const p of opts.projects) {
    const outs = new Set(p.outputDirs.map(norm));
    const mine = procs.filter((x) => x.base !== undefined && outs.has(norm(x.base)));
    if (mine.length === 0) continue;
    const failed = mine.find((x) => x.fail);
    // One process that could not be captured (another target framework of
    // the same project, say) leaves the whole project unobserved this run:
    // its tests may read other files there.
    const ok = failed ? [] : mine.filter((x) => x.ok);
    const fwProblem = ok.flatMap((x) => x.frameworks.filter((f) => !f.ok)).find(Boolean);
    const mapper = new CaptureMapper(opts.repoRoot, opts.shadowDir, opts.graph, p.closure, fingerprints);
    const markers = new Set<string>();
    for (const x of ok) for (const r of x.records) if (r.k === "m" && r.c) markers.add(canonClass(r.c));

    const byClass = new Map<string, TestOutcome[]>();
    for (const o of p.outcomes) {
      const l = byClass.get(o.classFqn) ?? [];
      l.push(o);
      byClass.set(o.classFqn, l);
    }
    // A clean full run: every test of the project ran and passed.
    const clean = p.full && p.ok && ok.length > 0 && !failed && !p.outcomes.some((o) => !o.passed && !o.skipped);
    const observed: ProjectRun["observed"] = new Map();
    const observe = (cls: string, failedTests: boolean) => {
      // Already run earlier in the same (warm) process: static state from
      // that run (a static constructor's read, a cache) is not read again,
      // so this run only adds to what the class was seen opening.
      const reused = ok.some((x) => (x.firstMarker.get(canonClass(cls)) ?? Infinity) < opts.since);
      observed.set(cls, { failed: failedTests, files: new Set(), dirs: new Set(), ...(reused ? { union: true } : {}) });
    };
    for (const [cls, outs] of byClass) {
      const allSkipped = outs.every((o) => o.skipped);
      if (markers.has(canonClass(cls)) || allSkipped) observe(cls, outs.some((o) => !o.passed && !o.skipped));
    }
    const seen = new Set([...observed.keys()].map(canonClass));
    if (clean) {
      // Discovered classes the clean full run has no outcome for: marked
      // ones ran (the Testing Platform console path reports no passes),
      // unmarked ones ran nothing.
      for (const cls of p.discovered) if (!seen.has(canonClass(cls))) observe(cls, false);
    }
    // Classes the capture saw starting that discovery does not list: the
    // project's class list is incomplete, so it can never count as observed.
    const discovered = new Set(p.discovered.map(canonClass));
    const unknown = [...markers].filter((c) => !discovered.has(c)).sort();
    const byCanon = new Map<string, string>();
    for (const cls of observed.keys()) byCanon.set(canonClass(cls), cls);
    const projectFiles = new Set<string>();
    const projectDirs = new Set<string>();
    for (const x of ok) {
      for (const r of x.records) {
        if (r.k === "m" || !r.p) continue;
        const mapped = r.k === "o" ? mapper.file(r.p, x.base) : mapper.dir(r.p, x.base);
        if (mapped.length === 0) continue;
        const wholeProject = !r.c || r.f === "c";
        if (wholeProject) {
          for (const m of mapped) (r.k === "o" ? projectFiles : projectDirs).add(m.toLowerCase());
          continue;
        }
        const cls = byCanon.get(canonClass(r.c!));
        if (!cls) continue; // a class that did not run here (discovery of the whole assembly)
        const o = observed.get(cls)!;
        for (const m of mapped) (r.k === "o" ? o.files : o.dirs).add(m.toLowerCase());
      }
    }
    const inventory = new Map<string, number>();
    for (const q of p.closure) {
      for (const [rel, fp] of fingerprints(q)) {
        if (isCodeName(rel)) continue;
        inventory.set(rel.toLowerCase(), Number(fp.split(":")[0]) || 0);
      }
    }
    const unsupported = failed
      ? failed.fail
      : ok.length > 0 && markers.size === 0 && fwProblem
        ? `test framework patch failed (${fwProblem.n}: ${fwProblem.why ?? "unknown"})`
        : ok.length > 0 && markers.size === 0 && p.outcomes.length > 0
          ? "no test class was seen starting (test framework not supported by file capture)"
          : undefined;
    runs.push({
      csproj: p.csproj,
      t: opts.t,
      observed,
      projectFiles,
      projectDirs,
      // Whole-project reads are replaced only by a full run in fresh processes.
      full: p.full && ok.every((x) => x.started >= opts.since),
      captured: ok.length > 0,
      ...(unknown.length > 0 ? { unknown } : {}),
      dirs: ok.length > 0 && ok.every((x) => x.dirs),
      ...(unsupported ? { unsupported } : {}),
      inventory,
    });
  }
  return runs;
}

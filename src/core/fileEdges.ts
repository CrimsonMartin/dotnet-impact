import * as fs from "fs";
import * as path from "path";
import { cacheDirFor } from "./util";

/**
 * File edges learned by file capture (docs/file-capture.md): which test
 * classes open which data files, per test project, from test runs with the
 * capture hook in the test process (capture.ts records and ingests them).
 *
 * Asymmetric like learned bindings (bindings.ts): an edge can only take a
 * changed file from "run every test project that includes it" down to "run
 * the classes seen opening it" when the trust rule (narrowFor) holds for
 * every such project; anything uncertain leaves the project running in full.
 *
 * Per test project (key: lower-cased repo-relative csproj):
 *   classes       class -> its latest observation: when (`t`, the start of
 *                 the run it ran in), whether any of its tests failed, the
 *                 files and directories it opened (lower-cased repo paths).
 *                 Replaced whole whenever the class runs with capture.
 *   projectFiles  files opened with no class scope or inside a process-wide
 *                 cache (a static constructor or Lazy<T> of another type):
 *                 any change runs the whole project. Replaced by a full run
 *                 of the project, otherwise only added to.
 *   projectDirs   the same for directory listings.
 *   dirs          directory listings were captured in the latest observation.
 *   unsupported   why the latest run of the project could not be captured.
 *   inventory     the project's non-code inputs and when each was first seen
 *                 at an ingest: a file younger than an observation is new to it.
 */

export const FILE_EDGES_FILE = "file-edges.json";

export interface ClassObservation {
  /** Start of the run the class ran in (ms since epoch). */
  t: number;
  failed?: boolean;
  /** Lower-cased repo-relative files the class opened. */
  files: string[];
  /** Lower-cased repo-relative directories the class listed. */
  dirs?: string[];
}

export interface ProjectObservation {
  /** Repo-relative csproj as written (display). */
  csproj: string;
  classes: Record<string, ClassObservation>;
  projectFiles: Record<string, number>;
  projectDirs: Record<string, number>;
  dirs: boolean;
  unsupported?: string;
  unsupportedAt?: number;
  inventory: Record<string, number>;
  /** Classes capture saw starting that discovery did not list (canonical names). */
  unknown?: string[];
}

export interface FileEdgesData {
  version: 1;
  projects: Record<string, ProjectObservation>;
}

/** Class names compared across frameworks, TRX and discovery: nested `+`/`/` as `.`, no generic arity. */
export function canonClass(n: string): string {
  return n.replace(/\[.*$/, "").replace(/`\d+/g, "").replace(/[+/]/g, ".");
}

export function emptyProject(csproj: string): ProjectObservation {
  return { csproj, classes: {}, projectFiles: {}, projectDirs: {}, dirs: false, inventory: {} };
}

/** One test project's share of an ingested run (capture.ts ingestCapture). */
export interface ProjectRun {
  csproj: string;
  /** Start of the run (ms): the observation time of every class it observed. */
  t: number;
  /** Classes observed with capture: outcome class name -> what they opened. */
  observed: Map<string, { failed: boolean; files: Set<string>; dirs: Set<string>; union?: boolean }>;
  /** Files/directories opened outside any class scope or in a foreign cache. */
  projectFiles: Set<string>;
  projectDirs: Set<string>;
  /** The whole project ran (no class filter) in fresh processes with capture applied. */
  full: boolean;
  /** At least one process of this project had capture applied. */
  captured: boolean;
  /** Directory listings recorded in every captured process. */
  dirs: boolean;
  /** Why some process of the project could not be captured. */
  unsupported?: string;
  /** Classes capture saw starting that discovery does not list (canonical names). */
  unknown?: string[];
  /** The project's current non-code inputs: lower-cased repo path -> mtime (ms). */
  inventory?: Map<string, number>;
}

/** Apply one project's run to the store (pure). */
export function applyRun(data: FileEdgesData, run: ProjectRun): FileEdgesData {
  const key = run.csproj.toLowerCase();
  const prev = data.projects[key] ?? emptyProject(run.csproj);
  const next: ProjectObservation = {
    ...prev,
    csproj: run.csproj,
    classes: { ...prev.classes },
    projectFiles: run.full && run.captured ? {} : { ...prev.projectFiles },
    projectDirs: run.full && run.captured ? {} : { ...prev.projectDirs },
    inventory: { ...prev.inventory },
  };
  for (const [cls, o] of run.observed) {
    const files = new Set([...o.files].map((f) => f.toLowerCase()));
    const dirs = new Set([...o.dirs].map((d) => d.toLowerCase()));
    // Replace by canonical name: a nested class may come back spelled differently.
    for (const k of Object.keys(next.classes)) {
      if (canonClass(k) !== canonClass(cls)) continue;
      if (o.union) {
        for (const f of next.classes[k].files) files.add(f);
        for (const d of next.classes[k].dirs ?? []) dirs.add(d);
      }
      delete next.classes[k];
    }
    next.classes[cls] = {
      t: run.t,
      ...(o.failed ? { failed: true } : {}),
      files: [...files].sort(),
      ...(dirs.size > 0 ? { dirs: [...dirs].sort() } : {}),
    };
  }
  if (run.full && run.captured) delete next.unknown;
  if (run.unknown && run.unknown.length > 0) next.unknown = [...new Set([...(next.unknown ?? []), ...run.unknown])].sort();
  for (const f of run.projectFiles) next.projectFiles[f.toLowerCase()] = run.t;
  for (const d of run.projectDirs) next.projectDirs[d.toLowerCase()] = run.t;
  // A property of the runtime and OS the project's tests run on: the latest
  // captured run says.
  if (run.captured) next.dirs = run.dirs;
  if (run.unsupported) {
    next.unsupported = run.unsupported;
    next.unsupportedAt = run.t;
  } else if (run.captured && run.observed.size > 0) {
    delete next.unsupported;
    delete next.unsupportedAt;
  }
  if (run.inventory) {
    // First seen: when the run started, or later if the file was written
    // after that (it may not have existed for the run).
    const inv: Record<string, number> = {};
    for (const [f, mtime] of run.inventory) {
      const k = f.toLowerCase();
      inv[k] = prev.inventory[k] ?? Math.max(run.t, mtime);
    }
    next.inventory = inv;
  }
  return { version: 1, projects: { ...data.projects, [key]: next } };
}

/** Drop observations of classes no longer discovered (pure). `alive`: csproj -> class names. */
export function pruneClasses(data: FileEdgesData, alive: Map<string, string[]>): FileEdgesData {
  const projects: Record<string, ProjectObservation> = {};
  for (const [key, p] of Object.entries(data.projects)) {
    const live = alive.get(key);
    if (!live) {
      projects[key] = p;
      continue;
    }
    const names = new Set(live.map(canonClass));
    const classes: Record<string, ClassObservation> = {};
    for (const [cls, o] of Object.entries(p.classes)) if (names.has(canonClass(cls))) classes[cls] = o;
    projects[key] = { ...p, classes };
  }
  return { version: 1, projects };
}

// ---- trust rule -------------------------------------------------------------

/** What the trust rule needs to know about one test project, supplied by the runner. */
export interface ProjectContext {
  csproj: string;
  /** Currently discovered test classes of the project (discovery cache, else the map). */
  classes: string[];
  /** When the code a class's tests run last changed (ms): its map row and the project file. */
  lastChange(cls: string): number;
  /** The change set touches the project's own C# sources (a new or renamed class may hide there). */
  testSourcesChanged: boolean;
}

export type NarrowResult =
  | { narrowed: true; classes: string[] }
  | { narrowed: false; reason: string };

function dirOf(f: string): string {
  const i = f.lastIndexOf("/");
  return i < 0 ? "" : f.slice(0, i);
}

/** Classes of `obs` whose latest observation opened `file` / listed `dir` (lower-cased). */
function classesReading(obs: ProjectObservation, file: string): string[] {
  return Object.entries(obs.classes)
    .filter(([, o]) => o.files.includes(file))
    .map(([c]) => c);
}
function classesListing(obs: ProjectObservation, dir: string): string[] {
  return Object.entries(obs.classes)
    .filter(([, o]) => (o.dirs ?? []).includes(dir))
    .map(([c]) => c);
}

/**
 * Completeness, rule (i): every discovered class has an observation made
 * after the last change to the code its tests run. Returns the oldest such
 * observation time, or a reason.
 */
export function completeness(
  obs: ProjectObservation | undefined,
  ctx: ProjectContext
): { complete: true; oldest: number } | { complete: false; reason: string } {
  if (!obs || Object.keys(obs.classes).length === 0) {
    return {
      complete: false,
      reason: obs?.unsupported ? `capture unsupported: ${obs.unsupported}` : "not observed with file capture yet",
    };
  }
  if (ctx.classes.length === 0) return { complete: false, reason: "no discovered test classes" };
  const listed = new Set(ctx.classes.map(canonClass));
  const unlisted = (obs.unknown ?? []).filter((c) => !listed.has(c));
  if (unlisted.length > 0) {
    return {
      complete: false,
      reason: `capture saw test classes discovery does not list (${unlisted.slice(0, 3).join(", ")}${unlisted.length > 3 ? ", ..." : ""})`,
    };
  }
  const byCanon = new Map<string, ClassObservation>();
  for (const [c, o] of Object.entries(obs.classes)) byCanon.set(canonClass(c), o);
  let seen = 0;
  let oldest = Infinity;
  for (const cls of ctx.classes) {
    const o = byCanon.get(canonClass(cls));
    if (!o || o.t < ctx.lastChange(cls)) continue;
    seen++;
    oldest = Math.min(oldest, o.t);
  }
  if (seen < ctx.classes.length) {
    const why = obs.unsupported ? `; capture unsupported: ${obs.unsupported}` : "";
    return { complete: false, reason: `capture incomplete: ${seen} of ${ctx.classes.length} classes observed since their last change${why}` };
  }
  return { complete: true, oldest };
}

/**
 * The trust rule for one changed non-code file and one test project that
 * would otherwise run in full (docs/file-capture.md). Narrows to the
 * observed classes only if:
 *   (i)   the project is completely observed (completeness);
 *   (ii)  some class of it was seen opening the file;
 *   (iii) nothing opened it outside a class scope or in a foreign cache;
 *   (iv)  the file is not new to the observation, and the change set does
 *         not touch the project's C# sources.
 * A file new to the observation narrows only through directory listings:
 * to the classes listing its folder, when listings were captured and
 * nothing listed the folder outside a class. Classes whose last observed
 * run failed always join (a failing test may have stopped before reading).
 */
export function narrowFor(file: string, obs: ProjectObservation | undefined, ctx: ProjectContext): NarrowResult {
  const f = file.toLowerCase();
  const c = completeness(obs, ctx);
  if (!c.complete) return { narrowed: false, reason: c.reason };
  const o = obs!;
  if (ctx.testSourcesChanged) return { narrowed: false, reason: "the change also edits the project's C# sources" };
  const dir = dirOf(f);
  const failed = Object.entries(o.classes)
    .filter(([cls, x]) => x.failed && ctx.classes.some((k) => canonClass(k) === canonClass(cls)))
    .map(([cls]) => cls);
  const firstSeen = o.inventory[f];
  const isNew = firstSeen === undefined || firstSeen > c.oldest;
  if (isNew) {
    if (!o.dirs) return { narrowed: false, reason: "new file, and directory listings are not captured here" };
    if (o.projectDirs[dir] !== undefined) return { narrowed: false, reason: "new file in a folder listed outside any test class" };
    const listing = classesListing(o, dir);
    if (listing.length === 0) return { narrowed: false, reason: "new file in a folder no test was seen listing" };
    return { narrowed: true, classes: uniq([...listing, ...classesReading(o, f), ...failed]) };
  }
  if (o.projectFiles[f] !== undefined) {
    return { narrowed: false, reason: "read outside a single test class (a shared fixture or process-wide cache)" };
  }
  const reading = classesReading(o, f);
  if (reading.length === 0) return { narrowed: false, reason: "no test was seen reading it" };
  return { narrowed: true, classes: uniq([...reading, ...classesListing(o, dir), ...failed]) };
}

function uniq(a: string[]): string[] {
  return [...new Set(a)].sort();
}

/** Capture status of one project for `impact doctor`. */
export function captureStatus(obs: ProjectObservation | undefined, ctx: ProjectContext): string {
  const c = completeness(obs, ctx);
  if (c.complete) return `complete (${ctx.classes.length} classes${obs!.dirs ? "" : ", no directory listings"})`;
  if (obs?.unsupported && Object.keys(obs.classes).length === 0) return `unsupported: ${obs.unsupported}`;
  return c.reason.replace(/^capture /, "");
}

/** Persisted per-repository store (FILE_EDGES_FILE in the cache dir). */
export class FileEdges {
  private data: FileEdgesData = { version: 1, projects: {} };
  readonly file: string;

  constructor(repoRoot: string) {
    this.file = path.join(cacheDirFor(repoRoot), FILE_EDGES_FILE);
    this.reload();
  }

  reload(): void {
    try {
      const loaded = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (loaded?.version === 1 && loaded.projects && typeof loaded.projects === "object") this.data = loaded;
    } catch {
      /* fresh store */
    }
  }

  project(csproj: string): ProjectObservation | undefined {
    return this.data.projects[csproj.toLowerCase()];
  }

  get snapshot(): FileEdgesData {
    return this.data;
  }

  /** Apply runs read-modify-write against the file on disk (another process may have written since). */
  apply(runs: ProjectRun[]): void {
    if (runs.length === 0) return;
    this.reload();
    for (const r of runs) this.data = applyRun(this.data, r);
    this.save();
  }

  prune(alive: Map<string, string[]>): void {
    this.reload();
    if (Object.keys(this.data.projects).length === 0) return;
    this.data = pruneClasses(this.data, alive);
    this.save();
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch {
      /* best effort: a lost observation costs a whole-project run, never a missed test */
    }
  }
}

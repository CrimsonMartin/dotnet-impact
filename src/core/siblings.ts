/**
 * Warm start for a new checkout of a repository Impact already knows.
 *
 * The per-repo cache is keyed by the checkout's PATH (util.cacheDirFor), so a
 * fresh `git worktree` (AI agents create one per task) starts completely
 * cold: shadow worktree, solution build, test listing, impact map. Caches of
 * other checkouts of the same repository ("siblings": same
 * `git rev-parse --git-common-dir`) already hold most of that. This module
 * finds the best sibling and seeds a brand-new cache from it, taking only
 * what is provably valid for the new checkout:
 *
 *   - impact map rows: a row stays as it is when none of the files it lists
 *     differs between the sibling's shadow and this checkout, and no file
 *     unknown to the sibling's map appeared in the projects it can reach.
 *     Any other row is widened to every .cs file of the test project's
 *     dependency closure (an over-approximation: it can only select more),
 *     downgraded to `static` and marked `seeded`, so the next map build
 *     recomputes it and nothing waits for that to be safe;
 *   - learned bindings (edges only ever ADD files to a selection);
 *   - discovery rows of test projects whose whole project closure is
 *     identical in both checkouts, re-stamped for this checkout's files;
 *   - shadow build outputs (seedBuildOutputs below), never compiled
 *     first-party assemblies.
 *
 * Never shared: stamps, digests, overlay manifests, hot-patch baselines
 * (binlogs/complogs and the PDBs they point at embed the sibling's absolute
 * paths), coverage copies, last failures.
 */
import * as fs from "fs";
import * as path from "path";
import { probeSource, readCacheMeta, removeOrphanCache, shadowCommonDir } from "./cachePrune";
import { acquireFileLock } from "./lock";
import { FILE_EDGES_FILE, FileEdgesData } from "./fileEdges";
import type { ImpactMapData, MapEntry } from "./map";
import { buildProjectGraph, ProjectGraph, ProjectInfo, projectStamp, testProjects } from "./projects";
import { cacheDirFor, cacheRoot, git, gitCommonDirSync, parseStatusZ, toRepoRelative } from "./util";
import { isOverlaySkippedPath } from "./worktree";

const CACHE_NAME_RE = /-[0-9a-f]{12}$/;
/** Siblings examined per seed, most recently used first: each costs a few git calls. */
const MAX_CANDIDATES = 6;
/** Merge-base distance beyond which a sibling is not worth seeding from. */
const MAX_DISTANCE = 500;
export const SEED_MARKER = "seeded-from.json";

/** True when seeding is switched off through the environment (IMPACT_SEED=0). */
export function seedDisabledByEnv(): boolean {
  const v = (process.env.IMPACT_SEED ?? "").trim().toLowerCase();
  return v === "0" || v === "false" || v === "off" || v === "no";
}

/** Build-output seeding alone can be switched off (IMPACT_SEED_BUILD=0). */
export function buildSeedDisabledByEnv(): boolean {
  const v = (process.env.IMPACT_SEED_BUILD ?? "").trim().toLowerCase();
  return v === "0" || v === "false" || v === "off" || v === "no";
}

function samePath(a: string, b: string): boolean {
  const n = (p: string) => {
    let r = path.resolve(p);
    try {
      r = fs.realpathSync(r);
    } catch {
      /* gone: compare as written */
    }
    return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
  };
  return n(a) === n(b);
}

function resolveReal(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// ---------------------------------------------------------------------------
// Sibling discovery (repository identity: util.gitCommonDirSync)
// ---------------------------------------------------------------------------

export interface SiblingCache {
  name: string;
  dir: string;
  /** Source checkout recorded in cache-meta.json, when known. */
  repoRoot?: string;
  /** Whether that checkout still exists. */
  repoPresent: boolean;
  shadowDir?: string;
  lastUsedMs: number;
}

/**
 * Other caches under the cache root whose shadow (or recorded checkout)
 * belongs to the same repository. Read-only, no git.
 */
export function findSiblingCaches(repoRoot: string, commonDir: string, root = cacheRoot()): SiblingCache[] {
  const own = path.basename(cacheDirFor(repoRoot));
  const out: SiblingCache[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name === own || !CACHE_NAME_RE.test(name)) continue;
    const dir = path.join(root, name);
    try {
      if (!fs.lstatSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const meta = readCacheMeta(dir);
    const metaOk = !!meta && path.basename(cacheDirFor(meta.repoRoot)) === name;
    const shadowCommon = shadowCommonDir(dir);
    const common = shadowCommon ?? (metaOk ? meta!.commonDir : undefined);
    if (!common || !samePath(common, commonDir)) continue;
    const shadowDir = shadowCommon && fs.existsSync(path.join(dir, "shadow", ".git")) ? path.join(dir, "shadow") : undefined;
    const repo = metaOk ? meta!.repoRoot : undefined;
    let lastUsedMs = metaOk ? Date.parse(meta!.lastUsed) : NaN;
    if (!Number.isFinite(lastUsedMs)) {
      try {
        lastUsedMs = fs.statSync(dir).mtimeMs;
      } catch {
        lastUsedMs = 0;
      }
    }
    out.push({
      name,
      dir,
      repoRoot: repo,
      // An unmounted volume is not a deleted checkout.
      repoPresent: !!repo && probeSource(repo) !== "missing",
      shadowDir,
      lastUsedMs,
    });
  }
  return out.sort((a, b) => b.lastUsedMs - a.lastUsedMs);
}

// ---------------------------------------------------------------------------
// Comparing two trees
// ---------------------------------------------------------------------------

/** Repo-relative paths ('/'-separated) that differ, lowercased for lookup. */
type PathSet = Set<string>;

const key = (rel: string) => rel.split("\\").join("/").toLowerCase();

async function headOf(dir: string): Promise<string | undefined> {
  const r = await git(dir, ["rev-parse", "HEAD"]);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/** Commits between a and b (symmetric difference); Infinity when unrelated or unknown. */
async function distance(repoRoot: string, a: string, b: string): Promise<number> {
  if (a === b) return 0;
  const r = await git(repoRoot, ["rev-list", "--count", `${a}...${b}`]);
  const n = Number(r.stdout.trim());
  return r.code === 0 && Number.isFinite(n) ? n : Infinity;
}

async function changedBetween(repoRoot: string, a: string, b: string): Promise<string[] | undefined> {
  if (a === b) return [];
  const r = await git(repoRoot, ["diff", "--name-only", "--no-renames", "-z", a, b]);
  if (r.code !== 0) return undefined;
  return r.stdout.split("\0").filter(Boolean);
}

/** Files Impact itself writes into a shadow (runner.prepare); never source. */
const SHADOW_OWN_FILES = new Set([".impact-runsettings.xml"]);

interface DirtyState {
  /** Tracked files modified/deleted/renamed, plus rename origins. */
  modified: string[];
  /** Untracked files (outside build-output directories). */
  untracked: string[];
}

async function dirtyState(dir: string): Promise<DirtyState | undefined> {
  const r = await git(dir, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  if (r.code !== 0) return undefined;
  const modified: string[] = [];
  const untracked: string[] = [];
  for (const e of parseStatusZ(r.stdout)) {
    if (isOverlaySkippedPath(e.file) || SHADOW_OWN_FILES.has(e.file)) continue;
    if (e.status === "??") untracked.push(e.file);
    else {
      modified.push(e.file);
      if (e.origin) modified.push(e.origin);
    }
  }
  return { modified, untracked };
}

// ---------------------------------------------------------------------------
// Map seeding
// ---------------------------------------------------------------------------

function projectClosure(graph: ProjectGraph, p: ProjectInfo): ProjectInfo[] {
  const seen = new Map<string, ProjectInfo>();
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop()!;
    const k = path.resolve(cur.csproj).toLowerCase();
    if (seen.has(k)) continue;
    seen.set(k, cur);
    for (const ref of cur.references) {
      const info = graph.projects.get(path.resolve(ref).toLowerCase());
      if (info) stack.push(info);
    }
  }
  return [...seen.values()];
}

const SKIP_DIRS = new Set(["bin", "obj", "node_modules", ".git", ".vs", ".impact", "packages"]);

/** Every .cs file under a project directory (repo-relative), skipping outputs and nested repos. */
function csFilesUnder(repoRoot: string, dir: string, memo: Map<string, string[]>): string[] {
  const cached = memo.get(dir);
  if (cached) return cached;
  const out: string[] = [];
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase()) && !fs.existsSync(path.join(p, ".git"))) walk(p);
      } else if (/\.cs$/i.test(e.name)) out.push(toRepoRelative(repoRoot, p));
    }
  };
  walk(dir);
  memo.set(dir, out);
  return out;
}

export interface MapSeedResult {
  entries: Record<string, MapEntry>;
  kept: number;
  widened: number;
  dropped: number;
}

/**
 * Translate a sibling's map rows to this checkout. `diff` holds every path
 * whose content may differ between the sibling's shadow and this checkout.
 * Pure apart from reading this checkout's file tree.
 */
export function seedMapRows(
  sibling: ImpactMapData,
  repoRoot: string,
  graph: ProjectGraph,
  diff: PathSet
): MapSeedResult {
  const entries: Record<string, MapEntry> = {};
  let kept = 0;
  let widened = 0;
  let dropped = 0;
  const byRel = new Map<string, ProjectInfo>();
  for (const p of graph.projects.values()) byRel.set(key(toRepoRelative(repoRoot, p.csproj)), p);
  // Every file some sibling row knows: a differing file outside this set is
  // new to the sibling's map (an added file, a project or build file).
  const known = new Set<string>();
  for (const e of Object.values(sibling.entries)) for (const f of e.files) known.add(key(f));
  const memo = new Map<string, string[]>();
  const closureDirs = new Map<string, string[]>();
  const now = new Date().toISOString();
  for (const [cls, e] of Object.entries(sibling.entries)) {
    const proj = byRel.get(key(e.csproj));
    if (!proj || !Array.isArray(e.files)) {
      dropped++; // the test project does not exist here; discovery would prune it anyway
      continue;
    }
    let stale = diff.size > 0 && e.files.some((f) => diff.has(key(f)));
    let dirs = closureDirs.get(proj.csproj);
    if (!dirs) {
      dirs = projectClosure(graph, proj).map((p) => key(toRepoRelative(repoRoot, p.dir)));
      closureDirs.set(proj.csproj, dirs);
    }
    if (!stale && diff.size > 0) {
      for (const d of diff) {
        if (known.has(d)) continue;
        if (dirs.some((dir) => dir === "" || d.startsWith(`${dir}/`))) {
          stale = true;
          break;
        }
      }
    }
    if (!stale) {
      entries[cls] = { ...e };
      kept++;
      continue;
    }
    const files = new Set(e.files);
    for (const p of projectClosure(graph, proj)) for (const f of csFilesUnder(repoRoot, p.dir, memo)) files.add(f);
    entries[cls] = {
      csproj: e.csproj,
      files: [...files].sort(),
      source: "static",
      abstractFiles: e.abstractFiles,
      updatedAt: now,
      seeded: true,
    };
    widened++;
  }
  return { entries, kept, widened, dropped };
}

// ---------------------------------------------------------------------------
// Build-output seeding
// ---------------------------------------------------------------------------

export interface BuildSeedStats {
  files: number;
  bytes: number;
  skippedFirstParty: number;
  skippedPathBearing: number;
  alignedSources: number;
  ms: number;
}

/** Largest file scanned for embedded paths; anything bigger is not copied. */
const SCAN_LIMIT = 256 * 1024 * 1024;
const OBJ_BINARY_RE = /\.(dll|pdb|exe|so|dylib)$/i;

/**
 * Byte patterns of an absolute directory as it can appear inside a build
 * file: as written and resolved, with either separator, UTF-8 and UTF-16LE.
 */
function pathNeedles(dir: string): Buffer[] {
  const forms = new Set<string>();
  for (const d of [path.resolve(dir), resolveReal(dir)]) {
    forms.add(d);
    forms.add(d.split("\\").join("/"));
    forms.add(d.split("/").join("\\"));
    if (process.platform === "win32" || process.platform === "darwin") forms.add(d.toLowerCase());
  }
  const out: Buffer[] = [];
  for (const f of forms) {
    out.push(Buffer.from(f, "utf8"));
    out.push(Buffer.from(f, "utf16le"));
  }
  return out;
}

/**
 * Copy the reusable part of a sibling shadow's bin/obj into a freshly
 * created shadow at the same or a nearby commit, so the first build only
 * compiles. What is copied and why it is safe:
 *
 *   - First-party compiled outputs are never copied: every file named after
 *     one of the repo's projects or assemblies (dll, pdb, deps.json,
 *     runtimeconfig, *.csproj.* bookkeeping, generated AssemblyInfo, ...),
 *     and every binary under obj. Their PDBs embed the sibling's absolute
 *     source paths; the static map and hot patching read those paths. The
 *     first build therefore runs every CoreCompile here, as a cold one does.
 *   - Any file containing the sibling shadow's absolute path (restore
 *     outputs, FileListAbsolute, editorconfig, coverage source-root maps, a
 *     code generator's #line directives) is not copied: MSBuild regenerates
 *     it for this location.
 *   - What remains is location-independent: NuGet runtime assets copied to
 *     test output directories, code-generator outputs, static web assets.
 *     Their timestamps are kept, and tracked sources whose content is
 *     identical in both trees get the sibling's timestamps, so MSBuild's
 *     own up-to-date checks reach the verdict they would reach in the
 *     sibling: exactly the state a `git checkout` of this commit inside the
 *     sibling shadow would leave, which is what Impact does every time HEAD
 *     moves. Sources that differ keep their fresh timestamps and rebuild.
 *     Copied outputs and aligned sources both get their timestamp through
 *     the same (monotonic) conversion, so "output not older than input"
 *     carries over; Node sets times with roughly microsecond precision, so
 *     only an output written less than a microsecond BEFORE one of its
 *     inputs could compare as current here when it was not in the sibling.
 *
 * Preconditions checked by the caller: the sibling's shadow lock is held for
 * the duration, and the sibling shadow has no untracked files (an extra
 * input this tree lacks could leave a generator output current).
 */
export async function seedBuildOutputs(opts: {
  siblingShadow: string;
  shadowDir: string;
  repoRoot: string;
  /** Repo-relative paths whose content differs between the two trees (lowercased). */
  diff: PathSet;
  /** Repo-relative files to keep fresh mtimes for (tracked, identical content). */
  trackedFiles: string[];
}): Promise<BuildSeedStats> {
  const t0 = Date.now();
  const stats: BuildSeedStats = { files: 0, bytes: 0, skippedFirstParty: 0, skippedPathBearing: 0, alignedSources: 0, ms: 0 };
  const ours = buildProjectGraph(opts.shadowDir);
  const theirs = buildProjectGraph(opts.siblingShadow);
  const firstParty = new Set<string>();
  for (const g of [ours, theirs])
    for (const p of g.projects.values()) {
      firstParty.add(`${p.assemblyName.toLowerCase()}.`);
      firstParty.add(`${p.name.toLowerCase()}.`);
    }
  const isFirstParty = (name: string) => {
    const n = name.toLowerCase();
    for (const prefix of firstParty) if (n.startsWith(prefix)) return true;
    return /sourcerootsmapping/i.test(n);
  };
  const needles = pathNeedles(opts.siblingShadow);
  const mentionsSibling = (buf: Buffer) => needles.some((n) => buf.includes(n));

  const copyTree = (src: string, dst: string, underObj: boolean) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(src, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const s = path.join(src, e.name);
      const d = path.join(dst, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        copyTree(s, d, underObj);
        continue;
      }
      if (!e.isFile()) continue;
      if (isFirstParty(e.name) || (underObj && OBJ_BINARY_RE.test(e.name))) {
        stats.skippedFirstParty++;
        continue;
      }
      let st: fs.Stats;
      let buf: Buffer;
      try {
        st = fs.statSync(s);
        if (st.size > SCAN_LIMIT) {
          stats.skippedPathBearing++;
          continue;
        }
        buf = fs.readFileSync(s);
      } catch {
        continue;
      }
      if (mentionsSibling(buf)) {
        stats.skippedPathBearing++;
        continue;
      }
      try {
        fs.mkdirSync(dst, { recursive: true });
        // A copy-on-write clone where the filesystem has them (btrfs, XFS,
        // APFS, ReFS), a full copy elsewhere; never a hard link (MSBuild and
        // Impact's own output fan-out overwrite files in place).
        fs.copyFileSync(s, d, fs.constants.COPYFILE_FICLONE);
        fs.utimesSync(d, st.atimeMs / 1000, st.mtimeMs / 1000);
        stats.files++;
        stats.bytes += st.size;
      } catch {
        try {
          fs.rmSync(d, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  };

  for (const p of ours.projects.values()) {
    const rel = path.relative(opts.shadowDir, p.dir);
    const theirDir = path.join(opts.siblingShadow, rel);
    if (!fs.existsSync(theirDir)) continue;
    for (const kind of ["bin", "obj"]) {
      const src = path.join(theirDir, kind);
      const dst = path.join(p.dir, kind);
      // Only into an empty slot: a fresh shadow has no outputs yet.
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
      copyTree(src, dst, kind === "obj");
    }
  }

  // Identical sources get the sibling's timestamps (see above).
  for (const rel of opts.trackedFiles) {
    if (opts.diff.has(key(rel))) continue;
    const s = path.join(opts.siblingShadow, rel);
    const d = path.join(opts.shadowDir, rel);
    try {
      const a = fs.statSync(s);
      const b = fs.statSync(d);
      if (!a.isFile() || !b.isFile() || a.size !== b.size) continue;
      fs.utimesSync(d, a.atimeMs / 1000, a.mtimeMs / 1000);
      stats.alignedSources++;
    } catch {
      /* missing on one side: leave it fresh */
    }
  }
  stats.ms = Date.now() - t0;
  return stats;
}

// ---------------------------------------------------------------------------
// The seeding pass
// ---------------------------------------------------------------------------

export interface SeedOptions {
  /** Copy build outputs into the new shadow (default true). */
  buildOutputs?: boolean;
  log?: (msg: string) => void;
}

export interface SeedReport {
  sibling: string;
  siblingRepo?: string;
  sameState: boolean;
  distance: number;
  map?: { classes: number; kept: number; widened: number };
  bindings: boolean;
  discovery: number;
  build?: BuildSeedStats;
  /** Why build outputs were not seeded, when they were not. */
  buildSkipped?: string;
  summary: string;
}

interface Candidate {
  sib: SiblingCache;
  shadowHead: string;
  distance: number;
}

/**
 * Pick the best sibling for a checkout at `head`: same commit first, then
 * the nearest by commit distance, then the most recently used.
 */
async function rankCandidates(repoRoot: string, head: string, siblings: SiblingCache[]): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const sib of siblings.filter((s) => s.shadowDir).slice(0, MAX_CANDIDATES)) {
    const shadowHead = await headOf(sib.shadowDir!);
    if (!shadowHead) continue;
    const d = await distance(repoRoot, shadowHead, head);
    if (d > MAX_DISTANCE) continue;
    out.push({ sib, shadowHead, distance: d });
  }
  // A live checkout beats an orphan at the same distance: only its discovery rows can be verified.
  return out.sort(
    (a, b) => a.distance - b.distance || Number(b.sib.repoPresent) - Number(a.sib.repoPresent) || b.sib.lastUsedMs - a.sib.lastUsedMs
  );
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}

/**
 * Seed this checkout's brand-new cache from the best sibling. `shadowDir` is
 * the freshly created (empty of outputs) shadow worktree; `head` its commit.
 * Returns undefined when there is no usable sibling. Best-effort: any
 * failure leaves the cache cold, never half-trusted.
 */
export async function seedFromSibling(
  repoRoot: string,
  shadowDir: string,
  head: string,
  opts: SeedOptions = {}
): Promise<SeedReport | undefined> {
  const log = opts.log ?? (() => undefined);
  const commonDir = gitCommonDirSync(repoRoot);
  if (!commonDir) return undefined;
  const siblings = findSiblingCaches(repoRoot, commonDir);
  if (siblings.length === 0) return undefined;
  const candidates = await rankCandidates(repoRoot, head, siblings);
  for (const c of candidates) {
    // The sibling's shadow lock: its shadow and state must not move while we
    // compare and copy. Busy siblings are passed over, never waited for.
    const release = await acquireFileLock(path.join(c.sib.dir, "shadow.lock"), 0, { exclusive: true });
    if (!release) {
      log(`seed: ${c.sib.name} is busy (shadow lock held); trying another sibling`);
      continue;
    }
    try {
      const report = await seedFrom(repoRoot, shadowDir, head, c, opts);
      if (report) return report;
    } catch (e) {
      log(`seed: ${c.sib.name} failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      release();
    }
  }
  return undefined;
}

async function seedFrom(
  repoRoot: string,
  shadowDir: string,
  head: string,
  c: Candidate,
  opts: SeedOptions
): Promise<SeedReport | undefined> {
  const t0 = Date.now();
  const cache = cacheDirFor(repoRoot);
  const sibShadow = c.sib.shadowDir!;
  // Re-read under the lock: the shadow may have moved since ranking.
  const sibHead = await headOf(sibShadow);
  if (!sibHead) return undefined;
  const committed = await changedBetween(repoRoot, sibHead, head);
  const sibDirty = await dirtyState(sibShadow);
  const ourDirty = await dirtyState(repoRoot);
  if (!committed || !sibDirty || !ourDirty) return undefined;
  const diff: PathSet = new Set(
    [...committed, ...sibDirty.modified, ...sibDirty.untracked, ...ourDirty.modified, ...ourDirty.untracked].map(key)
  );
  const sameState = diff.size === 0;
  const graph = buildProjectGraph(repoRoot);
  const report: SeedReport = {
    sibling: c.sib.name,
    siblingRepo: c.sib.repoRoot,
    sameState,
    distance: c.distance,
    bindings: false,
    discovery: 0,
    summary: "",
  };

  // Map rows.
  const sibMap = readJson<ImpactMapData>(path.join(c.sib.dir, "impact-map.json"));
  const mapFile = path.join(cache, "impact-map.json");
  if (sibMap?.version === 1 && sibMap.entries && !fs.existsSync(mapFile)) {
    const seeded = seedMapRows(sibMap, repoRoot, graph, diff);
    const n = Object.keys(seeded.entries).length;
    if (n > 0) {
      writeJsonAtomic(mapFile, { version: 1, entries: seeded.entries });
      report.map = { classes: n, kept: seeded.kept, widened: seeded.widened };
    }
  }

  // Learned bindings: additive edges, pruned against this tree at map build.
  const bindingsFile = path.join(cache, "learned-bindings.json");
  const sibBindings = readJson<{ version?: number }>(path.join(c.sib.dir, "learned-bindings.json"));
  if (sibBindings?.version === 1 && !fs.existsSync(bindingsFile)) {
    writeJsonAtomic(bindingsFile, sibBindings);
    report.bindings = true;
  }

  // File-capture edges (docs/file-capture.md): keyed by repo path, so they
  // carry over, but every observation is marked as made before any change
  // here: the sibling ran its own code, so nothing narrows until a class
  // has run in this checkout (which replaces its edges anyway).
  const edgesFile = path.join(cache, FILE_EDGES_FILE);
  const sibEdges = readJson<FileEdgesData>(path.join(c.sib.dir, FILE_EDGES_FILE));
  if (sibEdges?.version === 1 && sibEdges.projects && !fs.existsSync(edgesFile)) {
    const projects: FileEdgesData["projects"] = {};
    for (const [k, p] of Object.entries(sibEdges.projects)) {
      const classes: typeof p.classes = {};
      for (const [cls, o] of Object.entries(p.classes ?? {})) classes[cls] = { ...o, t: 0 };
      projects[k] = { ...p, classes, inventory: {} };
    }
    writeJsonAtomic(edgesFile, { version: 1, projects });
  }

  // Discovery rows: listed from the sibling's REAL checkout, so they are
  // compared against that checkout, which must still exist.
  report.discovery = await seedDiscovery(repoRoot, head, graph, c.sib, ourDirty);

  // Build outputs.
  if (opts.buildOutputs === false || buildSeedDisabledByEnv()) report.buildSkipped = "disabled";
  else if (sibDirty.untracked.length > 0) report.buildSkipped = "sibling shadow has untracked files";
  else {
    const ls = await git(shadowDir, ["ls-files", "-z"]);
    if (ls.code !== 0) report.buildSkipped = "could not list tracked files";
    else {
      report.build = await seedBuildOutputs({
        siblingShadow: sibShadow,
        shadowDir,
        repoRoot,
        diff,
        trackedFiles: ls.stdout.split("\0").filter(Boolean),
      });
      // New timestamps on tracked files: let git re-stat them once now
      // instead of on every later status call.
      await git(shadowDir, ["update-index", "-q", "--refresh"]);
    }
  }

  const bits: string[] = [];
  if (report.map) bits.push(`map ${report.map.classes} classes${report.map.widened ? ` (${report.map.widened} widened until the next map build)` : ""}`);
  if (report.bindings) bits.push("learned bindings");
  if (report.discovery) bits.push(`discovery ${report.discovery} projects`);
  bits.push("helpers");
  if (report.build) bits.push(`build outputs (${report.build.files} files, ${Math.round(report.build.bytes / 1024 / 1024)} MB, ${report.build.ms} ms)`);
  const where = c.sib.repoRoot ?? c.sib.name;
  report.summary =
    `seeded from ${where}: ${bits.join(", ")}` +
    (sameState ? "" : ` [${c.distance} commit(s) apart, ${diff.size} differing file(s)]`) +
    (report.buildSkipped && report.buildSkipped !== "disabled" ? ` [build outputs not seeded: ${report.buildSkipped}]` : "") +
    ` in ${Date.now() - t0} ms`;
  writeJsonAtomic(path.join(cache, SEED_MARKER), {
    v: 1,
    at: new Date().toISOString(),
    sibling: c.sib.name,
    siblingRepo: c.sib.repoRoot,
    siblingHead: sibHead,
    head,
    sameState,
    differing: diff.size,
    map: report.map,
    discovery: report.discovery,
    build: report.build ? { files: report.build.files, bytes: report.build.bytes } : undefined,
  });
  return report;
}

interface DiscoveryRowLike {
  stamp: string;
  methods: string[];
  [k: string]: unknown;
}

async function seedDiscovery(
  repoRoot: string,
  head: string,
  graph: ProjectGraph,
  sib: SiblingCache,
  ourDirty: DirtyState
): Promise<number> {
  const file = path.join(cacheDirFor(repoRoot), "discovery-cache.json");
  if (fs.existsSync(file) || !sib.repoRoot || !sib.repoPresent) return 0;
  const theirs = readJson<{ version?: number; projects?: Record<string, DiscoveryRowLike> }>(
    path.join(sib.dir, "discovery-cache.json")
  );
  if (theirs?.version !== 3 || !theirs.projects) return 0;
  const sibHead = await headOf(sib.repoRoot);
  const sibDirty = sibHead ? await dirtyState(sib.repoRoot) : undefined;
  const committed = sibHead ? await changedBetween(repoRoot, sibHead, head) : undefined;
  if (!sibHead || !sibDirty || !committed) return 0;
  const diff = new Set(
    [...committed, ...sibDirty.modified, ...sibDirty.untracked, ...ourDirty.modified, ...ourDirty.untracked].map(key)
  );
  const projects: Record<string, DiscoveryRowLike> = {};
  for (const p of testProjects(graph)) {
    const rel = toRepoRelative(repoRoot, p.csproj);
    const row = theirs.projects[rel];
    if (!row || !Array.isArray(row.methods) || row.methods.length === 0) continue;
    const closure = projectClosure(graph, p);
    const dirs = closure.map((q) => key(toRepoRelative(repoRoot, q.dir)));
    // Shared MSBuild inputs (Directory.Build.props, ...) count like the
    // project's own files: a different one can change the test list.
    const inputs = new Set(closure.flatMap((q) => (q.buildInputs ?? []).map((f) => key(toRepoRelative(repoRoot, f)))));
    let touched = false;
    for (const d of diff) {
      if (inputs.has(d) || dirs.some((dir) => dir === "" || d.startsWith(`${dir}/`))) {
        touched = true;
        break;
      }
    }
    if (touched) continue;
    // The row must still describe the sibling's files as they are now.
    const sibRoot = sib.repoRoot;
    const inSibling = (f: string) => path.join(sibRoot, path.relative(repoRoot, f));
    if (row.stamp !== projectStamp(p, inSibling)) continue;
    projects[rel] = { ...row, stamp: projectStamp(p) };
  }
  const n = Object.keys(projects).length;
  if (n > 0) writeJsonAtomic(file, { version: 3, projects });
  return n;
}

// ---------------------------------------------------------------------------
// Opportunistic orphan sweep
// ---------------------------------------------------------------------------

/**
 * Remove caches of deleted checkouts of the same repository (an agent's
 * worktree removed after its task), shadow registration included, so
 * orphaned multi-GB caches do not wait for the daily prune. The scan reads
 * one small file per cache directory, cheap enough for every open (the
 * runner does it once per process); an agent that creates a worktree per
 * task every few seconds still leaves at most one orphan behind. Busy
 * caches are skipped by removeOrphanCache.
 */
export async function sweepOrphanSiblings(
  repoRoot: string,
  opts: { log?: (m: string) => void; now?: number } = {}
): Promise<string[]> {
  const commonDir = gitCommonDirSync(repoRoot);
  if (!commonDir) return [];
  const root = cacheRoot();
  const now = opts.now ?? Date.now();
  const removed: string[] = [];
  for (const sib of findSiblingCaches(repoRoot, commonDir, root)) {
    // Only a recorded checkout that is provably gone; an unknown owner is the
    // daily pruner's business.
    if (!sib.repoRoot || sib.repoPresent) continue;
    const res = await removeOrphanCache(root, sib.dir, { now });
    if (typeof res === "number") {
      removed.push(sib.name);
      opts.log?.(`cache: removed ${sib.name} (checkout ${sib.repoRoot} is gone)`);
    }
  }
  return removed;
}

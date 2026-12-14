/**
 * Cache ownership and automatic pruning.
 *
 * Every repo gets a directory under the cache root (~/.impact). Most of its
 * bulk is rebuildable: the shadow worktree with its bin/obj outputs, the
 * instrumented coverage-warm copies, binlog/complog baselines and helper
 * builds. The small JSON state (impact map, learned bindings, discovery
 * cache) is what takes time to relearn. This module
 *
 *   - records who owns a cache (cache-meta.json) and when it was last used,
 *   - removes caches whose source repo is gone, strips the rebuildable parts
 *     from caches not used for a while, and removes them whole after longer,
 *   - enforces a total size budget, least recently used first,
 *   - drops provably unused build outputs inside the current repo's cache.
 *
 * Safety rules, enforced here rather than at call sites: nothing outside the
 * cache root is ever deleted (every path is resolved through its real parent
 * first), a cache whose shadow lock is held or that a live Impact process has
 * open is skipped, the current repo is never evicted, and a shadow is removed
 * through `git worktree remove` so the source repo keeps no stale
 * registration.
 */
import * as fs from "fs";
import * as path from "path";
import { hash as coverageCopyKey } from "./coverageSession";
import { acquireFileLock, lockFileHeld } from "./lock";
import { buildProjectGraph } from "./projects";
import { pruneSharedHelpers } from "./sharedHelpers";
import { cacheDirFor, cacheRoot, exec, gitCommonDirSync } from "./util";

const fsp = fs.promises;

const META_FILE = "cache-meta.json";
const IN_USE_DIR = "in-use";
const SHADOW_LOCK = "shadow.lock";
const PRUNE_LOCK = ".prune.lock";
const PRUNE_STATE = ".prune-state.json";
/** `<basename>-<12 hex>`: the only directories under the root this module ever touches. */
const CACHE_NAME_RE = /-[0-9a-f]{12}$/;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Last-used is rewritten at most this often per process. */
const TOUCH_MS = 60 * 60 * 1000;
/** An in-use marker not refreshed for this long belongs to a dead process (or a reused pid). */
const MARKER_FRESH_MS = 3 * TOUCH_MS;
const PRUNE_INTERVAL_MS = DAY_MS;

/** Rebuildable directories removed from a stale cache. Helper builds (`*-bin`) are matched by suffix. */
const HEAVY_DIRS = ["shadow", "coverage-warm", "binlogs", "hotpatch-hosts", "capture"];
/**
 * Build bookkeeping that describes the shadow's outputs; it goes with them so
 * the next open rebuilds instead of trusting stamps for outputs that are gone.
 */
const BUILD_STATE_FILES = [
  "binlogs.json",
  "baseline-dlls.json",
  "build-stamp.json",
  "own-stamps.json",
  "restore-stamps.json",
  "overlay-manifest.json",
];

/** Helper build directories each cache used to hold; now shared under <root>/helpers. */
const LEGACY_HELPER_DIRS = ["helper-bin", "staticmap-bin", "impactdeltas-bin", "impacthotpatch-bin"];

/** What takes time to relearn; a cache holding any of it is never treated as junk. */
const LEARNED_STATE = [
  "impact-map.json",
  "learned-bindings.json",
  "file-edges.json",
  "discovery-cache.json",
  "locate-cache.json",
  "staticmap-stamp.json",
];
/** Budget eviction ignores caches with less rebuildable content than this. */
const BUDGET_MIN_EVICT_BYTES = 1024 * 1024;
/**
 * Budget eviction never touches a cache used within this many days: a repo in
 * regular use must not lose its shadow because other caches grew.
 */
export const BUDGET_PROTECT_DAYS = 7;

export const DEFAULT_STALE_DAYS = 30;
export const DEFAULT_REMOVE_AFTER_DAYS = 180;
export const DEFAULT_MAX_SIZE_GB = 20;

export interface CacheMeta {
  version: 1;
  /** Absolute path of the source repo this cache belongs to. */
  repoRoot: string;
  /** ISO timestamp of the last time Impact opened the repo (hour granularity). */
  lastUsed: string;
  createdAt: string;
  extensionVersion: string;
  /**
   * The repository's git common directory (resolved): identical for every
   * worktree of one clone. Lets a new checkout find its siblings' caches
   * (siblings.ts). Absent in metas written before it existed.
   */
  commonDir?: string;
}

export type PruneReason = "orphaned" | "stale" | "expired" | "unowned" | "budget";

export interface CacheInfo {
  name: string;
  dir: string;
  /** Where the owner is known from: the meta file, a legacy shadow gitfile, or not at all. */
  owner: "meta" | "gitfile" | "unknown";
  /** Source repo root (meta) or the git directory the shadow is registered in (gitfile). */
  source?: string;
  /**
   * present: the source is there. missing: it is gone. unreachable: it cannot
   * be seen but its volume may just be unmounted, so it is not treated as gone.
   */
  sourceState: "present" | "missing" | "unreachable" | "unknown";
  lastUsedMs: number;
  sizeBytes: number;
  /** Bytes in the rebuildable parts. */
  heavyBytes: number;
  /** Disk usage per top-level entry. */
  parts: Record<string, number>;
  /** Set when the cache must not be touched: the reason. */
  busy?: string;
  current: boolean;
}

export interface PruneAction {
  cache: CacheInfo;
  /** all: remove the cache directory. heavy: remove the rebuildable parts, keep learned state. */
  kind: "all" | "heavy";
  reason: PruneReason;
  bytes: number;
}

export interface PruneOptions {
  /** Cache root; defaults to ~/.impact (or IMPACT_CACHE_DIR). */
  root?: string;
  /** Repo whose cache is in use by the caller: never evicted, only tidied. */
  currentRepo?: string;
  staleDays?: number;
  removeAfterDays?: number;
  maxSizeBytes?: number;
  dryRun?: boolean;
  now?: number;
  log?: (m: string) => void;
}

export interface PruneReport {
  dryRun: boolean;
  actions: Array<PruneAction & { freedBytes: number; error?: string }>;
  skipped: Array<{ name: string; reason: string }>;
  /** Unused outputs removed inside the current repo's cache. */
  current: { freedBytes: number; items: string[] };
  freedBytes: number;
  totalBefore: number;
  totalAfter: number;
  /** Still over the size budget after everything evictable was evicted. */
  overBudget: boolean;
  /** Shared helper builds (<root>/helpers) removed as superseded and unused. */
  helpers?: string[];
  summary: string;
}

// ---------------------------------------------------------------------------
// Ownership: cache-meta.json + in-use markers
// ---------------------------------------------------------------------------

let ownVersion: string | undefined;
function impactVersion(): string {
  if (ownVersion === undefined) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
      ownVersion = typeof pkg.version === "string" ? pkg.version : "unknown";
    } catch {
      ownVersion = "unknown";
    }
  }
  return ownVersion!;
}

export function readCacheMeta(cacheDir: string): CacheMeta | undefined {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(cacheDir, META_FILE), "utf8"));
    if (m?.version === 1 && typeof m.repoRoot === "string" && typeof m.lastUsed === "string") return m;
  } catch {
    /* absent or torn */
  }
  return undefined;
}

const lastTouch = new Map<string, number>();

/**
 * Record that this process has `repoRoot` open: owner + last-used in
 * cache-meta.json and an in-use marker for this pid. Cheap enough to call on
 * every activation and from a timer: at most one small write per hour.
 * Best-effort; never throws.
 */
export function recordCacheUse(repoRoot: string, opts: { now?: number; extensionVersion?: string } = {}): void {
  const now = opts.now ?? Date.now();
  const dir = cacheDirFor(repoRoot);
  if (now - (lastTouch.get(dir) ?? Number.NEGATIVE_INFINITY) < TOUCH_MS) return;
  try {
    fs.mkdirSync(path.join(dir, IN_USE_DIR), { recursive: true });
    fs.writeFileSync(path.join(dir, IN_USE_DIR, String(process.pid)), String(now));
    const resolved = path.resolve(repoRoot);
    const version = opts.extensionVersion ?? impactVersion();
    const prev = readCacheMeta(dir);
    const prevMs = prev ? Date.parse(prev.lastUsed) : NaN;
    const commonDir = gitCommonDirSync(resolved);
    if (
      !prev ||
      prev.repoRoot !== resolved ||
      prev.extensionVersion !== version ||
      prev.commonDir !== commonDir ||
      !(now - prevMs < TOUCH_MS)
    ) {
      const iso = new Date(now).toISOString();
      const meta: CacheMeta = {
        version: 1,
        repoRoot: resolved,
        lastUsed: iso,
        createdAt: prev?.createdAt ?? iso,
        extensionVersion: version,
        ...(commonDir ? { commonDir } : {}),
      };
      const tmp = path.join(dir, `${META_FILE}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
      fs.renameSync(tmp, path.join(dir, META_FILE));
    }
    lastTouch.set(dir, now);
  } catch {
    /* a read-only or vanished cache must never break a session */
  }
}

/** Drop this process's in-use marker (deactivation, CLI exit). */
export function releaseCacheUse(repoRoot: string): void {
  const dir = cacheDirFor(repoRoot);
  lastTouch.delete(dir);
  try {
    fs.rmSync(path.join(dir, IN_USE_DIR, String(process.pid)), { force: true });
  } catch {
    /* ignore */
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Pids of live Impact processes that have this cache open. */
function liveUsers(cacheDir: string, now: number, ignorePid?: number): number[] {
  const out: number[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(path.join(cacheDir, IN_USE_DIR));
  } catch {
    return out;
  }
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0 || pid === ignorePid) continue;
    try {
      const st = fs.statSync(path.join(cacheDir, IN_USE_DIR, name));
      if (now - st.mtimeMs < MARKER_FRESH_MS && pidAlive(pid)) out.push(pid);
    } catch {
      /* raced with a release */
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Path safety
// ---------------------------------------------------------------------------

export class PathEscapeError extends Error {}

/**
 * Resolve `target` and prove it lies strictly inside `root`, following
 * symlinks in every component except the last (a symlink is removed as a
 * link, never through it). Throws PathEscapeError otherwise.
 */
export function resolveInside(root: string, target: string): string {
  const realRoot = fs.realpathSync(root);
  const abs = path.resolve(target);
  let parent: string;
  try {
    parent = fs.realpathSync(path.dirname(abs));
  } catch {
    throw new PathEscapeError(`cannot resolve ${abs}`);
  }
  const full = path.join(parent, path.basename(abs));
  const rel = path.relative(realRoot, full);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new PathEscapeError(`refusing to delete outside the cache root: ${abs}`);
  }
  return full;
}

/** Delete a file or tree after proving it is inside the cache root. */
async function removeInside(root: string, target: string): Promise<void> {
  const full = resolveInside(root, target);
  await fsp.rm(full, { recursive: true, force: true, maxRetries: 2 });
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

/** Disk usage of a tree, in bytes actually allocated; hardlinked files count once. */
export async function diskUsage(p: string, seen: Set<string> = new Set()): Promise<number> {
  const bytes = (st: fs.Stats): number => {
    if (st.nlink > 1 && !st.isDirectory()) {
      const key = `${st.dev}:${st.ino}`;
      if (seen.has(key)) return 0;
      seen.add(key);
    }
    return typeof st.blocks === "number" && st.blocks > 0 ? st.blocks * 512 : st.size;
  };
  let total = 0;
  let top: fs.Stats;
  try {
    top = await fsp.lstat(p);
  } catch {
    return 0;
  }
  total += bytes(top);
  if (!top.isDirectory()) return total;
  const stack = [p];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const stats = await Promise.all(
      entries.map((e) => fsp.lstat(path.join(dir, e.name)).catch(() => undefined))
    );
    for (let i = 0; i < entries.length; i++) {
      const st = stats[i];
      if (!st) continue;
      total += bytes(st);
      if (st.isDirectory()) stack.push(path.join(dir, entries[i].name));
    }
  }
  return total;
}

/** Pid from a per-process transient input file name (`testlist-input-<pid>.json`), else undefined. */
function transientInputPid(entry: string): number | undefined {
  const m = entry.match(/^testlist-input-(\d+)\.json$/);
  return m ? Number(m[1]) : undefined;
}

function isHeavy(entry: string): boolean {
  return HEAVY_DIRS.includes(entry) || entry.endsWith("-bin");
}

/**
 * Whether a path that should exist is really gone. A repo on a volume that is
 * simply not mounted right now must not look deleted: when the nearest
 * existing ancestor is a filesystem root or an empty directory (a bare mount
 * point), or nothing exists at all, the answer is "unreachable".
 */
export function probeSource(p: string): "present" | "missing" | "unreachable" {
  try {
    if (fs.statSync(p).isDirectory()) return "present";
  } catch {
    /* fall through */
  }
  let cur = path.resolve(p);
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) return "unreachable"; // not even the root exists
    cur = parent;
    let entries: string[];
    try {
      entries = fs.readdirSync(cur);
    } catch {
      continue;
    }
    if (path.dirname(cur) === cur) return "unreachable"; // first missing component sits on the root
    return entries.length === 0 ? "unreachable" : "missing";
  }
}

/** Git directory a shadow worktree is registered in, from its gitfile. */
export function shadowCommonDir(cacheDir: string): string | undefined {
  const shadow = path.join(cacheDir, "shadow");
  let text: string;
  try {
    text = fs.readFileSync(path.join(shadow, ".git"), "utf8");
  } catch {
    return undefined; // no shadow, or .git is a directory (not a worktree)
  }
  const m = text.match(/^gitdir:\s*(.+?)\s*$/m);
  if (!m) return undefined;
  const gitdir = path.resolve(shadow, m[1]);
  // <common>/worktrees/<name>
  if (path.basename(path.dirname(gitdir)) !== "worktrees") return undefined;
  return path.dirname(path.dirname(gitdir));
}

function newestTopLevelMtime(dir: string): number {
  let newest = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      try {
        newest = Math.max(newest, fs.lstatSync(path.join(dir, name)).mtimeMs);
      } catch {
        /* vanished */
      }
    }
    if (newest === 0) newest = fs.statSync(dir).mtimeMs;
  } catch {
    /* vanished */
  }
  return newest;
}

/** Inspect every cache directory under the root. Read-only. */
export async function scanCaches(opts: PruneOptions = {}): Promise<{ caches: CacheInfo[]; skipped: PruneReport["skipped"] }> {
  const root = opts.root ?? cacheRoot();
  const now = opts.now ?? Date.now();
  const currentDir = opts.currentRepo ? path.resolve(cacheDirFor(opts.currentRepo)) : undefined;
  const caches: CacheInfo[] = [];
  const skipped: PruneReport["skipped"] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return { caches, skipped };
  }
  const seen = new Set<string>();
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!CACHE_NAME_RE.test(e.name)) continue;
    const dir = path.join(root, e.name);
    if (e.isSymbolicLink()) {
      skipped.push({ name: e.name, reason: "symlink; not followed" });
      continue;
    }
    if (!e.isDirectory()) continue;

    const meta = readCacheMeta(dir);
    // A meta file is trusted only if it names the repo this directory is the cache of.
    const metaOk = !!meta && path.basename(cacheDirFor(meta.repoRoot)) === e.name;
    let owner: CacheInfo["owner"] = "unknown";
    let source: string | undefined;
    let sourceState: CacheInfo["sourceState"] = "unknown";
    if (metaOk) {
      owner = "meta";
      source = meta!.repoRoot;
      sourceState = probeSource(source);
    } else {
      const common = shadowCommonDir(dir);
      if (common) {
        owner = "gitfile";
        source = common;
        sourceState = probeSource(common);
      }
    }
    const metaMs = metaOk ? Date.parse(meta!.lastUsed) : NaN;
    const lastUsedMs = Number.isFinite(metaMs) ? metaMs : newestTopLevelMtime(dir);

    const parts: Record<string, number> = {};
    let sizeBytes = 0;
    let heavyBytes = 0;
    let names: string[] = [];
    try {
      names = await fsp.readdir(dir);
    } catch {
      /* vanished */
    }
    for (const name of names) {
      const b = await diskUsage(path.join(dir, name), seen);
      parts[name] = b;
      sizeBytes += b;
      if (isHeavy(name)) heavyBytes += b;
    }

    const current = currentDir !== undefined && path.resolve(dir) === currentDir;
    let busy: string | undefined;
    if (lockFileHeld(path.join(dir, SHADOW_LOCK))) busy = "shadow lock held";
    else {
      const users = liveUsers(dir, now, current ? process.pid : undefined);
      if (users.length > 0) busy = `in use by pid ${users.join(", ")}`;
    }
    caches.push({ name: e.name, dir, owner, source, sourceState, lastUsedMs, sizeBytes, heavyBytes, parts, busy, current });
  }
  return { caches, skipped };
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/** Decide what to remove. Pure: no I/O, so the rules are testable on their own. */
export function planPrune(
  caches: CacheInfo[],
  opts: PruneOptions = {}
): { actions: PruneAction[]; skipped: PruneReport["skipped"]; overBudget: boolean } {
  const now = opts.now ?? Date.now();
  const staleMs = (opts.staleDays ?? DEFAULT_STALE_DAYS) * DAY_MS;
  const removeMs = (opts.removeAfterDays ?? DEFAULT_REMOVE_AFTER_DAYS) * DAY_MS;
  const budget = opts.maxSizeBytes ?? DEFAULT_MAX_SIZE_GB * 1024 ** 3;
  const actions: PruneAction[] = [];
  const skipped: PruneReport["skipped"] = [];
  const planned = new Set<CacheInfo>();
  const add = (cache: CacheInfo, kind: PruneAction["kind"], reason: PruneReason) => {
    const bytes = kind === "all" ? cache.sizeBytes : cache.heavyBytes;
    if (cache.busy) {
      skipped.push({ name: cache.name, reason: `${reason}, but ${cache.busy}` });
      return;
    }
    actions.push({ cache, kind, reason, bytes });
    planned.add(cache);
  };

  for (const c of caches) {
    if (c.current) continue; // the caller's own repo is only ever tidied, never evicted
    const age = now - c.lastUsedMs;
    if (c.sourceState === "missing") add(c, "all", "orphaned");
    else if (removeMs > 0 && age >= removeMs) add(c, "all", "expired");
    else if (staleMs > 0 && age >= staleMs) {
      // No meta, no shadow and no learned state: nothing says whose cache
      // this is and nothing in it is worth keeping for a reopen.
      if (c.owner === "unknown" && !LEARNED_STATE.some((f) => f in c.parts)) add(c, "all", "unowned");
      else if (c.heavyBytes > 0) add(c, "heavy", "stale");
    }
  }

  let total = caches.reduce((n, c) => n + c.sizeBytes, 0) - actions.reduce((n, a) => n + a.bytes, 0);
  if (budget > 0 && total > budget) {
    // Caches with next to nothing rebuildable cannot help; evicting them in
    // LRU order would only churn dozens of tiny directories.
    const lru = caches
      .filter(
        (c) =>
          !c.current &&
          !planned.has(c) &&
          c.heavyBytes >= BUDGET_MIN_EVICT_BYTES &&
          now - c.lastUsedMs >= BUDGET_PROTECT_DAYS * DAY_MS
      )
      .sort((a, b) => a.lastUsedMs - b.lastUsedMs);
    for (const c of lru) {
      if (total <= budget) break;
      const before = actions.length;
      add(c, "heavy", "budget");
      if (actions.length > before) total -= c.heavyBytes;
    }
  }
  return { actions, skipped, overBudget: budget > 0 && total > budget };
}

// ---------------------------------------------------------------------------
// Removal
// ---------------------------------------------------------------------------

/**
 * Remove a cache's shadow worktree. While the git directory it is registered
 * in still exists the removal goes through `git worktree remove --force`, and
 * a `git worktree prune` afterwards drops the registration even when git
 * refused and the directory had to be deleted directly.
 */
export async function removeShadow(root: string, cacheDir: string): Promise<void> {
  const shadow = path.join(cacheDir, "shadow");
  const full = resolveInside(root, shadow); // before git is allowed near it
  let st: fs.Stats;
  try {
    st = fs.lstatSync(full);
  } catch {
    return;
  }
  const common = st.isDirectory() ? shadowCommonDir(cacheDir) : undefined;
  const commonAlive = !!common && fs.existsSync(common);
  if (commonAlive) {
    await exec("git", ["--git-dir", common!, "worktree", "remove", "--force", full], cacheDir, 10 * 60 * 1000).catch(
      () => undefined
    );
  }
  if (fs.existsSync(full)) await removeInside(root, shadow);
  if (commonAlive) {
    await exec("git", ["--git-dir", common!, "worktree", "prune"], cacheDir, 60_000).catch(() => undefined);
  }
}

async function removeHeavyParts(root: string, cacheDir: string): Promise<void> {
  await removeShadow(root, cacheDir);
  let names: string[] = [];
  try {
    names = await fsp.readdir(cacheDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "shadow") continue;
    if (isHeavy(name) || BUILD_STATE_FILES.includes(name) || transientInputPid(name) !== undefined)
      await removeInside(root, path.join(cacheDir, name));
  }
}

/** Everything but the lock file, which the caller still holds. */
async function removeContents(root: string, cacheDir: string): Promise<void> {
  await removeShadow(root, cacheDir);
  let names: string[] = [];
  try {
    names = await fsp.readdir(cacheDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === SHADOW_LOCK) continue;
    await removeInside(root, path.join(cacheDir, name));
  }
}

/**
 * Run one removal under the cache's own shadow lock. Returns bytes freed, or
 * a reason string when the cache turned out to be busy.
 */
async function removeCache(
  root: string,
  cache: CacheInfo,
  kind: PruneAction["kind"],
  opts: { now: number; ignorePid?: number; lockWaitMs?: number }
): Promise<number | string> {
  const dir = resolveInside(root, cache.dir);
  if (fs.lstatSync(dir).isSymbolicLink()) throw new PathEscapeError(`refusing to follow symlink ${cache.dir}`);
  const release = await acquireFileLock(path.join(dir, SHADOW_LOCK), opts.lockWaitMs ?? 0, { exclusive: true });
  if (!release) return "shadow lock held";
  let users: number[] = [];
  try {
    users = liveUsers(dir, opts.now, opts.ignorePid);
    if (users.length === 0) {
      if (kind === "all") await removeContents(root, dir);
      else await removeHeavyParts(root, dir);
    }
  } finally {
    release();
  }
  if (users.length > 0) return `in use by pid ${users.join(", ")}`;
  if (kind === "all") {
    // Non-recursive on purpose: anything a process created since stays.
    await fsp.rmdir(dir).catch(() => undefined);
  }
  return Math.max(0, cache.sizeBytes - (await diskUsage(dir)));
}

// ---------------------------------------------------------------------------
// Tidying the current repo's cache
// ---------------------------------------------------------------------------

/** Written by WarmCoverage once an instrumented copy is complete (coverageSession.ts). */
const COVERAGE_STAMP = ".impact-cov-stamp";
const TFM_RE =/^net(coreapp|standard)?\d/i;

async function subdirs(dir: string): Promise<string[]> {
  try {
    return (await fsp.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** Target frameworks the last restore of a project covers, lowercased. Empty when unknown. */
function restoredFrameworks(assetsFile: string): Set<string> {
  const out = new Set<string>();
  try {
    const a = JSON.parse(fs.readFileSync(assetsFile, "utf8"));
    for (const [k, v] of Object.entries<{ targetAlias?: string }>(a?.project?.frameworks ?? {})) {
      out.add(k.toLowerCase());
      if (typeof v?.targetAlias === "string") out.add(v.targetAlias.toLowerCase());
    }
    for (const k of Object.keys(a?.targets ?? {})) out.add(k.split("/")[0].toLowerCase());
    for (const k of a?.project?.restore?.originalTargetFrameworks ?? []) out.add(String(k).toLowerCase());
  } catch {
    out.clear();
  }
  return out;
}

async function newestMtime(dir: string): Promise<number> {
  let newest = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const d = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else {
        try {
          newest = Math.max(newest, (await fsp.lstat(p)).mtimeMs);
        } catch {
          /* vanished */
        }
      }
    }
  }
  return newest;
}

/**
 * Unused outputs inside one repo's cache, each with the proof that nothing
 * reads it any more:
 *
 *   - coverage-warm copies whose source output directory no longer exists in
 *     the shadow (a copy is keyed by that directory's path), and copies more
 *     than a day old that were never completed (no stamp: never reused);
 *   - binlogs/complogs named after a project that exists neither in the repo
 *     nor in the shadow;
 *   - bin/obj target-framework directories in the shadow that the project's
 *     last restore (obj/project.assets.json) no longer targets, that hold no
 *     tracked file and that nothing has written since that restore;
 *   - a configuration's copy of a target framework when another configuration
 *     holds a newer build of the same assembly (Impact always loads the
 *     newest per framework), again untracked only.
 *
 * Anything that cannot be proven is left alone.
 */
export async function findUnusedInCache(repoRoot: string): Promise<Array<{ path: string; bytes: number; why: string }>> {
  const cacheDir = cacheDirFor(repoRoot);
  const shadow = path.join(cacheDir, "shadow");
  const found: Array<{ path: string; bytes: number; why: string }> = [];
  if (!fs.existsSync(path.join(shadow, ".git"))) return found; // nothing to compare against
  const note = async (p: string, why: string) => found.push({ path: p, bytes: await diskUsage(p), why });

  const repoGraph = buildProjectGraph(repoRoot);
  const shadowGraph = buildProjectGraph(shadow);
  const projectDirs = new Set<string>();
  const projectNames = new Set<string>();
  const assemblyOf = new Map<string, string>();
  for (const p of repoGraph.projects.values()) {
    const d = path.join(shadow, path.relative(repoRoot, p.dir));
    projectDirs.add(d);
    projectNames.add(p.name.toLowerCase());
    assemblyOf.set(d, p.assemblyName);
  }
  for (const p of shadowGraph.projects.values()) {
    projectDirs.add(p.dir);
    projectNames.add(p.name.toLowerCase());
    if (!assemblyOf.has(p.dir)) assemblyOf.set(p.dir, p.assemblyName);
  }

  // coverage-warm: every directory that could be a copy's source.
  const liveKeys = new Set<string>();
  for (const dir of projectDirs) {
    const stack: Array<{ d: string; depth: number }> = [{ d: path.join(dir, "bin"), depth: 0 }];
    while (stack.length > 0) {
      const { d, depth } = stack.pop()!;
      liveKeys.add(coverageCopyKey(d));
      if (depth >= 5) continue;
      for (const name of await subdirs(d)) stack.push({ d: path.join(d, name), depth: depth + 1 });
    }
  }
  const covBin = path.join(cacheDir, "coverage-warm", "bin");
  for (const name of await subdirs(covBin)) {
    const copy = path.join(covBin, name);
    if (!liveKeys.has(name)) {
      await note(copy, "coverage copy of an output directory that no longer exists");
      continue;
    }
    // The stamp is written last. A copy without one is never reused (the next
    // refresh deletes and re-mirrors it); a day's grace keeps one that is
    // being written right now.
    try {
      if (!fs.existsSync(path.join(copy, COVERAGE_STAMP)) && Date.now() - fs.statSync(copy).mtimeMs > DAY_MS)
        await note(copy, "coverage copy that was never completed");
    } catch {
      /* vanished */
    }
  }

  // Per-process inputs (testlist-input-<pid>.json) left behind by a process that is gone.
  let top: string[] = [];
  try {
    top = await fsp.readdir(cacheDir);
  } catch {
    /* vanished */
  }
  for (const f of top) {
    const pid = transientInputPid(f);
    if (pid !== undefined && pid !== process.pid && !pidAlive(pid)) await note(path.join(cacheDir, f), "input file of a process that has exited");
  }

  // Per-repo helper builds from before the shared, content-addressed ones
  // (sharedHelpers.ts): nothing reads them any more.
  for (const f of top) {
    if (LEGACY_HELPER_DIRS.includes(f)) await note(path.join(cacheDir, f), "per-repo helper build superseded by the shared one");
  }

  // binlogs / complogs of projects that are gone.
  const binlogDir = path.join(cacheDir, "binlogs");
  let logs: string[] = [];
  try {
    logs = await fsp.readdir(binlogDir);
  } catch {
    /* none */
  }
  for (const f of logs) {
    const m = f.match(/^(.*)\.(binlog|complog)$/i);
    if (m && !projectNames.has(m[1].toLowerCase())) await note(path.join(binlogDir, f), "build log of a project that no longer exists");
  }

  // shadow bin/obj: target frameworks and configurations no longer built.
  const tracked = async (dir: string): Promise<boolean> => {
    const res = await exec("git", ["ls-files", "--", path.relative(shadow, dir)], shadow, 60_000).catch(() => null);
    return !res || res.code !== 0 || res.stdout.trim().length > 0; // unknown counts as tracked
  };
  for (const dir of projectDirs) {
    const assets = path.join(dir, "obj", "project.assets.json");
    const frameworks = restoredFrameworks(assets);
    let assetsMtime = 0;
    try {
      assetsMtime = fs.statSync(assets).mtimeMs;
    } catch {
      /* not restored: no proof for the framework rule */
    }
    const assembly = `${assemblyOf.get(dir) ?? path.basename(dir)}.dll`;
    /** tfm -> configs holding it under bin, with the assembly's mtime */
    const builds = new Map<string, Array<{ config: string; mtime: number }>>();
    const gone = new Set<string>(); // "<config>/<tfm>" already condemned
    for (const kind of ["bin", "obj"]) {
      for (const config of await subdirs(path.join(dir, kind))) {
        for (const tfm of await subdirs(path.join(dir, kind, config))) {
          if (!TFM_RE.test(tfm)) continue;
          const p = path.join(dir, kind, config, tfm);
          if (frameworks.size > 0 && assetsMtime > 0 && !frameworks.has(tfm.toLowerCase())) {
            if ((await newestMtime(p)) < assetsMtime && !(await tracked(p))) {
              gone.add(`${config}/${tfm}`);
              await note(p, `target framework ${tfm} is no longer built`);
            }
            continue;
          }
          if (kind !== "bin") continue;
          try {
            const mtime = fs.statSync(path.join(p, assembly)).mtimeMs;
            const list = builds.get(tfm.toLowerCase()) ?? [];
            list.push({ config, mtime });
            builds.set(tfm.toLowerCase(), list);
          } catch {
            /* this configuration never produced the assembly */
          }
        }
      }
    }
    for (const [tfm, list] of builds) {
      if (list.length < 2) continue;
      const newest = list.reduce((a, b) => (b.mtime > a.mtime ? b : a));
      for (const old of list) {
        if (old === newest || gone.has(`${old.config}/${tfm}`)) continue;
        for (const kind of ["bin", "obj"]) {
          for (const name of await subdirs(path.join(dir, kind, old.config))) {
            if (name.toLowerCase() !== tfm) continue;
            const p = path.join(dir, kind, old.config, name);
            if (!(await tracked(p))) await note(p, `configuration ${old.config} superseded by a newer ${newest.config} build`);
          }
        }
      }
    }
  }
  return found;
}

async function tidyCurrentRepo(
  root: string,
  repoRoot: string,
  dryRun: boolean
): Promise<{ freedBytes: number; items: string[]; skipped?: string }> {
  const cacheDir = cacheDirFor(repoRoot);
  if (!fs.existsSync(cacheDir)) return { freedBytes: 0, items: [] };
  // Exclusive and without waiting: a build in flight (here or in another
  // process) owns the shadow; the next daily pass will do.
  const release = dryRun ? () => undefined : await acquireFileLock(path.join(cacheDir, SHADOW_LOCK), 0, { exclusive: true });
  if (!release) return { freedBytes: 0, items: [], skipped: "shadow lock held" };
  try {
    const unused = await findUnusedInCache(repoRoot);
    let freedBytes = 0;
    const items: string[] = [];
    for (const u of unused) {
      if (!dryRun) {
        try {
          await removeInside(root, u.path);
        } catch {
          continue; // e.g. a Windows file lock: leave it for next time
        }
      }
      freedBytes += u.bytes;
      items.push(`${path.relative(cacheDir, u.path)} (${u.why})`);
    }
    return { freedBytes, items };
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

export function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} kB`;
  return `${n} B`;
}

const REASON_LABEL: Record<PruneReason, string> = {
  orphaned: "orphaned",
  stale: "stale",
  expired: "expired",
  unowned: "unowned",
  budget: "over budget",
};

function summarize(report: Omit<PruneReport, "summary">): string {
  const counts = new Map<PruneReason, number>();
  for (const a of report.actions) {
    if (a.error || (!report.dryRun && a.freedBytes === 0 && a.kind === "heavy")) continue;
    counts.set(a.reason, (counts.get(a.reason) ?? 0) + 1);
  }
  const bits = (Object.keys(REASON_LABEL) as PruneReason[])
    .filter((r) => counts.has(r))
    .map((r) => `${counts.get(r)} ${REASON_LABEL[r]}`);
  if (report.current.items.length > 0) bits.push(`${report.current.items.length} unused in this repo`);
  if (report.helpers?.length) bits.push(`${report.helpers.length} old helper build${report.helpers.length === 1 ? "" : "s"}`);
  if (bits.length === 0) return "";
  return `cache: ${report.dryRun ? "would free" : "freed"} ${formatBytes(report.freedBytes)} (${bits.join(", ")})`;
}

/**
 * Scan, plan and (unless dryRun) remove. Takes the root-level prune lock so
 * two processes never prune at once; returns null when another one holds it.
 */
export async function pruneCaches(opts: PruneOptions = {}): Promise<PruneReport | null> {
  const root = opts.root ?? cacheRoot();
  const now = opts.now ?? Date.now();
  const dryRun = !!opts.dryRun;
  const log = opts.log ?? (() => undefined);
  if (!fs.existsSync(root)) {
    return {
      dryRun, actions: [], skipped: [], current: { freedBytes: 0, items: [] },
      freedBytes: 0, totalBefore: 0, totalAfter: 0, overBudget: false, summary: "",
    };
  }
  const release = dryRun ? () => undefined : await acquireFileLock(path.join(root, PRUNE_LOCK), 0, { exclusive: true });
  if (!release) return null;
  try {
    // Tidy the current repo first: what that frees counts toward the budget
    // before any other repo is evicted for it.
    let current: PruneReport["current"] = { freedBytes: 0, items: [] };
    let tidySkipped: string | undefined;
    if (opts.currentRepo) {
      try {
        const t = await tidyCurrentRepo(root, opts.currentRepo, dryRun);
        current = { freedBytes: t.freedBytes, items: t.items };
        tidySkipped = t.skipped;
      } catch (e) {
        log(`cache: could not tidy the current repo's cache: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const scan = await scanCaches({ ...opts, root, now });
    if (dryRun) {
      // Nothing was deleted; plan as if it had been.
      const cur = scan.caches.find((c) => c.current);
      if (cur) cur.sizeBytes = Math.max(0, cur.sizeBytes - current.freedBytes);
    }
    const plan = planPrune(scan.caches, { ...opts, now });
    const skipped = [...scan.skipped, ...plan.skipped];
    if (tidySkipped) skipped.push({ name: path.basename(cacheDirFor(opts.currentRepo!)), reason: `tidy skipped: ${tidySkipped}` });
    const actions: PruneReport["actions"] = [];
    for (const a of plan.actions) {
      if (dryRun) {
        actions.push({ ...a, freedBytes: a.bytes });
        continue;
      }
      try {
        const res = await removeCache(root, a.cache, a.kind, { now });
        if (typeof res === "string") skipped.push({ name: a.cache.name, reason: `${a.reason}, but ${res}` });
        else actions.push({ ...a, freedBytes: res });
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        actions.push({ ...a, freedBytes: 0, error });
        log(`cache: could not prune ${a.cache.name}: ${error}`);
      }
    }
    let helpers: string[] = [];
    try {
      helpers = (await pruneSharedHelpers({ dryRun, now, cacheRoot: root })).map((h) => h.name);
    } catch (e) {
      log(`cache: could not prune shared helper builds: ${e instanceof Error ? e.message : String(e)}`);
    }
    const totalBefore = scan.caches.reduce((n, c) => n + c.sizeBytes, 0) + current.freedBytes;
    const freedBytes = actions.reduce((n, a) => n + a.freedBytes, 0) + current.freedBytes;
    const totalAfter = Math.max(0, totalBefore - freedBytes);
    const budget = opts.maxSizeBytes ?? DEFAULT_MAX_SIZE_GB * 1024 ** 3;
    const partial: Omit<PruneReport, "summary"> = {
      dryRun, actions, skipped, current, freedBytes, totalBefore, totalAfter,
      overBudget: budget > 0 && totalAfter > budget,
      ...(helpers.length ? { helpers } : {}),
    };
    const summary = summarize(partial);
    return { ...partial, summary };
  } finally {
    release();
  }
}

/**
 * The background pass: at most once a day across all processes sharing the
 * cache root. Returns null when it was not this process's turn.
 */
export async function autoPrune(opts: PruneOptions = {}): Promise<PruneReport | null> {
  const root = opts.root ?? cacheRoot();
  const now = opts.now ?? Date.now();
  const stateFile = path.join(root, PRUNE_STATE);
  const lastRun = (): number => {
    try {
      const n = Number(JSON.parse(fs.readFileSync(stateFile, "utf8")).lastRun);
      return Number.isFinite(n) ? n : 0;
    } catch {
      return 0;
    }
  };
  if (!fs.existsSync(root) || now - lastRun() < PRUNE_INTERVAL_MS) return null;
  // Claim the day before the slow part: a second window starting meanwhile
  // sees either the prune lock or the fresh timestamp.
  const claim = await acquireFileLock(path.join(root, PRUNE_LOCK), 0, { exclusive: true });
  if (!claim) return null;
  try {
    if (now - lastRun() < PRUNE_INTERVAL_MS) return null;
    fs.writeFileSync(stateFile, JSON.stringify({ lastRun: now }));
  } catch {
    return null;
  } finally {
    claim();
  }
  const report = await pruneCaches({ ...opts, root, now, dryRun: false });
  // One line, and only when something was actually freed.
  if (report && report.summary && report.freedBytes > 0) opts.log?.(report.summary);
  return report;
}

/**
 * Remove one repo's whole cache, shadow registration included. The caller
 * stops its own helpers first. Waits for the shadow lock (exclusively: a
 * phase of this very process counts as busy). Returns bytes freed, or a
 * reason when the cache is busy.
 */
export async function clearRepoCache(
  repoRoot: string,
  opts: { root?: string; lockWaitMs?: number; now?: number } = {}
): Promise<number | string> {
  const root = opts.root ?? cacheRoot();
  const dir = cacheDirFor(repoRoot);
  if (!fs.existsSync(dir)) return 0;
  const sizeBytes = await diskUsage(dir);
  const res = await removeCache(root, { dir, sizeBytes } as CacheInfo, "all", {
    now: opts.now ?? Date.now(),
    ignorePid: process.pid,
    lockWaitMs: opts.lockWaitMs ?? 0,
  });
  if (typeof res !== "string") lastTouch.delete(dir);
  return res;
}

/**
 * Remove another checkout's whole cache, shadow registration included,
 * without waiting: the opportunistic orphan sweep (siblings.ts). The caller
 * has established that the checkout is gone. Busy caches (shadow lock held,
 * a live process using it) are left alone. Returns bytes freed or a reason.
 */
export async function removeOrphanCache(
  root: string,
  cacheDir: string,
  opts: { now?: number } = {}
): Promise<number | string> {
  let sizeBytes = 0;
  try {
    sizeBytes = await diskUsage(cacheDir);
  } catch {
    /* vanished */
  }
  return removeCache(root, { dir: cacheDir, sizeBytes } as CacheInfo, "all", { now: opts.now ?? Date.now(), lockWaitMs: 0 });
}

/** Per-repo usage lines for the output channel and `impact cache status`. */
export function formatUsage(caches: CacheInfo[], opts: { now?: number; maxSizeBytes?: number } = {}): string[] {
  const now = opts.now ?? Date.now();
  const lines: string[] = [];
  const total = caches.reduce((n, c) => n + c.sizeBytes, 0);
  const budget = opts.maxSizeBytes ?? 0;
  lines.push(
    `cache: ${formatBytes(total)} in ${caches.length} repo cache${caches.length === 1 ? "" : "s"}` +
      (budget > 0 ? ` (budget ${formatBytes(budget)})` : "")
  );
  for (const c of [...caches].sort((a, b) => b.sizeBytes - a.sizeBytes)) {
    const days = Math.max(0, Math.floor((now - c.lastUsedMs) / DAY_MS));
    const flags = [
      c.current ? "current" : "",
      c.sourceState === "missing" ? "source gone" : "",
      c.sourceState === "unreachable" ? "source unreachable" : "",
      c.owner === "unknown" ? "owner unknown" : "",
      c.busy ?? "",
    ].filter(Boolean);
    lines.push(
      `  ${formatBytes(c.sizeBytes).padStart(9)}  ${c.name}  used ${days === 0 ? "today" : `${days}d ago`}` +
        (flags.length ? `  [${flags.join("; ")}]` : "")
    );
    if (c.owner === "meta" && c.source) lines.push(`             ${c.source}`);
    const big = Object.entries(c.parts)
      .filter(([, b]) => b >= 1024 ** 2)
      .sort((a, b) => b[1] - a[1])
      .map(([name, b]) => `${name} ${formatBytes(b)}`);
    if (big.length > 0) lines.push(`             ${big.join(", ")}`);
  }
  return lines;
}

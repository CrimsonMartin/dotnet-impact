import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { cacheDirFor } from "./util";

/** Age-based reclaim applies only when the holder pid can't be probed. */
const STALE_MS = 15 * 60 * 1000;

function isStale(file: string): boolean {
  try {
    // Pid liveness first: a legitimately long-running holder (cold build-map
    // on a large repo) must never lose its lock to an age cutoff.
    const pid = Number(fs.readFileSync(file, "utf8"));
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return false; // holder is alive, however old the lock
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ESRCH") return true; // dead
        // EPERM etc.: exists but unprobeable — fall through to the age check.
      }
    }
    const st = fs.statSync(file);
    return Date.now() - st.mtimeMs > STALE_MS;
  } catch {
    return false; // raced with a release; retry the acquire
  }
}

/**
 * This process's re-entrancy depth per lock file. The extension overlaps its
 * own shadow phases deliberately (a save-triggered run while a map build
 * holds the shadow); those intra-process overlaps predate the lock and stay
 * legal — only the OUTERMOST acquisition owns the file, inner ones share it.
 */
const ownDepth = new Map<string, number>();

/**
 * Cross-process mutual exclusion for the shadow worktree: concurrent CLI
 * invocations (lint-staged parallelizes hook commands) and, since #8, the
 * extension's shadow-mutating phases against those CLI runs. Re-entrant
 * within a process (see ownDepth). Returns a release function, or null when
 * another process still holds the lock at the deadline — hook contexts skip
 * with exit 0 rather than block.
 */
export async function acquireShadowLock(
  repoRoot: string,
  waitMs = 10_000
): Promise<(() => void) | null> {
  const dir = cacheDirFor(repoRoot);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "shadow.lock");
  const release = await acquireFileLock(file, waitMs);
  if (release && ownDepth.get(file) === 1) stampHolder(file);
  return release;
}

/**
 * Holder hand-over record: every outermost shadow-lock acquisition reads
 * `shadow.lock.last` (the stamp the PREVIOUS holder left) and writes its own
 * random stamp there, while holding the lock. When the stamp found is not
 * the one this process wrote at its previous acquisition, another process
 * had the shadow in between (built, re-synced, moved HEAD), and warm state
 * kept across acquisitions (testhosts, hot-patch baselines) may no longer
 * match the dlls on disk. This process counts such hand-overs; callers keep
 * a ForeignShadowWatch and drop their warm state when the count moved.
 */
const chains = new Map<string, { lastOwn?: string; foreign: number; lastForeign?: string }>();

function stampHolder(file: string): void {
  const last = `${file}.last`;
  let previous: string | null = null;
  try {
    previous = fs.readFileSync(last, "utf8");
  } catch {
    /* first holder since the cache was created */
  }
  const own = `${process.pid}:${crypto.randomBytes(8).toString("hex")}`;
  try {
    fs.writeFileSync(last, own);
  } catch {
    /* best effort: a missing stamp only makes the next check fail safe */
  }
  const c = chains.get(file) ?? { foreign: 0 };
  // The first acquisition of this process is its baseline: it has no warm
  // state yet that someone else could have invalidated.
  if (c.lastOwn !== undefined && previous !== c.lastOwn) {
    c.foreign++;
    c.lastForeign = previous ?? "unknown";
  }
  c.lastOwn = own;
  chains.set(file, c);
}

/**
 * Notices other processes holding the shadow lock between this process's
 * own acquisitions. Create it when warm state is first built (or any time:
 * it starts from the current count); `check()` returns why the warm state
 * is suspect, once per foreign hand-over batch, or null.
 */
export class ForeignShadowWatch {
  private seen: number;
  private readonly file: string;

  constructor(repoRoot: string) {
    this.file = path.join(cacheDirFor(repoRoot), "shadow.lock");
    this.seen = chains.get(this.file)?.foreign ?? 0;
  }

  check(): string | null {
    const c = chains.get(this.file);
    if (!c || c.foreign === this.seen) return null;
    const n = c.foreign - this.seen;
    this.seen = c.foreign;
    const pid = (c.lastForeign ?? "unknown").split(":")[0];
    return `another process (${pid === "unknown" ? "unknown" : `pid ${pid}`}) held the shadow lock` +
      (n > 1 ? ` (${n} times)` : "") + " since the last run";
  }
}

/**
 * Who holds a lock file, for diagnostics (`impact doctor`). Read-only:
 * `stale` means the next acquire will reclaim it.
 */
export function lockInfo(file: string): { held: boolean; pid?: number; ageMs?: number; stale?: boolean } {
  try {
    const pid = Number(fs.readFileSync(file, "utf8"));
    const ageMs = Date.now() - fs.statSync(file).mtimeMs;
    const stale = isStale(file);
    return { held: !stale, pid: Number.isInteger(pid) && pid > 0 ? pid : undefined, ageMs, stale };
  } catch {
    return { held: false };
  }
}

/** True when `file` is a lock held by a live process (this one included). Read-only probe. */
export function lockFileHeld(file: string): boolean {
  return fs.existsSync(file) && !isStale(file);
}

/**
 * The pid-file lock behind acquireShadowLock, for an explicit lock file (the
 * cache pruner locks cache directories it knows only by path). The parent
 * directory must exist. `exclusive` turns off in-process re-entrancy: a lock
 * this process already holds counts as busy, for callers that must not run
 * while one of their own shadow phases is in flight (deleting the cache).
 */
export async function acquireFileLock(
  file: string,
  waitMs = 10_000,
  opts: { exclusive?: boolean } = {}
): Promise<(() => void) | null> {
  const deadline = Date.now() + waitMs;
  const enter = (): (() => void) => {
    ownDepth.set(file, (ownDepth.get(file) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return; // double release must not free a later holder
      released = true;
      const depth = (ownDepth.get(file) ?? 1) - 1;
      if (depth > 0) {
        ownDepth.set(file, depth);
        return;
      }
      ownDepth.delete(file);
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* ignore */
      }
    };
  };
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return enter();
    } catch {
      try {
        if (!opts.exclusive && Number(fs.readFileSync(file, "utf8")) === process.pid) return enter();
      } catch {
        /* raced with a release; fall through and retry */
      }
      if (isStale(file)) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* ignore */
        }
        continue;
      }
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/**
 * Extension-side acquisition (#8): wait for the shadow lock in abortable
 * slices. Returns the release function, or null when the signal aborts or the
 * deadline passes first — callers treat that as "superseded" or "shadow busy,
 * retry later". A crashed holder can't block forever: acquireShadowLock
 * reclaims dead-pid and stale locks.
 */
export async function waitForShadowLock(
  repoRoot: string,
  opts: { signal?: AbortSignal; waitMs?: number } = {}
): Promise<(() => void) | null> {
  const deadline = Date.now() + (opts.waitMs ?? Number.POSITIVE_INFINITY);
  for (;;) {
    if (opts.signal?.aborted || Date.now() > deadline) return null;
    const release = await acquireShadowLock(
      repoRoot,
      Math.min(1000, Math.max(1, deadline - Date.now()))
    );
    if (release) return release;
  }
}

/**
 * Convenience wrapper over waitForShadowLock: run fn under the lock, always
 * release. Returns null WITHOUT running fn when the lock wasn't acquired.
 */
export async function withShadowLock<T>(
  repoRoot: string,
  opts: { signal?: AbortSignal; waitMs?: number },
  fn: () => Promise<T>
): Promise<{ ran: true; value: T } | null> {
  const release = await waitForShadowLock(repoRoot, opts);
  if (!release) return null;
  try {
    return { ran: true, value: await fn() };
  } finally {
    release();
  }
}

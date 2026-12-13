import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { cacheDirFor } from "./util";

/** Age-based reclaim applies only when the holder pid can't be probed. */
const STALE_MS = 15 * 60 * 1000;

function isStale(file: string): boolean {
  try {
    // A lock written before the last boot belongs to a process that no
    // longer exists, whatever now runs under its pid (pids recycle across
    // reboots; a sleeping laptop's lock would otherwise block until that
    // unrelated process exits).
    const bootMs = Date.now() - os.uptime() * 1000;
    if (fs.statSync(file).mtimeMs < bootMs - 60_000) return true;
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
  return acquireFileLock(path.join(dir, "shadow.lock"), waitMs);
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

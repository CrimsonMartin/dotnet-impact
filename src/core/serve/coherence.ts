/**
 * Keeping the daemon's warm state honest (docs/serve.md, "Correctness").
 *
 * The daemon's testhosts run the dlls they loaded plus every hot-patch delta
 * pushed since; the delta service holds baselines of those dlls. That state
 * is only valid while (a) nobody else rebuilt or re-checked-out the shadow,
 * and (b) every source change since the last run reaches the next delta.
 * The extension guarantees (b) with a file watcher; a daemon answering
 * explicit requests has no watcher, so it checks per request:
 *
 *  - foreign shadow use: the shadow-lock hand-over chain (lock.ts) must lead
 *    from the daemon's previous acquisition straight to this one; the build
 *    bookkeeping files (own-stamps, binlogs, build-stamp, baseline-dlls) must
 *    be exactly as the daemon left them (covers Impact builds that predate
 *    the hand-over stamp); HEAD must not have moved. Any miss drops ALL warm
 *    state (runner.releaseWarmProcesses): the run then takes the cold route,
 *    which builds whatever is behind and starts fresh hosts on the result.
 *  - unrequested source changes: a source digest (mtime:size of every
 *    project source, taken BEFORE the overlay sync) is diffed against the
 *    digest of the previous run; files that changed but are not among the
 *    request's files are appended to the change set the fast path compiles,
 *    so a delta never leaves them behind. Selection (which tests run) is
 *    untouched: it stays exactly what the in-process CLI selects.
 *
 * Invariant: `last === null` implies no warm state exists.
 */
import * as fs from "fs";
import * as path from "path";
import { drainShadowLockHandovers } from "../lock";
import { sourceFingerprints } from "../projects";
import { AffectedSet, RunResult, Runner, TestOutcome } from "../runner";
import { cacheDirFor, git } from "../util";

const BUILD_BOOKKEEPING = ["own-stamps.json", "binlogs.json", "build-stamp.json", "baseline-dlls.json"];

interface Baseline {
  /** Stamp of the daemon's latest shadow-lock acquisition. */
  stamp: string | null;
  artifacts: string;
  head: string;
  digest: Map<string, string>;
}

export function buildArtifactsFingerprint(repoRoot: string): string {
  const cache = cacheDirFor(repoRoot);
  return BUILD_BOOKKEEPING.map((f) => {
    try {
      const st = fs.statSync(path.join(cache, f));
      return `${f}=${st.mtimeMs}:${st.size}`;
    } catch {
      return `${f}=-`;
    }
  }).join(";");
}

export function sourceDigest(runner: Runner): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of runner.projectGraph().projects.values()) sourceFingerprints(runner.repoRoot, p.dir, out);
  return out;
}

export function digestDiff(prev: Map<string, string>, cur: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [f, fp] of cur) if (prev.get(f) !== fp) changed.push(f);
  for (const f of prev.keys()) if (!cur.has(f)) changed.push(f);
  return changed;
}

export class Coherence {
  private last: Baseline | null = null;
  foreignResets = 0;
  lastForeignReason = "";
  /** Stamp of this process's newest shadow-lock acquisition seen so far. */
  private latestOwn: string | null = null;

  constructor(
    private readonly repoRoot: string,
    private readonly log: (m: string) => void
  ) {}

  /** Has warm state worth protecting (diagnostics/tests). */
  get tracking(): boolean {
    return this.last !== null;
  }

  /** Drop all warm state and forget the baseline. */
  drop(runner: Runner, reason: string, foreign: boolean): void {
    if (foreign) {
      this.foreignResets++;
      this.lastForeignReason = reason;
    }
    if (this.last !== null || foreign) this.log(`serve: dropping warm state — ${reason}`);
    runner.releaseWarmProcesses();
    this.last = null;
  }

  /**
   * Install the per-request checks on a fresh Runner that carries the
   * daemon's resident components. Call before the run body; the returned
   * `finish` must run after it (success or not).
   */
  attach(runner: Runner): { finish(ok: boolean): void } {
    // Taken before the lock and before the overlay sync: anything written
    // after this instant shows up as changed at the next request, which is
    // the safe direction (re-sent to the delta service, never skipped).
    const digest = sourceDigest(runner);
    let prepared = false;
    let headAtPrepare = "";
    let ranAffected = false;
    let cancelled = false;

    const origPrepare = runner.prepare.bind(runner);
    runner.prepare = async () => {
      // The run body calls prepare() while holding the shadow lock: this is
      // the moment to judge what happened since our previous acquisition.
      headAtPrepare = (await git(this.repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
      this.checkForeign(runner, headAtPrepare);
      prepared = true;
      return origPrepare();
    };

    const origRun = runner.runAffected.bind(runner);
    runner.runAffected = async (
      affected: AffectedSet,
      signal?: AbortSignal,
      onPartial?: (o: TestOutcome[]) => void
    ): Promise<RunResult> => {
      let set = affected;
      if (this.last) {
        const requested = new Set(affected.changedFiles);
        const extra = digestDiff(this.last.digest, digest).filter((f) => !requested.has(f));
        if (extra.length > 0) {
          this.log(`serve: ${extra.length} file(s) changed outside this request join the fast path: ${extra.slice(0, 5).join(", ")}${extra.length > 5 ? ", ..." : ""}`);
          set = { ...affected, changedFiles: [...affected.changedFiles, ...extra] };
        }
      }
      ranAffected = true;
      const res = await origRun(set, signal, onPartial);
      cancelled = res.cancelled;
      return res;
    };

    return {
      finish: (ok: boolean) => {
        runner.prepare = origPrepare;
        runner.runAffected = origRun;
        if (!prepared) return; // never touched the shadow: nothing changes
        if (!ok || cancelled) {
          // A run cut short mid-push may leave hosts at a generation the
          // service no longer agrees on. Start over next time.
          this.drop(runner, cancelled ? "run cancelled" : "run did not complete", false);
          return;
        }
        // Acquisitions after prepare() within this request were all ours.
        this.drain();
        const stamp = this.latestOwn;
        if (ranAffected || this.last === null) {
          this.last = {
            stamp,
            artifacts: buildArtifactsFingerprint(this.repoRoot),
            head: headAtPrepare,
            digest: ranAffected ? digest : this.last?.digest ?? digest,
          };
        } else {
          // Synced the overlay but ran nothing: hosts unchanged, so the
          // previous digest stays the baseline (files synced now will still
          // be sent with the next delta). Only the lock chain moves on.
          this.last = { ...this.last, stamp, head: headAtPrepare };
        }
        if (!ranAffected && this.last && !this.hasWarmState(runner)) this.last = null;
      },
    };
  }

  private hasWarmState(runner: Runner): boolean {
    return Boolean(runner.hotpatch?.hasLiveHosts());
  }

  private drain(): { list: { previous: string | null; own: string }[]; truncated: boolean } {
    const h = drainShadowLockHandovers(this.repoRoot);
    if (h.list.length) this.latestOwn = h.list[h.list.length - 1].own;
    return h;
  }

  private checkForeign(runner: Runner, head: string): void {
    const handovers = this.drain();
    if (!this.last) return; // nothing warm to protect
    let expected = this.last.stamp;
    let reason = "";
    if (handovers.truncated) reason = "shadow lock hand-over chain truncated";
    else
      for (const h of handovers.list) {
        if (h.previous !== expected) {
          reason = `another process (${(h.previous ?? "unknown").split(":")[0]}) held the shadow lock since the last run`;
          break;
        }
        expected = h.own;
      }
    if (!reason && buildArtifactsFingerprint(this.repoRoot) !== this.last.artifacts)
      reason = "shadow build outputs changed since the last run (another impact process built)";
    if (!reason && head !== this.last.head) reason = `HEAD moved (${this.last.head.slice(0, 8)} -> ${head.slice(0, 8)})`;
    if (reason) this.drop(runner, reason, true);
  }
}

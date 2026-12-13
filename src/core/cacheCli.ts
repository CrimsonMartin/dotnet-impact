/**
 * `impact cache <status|prune|clear>`: the CLI face of core/cachePrune.
 *
 *   impact cache status                     per-repo cache sizes
 *   impact cache prune [--dry-run] [--stale-days <n>] [--max-size-gb <n>]
 *   impact cache clear                      remove this repository's cache
 *
 * status and prune work from anywhere; inside a repository that repo counts
 * as current and is never evicted. clear needs a repository.
 */
import {
  BUDGET_PROTECT_DAYS,
  clearRepoCache,
  DEFAULT_MAX_SIZE_GB,
  DEFAULT_STALE_DAYS,
  formatBytes,
  formatUsage,
  pruneCaches,
  scanCaches,
} from "./cachePrune";
import { ParsedArgs } from "./cliArgs";
import { cacheRoot } from "./util";

export const CACHE_USAGE =
  "usage: impact cache <status|prune|clear> [--dry-run] [--stale-days <n>] [--max-size-gb <n>]";

function numberFlag(parsed: ParsedArgs, flag: string, fallback: number): number | undefined {
  const raw = parsed.flags.get(flag);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return typeof raw === "string" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Returns the process exit code. `repoRoot` is the repository of the cwd, if any. */
export async function runCacheCommand(
  parsed: ParsedArgs,
  repoRoot: string | undefined,
  out: (line: string) => void = console.log,
  err: (line: string) => void = console.error
): Promise<number> {
  const sub = parsed.files[0];
  const staleDays = numberFlag(parsed, "--stale-days", DEFAULT_STALE_DAYS);
  const maxGb = numberFlag(parsed, "--max-size-gb", DEFAULT_MAX_SIZE_GB);
  if (parsed.files.length !== 1 || staleDays === undefined || maxGb === undefined) {
    err(CACHE_USAGE);
    return 2;
  }
  if (sub !== "prune" && parsed.flags.size > 0) {
    err(`flags are only valid for impact cache prune`);
    err(CACHE_USAGE);
    return 2;
  }
  const maxSizeBytes = maxGb * 1024 ** 3;
  switch (sub) {
    case "status": {
      const { caches, skipped } = await scanCaches({ currentRepo: repoRoot });
      out(`cache root: ${cacheRoot()}`);
      for (const line of formatUsage(caches, { maxSizeBytes })) out(line);
      for (const s of skipped) out(`  skipped ${s.name}: ${s.reason}`);
      return 0;
    }
    case "prune": {
      const dryRun = parsed.flags.has("--dry-run");
      const report = await pruneCaches({ currentRepo: repoRoot, staleDays, maxSizeBytes, dryRun, log: err });
      if (!report) {
        err("another impact process is pruning the cache; try again shortly");
        return 1;
      }
      const verb = dryRun ? "would remove" : "removed";
      for (const a of report.actions) {
        if (a.error) continue; // already logged
        out(
          `${verb} ${a.kind === "all" ? "cache" : "rebuildable parts of"} ${a.cache.name}` +
            ` (${a.reason === "budget" ? "over budget" : a.reason}, ${formatBytes(a.freedBytes)})`
        );
      }
      for (const item of report.current.items) out(`${verb} ${item}`);
      for (const s of report.skipped) out(`skipped ${s.name}: ${s.reason}`);
      out(report.summary || "cache: nothing to prune");
      out(
        `cache: ${formatBytes(report.totalBefore)} -> ${formatBytes(report.totalAfter)}` +
          (report.overBudget ? ` (still over the ${formatBytes(maxSizeBytes)} budget: the rest is in use or was used in the last ${BUDGET_PROTECT_DAYS} days)` : "")
      );
      return 0;
    }
    case "clear": {
      if (!repoRoot) {
        err("not inside a git repository");
        return 1;
      }
      const res = await clearRepoCache(repoRoot, { lockWaitMs: 10_000 });
      if (typeof res === "string") {
        err(`cache not cleared: ${res} (close the editor window using this repository, or try again)`);
        return 1;
      }
      out(`cache: cleared ${formatBytes(res)} for ${repoRoot}`);
      return 0;
    }
    default:
      err(CACHE_USAGE);
      return 2;
  }
}

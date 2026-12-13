/**
 * VS Code wiring for the cache pruner (core/cachePrune.ts): ownership
 * bookkeeping, the daily background prune and the two cache commands.
 */
import * as vscode from "vscode";
import {
  autoPrune,
  clearRepoCache,
  DEFAULT_MAX_SIZE_GB,
  DEFAULT_REMOVE_AFTER_DAYS,
  DEFAULT_STALE_DAYS,
  formatBytes,
  formatUsage,
  recordCacheUse,
  releaseCacheUse,
  scanCaches,
} from "./core/cachePrune";
import { cacheRoot } from "./core/util";

/** Background prune starts this long after activation, well clear of startup work. */
const PRUNE_DELAY_MS = 2 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function settings() {
  const cfg = vscode.workspace.getConfiguration("dotnetImpact");
  return {
    autoPrune: cfg.get<boolean>("cache.autoPrune", true),
    staleDays: cfg.get<number>("cache.staleDays", DEFAULT_STALE_DAYS),
    removeAfterDays: cfg.get<number>("cache.removeAfterDays", DEFAULT_REMOVE_AFTER_DAYS),
    maxSizeBytes: cfg.get<number>("cache.maxSizeGb", DEFAULT_MAX_SIZE_GB) * 1024 ** 3,
  };
}

export function registerCacheFeatures(
  context: vscode.ExtensionContext,
  opts: {
    repoRoot: string;
    output: vscode.OutputChannel;
    /** Pause live testing and stop every helper process using the cache. */
    stopHelpers: () => void;
  }
): void {
  const { repoRoot, output } = opts;
  const version = String(context.extension?.packageJSON?.version ?? "unknown");
  const touch = () => recordCacheUse(repoRoot, { extensionVersion: version });
  touch();
  // Keeps last-used and the in-use marker fresh in windows left open for days.
  const touchTimer = setInterval(touch, HOUR_MS);
  touchTimer.unref?.();

  const runPrune = () => {
    const s = settings();
    if (!s.autoPrune) return;
    void autoPrune({
      currentRepo: repoRoot,
      staleDays: s.staleDays,
      removeAfterDays: s.removeAfterDays,
      maxSizeBytes: s.maxSizeBytes,
      log: (m) => output.appendLine(m),
    }).catch((e) => output.appendLine(`cache: prune failed: ${e instanceof Error ? e.message : String(e)}`));
  };
  // autoPrune itself runs at most once a day across all windows; the hourly
  // re-check only matters for windows that stay open past that day.
  const pruneDelay = setTimeout(runPrune, PRUNE_DELAY_MS);
  pruneDelay.unref?.();
  const pruneTimer = setInterval(runPrune, HOUR_MS);
  pruneTimer.unref?.();

  context.subscriptions.push(
    {
      dispose: () => {
        clearTimeout(pruneDelay);
        clearInterval(pruneTimer);
        clearInterval(touchTimer);
        releaseCacheUse(repoRoot);
      },
    },
    vscode.commands.registerCommand("dotnetImpact.showCacheUsage", async () => {
      output.show();
      output.appendLine(`cache root: ${cacheRoot()} (scanning…)`);
      const { caches, skipped } = await scanCaches({ currentRepo: repoRoot });
      for (const line of formatUsage(caches, { maxSizeBytes: settings().maxSizeBytes })) output.appendLine(line);
      for (const s of skipped) output.appendLine(`  skipped ${s.name}: ${s.reason}`);
    }),
    vscode.commands.registerCommand("dotnetImpact.clearCache", async () => {
      const choice = await vscode.window.showWarningMessage(
        "Clear the Impact cache for this repository?",
        {
          modal: true,
          detail:
            "Removes the shadow worktree, build outputs, impact map and learned bindings. " +
            "Live testing pauses, and everything is rebuilt after the window reloads.",
        },
        "Clear cache"
      );
      if (choice !== "Clear cache") return;
      opts.stopHelpers();
      const res = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Impact: clearing cache…" },
        () => clearRepoCache(repoRoot, { lockWaitMs: 30_000 }).catch((e) => (e instanceof Error ? e.message : String(e)))
      );
      if (typeof res === "string") {
        output.appendLine(`cache: not cleared: ${res}`);
        void vscode.window.showWarningMessage(`Impact: cache not cleared (${res}). Try again in a moment.`);
        return;
      }
      output.appendLine(`cache: cleared ${formatBytes(res)} for this repository`);
      const reload = await vscode.window.showInformationMessage(
        `Impact: cleared ${formatBytes(res)}. Reload the window to rebuild.`,
        "Reload Window"
      );
      if (reload) void vscode.commands.executeCommand("workbench.action.reloadWindow");
    })
  );
}

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { registerCacheFeatures } from "./cacheCommands";
import { locateMethod, SourceLocation } from "./core/locate";
import { LocateCache } from "./core/locateCache";
import { buildTreeModel, locateCacheFor } from "./core/treeModel";
import { testProjects } from "./core/projects";
import { KnownResult, pruneKnownResults, replayEvents } from "./core/replay";
import { AffectedSet, DiagnosticsEvent, RunGap, Runner, TestOutcome } from "./core/runner";
import { classesWithoutResults, classVerdicts, failureLocation } from "./core/trx";
import { cacheDirFor, setDotnetPath, toRepoRelative } from "./core/util";
import { WarmCoverage } from "./core/coverageSession";
import { MtpSessionRunner } from "./core/mtpSession";
import { ExternalChangeBatcher, startupTriggers } from "./core/externalWatch";
import { cachedEditFilterDeps, EDIT_WATCH_GLOB, EditFilterDeps, shouldRunFor } from "./core/editKinds";
import { LiveTesting } from "./core/liveTesting";
import { HotPatcher } from "./core/hotpatch";
import { ForeignShadowWatch, waitForShadowLock, withShadowLock } from "./core/lock";
import { SessionRunner } from "./core/vstestSession";

let runner: Runner | undefined;
/** Other processes (`impact serve`, a CLI run) holding the shadow between our runs. */
let foreignShadow: ForeignShadowWatch | undefined;
let controller: vscode.TestController | undefined;
let externalBatcher: ExternalChangeBatcher | undefined;
let statusBar: vscode.StatusBarItem;
let output: vscode.OutputChannel;
let mapBuildCancelled = false;
/**
 * The Impact eye (Testing toolbar): open = live testing on, crossed = paused.
 * Semantics live in core/liveTesting; this is the only save→run switch.
 */
let liveTesting: LiveTesting | undefined;

/** Build-error squigglies parsed from failed msbuild output. */
let buildDiags: vscode.DiagnosticCollection | undefined;
/** projectRel -> URI strings this extension set diagnostics on, for clean retirement. */
const ownedDiags = new Map<string, Set<string>>();
/** projectRel -> surfaced error count, for the status bar's "build failed (N errors)". */
const buildErrorCounts = new Map<string, number>();

/** class FQN -> repo-relative csproj of the owning test project */
const classOwners = new Map<string, string>();
/** class FQN -> source location in the real repo */
const classLocations = new Map<string, SourceLocation>();

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const ws = vscode.workspace.workspaceFolders?.[0];
  if (!ws) return;
  const repoRoot = ws.uri.fsPath;
  // The channel must exist before anything can log: hot-patch init logs
  // synchronously on a cold cache, and an undefined `output` there used to
  // crash the whole session-runner setup silently (first run on a fresh
  // machine never got a fast path).
  output = vscode.window.createOutputChannel("Impact");
  runner = new Runner(repoRoot);
  foreignShadow = new ForeignShadowWatch(repoRoot);
  runner.logSink = (m) => output.appendLine(m);
  // Self-tuning map (#31): learned binding edges extend static closures at
  // selection time. Safe direction only (adds tests, never removes).
  runner.learnedBindingsEnabled =
    vscode.workspace.getConfiguration("dotnetImpact").get<boolean>("learnedBindings", true);
  // File capture (docs/file-capture.md): data-file changes run the classes
  // seen reading the file. IMPACT_FILE_CAPTURE still wins.
  const fileCapture = vscode.workspace.getConfiguration("dotnetImpact").get<boolean>("fileCapture");
  runner.fileCapture = fileCapture;
  // A brand-new checkout (git worktree) starts from a sibling checkout's cache.
  runner.seedFromSiblings = vscode.workspace.getConfiguration("dotnetImpact").get<boolean>("cache.seedFromSiblings", true);
  runner.seedBuildOutputs = vscode.workspace.getConfiguration("dotnetImpact").get<boolean>("cache.seedBuildOutputs", true);

  // Compiler errors from failed shadow builds become native red squigglies.
  buildDiags = vscode.languages.createDiagnosticCollection("impact");
  context.subscriptions.push(buildDiags);
  runner.diagnosticsSink = applyDiagnostics;

  const applyReuse = () => {
    runner!.reusePreviousBuild = vscode.workspace
      .getConfiguration("dotnetImpact")
      .get<boolean>("reusePreviousBuild", false);
  };
  applyReuse();
  const applyDotnetPath = () =>
    setDotnetPath(vscode.workspace.getConfiguration("dotnetImpact").get<string>("dotnetPath", ""));
  applyDotnetPath();

  if (vscode.workspace.getConfiguration("dotnetImpact").get<boolean>("persistentTestSessions", true)) {
    // Hot-patch fast path: hook env goes into every session via runsettings.
    const hot = new HotPatcher(
      repoRoot,
      context.asAbsolutePath("helper-deltas"),
      context.asAbsolutePath("helper-hotpatch"),
      (m) => output.appendLine(m)
    );
    hot.fileCapture = fileCapture;
    hotReady = hot
      .prepareRunsettings()
      .catch((e) => {
        output.appendLine(`hot-patch: init error: ${String(e)}`);
        return false;
      })
      .then((ok) => {
        // Sessions are useful even without the hot-patch hook: warm testhosts
        // still cut per-run startup. Never let hook trouble block them.
        runner!.sessions = new SessionRunner(
          repoRoot,
          context.asAbsolutePath("helper"),
          (m) => output.appendLine(m),
          ok ? hot.runsettingsFile : undefined
        );
        if (ok) runner!.hotpatch = hot;
        // Fast-path builds report diagnostics too, when the patcher grows the
        // sink (wired defensively: older HotPatcher builds simply ignore it).
        (hot as { diagnosticsSink?: (e: DiagnosticsEvent) => void }).diagnosticsSink =
          applyDiagnostics;
        // Warm sessions for MTP test apps (resident server-mode processes).
        // With the hook env they register as patchable hosts, so MTP projects
        // get the same fast path as vstest ones.
        runner!.mtpSessions = new MtpSessionRunner((m) => output.appendLine(m), hot.hookEnv() ?? {});
        output.appendLine(
          ok
            ? "hot-patch: ready (runsettings prepared, delta service on demand)"
            : "hot-patch: UNAVAILABLE — hook helper failed to build; runs use warm sessions + build path"
        );
        // Warm coverage for live map refresh (#3): its own instrumented-copy
        // fleet, never sharing hosts with the hot-patch sessions above.
        if (vscode.workspace.getConfiguration("dotnetImpact").get<boolean>("warmCoverageRefresh", true)) {
          runner!.coverageWarm = new WarmCoverage(repoRoot, context.asAbsolutePath("helper"), (m) =>
            output.appendLine(m)
          );
        }
      });
  } else {
    output.appendLine("persistent sessions disabled by setting — build path every run");
  }
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("dotnetImpact.dotnetPath")) applyDotnetPath();
      if (e.affectsConfiguration("dotnetImpact.reusePreviousBuild")) applyReuse();
      // Selection follows at once; warm sessions keep the environment they
      // were set up with until the window reloads.
      if (e.affectsConfiguration("dotnetImpact.fileCapture") && runner) {
        runner.fileCapture = vscode.workspace.getConfiguration("dotnetImpact").get<boolean>("fileCapture");
      }
    })
  );

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = "dotnetImpact.showStatus";
  updateStatus("idle");
  statusBar.show();

  // The Impact eye. VS Code's own continuous-run eye is deliberately NOT
  // used: it draws an open eye while OFF and a crossed eye while ON, with
  // fixed tooltips, and an extension cannot change either. This one is
  // contributed to the same toolbar (package.json view/title) and driven by
  // the dotnetImpact.liveTesting context key, so the glyph reads the obvious
  // way: open eye = live, crossed eye = paused.
  liveTesting = new LiveTesting({
    run: (files) =>
      void executeRun(new vscode.TestRunRequest(), files).catch((e) =>
        output.appendLine(`live testing run failed: ${String(e)}`)
      ),
    abortInFlight: () => {
      const run = activeRun;
      if (!run) return null;
      run.ctrl.abort();
      return { files: run.files };
    },
    onChange: (on) => {
      void vscode.commands.executeCommand("setContext", "dotnetImpact.liveTesting", on);
      updateStatus(on ? "live testing on" : "live testing paused");
      output.appendLine(
        on
          ? "live testing: ON — changes made while paused run now; saves run affected tests"
          : "live testing: PAUSED — in-flight run cancelled; changes wait for resume"
      );
    },
    debounceMs: () => vscode.workspace.getConfiguration("dotnetImpact").get<number>("debounceMs", 1500),
  });
  void vscode.commands.executeCommand("setContext", "dotnetImpact.liveTesting", true);
  context.subscriptions.push({ dispose: () => liveTesting?.dispose() });

  controller = vscode.tests.createTestController("dotnetImpact", "Impact (affected tests)");
  context.subscriptions.push(controller, statusBar, output);

  locations = locateCacheFor(repoRoot);
  populateTreeFromCache();
  // Discover first (the run needs the tree); the framework listing confirms
  // last, and the opt-in warm-up after it: both yield to any run.
  void eagerDiscover()
    .then(runStartupChanges)
    .then(() => kickConfirm())
    .then(startWarmUp);
  context.subscriptions.push({ dispose: () => clearTimeout(idleTimer) });

  // When C# Dev Kit is present it registers its own test controller over the
  // same projects; staying a default profile there would make the Testing
  // view's Run All execute every test twice. Non-default keeps Impact's tree
  // runnable explicitly while Dev Kit owns Run All.
  const devKitPresent = !!vscode.extensions.getExtension("ms-dotnettools.csdevkit");
  // No supportsContinuousRun: the Impact eye above is the live-testing switch.
  controller.createRunProfile(
    "Affected tests",
    vscode.TestRunProfileKind.Run,
    (request, token) => runHandler(request, token),
    !devKitPresent
  );

  // Explicit "run with coverage" (the button Dev Kit users lose): collector
  // run feeding VS Code's native coverage view. Never the default profile —
  // coverage is an ask, not the save loop.
  const coverageProfile = controller.createRunProfile(
    "Coverage",
    vscode.TestRunProfileKind.Coverage,
    (request, token) => coverageRunHandler(request, token),
    false
  );
  coverageProfile.loadDetailedCoverage = async (run, fileCoverage) =>
    coverageDetails.get(run)?.get(fileCoverage.uri.toString()) ?? [];

  context.subscriptions.push(
    vscode.commands.registerCommand("dotnetImpact.buildMap", () => buildMapWithProgress()),
    vscode.commands.registerCommand("dotnetImpact.runAffected", () => runAffectedNow()),
    vscode.commands.registerCommand("dotnetImpact.showStatus", () => {
      output.show();
      output.appendLine(`impact map: ${runner!.map.classCount} test classes mapped`);
      output.appendLine(`discovered: ${classOwners.size} test classes`);
    }),
    vscode.commands.registerCommand("dotnetImpact.pauseLiveTesting", () => liveTesting?.pause()),
    vscode.commands.registerCommand("dotnetImpact.resumeLiveTesting", () => liveTesting?.resume()),
    vscode.commands.registerCommand("dotnetImpact.toggleLiveTesting", () => liveTesting?.toggle())
  );
  // Cache ownership, daily background prune, cache commands (cacheCommands.ts).
  registerCacheFeatures(context, {
    repoRoot,
    output,
    stopHelpers: () => {
      liveTesting?.pause();
      deactivate();
    },
  });

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      // The decision the file watcher below and the agent hooks share
      // (editKinds.ts shouldRunFor): C#, MSBuild and solution files under a
      // .NET project or solution, any other file a project contains or links
      // (data, content, resources); never build output, documentation or
      // content in dot directories. Settings and other non-file documents never run.
      if (doc.uri.scheme !== "file" || !shouldRunFor(doc.uri.fsPath, editFilterDeps)) return;
      // Recorded unconditionally: the save's own watcher echo must never
      // masquerade as an external change, paused or not.
      externalBatcher?.noteSave(doc.uri.fsPath);
      liveTesting?.noteSave(doc.uri.fsPath);
    })
  );

  // External changes (#10): git checkout/pull/revert, scripts, other editors
  // land on disk without a save. Batched under a longer rolling debounce so
  // one git operation becomes one run; the save path above always wins for
  // files the user is editing here.
  externalBatcher = new ExternalChangeBatcher({
    debounceMs: () =>
      vscode.workspace.getConfiguration("dotnetImpact").get<number>("externalDebounceMs", 1000),
    // Watcher echoes of saves land well within a couple of seconds; scale
    // with the configured window but never dip below it.
    saveDedupMs: () =>
      Math.max(
        3000,
        2 * vscode.workspace.getConfiguration("dotnetImpact").get<number>("externalDebounceMs", 1000)
      ),
    filterDeps: editFilterDeps,
    isDirtyInEditor: (abs) =>
      vscode.workspace.textDocuments.some((d) => d.uri.fsPath === abs && d.isDirty),
    onBatch: (files) => {
      output.appendLine(
        `external change: ${files.length} file(s) — ${
          liveTesting?.on ? "running affected" : "queued until live testing resumes"
        }`
      );
      liveTesting?.noteChanged(files);
    },
  });
  // Every kind the decision can accept; build output (bin/obj, rewritten by
  // every build), node_modules and .git events match the glob too and are
  // dropped by noteChange before anything is queued.
  const fsWatcher = vscode.workspace.createFileSystemWatcher(EDIT_WATCH_GLOB);
  const onFsEvent = (uri: vscode.Uri) => {
    if (!vscode.workspace.getConfiguration("dotnetImpact").get<boolean>("watchExternalChanges", true))
      return;
    externalBatcher?.noteChange(uri.fsPath);
  };
  fsWatcher.onDidChange(onFsEvent);
  fsWatcher.onDidCreate(onFsEvent);
  fsWatcher.onDidDelete(onFsEvent);
  context.subscriptions.push(fsWatcher, { dispose: () => externalBatcher?.dispose() });
}

/**
 * Lookups of the run decision, cached per directory for a few seconds: a
 * git checkout or a build fires thousands of watcher events from a few
 * directories. Short enough that a project file created a moment ago counts.
 */
const editFilterDeps: EditFilterDeps = cachedEditFilterDeps({}, 5000);

function updateStatus(text: string, spin = false): void {
  statusBar.text = `$(${spin ? "sync~spin" : "beaker"}) impact: ${text}`;
}

// ---------- build diagnostics ----------

/**
 * Apply a runner DiagnosticsEvent to the editor: `set` replaces everything
 * this project last reported (errors always, warnings per the
 * surfaceBuildWarnings setting — "auto" defers to the C# extension's live
 * language-server warnings when it's installed), `clear` retires it. Files
 * outside the workspace root (SDK targets, generated sources) are dropped.
 */
function warningsEnabled(): boolean {
  const mode = vscode.workspace
    .getConfiguration("dotnetImpact")
    .get<string>("surfaceBuildWarnings", "auto");
  if (mode === "on") return true;
  if (mode === "off") return false;
  return !vscode.extensions.getExtension("ms-dotnettools.csharp");
}

function applyDiagnostics(e: DiagnosticsEvent): void {
  if (!buildDiags || !runner) return;
  for (const u of ownedDiags.get(e.projectRel) ?? []) buildDiags.delete(vscode.Uri.parse(u));
  ownedDiags.delete(e.projectRel);
  buildErrorCounts.delete(e.projectRel);
  if (e.kind === "clear") return;

  const showWarnings = warningsEnabled();
  const byFile = new Map<string, vscode.Diagnostic[]>();
  let errors = 0;
  for (const d of e.diagnostics) {
    if (d.severity === "warning" && !showWarnings) continue;
    const rel = path.relative(runner.repoRoot, d.file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue; // outside the workspace
    if (d.severity === "error") errors++;
    const diag = new vscode.Diagnostic(
      new vscode.Range(d.startLine, d.startCol, d.endLine ?? d.startLine, d.endCol ?? d.startCol + 1),
      d.message,
      d.severity === "error" ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning
    );
    diag.code = d.code;
    diag.source = "impact";
    if (!byFile.has(d.file)) byFile.set(d.file, []);
    byFile.get(d.file)!.push(diag);
  }
  const owned = new Set<string>();
  for (const [file, list] of byFile) {
    const uri = vscode.Uri.file(file);
    buildDiags.set(uri, list);
    owned.add(uri.toString());
  }
  ownedDiags.set(e.projectRel, owned);
  buildErrorCounts.set(e.projectRel, errors);
}

/** Currently surfaced build errors across all projects. */
function totalBuildErrors(): number {
  let n = 0;
  for (const c of buildErrorCounts.values()) n += c;
  return n;
}

// ---------- tree population ----------

/** Per-project methods the tree currently shows (last discovery, patched by confirmations). */
let lastDiscovered: Record<string, string[]> = {};
/** Class/method source locations, persisted across sessions (core/locateCache). */
let locations: LocateCache | undefined;
/** Resolves once hot-patch/session setup has settled (immediately when disabled). */
let hotReady: Promise<void> = Promise.resolve();
/** Startup phase timings (ms), for the one-line summary in the output channel. */
const startupTimings: Record<string, number> = {};

/** Instant tree from the previous session's discovery, so the panel is never empty. */
function populateTreeFromCache(): void {
  const started = Date.now();
  const cached: Record<string, string[]> = {};
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(cacheDirFor(runner!.repoRoot), "discovery-cache.json"), "utf8")
    );
    if (raw?.version === 3) {
      for (const [rel, entry] of Object.entries<{ methods: string[] }>(raw?.projects ?? {})) {
        cached[rel] = entry.methods;
      }
    }
    // Older cache versions held classes only; the map still seeds class items
    // below, and eager discovery refills methods moments later.
  } catch {
    /* first session */
  }
  renderTree(cached);
  startupTimings.cachedTree = Date.now() - started;
}

/**
 * Run whatever changed while the extension wasn't running (#33) — another
 * editor, `git pull`, a branch switch. Without this the tree would keep
 * showing the previous session's verdicts until the user happened to save.
 * Gated on the same setting as the in-session external watcher (#10): both
 * answer "changes Impact didn't cause".
 */
async function runStartupChanges(): Promise<void> {
  if (!runner) return;
  const cfg = vscode.workspace.getConfiguration("dotnetImpact");
  if (!cfg.get<boolean>("watchExternalChanges", true)) return;
  try {
    // Only what a save or a watcher event would run for (the startup digest
    // also covers txt/md/sql/yaml fixtures).
    const changed = startupTriggers(runner.repoRoot, runner.sourceChangesSinceLastSession(), editFilterDeps);
    if (changed.length === 0) return;
    output.appendLine(
      `startup: ${changed.length} source file(s) changed while closed — running affected tests`
    );
    await executeRun(new vscode.TestRunRequest(), changed);
  } catch (e) {
    output.appendLine(`startup change check failed: ${String(e)}`);
  }
}

let warmAbort: AbortController | undefined;
let idleTimer: NodeJS.Timeout | undefined;

/**
 * Opt-in (dotnetImpact.warmStart): ready testhosts and hot-patch baselines
 * before the first save. Background work in every respect — it queues behind
 * whatever run is already in flight, and any run that arrives aborts it
 * (executeRun), so a save never waits for more than the one step in progress.
 * Off by default: warm hosts cost resident memory from the moment the window
 * opens, whether or not a test ever runs.
 */
async function startWarmUp(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration("dotnetImpact");
  if (!runner || !cfg.get<boolean>("warmStart", false)) return;
  await hotReady.catch(() => undefined);
  if (!runner.sessions || !runner.hotpatch || activeRun) return;
  const abort = new AbortController();
  warmAbort = abort;
  const prev = runChain;
  runChain = (async () => {
    await prev.catch(() => undefined);
    if (abort.signal.aborted) return;
    // It may build (projects behind their sources): same lock as a run.
    const release = await waitForShadowLock(runner!.repoRoot, { signal: abort.signal, waitMs: 10_000 });
    if (!release) return;
    try {
      await runner!.warmStart({ maxHosts: cfg.get<number>("warmStartMaxHosts", 2), signal: abort.signal });
      armIdleRelease();
    } catch (e) {
      output.appendLine(`warm start failed: ${String(e)}`);
    } finally {
      release();
    }
  })();
  await runChain;
}

/**
 * Warm processes are only worth their memory while tests are being run:
 * after dotnetImpact.idleReleaseMinutes without a run, hand it all back
 * (session helper, vstest.console, testhosts, delta service + baselines,
 * warm-coverage fleet). The next save starts cold, exactly like the first
 * save of a session.
 */
function armIdleRelease(): void {
  clearTimeout(idleTimer);
  const minutes = vscode.workspace.getConfiguration("dotnetImpact").get<number>("idleReleaseMinutes", 30);
  if (!(minutes > 0)) return;
  idleTimer = setTimeout(() => {
    if (!runner || activeRun || refreshing || mapBuilding) return armIdleRelease();
    runner.releaseWarmProcesses();
    (runner.coverageWarm as WarmCoverage | null)?.dispose?.();
    output.appendLine(`idle for ${minutes} min — warm test processes released; the next run starts cold`);
  }, minutes * 60_000);
}

/**
 * Startup, staged: the tree is already on screen from the cache; this syncs
 * the shadow, re-lists the test projects whose sources changed (from build
 * metadata — the framework's own listing confirms in the background, see
 * kickConfirm), and patches the tree in place. Each stage shows in the status
 * bar and the whole thing leaves one `startup:` timing line in the output.
 */
async function eagerDiscover(): Promise<void> {
  if (!runner || !controller) return;
  const started = Date.now();
  try {
    // A build during discovery should leave hot-patch baselines behind, so
    // the first save can use them: let the patcher attach first.
    updateStatus("starting…", true);
    await hotReady;
    startupTimings.sessions = Date.now() - started;
    const fast = vscode.workspace.getConfiguration("dotnetImpact").get<boolean>("fastDiscovery", true);
    let relisted = 0;
    // Background work: don't camp on the lock if a CLI hook holds it — the
    // tree stays on its cache and discovery re-runs on the next trigger.
    const discovered = await withShadowLock(runner.repoRoot, { waitMs: 120_000 }, async () => {
      updateStatus("syncing shadow worktree…", true);
      let mark = Date.now();
      await runner!.prepare();
      startupTimings.prepare = Date.now() - mark;
      updateStatus("checking test projects…", true);
      mark = Date.now();
      const found = await runner!.discoverAll({
        fast,
        parallel: discoveryParallel(),
        onPhase: (m) => {
          const changed = /^discovering tests in (\d+)\//.exec(m);
          if (changed) relisted = Number(changed[1]);
          updateStatus(m, true);
        },
      });
      startupTimings.discover = Date.now() - mark;
      return found;
    }).then((r) => r?.value);
    if (!discovered) {
      updateStatus("shadow busy (another impact process); discovery skipped");
      return;
    }
    let mark = Date.now();
    renderTree(discovered);
    startupTimings.tree = Date.now() - mark;
    const methodCount = Object.values(discovered).reduce((n, m) => n + m.length, 0);
    const projectCount = Object.keys(discovered).length;
    updateStatus(`${methodCount} tests in ${classOwners.size} classes`);

    // Auto-build the map for any classes it doesn't cover yet.
    const cfg = vscode.workspace.getConfiguration("dotnetImpact");
    const unmapped = runner.unmappedClasses(discovered);
    const t = startupTimings;
    output.appendLine(
      `startup: ready in ${Date.now() - started}ms — ` +
        `cached-tree=${t.cachedTree ?? 0}ms sessions=${t.sessions}ms prepare=${t.prepare}ms ` +
        `discover=${t.discover}ms (${relisted}/${projectCount} projects re-listed` +
        `${relisted > 0 ? (fast ? ", from build metadata" : ", by the test framework") : ""}) ` +
        `tree=${t.tree}ms; ${methodCount} tests, ${classOwners.size} classes, ${unmapped.length} unmapped`
    );
    if (cfg.get<boolean>("autoBuildMap", true) && unmapped.length > 0) {
      output.appendLine(`auto-building impact map for ${unmapped.length} unmapped test classes`);
      // Pass this discovery along so pruning sees vstest's class naming too.
      void buildMapWithProgress(vscode.ProgressLocation.Window, discovered).then(() => kickConfirm());
    }
  } catch (e) {
    updateStatus("discovery error");
    output.appendLine(String(e));
  }
}

let confirming = false;
let confirmAbort: AbortController | undefined;

/**
 * Second half of fast discovery, in the background: have the test framework
 * list every project whose tree came from build metadata, and reconcile. A
 * run preempts it (the rows stay unconfirmed and the next kick retries);
 * differences are logged and patched into the tree.
 */
async function kickConfirm(): Promise<void> {
  if (!runner || confirming || mapBuilding || activeRun) return;
  if (!runner.hasUnconfirmedDiscovery()) return;
  confirming = true;
  const abort = (confirmAbort = new AbortController());
  const before = statusBar.text;
  try {
    const locked = await withShadowLock(runner.repoRoot, { signal: abort.signal, waitMs: 10_000 }, async () => {
      await runner!.prepare();
      return runner!.confirmDiscovery({
        parallel: discoveryParallel(),
        signal: abort.signal,
        onPhase: (m) => updateStatus(m, true),
      });
    });
    const res = locked?.value;
    if (res) {
      const differing = Object.keys(res.differences).length;
      if (differing > 0) {
        renderTree({ ...lastDiscovered, ...res.methods });
        output.appendLine(
          `discovery: test framework listing corrected ${differing} project(s); tree updated`
        );
      }
      const methodCount = Object.values(lastDiscovered).reduce((n, m) => n + m.length, 0);
      updateStatus(`${methodCount} tests in ${classOwners.size} classes`);
    } else if (statusBar.text !== before) {
      statusBar.text = before;
    }
  } catch (e) {
    output.appendLine(`discovery confirmation error: ${String(e)}`);
  } finally {
    confirming = false;
  }
}

/**
 * Bring the Test Explorer in line with `discovered`, in place: items that are
 * still there keep their identity (and with it their last result, expansion
 * and selection); only what appeared, moved to another file, or vanished is
 * touched. The panel is never blanked while discovery runs. Discovery lists
 * full method FQNs, so every class's dropdown is populated up front — no run
 * needed to see the methods.
 */
function renderTree(discovered: Record<string, string[]>): void {
  if (!runner || !controller) return;
  const ctl = controller;
  lastDiscovered = discovered;
  const model = buildTreeModel(runner, discovered, locations);
  locations?.save();

  /** Make `coll` hold exactly `nodes`; returns each node's item. */
  const sync = <T extends { id: string; label: string }>(
    coll: vscode.TestItemCollection,
    nodes: T[],
    fileOf: (n: T) => string | undefined,
    lineOf: (n: T) => number | undefined
  ): vscode.TestItem[] => {
    const wanted = new Set(nodes.map((n) => n.id));
    const gone: string[] = [];
    coll.forEach((item) => {
      if (!wanted.has(item.id)) gone.push(item.id);
    });
    for (const id of gone) coll.delete(id);
    return nodes.map((n) => {
      const file = fileOf(n);
      let item = coll.get(n.id);
      // A TestItem's uri is fixed at creation: a class that moved files is a new item.
      if (item && item.uri?.fsPath !== file) {
        coll.delete(n.id);
        item = undefined;
      }
      if (!item) {
        item = ctl.createTestItem(n.id, n.label, file ? vscode.Uri.file(file) : undefined);
        coll.add(item);
      } else if (item.label !== n.label) {
        item.label = n.label;
      }
      const line = lineOf(n);
      const range = line !== undefined ? new vscode.Range(line, 0, line, 0) : undefined;
      if (item.range?.start.line !== range?.start.line) item.range = range;
      return item;
    });
  };

  classOwners.clear();
  classLocations.clear();
  const projectItems = sync(
    ctl.items,
    model.projects,
    (p) => p.id,
    () => undefined
  );
  model.projects.forEach((project, pi) => {
    const classItems = sync(
      projectItems[pi].children,
      project.classes,
      (c) => c.file,
      (c) => c.line
    );
    project.classes.forEach((cls, ci) => {
      classOwners.set(cls.id, project.rel);
      if (cls.file !== undefined && cls.line !== undefined) {
        classLocations.set(cls.id, { file: cls.file, line: cls.line });
      }
      classItems[ci].canResolveChildren = false; // children are added eagerly
      sync(
        classItems[ci].children,
        cls.methods,
        () => cls.file,
        (m) => m.line
      );
    });
  });

  // Forget results for methods that just left the tree, or replay re-reports
  // deleted tests at their last state after every subset run (#17).
  pruneKnownResults(knownResults, new Set(Object.values(discovered).flat()));
}

// ---------- running ----------

async function runHandler(
  request: vscode.TestRunRequest,
  token: vscode.CancellationToken
): Promise<void> {
  if (!runner || !controller) return;
  await executeRun(request, undefined, token);
}

/** Per-run line coverage details, served lazily via loadDetailedCoverage. */
const coverageDetails = new WeakMap<vscode.TestRun, Map<string, vscode.StatementCoverage[]>>();

/**
 * Last known result per method item, so a subset run can report the rest of
 * the suite at its previous state — the Testing view's counter then reads
 * "3/all" while running and settles back at "all/all" instead of "3/3".
 */
const knownResults = new Map<string, KnownResult>();

/** The in-flight run, so a newer save can supersede it. */
let activeRun: { ctrl: AbortController; files: string[] | undefined } | undefined;
/**
 * Files of a save run that an explicit run (tree, coverage) superseded. An
 * explicit run carries no files, so nothing would ever run these saves'
 * tests: they are handed back to live testing once the explicit run is done.
 */
const orphanedSaves = new Set<string>();

/** Abort the in-flight run for a run that carries no files of its own; keep what it was running for. */
function supersedeForExplicitRun(): void {
  if (!activeRun) return;
  activeRun.ctrl.abort();
  for (const f of activeRun.files ?? []) orphanedSaves.add(f);
}

/** Idle again after an explicit run: the saves it pushed aside run now (or wait for resume when paused). */
function requeueOrphanedSaves(): void {
  if (activeRun || orphanedSaves.size === 0 || !liveTesting) return;
  const files = [...orphanedSaves];
  orphanedSaves.clear();
  liveTesting.noteChanged(files);
}

/** Serializes shadow access: runs execute one at a time, in order. */
let runChain: Promise<void> = Promise.resolve();
let refreshAbort: AbortController | undefined;
let refreshing = false;

/**
 * Run either explicitly requested test items, or the affected set for changed
 * files. `token` is the Testing view's cancel button for explicit runs.
 */
async function executeRun(
  request: vscode.TestRunRequest,
  changedFiles: string[] | undefined,
  token?: vscode.CancellationToken
): Promise<void> {
  if (!runner || !controller) return;

  // Preempt background work: pause map refresh, stop a startup warm-up,
  // supersede the in-flight run.
  refreshAbort?.abort();
  confirmAbort?.abort();
  warmAbort?.abort();
  clearTimeout(idleTimer);
  if (changedFiles) {
    if (activeRun) {
      activeRun.ctrl.abort();
      // Carry the superseded run's files into this one so its tests still run.
      if (activeRun.files) changedFiles = [...new Set([...activeRun.files, ...changedFiles])];
    }
    if (orphanedSaves.size > 0) {
      changedFiles = [...new Set([...orphanedSaves, ...changedFiles])];
      orphanedSaves.clear();
    }
  } else {
    supersedeForExplicitRun();
  }
  const ctrl = new AbortController();
  token?.onCancellationRequested(() => ctrl.abort());
  const mine = { ctrl, files: changedFiles };
  activeRun = mine;

  const prev = runChain;
  runChain = (async () => {
    await prev.catch(() => undefined);
    if (ctrl.signal.aborted) return; // superseded while queued
    await doRun(request, changedFiles, ctrl.signal);
  })();
  await runChain;
  if (activeRun === mine) activeRun = undefined;
  // Idle again: resume confirming metadata-listed projects, if any are left.
  if (!activeRun) void kickConfirm();
  armIdleRelease();
  requeueOrphanedSaves();
}

async function doRun(
  request: vscode.TestRunRequest,
  changedFiles: string[] | undefined,
  signal: AbortSignal
): Promise<void> {
  const run = controller!.createTestRun(request);
  updateStatus("running…", true);
  // Cross-process guard (#8): a CLI hook invocation mutating the shadow
  // (lint-staged, pre-commit) must not interleave with this run. The wait is
  // abortable — a newer save supersedes a run still queued on the lock.
  const releaseLock = await waitForShadowLock(runner!.repoRoot, { signal });
  if (!releaseLock) {
    updateStatus("superseded");
    run.end();
    return;
  }
  try {
    // Another process (impact serve, a CLI run, build-map) had the shadow
    // since our last acquisition: it may have rebuilt the dlls under our warm
    // testhosts and hot-patch baselines. Drop them, as the daemon does; this
    // run then builds what is behind and starts fresh hosts.
    const foreign = foreignShadow?.check();
    if (foreign) {
      output.appendLine(`${foreign} — warm test processes released; this run builds`);
      runner!.releaseWarmProcesses();
    }
    // prepare() re-mirrors the real repo's uncommitted state every time, so a
    // run cancelled mid-build (pause, newer save) needs no special recovery.
    await runner!.prepare();
    let affected: AffectedSet;
    if (changedFiles) {
      affected = runner!.computeAffected(changedFiles);
    } else if (request.include && request.include.length > 0) {
      affected = affectedFromSelection(request.include);
    } else {
      // Top-level "Run Tests" with nothing selected: the whole suite, like any
      // other test extension. Affected selection lives on save-triggered runs
      // and the "Run affected tests now" command.
      affected = {
        classes: [],
        fallbackProjects: testProjects(runner!.projectGraph()),
        changedFiles: [],
      };
    }
    affected.classOwners = Object.fromEntries(classOwners);

    if (affected.classes.length === 0 && affected.fallbackProjects.length === 0) {
      run.appendOutput("no tests affected\r\n");
      updateStatus("no tests affected");
      return;
    }

    markRunning(run, affected);
    const subset = affected.classes.length > 0;
    const reported = new Set<string>();
    // Stream results into Test Explorer as each test invocation finishes
    // (failure-first pass lands red results in the first seconds).
    const result = await runner!.runAffected(affected, signal, (partial) =>
      reportOutcomes(run, partial, reported)
    );
    if (result.cancelled) {
      updateStatus("superseded");
    } else {
      const unresolved = settleUnresolved(run, affected, result.outcomes, result.gaps);
      // Settle the counter at all/all: everything not run reports its last
      // state. Never for tests this run selected but got no result for: a
      // replayed earlier pass would paint them green unverified.
      if (subset && unresolved.replay) replayKnownSuite(run, new Set([...reported, ...unresolved.skipMethods]));
      const failing = result.outcomes.filter((o) => !o.passed && !o.skipped).length;
      updateStatus(
        failing > 0
          ? `✗ ${failing} failing`
          : unresolved.status
            ? unresolved.status
            : result.ok
              ? `✓ ${result.outcomes.length} tests (${affected.classes.length} classes)`
              : // Not-ok with zero red tests means the build itself broke —
                // "0 failing" would read as green.
                `✗ build failed (${totalBuildErrors()} errors)`
      );
      // Live map refresh: re-collect coverage for what just ran, in the background.
      const cfg = vscode.workspace.getConfiguration("dotnetImpact");
      if (cfg.get<boolean>("liveMapRefresh", true)) {
        runner!.queueRefreshFromOutcomes(result.outcomes, Object.fromEntries(classOwners));
        void kickRefresh();
      }
    }
    output.appendLine(result.output);
  } catch (e) {
    updateStatus("error");
    output.appendLine(String(e));
  } finally {
    // This session has now seen the tree as it stands; without re-baselining,
    // edits tested here would look like out-of-session changes next startup
    // (#33). A cancelled run saw nothing: its edits stay "unseen", so a pause
    // followed by a window close still runs them at the next startup.
    if (!signal.aborted) runner?.recordSourceDigest();
    releaseLock();
    run.end();
  }
}

/** Coverage profile entry: serialized on the same run chain as normal runs. */
async function coverageRunHandler(
  request: vscode.TestRunRequest,
  token: vscode.CancellationToken
): Promise<void> {
  if (!runner || !controller) return;
  refreshAbort?.abort();
  confirmAbort?.abort();
  warmAbort?.abort();
  clearTimeout(idleTimer);
  supersedeForExplicitRun();
  const ctrl = new AbortController();
  token.onCancellationRequested(() => ctrl.abort());
  const mine = { ctrl, files: undefined as string[] | undefined };
  activeRun = mine;
  const prev = runChain;
  runChain = (async () => {
    await prev.catch(() => undefined);
    if (ctrl.signal.aborted) return;
    await doCoverageRun(request, ctrl.signal);
  })();
  await runChain;
  if (activeRun === mine) activeRun = undefined;
  // Idle again: resume confirming metadata-listed projects, if any are left.
  if (!activeRun) void kickConfirm();
  armIdleRelease();
  requeueOrphanedSaves();
}

async function doCoverageRun(request: vscode.TestRunRequest, signal: AbortSignal): Promise<void> {
  const run = controller!.createTestRun(request);
  updateStatus("coverage run…", true);
  const releaseLock = await waitForShadowLock(runner!.repoRoot, { signal });
  if (!releaseLock) {
    updateStatus("superseded");
    run.end();
    return;
  }
  try {
    await runner!.prepare();
    const affected: AffectedSet =
      request.include && request.include.length > 0
        ? affectedFromSelection(request.include)
        : { classes: [], fallbackProjects: testProjects(runner!.projectGraph()), changedFiles: [] };
    affected.classOwners = Object.fromEntries(classOwners);
    if (affected.classes.length === 0 && affected.fallbackProjects.length === 0) {
      run.appendOutput("no tests selected\r\n");
      return;
    }

    markRunning(run, affected);
    const subset = affected.classes.length > 0;
    const reported = new Set<string>();
    const result = await runner!.runCoverage(affected, signal, (partial) =>
      reportOutcomes(run, partial, reported)
    );
    if (result.cancelled) {
      updateStatus("superseded");
    } else {
      const details = new Map<string, vscode.StatementCoverage[]>();
      for (const [file, lines] of result.coverage) {
        if (path.isAbsolute(file)) continue; // generated/SDK sources outside the repo
        const uri = vscode.Uri.file(path.join(runner!.repoRoot, file));
        const statements = [...lines.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([line, hits]) => new vscode.StatementCoverage(hits, new vscode.Position(line - 1, 0)));
        details.set(uri.toString(), statements);
        run.addCoverage(vscode.FileCoverage.fromDetails(uri, statements));
      }
      coverageDetails.set(run, details);
      const unresolved = settleUnresolved(run, affected, result.outcomes, undefined);
      if (subset && unresolved.replay) replayKnownSuite(run, new Set([...reported, ...unresolved.skipMethods]));
      const failing = result.outcomes.filter((o) => !o.passed && !o.skipped).length;
      updateStatus(
        failing > 0
          ? `✗ ${failing} failing`
          : unresolved.status
            ? unresolved.status
            : result.ok
              ? `✓ ${result.outcomes.length} tests, coverage on ${details.size} files`
              : `✗ ${failing} failing`
      );
    }
    output.appendLine(result.output);
  } catch (e) {
    updateStatus("error");
    output.appendLine(String(e));
  } finally {
    // This session has now seen the tree as it stands; without re-baselining,
    // edits tested here would look like out-of-session changes next startup
    // (#33). A cancelled run saw nothing: its edits stay "unseen", so a pause
    // followed by a window close still runs them at the next startup.
    if (!signal.aborted) runner?.recordSourceDigest();
    releaseLock();
    run.end();
  }
}

/** Drain the map-refresh queue while the shadow is idle; runs preempt it. */
async function kickRefresh(): Promise<void> {
  if (!runner || refreshing || mapBuilding || runner.pendingRefresh.size === 0) return;
  refreshing = true;
  refreshAbort = new AbortController();
  try {
    // Opportunistic background work: skip outright when a CLI hook holds the
    // shadow — the queue survives and the next save's run re-kicks it. A held
    // lock here must also stay SHORT so hook invocations aren't starved;
    // refreshPending already yields between classes via its abort signal.
    const locked = await withShadowLock(
      runner.repoRoot,
      { signal: refreshAbort.signal, waitMs: 10_000 },
      () =>
        runner!.refreshPending({
          signal: refreshAbort!.signal,
          onProgress: (remaining, cls) =>
            updateStatus(`refreshing map (${remaining + 1} left): ${cls.split(".").pop()}`, true),
        })
    );
    if (locked && locked.value > 0 && !refreshAbort.signal.aborted) {
      updateStatus(`map: ${runner.map.classCount} classes (fresh)`);
    }
  } catch (e) {
    output.appendLine(`map refresh error: ${String(e)}`);
  } finally {
    refreshing = false;
  }
}

/** Map explicitly selected tree items (projects / classes / methods) to an AffectedSet. */
function affectedFromSelection(include: readonly vscode.TestItem[]): AffectedSet {
  const graph = runner!.projectGraph();
  const classes = new Set<string>();
  const projs = new Set<string>();
  for (const item of include) {
    if (item.id.endsWith(".csproj")) projs.add(item.id.toLowerCase());
    else if (classOwners.has(item.id)) classes.add(item.id);
    else if (item.parent && classOwners.has(item.parent.id)) classes.add(item.parent.id); // method item
  }
  return {
    classes: [...classes].sort(),
    fallbackProjects: testProjects(graph).filter((p) => projs.has(p.csproj.toLowerCase())),
    changedFiles: [],
  };
}

// ---------- result reporting ----------

/**
 * Mark everything this run will actually execute as queued+running, down to
 * the method leaves. Only items that are really running spin — the untouched
 * rest of the suite keeps its icons (see core/replay.ts for the v0.1.2
 * lesson). Items that end without a result are reset by run.end().
 */
/** Classes a run covers: the selected ones plus every known class of a project run in full. */
function classesOfRun(affected: AffectedSet): { selected: string[]; fallback: string[] } {
  const fallbackRels = new Set(
    affected.fallbackProjects.map((p) => toRepoRelative(runner!.repoRoot, p.csproj))
  );
  const selected = new Set(affected.classes);
  const fallback: string[] = [];
  for (const [cls, rel] of classOwners) if (fallbackRels.has(rel) && !selected.has(cls)) fallback.push(cls);
  return { selected: [...selected], fallback };
}

/**
 * Selected classes the run produced no result for (a hung test killed on the
 * test-run timeout, a test host that died, a class the map still names) are
 * marked errored instead of left to an earlier verdict, and the status bar
 * says the run is not verified. Classes of whole-project runs count only
 * when an invocation reported a gap: a project run normally speaks for
 * itself. `replay` is false when the run had gaps: then nothing is replayed.
 */
function settleUnresolved(
  run: vscode.TestRun,
  affected: AffectedSet,
  outcomes: TestOutcome[],
  gaps: RunGap[] | undefined
): { status?: string; skipMethods: string[]; replay: boolean } {
  const { selected, fallback } = classesOfRun(affected);
  const hasGaps = (gaps?.length ?? 0) > 0;
  const missing = classesWithoutResults([...selected, ...(hasGaps ? fallback : [])], outcomes);
  const timedOut = gaps?.find((g) => g.kind === "timeout");
  const why = timedOut?.detail ?? gaps?.[0]?.detail ?? "the test run returned no result for this class";
  const skipMethods: string[] = [];
  for (const cls of missing) {
    for (const [fqn, r] of knownResults) if (r.classFqn === cls) skipMethods.push(fqn);
    const item = findClassItem(cls);
    if (!item) continue;
    const msg = new vscode.TestMessage(`not verified: ${why}`);
    item.children.forEach((m) => run.errored(m, msg));
    run.errored(item, msg);
  }
  if (missing.length > 0) output.appendLine(`not verified: no results for ${missing.join(", ")} (${why})`);
  for (const g of gaps ?? []) output.appendLine(`not verified: ${g.detail}`);
  const status =
    missing.length > 0 || hasGaps
      ? `⚠ not verified: ${timedOut ? "test run timed out" : "no test results"}` +
        (missing.length > 0 ? ` (${missing.length} classes)` : "")
      : undefined;
  return { status, skipMethods, replay: !hasGaps };
}

function markRunning(run: vscode.TestRun, affected: AffectedSet): void {
  const { selected, fallback } = classesOfRun(affected);
  const classes = new Set([...selected, ...fallback]);
  for (const cls of classes) {
    const item = findClassItem(cls);
    if (!item) continue;
    run.enqueued(item);
    run.started(item);
    item.children.forEach((m) => {
      run.enqueued(m);
      run.started(m);
    });
  }
}

function findClassItem(cls: string): vscode.TestItem | undefined {
  let found: vscode.TestItem | undefined;
  controller!.items.forEach((proj) => {
    const c = proj.children.get(cls);
    if (c) found = c;
  });
  return found;
}

function reportOutcomes(run: vscode.TestRun, outcomes: TestOutcome[], reported?: Set<string>): void {
  // Group theory cases: "Ns.Class.Method(args)" collapses to one method item.
  const byMethod = new Map<string, TestOutcome[]>();
  for (const o of outcomes) {
    const key = o.method.replace(/\(.*\)$/s, "");
    if (!byMethod.has(key)) byMethod.set(key, []);
    byMethod.get(key)!.push(o);
  }

  const classResults = new Map<string, { passed: boolean; duration: number }>();
  for (const [methodFqn, results] of byMethod) {
    const cls = results[0].classFqn;
    const classItem = findClassItem(cls) ?? ensureClassItem(cls);
    if (!classItem) continue;

    const failed = results.filter((r) => !r.passed && !r.skipped);
    const duration = results.reduce((s, r) => s + (r.durationMs ?? 0), 0);
    const allSkipped = results.every((r) => r.skipped);
    if (allSkipped && methodFqn === cls) {
      // Class-level skip (no per-method data, e.g. "build failed" with an
      // empty discovery cache): grey the class and its known children rather
      // than inventing a phantom method item.
      run.skipped(classItem);
      classItem.children.forEach((m) => run.skipped(m));
      continue;
    }
    const methodItem = ensureMethodItem(classItem, cls, methodFqn);
    let message: string | undefined;
    if (allSkipped) {
      run.skipped(methodItem);
    } else if (failed.length === 0) {
      run.passed(methodItem, duration);
    } else {
      message = failed.map((f) => `${f.method}: ${f.message ?? "failed"}`).join("\n");
      const testMessage = new vscode.TestMessage(message);
      const loc = resolveFailureLocation(failed);
      if (loc) {
        // TRX line numbers are 1-based; anchoring at column 0 red-squiggles the assert line.
        testMessage.location = new vscode.Location(
          vscode.Uri.file(loc.file),
          new vscode.Position(loc.line - 1, 0)
        );
      }
      run.failed(methodItem, testMessage, duration);
    }
    reported?.add(methodFqn);
    knownResults.set(methodFqn, {
      classFqn: cls,
      passed: !allSkipped && failed.length === 0,
      skipped: allSkipped,
      duration,
      message,
    });

    const agg = classResults.get(cls) ?? { passed: true, duration: 0 };
    agg.passed = agg.passed && failed.length === 0;
    agg.duration += duration;
    classResults.set(cls, agg);
  }

  // Class rollup (VS Code also aggregates children, but explicit results keep
  // classes green/red even when method children were just created). The
  // verdict must distinguish all-skipped from passed: an explicit passed here
  // overrides VS Code's child aggregation, so calling it for a "build
  // failed" skip painted the class green over grey methods (v0.4.0 bug).
  const verdicts = classVerdicts(outcomes);
  for (const [cls, agg] of classResults) {
    const item = findClassItem(cls);
    if (!item) continue;
    const verdict = verdicts.get(cls);
    if (verdict === "passed") run.passed(item, agg.duration);
    else if (verdict === "skipped") run.skipped(item);
  }
}

/** First failing result whose stack trace resolves to a line inside the repo. */
function resolveFailureLocation(failed: TestOutcome[]): { file: string; line: number } | undefined {
  if (!runner) return undefined;
  // Tests execute in the shadow worktree, so stack frames carry shadow paths.
  const shadowDir = path.join(cacheDirFor(runner.repoRoot), "shadow");
  for (const f of failed) {
    if (!f.stackTrace) continue;
    const loc = failureLocation(f.stackTrace, runner.repoRoot, shadowDir);
    if (loc) return loc;
  }
  return undefined;
}

/** Settle the counter at "all/all" after a subset run; see core/replay.ts. */
function replayKnownSuite(run: vscode.TestRun, skip: Set<string>): void {
  for (const ev of replayEvents(knownResults, skip)) {
    const cls = knownResults.get(ev.methodFqn)!.classFqn;
    const item = findClassItem(cls)?.children.get(ev.methodFqn);
    if (!item) continue;
    if (ev.state === "skipped") run.skipped(item);
    else if (ev.state === "passed") run.passed(item, ev.duration);
    else run.failed(item, new vscode.TestMessage(ev.message ?? "failed"), ev.duration);
  }
}

function ensureClassItem(cls: string): vscode.TestItem | undefined {
  if (!runner || !controller) return undefined;
  const rel = classOwners.get(cls) ?? runner.map.entry(cls)?.csproj;
  const projAbs = rel ? path.join(runner.repoRoot, rel) : undefined;
  let projItem: vscode.TestItem | undefined;
  if (projAbs) {
    controller.items.forEach((i) => {
      if (i.id.toLowerCase() === projAbs.toLowerCase()) projItem = i;
    });
  }
  const item = controller.createTestItem(cls, cls.split(".").pop() ?? cls);
  if (projItem) (projItem as vscode.TestItem).children.add(item);
  else controller.items.add(item);
  return item;
}

function ensureMethodItem(
  classItem: vscode.TestItem,
  cls: string,
  methodFqn: string
): vscode.TestItem {
  const existing = classItem.children.get(methodFqn);
  if (existing) return existing;
  const methodName = methodFqn.slice(cls.length + 1) || methodFqn;
  const loc = classLocations.get(cls);
  let uri: vscode.Uri | undefined;
  let range: vscode.Range | undefined;
  if (loc) {
    uri = vscode.Uri.file(loc.file);
    const line = locateMethod(loc.file, methodName);
    if (line !== undefined) range = new vscode.Range(line, 0, line, 0);
  }
  const item = controller!.createTestItem(methodFqn, methodName, uri);
  if (range) item.range = range;
  classItem.children.add(item);
  return item;
}

// ---------- commands ----------

async function runAffectedNow(): Promise<void> {
  if (!runner) return;
  await executeRun(new vscode.TestRunRequest(), await runner.changedFiles());
}

let mapBuilding = false;

/** Width for parallel test discovery; each --list-tests run costs roughly a core. */
function discoveryParallel(): number {
  const configured = vscode.workspace
    .getConfiguration("dotnetImpact")
    .get<number>("maxParallelCoverageRuns", 0);
  return configured > 0 ? configured : Math.max(1, Math.min(12, os.cpus().length - 2));
}

async function buildMapWithProgress(
  location: vscode.ProgressLocation = vscode.ProgressLocation.Notification,
  discovered?: Record<string, string[]>
): Promise<void> {
  if (!runner || mapBuilding) return;
  mapBuilding = true;
  mapBuildCancelled = false;
  try {
    await vscode.window.withProgress(
      {
        location,
        title: "Impact: building impact map",
        cancellable: location === vscode.ProgressLocation.Notification,
      },
      async (progress, token) => {
        token.onCancellationRequested(() => (mapBuildCancelled = true));
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        // Long-running by nature; a concurrent CLI hook will skip against a
        // held lock (its 10s wait, exit 0), which is the documented tradeoff.
        const releaseLock = await waitForShadowLock(runner!.repoRoot, { signal: abort.signal });
        if (!releaseLock) return;
        try {
        await runner!.prepare();
        discovered ??= await runner!.discoverAll({
          parallel: discoveryParallel(),
          onPhase: (message) => {
            progress.report({ message });
            updateStatus(message, true);
          },
        });
        const res = await runner!.buildMap({
          discovered,
          shouldCancel: () => mapBuildCancelled,
          onPhase: (message) => {
            progress.report({ message });
            updateStatus(`map: ${message}`, true);
          },
          onProgress: (done, total, current) => {
            const pct = Math.round((done / Math.max(total, 1)) * 100);
            const cls = current.split(".").pop() ?? current;
            progress.report({
              message: `${pct}% — ${done + 1}/${total} ${cls}`,
              increment: 100 / Math.max(total, 1),
            });
            updateStatus(`map: ${pct}% (${done + 1}/${total})`, true);
          },
        });
        updateStatus(`map: ${runner!.map.classCount} classes`);
        if (res.failed.length > 0) {
          output.appendLine(`map build finished with ${res.failed.length} failures:`);
          for (const f of res.failed) output.appendLine(`  ${f}`);
        }
        } finally {
          releaseLock();
        }
      }
    );
  } finally {
    mapBuilding = false;
  }
}

export function deactivate(): void {
  warmAbort?.abort();
  clearTimeout(idleTimer);
  runner?.sessions?.dispose(true); // shadow worktree itself persists intentionally
  runner?.mtpSessions?.dispose();
  runner?.hotpatch?.dispose();
  runner?.staticMapper?.dispose(); // resident static-map helper (H12)
  (runner?.coverageWarm as WarmCoverage | null)?.dispose?.();
}

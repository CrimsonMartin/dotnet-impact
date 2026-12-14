import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { BuildDiagnostic, mapShadowToRepo, parseMsbuildOutput } from "./buildDiagnostics";
import { isCodeName } from "./inputs";
import { matchesItem } from "./items";
import {
  buildRunsettings,
  collectClassCoverage,
  COLLECTOR_COVERLET,
  COLLECTOR_MS,
  findCoberturaFiles,
  noteWorkingCollector,
  parseCoberturaLineHits,
  preferredCollector,
} from "./coverage";
import {
  classesRecord,
  classOf,
  diffListings,
  DiscoveryCache,
  DiscoveryConfirmation,
  discoverTests,
  MetadataLister,
  outermostClass,
  parseListedTests,
} from "./discover";
import { mtpListTests, mtpOutcomes, mtpRun, parseMtpRunOutput } from "./mtp";
import { captureEnv, dotnetTestEnvArgs, ensureCaptureHook, fileCaptureOn, ingestCapture, IngestProject, sweepCapture, captureDirFor } from "./capture";
import { canonClass, captureStatus, completeness, FileEdges, narrowFor, NarrowResult, ProjectContext } from "./fileEdges";
import {
  affectedTestProjects,
  buildProjectGraph,
  dependentTestProjects,
  ProjectGraph,
  ProjectInfo,
  projectFingerprints,
  projectForFile,
  projectStamp,
  projectsUsingBuildFile,
  projectsForInput,
  InputFileReason,
  fallbackDetail,
  writeItemIndex,
  stampNewestMs,
  testProjects,
} from "./projects";
import { ImpactMap } from "./map";
import { LearnedBindings, learnedSelection, selectLearningTargets } from "./bindings";
import { collectCsFiles, parseRegistrations, resolveSeeds } from "./registrations";
import { findBuiltDll, findBuiltDlls, StaticMapper } from "./staticmap";
import { classesWithoutResults, parseTrx, TestOutcome } from "./trx";
import {
  cacheDirFor,
  classFilter,
  exec,
  formatSeconds,
  git,
  parseStatusZ,
  replaceFileCopy,
  testRunTimeoutMs,
  toRepoRelative,
} from "./util";
import type { SessionRunner } from "./vstestSession";
import {
  recentRuns,
  recordBaselineDll,
  recordRecentRuns,
  referenceClosure,
  reusableBuild,
  warmOrder,
  WarmStartResult,
} from "./warm";
import { ensureShadow, Shadow, syncOverlay } from "./worktree";
import { SeedReport, seedDisabledByEnv, seedFromSibling, sweepOrphanSiblings } from "./siblings";

export { parseTrx } from "./trx";
export type { TestOutcome } from "./trx";

/**
 * Fingerprinted files a NuGet restore reads (repo-relative): project and
 * MSBuild files (PackageReference, PackageVersion in Directory.Packages.props),
 * msbuild switches, SDK and package source settings, lock files.
 */
const RESTORE_INPUT_RE = /(\.(csproj|fsproj|vbproj|props|targets|rsp)|(^|\/)(global\.json|nuget\.config|packages\.lock\.json))$/i;

/**
 * Build-diagnostics stream for the host: `set` replaces a project's
 * diagnostics (file paths already mapped back to the real repo), `clear`
 * retires them after that project builds clean again.
 */
export type DiagnosticsEvent =
  | { kind: "set"; projectRel: string; diagnostics: BuildDiagnostic[] }
  | { kind: "clear"; projectRel: string };

export interface RunResult {
  ok: boolean;
  /** The run was aborted (superseded by a newer save); results are partial. */
  cancelled: boolean;
  ranClasses: string[];
  fallbackProjects: string[];
  outcomes: TestOutcome[];
  output: string;
  /**
   * Test invocations that ended without a complete result: killed on the
   * test-run timeout, or finished "successfully" without reporting any
   * result. Selected classes with no outcome at all are not listed here;
   * classesWithoutResults (trx.ts) finds those from `outcomes`.
   */
  gaps?: RunGap[];
}

/** One test invocation whose results are missing or incomplete. */
export interface RunGap {
  kind: "timeout" | "no-results";
  /** The project (repo-relative csproj) or test dll the invocation ran. */
  target: string;
  /** Human sentence: which limit, how long, what was killed. */
  detail: string;
}

/** Keep only files in the repo tree; drop SDK absolute paths and generated code. */
function repoTreeFiles(files: string[]): string[] {
  return files.filter((f) => !path.isAbsolute(f) && !/(^|\/)(obj|bin)\//i.test(f));
}

export interface AffectedSet {
  classes: string[];
  /** Projects to run in full because changed files aren't in the map yet. */
  fallbackProjects: ProjectInfo[];
  changedFiles: string[];
  /** Owning test project (repo-relative csproj) for classes not yet in the map. */
  classOwners?: Record<string, string>;
  /**
   * Changed shared MSBuild inputs (repo-relative: Directory.Build.props,
   * Directory.Packages.props, global.json, an imported .props, ...) that
   * put projects into fallbackProjects (projects.ts projectsUsingBuildFile).
   * Absent when there are none.
   */
  buildFiles?: string[];
  /**
   * Changed non-code project inputs (data files, content, resources; any
   * extension) that put test projects into fallbackProjects, with those
   * projects (projects.ts projectsForInput). Absent when there are none.
   */
  inputFiles?: InputFileReason[];
}

/**
 * A changed file and the projects it is an input of: the step between "which
 * projects does this file affect" and "which tests run". Today every
 * dependent test project of those projects runs in full; a narrower step
 * (the test classes seen opening the file) would replace that per file.
 */
interface InputSelection {
  /** Repo-relative path. */
  file: string;
  projects: ProjectInfo[];
}


export class Runner {
  readonly map: ImpactMap;
  /** Learned binding edges (self-tuning map, #31): per-repo, mined in live refresh. */
  readonly bindings: LearnedBindings;
  /**
   * Apply learned bindings to selection (#31). On by default: edges only ADD
   * files to static closures (over-selection), never remove. The extension
   * mirrors the dotnetImpact.learnedBindings setting here; the CLI keeps the
   * default.
   */
  learnedBindingsEnabled = true;
  /**
   * Seed a brand-new cache from another checkout of the same repository
   * (siblings.ts). The extension mirrors dotnetImpact.cache.seedFromSiblings;
   * IMPACT_SEED=0 turns it off everywhere.
   */
  seedFromSiblings = true;
  /**
   * File capture (docs/file-capture.md): observe which test classes open
   * which data files in ordinary test runs, and run only those classes for
   * a changed data file when the trust rule holds. The extension mirrors
   * dotnetImpact.fileCapture here; undefined keeps the default;
   * IMPACT_FILE_CAPTURE=0/1 wins over both.
   */
  fileCapture: boolean | undefined = undefined;
  get fileCaptureOn(): boolean {
    return fileCaptureOn(this.fileCapture);
  }
  /** Learned file edges (fileEdges.ts), per repository. */
  readonly fileEdges: FileEdges;
  /** Also seed shadow build outputs (dotnetImpact.cache.seedBuildOutputs; IMPACT_SEED_BUILD=0). */
  seedBuildOutputs = true;
  /** What seeding did for this cache in this process, if it ran. */
  lastSeed: SeedReport | undefined;
  private orphanSweepStarted = false;
  private seedRestorePending = false;
  private shadow: Shadow | null = null;
  private graph: ProjectGraph | null = null;
  private settingsFile: string | undefined;

  /** Optional persistent test-session runner; runs fall back to dotnet test without it. */
  sessions: SessionRunner | null = null;
  /**
   * Warm sessions for Microsoft.Testing.Platform projects: resident MTP
   * server-mode apps (see mtpSession.ts). Optional like `sessions`; without
   * it MTP projects run through their app's console output per invocation.
   */
  mtpSessions: import("./mtpSession").MtpSessionRunner | null = null;
  /** Optional hot-patch fast path (method-body edits patch live testhosts). */
  get hotpatch(): import("./hotpatch").HotPatcher | null {
    return this.hot;
  }
  set hotpatch(hot: import("./hotpatch").HotPatcher | null) {
    this.hot = hot;
    // An epoch that committed deltas and then ends leaves every live host on
    // code that is neither on disk nor in any baseline (see HotPatcher.reset).
    if (hot) hot.releaseHosts = () => this.releaseAllHosts();
  }
  private hot: import("./hotpatch").HotPatcher | null = null;

  /** Stop every warm testhost; the next run of a project starts its host from the dlls on disk. */
  private releaseAllHosts(): void {
    if (this.sessions?.available) void this.sessions.releaseAll().catch(() => undefined);
    void this.mtpSessions?.releaseAll().catch(() => undefined);
  }
  /**
   * Optional warm coverage pipeline for live map refresh (#3): resident
   * dotnet-coverage session + instrumented copies + dedicated warm hosts.
   * Any null result falls back to the classic per-class collector run.
   */
  coverageWarm: {
    collectClass(
      shadowDir: string,
      firstPartyAssemblies: string[],
      testDlls: string[],
      classFqn: string,
      signal?: AbortSignal,
      mtp?: boolean
    ): Promise<import("./coverage").ClassCoverageResult | null>;
  } | null = null;
  /** Static (IL+PDB) map builder; log sink is swappable by the host. */
  readonly staticMapper: StaticMapper;
  logSink: (msg: string) => void = () => undefined;
  /** Build diagnostics for the host's editor squigglies; see DiagnosticsEvent. */
  diagnosticsSink: (e: DiagnosticsEvent) => void = () => undefined;
  /** Test seam: replaces the per-project msbuild invocation in minimalBuild. */
  msbuildImpl?: (
    csprojShadowAbs: string,
    binlog: string,
    restore?: boolean
  ) => Promise<{ code: number; stdout?: string; stderr?: string }>;
  /**
   * When the last overlay sync started. Stamps are read from the REAL repo but
   * builds compile the SHADOW copy synced at this moment; a source mtime at or
   * past it may postdate the shadow content, so such a stamp must never be
   * recorded as built (#16) or cached as discovered.
   */
  private syncedAtMs = 0;
  /**
   * True once buildMap has computed the static map from the current shadow
   * state this session. When a later buildMap finds the shadow unchanged
   * (WIN #1 stamp) AND this is set, the helper would produce identical
   * output, so the whole static computation is skipped (the map in memory is
   * already correct for this shadow). Reset is implicit: a changed shadow
   * fails the stamp check and forces a real re-computation.
   */
  private staticMapCurrent = false;

  constructor(readonly repoRoot: string) {
    this.map = new ImpactMap(repoRoot);
    this.bindings = new LearnedBindings(repoRoot);
    this.fileEdges = new FileEdges(repoRoot);
    this.lastFailures = this.loadLastFailures();
    this.staticMapper = new StaticMapper(
      repoRoot,
      path.join(__dirname, "..", "..", "helper-static"),
      (m) => this.logSink(m)
    );
  }

  /** All built test dlls (one per TFM) for a repo-relative csproj. */
  private findTestDlls(csprojRel: string): string[] {
    const graph = this.projectGraph();
    const info = [...graph.projects.values()].find(
      (p) => toRepoRelative(this.repoRoot, p.csproj).toLowerCase() === csprojRel.toLowerCase()
    );
    if (!info) return [];
    return findBuiltDlls(this.shadow!.dir, info, this.repoRoot);
  }

  async prepare(): Promise<Shadow> {
    const seed = this.seedFromSiblings && !seedDisabledByEnv();
    this.shadow = await ensureShadow(this.repoRoot, seed ? { onCreated: (dir, head) => this.seedNewShadow(dir, head) } : {});
    if (!this.orphanSweepStarted) {
      // After seeding (an orphan can be the best seed), once per process:
      // caches of deleted checkouts of this repository go now, not at the
      // next daily prune.
      this.orphanSweepStarted = true;
      await sweepOrphanSiblings(this.repoRoot, { log: (m) => this.logSink(m) }).catch(() => undefined);
    }
    // Captured BEFORE the sync reads git status: everything modified before
    // this instant is guaranteed to be in the shadow afterwards.
    this.syncedAtMs = Date.now();
    this.fingerprintMemo.clear();
    await syncOverlay(this.shadow);
    if (this.seedRestorePending) {
      // A seeded shadow may reach its first minimal build (no restore of its
      // own) without the startup solution build a cold one gets: restore it
      // once, after the overlay, for this location (restore outputs are
      // never seeded: they embed absolute paths).
      this.seedRestorePending = false;
      await this.restoreShadow();
    }
    this.graph = this.scanProjects();
    // Instrument only first-party assemblies (derived from the graph, not config).
    const names = [...this.graph.projects.values()].map((p) => p.assemblyName);
    this.settingsFile = path.join(this.shadow.dir, ".impact-runsettings.xml");
    fs.writeFileSync(this.settingsFile, buildRunsettings(names));
    return this.shadow;
  }

  /** ensureShadow's hook for a freshly created shadow: seed from a sibling checkout's cache. */
  private async seedNewShadow(dir: string, head: string): Promise<void> {
    try {
      const report = await seedFromSibling(this.repoRoot, dir, head, {
        buildOutputs: this.seedBuildOutputs,
        log: (m) => this.logSink(m),
      });
      if (!report) return;
      this.lastSeed = report;
      this.seedRestorePending = true;
      this.map.reload();
      this.bindings.reload();
      this.fileEdges.reload();
      this.logSink(report.summary);
    } catch (e) {
      this.logSink(`seed: skipped (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  /** `dotnet restore` of the shadow's solution (best-effort; a later build restores anyway). */
  private async restoreShadow(): Promise<void> {
    const sln = fs
      .readdirSync(this.repoRoot)
      .find((f) => f.toLowerCase().endsWith(".sln") || f.toLowerCase().endsWith(".slnx"));
    if (!sln || !this.shadow) return;
    const t0 = Date.now();
    const res = await exec("dotnet", ["restore", path.join(this.shadow.dir, sln), "--nologo", "--verbosity", "quiet"], this.shadow.dir);
    this.logSink(`seed: restored ${sln} in ${Date.now() - t0} ms${res.code === 0 ? "" : " (failed; the first build restores)"}`);
  }

  /**
   * Re-mirror the real repo's uncommitted state into the shadow worktree and
   * bump the sync watermark. Used after the real tree changes out-of-band
   * (the watch path, tests) so the next measurement sees current sources.
   */
  async resyncShadow(): Promise<void> {
    if (!this.shadow) return;
    // Taken before the sync reads the tree, as in prepare(): a file modified
    // while the sync runs may or may not have made it into the shadow.
    const startedAt = Date.now();
    await syncOverlay(this.shadow);
    this.syncedAtMs = startedAt; // watermark advances only on a successful sync
    this.fingerprintMemo.clear();
  }

  projectGraph(): ProjectGraph {
    if (!this.graph) this.graph = this.scanProjects();
    return this.graph;
  }

  /**
   * Files selection found through an item pattern this scan could not
   * resolve (`$(Prop)\**`), per project (lower-case csproj): no stamp covers
   * them, so they join that project's buildInputs for the life of this
   * Runner, and its next build refreshes their output copies.
   */
  private readonly unresolvedInputs = new Map<string, Set<string>>();

  /** A fresh project graph, with unresolvedInputs applied and the edit filter's item index written. */
  private scanProjects(): ProjectGraph {
    const graph = buildProjectGraph(this.repoRoot);
    for (const [key, files] of this.unresolvedInputs) {
      const p = graph.projects.get(key);
      if (p) p.buildInputs = [...new Set([...(p.buildInputs ?? []), ...files])].sort();
    }
    writeItemIndex(cacheDirFor(this.repoRoot), graph);
    return graph;
  }

  /** Record (and apply to the current graph) a file only an unresolved item pattern takes into `p`. */
  private noteUnresolvedInput(p: ProjectInfo, abs: string): void {
    if ((p.buildInputs ?? []).some((f) => f.toLowerCase() === abs.toLowerCase())) return;
    if (p.dir && abs.toLowerCase().startsWith(p.dir.toLowerCase() + path.sep)) return;
    const key = path.resolve(p.csproj).toLowerCase();
    let set = this.unresolvedInputs.get(key);
    if (!set) this.unresolvedInputs.set(key, (set = new Set()));
    set.add(abs);
    p.buildInputs = [...new Set([...(p.buildInputs ?? []), abs])].sort();
  }

  private shadowPath(repoFile: string): string {
    if (!this.shadow) throw new Error("prepare() not called");
    return path.join(this.shadow.dir, toRepoRelative(this.repoRoot, repoFile));
  }

  private discoveryCachePath(): string {
    return path.join(cacheDirFor(this.repoRoot), "discovery-cache.json");
  }

  private loadDiscoveryCache(): DiscoveryCache {
    try {
      const loaded = JSON.parse(fs.readFileSync(this.discoveryCachePath(), "utf8"));
      // v2 cached classes only; a version bump re-discovers once to get methods.
      if (loaded?.version === 3 && loaded.projects) return loaded;
    } catch {
      /* fresh */
    }
    return { version: 3, projects: {} };
  }

  private saveDiscoveryCache(cache: DiscoveryCache, live: Set<string>): void {
    // Drop cache rows for projects that no longer exist.
    for (const rel of Object.keys(cache.projects)) if (!live.has(rel)) delete cache.projects[rel];
    fs.mkdirSync(path.dirname(this.discoveryCachePath()), { recursive: true });
    fs.writeFileSync(this.discoveryCachePath(), JSON.stringify(cache, null, 1));
  }

  /**
   * Bring the shadow's built test assemblies up to date for the given test
   * projects, as cheaply as the state on disk allows. Returns the projects
   * whose build FAILED (their dlls are from older sources).
   *
   * - Shadow builds this cache already knows about (own-stamps.json, written
   *   by every successful minimal build): the same minimal rebuild a save
   *   uses. Projects whose own sources are unchanged since their last shadow
   *   build are not rebuilt at all — a project that is "dirty" for discovery
   *   only because an earlier session edited AND BUILT it costs no build —
   *   and what does build feeds the next save (stamps, hot-patch baselines)
   *   instead of being thrown away.
   * - No recorded shadow builds (first open): one solution build (restores,
   *   dependency-correct, internally parallel), else per project.
   * - A test project that still has no built assembly afterwards (a solution
   *   that does not list it) gets its own build.
   */
  private async buildForDiscovery(
    dirty: Array<{ p: ProjectInfo; rel: string }>,
    opts: {
      onPhase?: (message: string) => void;
      buildImpl?: (csprojAbs: string) => Promise<void>;
      shouldCancel?: () => boolean;
    }
  ): Promise<Set<string>> {
    const cancelled = () => opts.shouldCancel?.() === true;
    const failed = new Set<string>();
    if (opts.buildImpl) {
      let n = 0;
      for (const d of dirty) {
        if (cancelled()) break;
        opts.onPhase?.(`building ${d.p.name} (${++n}/${dirty.length})`);
        await opts.buildImpl(this.shadowPath(d.p.csproj));
      }
      return failed;
    }
    // A plain build restores: record that for what it built (see restoreToken).
    const plainBuild = async (target: string, built: ProjectInfo[]) => {
      const res = await exec("dotnet", ["build", target, "--nologo", "--verbosity", "quiet"], this.shadow!.dir);
      if (res.code === 0) this.recordRestored(built);
      return res;
    };
    const closureOf = (p: ProjectInfo) => referenceClosure(this.projectGraph(), [p]);

    if (fs.existsSync(path.join(cacheDirFor(this.repoRoot), "own-stamps.json"))) {
      opts.onPhase?.(`checking builds of ${dirty.length} changed test project${dirty.length === 1 ? "" : "s"}`);
      const built = await this.buildProjects(new Set(dirty.map((d) => d.rel)));
      for (const rel of built.failedRels) failed.add(rel);
    } else {
      const sln = fs
        .readdirSync(this.repoRoot)
        .find((f) => f.toLowerCase().endsWith(".sln") || f.toLowerCase().endsWith(".slnx"));
      let slnOk = false;
      if (sln && dirty.length > 1) {
        opts.onPhase?.(`building solution ${sln}`);
        slnOk = (await plainBuild(path.join(this.shadow!.dir, sln), [...this.projectGraph().projects.values()])).code === 0;
      }
      if (!slnOk) {
        let n = 0;
        for (const d of dirty) {
          if (cancelled()) break;
          opts.onPhase?.(`building ${d.p.name} (${++n}/${dirty.length})`);
          await plainBuild(this.shadowPath(d.p.csproj), closureOf(d.p));
        }
      }
    }
    for (const d of dirty) {
      if (cancelled()) break;
      if (failed.has(d.rel) || this.findTestDlls(d.rel).length > 0) continue;
      opts.onPhase?.(`building ${d.p.name}`);
      await plainBuild(this.shadowPath(d.p.csproj), closureOf(d.p));
    }
    return failed;
  }

  /**
   * Discover test methods across all test projects, fast:
   * - projects whose sources are unchanged since the cached discovery are
   *   skipped entirely (stamp = newest source mtime + file count + path digest);
   * - dirty projects are brought up to date with the cheapest correct build
   *   (see buildForDiscovery), then listed.
   *
   * Listing is the framework's own (`dotnet test --list-tests --no-build`, in
   * parallel) unless `fast` is set: then the built assemblies' metadata is
   * read instead (milliseconds for all projects together) and those rows are
   * marked unconfirmed until confirmDiscovery() has compared them with the
   * framework's listing. Callers that need the authoritative list right away
   * (the CLI) leave `fast` off and never see an unconfirmed row.
   *
   * Returns repo-relative csproj -> method FQNs (theory args stripped) for
   * every test project; derive classes with classesRecord() when needed.
   */
  async discoverAll(
    opts: {
      parallel?: number;
      force?: boolean;
      /** Metadata listing first; confirmDiscovery() makes it authoritative later. */
      fast?: boolean;
      onPhase?: (message: string) => void;
      /** Test seam: replaces `dotnet test --list-tests` per project. */
      discoverImpl?: (csproj: string, cwd: string, noBuild: boolean) => Promise<string[]>;
      /** Test seam: replaces the warm build (also skips the solution-build shortcut). */
      buildImpl?: (csprojAbs: string) => Promise<void>;
      /** Test seam: replaces the metadata listing helper. */
      listImpl?: MetadataLister;
      /**
       * Polled between builds and listings: true stops starting new ones
       * (`impact run`'s automatic map build under --timeout). What finished
       * is cached as usual, so the next call resumes from there.
       */
      shouldCancel?: () => boolean;
    } = {}
  ): Promise<Record<string, string[]>> {
    if (!this.shadow) await this.prepare();
    const graph = this.projectGraph();
    const cache = this.loadDiscoveryCache();

    const projects = testProjects(graph);
    const result: Record<string, string[]> = {};
    /** Projects whose methods in `result` no framework listing has confirmed. */
    const unconfirmed = new Set<string>();
    const dirty: Array<{ p: ProjectInfo; rel: string; stamp: string }> = [];
    for (const p of projects) {
      const rel = toRepoRelative(this.repoRoot, p.csproj);
      const stamp = projectStamp(p); // real repo is the source of truth
      const cached = cache.projects[rel];
      // A metadata-only row is good enough for a fast caller; an authoritative
      // caller re-lists it.
      if (!opts.force && cached && cached.stamp === stamp && (opts.fast || !cached.unconfirmed)) {
        result[rel] = cached.methods;
        if (cached.unconfirmed) unconfirmed.add(rel);
      } else {
        dirty.push({ p, rel, stamp });
      }
    }
    if (dirty.length === 0) return result;
    opts.onPhase?.(`discovering tests in ${dirty.length}/${projects.length} changed projects`);

    const buildFailed = await this.buildForDiscovery(dirty, opts);
    // A project whose build (or a dependency's) failed lists from its
    // PREVIOUS assembly: show that, but never cache it under the new stamp.
    const stale = (rel: string) =>
      buildFailed.size > 0 && this.relClosure(rel).some((r) => buildFailed.has(r));
    // Same post-sync guard as minimalBuild's stamp recording (#16): an edit
    // landing after the overlay sync is in the stamp but not in the listed
    // build; caching it would serve stale methods until the next unrelated
    // edit. Skip the row; next run re-lists.
    const cacheable = (d: { rel: string; stamp: string }) =>
      stampNewestMs(d.stamp) < this.syncedAtMs && !stale(d.rel);

    // Fast listing: one helper process reads every dirty project's metadata.
    let slow = dirty;
    if (opts.fast) {
      opts.onPhase?.(`reading tests from ${dirty.length} built test assembl${dirty.length === 1 ? "y" : "ies"}`);
      const lister = opts.listImpl ?? ((items) => this.staticMapper.listTests(items));
      const listed = await lister(dirty.map((d) => ({ csproj: d.rel, dlls: this.findTestDlls(d.rel) }))).catch(
        () => null
      );
      slow = [];
      for (const d of dirty) {
        const methods = listed?.projects[d.rel];
        const previous = cache.projects[d.rel];
        // Not usable: helper unavailable, assembly unreadable, an empty list
        // (never trusted — it would blank the project), or this helper build
        // is already known to disagree with the framework for this project.
        if (!listed || !methods || methods.length === 0 || previous?.mismatch === listed.helperStamp) {
          slow.push(d);
          continue;
        }
        result[d.rel] = methods;
        unconfirmed.add(d.rel);
        if (cacheable(d)) cache.projects[d.rel] = { stamp: d.stamp, methods, unconfirmed: listed.helperStamp };
      }
    }

    // Parallel framework listing against the built outputs.
    const discover = opts.discoverImpl ?? discoverTests;
    let next = 0;
    let done = 0;
    await Promise.all(
      Array.from({ length: Math.min(Math.max(1, opts.parallel ?? 4), slow.length) }, async () => {
        for (;;) {
          const i = next++;
          if (i >= slow.length || opts.shouldCancel?.()) return;
          const d = slow[i];
          opts.onPhase?.(`discovering ${d.p.name} (${++done}/${slow.length})`);
          try {
            // MTP projects (#23): `dotnet test --list-tests` exits 0 with
            // EMPTY output for them — list through the built app itself,
            // whose --list-tests prints the standard marker format.
            const methods =
              d.p.usesMtpRunner && !opts.discoverImpl
                ? await this.mtpDiscover(d.rel)
                : await discover(this.shadowPath(d.p.csproj), this.shadow!.dir, true);
            result[d.rel] = methods;
            if (cacheable(d)) {
              const mismatch = cache.projects[d.rel]?.mismatch;
              cache.projects[d.rel] = { stamp: d.stamp, methods, ...(mismatch ? { mismatch } : {}) };
            }
          } catch {
            // Keep the stale cache row if we have one; better than losing the tree.
            const cached = cache.projects[d.rel];
            if (cached) result[d.rel] = cached.methods;
          }
        }
      })
    );

    const live = new Set(projects.map((p) => toRepoRelative(this.repoRoot, p.csproj)));
    this.saveDiscoveryCache(cache, live);
    this.pruneMapAfterDiscovery(result, live, unconfirmed, opts.onPhase);
    return result;
  }

  /**
   * Prune map rows for classes discovery no longer sees — without this the
   * tree resurrects deleted/moved classes from the map forever (#17). A
   * project whose discovery came back EMPTY is withheld from the alive set:
   * discoverTests only throws on non-zero exit with zero methods, so an
   * exit-0 run that listed nothing (unparsed MTP output, missing runner)
   * would otherwise wipe measured coverage rows for untouched classes. So is
   * a project whose listing is metadata-only: rows die on the framework's
   * word (confirmDiscovery), never on a first-pass reading.
   */
  private pruneMapAfterDiscovery(
    result: Record<string, string[]>,
    live: Set<string>,
    withheld: Set<string>,
    onPhase?: (message: string) => void
  ): void {
    const alive = new Map<string, Set<string>>();
    for (const [rel, classes] of Object.entries(classesRecord(result))) {
      if (classes.length === 0 || withheld.has(rel)) continue;
      const set = new Set(classes);
      // Static map rows fold Ns.Outer+Inner into Ns.Outer: a live nested
      // class keeps its top-level row alive.
      for (const cls of classes) if (cls.includes("+")) set.add(outermostClass(cls));
      alive.set(rel, set);
    }
    const removed = this.map.prune(alive, live);
    // File capture: observations of classes that are no longer discovered go too.
    this.fileEdges.prune(new Map([...alive].map(([rel, set]) => [rel.toLowerCase(), [...set]])));
    if (removed.length > 0) {
      onPhase?.(`pruned ${removed.length} stale map entries`);
      for (const cls of removed) this.lastFailures.delete(cls);
      this.saveLastFailures();
      this.map.save();
    }
  }

  /** True while some project's cached test list is metadata-only (see confirmDiscovery). */
  hasUnconfirmedDiscovery(): boolean {
    return Object.values(this.loadDiscoveryCache().projects).some((row) => !!row.unconfirmed);
  }

  /**
   * Second half of a `fast` discovery: list every metadata-only project
   * through its test framework (`dotnet test --list-tests --no-build`, MTP
   * apps through themselves) and reconcile.
   *
   * - Same list: the row is confirmed as it stands.
   * - Different: the framework's list wins, the difference is logged, and the
   *   project is remembered as one this metadata reader gets wrong — later
   *   fast discoveries list it through the framework straight away (until the
   *   helper itself changes).
   * - No verdict (listing failed or came back empty, sources moved on, run
   *   aborted): the row stays unconfirmed and the next call tries again.
   *
   * Meant for the background: abortable, and nothing waits on it. Returns the
   * current per-project methods plus what changed, or null when there was
   * nothing to confirm.
   */
  async confirmDiscovery(
    opts: {
      parallel?: number;
      signal?: AbortSignal;
      onPhase?: (message: string) => void;
      /** Test seam: replaces `dotnet test --list-tests` per project. */
      discoverImpl?: (csproj: string, cwd: string, noBuild: boolean, signal?: AbortSignal) => Promise<string[]>;
    } = {}
  ): Promise<DiscoveryConfirmation | null> {
    if (!this.hasUnconfirmedDiscovery()) return null;
    if (!this.shadow) await this.prepare();
    const cache = this.loadDiscoveryCache();
    const projects = testProjects(this.projectGraph());
    const pending: Array<{ p: ProjectInfo; rel: string; stamp: string }> = [];
    for (const p of projects) {
      const rel = toRepoRelative(this.repoRoot, p.csproj);
      const row = cache.projects[rel];
      // Sources moved since the metadata listing: that row is already dead,
      // the next discoverAll() re-lists the project.
      if (row?.unconfirmed && row.stamp === projectStamp(p)) pending.push({ p, rel, stamp: row.stamp });
    }
    if (pending.length === 0 || opts.signal?.aborted) return null;

    // No build: the metadata was read from assemblies built for exactly this
    // source stamp, and whatever replaced them since was built from the same
    // sources. A project whose assembly is gone fails its listing below and
    // simply stays unconfirmed.
    const discover = opts.discoverImpl ?? discoverTests;
    const confirmed: string[] = [];
    const differences: DiscoveryConfirmation["differences"] = {};
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(Math.max(1, opts.parallel ?? 4), pending.length) }, async () => {
        for (;;) {
          const i = next++;
          if (i >= pending.length || opts.signal?.aborted) return;
          const d = pending[i];
          opts.onPhase?.(`confirming tests of ${d.p.name}`);
          let listed: string[];
          try {
            listed =
              d.p.usesMtpRunner && !opts.discoverImpl
                ? await this.mtpDiscover(d.rel)
                : await discover(this.shadowPath(d.p.csproj), this.shadow!.dir, true, opts.signal);
          } catch (e) {
            if (!opts.signal?.aborted)
              this.logSink(`discovery: ${d.p.name}: framework listing failed (${(e as Error).message.slice(0, 200)}); keeping the metadata listing`);
            continue;
          }
          if (opts.signal?.aborted) return; // a killed listing proves nothing
          const row = cache.projects[d.rel];
          if (listed.length === 0 && row.methods.length > 0) {
            // Same caution as pruning: an exit-0 listing that printed nothing
            // is not evidence the tests are gone.
            this.logSink(`discovery: ${d.p.name}: framework listing came back empty; keeping the metadata listing`);
            continue;
          }
          const diff = diffListings(row.methods, listed);
          if (diff.missed.length === 0 && diff.extra.length === 0) {
            delete row.unconfirmed;
            confirmed.push(d.rel);
            continue;
          }
          const sample = [...diff.missed.map((m) => `+${m}`), ...diff.extra.map((m) => `-${m}`)].slice(0, 4).join(", ");
          this.logSink(
            `discovery: ${d.p.name}: metadata listing differs from the test framework's ` +
              `(${diff.missed.length} missed, ${diff.extra.length} extra: ${sample}) — ` +
              `using the framework's listing for this project from now on`
          );
          cache.projects[d.rel] = { stamp: row.stamp, methods: listed, mismatch: row.unconfirmed };
          differences[d.rel] = diff;
          confirmed.push(d.rel);
        }
      })
    );
    if (confirmed.length === 0) return null;

    // Merge into what is on disk NOW: this ran in the background and must not
    // resurrect rows a discoverAll() replaced meanwhile.
    const latest = this.loadDiscoveryCache();
    const methods: Record<string, string[]> = {};
    for (const rel of confirmed) {
      if (latest.projects[rel]?.stamp !== cache.projects[rel].stamp || !latest.projects[rel]?.unconfirmed) continue;
      latest.projects[rel] = cache.projects[rel];
      methods[rel] = cache.projects[rel].methods;
    }
    const live = new Set(projects.map((p) => toRepoRelative(this.repoRoot, p.csproj)));
    this.saveDiscoveryCache(latest, live);
    // Rows the first pass was not allowed to prune die now, on the
    // framework's word. Only the projects just confirmed are judged.
    this.pruneMapAfterDiscovery(methods, live, new Set(), opts.onPhase);
    return { methods, differences };
  }

  /** Changed files vs a git base ref plus uncommitted changes (repo-relative). */
  async changedFiles(base?: string, stagedOnly = false): Promise<string[]> {
    const files = new Set<string>();
    // -z everywhere: NUL separators, no quoting of paths with spaces/specials.
    if (base) {
      const res = await git(this.repoRoot, ["diff", "--name-only", "-z", base]);
      for (const f of res.stdout.split("\0")) if (f) files.add(f);
    }
    if (stagedOnly) {
      const res = await git(this.repoRoot, ["diff", "--name-only", "-z", "--cached"]);
      for (const f of res.stdout.split("\0")) if (f) files.add(f);
    } else {
      const res = await git(this.repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all"]);
      for (const e of parseStatusZ(res.stdout)) {
        files.add(e.file);
        if (e.origin) files.add(e.origin); // a rename's old path still affects its tests
      }
    }
    return [...files];
  }

  /**
   * Source files that changed since the last session looked at the tree (#33):
   * edits, additions and deletions that landed while the extension wasn't
   * running (another editor, `git pull`, a branch switch) produce no watcher
   * event and no save, so without this the tree keeps showing the previous
   * session's verdicts until the user happens to save something.
   *
   * Reading also re-records the digest: a change fires exactly once. A cold
   * cache is a baseline, never "everything changed" — that would run the full
   * suite the first time Impact opens a repo.
   */
  sourceChangesSinceLastSession(): string[] {
    const digestPath = path.join(cacheDirFor(this.repoRoot), "source-digest.json");
    const current = this.currentFingerprints();

    let previous: Record<string, string> | undefined;
    try {
      const loaded = JSON.parse(fs.readFileSync(digestPath, "utf8"));
      if (loaded?.version === 1 && loaded.files) previous = loaded.files;
    } catch {
      /* cold cache: baseline below */
    }

    const changed: string[] = [];
    if (previous) {
      for (const [file, fp] of current) if (previous[file] !== fp) changed.push(file);
      // A deleted source changes the compilation just as much as an edited one.
      for (const file of Object.keys(previous)) if (!current.has(file)) changed.push(file);
    }

    this.writeSourceDigest(current);
    return changed;
  }

  private currentFingerprints(): Map<string, string> {
    const current = new Map<string, string>();
    for (const p of this.projectGraph().projects.values()) projectFingerprints(this.repoRoot, p, current);
    return current;
  }

  /**
   * Re-baseline the #33 digest after a run: edits this session already tested
   * must not look like out-of-session changes at the next startup.
   */
  recordSourceDigest(): void {
    this.writeSourceDigest(this.currentFingerprints());
  }

  private writeSourceDigest(files: Map<string, string>): void {
    try {
      const digestPath = path.join(cacheDirFor(this.repoRoot), "source-digest.json");
      fs.mkdirSync(path.dirname(digestPath), { recursive: true });
      fs.writeFileSync(digestPath, JSON.stringify({ version: 1, files: Object.fromEntries(files) }));
    } catch (e) {
      // Best-effort: a failure costs a repeated startup run, not correctness.
      this.logSink(`source digest not recorded: ${(e as Error).message}`);
    }
  }

  computeAffected(changedFiles: string[]): AffectedSet {
    const rel = changedFiles
      .map((f) =>
        path.isAbsolute(f) ? toRepoRelative(this.repoRoot, f) : f.split(path.sep).join("/")
      )
      // Build outputs are never inputs; a repo without bin/obj gitignored must
      // not have generated files (obj/*.cs, deps.json, ...) drive selection.
      .filter((f) => !/(^|\/)(bin|obj)\//i.test(f));
    const selected = this.selectFor(rel);
    if (this.builtSources.size === 0) return selected;
    // Changes no run has accounted for yet are part of this change: files of
    // a build that failed, of a save whose run was pushed aside, or that
    // moved on disk without a save (see builtSources). Their tests have not
    // seen them either. Only within the reference closure of what this change
    // runs anyway: the run will build or patch those files regardless, while
    // a file left broken in an unrelated project must not drag its build
    // into every save.
    const testRels = new Set(selected.fallbackProjects.map((p) => toRepoRelative(this.repoRoot, p.csproj)));
    for (const cls of selected.classes) {
      const owner = this.map.entry(cls)?.csproj;
      if (owner) testRels.add(owner);
    }
    const named = new Set(rel);
    const pending = this.unaccountedChanges(testRels).files.filter((f) => !named.has(f));
    return pending.length > 0 ? this.selectFor([...rel, ...pending]) : selected;
  }

  /** Selection for repo-relative changed files: mapped classes plus project-level fallbacks. */
  private selectFor(rel: string[]): AffectedSet {
    const graph = this.projectGraph();
    const unknown: string[] = [];
    const classes = this.map.affectedClasses(rel, unknown);

    // #31: learned binding edges extend STATIC rows at query time (measured
    // rows are ground truth). A changed file some class reaches via a
    // binding is no longer "unknown" — its effective closure now touches
    // it, so it stops triggering project-level fallback.
    let unknownFiles = unknown;
    if (this.learnedBindingsEnabled && this.bindings.count > 0) {
      const { classes: learned, covered } = learnedSelection({
        changedFiles: rel,
        table: this.bindings.tableSnapshot,
        classes: this.map.classes().map((fqn) => {
          const e = this.map.entry(fqn)!;
          return { fqn, source: e.source, abstractFiles: e.abstractFiles ?? [] };
        }),
      });
      for (const c of learned) if (!classes.includes(c)) classes.push(c);
      classes.sort();
      if (covered.size > 0)
        unknownFiles = unknown.filter((f) => !covered.has(f.toLowerCase()));
    }

    const fallback = new Map<string, ProjectInfo>();
    // Shared MSBuild inputs (a Directory.Build.props next to the solution, a
    // Directory.Packages.props, global.json, an imported .props): no project
    // owns them, but they change the build of every project they apply to,
    // so those projects' tests run in full. Their freshness stamps include
    // these files (ProjectInfo.buildInputs), so the build recompiles them.
    const buildFiles: string[] = [];
    for (const f of rel) {
      const users = projectsUsingBuildFile(graph, path.join(this.repoRoot, f));
      if (!users || users.length === 0) continue;
      buildFiles.push(f);
      for (const p of dependentTestProjects(graph, users)) fallback.set(p.csproj.toLowerCase(), p);
    }
    const shared = new Set(buildFiles);
    const inputs: InputSelection[] = [];
    for (const f of unknownFiles) {
      if (shared.has(f)) continue;
      const abs = path.join(this.repoRoot, f);
      if (isCodeName(f)) {
        // Code without mapped tests (a new .cs file, a project file): its
        // project's dependent tests, every test project for a .cs file no
        // project owns, plus projects that link it in (Compile Include="..\x.cs").
        if (/\.(sln|slnx)$/i.test(f)) continue;
        if (!/\.cs$/i.test(f) && !projectForFile(graph, abs)) continue;
        for (const p of affectedTestProjects(graph, abs)) fallback.set(p.csproj.toLowerCase(), p);
        const linking = projectsForInput(graph, abs, this.repoRoot).filter((p) => p !== projectForFile(graph, abs));
        for (const p of dependentTestProjects(graph, linking)) fallback.set(p.csproj.toLowerCase(), p);
        continue;
      }
      // Any other file (data, content, resources: any extension) is an input
      // of the project whose directory holds it and of every project whose
      // items take it in (projects.ts projectsForInput); files outside every
      // project that no item names select nothing.
      const projects = projectsForInput(graph, abs, this.repoRoot);
      if (projects.length === 0) continue;
      for (const p of projects) {
        const viaUnresolved = !(p.items ?? []).some((it) => it.resolved && matchesItem(it, abs));
        if (viaUnresolved && projectForFile(graph, abs) !== p) this.noteUnresolvedInput(p, abs);
      }
      inputs.push({ file: f, projects });
    }
    // Per file and test project: the test classes file capture saw reading
    // the file, when the trust rule holds (fileEdges.ts narrowFor);
    // otherwise, and with capture off, the whole test project runs.
    const narrow = this.fileCaptureOn && inputs.length > 0 ? this.dataFileNarrowing(rel) : undefined;
    const classOwners: Record<string, string> = {};
    const inputFiles: InputFileReason[] = [];
    for (const { file, projects } of inputs) {
      const tests = dependentTestProjects(graph, projects);
      if (tests.length === 0) continue;
      const reason: InputFileReason = { file, testProjects: [] };
      for (const p of tests.sort((a, b) => a.name.localeCompare(b.name))) {
        const n = narrow?.(file, p);
        if (n?.narrowed) {
          const owner = toRepoRelative(this.repoRoot, p.csproj);
          for (const c of n.classes) {
            if (!classes.includes(c)) classes.push(c);
            if (!this.map.entry(c)) classOwners[c] = owner;
          }
          (reason.narrowed ??= {})[p.name] = n.classes.length;
          continue;
        }
        fallback.set(p.csproj.toLowerCase(), p);
        reason.testProjects.push(p.name);
        if (n) (reason.reasons ??= {})[p.name] = n.reason;
      }
      inputFiles.push(reason);
    }
    classes.sort();
    // Don't double-run: if a fallback project is being run in full, drop its mapped classes.
    const fallbackRel = new Set(
      [...fallback.values()].map((p) => toRepoRelative(this.repoRoot, p.csproj).toLowerCase())
    );
    const filteredClasses = classes.filter(
      (c) => !fallbackRel.has((this.map.entry(c)?.csproj ?? classOwners[c] ?? "").toLowerCase())
    );
    const owners = Object.fromEntries(Object.entries(classOwners).filter(([c]) => filteredClasses.includes(c)));
    return {
      classes: filteredClasses,
      fallbackProjects: [...fallback.values()],
      changedFiles: rel,
      ...(Object.keys(owners).length > 0 ? { classOwners: owners } : {}),
      ...(buildFiles.length > 0 ? { buildFiles } : {}),
      ...(inputFiles.length > 0 ? { inputFiles } : {}),
    };
  }

  // ---- file capture (docs/file-capture.md) ----

  /** Discovered test classes of a test project: the discovery cache, else the map's rows. */
  private discoveredClassesOf(csprojRel: string): string[] {
    const fromDiscovery = new Set<string>();
    for (const m of this.discoveredMethodsFor(csprojRel)) {
      const c = classOf(m);
      if (c) fromDiscovery.add(c);
    }
    if (fromDiscovery.size > 0) return [...fromDiscovery].sort();
    return this.map.classes().filter((c) => (this.map.entry(c)?.csproj ?? "").toLowerCase() === csprojRel.toLowerCase());
  }

  /**
   * The trust-rule context of each test project, for one selection: when
   * the code each class's tests run last changed (newest mtime of its map
   * row and of the project's MSBuild files; a class without a row: of all
   * the project's C# sources), and whether the change set touches the
   * project's own C# sources.
   */
  private captureContexts(changed: string[]): { contextOf: (p: ProjectInfo) => ProjectContext } {
    const graph = this.projectGraph();
    const mtimes = new Map<string, number>();
    const mtime = (rel: string): number => {
      let m = mtimes.get(rel);
      if (m === undefined) {
        try {
          m = fs.statSync(path.join(this.repoRoot, rel)).mtimeMs;
        } catch {
          m = Infinity; // gone: whatever observed it is out of date
        }
        mtimes.set(rel, m);
      }
      return m;
    };
    const rows = new Map<string, string>();
    for (const c of this.map.classes()) rows.set(canonClass(c), c);
    const contexts = new Map<string, ProjectContext>();
    const contextOf = (p: ProjectInfo): ProjectContext => {
      const rel = toRepoRelative(this.repoRoot, p.csproj);
      let ctx = contexts.get(rel);
      if (ctx) return ctx;
      // The project file and the MSBuild files it reads (buildInputs also
      // holds the data files its items take in from elsewhere: not code).
      const msbuild = [p.csproj, ...(p.buildInputs ?? []), ...(p.imports ?? [])]
        .filter((f) => isCodeName(f))
        .map((f) => toRepoRelative(this.repoRoot, f));
      const projectChange = Math.max(0, ...msbuild.map(mtime).filter((m) => m !== Infinity));
      let allSources: number | undefined;
      const sourcesChange = () =>
        (allSources ??= Math.max(
          projectChange,
          ...[...projectFingerprints(this.repoRoot, p).entries()]
            .filter(([f]) => f.endsWith(".cs"))
            .map(([, fp]) => Number(fp.split(":")[0]) || 0)
        ));
      ctx = {
        csproj: rel,
        classes: this.discoveredClassesOf(rel),
        lastChange: (cls: string) => {
          const name = rows.get(canonClass(cls));
          const entry = name ? this.map.entry(name) : undefined;
          if (!entry) return sourcesChange();
          return Math.max(projectChange, ...entry.files.map(mtime));
        },
        testSourcesChanged: changed.some(
          (f) => /\.cs$/i.test(f) && projectForFile(graph, path.join(this.repoRoot, f)) === p
        ),
      };
      contexts.set(rel, ctx);
      return ctx;
    };
    return { contextOf };
  }

  private dataFileNarrowing(changed: string[]): (file: string, p: ProjectInfo) => NarrowResult {
    const { contextOf } = this.captureContexts(changed);
    return (file, p) => narrowFor(file, this.fileEdges.project(toRepoRelative(this.repoRoot, p.csproj)), contextOf(p));
  }

  /** Capture status per test project, for `impact doctor`. */
  fileCaptureStatus(): Array<{ project: string; status: string }> {
    const { contextOf } = this.captureContexts([]);
    return testProjects(this.projectGraph()).map((p) => ({
      project: p.name,
      status: captureStatus(this.fileEdges.project(toRepoRelative(this.repoRoot, p.csproj)), contextOf(p)),
    }));
  }

  /** Test projects whose capture observation is not complete (`impact build-map --capture`). */
  incompleteCaptureProjects(): ProjectInfo[] {
    const { contextOf } = this.captureContexts([]);
    return testProjects(this.projectGraph()).filter(
      (p) => !completeness(this.fileEdges.project(toRepoRelative(this.repoRoot, p.csproj)), contextOf(p)).complete
    );
  }

  /** The capture environment for this run's test processes on the build path, or null. */
  private async captureEnvForRun(): Promise<Record<string, string> | null> {
    if (!this.fileCaptureOn) return null;
    const dll = await ensureCaptureHook((m) => this.logSink(m));
    return dll ? captureEnv(this.repoRoot, dll) : null;
  }

  /** Turn this run's capture files into observations (fileEdges.ts). Never throws. */
  private ingestRun(since: number, t: number, ran: Map<string, { full: boolean; ok: boolean }>, outcomes: TestOutcome[]): void {
    if (!this.fileCaptureOn || ran.size === 0 || !this.shadow) return;
    try {
      const graph = this.projectGraph();
      const projects: IngestProject[] = [];
      for (const [rel, { full, ok }] of ran) {
        const info = this.projectInfoFor(rel);
        if (!info) continue;
        const own = new Set(this.discoveredClassesOf(rel).map(canonClass));
        projects.push({
          csproj: rel,
          closure: referenceClosure(graph, [info]),
          outputDirs: this.findTestDlls(rel).map((d) => path.dirname(d)),
          full,
          ok,
          outcomes: outcomes.filter((o) => own.has(canonClass(o.classFqn)) || (this.map.entry(o.classFqn)?.csproj ?? "").toLowerCase() === rel.toLowerCase()),
          discovered: this.discoveredClassesOf(rel),
        });
      }
      const runs = ingestCapture({
        repoRoot: this.repoRoot,
        shadowDir: this.shadow.dir,
        graph,
        since,
        t,
        projects,
        fingerprints: (q) => this.fingerprintsOf(q),
      });
      this.fileEdges.apply(runs);
      for (const r of runs) {
        this.logSink(
          `file capture: ${r.csproj}: ${r.observed.size} class(es) observed` +
            (r.unsupported ? ` (unsupported: ${r.unsupported})` : "")
        );
      }
      sweepCapture(captureDirFor(this.repoRoot));
    } catch (e) {
      this.logSink(`file capture: ingest failed (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  /** Class FQNs that failed in the previous run, for failure-first ordering. */
  private lastFailures: Set<string>;

  private loadLastFailures(): Set<string> {
    try {
      return new Set(
        JSON.parse(fs.readFileSync(path.join(cacheDirFor(this.repoRoot), "last-failures.json"), "utf8"))
      );
    } catch {
      return new Set();
    }
  }

  private saveLastFailures(): void {
    const p = path.join(cacheDirFor(this.repoRoot), "last-failures.json");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify([...this.lastFailures]));
  }

  // ---- what the binaries on disk, and the live testhosts, were made from ----
  //
  // A hot patch carries exactly the files it is given, and a minimal build
  // compiles exactly the projects whose stamps moved. Both are only correct
  // when the caller's idea of "what changed" is complete, and it is not always:
  // a save run superseded by an explicit run, an external change the watcher
  // ignored (dirty editor, watcher off), a run that threw. So the runner keeps
  // its own record, per source file, of the content the last successful build
  // of each project compiled (`builtSources`) and of what has been hot-patched
  // on top of that since (`patchedSources`, valid for one delta epoch). Before
  // a fast path, every file in the closure of the run's test projects that
  // differs from that record joins the delta, named by the caller or not.

  // The record describes the warm state, so it lives where that state lives:
  // on the HotPatcher, which several Runners may share (`impact serve` makes
  // one per job). Without a patcher there is no fast path to protect and a
  // record of this Runner's own is enough for selection.
  private readonly ownSources: import("./hotpatch").HostSources = {
    built: new Map(),
    patched: new Map(),
    patchedEpoch: -1,
  };
  private get sources(): import("./hotpatch").HostSources {
    return this.hot?.sources ?? this.ownSources;
  }
  /** Per project (repo-relative csproj): source file -> "mtime:size" its dll on disk was built from. */
  private get builtSources(): Map<string, Map<string, string>> {
    return this.sources.built;
  }
  /** Files hot-patched this epoch: file -> the "mtime:size" the live hosts now hold. */
  private get patchedSources(): Map<string, string> {
    return this.sources.patched;
  }
  /** One directory walk per project per sync: selection, the fast path and the build all read it. */
  private readonly fingerprintMemo = new Map<string, Map<string, string>>();

  private fingerprintsOf(info: ProjectInfo): Map<string, string> {
    const key = path.resolve(info.csproj).toLowerCase();
    let fp = this.fingerprintMemo.get(key);
    if (!fp) {
      fp = projectFingerprints(this.repoRoot, info);
      this.fingerprintMemo.set(key, fp);
    }
    return fp;
  }

  private projectsFeeding(testRels: Iterable<string>): ProjectInfo[] {
    const roots: ProjectInfo[] = [];
    for (const rel of testRels) {
      const info = this.projectInfoFor(rel);
      if (info) roots.push(info);
    }
    return referenceClosure(this.projectGraph(), roots);
  }

  /**
   * Record that the dlls on disk for `projects` were built from the sources
   * as they are fingerprinted now (the walk is memoized per sync, so "now"
   * is no later than the first look after the shadow was synced). A file
   * modified at or after that sync may postdate the shadow copy that was
   * compiled (#16): it is left out, so it reads as changed next time. `keep`
   * are files whose previous record must stand (the files being saved, when
   * a previous session's build is adopted around them).
   */
  private recordBuiltSources(projects: ProjectInfo[], keep: Set<string> = new Set()): void {
    for (const info of projects) {
      const rel = toRepoRelative(this.repoRoot, info.csproj);
      const previous = this.builtSources.get(rel);
      const record = new Map<string, string>();
      for (const [file, fp] of this.fingerprintsOf(info)) {
        if (keep.has(file)) {
          const before = previous?.get(file);
          if (before !== undefined) record.set(file, before);
          continue;
        }
        if (Number(fp.split(":")[0]) >= this.syncedAtMs) continue;
        record.set(file, fp);
        this.patchedSources.delete(file); // the build supersedes the patch
      }
      this.builtSources.set(rel, record);
    }
  }

  /** After a fast-path hit: the live hosts now hold these files as they are on disk. */
  private recordPatchedSources(files: string[]): void {
    const epoch = this.hot?.epochId ?? -1;
    if (this.sources.patchedEpoch !== epoch) this.patchedSources.clear();
    this.sources.patchedEpoch = epoch;
    const graph = this.projectGraph();
    for (const file of files) {
      const owner = projectForFile(graph, path.join(this.repoRoot, file));
      const fp = owner ? this.fingerprintsOf(owner).get(file) : undefined;
      if (fp === undefined || Number(fp.split(":")[0]) >= this.syncedAtMs) this.patchedSources.delete(file);
      else this.patchedSources.set(file, fp);
    }
  }

  /**
   * Source files in the reference closure of `testRels` whose content on
   * disk is not what the binaries (and, within the current delta epoch, the
   * live hosts) were made from: edited, added or deleted since, whether or
   * not anyone reported them. `unverified` names a closure project this
   * session has no record for at all — nothing can be said about it.
   */
  unaccountedChanges(testRels: Iterable<string>): { files: string[]; unverified?: string } {
    const patched =
      this.hot && this.sources.patchedEpoch === this.hot.epochId ? this.patchedSources : new Map<string, string>();
    const files: string[] = [];
    let unverified: string | undefined;
    for (const info of this.projectsFeeding(testRels)) {
      const built = this.builtSources.get(toRepoRelative(this.repoRoot, info.csproj));
      if (!built) {
        unverified ??= info.name;
        continue;
      }
      const now = this.fingerprintsOf(info);
      for (const [file, fp] of now) if ((patched.get(file) ?? built.get(file)) !== fp) files.push(file);
      for (const file of built.keys()) if (!now.has(file)) files.push(file);
    }
    return { files, unverified };
  }

  /** Byte-identity of a dependency copy, remembered by both files' size and mtime. */
  private readonly sameFileMemo = new Map<string, string>();

  private sameFile(a: string, b: string): boolean {
    let sa: fs.Stats;
    let sb: fs.Stats;
    try {
      sa = fs.statSync(a);
      sb = fs.statSync(b);
    } catch {
      return false;
    }
    if (sa.size !== sb.size) return false;
    const token = `${sa.size}:${sa.mtimeMs}:${sb.mtimeMs}`;
    const key = `${a}\n${b}`;
    if (this.sameFileMemo.get(key) === token) return true;
    let same = false;
    try {
      same = fs.readFileSync(a).equals(fs.readFileSync(b));
    } catch {
      same = false;
    }
    if (same) this.sameFileMemo.set(key, token);
    else this.sameFileMemo.delete(key);
    return same;
  }

  /**
   * Every test project loads its references from ITS OWN output dir. Check
   * (and with `repair`, restore) that each such copy of a referenced
   * project's dll is that project's current build output.
   *
   * A minimal build compiles a changed library once and its dependents not
   * at all, so nothing but this copy brings the new library to a test project
   * whose own sources did not change — including test projects that were not
   * part of the run that rebuilt it.
   *
   * Returns the test dlls whose output dir held (`stale`) a copy that is not
   * current; with `repair` those were overwritten, except the ones listed in
   * `failed` (copy error: the dir still holds an old dependency).
   */
  private dependencyCopies(
    testRels: Iterable<string>,
    repair: boolean
  ): { stale: string[]; failed: string[] } {
    const stale = new Set<string>();
    const failed = new Set<string>();
    const graph = this.projectGraph();
    for (const rel of testRels) {
      const info = this.projectInfoFor(rel);
      if (!info) continue;
      const deps = referenceClosure(graph, [info]).filter((p) => p !== info);
      if (deps.length === 0) continue;
      for (const testDll of this.findTestDlls(rel)) {
        const outDir = path.dirname(testDll);
        const tfm = path.basename(outDir).toLowerCase();
        for (const dep of deps) {
          // One output per target framework; which of them this test project
          // consumes is msbuild's choice, so a copy equal to ANY of them is current.
          const outputs = findBuiltDlls(this.shadow!.dir, dep, this.repoRoot);
          if (outputs.length === 0) continue;
          const dst = path.join(outDir, path.basename(outputs[0]));
          if (!fs.existsSync(dst)) continue; // not copied to this output dir at all
          if (outputs.some((o) => path.resolve(o) === path.resolve(dst) || this.sameFile(o, dst))) continue;
          stale.add(testDll);
          if (!repair) continue;
          const src =
            outputs.find((o) => path.basename(path.dirname(o)).toLowerCase() === tfm) ??
            findBuiltDll(this.shadow!.dir, dep, this.repoRoot) ??
            outputs[0];
          // The dll first, and nothing after a failure: a copy that cannot be
          // replaced (src replaced mid-copy; on Windows, dst held open by a
          // testhost) leaves the old dll with its old pdb, and the caller
          // treats the output dir as not refreshed. replaceFileCopy never
          // writes through the existing file (it may be a hard link, or
          // mapped by a host) and leaves it untouched when it throws.
          for (const ext of [".dll", ".pdb"]) {
            const from = src.replace(/\.dll$/i, ext);
            const to = dst.replace(/\.dll$/i, ext);
            if (!fs.existsSync(from) || !fs.existsSync(to)) continue;
            try {
              replaceFileCopy(from, to);
            } catch (e) {
              failed.add(testDll);
              this.logSink(`dep copy failed for ${path.basename(to)}: ${(e as Error).message}`);
              break;
            }
          }
        }
      }
    }
    return { stale: [...stale], failed: [...failed] };
  }

  /**
   * Minimal rebuild for the projects feeding `testRels`: build only projects
   * whose own sources changed (dependency-ordered, BuildProjectReferences=false),
   * then bring the copies of their outputs in the test projects' output dirs
   * up to date (see dependencyCopies).
   * Returns false when anything went sideways — caller falls back to full builds.
   */
  private async minimalBuild(testRels: Set<string>, signal?: AbortSignal): Promise<boolean> {
    await this.recoverAbandonedBuild();
    const graph = this.projectGraph();
    const stampsPath = path.join(cacheDirFor(this.repoRoot), "own-stamps.json");
    let stamps: Record<string, string> = {};
    try {
      stamps = JSON.parse(fs.readFileSync(stampsPath, "utf8"));
    } catch {
      /* fresh: everything counts as changed */
    }

    // Projects that feed the involved test projects (deps + the tests themselves).
    const relevant = new Map<string, ProjectInfo>();
    const addWithDeps = (info: ProjectInfo) => {
      const key = path.resolve(info.csproj).toLowerCase();
      if (relevant.has(key)) return;
      relevant.set(key, info);
      for (const ref of info.references) {
        const dep = graph.projects.get(path.resolve(ref).toLowerCase());
        if (dep) addWithDeps(dep);
      }
    };
    for (const rel of testRels) {
      const info = [...graph.projects.values()].find(
        (p) => toRepoRelative(this.repoRoot, p.csproj).toLowerCase() === rel.toLowerCase()
      );
      if (!info) return false;
      addWithDeps(info);
    }

    // A project needs building when its own sources changed since its last
    // successful build, OR when the API surface of a project it references is
    // not the one it was last compiled against. The second half is what a
    // build without BuildProjectReferences otherwise loses: a library gains a
    // defaulted parameter, only the library is recompiled, and the unchanged
    // test project still calls the old signature (MissingMethodException: red
    // on correct code). Which surface each project was compiled against is
    // recorded per reference, so an aborted or failed run cannot lose it.
    const refStampsPath = path.join(cacheDirFor(this.repoRoot), "ref-stamps.json");
    let refStamps: Record<string, Record<string, string>> = {};
    try {
      refStamps = JSON.parse(fs.readFileSync(refStampsPath, "utf8"));
    } catch {
      /* fresh: every project builds once and records what it saw */
    }
    const newStamps: Record<string, string> = {};
    for (const info of relevant.values()) {
      newStamps[toRepoRelative(this.repoRoot, info.csproj)] = projectStamp(info);
    }
    // What NuGet restored each project's assets from (see restoreToken). The
    // per-project build runs with -restore:false for speed, and a build with
    // stale assets compiles and runs against the PREVIOUS package versions:
    // a Directory.Packages.props bump would go green on the old package.
    const restoreStamps = this.readRestoreStamps();
    const newRestore = new Map<string, { token: string; newest: number }>();
    for (const info of relevant.values()) {
      newRestore.set(toRepoRelative(this.repoRoot, info.csproj), this.restoreToken(info));
    }
    const needsRestore = (info: ProjectInfo): boolean => {
      const rel = toRepoRelative(this.repoRoot, info.csproj);
      return restoreStamps[rel] !== newRestore.get(rel)!.token;
    };
    // Read once per project, and again after this run builds it.
    const surfaces = new Map<string, string>();
    const referenceSurfaces = (info: ProjectInfo): Record<string, string> => {
      const seen: Record<string, string> = {};
      for (const ref of info.references) {
        const dep = graph.projects.get(path.resolve(ref).toLowerCase());
        if (!dep) continue;
        const depRel = toRepoRelative(this.repoRoot, dep.csproj);
        if (!surfaces.has(depRel)) surfaces.set(depRel, this.apiSurface(dep));
        seen[depRel] = surfaces.get(depRel)!;
      }
      return seen;
    };
    const needsBuild = (info: ProjectInfo): boolean => {
      const rel = toRepoRelative(this.repoRoot, info.csproj);
      if (stamps[rel] !== newStamps[rel]) return true;
      // Restore inputs of a referenced project moved (a package bump in a
      // library's csproj): this project's assets and output dir carry the
      // library's packages too.
      if (needsRestore(info)) return true;
      const compiledAgainst = refStamps[rel];
      if (!compiledAgainst) return true;
      const now = referenceSurfaces(info);
      return Object.keys(now).some((dep) => compiledAgainst[dep] !== now[dep]);
    };
    // Nothing to compile does not mean nothing to do: a library this run's
    // test projects share may have been rebuilt for some OTHER test project.
    if (![...relevant.values()].some(needsBuild)) return this.refreshDependencyCopies(testRels, false);

    // Dependency order (referenced before referencing), over the whole
    // closure: whether a dependent needs building is only known once the
    // projects it references have been built.
    const order: ProjectInfo[] = [];
    const visiting = new Set<string>();
    const visit = (info: ProjectInfo) => {
      const key = path.resolve(info.csproj).toLowerCase();
      if (visiting.has(key)) return;
      visiting.add(key);
      for (const ref of info.references) {
        const dep = graph.projects.get(path.resolve(ref).toLowerCase());
        if (dep) visit(dep);
      }
      order.push(info);
    };
    for (const info of relevant.values()) visit(info);

    const binlogDir = path.join(cacheDirFor(this.repoRoot), "binlogs");
    fs.mkdirSync(binlogDir, { recursive: true });
    const binlogsPath = path.join(cacheDirFor(this.repoRoot), "binlogs.json");
    let binlogs: Record<string, string> = {};
    try {
      binlogs = JSON.parse(fs.readFileSync(binlogsPath, "utf8"));
    } catch {
      /* fresh */
    }
    // A build in flight is never killed when the run is superseded: it is
    // allowed to finish, and the abort takes effect before the next project.
    // Killing the msbuild client does not stop the compile it started — the
    // MSBuild server and the compiler server carry on — and that orphaned
    // compile writes its output seconds later, built from the sources as they
    // were BEFORE the superseding save. An output newer than the edited
    // source is exactly what msbuild reads as "up to date": the next build
    // skips the compile and the tests run the previous edit, green. Waiting
    // costs the superseding save at most the rest of one project's build;
    // the shadow is not synced again until this returns.
    const built: Array<{ info: ProjectInfo; relKey: string; binlog: string }> = [];
    for (const info of order) {
      if (signal?.aborted) return false;
      if (!needsBuild(info)) continue;
      const relKey = toRepoRelative(this.repoRoot, info.csproj);
      const surfacesSeen = referenceSurfaces(info); // what this compile is about to reference
      // The binlog is the hot-patch baseline material for this project.
      const binlog = path.join(binlogDir, info.name + ".binlog");
      const restore = needsRestore(info);
      if (restore) this.logSink(`minimal build: restoring ${info.name} (package or MSBuild settings changed)`);
      this.markBuildInFlight([relKey]);
      const res = this.msbuildImpl
        ? await this.msbuildImpl(this.shadowPath(info.csproj), binlog, restore)
        : await exec(
            "dotnet",
            [
              "msbuild",
              this.shadowPath(info.csproj),
              "-t:Build",
              "-p:BuildProjectReferences=false",
              restore ? "-restore" : "-restore:false",
              "-nologo",
              "-v:q",
              `-bl:${binlog}`,
            ],
            this.shadow!.dir,
            10 * 60 * 1000
            // Deliberately not abortable: see above the loop.
          );
      // Something else may still have cut it off (the CLI kills its whole
      // process tree on --timeout and on a signal): an aborted run whose
      // build did not exit cleanly keeps its in-flight mark, and the next
      // build starts by cleaning up after it (recoverAbandonedBuild).
      if (!signal?.aborted || res.code === 0) this.clearBuildInFlight(res.code === 0 ? [relKey] : []);
      if (signal?.aborted) return false;
      if (res.code !== 0) {
        // The raw compiler output used to be silently discarded here; keep it
        // in the log and turn its errors into editor diagnostics.
        const raw = (res.stdout ?? "") + (res.stderr ?? "");
        if (raw.trim()) this.logSink(raw);
        this.emitBuildDiagnostics(relKey, raw);
        this.logSink(`minimal build failed for ${info.name}; falling back to full builds`);
        return false;
      }
      // A clean build still carries warnings; parsing (rather than clearing)
      // sets those and retires everything else for this project.
      this.emitBuildDiagnostics(relKey, (res.stdout ?? "") + (res.stderr ?? ""));
      // Record the stamp only when every source predates the overlay sync:
      // this build compiled the shadow copy, and an edit that landed after the
      // sync is IN the stamp but NOT in the compiled source. Recording it
      // would mark the project up to date forever while its dll predates the
      // edit — dependents then rebuild against an API surface the binary
      // doesn't have (MissingMethodException at test runtime, #16). Dropping
      // the row instead costs one re-build of this project on the next run.
      if (stampNewestMs(newStamps[relKey]) < this.syncedAtMs) {
        stamps[relKey] = newStamps[relKey];
      } else {
        delete stamps[relKey];
      }
      // Same guard for the restore token: only a restore that saw every input.
      const r = newRestore.get(relKey)!;
      if (r.newest < this.syncedAtMs) restoreStamps[relKey] = r.token;
      else delete restoreStamps[relKey];
      refStamps[relKey] = surfacesSeen;
      surfaces.delete(relKey);
      built.push({ info, relKey, binlog });
    }

    // Baseline material must embed sources (a raw binlog reads files from
    // disk at load time — by then they hold the NEXT edit). Snapshot now,
    // while the shadow still matches this build. A zero-call binlog means the
    // build was an up-to-date no-op (e.g. an mtime-only touch): the compiler
    // never ran, the dll is unchanged, and the previous baseline stays valid —
    // replacing it with an empty complog would poison the fast path.
    if (this.hotpatch) {
      const fresh: Array<{ info: ProjectInfo; complog: string }> = [];
      for (const b of built) {
        const complog = b.binlog.replace(/\.binlog$/, ".complog");
        const calls = await this.hotpatch.snapshot(b.binlog, complog);
        if (calls === null) {
          delete binlogs[b.relKey];
          recordBaselineDll(this.repoRoot, b.relKey, null);
        } else if (calls > 0) {
          binlogs[b.relKey] = complog;
          fresh.push({ info: b.info, complog });
          // Which dll this baseline describes: a later session reuses the
          // pair only while the dll is still byte-for-byte this one.
          recordBaselineDll(this.repoRoot, b.relKey, findBuiltDll(this.shadow!.dir, b.info, this.repoRoot) ?? null);
        }
        // calls === 0: keep the previous baseline untouched.
      }
      // Real recompiles invalidate loaded baselines and generation chains;
      // reset BEFORE preloading so the fresh baselines survive it. No-op
      // builds reset nothing — warm baselines stay warm.
      if (fresh.length > 0) {
        this.hotpatch.reset();
        // Warm EVERY baseline project, not just the freshly built: the merged
        // session refuses mid-epoch loads (#22), so the solution must be
        // complete at epoch start for cross-project emits to see dependents.
        const graph = this.projectGraph();
        for (const [relKey, complog] of Object.entries(binlogs)) {
          const info = [...graph.projects.values()].find(
            (p) => toRepoRelative(this.repoRoot, p.csproj).toLowerCase() === relKey.toLowerCase()
          );
          if (!info) continue;
          const dll = findBuiltDll(this.shadow!.dir, info, this.repoRoot);
          if (dll) this.hotpatch.preload(info.csproj, complog, this.shadowPath(info.csproj), dll);
        }
      }
    }
    fs.writeFileSync(binlogsPath, JSON.stringify(binlogs));

    for (const rel of testRels) if (this.findTestDlls(rel).length === 0) return false;
    if (!(await this.refreshDependencyCopies(testRels, true))) return false;

    fs.mkdirSync(path.dirname(stampsPath), { recursive: true });
    fs.writeFileSync(stampsPath, JSON.stringify(stamps));
    fs.writeFileSync(refStampsPath, JSON.stringify(refStamps));
    this.writeRestoreStamps(restoreStamps);
    return true;
  }

  private restoreStampsPath(): string {
    return path.join(cacheDirFor(this.repoRoot), "restore-stamps.json");
  }

  private readRestoreStamps(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(this.restoreStampsPath(), "utf8"));
    } catch {
      return {}; // fresh: the first minimal build of each project restores once
    }
  }

  private writeRestoreStamps(stamps: Record<string, string>): void {
    try {
      fs.mkdirSync(path.dirname(this.restoreStampsPath()), { recursive: true });
      fs.writeFileSync(this.restoreStampsPath(), JSON.stringify(stamps));
    } catch {
      /* best-effort: a missing row costs one restore */
    }
  }

  /**
   * What a project's NuGet restore depends on, over its reference closure
   * (restore resolves the packages of referenced projects too): the csproj
   * files and every MSBuild file, rsp, global.json and nuget.config among
   * their fingerprinted sources and shared build inputs. `newest` is the
   * newest of their mtimes, for the post-sync guard.
   */
  private restoreToken(info: ProjectInfo): { token: string; newest: number } {
    const entries: string[] = [];
    let newest = 0;
    for (const p of referenceClosure(this.projectGraph(), [info])) {
      for (const [file, fp] of this.fingerprintsOf(p)) {
        if (!RESTORE_INPUT_RE.test(file)) continue;
        entries.push(`${file}=${fp}`);
        const m = Number(fp.split(":")[0]);
        if (m > newest) newest = m;
      }
    }
    const token = crypto.createHash("sha1").update([...new Set(entries)].sort().join("\n")).digest("hex").slice(0, 16);
    return { token, newest };
  }

  /**
   * After a build that restored (a plain `dotnet build`): the projects'
   * assets now match their restore inputs as fingerprinted at the sync, so
   * the next minimal build need not restore them again.
   */
  private recordRestored(projects: ProjectInfo[]): void {
    const stamps = this.readRestoreStamps();
    for (const info of projects) {
      const rel = toRepoRelative(this.repoRoot, info.csproj);
      const r = this.restoreToken(info);
      if (r.newest < this.syncedAtMs) stamps[rel] = r.token;
      else delete stamps[rel];
    }
    this.writeRestoreStamps(stamps);
  }

  /**
   * A token for the API surface of a project's current build: the content of
   * its reference assembly (obj/.../ref/X.dll), which the compiler rewrites
   * only when something visible to dependents changed — a body edit leaves
   * it byte-identical. A project that produces none (ProduceReferenceAssembly
   * off) answers with its implementation dll's size and mtime instead: every
   * recompile then counts as a surface change, which only costs its
   * dependents an incremental build.
   */
  private apiSurface(info: ProjectInfo): string {
    const objDir = path.join(this.shadowPath(info.dir), "obj");
    const name = `${info.assemblyName.toLowerCase()}.dll`;
    const refs: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 5) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p, depth + 1);
        else if (e.name.toLowerCase() === name && path.basename(dir).toLowerCase() === "ref") refs.push(p);
      }
    };
    walk(objDir, 0);
    const hash = crypto.createHash("sha1");
    if (refs.length > 0) {
      for (const f of refs.sort()) {
        try {
          hash.update(f).update(fs.readFileSync(f));
        } catch {
          hash.update(`${f}:unreadable:${Date.now()}`);
        }
      }
      return `ref:${hash.digest("hex")}`;
    }
    const parts = findBuiltDlls(this.shadow!.dir, info, this.repoRoot).map((dll) => {
      try {
        const st = fs.statSync(dll);
        return `${dll}:${st.size}:${st.mtimeMs}`;
      } catch {
        return `${dll}:missing`;
      }
    });
    return `impl:${parts.join("|") || "unbuilt"}`;
  }

  // ---- builds that were cut off ----
  //
  // A build this process started and did not see finish — killed with the
  // CLI's process tree on --timeout or a signal, or orphaned because the
  // process itself died mid-build — may still be compiling in the MSBuild
  // and compiler servers, and will write its output late, from sources that
  // have since changed (see the note in minimalBuild). The projects being
  // built are written down before each build and crossed off when it is seen
  // to finish; a mark found at the start of the next build means the outputs
  // of those projects cannot be trusted to be what msbuild thinks they are.

  private inFlightPath(): string {
    return path.join(cacheDirFor(this.repoRoot), "inflight-build.json");
  }

  private buildTimesPath(): string {
    return path.join(cacheDirFor(this.repoRoot), "build-times.json");
  }

  /** Longest build seen per project (ms): how long a cut-off build of it can keep running. */
  private longestBuilds(): Record<string, number> {
    try {
      return JSON.parse(fs.readFileSync(this.buildTimesPath(), "utf8"));
    } catch {
      return {};
    }
  }

  private inFlightSince = 0;

  private markBuildInFlight(rels: string[]): void {
    this.inFlightSince = Date.now();
    try {
      const longest = this.longestBuilds();
      const expectMs = Math.max(0, ...rels.map((rel) => longest[rel] ?? 0));
      fs.mkdirSync(path.dirname(this.inFlightPath()), { recursive: true });
      fs.writeFileSync(
        this.inFlightPath(),
        JSON.stringify({ pid: process.pid, at: this.inFlightSince, expectMs, projects: rels })
      );
    } catch {
      /* best effort */
    }
  }

  /** The build was seen to finish: cross it off, and remember how long it took. */
  private clearBuildInFlight(rels: string[] = []): void {
    try {
      fs.rmSync(this.inFlightPath(), { force: true });
      const took = Date.now() - this.inFlightSince;
      const longest = this.longestBuilds();
      let grew = false;
      for (const rel of rels) {
        if (took > (longest[rel] ?? 0)) {
          longest[rel] = took;
          grew = true;
        }
      }
      if (grew) fs.writeFileSync(this.buildTimesPath(), JSON.stringify(longest));
    } catch {
      /* ignore */
    }
  }

  /**
   * Clean up after a build that was cut off. Its compile cannot be stopped
   * from here without shutting down build servers other builds are using,
   * so it is waited out: it started when the mark was written and does the
   * work of one build of those projects, so it is given twice the longest
   * build seen for them (at least 15 s, at most 3 min in total) from that
   * moment — usually long past by the time the next run comes. Then the
   * marked projects' intermediate assemblies and build stamps are removed,
   * so the next build compiles them from the sources as they are now
   * instead of finding a late output "up to date".
   */
  private async recoverAbandonedBuild(): Promise<void> {
    let marked: string[];
    let quietAt: number;
    try {
      const mark = JSON.parse(fs.readFileSync(this.inFlightPath(), "utf8"));
      marked = Array.isArray(mark?.projects) ? mark.projects : [];
      const at = typeof mark?.at === "number" ? mark.at : Date.now();
      const expectMs = typeof mark?.expectMs === "number" ? mark.expectMs : 0;
      quietAt = at + Math.min(3 * 60_000, Math.max(15_000, 2 * expectMs) + 5_000);
    } catch {
      return; // no mark: the last build was seen to finish
    }
    const waitMs = this.msbuildImpl ? 0 : Math.max(0, quietAt - Date.now());
    this.logSink(
      `a previous build of ${marked.join(", ") || "this repository"} was cut off — rebuilding it from scratch` +
        (waitMs > 0 ? ` once it can no longer be running (${Math.ceil(waitMs / 1000)} s)` : "")
    );
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const stampsPath = path.join(cacheDirFor(this.repoRoot), "own-stamps.json");
    let stamps: Record<string, string> = {};
    try {
      stamps = JSON.parse(fs.readFileSync(stampsPath, "utf8"));
    } catch {
      /* none */
    }
    for (const rel of marked) {
      delete stamps[rel];
      const info = this.projectInfoFor(rel);
      if (!info) continue;
      const names = new Set([`${info.assemblyName.toLowerCase()}.dll`, `${info.assemblyName.toLowerCase()}.pdb`]);
      const walk = (dir: string, depth: number) => {
        if (depth > 5) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walk(p, depth + 1);
          else if (names.has(e.name.toLowerCase())) fs.rmSync(p, { force: true });
        }
      };
      walk(path.join(this.shadowPath(info.dir), "obj"), 0);
    }
    try {
      fs.writeFileSync(stampsPath, JSON.stringify(stamps));
    } catch {
      /* the stamps were unreadable anyway */
    }
    this.clearBuildInFlight();
  }

  /**
   * The copy step of a minimal build. The run's own test projects must end up
   * with current copies (false otherwise: the caller falls back to full
   * builds, which copy for themselves or fail visibly). After a real rebuild
   * (`everyTestProject`) the other test projects sharing the rebuilt library
   * get it too, and their testhosts — still holding the old one in memory —
   * are released, so no later run or delta can reach them in that state.
   */
  private async refreshDependencyCopies(testRels: Set<string>, everyTestProject: boolean): Promise<boolean> {
    const names = (dlls: string[]) => dlls.map((d) => path.basename(d, ".dll")).join(", ");
    const mine = this.dependencyCopies(testRels, true);
    if (!everyTestProject && mine.stale.length > 0) {
      this.logSink(`${names(mine.stale)}: a referenced project was rebuilt since the last run here — copies refreshed`);
    }
    if (everyTestProject) {
      const others = testProjects(this.projectGraph())
        .map((p) => toRepoRelative(this.repoRoot, p.csproj))
        .filter((rel) => !testRels.has(rel));
      // Hosts first, copies second: a host holds the old library in memory
      // and, on Windows, holds its file open — the replace would fail.
      const behind = this.dependencyCopies(others, false).stale;
      for (const dll of behind) {
        if (this.sessions?.available) await this.sessions.release(dll);
        await this.mtpSessions?.release(dll);
      }
      if (behind.length > 0) {
        const theirs = this.dependencyCopies(others, true);
        this.logSink(
          `rebuilt references also copied to ${names(theirs.stale)} (not in this run); their testhosts restart` +
            (theirs.failed.length > 0 ? ` — NOT refreshed: ${names(theirs.failed)} (repaired or failed when it next runs)` : "")
        );
      }
    }
    return mine.failed.length === 0;
  }

  /**
   * Run the affected set inside the shadow worktree. Abort via `signal` to
   * supersede. Minimal rebuild happens up front, test runs go `--no-build` in
   * parallel across projects, and classes that failed last time run in a first
   * quick pass so red results surface early.
   * `onPartial` streams each test invocation's outcomes as it finishes.
   */
  async runAffected(
    affected: AffectedSet,
    signal?: AbortSignal,
    onPartial?: (outcomes: TestOutcome[]) => void
  ): Promise<RunResult> {
    if (!this.shadow) await this.prepare();
    const outcomes: TestOutcome[] = [];
    const gaps: RunGap[] = [];
    let output = "";
    let ok = true;
    const why = fallbackDetail(affected);
    if (why) this.logSink(why);

    // Group mapped classes by owning test project.
    const byProject = new Map<string, string[]>();
    for (const cls of affected.classes) {
      const csproj = this.map.entry(cls)?.csproj ?? affected.classOwners?.[cls];
      if (!csproj) continue;
      if (!byProject.has(csproj)) byProject.set(csproj, []);
      byProject.get(csproj)!.push(cls);
    }
    const fallbackRel = affected.fallbackProjects.map((p) => toRepoRelative(this.repoRoot, p.csproj));

    const allRels = new Set([...byProject.keys(), ...fallbackRel]);
    const tStart = Date.now();

    // Fast path first: edits Roslyn's EnC engine accepts (method bodies,
    // added methods/fields/types, lambdas) become deltas patched into the
    // live warm testhosts — no build, no restart, milliseconds. Any miss
    // (rude edit, API-surface change, cold host, missing binlog) falls
    // through, logging why.
    // This must run BEFORE the Windows session release below: releasing kills
    // the warm hosts the fast path patches into.
    let fastPatched = false;
    let fastSkip = ""; // why the fast path was not even attempted
    if (affected.changedFiles.length === 0) fastSkip = "no-changed-files";
    // A changed data file reaches the tests only through the build, which
    // refreshes the output copy they read; a delta cannot carry it.
    else if ((affected.inputFiles?.length ?? 0) > 0) fastSkip = "data-files";
    // Without warm MTP sessions, MTP invocations run in FRESH processes that
    // load the assemblies on disk — a hot patch pushed to warm hosts would
    // never reach them and the MTP tests would run stale code green. With
    // warm sessions the resident apps carry the startup hook and register as
    // patchable hosts, so the generic host checks below apply to them too.
    else if (
      !this.mtpSessions?.available &&
      [...allRels].some((rel) => this.projectInfoFor(rel)?.usesMtpRunner)
    )
      fastSkip = "mtp-project";
    else if (!this.sessions?.available) fastSkip = "sessions-unavailable";
    else if (!this.hotpatch) fastSkip = "hotpatch-unavailable";
    else {
      this.hotpatch.shadowDir = this.shadow!.dir;
      let binlogs: Record<string, string> = {};
      try {
        binlogs = JSON.parse(
          fs.readFileSync(path.join(cacheDirFor(this.repoRoot), "binlogs.json"), "utf8")
        );
      } catch {
        /* none yet */
      }
      // No testhost alive (first save after a reopen, or after an idle
      // release): when the previous session's build is provably still
      // current, start hosts on it and let this save go out as a delta
      // instead of paying for an msbuild that would reproduce the cache.
      const cold = await this.coldStart(allRels, affected.changedFiles, signal);
      // A test project whose output dir holds an older copy of a library
      // than the library's own build (rebuilt for another test project, or
      // behind the tool's back) would run that copy: its host loaded it, and
      // no delta changes that. The build path refreshes the copy, which
      // restarts the host.
      const staleCopies = cold.blocked ? [] : this.dependencyCopies(allRels, false).stale;
      if (cold.blocked) fastSkip = "cold-testhost";
      else if (staleCopies.length > 0) {
        this.logSink(
          `hotpatch: ${staleCopies.map((d) => path.basename(d, ".dll")).join(", ")} ` +
            `holds an older copy of a referenced project — using build path`
        );
      } else {
        // The delta must carry every file that differs from what the hosts
        // hold, not just the ones this save names: a change nobody reported
        // (see builtSources) would otherwise stay out of the hosts for good
        // while its tests keep passing on the old code.
        const pending = this.unaccountedChanges(allRels);
        const named = new Set(affected.changedFiles);
        const unnamed = pending.files.filter((f) => !named.has(f));
        if (pending.unverified) {
          this.logSink(`hotpatch: no build of ${pending.unverified} seen this session — using build path`);
        } else {
          if (unnamed.length > 0) {
            this.logSink(
              `hotpatch: ${unnamed.length} file(s) changed without a save reaching this run ` +
                `(${unnamed.slice(0, 5).join(", ")}${unnamed.length > 5 ? ", …" : ""}) — included`
            );
          }
          const files = [...affected.changedFiles, ...unnamed];
          fastPatched = await this.hotpatch.tryFastPath(files, this.projectGraph(), binlogs).catch(() => false);
          if (fastPatched) this.recordPatchedSources(files);
        }
      }
      // Hosts started on the strength of that proof must not outlive a save
      // that then needs a build after all (rude edit, compile error): were
      // the build to fail, they would still be running the old code when the
      // next save arrives. Without them that save builds, as it always did.
      if (!fastPatched) for (const dll of cold.startedDlls) await this.sessions.release(dll);
    }

    // Build phase, minimal-rebuild strategy:
    //   1. Rebuild ONLY projects whose OWN sources changed since their last
    //      successful shadow build (BuildProjectReferences=false keeps MSBuild
    //      from re-walking the whole reference graph).
    //   2. Fan rebuilt dependency dlls into the involved test projects' output
    //      dirs by file copy — milliseconds instead of test-project rebuilds.
    // Any build failure falls back to the plain full `dotnet build` of the
    // involved test projects, which is always correct.
    let buildMs = 0;
    let failedBuildRels: string[] = [];
    // File capture: the hook rides along on the build path's test processes
    // (warm sessions carry it from their runsettings). Built once, shared.
    const capturePending = this.captureEnvForRun();
    if (!fastPatched) {
      // Windows keeps loaded assemblies locked — and every warm testhost
      // locks its dependency dlls too, not just its own test dll, so ALL
      // sessions must let go before a shared project can rebuild. The EnC
      // engine also reads baseline modules from disk; dropping its sessions
      // releases those handles too.
      if (process.platform === "win32") {
        if (this.sessions?.available) await this.sessions.releaseAll();
        await this.mtpSessions?.releaseAll(); // resident MTP apps lock their dlls too
        this.hotpatch?.reset();
      }
      // The build is the long pole of a cold run; the session helper
      // (vstest.console) and the delta service take about as long to come up
      // as msbuild takes to start. Spawn them now instead of after it. Only
      // the processes: testhosts load the dlls this build is about to write.
      if (!fastSkip && allRels.size > 0) {
        void this.sessions?.ensureStarted().catch(() => false);
        this.hotpatch?.prestart();
      }
      const tBuild = Date.now();
      const built = await this.buildProjects(allRels, signal);
      buildMs = Date.now() - tBuild;
      ok = ok && built.ok;
      output += built.output;
      failedBuildRels = built.failedRels;
    }
    // A warm test host keeps what earlier runs left in static state: a
    // cache filled from a data file (Lazy<T>, a static field) would keep
    // serving the old content after the file changed. The hosts of the test
    // projects a data-file change runs start fresh.
    if (!fastPatched && (affected.inputFiles?.length ?? 0) > 0) {
      for (const rel of allRels) {
        for (const dll of this.findTestDlls(rel)) {
          if (this.sessions?.available) await this.sessions.release(dll).catch(() => undefined);
          await this.mtpSessions?.release(dll).catch(() => undefined);
        }
      }
    }
    const tTest = Date.now();
    const capEnv = await capturePending;
    /** Test projects that ran this time: any invocation unfiltered, every invocation exited 0. */
    const ran = new Map<string, { full: boolean; ok: boolean }>();
    /**
     * Test projects with an invocation that timed out or reported nothing:
     * its processes were killed or said nothing, so what their capture files
     * hold is incomplete and no class of the project may count as observed.
     */
    const gapped = new Set<string>();

    // Failure-first: split mapped classes into a quick red pass and the rest.
    const failedNow = affected.classes.filter((c) => this.lastFailures.has(c));
    const passes: Array<Array<{ rel: string; filter?: string }>> = [];
    const invocationsFor = (pick: (cls: string) => boolean) => {
      const list: Array<{ rel: string; filter?: string; classes?: string[] }> = [];
      for (const [rel, classes] of byProject) {
        const subset = classes.filter(pick);
        if (subset.length > 0) list.push({ rel, filter: classFilter(subset), classes: subset });
      }
      return list;
    };
    if (failedNow.length > 0) passes.push(invocationsFor((c) => this.lastFailures.has(c)));
    passes.push([
      ...invocationsFor((c) => failedNow.length === 0 || !this.lastFailures.has(c)),
      ...fallbackRel.map((rel) => ({ rel, filter: undefined })),
    ]);

    // After a hot patch the dlls on disk are OLDER than the code under test:
    // only the patched hosts hold it. Anything that would run this
    // invocation in a fresh process (a session that is gone, the dotnet-test
    // fallback) must not; the whole run is redone on the build path instead.
    const patchedOnly = fastPatched && (this.hotpatch?.generation ?? 0) > 0;
    let unpatchedProcess = "";
    type InvocationResult = {
      ok: boolean;
      outcomes: TestOutcome[];
      output: string;
      skippedBuild?: boolean;
      gaps?: RunGap[];
    };
    const gapsOf = (results: Array<{ gap?: RunGap }>): RunGap[] | undefined => {
      const g = results.flatMap((r) => (r.gap ? [r.gap] : []));
      return g.length > 0 ? g : undefined;
    };
    const runInvocation = async (inv: { rel: string; filter?: string; classes?: string[] }): Promise<InvocationResult> => {
      const skips = this.buildFailureSkips(failedBuildRels, inv.rel, inv.classes);
      if (skips) {
        this.logSink(`${inv.rel}: build failed — tests skipped, stale binaries not run`);
        // ok stays governed by built.ok; the skips themselves aren't failures.
        return { ok: true, outcomes: skips, output: "", skippedBuild: true };
      }
      // MTP project: vstest can't host it and it ignores TRX loggers, so it
      // runs through Testing.Platform surfaces instead. Preferred: the warm
      // server-mode session (resident app, per-class filtering by test node
      // uid, per-test outcomes — and, with the startup hook injected at
      // spawn, a patchable host). Fallback: execute the app per invocation
      // and synthesize outcomes from its console output.
      const info = this.projectInfoFor(inv.rel);
      if (info?.usesMtpRunner) {
        const dlls = this.findTestDlls(inv.rel);
        if (this.mtpSessions?.available && dlls.length > 0) {
          const results = [];
          for (const dll of dlls) {
            const r = await this.mtpSessions.runFilter(dll, this.shadow!.dir, inv.classes, signal);
            if (!r) {
              results.length = 0;
              break; // session miss: the exec path below covers every TFM
            }
            results.push(r);
          }
          if (results.length === dlls.length) {
            return {
              ok: results.every((r) => r.ok),
              outcomes: results.flatMap((r) => r.outcomes),
              output: results.map((r) => r.output).join(""),
              gaps: gapsOf(results),
            };
          }
        }
        if (patchedOnly) {
          unpatchedProcess ||= `${info.name} lost its warm session`;
          return { ok: true, outcomes: [], output: "" };
        }
        this.logSink(
          `${info.name}: MTP project — no warm session; running its Testing.Platform app per invocation`
        );
        if (dlls.length > 0) {
          const discovered = this.discoveredMethodsFor(inv.rel);
          const results = [];
          for (const dll of dlls) {
            const timeoutMs = testRunTimeoutMs();
            const r = await mtpRun(dll, this.shadow!.dir, signal, capEnv ?? undefined, timeoutMs);
            const parsed = parseMtpRunOutput(r.stdout + r.stderr);
            // Passes are synthesized from the discovery listing; a killed app
            // only proves the failures it printed before it died.
            const outcomes = mtpOutcomes(r.timedOut ? [] : discovered, parsed);
            // The app runs the whole project, so exit 0 with tests in its
            // summary covers every selected class. When the listing cannot
            // name their methods (NUnit, MSTest print display names), that
            // exit code is the evidence: one class-level result per class
            // (method === class, as for build-failure skips).
            const counts = parsed.counts;
            if (r.code === 0 && !r.timedOut && counts && counts.total > 0) {
              for (const cls of classesWithoutResults(inv.classes ?? [], outcomes)) {
                const passed = counts.succeeded > 0;
                outcomes.push({ classFqn: cls, method: cls, passed, skipped: !passed });
              }
            }
            results.push({
              ok: r.code === 0,
              outcomes,
              output: r.stdout + r.stderr,
              gap: r.timedOut
                ? {
                    kind: "timeout" as const,
                    target: inv.rel,
                    detail:
                      `${path.basename(dll)} (Testing.Platform app) ran longer than the ${formatSeconds(timeoutMs)} ` +
                      "test-run timeout (IMPACT_TEST_TIMEOUT) and was killed",
                  }
                : undefined,
            });
          }
          return {
            ok: results.every((r) => r.ok),
            outcomes: results.flatMap((r) => r.outcomes),
            output: results.map((r) => r.output).join(""),
            gaps: gapsOf(results),
          };
        }
        // No built app found: fall through to dotnet test, whose exit code
        // is still correct for MTP even though it produces no TRX outcomes.
      }
      // Preferred: warm test sessions (milliseconds of dispatch) — one per
      // built TFM, so multi-targeted test projects run every framework, same
      // as `dotnet test` would. Falls back to dotnet test on any
      // unavailability (which also covers every TFM).
      if (this.sessions?.available) {
        const dlls = this.findTestDlls(inv.rel);
        const results = [];
        for (const dll of dlls) {
          const r = await this.sessions.runFilter(dll, inv.filter, signal);
          if (!r) {
            results.length = 0;
            break; // any session miss: run the whole invocation via dotnet test
          }
          results.push(r);
        }
        if (dlls.length > 0 && results.length === dlls.length) {
          return {
            ok: results.every((r) => r.ok),
            outcomes: results.flatMap((r) => r.outcomes),
            output: results.map((r) => r.output).join(""),
            gaps: gapsOf(results),
          };
        }
      }
      if (patchedOnly) {
        unpatchedProcess ||= `${info?.name ?? inv.rel} lost its warm testhost`;
        return { ok: true, outcomes: [], output: "" };
      }
      return this.dotnetTest(
        this.shadowPath(path.join(this.repoRoot, inv.rel)),
        [...(inv.filter ? ["--filter", inv.filter] : []), "--no-build", ...dotnetTestEnvArgs(capEnv)],
        signal
      );
    };

    for (const invocations of passes) {
      if (signal?.aborted) break;
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, invocations.length) }, async () => {
          for (;;) {
            if (signal?.aborted) return;
            const i = next++;
            if (i >= invocations.length) return;
            const res = await runInvocation(invocations[i]);
            if (!res.skippedBuild) {
              const before = ran.get(invocations[i].rel);
              ran.set(invocations[i].rel, {
                full: (before?.full ?? false) || invocations[i].filter === undefined,
                ok: (before?.ok ?? true) && res.ok,
              });
            }
            ok = ok && (res.ok || signal?.aborted === true);
            output += res.output;
            outcomes.push(...res.outcomes);
            if (res.gaps && !signal?.aborted) gaps.push(...res.gaps);
            if (res.gaps) gapped.add(invocations[i].rel);
            if (res.outcomes.length > 0) onPartial?.(res.outcomes);
          }
        })
      );
    }

    // Same rule for a host the test platform replaced on its own (the old
    // one crashed or was killed): it registered after the delta went out.
    // A timed-out invocation is not rerun: its hung test would only hang
    // again; the run reports the timeout instead.
    if (patchedOnly && !signal?.aborted && !gaps.some((g) => g.kind === "timeout")) {
      unpatchedProcess ||= this.hotpatch!.unpatchedHost() ?? "";
      if (unpatchedProcess) {
        this.logSink(
          `${unpatchedProcess} after a hot patch — its results would come from the dlls on disk; ` +
            `rebuilding and running again`
        );
        this.hotpatch!.reset(); // ends the epoch and releases every host
        return this.runAffected({ ...affected, changedFiles: [] }, signal, onPartial);
      }
    }

    const now = Date.now();
    const fastLabel = fastPatched ? "hit" : fastSkip ? `off(${fastSkip})` : "miss";
    this.logSink(
      `timing: fastpath=${fastLabel} build=${buildMs}ms tests=${now - tTest}ms total=${now - tStart}ms`
    );

    // Remember failures for next run's quick pass (skip on cancel: partial data).
    if (!signal?.aborted) {
      for (const o of outcomes) {
        if (o.skipped) continue;
        if (o.passed) this.lastFailures.delete(o.classFqn);
        else this.lastFailures.add(o.classFqn);
      }
      this.saveLastFailures();
      recordRecentRuns(this.repoRoot, allRels);
      // What the test processes opened, as of the code this run tested.
      for (const rel of gapped) ran.delete(rel);
      this.ingestRun(tTest - 50, Math.min(tStart, this.syncedAtMs || tStart), ran, outcomes);
      // A build just loaded fresh baselines into a service that has yet to
      // emit anything: let it warm up now, after the results are in, rather
      // than inside the next save.
      if (!fastPatched) void this.hotpatch?.prime();
    }

    for (const g of gaps) this.logSink(`not verified: ${g.detail}`);
    return {
      ok,
      cancelled: signal?.aborted === true,
      ranClasses: affected.classes,
      fallbackProjects: affected.fallbackProjects.map((p) => p.name),
      outcomes,
      output,
      ...(gaps.length > 0 ? { gaps } : {}),
    };
  }

  /**
   * Start testhosts on the build a previous session left in the shadow and
   * load its baselines — but only after proving that build is still the code
   * on disk (see warm.ts for the three checks). `exemptRel` are the files
   * being saved: they may differ from the baseline, everything else may not.
   *
   * Covers every test project of the run that has no testhost yet — all of
   * them after a reopen or an idle release, or just the ones a bounded warm
   * start (or earlier runs) never touched. A host started later than a delta
   * would load the dll from disk and miss it, so a missing host may only be
   * added while no delta has been committed (generation 0); past that, or
   * when the proof fails, the result is `blocked`: the save must build, the
   * fast path would patch some hosts and run the rest stale.
   *
   * Returns the dlls whose hosts this call started, so the caller can take
   * them down again if the save ends up on the build path after all.
   */
  private async coldStart(
    testRels: Iterable<string>,
    exemptRel: string[],
    signal?: AbortSignal,
    quiet = false
  ): Promise<{ ok: boolean; blocked: boolean; reason: string; startedDlls: string[]; baselines: number }> {
    const hot = this.hotpatch;
    const sessions = this.sessions;
    if (!hot || !sessions?.available || !this.shadow) {
      return { ok: false, blocked: false, reason: "", startedDlls: [], baselines: 0 };
    }
    const live = hot.hasLiveHosts();
    const miss = (reason: string) => {
      if (reason && !quiet) this.logSink(`cold start: ${reason} — using build path`);
      // With other hosts alive, a test project left without one makes the
      // fast path unsafe, not merely unavailable.
      return { ok: false, blocked: live, reason, startedDlls: [] as string[], baselines: 0 };
    };

    // The run's test projects that have no current testhost.
    const roots: ProjectInfo[] = [];
    const dlls: string[] = [];
    let unbuilt = "";
    for (const rel of testRels) {
      const info = this.projectInfoFor(rel);
      // Resident MTP apps have their own session runner; not handled here.
      if (!info || info.usesMtpRunner) continue;
      const built = this.findTestDlls(rel);
      const cold: string[] = [];
      for (const dll of built) {
        if (!live || !(await sessions.warm(dll, { probe: true }))?.warm) cold.push(dll);
      }
      if (built.length === 0) unbuilt ||= info.name;
      else if (cold.length === 0) continue;
      roots.push(info);
      dlls.push(...cold);
    }
    if (roots.length === 0) return { ok: true, blocked: false, reason: "", startedDlls: [], baselines: 0 };
    if (unbuilt) return miss(`${unbuilt} is not built`);
    if (!live && !this.reusePreviousBuild) return miss("");
    if (live && hot.generation > 0) {
      return miss(`${roots[0].name} has no testhost and deltas are already committed`);
    }
    // Only saves of existing C# files can become deltas at all.
    if (!exemptRel.every((f) => f.endsWith(".cs") && fs.existsSync(path.join(this.repoRoot, f)))) return miss("");

    const check = reusableBuild({
      repoRoot: this.repoRoot,
      shadowDir: this.shadow.dir,
      projects: referenceClosure(this.projectGraph(), roots),
      exemptRel,
      testOutDirs: dlls.map((d) => path.dirname(d)),
    });
    if (!check.ok) return miss(check.reason);

    // Nothing is running, so nothing is patched: whatever generation state
    // an earlier epoch left behind (hosts since released or killed)
    // describes processes that no longer exist.
    hot.shadowDir = this.shadow.dir;
    if (!live) hot.reset();

    // Hosts and baselines come up side by side; the content proof (3) runs
    // inside the loads. Hosts are only KEPT if every load passes.
    const started: string[] = [];
    let reason = "";
    const t0 = Date.now();
    let hostsMs = 0;
    let loadsMs = 0;
    const exemptShadow = exemptRel.map((f) => path.join(this.shadow!.dir, f));
    const hostsUp = (async () => {
      for (const dll of dlls) {
        if (signal?.aborted) return false;
        const r = await sessions.warm(dll);
        if (r?.started) started.push(dll);
        if (!r?.warm) {
          reason ||= `no warm testhost for ${path.basename(dll)}`;
          return false;
        }
      }
      return true;
    })();
    let baselines = 0;
    const loaded = (async () => {
      for (const p of check.projects) {
        if (!p.complog) continue;
        if (signal?.aborted) return false;
        const r = await hot.loadVerified(p.info.csproj, p.complog, this.shadowPath(p.info.csproj), p.dll, exemptShadow);
        if (!r.ok) {
          reason ||= `${p.info.name}: ${r.reason ?? "baseline refused"}`;
          return false;
        }
        if (p.adoptDll) recordBaselineDll(this.repoRoot, p.rel, p.dll);
        baselines++;
      }
      return true;
    })();
    const [hostsOk, loadsOk] = await Promise.all([
      hostsUp.finally(() => (hostsMs = Date.now() - t0)),
      loaded.finally(() => (loadsMs = Date.now() - t0)),
    ]);
    if (!hostsOk || !loadsOk || signal?.aborted) {
      for (const dll of started) await sessions.release(dll);
      return miss(signal?.aborted ? "" : reason);
    }
    if (!quiet) {
      this.logSink(
        `cold start: previous build verified — ${started.length} testhost(s) in ${hostsMs}ms, ` +
          `${baselines} baseline(s) in ${loadsMs}ms`
      );
    }
    // Proven: these dlls are the sources on disk, the files being saved
    // aside — those stay as they were recorded (or unrecorded) and so join
    // the delta.
    this.recordBuiltSources(check.projects.map((p) => p.info), new Set(exemptRel));
    return { ok: true, blocked: false, reason: "", startedDlls: started, baselines };
  }

  /**
   * With NO testhost alive (first save after a reopen or an idle release),
   * hot-patch that save onto the previous session's build when it is provably
   * current, instead of building (dotnetImpact.reusePreviousBuild). Off by
   * default: measured, the build is the faster way through that one save —
   * a fresh delta service compiles the edited project from cold, in process,
   * where msbuild has a warm compiler server — and the reuse only pays off
   * from the second save on. Hosts missing while others are alive are a
   * different matter and are always handled (see coldStart).
   */
  reusePreviousBuild = false;

  /**
   * Opt-in startup warm-up (dotnetImpact.warmStart): bring up testhosts and
   * baselines BEFORE the first save, for the test projects most likely to
   * run — owners of the last failures, then the most recently run — up to
   * `maxHosts` hosts. Each costs resident memory until released, which is
   * why this is off by default; without it the first save does the same work
   * on demand for exactly the projects it needs.
   *
   * Same proof as the cold first save, per test project. Projects that are
   * behind their sources (the usual state after a session of hot-patched
   * edits) get the minimal build first, so the proof can hold; a project
   * whose closure still fails it is left cold and takes the build path.
   * Abort `signal` to preempt (a save arrived): a build in flight is killed,
   * the project in flight is rolled back, finished ones stay. The caller
   * holds the shadow lock, as for a run.
   */
  async warmStart(
    opts: { maxHosts?: number; signal?: AbortSignal; /** false: never build, only reuse */ build?: boolean } = {}
  ): Promise<WarmStartResult> {
    const t0 = Date.now();
    const result: WarmStartResult = { hosts: 0, baselines: 0, ms: 0, cancelled: false, skipped: [] };
    const finish = (): WarmStartResult => {
      result.ms = Date.now() - t0;
      result.cancelled = opts.signal?.aborted === true;
      this.logSink(
        `warm start: ${result.hosts} hosts, ${result.baselines} baselines in ${result.ms} ms` +
          (result.cancelled ? " (cancelled)" : "") +
          (result.skipped.length > 0
            ? ` — left cold: ${result.skipped.map((s) => `${s.project} (${s.reason})`).join("; ")}`
            : "")
      );
      return result;
    };
    if (!this.hotpatch || !this.sessions?.available) return finish();
    // Mirror the tree first: stamps are judged against, and a build would
    // compile, what the shadow holds.
    await this.prepare();
    // With hosts already up (a run got in first) there is nothing cold to warm.
    if (this.hotpatch.hasLiveHosts()) return finish();
    this.hotpatch.reset(); // no host alive: no epoch to preserve

    const rels = testProjects(this.projectGraph())
      .filter((p) => !p.usesMtpRunner)
      .map((p) => toRepoRelative(this.repoRoot, p.csproj));
    const failing = new Set<string>();
    for (const cls of this.lastFailures) {
      const owner = this.map.entry(cls)?.csproj;
      if (owner) failing.add(owner);
    }
    const maxHosts = Math.max(0, opts.maxHosts ?? 2);
    const seenBaselines = new Set<string>();
    const picked: string[] = [];
    let planned = 0;
    for (const rel of warmOrder(rels, failing, recentRuns(this.repoRoot))) {
      const dllCount = this.findTestDlls(rel).length;
      if (dllCount === 0) continue; // never built: nothing to reuse
      if (planned + dllCount > maxHosts) {
        result.skipped.push({ project: this.projectInfoFor(rel)?.name ?? rel, reason: "host limit" });
        continue;
      }
      planned += dllCount;
      picked.push(rel);
    }

    // A session usually ends on hot-patched edits: sources newer than the
    // dlls, so nothing verifies. Bring those projects up to date first — the
    // same minimal build the first save would have run, moved off the save.
    // Before any host exists, so nothing holds the dlls it rewrites.
    if (opts.build !== false) {
      const stale = picked.filter((rel) => {
        const info = this.projectInfoFor(rel);
        return (
          !!info &&
          !reusableBuild({
            repoRoot: this.repoRoot,
            shadowDir: this.shadow!.dir,
            projects: referenceClosure(this.projectGraph(), [info]),
            exemptRel: [],
            testOutDirs: this.findTestDlls(rel).map((d) => path.dirname(d)),
          }).ok
        );
      });
      if (stale.length > 0 && !opts.signal?.aborted) {
        const tBuild = Date.now();
        const built = await this.minimalBuild(new Set(stale), opts.signal);
        this.logSink(
          `warm start: ${stale.length} test project(s) were behind their sources — ` +
            `${built ? "rebuilt" : "build did not finish"} in ${Date.now() - tBuild} ms`
        );
      }
    }

    for (const rel of picked) {
      if (opts.signal?.aborted) break;
      const name = this.projectInfoFor(rel)?.name ?? rel;
      const r = await this.warmOne(rel, opts.signal);
      if (r.ok) {
        result.hosts += r.startedDlls.length;
        for (const b of r.baselineRels) seenBaselines.add(b);
      } else if (r.reason) result.skipped.push({ project: name, reason: r.reason });
    }
    result.baselines = seenBaselines.size;
    // The first delta of a fresh service pays for the session start and the
    // projects' compilations; with hosts up, pay that here too.
    if (result.hosts > 0 && !opts.signal?.aborted) await this.hotpatch.prime();
    return finish();
  }

  /** warmStart's unit of work: one test project, hosts kept only if its whole closure verifies. */
  private async warmOne(
    rel: string,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; reason: string; startedDlls: string[]; baselineRels: string[] }> {
    const hot = this.hotpatch!;
    const sessions = this.sessions!;
    const info = this.projectInfoFor(rel);
    const dlls = this.findTestDlls(rel);
    if (!info) return { ok: false, reason: "", startedDlls: [], baselineRels: [] };
    const check = reusableBuild({
      repoRoot: this.repoRoot,
      shadowDir: this.shadow!.dir,
      projects: referenceClosure(this.projectGraph(), [info]),
      exemptRel: [],
      testOutDirs: dlls.map((d) => path.dirname(d)),
    });
    if (!check.ok) return { ok: false, reason: check.reason, startedDlls: [], baselineRels: [] };
    hot.shadowDir = this.shadow!.dir;
    const baselineRels: string[] = [];
    for (const p of check.projects) {
      if (!p.complog) continue;
      if (signal?.aborted) return { ok: false, reason: "", startedDlls: [], baselineRels: [] };
      const r = await hot.loadVerified(p.info.csproj, p.complog, this.shadowPath(p.info.csproj), p.dll, []);
      if (!r.ok) {
        return { ok: false, reason: `${p.info.name}: ${r.reason ?? "baseline refused"}`, startedDlls: [], baselineRels: [] };
      }
      if (p.adoptDll) recordBaselineDll(this.repoRoot, p.rel, p.dll);
      baselineRels.push(p.rel);
    }
    // Verified first, hosts second: an aborted warm-up never leaves a host
    // whose closure was not proven.
    const started: string[] = [];
    for (const dll of dlls) {
      const r = signal?.aborted ? null : await sessions.warm(dll);
      if (r?.started) started.push(dll);
      if (!r?.warm) {
        for (const d of started) await sessions.release(d);
        return { ok: false, reason: signal?.aborted ? "" : "testhost did not start", startedDlls: [], baselineRels };
      }
    }
    this.recordBuiltSources(check.projects.map((p) => p.info));
    return { ok: true, reason: "", startedDlls: started, baselineRels };
  }

  /**
   * Give back what the warm processes hold (dotnetImpact.idleReleaseMinutes):
   * session helper, vstest.console, every testhost, the delta service and its
   * loaded baselines. Nothing is lost that the next save cannot rebuild — it
   * finds no live host and starts cold: the reuse proof if the tree still
   * matches the last build, the build path otherwise (edits that were only
   * ever hot-patched are in the sources but not in the dlls, which is exactly
   * what the proof's content check refuses).
   */
  releaseWarmProcesses(): void {
    this.hotpatch?.reset();
    this.hotpatch?.dispose();
    this.sessions?.dispose();
    void this.mtpSessions?.releaseAll();
  }

  /** Minimal-rebuild first; any failure falls back to plain builds of the test projects. */
  /**
   * Build the given projects (repo-relative csproj paths) inside the shadow.
   * Foreground runs do this before measuring; background refreshes assume the
   * shadow is current. Exposed so out-of-band edits (watch path, tests) can
   * bring the shadow up to date before a re-measurement.
   */
  async buildShadowProjects(rels: Iterable<string>): Promise<{ ok: boolean; failedRels: string[] }> {
    if (!this.shadow) await this.prepare();
    const r = await this.buildProjects(new Set(rels));
    return { ok: r.ok, failedRels: r.failedRels };
  }

  private async buildProjects(
    allRels: Set<string>,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; output: string; failedRels: string[] }> {
    let ok = true;
    let output = "";
    const failedRels: string[] = [];
    // Looked at before anything compiles: what this build is about to turn
    // into dlls (see builtSources).
    for (const info of this.projectsFeeding(allRels)) this.fingerprintsOf(info);
    let fullBuild = false;
    if (!(await this.minimalBuild(allRels, signal))) {
      fullBuild = true;
      for (const rel of allRels) {
        if (signal?.aborted) break;
        this.markBuildInFlight(this.relClosure(rel));
        const res = await exec(
          "dotnet",
          ["build", this.shadowPath(path.join(this.repoRoot, rel)), "--nologo", "--verbosity", "quiet"],
          this.shadow!.dir,
          10 * 60 * 1000
          // Not abortable, like the minimal build: a killed build's compile
          // finishes on its own and passes for an up-to-date output.
        );
        if (!signal?.aborted || res.code === 0) this.clearBuildInFlight();
        if (res.code !== 0 && !signal?.aborted) {
          ok = false;
          failedRels.push(rel);
          output += res.stdout + res.stderr;
          this.emitBuildDiagnostics(rel, res.stdout + res.stderr);
        } else if (res.code === 0) {
          // A full build compiles the whole reference closure, so a clean exit
          // surfaces its warnings and retires diagnostics filed under closure
          // projects that came back silent (minimalBuild may have set them
          // before falling back here).
          this.emitBuildDiagnostics(rel, res.stdout + res.stderr, this.relClosure(rel));
        }
      }
      // Full builds rewrite dlls with no binlog: every hot-patch baseline is
      // now stale, and a delta emitted against one would corrupt fresh hosts.
      if (this.hotpatch) {
        this.hotpatch.reset();
        try {
          fs.rmSync(path.join(cacheDirFor(this.repoRoot), "binlogs.json"), { force: true });
        } catch {
          /* ignore */
        }
      }
    }
    if (!signal?.aborted) {
      // A test project that built, built its whole closure; one that failed
      // says nothing about the projects it shares with the others.
      const failed = new Set(failedRels);
      const builtOk = this.projectsFeeding([...allRels].filter((rel) => !failed.has(rel)));
      this.recordBuiltSources(builtOk);
      if (fullBuild) this.recordRestored(builtOk);
    }
    return { ok, output, failedRels };
  }

  /**
   * A test project whose build (or a dependency's) just failed must not run:
   * the only dlls on disk are from the previous successful build, and results
   * against them would repaint the explorer with verdicts about code that no
   * longer exists. Instead its mapped tests report as skipped ("build
   * failed") — grey, not stale green — and, because failure bookkeeping
   * ignores skipped outcomes, failure-first ordering is untouched. Returns
   * null when the invocation is unaffected and should run normally.
   */
  private buildFailureSkips(
    failedRels: string[],
    rel: string,
    classes: string[] | undefined
  ): TestOutcome[] | null {
    if (failedRels.length === 0) return null;
    const failed = new Set(failedRels);
    if (!this.relClosure(rel).some((r) => failed.has(r))) return null;
    const skip = (classFqn: string, method: string): TestOutcome => ({
      classFqn,
      method,
      passed: false,
      skipped: true,
      message: "build failed",
    });
    const wanted = classes ? new Set(classes) : null;
    const outcomes: TestOutcome[] = [];
    for (const m of this.discoveredMethodsFor(rel)) {
      const cls = m.replace(/\.[^.]+$/, "");
      if (wanted && !wanted.has(cls)) continue;
      outcomes.push(skip(cls, m));
    }
    // No discovery cache yet: grey the classes themselves (method === class
    // marks a class-level outcome for the explorer).
    if (outcomes.length === 0 && classes) {
      for (const cls of classes) outcomes.push(skip(cls, cls));
    }
    return outcomes;
  }

  /**
   * Parse a build's console output into diagnostics and emit `set` events —
   * errors from failed builds, warnings from clean ones. Shadow paths map
   * back to the real repo; each diagnostic files under the project owning
   * its file when that's identifiable (from the path or the trailing [proj]
   * suffix), else under the built project. Projects in `alsoClear` with no
   * parsed diagnostics get an empty `set`, retiring anything stale.
   */
  private emitBuildDiagnostics(builtRel: string, rawOutput: string, alsoClear?: Iterable<string>): void {
    const shadowDir = this.shadow!.dir;
    const graph = this.projectGraph();
    const byRel = new Map<string, BuildDiagnostic[]>();
    for (const parsed of parseMsbuildOutput(rawOutput, shadowDir)) {
      const d = { ...parsed, file: mapShadowToRepo(parsed.file, shadowDir, this.repoRoot) };
      let rel = builtRel;
      const owner = projectForFile(graph, d.file);
      if (owner) rel = toRepoRelative(this.repoRoot, owner.csproj);
      else if (d.project) {
        // [proj] suffixes name the shadow csproj; match on basename.
        const base = path.basename(d.project).toLowerCase();
        const p = [...graph.projects.values()].find(
          (p) => path.basename(p.csproj).toLowerCase() === base
        );
        if (p) rel = toRepoRelative(this.repoRoot, p.csproj);
      }
      if (!byRel.has(rel)) byRel.set(rel, []);
      byRel.get(rel)!.push(d);
    }
    // Nothing parsed still replaces stale diagnostics for the built project
    // (and, on a full build, its whole reference closure).
    if (!byRel.has(builtRel)) byRel.set(builtRel, []);
    for (const rel of alsoClear ?? []) if (!byRel.has(rel)) byRel.set(rel, []);
    for (const [rel, diagnostics] of byRel) {
      this.diagnosticsSink({ kind: "set", projectRel: rel, diagnostics });
    }
  }

  /** Repo-relative csproj keys for a project and its transitive references. */
  private relClosure(rel: string): string[] {
    const graph = this.projectGraph();
    const start = this.projectInfoFor(rel);
    if (!start) return [rel];
    const seen = new Set<string>();
    const walk = (info: ProjectInfo) => {
      const key = toRepoRelative(this.repoRoot, info.csproj);
      if (seen.has(key)) return;
      seen.add(key);
      for (const ref of info.references) {
        const dep = graph.projects.get(path.resolve(ref).toLowerCase());
        if (dep) walk(dep);
      }
    };
    walk(start);
    return [...seen];
  }

  /**
   * Explicit "run with coverage": the selected classes/projects run under a
   * coverage collector (same MS-collector-with-Coverlet-fallback as map
   * refresh) and per-line hit counts come back for the editor's native
   * coverage view. Deliberately bypasses hot-patch and warm sessions —
   * instrumentation needs a real collector-owned testhost — but keeps the
   * minimal-rebuild path, so an unchanged tree skips straight to the run.
   */
  async runCoverage(
    affected: AffectedSet,
    signal?: AbortSignal,
    onPartial?: (outcomes: TestOutcome[]) => void
  ): Promise<RunResult & { coverage: Map<string, Map<number, number>> }> {
    if (!this.shadow) await this.prepare();
    const outcomes: TestOutcome[] = [];
    let output = "";

    const byProject = new Map<string, string[]>();
    for (const cls of affected.classes) {
      const csproj = this.map.entry(cls)?.csproj ?? affected.classOwners?.[cls];
      if (!csproj) continue;
      if (!byProject.has(csproj)) byProject.set(csproj, []);
      byProject.get(csproj)!.push(cls);
    }
    const fallbackRel = affected.fallbackProjects.map((p) => toRepoRelative(this.repoRoot, p.csproj));
    const allRels = new Set([...byProject.keys(), ...fallbackRel]);

    if (process.platform === "win32") {
      if (this.sessions?.available) await this.sessions.releaseAll();
      await this.mtpSessions?.releaseAll(); // resident MTP apps lock their dlls too
      this.hotpatch?.reset(); // EnC baseline handles; see runAffected
    }

    const built = await this.buildProjects(allRels, signal);
    let ok = built.ok;
    output += built.output;

    const coverage = new Map<string, Map<number, number>>();
    const mergeHits = (report: Map<string, Map<number, number>>) => {
      // Across projects the same line's executions are genuinely additive.
      for (const [file, lines] of report) {
        let byLine = coverage.get(file);
        if (!byLine) coverage.set(file, (byLine = new Map()));
        for (const [line, hits] of lines) byLine.set(line, (byLine.get(line) ?? 0) + hits);
      }
    };

    const invocations = [
      ...[...byProject.entries()].map(([rel, classes]) => ({
        rel,
        filter: classFilter(classes) as string | undefined,
        classes: classes as string[] | undefined,
      })),
      ...fallbackRel.map((rel) => ({
        rel,
        filter: undefined as string | undefined,
        classes: undefined as string[] | undefined,
      })),
    ];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, invocations.length) }, async () => {
        for (;;) {
          if (signal?.aborted) return;
          const i = next++;
          if (i >= invocations.length) return;
          const inv = invocations[i];
          const skips = this.buildFailureSkips(built.failedRels, inv.rel, inv.classes);
          if (skips) {
            // Stale binaries would also poison the coverage rows, not just
            // the verdicts; skip the invocation entirely.
            this.logSink(`${inv.rel}: build failed — coverage run skipped, stale binaries not run`);
            outcomes.push(...skips);
            if (skips.length > 0) onPartial?.(skips);
            continue;
          }
          const res = await this.dotnetTestCoverage(inv.rel, inv.filter, signal);
          ok = ok && (res.ok || signal?.aborted === true);
          output += res.output;
          outcomes.push(...res.outcomes);
          mergeHits(res.coverage);
          if (res.outcomes.length > 0) onPartial?.(res.outcomes);
        }
      })
    );

    if (!signal?.aborted) {
      for (const o of outcomes) {
        if (o.skipped) continue;
        if (o.passed) this.lastFailures.delete(o.classFqn);
        else this.lastFailures.add(o.classFqn);
      }
      this.saveLastFailures();
    }

    return {
      ok,
      cancelled: signal?.aborted === true,
      ranClasses: affected.classes,
      fallbackProjects: affected.fallbackProjects.map((p) => p.name),
      outcomes,
      output,
      coverage,
    };
  }

  private async dotnetTestCoverage(
    rel: string,
    filter: string | undefined,
    signal?: AbortSignal
  ): Promise<{
    ok: boolean;
    outcomes: TestOutcome[];
    output: string;
    coverage: Map<string, Map<number, number>>;
  }> {
    const csprojAbs = this.shadowPath(path.join(this.repoRoot, rel));
    const resultsDir = path.join(path.dirname(csprojAbs), ".impact-cov");

    const run = (collector: string) => {
      fs.rmSync(resultsDir, { recursive: true, force: true });
      fs.mkdirSync(resultsDir, { recursive: true });
      return exec(
        "dotnet",
        [
          "test",
          csprojAbs,
          ...(filter ? ["--filter", filter] : []),
          "--collect",
          collector,
          ...(this.settingsFile ? ["--settings", this.settingsFile] : []),
          "--no-build",
          "--no-restore",
          "--nologo",
          "--verbosity",
          "quiet",
          "--logger",
          "trx",
          "--results-directory",
          resultsDir,
        ],
        this.shadow!.dir,
        10 * 60 * 1000,
        signal
      );
    };

    const first = preferredCollector();
    let res = await run(first);
    let reports = findCoberturaFiles(resultsDir);
    if (reports.length === 0 && first === COLLECTOR_MS && !signal?.aborted) {
      res = await run(COLLECTOR_COVERLET);
      reports = findCoberturaFiles(resultsDir);
      if (reports.length > 0) noteWorkingCollector(COLLECTOR_COVERLET);
    } else if (reports.length > 0) {
      noteWorkingCollector(first);
    }

    const coverage = new Map<string, Map<number, number>>();
    for (const report of reports) {
      // Same-file overlap across a project's reports (multi-TFM) is the same
      // code measured twice: max, not sum.
      for (const [file, lines] of parseCoberturaLineHits(report, this.shadow!.dir)) {
        let byLine = coverage.get(file);
        if (!byLine) coverage.set(file, (byLine = new Map()));
        for (const [line, hits] of lines) byLine.set(line, Math.max(byLine.get(line) ?? 0, hits));
      }
    }

    const outcomes: TestOutcome[] = [];
    try {
      for (const f of fs.readdirSync(resultsDir).filter((f) => f.endsWith(".trx"))) {
        outcomes.push(...parseTrx(path.join(resultsDir, f)));
      }
    } catch {
      /* no trx produced (build failure) */
    }
    fs.rmSync(resultsDir, { recursive: true, force: true });
    return { ok: res.code === 0, outcomes, output: res.stdout + res.stderr, coverage };
  }

  private projectInfoFor(csprojRel: string): ProjectInfo | undefined {
    return this.projectGraph().projects.get(path.resolve(this.repoRoot, csprojRel).toLowerCase());
  }

  /**
   * Discovery listing through the MTP app itself, one list per built TFM.
   * Preferred: the warm server-mode session's node stream, whose
   * location.type/location.method attribute every test to its class (the
   * console listing prints bare display names on MSTest). Fallback: the
   * app's --list-tests output, which carries FQNs on xunit v3.
   */
  private async mtpDiscover(csprojRel: string): Promise<string[]> {
    const methods = new Set<string>();
    for (const dll of this.findTestDlls(csprojRel)) {
      const nodes = this.mtpSessions?.available
        ? await this.mtpSessions.discover(dll, this.shadow!.dir)
        : null;
      if (nodes !== null && nodes !== undefined) {
        for (const n of nodes) if (n.classFqn) methods.add(`${n.classFqn}.${n.method}`);
        continue;
      }
      const r = await mtpListTests(dll, this.shadow!.dir);
      if (r.code !== 0) throw new Error(`MTP listing failed for ${csprojRel}: ${r.stdout.slice(0, 300)}`);
      for (const m of parseListedTests(r.stdout)) methods.add(m);
    }
    return [...methods].sort();
  }

  /** Last discovered methods for a project, from the persisted discovery cache. */
  private discoveredMethodsFor(csprojRel: string): string[] {
    try {
      const cache = JSON.parse(
        fs.readFileSync(path.join(cacheDirFor(this.repoRoot), "discovery-cache.json"), "utf8")
      );
      if (cache?.version === 3) return cache.projects?.[csprojRel]?.methods ?? [];
    } catch {
      /* no cache yet */
    }
    return [];
  }

  private async dotnetTest(
    csprojAbs: string,
    extraArgs: string[],
    signal?: AbortSignal
  ): Promise<{ ok: boolean; outcomes: TestOutcome[]; output: string; gaps?: RunGap[] }> {
    const trxDir = path.join(path.dirname(csprojAbs), ".impact-trx");
    fs.rmSync(trxDir, { recursive: true, force: true });
    const timeoutMs = testRunTimeoutMs();
    const res = await exec(
      "dotnet",
      [
        "test",
        csprojAbs,
        ...extraArgs,
        "--nologo",
        "--verbosity",
        "quiet",
        "--logger",
        "trx",
        "--results-directory",
        trxDir,
      ],
      this.shadow!.dir,
      timeoutMs,
      signal
    );
    const outcomes: TestOutcome[] = [];
    let trxFiles = 0;
    try {
      for (const f of fs.readdirSync(trxDir).filter((f) => f.endsWith(".trx"))) {
        trxFiles++;
        outcomes.push(...parseTrx(path.join(trxDir, f)));
      }
    } catch {
      /* no trx produced (build failure) */
    }
    fs.rmSync(trxDir, { recursive: true, force: true });
    const target = toRepoRelative(this.shadow!.dir, csprojAbs);
    let gap: RunGap | undefined;
    if (res.timedOut) {
      gap = {
        kind: "timeout",
        target,
        detail:
          `dotnet test of ${target} ran longer than the ${formatSeconds(timeoutMs)} test-run timeout ` +
          "(IMPACT_TEST_TIMEOUT) and was killed with its test host",
      };
    } else if (res.code === 0 && trxFiles === 0 && !signal?.aborted) {
      // Exit 0 with no results file: the run reported nothing (a test host
      // killed from outside, a runner that ignores the TRX logger). Its exit
      // code alone is no evidence that any selected test passed.
      gap = { kind: "no-results", target, detail: `dotnet test of ${target} exited 0 without writing any test results` };
    }
    return { ok: res.code === 0, outcomes, output: res.stdout + res.stderr, ...(gap ? { gaps: [gap] } : {}) };
  }

  /**
   * Build/refresh the impact map from the built assemblies' IL metadata and
   * portable PDBs: each test class's transitive type-reference closure becomes
   * its file row (a safe superset of dynamic coverage). Rows are tagged
   * `static`; the live-refresh pipeline replaces them with measured coverage
   * as tests run. Seconds, not hours.
   */
  async buildMap(opts: {
    refresh?: boolean;
    /**
     * vstest-discovered method FQNs per repo-relative csproj (discoverAll()
     * output, verbatim). Their classes join the alive set when pruning: vstest
     * and IL metadata name nested classes differently, and the union never
     * wrongly kills rows.
     */
    discovered: Record<string, string[]>;
    onProgress?: (done: number, total: number, current: string) => void;
    onPhase?: (message: string) => void;
    shouldCancel?: () => boolean;
  }): Promise<{ mapped: number; failed: string[] }> {
    if (!this.shadow) await this.prepare();
    const graph = this.projectGraph();
    const failed: string[] = [];
    let cancelled = false;
    const ctrl = new AbortController();
    const wantCancel = () => {
      if (opts.shouldCancel?.()) {
        cancelled = true;
        ctrl.abort();
      }
      return cancelled;
    };

    const projects = testProjects(graph);
    const liveProjects = new Set(projects.map((p) => toRepoRelative(this.repoRoot, p.csproj)));

    // Build phase: the closure needs every assembly. One solution build when
    // possible (dependency-correct, internally parallel), else per test project.
    // Up-to-date shortcut: a no-op `dotnet build` of a large solution still
    // costs ~435ms (process start + full msbuild evaluation). If the source
    // stamp recorded after the last successful build still matches and every
    // project's built outputs exist, the assemblies are current — skip.
    const buildStampFile = path.join(cacheDirFor(this.repoRoot), "build-stamp.json");
    // Walk the SHADOW, not the real repo: the DLLs are built from shadow
    // contents, and shadow-mutating phases serialize on the shadow lock, so a
    // pre-build walk is exactly the state the build will compile — one walk
    // serves both the skip-check and the post-build record.
    const shadowStamps = () => {
      const st: Record<string, string> = {};
      for (const p of graph.projects.values())
        st[toRepoRelative(this.repoRoot, p.csproj)] = projectStamp(p, (f) => this.shadowPath(f));
      return st;
    };
    const recordBuildStamp = (stamps: Record<string, string>) => {
      try {
        fs.mkdirSync(path.dirname(buildStampFile), { recursive: true });
        fs.writeFileSync(buildStampFile, JSON.stringify({ v: 1, projects: stamps }));
      } catch {
        /* best-effort: the build itself is the source of truth */
      }
    };
    const stampsBefore = shadowStamps();
    let alreadyBuilt = false;
    try {
      const saved = JSON.parse(fs.readFileSync(buildStampFile, "utf8")) as {
        v?: number;
        projects?: Record<string, string>;
      };
      if (saved.v === 1 && saved.projects) {
        // Stamps first (in-memory once walked): the dirty path pays only the
        // walk, never the per-project bin scans.
        let ok = true;
        for (const p of graph.projects.values()) {
          const rel = toRepoRelative(this.repoRoot, p.csproj);
          if (saved.projects[rel] !== stampsBefore[rel]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          for (const p of graph.projects.values()) {
            if (findBuiltDlls(this.shadow!.dir, p, this.repoRoot).length === 0) {
              ok = false;
              break;
            }
          }
        }
        alreadyBuilt = ok;
      }
    } catch {
      /* no stamp / vanished outputs → build */
    }
    const sln = fs
      .readdirSync(this.repoRoot)
      .find((f) => f.toLowerCase().endsWith(".sln") || f.toLowerCase().endsWith(".slnx"));
    let builtOk = false;
    if (!alreadyBuilt && wantCancel()) return { mapped: 0, failed };
    if (alreadyBuilt) {
      opts.onPhase?.("solution up-to-date (source stamp unchanged) — skipping build");
      builtOk = true;
    } else if (sln) {
      opts.onPhase?.(`building solution ${sln}`);
      const res = await exec(
        "dotnet",
        ["build", path.join(this.shadow!.dir, sln), "--nologo", "--verbosity", "quiet"],
        this.shadow!.dir,
        15 * 60 * 1000,
        ctrl.signal
      );
      builtOk = res.code === 0;
      if (!builtOk && !ctrl.signal.aborted) failed.push(`solution build: ${sln}`);
      if (builtOk) {
        recordBuildStamp(stampsBefore);
        this.recordRestored([...graph.projects.values()]);
      }
    }
    if (!builtOk) {
      let built = 0;
      for (const p of projects) {
        if (wantCancel()) break;
        opts.onPhase?.(`building ${p.name} (${++built}/${projects.length})`);
        await exec(
          "dotnet",
          ["build", this.shadowPath(p.csproj), "--nologo", "--verbosity", "quiet"],
          this.shadow!.dir,
          10 * 60 * 1000,
          ctrl.signal
        );
      }
      // Fallback builds are best-effort (no per-project success signal) —
      // don't record a stamp, so the up-to-date shortcut stays off here.
    }
    if (wantCancel()) return { mapped: 0, failed };

    // No-change fast path (WIN #2): the build was skipped because the shadow
    // is byte-for-byte the source state we last built from, and this session
    // already computed the static map from that exact state. The helper is a
    // pure function of the shadow (IL+PDBs+source), so re-running it would
    // emit an identical map — skip the ~380ms re-computation entirely.
    if (alreadyBuilt && this.staticMapCurrent) {
      opts.onPhase?.("map current for this shadow — skipping static re-computation");
      return { mapped: this.map.classCount, failed };
    }

    // The same skip across sessions: `staticMapCurrent` dies with the process,
    // so every new session used to recompute a map identical to the one on
    // disk. The identity recorded after the last computation — helper build,
    // shadow source stamps, the exact assemblies read — says whether the
    // helper would see the same inputs; the recorded class list says whether
    // the map still holds what it produced (a deleted or pruned map must
    // recompute). `refresh` asks for a clean static baseline: never skipped.
    const identity = alreadyBuilt || builtOk ? await this.staticMapIdentity(graph, stampsBefore) : null;
    if (alreadyBuilt && !opts.refresh && identity && this.staticMapMatches(identity)) {
      opts.onPhase?.("map current for this shadow (computed in an earlier session) — skipping static re-computation");
      this.staticMapCurrent = true;
      return { mapped: this.map.classCount, failed };
    }

    // Static closure over the built assemblies.
    opts.onPhase?.("computing static impact map");
    const result = await this.staticMapper.compute(this.shadow!.dir, graph);
    if (!result) {
      return { mapped: 0, failed: [...failed, "static map computation failed"] };
    }

    // #31: one tree walk serves both the registration seed and the dead-path
    // prune below (collectCsFiles reads every file's text).
    const csFiles = collectCsFiles(this.repoRoot);

    // #31 step 3: seed bindings from statically-visible DI registrations —
    // zero test runs. Mined evidence wins: seedParsed skips pairs a binding
    // already covers. Best-effort: a parse failure must not block the map.
    if (result.types && Object.keys(result.types).length > 0) {
      try {
        const edges = resolveSeeds(parseRegistrations(csFiles), result.types);
        const added = this.bindings.seedParsed(edges);
        if (added > 0) this.logSink(`learned bindings: seeded ${added} from DI registrations`);
      } catch (e) {
        this.logSink(`learned bindings: registration parse failed: ${(e as Error).message}`);
      }
    }

    // #31: staleness decay (edges unseen for 30 days drop) and dead-path
    // prune (abstraction or target files gone from the tree) — run at map
    // build so selection only ever sees live, current edges.
    this.bindings.decay();
    this.bindings.prune(new Set(csFiles.map((f) => f.rel.toLowerCase())));

    const entries = Object.entries(result.classes);
    /** Alive classes per project for pruning: static ∪ vstest discovery (their
     * naming differs on nested classes; the union never wrongly kills rows). */
    const alive = new Map<string, Set<string>>();
    for (const [rel, classes] of Object.entries(classesRecord(opts.discovered)))
      alive.set(rel, new Set(classes));
    let done = 0;
    for (const [cls, row] of entries) {
      if (!alive.has(row.csproj)) alive.set(row.csproj, new Set());
      alive.get(row.csproj)!.add(cls);
      opts.onProgress?.(done, entries.length, cls);
      // refresh forces a clean static baseline over old coverage rows too.
      if (this.map.updateStatic(cls, row.csproj, row.files, opts.refresh, row.abstractFiles ?? [])) done++;
    }

    if (!cancelled) {
      const removed = this.map.prune(alive, liveProjects);
      if (removed.length > 0) opts.onPhase?.(`pruned ${removed.length} stale map entries`);
      // A seeded row the static pass produced nothing for stays widened (an
      // over-approximation) but stops asking for map builds.
      this.map.settleSeeded();
    }
    this.map.save();
    this.staticMapCurrent = true; // map now reflects this shadow state
    // Only a complete computation over a known-good build may vouch for later
    // sessions; anything else leaves no record and recomputes next time.
    if (!cancelled && identity && (alreadyBuilt || builtOk)) {
      this.recordStaticMapIdentity(identity, Object.keys(result.classes));
    } else {
      this.forgetStaticMapIdentity();
    }
    return { mapped: done, failed };
  }

  private staticMapStampPath(): string {
    return path.join(cacheDirFor(this.repoRoot), "staticmap-stamp.json");
  }

  /**
   * Everything the static map is a function of, as one comparable string:
   * the helper build, the shadow's source stamps (the helper reads sources
   * next to IL), and the identity (path, mtime, size) of each assembly and
   * PDB it would open. Null when the helper is unavailable.
   */
  private async staticMapIdentity(graph: ProjectGraph, shadowStamps: Record<string, string>): Promise<string | null> {
    const helper = await this.staticMapper.helperStamp();
    if (!helper) return null;
    const stat = (p: string): string => {
      try {
        const s = fs.statSync(p);
        return `${s.mtimeMs}:${s.size}`;
      } catch {
        return "-";
      }
    };
    const assemblies: string[] = [];
    for (const p of graph.projects.values()) {
      const dll = findBuiltDll(this.shadow!.dir, p, this.repoRoot);
      const rel = toRepoRelative(this.repoRoot, p.csproj);
      assemblies.push(
        dll
          ? `${rel}|${p.isTestProject ? "t" : "s"}|${dll}|${stat(dll)}|${stat(dll.replace(/\.dll$/i, ".pdb"))}`
          : `${rel}|missing`
      );
    }
    assemblies.sort();
    const stamps = Object.keys(shadowStamps)
      .sort()
      .map((k) => `${k}=${shadowStamps[k]}`);
    return JSON.stringify({ helper, stamps, assemblies });
  }

  /** True when the recorded computation saw exactly `identity` and the map still holds its classes. */
  private staticMapMatches(identity: string): boolean {
    try {
      const saved = JSON.parse(fs.readFileSync(this.staticMapStampPath(), "utf8")) as {
        v?: number;
        identity?: string;
        classes?: string[];
      };
      if (saved.v !== 1 || saved.identity !== identity || !Array.isArray(saved.classes)) return false;
      return saved.classes.every((c) => this.map.has(c));
    } catch {
      return false;
    }
  }

  private recordStaticMapIdentity(identity: string, classes: string[]): void {
    try {
      fs.writeFileSync(this.staticMapStampPath(), JSON.stringify({ v: 1, identity, classes }));
    } catch {
      /* best-effort: without it the next session recomputes */
    }
  }

  private forgetStaticMapIdentity(): void {
    try {
      fs.rmSync(this.staticMapStampPath(), { force: true });
    } catch {
      /* ignore */
    }
  }

  /**
   * Discovered test classes the impact map has no row for — the trigger for
   * an automatic map build. A nested class (Ns.Outer+Inner, as test
   * frameworks name it) is covered by its top-level class's row: the static
   * map folds nested classes into it, and class filters select both. Counting
   * those as unmapped rebuilt the map on every single startup of any repo
   * with a nested test class.
   */
  unmappedClasses(discovered: Record<string, string[]>): string[] {
    const out = new Set<string>();
    for (const classes of Object.values(classesRecord(discovered))) {
      for (const cls of classes) {
        if (!this.map.has(cls) && !this.map.has(outermostClass(cls))) out.add(cls);
      }
    }
    // Rows seeded from another checkout that are not provably valid here
    // (siblings.ts) are widened stand-ins: they ask for a map build too.
    for (const cls of this.map.seededClasses()) out.add(cls);
    return [...out].sort();
  }

  // ---------- live map refresh ----------

  /** Classes queued for background coverage refresh: FQN -> owning csproj (repo-relative). */
  readonly pendingRefresh = new Map<string, string>();

  /**
   * Queue classes that just produced results for a coverage refresh — but only
   * where refreshing buys anything: rows that are static, missing, or stale
   * measured coverage. Fresh coverage rows are skipped, so a full-suite run
   * doesn't trigger hours of pointless background re-measurement. Classes only
   * the run knew about (fallback discoveries) get owners from `owners` and
   * grow the map organically.
   */
  static readonly COVERAGE_FRESH_MS = 7 * 24 * 3600 * 1000;
  /** #31: default budget for the active-learning pass (classes per drain). */
  static readonly LEARNING_BUDGET = 20;
  /** #31: active-learning sampling budget (overridable; tests pin it small). */
  learningBudget = Runner.LEARNING_BUDGET;

  queueRefreshFromOutcomes(outcomes: TestOutcome[], owners?: Record<string, string>): number {
    for (const o of outcomes) {
      if (o.skipped) continue;
      const entry = this.map.entry(o.classFqn);
      const csproj = entry?.csproj ?? owners?.[o.classFqn];
      if (!csproj) continue;
      if (
        entry &&
        (entry.source ?? "coverage") === "coverage" &&
        Date.now() - Date.parse(entry.updatedAt) < Runner.COVERAGE_FRESH_MS
      ) {
        continue; // measured recently: nothing to learn
      }
      this.pendingRefresh.set(o.classFqn, csproj);
    }
    return this.pendingRefresh.size;
  }

  /**
   * Drain the refresh queue one class at a time (low-priority coverage runs).
   * Abort via `signal` to yield to a foreground run; the in-flight class is
   * requeued. Returns how many rows were refreshed.
   */
  async refreshPending(
    opts: {
      signal?: AbortSignal;
      onProgress?: (remaining: number, current: string) => void;
    } = {}
  ): Promise<number> {
    if (!this.shadow) await this.prepare();
    let done = 0;
    // #31: classes the active-learning pass already sampled this drain — a
    // class whose measurement failed stays unmeasured and must not be
    // re-selected forever.
    const learningTried = new Set<string>();
    const replenish = () => {
      if (!this.learnedBindingsEnabled || this.pendingRefresh.size > 0 || opts.signal?.aborted) return;
      for (const t of this.learningTargets(learningTried)) {
        learningTried.add(t);
        const entry = this.map.entry(t);
        if (entry) this.pendingRefresh.set(t, entry.csproj);
      }
    };
    replenish();
    while (this.pendingRefresh.size > 0 && !opts.signal?.aborted) {
      const [cls, csprojRel] = this.pendingRefresh.entries().next().value as [string, string];
      this.pendingRefresh.delete(cls);
      opts.onProgress?.(this.pendingRefresh.size, cls);
      try {
        // Warm pipeline first (#3): instrumented copies + resident session,
        // ~0.5s/class instead of a ~1.7s dotnet test spin-up. Any miss falls
        // back to the classic collector run below.
        let cov: import("./coverage").ClassCoverageResult | null = null;
        if (this.coverageWarm) {
          const names = [...this.projectGraph().projects.values()].map((p) => p.assemblyName);
          cov = await this.coverageWarm
            .collectClass(
              this.shadow!.dir,
              names,
              this.findTestDlls(csprojRel),
              cls,
              opts.signal,
              this.projectInfoFor(csprojRel)?.usesMtpRunner ?? false
            )
            .catch(() => null);
        }
        cov ??= await collectClassCoverage(
          this.shadow!.dir,
          this.shadowPath(path.join(this.repoRoot, csprojRel)),
          this.findTestDlls(csprojRel),
          cls,
          opts.signal,
          this.settingsFile
        );
        if (opts.signal?.aborted) {
          this.pendingRefresh.set(cls, csprojRel); // partial result: retry later
          break;
        }
        const files = repoTreeFiles(cov.files);
        if (files.length === 0) {
          // No report (failed run, racing rebuild, missing collector): never
          // overwrite a good row with emptiness.
          this.logSink(`map refresh: no coverage produced for ${cls}; keeping existing row`);
          continue;
        }
        // #31 mining window: Δ = measured − previous row (static on first
        // measurement, the previous coverage row on re-measurements) exists
        // only until map.update overwrites it — attribute it first.
        const entry = this.map.entry(cls);
        this.bindings.observeMeasurement({
          classFqn: cls,
          abstractFiles: entry?.abstractFiles ?? [],
          measuredFiles: files,
          staticFiles: entry?.files ?? null,
          now: new Date().toISOString(),
        });
        this.map.update(cls, csprojRel, files);
        this.map.save();
        done++;
      } catch {
        /* leave the row as-is; the next full build-map covers it */
      }
      // #31: queue drained — deliberately sample the unmeasured classes
      // whose measurements would teach the most (unresolved abstractions,
      // weighted by how many unmeasured classes share each). They flow
      // through this same low-priority loop; a foreground run still
      // preempts via the signal.
      replenish();
    }
    return done;
  }

  /**
   * #31 active learning: unmeasured classes whose measurements would teach
   * the most. An abstraction counts as unresolved only while no binding
   * covers it AND no measured class references it — a measured class's run
   * (even an empty Δ) teaches that its abstractions expose no dynamic edge
   * from that path. See selectLearningTargets for the scoring.
   */
  private learningTargets(tried: Set<string>): string[] {
    const unmeasured: Array<{ classFqn: string; abstractFiles: string[] }> = [];
    const measuredAbstractFiles = new Set<string>();
    for (const cls of this.map.classes()) {
      const e = this.map.entry(cls)!;
      const abs = e.abstractFiles ?? [];
      if ((e.source ?? "coverage") === "coverage") {
        for (const a of abs) measuredAbstractFiles.add(a);
      } else if (!tried.has(cls)) {
        unmeasured.push({ classFqn: cls, abstractFiles: abs });
      }
    }
    return selectLearningTargets({
      unmeasured,
      measuredAbstractFiles,
      table: this.bindings.tableSnapshot,
      budget: this.learningBudget,
    });
  }
}

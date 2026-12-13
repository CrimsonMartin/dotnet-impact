import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import type { BuildDiagnostic } from "./buildDiagnostics";
import { ProjectGraph, projectForFile } from "./projects";
import type { DiagnosticsEvent } from "./runner";
import { cacheDirFor, exec, resolveDotnet, toRepoRelative } from "./util";

/**
 * Hot-patch fast path: for edits Roslyn's EnC engine accepts (method bodies,
 * added methods/fields/types, lambdas), produce deltas via the
 * resident ImpactDeltas service and push them into every live testhost through
 * the ImpactHotPatch startup-hook pipes — no build, no testhost restart.
 * Everything degrades silently: any miss returns false and the caller takes
 * the ordinary build path.
 */
export class HotPatcher {
  /** Runsettings injected into every test session (hook env). */
  readonly runsettingsFile: string;
  private readonly hotDir: string;
  private readonly pipeBase: string;
  private proc: ChildProcess | undefined;
  private ready = false;
  private broken = false;
  private starting: Promise<boolean> | null = null;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, (msg: DeltaReply) => void>();
  private readonly loaded = new Set<string>(); // csproj abs paths loaded this epoch
  /** Delta generations pushed since the last real build (epoch). */
  private gen = 0;
  /** Last generation each live testhost accepted, keyed by pid file. */
  private readonly hostGen = new Map<string, number>();
  private onReady: () => void = () => undefined;
  /**
   * Where fast-path compile errors land (~100ms squigglies, no msbuild wait):
   * a refused delta with structured Roslyn errors emits "set" per owning
   * project; a clean emit proves those projects compile and emits "clear".
   * The runner points this at its diagnostics store; default is a no-op.
   */
  diagnosticsSink: (e: DiagnosticsEvent) => void = () => undefined;

  constructor(
    private readonly repoRoot: string,
    /** helper-deltas and helper-hotpatch source dirs shipped with the extension. */
    private readonly deltasSrcDir: string,
    private readonly hookSrcDir: string,
    private readonly log: (m: string) => void = () => undefined,
    /**
     * Separate host fleet (`impact serve` passes "serve"): its own
     * registration dir, pipe prefix and runsettings, so two processes on one
     * cache (the daemon and a VS Code window) never push deltas into each
     * other's testhosts. Unset: the extension's historical names.
     */
    fleet?: string
  ) {
    const cache = cacheDirFor(repoRoot);
    const suffix = fleet ? `-${fleet}` : "";
    this.hotDir = path.join(cache, `hotpatch-hosts${suffix}`);
    this.pipeBase = `impact-${path.basename(cache)}${suffix}`;
    this.runsettingsFile = path.join(cache, `hot${suffix}.runsettings`);
  }

  /** Write the runsettings (hook dll must exist first); call before sessions start. */
  async prepareRunsettings(): Promise<boolean> {
    try {
      return await this.prepareRunsettingsInner();
    } catch (e) {
      // Never throw: a rejection here used to silently kill session setup.
      this.log(`hot-patch: init failed: ${String(e)}`);
      return false;
    }
  }

  private async prepareRunsettingsInner(): Promise<boolean> {
    const hook = await this.buildHelper(this.hookSrcDir, "ImpactHotPatch");
    if (!hook) return false;
    this.hookDll = hook;
    fs.mkdirSync(this.hotDir, { recursive: true });
    fs.writeFileSync(
      this.runsettingsFile,
      `<RunSettings><RunConfiguration><EnvironmentVariables>
  <DOTNET_MODIFIABLE_ASSEMBLIES>debug</DOTNET_MODIFIABLE_ASSEMBLIES>
  <DOTNET_STARTUP_HOOKS>${hook}</DOTNET_STARTUP_HOOKS>
  <IMPACT_HOTPATCH_PIPE>${this.pipeBase}</IMPACT_HOTPATCH_PIPE>
  <IMPACT_HOTPATCH_DIR>${this.hotDir}</IMPACT_HOTPATCH_DIR>
</EnvironmentVariables></RunConfiguration></RunSettings>\n`
    );
    return true;
  }

  private hookDll: string | undefined;

  /**
   * The hook env as raw variables, for processes impact spawns directly (MTP
   * server-mode apps take env at spawn; vstest gets the same values via the
   * runsettings file). Null until prepareRunsettings has built the hook.
   */
  hookEnv(): Record<string, string> | null {
    if (!this.hookDll) return null;
    return {
      DOTNET_MODIFIABLE_ASSEMBLIES: "debug",
      DOTNET_STARTUP_HOOKS: this.hookDll,
      IMPACT_HOTPATCH_PIPE: this.pipeBase,
      IMPACT_HOTPATCH_DIR: this.hotDir,
    };
  }

  /** Bumped by reset(): a load answered after a reset belongs to a dead epoch. */
  private epoch = 0;

  /**
   * What the dlls on disk and the live hosts were made from (maintained by
   * the Runner, see its builtSources). Kept here because it has to live
   * exactly as long as the warm state it describes.
   */
  readonly sources: HostSources = { built: new Map(), patched: new Map(), patchedEpoch: -1 };

  /** Identifies the current delta epoch; changes whenever reset() ends one. */
  get epochId(): number {
    return this.epoch;
  }

  /**
   * Stops the live testhosts. Called by reset() when the epoch it ends had
   * committed deltas; the runner points this at its session runners.
   */
  releaseHosts: () => void = () => undefined;

  /**
   * A live testhost that does not hold every delta of this epoch — one that
   * registered after a delta went out, i.e. loaded the pre-delta dlls from
   * disk — or undefined when all of them do. Tests that ran in such a host
   * ran old code.
   */
  unpatchedHost(): string | undefined {
    if (this.gen === 0) return undefined;
    const late = this.liveHosts().find((h) => (this.hostGen.get(h.pidFile) ?? 0) < this.gen);
    return late ? `testhost ${path.basename(late.pidFile)} started` : undefined;
  }

  /** Delta generations committed since the last build/reset (0 = hosts run what is on disk). */
  get generation(): number {
    return this.gen;
  }

  /** Any live testhost registered with the hot-patch hook? */
  hasLiveHosts(): boolean {
    return this.liveHosts().length > 0;
  }

  /**
   * Have the delta service pay the first emit's fixed costs now (session
   * start, the loaded projects' compilations) instead of inside the next
   * save. Needs live hosts (their capability set shapes the session) and an
   * epoch with nothing committed; otherwise a no-op. Never throws.
   */
  async prime(): Promise<void> {
    try {
      if (this.gen > 0 || this.loaded.size === 0 || !this.proc || !this.ready) return;
      const caps = intersectCapabilities(this.liveHosts().map((h) => h.capabilities));
      if (!caps) return;
      await this.request({ cmd: "prime", caps });
    } catch {
      /* an optimization only */
    }
  }

  /** Spawn the delta service in the background (no-op once it is up). */
  prestart(): void {
    void this.ensureStarted().catch(() => false);
  }

  /**
   * Load a baseline that an EARLIER session persisted, proving first that it
   * still is the code on disk: the service refuses unless the complog matches
   * the dll's pdb AND every source it embeds is byte-identical to the shadow
   * file now, `exemptShadowFiles` excepted (the files being saved — their
   * difference is exactly what the delta will carry). Anything else that
   * moved would be missing from every delta, i.e. a stale green.
   */
  async loadVerified(
    csprojAbs: string,
    complog: string,
    shadowCsproj: string,
    dll: string,
    exemptShadowFiles: string[]
  ): Promise<{ ok: boolean; reason?: string }> {
    if (!(await this.ensureStarted())) return { ok: false, reason: "delta service unavailable" };
    const epoch = this.epoch;
    const r = await this.request({
      cmd: "load",
      binlog: complog,
      csproj: shadowCsproj,
      dll,
      verifySources: true,
      exempt: exemptShadowFiles,
      defer: true,
    });
    if (!r.ok) return { ok: false, reason: r.reason };
    if (epoch !== this.epoch) return { ok: false, reason: "superseded by a build" };
    this.loaded.add(csprojAbs);
    return { ok: true };
  }

  /**
   * Drop all delta state; call after any real build (baselines went stale).
   *
   * Every caller reloads baselines from the dlls on disk afterwards, and
   * generation 0 means "the hosts run what is on disk". That is only true of
   * hosts that never took a delta. Once this epoch has committed one, a host
   * that outlives the reset — any host outside the closure of the build that
   * caused it — still runs baseline + deltas while its dlls, and the baseline
   * about to be reloaded from them, are the build BEFORE those deltas: the
   * next delta would be computed against code it is not running. Which hosts
   * those are is not recorded per project, so all of them go; each restarts
   * from disk on its next run, where the stamps (sources newer than the
   * dlls) send it through a build.
   */
  reset(): void {
    const patched = this.gen > 0;
    this.epoch++;
    this.loaded.clear();
    this.gen = 0;
    this.hostGen.clear();
    if (this.proc && this.ready) this.send({ id: this.nextId++, cmd: "reset" });
    if (patched) {
      this.log("hotpatch: delta epoch ended — releasing the testhosts that held its patches");
      this.releaseHosts();
    }
  }

  /**
   * Freeze a just-written binlog into a source-embedding complog. Must run
   * before the next edit lands in the shadow, so callers await it.
   * Returns the number of compiler calls captured (0 = up-to-date no-op
   * build, complog untouched), or null on failure.
   */
  async snapshot(binlog: string, complog: string): Promise<number | null> {
    if (!(await this.ensureStarted())) return null;
    const r = await this.request({ cmd: "snapshot", binlog, complog });
    if (!r.ok) {
      this.log(`hotpatch: snapshot failed: ${r.reason}`);
      return null;
    }
    return r.calls ?? 0;
  }

  /**
   * Eagerly load a project's baseline right after its build, so the first
   * fast save doesn't pay the complog-load cost. Fire-and-forget.
   */
  preload(csprojAbs: string, complog: string, shadowCsproj: string, dll: string): void {
    void (async () => {
      if (!(await this.ensureStarted()) || this.loaded.has(csprojAbs)) return;
      const caps = intersectCapabilities(this.liveHosts().map((h) => h.capabilities));
      const epoch = this.epoch;
      const r = await this.request({
        cmd: "load",
        binlog: complog,
        csproj: shadowCsproj,
        dll,
        // One EnC session start for the whole set (at the first delta), not
        // one per project: every restart re-adds every loaded project.
        defer: true,
        ...(caps ? { caps } : {}),
      });
      // A reset that overtook this load dropped it service-side too.
      if (r.ok && epoch === this.epoch) this.loaded.add(csprojAbs);
    })();
  }

  /**
   * Try to satisfy the changed files entirely with hot patches. Returns true
   * only when every file produced a delta AND every live testhost accepted it.
   */
  async tryFastPath(changedRel: string[], graph: ProjectGraph, binlogs: Record<string, string>): Promise<boolean> {
    if (this.broken || changedRel.length === 0) return false;
    if (!changedRel.every((f) => f.endsWith(".cs"))) {
      this.log("hotpatch: non-.cs change — using build path");
      return false;
    }
    const hosts = this.liveHosts();
    if (hosts.length === 0) {
      this.log("hotpatch: no warm testhosts — using build path");
      return false;
    }
    // Coherence gate: a host that (re)started mid-epoch loaded the stale disk
    // dll and never saw the earlier deltas — patching only the newest delta
    // into it would run wrong code. Rebuild instead (which resets the epoch).
    if (this.gen > 0 && hosts.some((h) => (this.hostGen.get(h.pidFile) ?? 0) < this.gen)) {
      this.log("hotpatch: a testhost restarted mid-epoch and missed earlier deltas — using build path");
      this.reset();
      return false;
    }

    // One save can span several files and projects: group by owning project
    // so each project's edits enter a single emit (#11 P3) — per-file emits
    // would refuse interdependent edits (a method added in one file, called
    // from another) that the engine accepts together.
    const byProject = new Map<string, string[]>(); // csprojAbs -> changed file abs paths
    for (const rel of changedRel) {
      const abs = path.join(this.repoRoot, rel);
      const owner = projectForFile(graph, abs);
      if (!owner) {
        this.log(`hotpatch: no owning project for ${rel} — using build path`);
        return false;
      }
      const binlog = binlogs[toRepoRelative(this.repoRoot, owner.csproj)];
      if (!binlog || !fs.existsSync(binlog)) {
        this.log(`hotpatch: no baseline yet for ${owner.name} — using build path`);
        return false;
      }
      if (!byProject.has(owner.csproj)) byProject.set(owner.csproj, []);
      byProject.get(owner.csproj)!.push(abs);
    }
    if (!(await this.ensureStarted())) return false;

    // What the live hosts can actually apply (#11 P2), sent with each load so
    // the engine refuses edits the runtimes can't take instead of emitting
    // deltas that would die at ApplyUpdate.
    const caps = intersectCapabilities(hosts.map((h) => h.capabilities));

    // The engine can only hot-patch an API change when every project consuming
    // it recompiles inside the same session (#22): pull the owners' transitive
    // dependents (those with baselines) into the session, and exempt an owner
    // from the API-surface guard only when ALL its dependents made it in.
    const hasBaseline = (csprojAbs: string): boolean => {
      const b = binlogs[toRepoRelative(this.repoRoot, csprojAbs)];
      return !!b && fs.existsSync(b);
    };
    const guard = apiGuardExemptFor(graph, [...byProject.keys()], hasBaseline);
    const loadAlsoAbs = guard.loadAlsoAbs;
    // Having every dependent in the session is not enough to let a changed
    // public signature through: the engine only re-emits code in documents
    // that changed. A library method that gains a defaulted parameter, saved
    // on its own, leaves every caller on the old signature ("Attempted to
    // invoke a deleted method implementation"), and a changed default stays
    // inlined at its old value. The exemption is for the cross-project save
    // it was made for — the library AND code of a dependent in one save;
    // a library saved alone keeps the guard, and the build path rebuilds its
    // dependents.
    const exemptAbs = guard.exemptAbs.filter((owner) => savedWithDependent(graph, owner, [...byProject.keys()]));

    const tLoad = Date.now();
    // Load owners + dependents on demand (once per epoch). Mid-epoch loads
    // are refused by the service (session restarts would corrupt generation
    // chaining), which lands here as a load failure → build path → reset.
    for (const csprojAbs of new Set([...byProject.keys(), ...loadAlsoAbs])) {
      if (this.loaded.has(csprojAbs)) continue;
      const rel = toRepoRelative(this.repoRoot, csprojAbs);
      const shadowCsproj = this.shadowPathOf(csprojAbs);
      const dll = this.builtDllFor(graph, csprojAbs);
      if (!dll) return false;
      const r = await this.request({
        cmd: "load",
        binlog: binlogs[rel],
        csproj: shadowCsproj,
        dll,
        defer: true, // the delta below starts the session once
        ...(caps ? { caps } : {}),
      });
      if (!r.ok) {
        this.log(`hotpatch: load failed for ${rel}: ${r.reason}`);
        return false;
      }
      this.loaded.add(csprojAbs);
    }

    // One solution-wide emit for the whole save (#22): every changed file in
    // one request, so cross-project edits are analyzed together and the reply
    // may carry one delta per touched module.
    const filesAbs = [...byProject.values()].flat();
    const label = filesAbs.map((f) => path.basename(f)).join("+");
    const deltas: Array<{ assembly: string; md: Buffer; il: Buffer; pdb: Buffer }> = [];
    const tEmit = Date.now();
    const r = await this.request({
      cmd: "delta",
      files: filesAbs.map((f) => path.join(this.shadowDir!, toRepoRelative(this.repoRoot, f))),
      ...(exemptAbs.length > 0 ? { apiGuardExempt: exemptAbs.map((p) => this.shadowPathOf(p)) } : {}),
      // Deferred loads (cold start: issued before any host existed) leave the
      // session unstarted; it starts here with what the hosts can apply.
      ...(caps ? { caps } : {}),
    });
    if (!r.ok && (r.reason ?? "").startsWith("no-op")) {
      // Semantically unchanged file(s): nothing to patch, not a failure — but
      // say so. A no-op on an edit the user believes is real is the one trace
      // of a stale baseline, and it must never vanish silently.
      this.log(`hotpatch: ${label}: ${r.reason}`);
    } else if (!r.ok) {
      this.log(`hotpatch: ${label}: ${r.reason} — using build path`);
      // A refusal that failed to COMPILE carries the exact Roslyn errors:
      // surface them now (~100ms squigglies) instead of making the user wait
      // for the msbuild path to rediscover them. Shadow paths map back to the
      // repo; rude edits carry no diagnostics (valid C# — the build clears).
      if (r.diagnostics?.length && this.shadowDir) {
        const events = fastPathDiagnosticEvents(r.diagnostics, this.shadowDir, this.repoRoot, (abs) => {
          const owner = projectForFile(graph, abs);
          return owner ? toRepoRelative(this.repoRoot, owner.csproj) : undefined;
        });
        for (const e of events) this.diagnosticsSink(e);
      }
      return false;
    } else {
      for (const u of r.updates ?? []) {
        deltas.push({
          assembly: u.assembly,
          md: Buffer.from(u.md, "base64"),
          il: Buffer.from(u.il, "base64"),
          pdb: Buffer.from(u.pdb, "base64"),
        });
      }
    }

    // Push every delta to every live testhost. A dead pipe (stale pid file,
    // pid reuse) just drops that host; a live host REFUSING a delta for an
    // assembly it actually loaded is an inconsistency and forces the build
    // path + reset. A host whose reference closure doesn't CONTAIN the
    // delta's assembly answers "not-loaded" (byte 2): a skip — its tests
    // can't be affected by an assembly it can't even resolve. (One it merely
    // hasn't touched yet is loaded on demand and patched, so it can never
    // pick up the stale on-disk dll later.) Treating the skip as a rejection
    // is what killed the fast path in multi-test-project repos ("rejected
    // delta for all changes": every save refused by every OTHER project's host).
    const tPush = Date.now();
    let patchedHosts = 0;
    const survivors: string[] = []; // pid files that stayed live and unrefused
    for (const host of hosts) {
      const tally: HostPushTally = {
        host: path.basename(host.pidFile),
        applied: 0,
        skipped: 0,
        rejected: false,
      };
      let connected = true;
      for (const d of deltas) {
        let status: number;
        try {
          status = await this.push(host, d).catch(async () => {
            // One retry covers the hook's brief re-accept window.
            await new Promise((r) => setTimeout(r, 120));
            return this.push(host, d);
          });
        } catch (e) {
          connected = false; // dead host: prune registration, skip it
          this.log(`hotpatch: host ${tally.host} unreachable (${(e as Error).message}); pruned`);
          try {
            fs.rmSync(host.pidFile, { force: true });
          } catch {
            /* ignore */
          }
          break;
        }
        tallyReply(tally, classifyHookReply(status));
        if (tally.rejected) {
          this.log(`hotpatch: testhost ${tally.host} rejected delta for ${d.assembly}; using build path`);
          this.reset(); // patched state may now be inconsistent across hosts
          return false;
        }
      }
      if (!connected) continue;
      survivors.push(host.pidFile);
      if (hostPatched(tally)) patchedHosts++;
      else if (tally.skipped > 0) {
        this.log(
          `hotpatch: host ${tally.host} skipped ${tally.skipped} delta(s) — assemblies not part of that host`
        );
      }
    }
    if (deltas.length > 0 && patchedHosts === 0) {
      // Nothing accepted the patch: fresh testhosts would load stale disk
      // assemblies. Only the build path is safe.
      this.log("hotpatch: no live testhost accepted patches; using build path");
      this.reset();
      return false;
    }
    if (deltas.length > 0) {
      this.gen++;
      // Every survivor is coherent at the new generation: applied hosts got
      // the delta; skip-only hosts were never affected by it (the touched
      // assemblies aren't in them). A mid-epoch host (re)start still shows
      // up as a NEW pid file and trips the coherence gate as before.
      for (const pidFile of survivors) {
        if (fs.existsSync(pidFile)) this.hostGen.set(pidFile, this.gen);
      }
    }
    // A clean emit proves the touched projects compile: clear any squigglies
    // an earlier refused save put up for them.
    for (const csprojAbs of byProject.keys()) {
      this.diagnosticsSink({ kind: "clear", projectRel: toRepoRelative(this.repoRoot, csprojAbs) });
    }
    this.log(
      `hotpatch: applied ${deltas.length} delta(s) to ${patchedHosts} testhost(s) ` +
        `(load ${tEmit - tLoad}ms, emit ${tPush - tEmit}ms, push ${Date.now() - tPush}ms)`
    );
    return true;
  }

  /** Shadow worktree dir; set by the runner before use. */
  shadowDir: string | undefined;

  private shadowPathOf(absInRepo: string): string {
    return path.join(this.shadowDir!, toRepoRelative(this.repoRoot, absInRepo));
  }

  private builtDllFor(graph: ProjectGraph, csprojAbs: string): string | undefined {
    const info = graph.projects.get(path.resolve(csprojAbs).toLowerCase());
    if (!info || !this.shadowDir) return undefined;
    // Lazy import avoids a cycle with staticmap.
    const { findBuiltDll } = require("./staticmap") as typeof import("./staticmap");
    return findBuiltDll(this.shadowDir, info, this.repoRoot);
  }

  private liveHosts(): LiveHost[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.hotDir);
    } catch {
      return [];
    }
    const hosts: LiveHost[] = [];
    for (const e of entries) {
      const pidFile = path.join(this.hotDir, e);
      try {
        process.kill(Number(e), 0); // alive?
        hosts.push({ pidFile, ...parseHostRegistration(fs.readFileSync(pidFile, "utf8")) });
      } catch {
        try {
          fs.rmSync(pidFile, { force: true }); // stale registration
        } catch {
          /* ignore */
        }
      }
    }
    return hosts;
  }

  /**
   * Push one delta to one host. Resolves with the hook's RAW reply byte
   * (1 = applied, 2 = assembly not loaded, 0 = apply failed) — the caller
   * classifies it via classifyHookReply. Older hooks (pre byte-2) only ever
   * answer 1 or 0, so "not loaded" degrades to "rejected" there, exactly as
   * before the protocol change; the hook rebuilds itself on source change,
   * so byte-2 is live after the first extension update.
   */
  private push(
    host: { pipeName: string },
    d: { assembly: string; md: Buffer; il: Buffer; pdb: Buffer }
  ): Promise<number> {
    const pipePath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\${host.pipeName}`
        : path.join(os.tmpdir(), `CoreFxPipe_${host.pipeName}`);
    return new Promise<number>((resolve, reject) => {
      const sock = net.connect(pipePath, () => {
        const name = Buffer.from(d.assembly, "utf8");
        const parts: Buffer[] = [];
        for (const b of [name, d.md, d.il, d.pdb]) {
          const len = Buffer.alloc(4);
          len.writeInt32LE(b.length);
          parts.push(len, b);
        }
        sock.write(Buffer.concat(parts));
      });
      sock.on("data", (buf) => {
        sock.end();
        resolve(buf[0]);
      });
      sock.on("error", reject);
      setTimeout(() => reject(new Error("hotpatch pipe timeout")), 5000);
    });
  }

  // ---- delta service process management ----

  private async buildHelper(
    srcDir: string,
    name: string,
    extraSrcDirs: string[] = []
  ): Promise<string | undefined> {
    const bin = path.join(cacheDirFor(this.repoRoot), `${name.toLowerCase()}-bin`);
    const dll = path.join(bin, `${name}.dll`);
    const stamp = path.join(bin, ".source-stamp");
    const src = [srcDir, ...extraSrcDirs]
      .flatMap((dir) => {
        try {
          return fs
            .readdirSync(dir)
            .filter((f) => f.endsWith(".cs") || f.endsWith(".csproj") || f.endsWith(".snk"))
            .sort()
            .map((f) => fs.readFileSync(path.join(dir, f)).toString("base64"));
        } catch {
          return [];
        }
      })
      .join("\n");
    const want = hash(src);
    try {
      if (fs.existsSync(dll) && fs.readFileSync(stamp, "utf8") === want) return dll;
    } catch {
      /* rebuild */
    }
    this.log(`building ${name} helper (one-time)…`);
    const csproj = fs.readdirSync(srcDir).find((f) => f.endsWith(".csproj"))!;
    const res = await exec(
      "dotnet",
      ["build", path.join(srcDir, csproj), "-c", "Release", "-o", bin, "--nologo", "-v", "quiet"],
      srcDir,
      5 * 60 * 1000
    );
    if (res.code !== 0 || !fs.existsSync(dll)) {
      this.log(`${name} helper build failed: ${(res.stderr || res.stdout).slice(0, 300)}`);
      return undefined;
    }
    fs.writeFileSync(stamp, want);
    return dll;
  }

  private async ensureStarted(): Promise<boolean> {
    if (this.broken) return false;
    if (this.proc && this.ready) return true;
    this.starting ??= this.start();
    const ok = await this.starting;
    if (!ok) this.starting = null;
    return ok;
  }

  private async start(): Promise<boolean> {
    try {
      this.buffer = "";
      // helper-enc is a ProjectReference of the delta service: its sources
      // must participate in the rebuild stamp.
      const dll = await this.buildHelper(this.deltasSrcDir, "ImpactDeltas", [
        path.join(this.deltasSrcDir, "..", "helper-enc"),
      ]);
      if (!dll) {
        this.broken = true;
        return false;
      }
      const dotnet = resolveDotnet();
      const env = { ...process.env };
      if (path.isAbsolute(dotnet)) {
        env.DOTNET_ROOT = path.dirname(dotnet);
        env.PATH = `${path.dirname(dotnet)}${path.delimiter}${env.PATH ?? ""}`;
      }
      const proc = spawn(dotnet, [dll], { cwd: this.repoRoot, env, stdio: ["pipe", "pipe", "pipe"] });
      this.proc = proc;
      this.proc.on("error", () => {
        if (this.proc !== proc) return; // a disposed predecessor: not ours to clear
        this.ready = false;
        this.proc = undefined;
      });
      this.proc.stdin!.on("error", () => undefined);
      this.proc.on("exit", () => {
        // A service disposed earlier (idle release) exits up to a second
        // later; by then a successor may be running — leave its state alone.
        if (this.proc !== proc) return;
        this.ready = false;
        this.proc = undefined;
        this.loaded.clear();
        for (const [, resolve] of this.pending) resolve({ ok: false, reason: "service exited" });
        this.pending.clear();
      });
      this.proc.stdout!.on("data", (d: Buffer) => this.onData(d.toString()));
      // Silent by default; IMPACT_ENC_DEBUG=1 surfaces the service's
      // diagnostics (checksum dumps, delta text comparisons) in the log.
      this.proc.stderr!.on("data", (d: Buffer) => {
        if (process.env.IMPACT_ENC_DEBUG === "1") {
          for (const line of d.toString().split("\n")) if (line.trim()) this.log(line.trim());
        }
      });
      const ok = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), 30_000);
        this.onReady = () => {
          clearTimeout(t);
          resolve(true);
        };
      });
      if (!ok) {
        this.dispose();
        return false;
      }
      this.ready = true;
      this.log("hot-patch delta service ready");
      return true;
    } catch (e) {
      this.log(`delta service start failed: ${String(e)}`);
      this.broken = true;
      return false;
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: DeltaReply & { id?: number; type?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === "ready") {
        this.onReady();
        continue;
      }
      if (msg.id !== undefined) {
        const resolve = this.pending.get(msg.id);
        if (resolve) {
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    }
  }

  private send(cmd: object): void {
    try {
      this.proc?.stdin?.write(JSON.stringify(cmd) + "\n");
    } catch {
      /* exit handler flushes pending */
    }
  }

  private request(cmd: Record<string, unknown>): Promise<DeltaReply> {
    const id = this.nextId++;
    return new Promise<DeltaReply>((resolve) => {
      this.pending.set(id, resolve);
      this.send({ id, ...cmd });
      setTimeout(() => {
        if (this.pending.delete(id)) resolve({ ok: false, reason: "timeout" });
      }, 30_000);
    });
  }

  dispose(): void {
    try {
      this.send({ cmd: "shutdown" });
      const proc = this.proc;
      setTimeout(() => proc?.kill(), 1000);
    } catch {
      /* ignore */
    }
    // Requests in flight die with the process: answer them now (the exit
    // handler no longer speaks for a disposed process).
    for (const [, resolve] of this.pending) resolve({ ok: false, reason: "service disposed" });
    this.pending.clear();
    this.loaded.clear();
    this.ready = false;
    this.proc = undefined;
    this.starting = null;
  }
}

export type { BuildDiagnostic, DiagnosticsEvent };

/**
 * Per-host tally across one save's multi-delta push. `applied` counts
 * deltas the host accepted; `skipped` counts deltas for assemblies the host
 * never loaded (its tests can't be affected by them); `rejected` marks a
 * genuine apply failure — fatal for the whole save (build path + reset).
 */
export interface HostPushTally {
  host: string;
  applied: number;
  skipped: number;
  rejected: boolean;
}

/** Fold one host's reply for one delta into its running tally. */
export function tallyReply(t: HostPushTally, reply: "applied" | "not-loaded" | "rejected"): void {
  if (reply === "rejected") {
    t.rejected = true;
  } else if (reply === "applied") {
    t.applied++;
  } else {
    // The host never loaded this delta's assembly: its tests cannot be
    // affected by it. A skip, not a failure — rejecting here is what
    // aborted every multi-project save to the build path.
    t.skipped++;
  }
}

/** A host counts as patched (accepted the save's changes) iff it applied at least one delta. */
export function hostPatched(t: HostPushTally): boolean {
  return t.applied > 0;
}

/**
 * Map a raw hook reply byte to a push outcome:
 *   1 = applied · 2 = assembly not loaded (a skip) · anything else = rejected.
 * Unknown bytes fail safe to rejected (build path), never to "applied".
 */
export function classifyHookReply(status: number): "applied" | "not-loaded" | "rejected" {
  if (status === 1) return "applied";
  if (status === 2) return "not-loaded";
  return "rejected";
}

/**
 * Map a delta-service file path (the compilation runs in the shadow worktree)
 * back to the corresponding repo path: normalize separators, strip the shadow
 * prefix case-insensitively, rejoin onto the repo root. Paths outside the
 * shadow pass through unchanged.
 */
export function shadowToRepoPath(shadowDir: string, repoRoot: string, filePath: string): string {
  const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const prefix = norm(shadowDir) + "/";
  const normalized = filePath.replace(/\\/g, "/");
  if (!normalized.toLowerCase().startsWith(prefix.toLowerCase())) return filePath;
  return path.join(repoRoot, ...normalized.slice(prefix.length).split("/"));
}

/**
 * Turn a refused delta's compiler errors into per-project "set" events for
 * the extension's squiggly sink: shadow paths mapped back into the repo,
 * grouped by owning project. Errors in files no project owns are dropped —
 * there's nowhere to show them.
 */
export function fastPathDiagnosticEvents(
  diagnostics: NonNullable<DeltaReply["diagnostics"]>,
  shadowDir: string,
  repoRoot: string,
  projectRelFor: (absFile: string) => string | undefined
): DiagnosticsEvent[] {
  const byProject = new Map<string, BuildDiagnostic[]>();
  for (const d of diagnostics) {
    const file = shadowToRepoPath(shadowDir, repoRoot, d.file);
    const projectRel = projectRelFor(file);
    if (!projectRel) continue;
    if (!byProject.has(projectRel)) byProject.set(projectRel, []);
    byProject.get(projectRel)!.push({
      file,
      startLine: d.startLine,
      startCol: d.startCol,
      endLine: d.endLine,
      endCol: d.endCol,
      severity: "error",
      code: d.id,
      message: d.message,
      project: projectRel,
    });
  }
  return [...byProject.entries()].map(([projectRel, diags]) => ({
    kind: "set" as const,
    projectRel,
    diagnostics: diags,
  }));
}

interface LiveHost {
  pidFile: string;
  pipeName: string;
  /** Runtime hot-reload capabilities the host reported; undefined = unknown. */
  capabilities?: string[];
}

/**
 * Fallback capability set for hosts that predate the handshake (registration
 * with no capabilities line). Mirrors the delta service's modern-CoreCLR
 * default; a wrong guess dies at ApplyUpdate and forces the build path.
 */
export const DEFAULT_HOST_CAPABILITIES = [
  "Baseline",
  "AddMethodToExistingType",
  "AddStaticFieldToExistingType",
  "AddInstanceFieldToExistingType",
  "NewTypeDefinition",
  "ChangeCustomAttributes",
  "UpdateParameters",
  "GenericUpdateMethod",
  "GenericAddMethodToExistingType",
  "GenericAddFieldToExistingType",
];

/**
 * Registration file written by the startup hook: line 1 the host's pipe name,
 * line 2 (since #11 P2) its space-separated runtime capability set.
 */
export function parseHostRegistration(content: string): { pipeName: string; capabilities?: string[] } {
  const lines = content.split(/\r?\n/);
  const pipeName = (lines[0] ?? "").trim();
  const caps = (lines[1] ?? "").trim();
  return caps.length > 0 ? { pipeName, capabilities: caps.split(/\s+/) } : { pipeName };
}

/**
 * Capabilities EVERY live host can apply — the only set safe to emit against.
 * A host with an unknown set contributes the pre-handshake default, so mixed
 * old/new fleets behave exactly as before. No hosts → null (caller lets the
 * delta service use its own default).
 */
export function intersectCapabilities(reported: Array<string[] | undefined>): string[] | null {
  if (reported.length === 0) return null;
  const sets = reported.map((caps) => new Set<string>(caps ?? DEFAULT_HOST_CAPABILITIES));
  const out: string[] = [];
  for (const c of sets[0]) if (sets.every((s) => s.has(c))) out.push(c);
  return out;
}

/**
 * Which changed projects may skip the cross-project API-surface guard, and
 * which additional projects must join the session for that to be sound (#22).
 *
 * An owner is exempt only when EVERY transitive dependent (graph reverse
 * edges) has a baseline — then the engine sees the whole consumer set and can
 * judge an API change itself (emit updates for dependents, or rude-edit).
 * Any dependent without a baseline stays invisible to the session, so the
 * guard keeps refusing exactly as it did pre-#22. Dependents WITH baselines
 * are returned for loading either way: recompiling them inside the session is
 * never wrong, and partial coverage still helps body-level edits.
 */
export function apiGuardExemptFor(
  graph: ProjectGraph,
  ownersAbs: string[],
  hasBaseline: (csprojAbs: string) => boolean
): { exemptAbs: string[]; loadAlsoAbs: string[] } {
  const normKey = (p: string): string => path.resolve(p).toLowerCase();
  const exemptAbs: string[] = [];
  const loadAlso = new Set<string>();
  for (const owner of ownersAbs) {
    const seen = new Set<string>([normKey(owner)]);
    const queue = [normKey(owner)];
    let allCovered = true;
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const parentKey of graph.referencedBy.get(cur) ?? []) {
        if (seen.has(parentKey)) continue;
        seen.add(parentKey);
        queue.push(parentKey);
        const parent = graph.projects.get(parentKey);
        if (!parent) {
          allCovered = false;
          continue;
        }
        if (hasBaseline(parent.csproj)) loadAlso.add(parent.csproj);
        else allCovered = false;
      }
    }
    if (allCovered) exemptAbs.push(owner);
  }
  return { exemptAbs, loadAlsoAbs: [...loadAlso] };
}

/** Does the save that changes `ownerAbs` also change a project that (transitively) references it? */
export function savedWithDependent(graph: ProjectGraph, ownerAbs: string, savedOwnersAbs: string[]): boolean {
  const normKey = (p: string): string => path.resolve(p).toLowerCase();
  const saved = new Set(savedOwnersAbs.map(normKey));
  const seen = new Set<string>([normKey(ownerAbs)]);
  const queue = [normKey(ownerAbs)];
  while (queue.length > 0) {
    for (const parentKey of graph.referencedBy.get(queue.shift()!) ?? []) {
      if (seen.has(parentKey)) continue;
      if (saved.has(parentKey)) return true;
      seen.add(parentKey);
      queue.push(parentKey);
    }
  }
  return false;
}

export interface HostSources {
  /** Per project (repo-relative csproj): source file -> "mtime:size" its dll on disk was built from. */
  built: Map<string, Map<string, string>>;
  /** Files hot-patched since: file -> the "mtime:size" the live hosts hold. */
  patched: Map<string, string>;
  /** The delta epoch `patched` belongs to; any other epoch makes it void. */
  patchedEpoch: number;
}

export interface DeltaReply {
  ok: boolean;
  reason?: string;
  calls?: number;
  /** Delta replies: one entry per touched module (solution-wide emit, #22). */
  updates?: Array<{ assembly: string; md: string; il: string; pdb: string }>;
  /**
   * Refused deltas that failed to COMPILE carry the exact Roslyn errors
   * (0-based positions, shadow-worktree file paths). Absent on every other
   * refusal — rude edits are valid C# and never carry diagnostics.
   */
  diagnostics?: Array<{
    id: string;
    severity: string;
    message: string;
    file: string;
    startLine: number;
    startCol: number;
    endLine?: number;
    endCol?: number;
  }>;
}

function hash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return String(h);
}

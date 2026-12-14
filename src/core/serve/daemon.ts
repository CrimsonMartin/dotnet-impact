/**
 * `impact serve`: a per-repo daemon that keeps the extension's resident
 * machinery (warm vstest/MTP sessions, hot-patch delta service) alive
 * between CLI runs. See docs/serve.md for the design and its guarantees.
 *
 * Shape: one process per repo cache dir, single-instance via
 * `<cacheDir>/serve.lock`, advertised via serve.json, one run at a time
 * (FIFO; `affected` is read-only and skips the queue). Each request gets a
 * FRESH Runner — exactly what an in-process CLI run constructs (map,
 * bindings, last failures read from disk) — carrying the daemon's resident
 * components, so the only difference from a cold CLI run is speed.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { recordCacheUse, releaseCacheUse } from "../cachePrune";
import { executeRun, ExecuteRunOptions, RunReport } from "../cliRun";
import { WarmCoverage } from "../coverageSession";
import { HotPatcher } from "../hotpatch";
import { acquireFileLock } from "../lock";
import { MtpSessionRunner } from "../mtpSession";
import { Runner } from "../runner";
import { cacheDirFor } from "../util";
import { SessionRunner } from "../vstestSession";
import { Coherence } from "./coherence";
import { killDescendants, treeMemory, descendants } from "./procTree";
import {
  buildId,
  ClientMsg,
  DaemonMsg,
  DaemonStatus,
  encode,
  endpointFor,
  ensurePrivateSocketDir,
  HEARTBEAT_MS,
  impactVersion,
  LineReader,
  packageRoot,
  PROTOCOL,
  readServeInfo,
  removeServeInfo,
  RunMsg,
  serveLockPath,
  writeServeInfo,
} from "./protocol";

export interface DaemonOptions {
  /** Exit after this many minutes without a request; 0 = never. */
  idleMinutes: number;
  /** Wire WarmCoverage like the extension does (unused by CLI runs today). */
  warmCoverage?: boolean;
  log?: (m: string) => void;
  /** Don't install process signal handlers (tests embedding a daemon). */
  embedded?: boolean;
  /** Test seam: replaces executeRun. */
  executeImpl?: (runner: Runner, opts: ExecuteRunOptions) => Promise<RunReport>;
  /** Test seam: false skips wiring sessions / hot patch (no dotnet needed). */
  residents?: boolean;
  /** Health-check cadence (repo still there, serve.json still ours); default 10 s. */
  healthMs?: number;
}

interface Job {
  sock: net.Socket;
  msg: RunMsg;
  abort: AbortController;
  settled: boolean;
}

export class ServeDaemon {
  readonly repoRoot: string;
  readonly endpoint: string;
  private readonly token = crypto.randomBytes(24).toString("hex");
  private readonly startedAt = new Date();
  private server: net.Server | undefined;
  private releaseServeLock: (() => void) | null = null;
  private readonly log: (m: string) => void;

  private sessions: SessionRunner | null = null;
  private mtpSessions: MtpSessionRunner | null = null;
  private hotpatch: HotPatcher | null = null;
  private coverageWarm: WarmCoverage | null = null;
  private ready: Promise<void> = Promise.resolve();
  private readonly coherence: Coherence;

  private readonly queue: Job[] = [];
  private active: Job | null = null;
  private activeRunner: Runner | null = null;
  private runs = 0;
  private lastActivity = Date.now();
  private lastRun: DaemonStatus["lastRun"];
  private idleTimer: NodeJS.Timeout | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  private stopping: Promise<void> | null = null;
  private exitResolve: (code: number) => void = () => undefined;
  readonly exited: Promise<number>;

  constructor(repoRoot: string, private readonly opts: DaemonOptions) {
    this.repoRoot = repoRoot;
    this.endpoint = endpointFor(repoRoot);
    this.log = opts.log ?? ((m) => process.stderr.write(`${new Date().toISOString()} ${m}\n`));
    this.coherence = new Coherence(repoRoot, this.log);
    this.exited = new Promise((r) => (this.exitResolve = r));
  }

  /**
   * Claim the repo, listen, advertise. Throws `already running` when another
   * live daemon holds serve.lock for this cache dir.
   */
  async start(): Promise<void> {
    fs.mkdirSync(cacheDirFor(this.repoRoot), { recursive: true });
    this.releaseServeLock = await acquireFileLock(serveLockPath(this.repoRoot), 0, { exclusive: true });
    if (!this.releaseServeLock) {
      const info = readServeInfo(this.repoRoot);
      throw new Error(`impact serve is already running for this repository${info ? ` (pid ${info.pid})` : ""}`);
    }
    try {
      ensurePrivateSocketDir(this.endpoint);
      // We own serve.lock, so any socket file left here is a dead daemon's.
      if (process.platform !== "win32") fs.rmSync(this.endpoint, { force: true });
      this.server = net.createServer((sock) => this.onConnection(sock));
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(this.endpoint, () => {
          this.server!.off("error", reject);
          resolve();
        });
      });
      if (process.platform !== "win32") fs.chmodSync(this.endpoint, 0o600);
      writeServeInfo(this.repoRoot, {
        protocol: PROTOCOL,
        build: buildId(),
        version: impactVersion(),
        pid: process.pid,
        endpoint: this.endpoint,
        token: this.token,
        repoRoot: this.repoRoot,
        startedAt: this.startedAt.toISOString(),
        idleMinutes: this.opts.idleMinutes,
      });
    } catch (e) {
      this.server?.close();
      for (const s of this.sockets) s.destroy(); // idle status/hello connections too
      this.releaseServeLock();
      this.releaseServeLock = null;
      throw e;
    }
    recordCacheUse(this.repoRoot);
    if (this.opts.residents !== false) this.ready = this.wireResidents();
    this.armIdle();
    this.watchdog = setInterval(() => this.checkHealth(), this.opts.healthMs ?? 10_000);
    this.watchdog.unref();
    if (!this.opts.embedded) {
      for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
        process.on(sig, () => void this.shutdown(`received ${sig}`));
      }
    }
    this.log(
      `serve: listening on ${this.endpoint} (pid ${process.pid}, build ${buildId()}, idle exit ${
        this.opts.idleMinutes > 0 ? `${this.opts.idleMinutes} min` : "off"
      })`
    );
  }

  /** The extension's activate() wiring, minus the editor: hot patch first, sessions with its runsettings. */
  private async wireResidents(): Promise<void> {
    const pkg = packageRoot();
    const hot = new HotPatcher(
      this.repoRoot,
      path.join(pkg, "helper-deltas"),
      path.join(pkg, "helper-hotpatch"),
      (m) => this.log(m),
      "serve"
    );
    const ok = await hot.prepareRunsettings().catch((e) => {
      this.log(`hot-patch: init error: ${String(e)}`);
      return false;
    });
    this.sessions = new SessionRunner(
      this.repoRoot,
      path.join(pkg, "helper"),
      (m) => this.log(m),
      ok ? hot.runsettingsFile : undefined
    );
    if (ok) this.hotpatch = hot;
    this.mtpSessions = new MtpSessionRunner((m) => this.log(m), hot.hookEnv() ?? {});
    if (this.opts.warmCoverage) {
      this.coverageWarm = new WarmCoverage(this.repoRoot, path.join(pkg, "helper"), (m) => this.log(m));
    }
    this.log(
      ok
        ? "hot-patch: ready (runsettings prepared, delta service on demand)"
        : "hot-patch: UNAVAILABLE — hook helper failed to build; runs use warm sessions + build path"
    );
  }

  private newRunner(onLog: (m: string) => void): Runner {
    const runner = new Runner(this.repoRoot);
    runner.logSink = (m) => {
      this.log(m);
      onLog(m);
    };
    runner.sessions = this.sessions;
    runner.mtpSessions = this.mtpSessions;
    runner.hotpatch = this.hotpatch;
    runner.coverageWarm = this.coverageWarm;
    return runner;
  }

  // ---- connections ----

  private readonly sockets = new Set<net.Socket>();

  private onConnection(sock: net.Socket): void {
    this.sockets.add(sock);
    sock.on("close", () => this.sockets.delete(sock));
    let authed = false;
    let sameBuild = false;
    let job: Job | null = null;
    const send = (m: DaemonMsg) => {
      if (!sock.destroyed) sock.write(encode(m));
    };
    const reader = new LineReader(
      (raw) => {
        const msg = raw as ClientMsg;
        if (!authed) {
          if (msg?.type !== "hello" || !this.tokenOk((msg as { token?: unknown }).token)) {
            send({ type: "refused", code: "bad-token", message: "authentication failed", protocol: PROTOCOL, build: buildId() });
            sock.end();
            return;
          }
          authed = true;
          sameBuild = msg.protocol === PROTOCOL && msg.build === buildId();
          // Always answer with our identity, even to a different build: the
          // client decides (it stops us, or runs in-process). `stop` is the
          // one request every protocol version accepts.
          send({ type: "welcome", protocol: PROTOCOL, build: buildId(), version: impactVersion(), pid: process.pid });
          return;
        }
        switch (msg?.type) {
          case "stop":
            send({ type: "stopping" });
            sock.end();
            void this.shutdown("stop requested");
            return;
          case "status":
            send({ type: "status", status: this.status() });
            return;
          case "run":
            if (!sameBuild) {
              send({ type: "refused", code: "build", message: "daemon runs a different Impact build", protocol: PROTOCOL, build: buildId() });
              sock.end();
              return;
            }
            if (this.stopping) {
              send({ type: "refused", code: "stopping", message: "daemon is shutting down", protocol: PROTOCOL, build: buildId() });
              sock.end();
              return;
            }
            if (job) {
              sock.destroy(); // one run per connection
              return;
            }
            job = this.enqueue(sock, msg);
            return;
          case "cancel":
            // The client's own budget ran out (--timeout) or it was
            // interrupted: abort with its reason so the report says so.
            if (job && !job.settled) {
              const i = this.queue.indexOf(job);
              if (i >= 0) {
                this.queue.splice(i, 1);
                job.settled = true;
                sock.destroy();
              } else job.abort.abort(String(msg.reason || "cancelled"));
            }
            return;
          default:
            sock.destroy();
        }
      },
      () => sock.destroy()
    );
    sock.on("data", (c) => reader.push(c));
    sock.on("error", () => undefined);
  }

  private tokenOk(t: unknown): boolean {
    if (typeof t !== "string" || t.length !== this.token.length) return false;
    return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(this.token));
  }

  // ---- runs ----

  private enqueue(sock: net.Socket, msg: RunMsg): Job {
    this.lastActivity = Date.now();
    clearTimeout(this.idleTimer);
    const job: Job = { sock, msg, abort: new AbortController(), settled: false };
    sock.on("close", () => {
      if (job.settled) return;
      // Client gone (killed, Ctrl-C, gave up waiting in the queue): a queued
      // run is dropped, a running one aborted; executeRun releases the lock.
      job.abort.abort("cancelled");
      const i = this.queue.indexOf(job);
      if (i >= 0) {
        this.queue.splice(i, 1);
        job.settled = true;
      }
      if (this.active === job) this.log("serve: client disconnected mid-run — cancelling");
    });
    const ahead = this.queue.length + (this.active ? 1 : 0);
    // The client bounds its own wait (its shadow-lock budget) and falls back
    // to an in-process run, which then meets the held lock like any other
    // process would: same verdict as two in-process runs racing.
    if (ahead > 0) sock.write(encode({ type: "queued", ahead }));
    this.queue.push(job);
    this.pump();
    return job;
  }

  private pump(): void {
    if (this.active || this.queue.length === 0) return;
    const job = this.queue.shift()!;
    this.active = job;
    void this.execute(job).finally(() => {
      this.active = null;
      this.lastActivity = Date.now();
      this.pump();
      this.armIdle();
    });
  }

  private async execute(job: Job): Promise<void> {
    const send = (m: DaemonMsg) => {
      if (!job.sock.destroyed) job.sock.write(encode(m));
    };
    const started = Date.now();
    send({ type: "started" });
    const heartbeat = setInterval(() => send({ type: "heartbeat" }), HEARTBEAT_MS);
    let fastPath: string | undefined;
    let runner: Runner | null = null;
    let coherence: { finish(ok: boolean): void } | null = null;
    let report: RunReport | null = null;
    try {
      await this.ready;
      runner = this.newRunner((m) => {
        const hit = /^timing: fastpath=(\S+)/.exec(m);
        if (hit) fastPath = hit[1];
      });
      this.activeRunner = runner;
      coherence = this.coherence.attach(runner);
      report = await (this.opts.executeImpl ?? executeRun)(runner, {
        ...job.msg.opts,
        signal: job.abort.signal,
        onProgress: (line, live) => send(live ? { type: "progress", line, live: true } : { type: "progress", line }),
      });
    } catch (e) {
      this.log(`serve: run failed: ${(e as Error).message}`);
    } finally {
      clearInterval(heartbeat);
      // Warm state survives only a run that completed: an abort or an
      // internal error may have left hosts and delta service disagreeing.
      const incomplete =
        !report ||
        (report.status === "not-verified" &&
          ["internal-error", "timeout", "no-results", "interrupted", "cancelled"].includes(report.reason ?? ""));
      coherence?.finish(!incomplete && !job.abort.signal.aborted);
      runner?.staticMapper.dispose();
      if (this.activeRunner === runner) this.activeRunner = null;
    }
    job.settled = true;
    if (!report) {
      // No `done`: the client treats a run without a verdict like a crashed
      // daemon and runs in-process. Never a made-up result.
      job.sock.destroy();
      return;
    }
    const ms = Date.now() - started;
    this.runs++;
    this.lastRun = { status: report.status, fastPath, ms, at: new Date().toISOString() };
    send({ type: "done", report, fastPath, ms });
    job.sock.end();
  }

  // ---- status / lifecycle ----

  status(): DaemonStatus {
    const mem = treeMemory();
    return {
      pid: process.pid,
      version: impactVersion(),
      build: buildId(),
      repoRoot: this.repoRoot,
      startedAt: this.startedAt.toISOString(),
      idleMinutes: this.opts.idleMinutes,
      idleMs: this.active ? 0 : Date.now() - this.lastActivity,
      runs: this.runs,
      busy: this.active !== null,
      queued: this.queue.length,
      lastRun: this.lastRun,
      memory: {
        totalBytes: mem.totalBytes,
        processes: mem.processes.map((p) => ({ pid: p.pid, name: p.name, rssBytes: p.rssBytes })),
      },
      foreignResets: this.coherence.foreignResets,
    };
  }

  private armIdle(): void {
    clearTimeout(this.idleTimer);
    if (!(this.opts.idleMinutes > 0) || this.stopping) return;
    this.idleTimer = setTimeout(() => {
      if (this.active || this.queue.length > 0) return this.armIdle();
      void this.shutdown(`idle for ${this.opts.idleMinutes} min`);
    }, this.opts.idleMinutes * 60_000);
  }

  private checkHealth(): void {
    if (this.stopping) return;
    if (!fs.existsSync(path.join(this.repoRoot, ".git"))) {
      void this.shutdown("repository no longer exists at its path (deleted or moved)");
      return;
    }
    const info = readServeInfo(this.repoRoot);
    if (!info || info.pid !== process.pid) {
      void this.shutdown("serve.json removed or replaced (cache cleared?)");
    }
  }

  /**
   * Stop serving and give back every resource: abort the run in flight, close
   * the socket, dispose the resident components, then make sure no
   * descendant (testhost, vstest.console, delta service, static helper)
   * outlives us — whatever is still alive after a grace period is killed.
   */
  shutdown(reason: string): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      this.log(`serve: shutting down — ${reason}`);
      clearTimeout(this.idleTimer);
      clearInterval(this.watchdog);
      for (const j of this.queue.splice(0)) {
        j.settled = true;
        j.sock.destroy(); // client falls back to an in-process run
      }
      this.active?.abort.abort("cancelled");
      const t0 = Date.now();
      while (this.active && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
      this.active?.sock.destroy();
      this.server?.close();
      if (process.platform !== "win32") {
        try {
          fs.rmSync(this.endpoint, { force: true });
        } catch {
          /* ignore */
        }
      }
      removeServeInfo(this.repoRoot, process.pid);
      try {
        this.sessions?.dispose(true);
        await this.mtpSessions?.releaseAll();
        this.mtpSessions?.dispose();
        this.hotpatch?.dispose();
        this.coverageWarm?.dispose();
        this.activeRunner?.staticMapper.dispose();
      } catch (e) {
        this.log(`serve: dispose error: ${String(e)}`);
      }
      // An embedded daemon (tests) shares its process with other children: leave those alone.
      if (!this.opts.embedded) {
        const t1 = Date.now();
        while (descendants().length > 0 && Date.now() - t1 < 3_000) await new Promise((r) => setTimeout(r, 100));
        const killed = killDescendants();
        if (killed > 0) {
          this.log(`serve: killed ${killed} leftover child process(es)`);
          const t2 = Date.now();
          while (descendants().length > 0 && Date.now() - t2 < 2_000) await new Promise((r) => setTimeout(r, 50));
        }
      }
      releaseCacheUse(this.repoRoot);
      this.releaseServeLock?.();
      this.releaseServeLock = null;
      this.log("serve: stopped");
      this.exitResolve(0);
    })();
    return this.stopping;
  }
}

/** Foreground entry (`impact serve`): run until stopped; resolves with the exit code. */
export async function runDaemon(repoRoot: string, opts: DaemonOptions): Promise<number> {
  const d = new ServeDaemon(repoRoot, opts);
  try {
    await d.start();
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 1;
  }
  return d.exited;
}

import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import type { RunGap, TestOutcome } from "./runner";
import { ensureSharedHelper } from "./sharedHelpers";
import { exec, formatSeconds, resolveDotnet, testRunTimeoutMs } from "./util";

interface HelperTest {
  fqn: string;
  display: string;
  outcome: "passed" | "failed" | "skipped";
  durationMs: number;
  message?: string;
  /** ErrorMessage alone (newer helpers); `message` is message + stack. */
  error?: string | null;
  stack?: string | null;
}

export interface SessionRunResult {
  ok: boolean;
  outcomes: TestOutcome[];
  output: string;
  /** The run timed out: `outcomes` are whatever arrived before it was stopped. */
  gap?: RunGap;
}

/**
 * Class FQN from a test-case FQN: everything before the last top-level dot.
 * Paren-aware so NUnit parameterized fixtures ("Ns.Fixture(1).Method(2)")
 * keep the fixture args on the class, matching the TRX className.
 */
export function classOf(fqn: string): string {
  let depth = 0;
  let lastDot = -1;
  for (let i = 0; i < fqn.length; i++) {
    const ch = fqn[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "." && depth === 0) lastDot = i;
  }
  return lastDot > 0 ? fqn.slice(0, lastDot) : fqn;
}

/** Message type that only a vstest.console with the test-session API contains. */
const SESSION_API_MARKER = Buffer.from("TestSession.StartTestSession", "utf16le");

/**
 * Whether the vstest.console at `vstestDll` can keep warm testhosts
 * (StartTestSession). vstest 18.10 removed the API (the .NET 11 SDK ships
 * 18.12): it logs the request as an invalid message and never answers it.
 */
export function vstestSupportsSessions(vstestDll: string): boolean {
  try {
    const lib = path.join(path.dirname(vstestDll), "Microsoft.TestPlatform.CommunicationUtilities.dll");
    return fs.readFileSync(lib).includes(SESSION_API_MARKER);
  } catch {
    return true; // unknown layout: the helper's bounded session start decides
  }
}

/**
 * Client-side limit on top of the run timeout the helper enforces itself
 * (it also has to start the session first), so it fires only when the
 * helper is stuck.
 */
const RUN_TIMEOUT_SLACK_MS = 3 * 60 * 1000;

/**
 * Persistent test runner: builds and manages the shipped C# helper, which
 * keeps vstest.console + pre-warmed testhost sessions alive between runs so
 * an incremental run costs milliseconds of dispatch instead of seconds of
 * startup. All methods degrade gracefully: any failure marks the runner
 * unavailable and callers fall back to plain `dotnet test`.
 */
export class SessionRunner {
  private proc: ChildProcess | undefined;
  private ready = false;
  private broken = false;
  private startFailures = 0;
  private disposed = false;
  private nextId = 1;
  private buffer = "";
  private starting: Promise<boolean> | null = null;
  private readonly pending = new Map<
    number,
    {
      tests: HelperTest[];
      logs: string[];
      resolve: (r: { ok: boolean; error?: string; warm?: boolean; started?: boolean; timedOut?: boolean }) => void;
    }
  >();
  /** Serializes runs: the helper handles one command at a time. */
  private chain: Promise<unknown> = Promise.resolve();
  private stderrTail: string[] = [];

  constructor(
    private readonly repoRoot: string,
    /** Absolute path to the helper source dir shipped with the extension. */
    private readonly helperSrcDir: string,
    private readonly log: (msg: string) => void = () => undefined,
    /** Optional runsettings file applied to every session/run (hot-patch env). */
    private readonly runsettingsFile?: string
  ) {}

  get available(): boolean {
    return !this.broken;
  }

  /** Published helper build directory once buildHelper has found or built one. */
  private helperDir: string | undefined;

  private async findVstestConsole(): Promise<string | undefined> {
    const res = await exec("dotnet", ["--list-sdks"], this.repoRoot);
    // lines like: "10.0.400 [/home/user/.dotnet/sdk]"
    // The newest SDK's. When it has no test sessions, start() swaps in a
    // NuGet-restored vstest.console instead of an older installed SDK's:
    // those cannot read the runtimeconfig.dev.json a .NET 11 SDK build writes.
    let best: { version: string; p: string } | undefined;
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.match(/^(\d+\.\d+\.\d+[^ ]*) \[(.+)\]$/);
      if (!m) continue;
      const p = path.join(m[2], m[1], "vstest.console.dll");
      if (!fs.existsSync(p)) continue;
      if (!best || compareVersions(m[1], best.version) > 0) best = { version: m[1], p };
    }
    return best?.p;
  }

  /** The session-capable vstest.console a `bundleVstest` helper build recorded, if it is still on disk. */
  private bundledVstest(dir = this.helperDir): string | undefined {
    if (!dir) return undefined;
    try {
      const p = fs.readFileSync(path.join(dir, "vstest-console-path.txt"), "utf8").trim();
      return p && fs.existsSync(p) && vstestSupportsSessions(p) ? p : undefined;
    } catch {
      return undefined;
    }
  }

  private async buildHelper(bundleVstest = false): Promise<string | undefined> {
    const src =
      fs.readFileSync(path.join(this.helperSrcDir, "Program.cs"), "utf8") +
      fs.readFileSync(path.join(this.helperSrcDir, "ImpactRunner.csproj"), "utf8");
    // One content-addressed build shared by every repo cache (sharedHelpers.ts);
    // the vstest-bundling variant is a separate build with its own key.
    const built = await ensureSharedHelper({
      name: "ImpactRunner",
      csproj: path.join(this.helperSrcDir, "ImpactRunner.csproj"),
      source: src,
      extraArgs: bundleVstest ? ["-p:ImpactBundleVstest=true"] : [],
      variant: bundleVstest ? "bundle" : undefined,
      isUsable: bundleVstest ? (dir) => !!this.bundledVstest(dir) : undefined,
      log: (m) => this.log(m.startsWith("building") ? "building persistent test runner helper (one-time, shared by all repos)…" : m),
    });
    if (!built) return undefined;
    this.helperDir = built.dir;
    return built.dll;
  }

  /** Start (or confirm) the helper. Returns false if unavailable. */
  async ensureStarted(): Promise<boolean> {
    if (this.broken) return false;
    if (this.proc && this.ready) return true;
    this.starting ??= this.start();
    const ok = await this.starting;
    if (!ok) this.starting = null;
    return ok;
  }

  private async start(): Promise<boolean> {
    try {
      this.disposed = false;
      this.buffer = ""; // a killed helper may have left a partial line behind
      let vstest = await this.findVstestConsole();
      if (!vstest) {
        this.log("no vstest.console.dll found in any SDK; persistent sessions off");
        this.broken = true; // structural: no retry will change this
        return false;
      }
      const bundle = !vstestSupportsSessions(vstest);
      if (bundle) {
        this.log(
          `${vstest} has no test-session API (removed in vstest 18.10; the .NET 11 SDK ships 18.12); ` +
            "using Microsoft.TestPlatform.Portable 18.9.0 from NuGet for warm test hosts"
        );
      }
      const dll = await this.buildHelper(bundle);
      if (!dll) {
        this.broken = true; // structural: helper source doesn't build here
        return false;
      }
      if (bundle) {
        const bundled = this.bundledVstest();
        if (!bundled) {
          this.log("no vstest.console with test sessions available; persistent sessions off, runs use dotnet test");
          this.broken = true; // structural: without sessions the helper would only hang
          return false;
        }
        vstest = bundled;
      }
      if (this.disposed) return false; // disposed while we were building
      const dotnet = resolveDotnet();
      const env = { ...process.env };
      if (path.isAbsolute(dotnet)) {
        env.DOTNET_ROOT = path.dirname(dotnet);
        env.PATH = `${path.dirname(dotnet)}${path.delimiter}${env.PATH ?? ""}`;
      }
      const helperArgs = [dll, vstest];
      if (this.runsettingsFile) helperArgs.push(this.runsettingsFile);
      const proc = spawn(dotnet, helperArgs, { cwd: this.repoRoot, env, stdio: ["pipe", "pipe", "pipe"] });
      this.proc = proc;
      this.proc.on("error", (e) => {
        if (this.proc !== proc) return; // a disposed predecessor
        this.log(`helper spawn error: ${String(e)}`);
        this.ready = false;
        this.proc = undefined;
        for (const [, p] of this.pending) p.resolve({ ok: false, error: "helper spawn error" });
        this.pending.clear();
      });
      this.proc.stdin!.on("error", () => undefined); // EPIPE after a crash: handled via exit
      this.proc.stdout!.on("data", (d: Buffer) => this.onData(d.toString()));
      this.proc.stderr!.on("data", (d: Buffer) => {
        this.stderrTail = [...this.stderrTail, d.toString()].slice(-20);
      });
      this.proc.on("exit", (code) => {
        if (code === 4) {
          // Helper's exit code for "vstest.console never answered StartTestSession".
          // Structural, so it counts whichever helper reports it — also one
          // that was disposed in the meantime.
          this.log("vstest.console does not support test sessions; persistent sessions off, runs use dotnet test");
          this.broken = true;
        }
        // A helper disposed earlier (superseded run, idle release) can exit
        // after its successor started: that exit must not orphan the new one.
        if (this.proc !== proc) return;
        this.ready = false;
        this.proc = undefined;
        // Reject anything in flight; callers fall back.
        for (const [, p] of this.pending) p.resolve({ ok: false, error: "helper exited" });
        this.pending.clear();
      });
      const ok = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 30_000);
        this.onReady = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });
      if (!ok) {
        this.log(`helper did not become ready; stderr: ${this.stderrTail.join("").slice(-500)}`);
        this.dispose();
        // Transient (slow cold start, contention): retry on later runs, give up
        // for the session only after repeated failures.
        if (++this.startFailures >= 3) this.broken = true;
        return false;
      }
      this.startFailures = 0;
      this.ready = true;
      this.log("persistent test session runner ready");
      return true;
    } catch (e) {
      this.log(`session runner start failed: ${String(e)}`);
      if (++this.startFailures >= 3) this.broken = true;
      return false;
    }
  }

  private onReady: () => void = () => undefined;

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: {
        id?: number;
        type?: string;
        tests?: HelperTest[];
        ok?: boolean;
        error?: string;
        message?: string;
        warm?: boolean;
        started?: boolean;
        timedOut?: boolean;
      };
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // non-protocol noise
      }
      if (msg.type === "ready") {
        this.onReady();
        continue;
      }
      const p = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
      if (!p) continue;
      if (msg.type === "results" && msg.tests) p.tests.push(...msg.tests);
      if (msg.type === "log" && msg.message) p.logs.push(msg.message);
      if (msg.type === "done") {
        this.pending.delete(msg.id!);
        p.resolve({ ok: msg.ok === true, error: msg.error, warm: msg.warm, started: msg.started, timedOut: msg.timedOut === true });
      }
    }
  }

  private send(cmd: object): void {
    try {
      this.proc?.stdin?.write(JSON.stringify(cmd) + "\n");
    } catch {
      /* dead helper: pending entries resolve via the exit handler */
    }
  }

  /**
   * Run tests in `dll` (optionally filtered). Returns null when the runner is
   * unavailable — the caller must fall back to `dotnet test`.
   */
  async runFilter(
    dll: string,
    filter: string | undefined,
    signal?: AbortSignal
  ): Promise<SessionRunResult | null> {
    if (!(await this.ensureStarted())) return null;
    const task = this.chain.then(async (): Promise<SessionRunResult | null> => {
      if (signal?.aborted || !this.proc) return null;
      const id = this.nextId++;
      const tests: HelperTest[] = [];
      const logs: string[] = [];
      const done = new Promise<{ ok: boolean; error?: string; timedOut?: boolean }>((resolve) => {
        this.pending.set(id, { tests, logs, resolve });
      });
      const timeoutMs = testRunTimeoutMs();
      const onAbort = () => {
        // No per-run cancel in the protocol: kill the helper; it respawns next run.
        this.dispose();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.sessionDlls.add(dll);
      this.send({ id, cmd: "run", dll, filter, timeoutMs });
      let timer: NodeJS.Timeout | undefined;
      const clientLimit = timeoutMs + RUN_TIMEOUT_SLACK_MS;
      const res = await Promise.race([
        done,
        new Promise<{ ok: boolean; error?: string; timedOut?: boolean }>((resolve) => {
          timer = setTimeout(
            () => resolve({ ok: false, error: "session helper did not answer", timedOut: true }),
            clientLimit
          );
        }),
      ]);
      clearTimeout(timer);
      if (this.pending.delete(id)) {
        // Still pending means the timer won: the helper is stuck. Kill it; the next run respawns it.
        this.log(`session helper gave no answer for ${formatSeconds(clientLimit)}; killing it`);
        this.dispose(true);
      }
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) return null;
      if (res.timedOut) {
        // A hung test: falling back to dotnet test would only hang again for
        // as long. Report what arrived; the run is not verified.
        this.log(`session run of ${path.basename(dll)} timed out after ${formatSeconds(timeoutMs)}`);
        return {
          ok: false,
          outcomes: tests.map(toOutcome),
          output: logs.length > 0 ? logs.join("\n") + "\n" : "",
          gap: {
            kind: "timeout",
            target: path.basename(dll),
            detail:
              `the warm test session running ${path.basename(dll)} ran longer than the ${formatSeconds(timeoutMs)} ` +
              "test-run timeout (IMPACT_TEST_TIMEOUT) and was stopped",
          },
        };
      }
      if (!res.ok && tests.length === 0) {
        // The reason is in what vstest reported for this run or on the helper's stderr.
        const detail = [...logs, this.stderrTail.join("")].join("\n").trim().slice(0, 1500);
        this.log(`session run failed (${res.error ?? "unknown"}); falling back${detail ? `\n${detail}` : ""}`);
        return null;
      }
      // Zero matches must not read as green (dotnet test fails on a stale
      // filter; mirror that so a renamed class surfaces instead of vanishing).
      if (tests.length === 0) {
        return {
          ok: false,
          outcomes: [],
          output: `no tests matched${filter ? ` filter: ${filter}` : ""} in ${path.basename(dll)}\n`,
        };
      }
      const outcomes: TestOutcome[] = tests.map(toOutcome);
      return {
        ok: res.ok && outcomes.every((o) => o.passed || o.skipped),
        outcomes,
        // Testhost console output, so failure diagnostics match dotnet test.
        output: logs.length > 0 ? logs.join("\n") + "\n" : "",
      };
    });
    this.chain = task.catch(() => undefined);
    return task;
  }

  /** The helper process is up (nothing is spawned by asking). */
  get running(): boolean {
    return !!this.proc && this.ready;
  }

  /**
   * Start the pre-warmed testhost for `dll` without running anything, so the
   * host exists (and has registered with the hot-patch hook) before a delta
   * is pushed. `probe` starts nothing — not even the helper — and only
   * reports whether a current session exists. Null = helper unavailable.
   * `started` tells the caller which hosts are ITS to release again if the
   * state they were warmed for turns out not to hold.
   */
  async warm(dll: string, opts: { probe?: boolean } = {}): Promise<{ warm: boolean; started: boolean } | null> {
    if (opts.probe) {
      if (!this.running) return { warm: false, started: false };
    } else if (!(await this.ensureStarted())) return null;
    const task = this.chain.then(async (): Promise<{ warm: boolean; started: boolean } | null> => {
      if (!this.proc) return opts.probe ? { warm: false, started: false } : null;
      const id = this.nextId++;
      const done = new Promise<{ ok: boolean; warm?: boolean; started?: boolean }>((resolve) => {
        this.pending.set(id, { tests: [], logs: [], resolve });
      });
      this.send({ id, cmd: "warm", dll, ...(opts.probe ? { probe: true } : {}) });
      const res = await done;
      // The Windows release-before-build sweep must cover warmed hosts too.
      if (res.warm) this.sessionDlls.add(dll);
      return { warm: res.ok && res.warm === true, started: res.started === true };
    });
    this.chain = task.catch(() => undefined);
    return task;
  }

  /** Every dll a session was ever started for; the release-all sweep target. */
  private readonly sessionDlls = new Set<string>();

  /**
   * Stop the session holding `dll` so a rebuild can overwrite it (Windows
   * locks). Serialized on the command chain: a release issued while a run is
   * in flight must wait for that run — the helper only reads the next command
   * afterwards, and a caller that proceeds to build before the host actually
   * let go would hit the very dll lock this exists to prevent.
   */
  async release(dll: string): Promise<void> {
    if (!this.proc || !this.ready) return;
    this.sessionDlls.delete(dll);
    const task = this.chain.then(async () => {
      if (!this.proc) return;
      const id = this.nextId++;
      const done = new Promise<{ ok: boolean }>((resolve) => {
        this.pending.set(id, { tests: [], logs: [], resolve });
      });
      this.send({ id, cmd: "release", dll });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([done, new Promise((r) => (timer = setTimeout(r, 10_000)))]);
      clearTimeout(timer);
      this.pending.delete(id); // a timed-out release must not leak its entry
    });
    this.chain = task.catch(() => undefined);
    await task;
  }

  /**
   * Stop every warm session before a build: on Windows any testhost locks not
   * just its own test dll but every dependency assembly it loaded, so a
   * rebuild of a shared project fails unless all of them let go.
   */
  async releaseAll(): Promise<void> {
    // All queued at once: a run issued right after this call must find every
    // release ahead of it on the command chain, not just the first.
    await Promise.all([...this.sessionDlls].map((dll) => this.release(dll)));
  }

  /** `immediate` skips the graceful window — use when the host is exiting. */
  dispose(immediate = false): void {
    this.disposed = true;
    const proc = this.proc;
    try {
      this.send({ cmd: "shutdown" });
      if (immediate) proc?.kill();
      else setTimeout(() => proc?.kill(), 2000);
    } catch {
      /* ignore */
    }
    // Commands in flight die with the process: answer them now (the exit
    // handler no longer speaks for a disposed helper).
    for (const [, p] of this.pending) p.resolve({ ok: false, error: "helper disposed" });
    this.pending.clear();
    this.sessionDlls.clear(); // its hosts are gone with it
    this.ready = false;
    this.proc = undefined;
    this.starting = null;
  }
}

function toOutcome(t: HelperTest): TestOutcome {
  return {
    classFqn: classOf(t.fqn),
    method: t.display || t.fqn,
    passed: t.outcome === "passed",
    skipped: t.outcome === "skipped",
    // Same split as a TRX (message, stack trace separately) when the
    // helper sends the parts: outcomes, and the CLI report built from
    // them, are then identical whichever runner produced them.
    message: t.error !== undefined || t.stack !== undefined ? t.error ?? undefined : t.message ?? undefined,
    stackTrace: t.stack ?? undefined,
    durationMs: t.durationMs,
  };
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map(Number);
  const pb = b.split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

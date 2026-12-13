/**
 * Client side of `impact serve`: find the repo's daemon, hand it a run,
 * relay its output, and fall back to an in-process run whenever the daemon
 * cannot give a verdict (absent, stale, other build, crashed, hung).
 *
 * The rule that keeps this safe: the client only ever reports an exit code
 * that arrived in a `done` message. Anything else — connection refused, a
 * socket closing mid-run, heartbeats stopping — returns null and the caller
 * runs the command itself. stdout is buffered until `done` so a fallback
 * never prints a half-run's output in front of the real one; stderr is
 * relayed live (progress and FAIL lines for a human watching).
 */
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import type { ExecuteRunOptions, RunReport } from "../cliRun";
import {
  buildId,
  DaemonMsg,
  DaemonStatus,
  encode,
  HEARTBEAT_TIMEOUT_MS,
  LineReader,
  packageRoot,
  pidAlive,
  PROTOCOL,
  readServeInfo,
  removeServeInfo,
  ServeInfo,
  serveLogPath,
  WelcomeMsg,
} from "./protocol";

const CONNECT_TIMEOUT_MS = 3_000;

export interface Connection {
  sock: net.Socket;
  welcome: WelcomeMsg;
  info: ServeInfo;
  /** Next message (or null when the socket closed / timed out). */
  next(timeoutMs?: number): Promise<DaemonMsg | null>;
  close(): void;
}

/** Connect + authenticate. Null when nothing answers at the advertised endpoint. */
export async function connect(info: ServeInfo): Promise<Connection | null> {
  const sock = await new Promise<net.Socket | null>((resolve) => {
    const s = net.connect(info.endpoint);
    const t = setTimeout(() => {
      s.destroy();
      resolve(null);
    }, CONNECT_TIMEOUT_MS);
    s.once("connect", () => {
      clearTimeout(t);
      resolve(s);
    });
    s.once("error", () => {
      clearTimeout(t);
      resolve(null);
    });
  });
  if (!sock) return null;
  const inbox: DaemonMsg[] = [];
  let waiter: ((m: DaemonMsg | null) => void) | null = null;
  let closed = false;
  const reader = new LineReader(
    (m) => {
      if (waiter) {
        const w = waiter;
        waiter = null;
        w(m as DaemonMsg);
      } else inbox.push(m as DaemonMsg);
    },
    () => sock.destroy()
  );
  sock.on("data", (c) => reader.push(c));
  sock.on("error", () => undefined);
  sock.on("close", () => {
    closed = true;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(null);
    }
  });
  const next = (timeoutMs = HEARTBEAT_TIMEOUT_MS): Promise<DaemonMsg | null> => {
    if (inbox.length) return Promise.resolve(inbox.shift()!);
    if (closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        waiter = null;
        resolve(null);
      }, timeoutMs);
      waiter = (m) => {
        clearTimeout(t);
        resolve(m);
      };
    });
  };
  sock.write(encode({ type: "hello", protocol: PROTOCOL, build: buildId(), token: info.token }));
  const first = await next(CONNECT_TIMEOUT_MS);
  if (!first || first.type !== "welcome") {
    sock.destroy();
    return null;
  }
  return { sock, welcome: first, info, next, close: () => sock.destroy() };
}

export type Discovery =
  | { state: "none" }
  | { state: "running"; conn: Connection }
  /** Answered, but runs other code: must not serve our runs. */
  | { state: "mismatch"; conn: Connection }
  /** Process alive but not answering: leave it alone (pid may be reused). */
  | { state: "unresponsive"; info: ServeInfo };

/** Find the daemon for `repoRoot`, cleaning up after a dead one. */
export async function discover(repoRoot: string): Promise<Discovery> {
  const info = readServeInfo(repoRoot);
  if (!info) return { state: "none" };
  if (!pidAlive(info.pid)) {
    cleanupStale(repoRoot, info);
    return { state: "none" };
  }
  const conn = await connect(info);
  if (!conn) return { state: "unresponsive", info };
  if (conn.welcome.protocol !== PROTOCOL || conn.welcome.build !== buildId()) return { state: "mismatch", conn };
  return { state: "running", conn };
}

function cleanupStale(repoRoot: string, info: ServeInfo): void {
  removeServeInfo(repoRoot, info.pid);
  if (process.platform !== "win32") {
    try {
      fs.rmSync(info.endpoint, { force: true });
    } catch {
      /* ignore */
    }
  }
}

async function waitForExit(pid: number, ms: number): Promise<boolean> {
  const t0 = Date.now();
  while (pidAlive(pid)) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

/** Linux: is `pid` still an impact daemon (guards SIGTERM against pid reuse)? Elsewhere: assume yes. */
function looksLikeDaemon(pid: number): boolean {
  if (process.platform !== "linux") return true;
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return cmd.includes("serve");
  } catch {
    return false;
  }
}

/**
 * Stop the daemon behind `info`: the protocol's `stop` first (every version
 * accepts it), SIGTERM if it does not go away, SIGKILL as the last resort.
 */
export async function stopDaemon(repoRoot: string, conn: Connection | null, info: ServeInfo): Promise<boolean> {
  if (conn) {
    conn.sock.write(encode({ type: "stop" }));
    await conn.next(3_000);
    conn.close();
    if (await waitForExit(info.pid, 20_000)) {
      cleanupStale(repoRoot, info); // an older daemon may not remove its own files
      return true;
    }
  }
  if (pidAlive(info.pid) && looksLikeDaemon(info.pid)) {
    try {
      process.kill(info.pid, "SIGTERM");
    } catch {
      /* gone */
    }
    if (!(await waitForExit(info.pid, 15_000))) {
      try {
        process.kill(info.pid, "SIGKILL");
      } catch {
        /* gone */
      }
      await waitForExit(info.pid, 5_000);
    }
  }
  const dead = !pidAlive(info.pid);
  if (dead) cleanupStale(repoRoot, info);
  return dead;
}

/**
 * Start a detached daemon and wait until it answers. Returns the connection,
 * or null with the reason written to stderr.
 */
export async function startDetached(
  repoRoot: string,
  opts: { idleMinutes?: number; warmCoverage?: boolean; timeoutMs?: number } = {}
): Promise<Connection | null> {
  const log = serveLogPath(repoRoot);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  try {
    if (fs.statSync(log).size > 5 * 1024 * 1024) fs.renameSync(log, `${log}.1`);
  } catch {
    /* no log yet */
  }
  const fd = fs.openSync(log, "a", 0o600);
  const args = [path.join(packageRoot(), "out", "cli.js"), "serve"];
  if (opts.idleMinutes !== undefined) args.push("--idle-minutes", String(opts.idleMinutes));
  if (opts.warmCoverage) args.push("--warm-coverage");
  // Double fork: a short-lived launcher starts the daemon and exits, so the
  // daemon is never a child of this CLI process. (An interrupted `impact run`
  // kills its own process tree; an auto-started daemon must not be in it.)
  const launcher =
    "const { spawn } = require('child_process');" +
    "const [fd, ...args] = process.argv.slice(1);" +
    "const c = spawn(process.execPath, args, { detached: true, stdio: ['ignore', +fd, +fd], windowsHide: true });" +
    "process.stdout.write(String(c.pid)); c.unref();";
  const res = spawnSync(process.execPath, ["-e", launcher, "3", ...args], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "inherit", fd],
    env: { ...process.env, IMPACT_NO_DAEMON: "1" },
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  fs.closeSync(fd);
  const daemonPid = Number(res.stdout);
  if (!Number.isInteger(daemonPid) || daemonPid <= 0) {
    process.stderr.write(`impact serve: could not start the daemon; see ${log}\n`);
    return null;
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  while (Date.now() < deadline) {
    const info = readServeInfo(repoRoot);
    if (info && pidAlive(info.pid)) {
      const conn = await connect(info);
      if (conn && conn.welcome.build === buildId()) return conn;
      conn?.close();
      // Someone else's daemon won the race (another client auto-starting):
      // fine as long as it runs our build.
    }
    if (!pidAlive(daemonPid)) {
      const again = readServeInfo(repoRoot);
      if (again && pidAlive(again.pid)) continue;
      process.stderr.write(`impact serve: daemon exited during startup; see ${log}\n`);
      return null;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  process.stderr.write(`impact serve: daemon did not become ready in time; see ${log}\n`);
  return null;
}

export interface DelegateOptions {
  /** Start a detached daemon when none is running (`run --daemon`). */
  autoStart: boolean;
  /**
   * Asked before auto-starting: false when a daemon could not serve this run
   * anyway (no map, nothing affected, ...), so none is left idling.
   */
  worthStarting?: () => Promise<boolean>;
  idleMinutes?: number;
  /** `live` progress lines (the automatic map build), relayed as they arrive rather than replayed. */
  onLiveProgress?: (line: string) => void;
  /** Notes about the daemon itself (never results); default stderr. */
  note?: (s: string) => void;
}

export interface Served {
  report: RunReport;
  /** executeRun progress lines, in order, for the caller to replay. */
  progress: string[];
  /** Full fast-path label (hit | miss | off(<why>)). */
  fastPath?: string;
}

const DEFAULT_WAIT_LOCK_MS = 10_000;

/**
 * Hand an executeRun call to the repo's daemon. Returns the daemon's report,
 * or null when the caller must run in-process (no daemon, other build,
 * daemon died or hung mid-run, queue wait over budget). Never returns a
 * report the daemon did not send.
 */
export async function delegateRun(repoRoot: string, opts: ExecuteRunOptions, d: DelegateOptions): Promise<Served | null> {
  const note = d.note ?? ((s: string) => process.stderr.write(s));
  const found = await discover(repoRoot);
  let conn: Connection | null = null;
  if (found.state === "running") conn = found.conn;
  else if (found.state === "mismatch") {
    // An older (or newer) Impact left this daemon behind. Its warm state was
    // built by other code: retire it rather than mix builds.
    note(`impact: stopping daemon pid ${found.conn.info.pid} (build ${found.conn.welcome.build}, this CLI ${buildId()})\n`);
    await stopDaemon(repoRoot, found.conn, found.conn.info);
  } else if (found.state === "unresponsive") {
    note(`impact: daemon pid ${found.info.pid} is not answering; running in-process\n`);
    return null;
  }
  if (!conn && d.autoStart && (!d.worthStarting || (await d.worthStarting())))
    conn = await startDetached(repoRoot, { idleMinutes: d.idleMinutes });
  if (!conn) return null;

  const { signal, onProgress: _onProgress, ...wire } = opts;
  void _onProgress;
  if (signal?.aborted) {
    conn.close();
    return null;
  }
  const c = conn;
  const onAbort = () => c.sock.write(encode({ type: "cancel", reason: String(signal?.reason ?? "cancelled") }));
  signal?.addEventListener("abort", onAbort, { once: true });
  c.sock.write(encode({ type: "run", opts: wire }));
  const progress: string[] = [];
  // Waiting behind another client's run is bounded by our own lock budget,
  // the same wait an in-process run would spend on the held shadow lock.
  let queueDeadline: number | null = null;
  try {
    for (;;) {
      let timeout = Number(process.env.IMPACT_SERVE_HEARTBEAT_TIMEOUT_MS) || HEARTBEAT_TIMEOUT_MS;
      if (queueDeadline !== null) timeout = Math.max(1, Math.min(timeout, queueDeadline - Date.now()));
      const m = await c.next(timeout);
      if (!m) {
        if (queueDeadline !== null && Date.now() >= queueDeadline) {
          note("impact: daemon busy with another run; running in-process\n");
        } else if (!signal?.aborted) {
          note("impact: lost the daemon mid-run; running in-process\n");
        }
        return null; // the daemon sees the close and cancels or drops the run
      }
      switch (m.type) {
        case "queued":
          queueDeadline = Date.now() + (opts.waitLockMs ?? DEFAULT_WAIT_LOCK_MS);
          break;
        case "started":
          queueDeadline = null;
          break;
        case "progress":
          if (m.live && d.onLiveProgress) d.onLiveProgress(m.line);
          else progress.push(m.line);
          break;
        case "done":
          // An internal error inside the daemon says nothing about the code
          // under test: let the in-process run give the verdict instead.
          if (m.report.status === "not-verified" && m.report.reason === "internal-error") {
            note(`impact: daemon run failed (${m.report.detail ?? "internal error"}); running in-process\n`);
            return null;
          }
          return { report: m.report, progress, fastPath: m.fastPath };
        case "refused":
          return null;
        default:
          break; // heartbeat
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    c.close();
  }
}

export async function daemonStatus(repoRoot: string): Promise<{ status?: DaemonStatus; state: Discovery["state"]; info?: ServeInfo }> {
  const found = await discover(repoRoot);
  if (found.state === "none") return { state: "none" };
  if (found.state === "unresponsive") return { state: "unresponsive", info: found.info };
  found.conn.sock.write(encode({ type: "status" }));
  const m = await found.conn.next(10_000);
  found.conn.close();
  return { state: found.state, info: found.conn.info, status: m?.type === "status" ? m.status : undefined };
}

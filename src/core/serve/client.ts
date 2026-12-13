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
import { spawn } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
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
    if (await waitForExit(info.pid, 20_000)) return true;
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
  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, IMPACT_NO_DAEMON: "1" },
    windowsHide: true,
  });
  fs.closeSync(fd);
  let exitCode: number | null = null;
  child.on("exit", (code) => (exitCode = code ?? 1));
  child.unref();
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
    if (exitCode !== null) {
      const again = readServeInfo(repoRoot);
      if (again && pidAlive(again.pid)) continue;
      process.stderr.write(`impact serve: daemon exited during startup (exit ${exitCode}); see ${log}\n`);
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
  idleMinutes?: number;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

/**
 * Hand `argv` to the repo's daemon. Returns the run's exit code, or null when
 * the caller must run in-process (no daemon, other build, daemon died or
 * hung mid-run). Never returns an exit code the daemon did not send.
 */
export async function delegateRun(
  repoRoot: string,
  argv: string[],
  cwd: string,
  opts: DelegateOptions
): Promise<number | null> {
  const out = opts.stdout ?? ((s: string) => process.stdout.write(s));
  const err = opts.stderr ?? ((s: string) => process.stderr.write(s));
  const found = await discover(repoRoot);
  let conn: Connection | null = null;
  if (found.state === "running") conn = found.conn;
  else if (found.state === "mismatch") {
    // An older (or newer) Impact left this daemon behind. Its warm state was
    // built by other code: retire it rather than mix builds.
    err(
      `impact: stopping daemon pid ${found.conn.info.pid} (build ${found.conn.welcome.build}, this CLI ${buildId()})\n`
    );
    await stopDaemon(repoRoot, found.conn, found.conn.info);
  } else if (found.state === "unresponsive") {
    err(`impact: daemon pid ${found.info.pid} is not answering; running in-process\n`);
    return null;
  }
  if (!conn && opts.autoStart) conn = await startDetached(repoRoot, { idleMinutes: opts.idleMinutes });
  if (!conn) return null;

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith("IMPACT_") && v !== undefined) env[k] = v;
  conn.sock.write(encode({ type: "run", argv, cwd, env }));
  let stdout = "";
  for (;;) {
    const m = await conn.next(HEARTBEAT_TIMEOUT_MS);
    if (!m) {
      conn.close(); // the daemon sees the close and cancels whatever it was doing
      err("impact: lost the daemon mid-run; running in-process\n");
      return null;
    }
    switch (m.type) {
      case "out":
        if (m.stream === "stdout") stdout += m.data;
        else err(m.data);
        break;
      case "done":
        out(stdout);
        conn.close();
        return m.exit;
      case "refused":
        conn.close();
        return null;
      default:
        break; // started / queued / heartbeat: keep waiting
    }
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

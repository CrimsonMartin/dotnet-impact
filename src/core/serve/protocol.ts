/**
 * `impact serve` wire protocol and discovery (docs/serve.md).
 *
 * One daemon per repo cache dir. It advertises itself in
 * `<cacheDir>/serve.json` (mode 0600: pid, endpoint, a random token, protocol
 * and build identity) and listens on a unix domain socket inside a 0700
 * directory (Windows: a named pipe). Every connection must open with a
 * `hello` carrying the token from that file, so a process that cannot read
 * the user's cache dir cannot drive the daemon even where the socket itself
 * is reachable (named pipes have no usable ACL from node).
 *
 * Framing: one JSON object per line, UTF-8, `\n`-terminated. The protocol
 * number changes whenever a message changes shape; a client that sees a
 * different number, or a different build identity, never talks to that
 * daemon (it stops it, or runs in-process).
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { ExecuteRunOptions, RunReport } from "../cliRun";
import { cacheDirFor } from "../util";

export const PROTOCOL = 1;

/** Contents of `<cacheDir>/serve.json`. */
export interface ServeInfo {
  protocol: number;
  /** buildId() of the Impact build the daemon runs. */
  build: string;
  version: string;
  pid: number;
  endpoint: string;
  token: string;
  repoRoot: string;
  startedAt: string;
  idleMinutes: number;
}

// ---- client -> daemon ----
export interface HelloMsg {
  type: "hello";
  protocol: number;
  build: string;
  token: string;
}
export interface RunMsg {
  type: "run";
  /**
   * executeRun options minus the callbacks (signal, onProgress): every
   * plain-data field the CLI passes travels as-is, so options the run
   * contract grows later reach the daemon without a protocol change.
   */
  opts: WireRunOptions;
}
export type WireRunOptions = Omit<ExecuteRunOptions, "signal" | "onProgress">;
/** Abort the client's run in flight; `reason` becomes the AbortSignal reason (timeout | interrupted | cancelled). */
export interface CancelMsg {
  type: "cancel";
  reason: string;
}
export interface StatusMsg {
  type: "status";
}
export interface StopMsg {
  type: "stop";
}
export type ClientMsg = HelloMsg | RunMsg | CancelMsg | StatusMsg | StopMsg;

// ---- daemon -> client ----
export interface WelcomeMsg {
  type: "welcome";
  protocol: number;
  build: string;
  version: string;
  pid: number;
}
export interface RefusedMsg {
  type: "refused";
  /** bad-token | protocol | build | stopping */
  code: string;
  message: string;
  protocol: number;
  build: string;
}
export interface QueuedMsg {
  type: "queued";
  /** Runs ahead of this one (including the one in flight). */
  ahead: number;
}
export interface StartedMsg {
  type: "started";
}
/**
 * One executeRun onProgress line; the client replays them in order once the
 * report arrives. `live` lines (the automatic map build's) are relayed as
 * they come instead: they announce a wait of minutes.
 */
export interface ProgressMsg {
  type: "progress";
  line: string;
  live?: boolean;
}
export interface HeartbeatMsg {
  type: "heartbeat";
}
export interface DoneMsg {
  type: "done";
  report: RunReport;
  /** Full fast-path label of the run: hit | miss | off(<why>). Diagnostic only. */
  fastPath?: string;
  ms: number;
}
export interface StatusReplyMsg {
  type: "status";
  status: DaemonStatus;
}
export interface StoppingMsg {
  type: "stopping";
}
export type DaemonMsg =
  | WelcomeMsg
  | RefusedMsg
  | QueuedMsg
  | StartedMsg
  | ProgressMsg
  | HeartbeatMsg
  | DoneMsg
  | StatusReplyMsg
  | StoppingMsg;

export interface ProcessMemory {
  pid: number;
  name: string;
  rssBytes: number;
}

export interface DaemonStatus {
  pid: number;
  version: string;
  build: string;
  repoRoot: string;
  startedAt: string;
  idleMinutes: number;
  /** ms since the last request finished (or since start). */
  idleMs: number;
  runs: number;
  busy: boolean;
  queued: number;
  lastRun?: { status: string; fastPath?: string; ms: number; at: string };
  /** Resident set of the daemon and every descendant (testhosts, vstest.console, delta service, ...). */
  memory: { totalBytes: number; processes: ProcessMemory[] };
  /** Warm state was dropped because another process changed the shadow or HEAD (count). */
  foreignResets: number;
}

/** Heartbeat cadence during a run; the client gives up after HEARTBEAT_TIMEOUT_MS of silence. */
export const HEARTBEAT_MS = 5_000;
export const HEARTBEAT_TIMEOUT_MS = 60_000;

export function serveInfoPath(repoRoot: string): string {
  return path.join(cacheDirFor(repoRoot), "serve.json");
}

export function serveLockPath(repoRoot: string): string {
  return path.join(cacheDirFor(repoRoot), "serve.lock");
}

export function serveLogPath(repoRoot: string): string {
  return path.join(cacheDirFor(repoRoot), "serve.log");
}

/** Unix socket paths are capped near 104-108 bytes depending on the OS. */
const MAX_SOCKET_PATH = 100;

/**
 * Where the daemon for `repoRoot` listens. POSIX: `<cacheDir>/serve/sock`,
 * the directory 0700 so only the owner can even reach the socket; when that
 * path is too long for sun_path, a per-user 0700 directory under the temp dir.
 */
export function endpointFor(repoRoot: string): string {
  const cache = cacheDirFor(repoRoot);
  const tag = crypto.createHash("sha1").update(cache).digest("hex").slice(0, 16);
  if (process.platform === "win32") return `\\\\.\\pipe\\impact-serve-${os.userInfo().username}-${tag}`;
  const inCache = path.join(cache, "serve", "sock");
  if (Buffer.byteLength(inCache) <= MAX_SOCKET_PATH) return inCache;
  return path.join(os.tmpdir(), `impact-serve-${process.getuid?.() ?? 0}`, `${tag}.sock`);
}

/** Create the socket's parent directory owner-only (and tighten one that exists). */
export function ensurePrivateSocketDir(endpoint: string): void {
  if (process.platform === "win32") return;
  const dir = path.dirname(endpoint);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.statSync(dir);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`socket directory ${dir} is owned by another user`);
  }
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

export function readServeInfo(repoRoot: string): ServeInfo | null {
  try {
    const info = JSON.parse(fs.readFileSync(serveInfoPath(repoRoot), "utf8"));
    if (info && typeof info.pid === "number" && typeof info.endpoint === "string") return info as ServeInfo;
  } catch {
    /* absent or torn */
  }
  return null;
}

/** Atomic, owner-only write (tmp + rename) so readers never see a torn file. */
export function writeServeInfo(repoRoot: string, info: ServeInfo): void {
  const file = serveInfoPath(repoRoot);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Remove serve.json only if it still describes `pid` (a successor may have replaced it). */
export function removeServeInfo(repoRoot: string, pid: number): void {
  const info = readServeInfo(repoRoot);
  if (info && info.pid !== pid) return;
  try {
    fs.rmSync(serveInfoPath(repoRoot), { force: true });
  } catch {
    /* ignore */
  }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

let cachedBuild: string | undefined;
let cachedVersion: string | undefined;

/** Root of the installed Impact package (holds package.json, out/, helper*). */
export function packageRoot(): string {
  return path.resolve(__dirname, "..", "..", "..");
}

export function impactVersion(): string {
  if (cachedVersion === undefined) {
    try {
      cachedVersion = String(JSON.parse(fs.readFileSync(path.join(packageRoot(), "package.json"), "utf8")).version);
    } catch {
      cachedVersion = "0.0.0";
    }
  }
  return cachedVersion;
}

/**
 * Identity of the code a process runs: package version + a hash of the
 * compiled CLI/core files. Two builds with the same version string but
 * different code (a dev checkout, `npm run compile` after a pull) still
 * differ, so a client never hands its run to a daemon running other code.
 */
export function buildId(): string {
  if (cachedBuild !== undefined) return cachedBuild;
  const out = path.join(packageRoot(), "out");
  const h = crypto.createHash("sha1");
  const files: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) files.push(p);
    }
  };
  walk(path.join(out, "core"));
  files.push(path.join(out, "cli.js"));
  for (const f of files.sort()) {
    try {
      h.update(path.relative(out, f)).update(fs.readFileSync(f));
    } catch {
      /* missing file: identity still differs from a build that has it */
    }
  }
  cachedBuild = `${impactVersion()}+${h.digest("hex").slice(0, 12)}`;
  return cachedBuild;
}

/** Incremental `\n`-delimited JSON reader. Oversized lines are a protocol error. */
export class LineReader {
  private buf = "";
  constructor(
    private readonly onMessage: (msg: unknown) => void,
    private readonly onError: (e: Error) => void,
    private readonly maxLine = 64 * 1024 * 1024
  ) {}

  push(chunk: Buffer | string): void {
    this.buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        this.onError(new Error("malformed protocol line"));
        return;
      }
      this.onMessage(msg);
    }
    if (this.buf.length > this.maxLine) this.onError(new Error("protocol line too long"));
  }
}

export function encode(msg: ClientMsg | DaemonMsg): string {
  return JSON.stringify(msg) + "\n";
}

import { execFile, execFileSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { descendants } from "./serve/procTree";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /**
   * The command ran past `timeoutMs` and was killed with its process tree.
   * `code` is then never 0: a `dotnet test` killed on a timeout exits 0
   * (it handles SIGTERM) without having reported a single result.
   */
  timedOut?: boolean;
}

/** Default limit of one test invocation (dotnet test, an MTP app, a warm-session run). */
export const DEFAULT_TEST_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * How long one test invocation may run before it is killed and the run is
 * reported not-verified/timeout: IMPACT_TEST_TIMEOUT (seconds), else 10 min.
 * Read on every call, so a host (and the test suite) can change it.
 */
export function testRunTimeoutMs(): number {
  const s = Number(process.env.IMPACT_TEST_TIMEOUT);
  return Number.isFinite(s) && s > 0 ? Math.round(s * 1000) : DEFAULT_TEST_TIMEOUT_MS;
}

/** "600 s" / "1.5 s": how a timeout reads in report details. */
export function formatSeconds(ms: number): string {
  const s = ms / 1000;
  return `${Number.isInteger(s) ? s : s.toFixed(1)} s`;
}

/**
 * Kill `pid` and everything below it. execFile's own timeout signals only
 * the direct child: `dotnet test` then exits while vstest.console and the
 * testhost running the hung test reparent to init and keep going.
 */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 15_000 });
    } catch {
      /* already gone */
    }
    return;
  }
  // Collected before the first kill: a dead parent's children reparent.
  for (const p of descendants(pid).reverse()) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* gone */
  }
}

let dotnetOverride: string | undefined;

/** Explicit dotnet executable path (dotnetImpact.dotnetPath); empty clears the override. */
export function setDotnetPath(p: string | undefined): void {
  dotnetOverride = p || undefined;
}

/**
 * Locate the dotnet executable. GUI-launched VS Code often lacks the shell's
 * PATH, so fall back to DOTNET_ROOT and well-known install locations.
 */
export function resolveDotnet(): string {
  if (dotnetOverride) return dotnetOverride;
  return locateDotnet() ?? "dotnet"; // let the spawn fail with a clear ENOENT message
}

/**
 * Like resolveDotnet, but undefined when no dotnet executable exists anywhere
 * it looks ("dotnet" when found on PATH). An explicit override is returned
 * only if it exists.
 */
export function locateDotnet(): string | undefined {
  if (dotnetOverride) return fs.existsSync(dotnetOverride) ? dotnetOverride : undefined;
  const exe = process.platform === "win32" ? "dotnet.exe" : "dotnet";
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, exe))) return "dotnet";
  }
  const candidates = [
    process.env.DOTNET_ROOT ? path.join(process.env.DOTNET_ROOT, exe) : undefined,
    path.join(os.homedir(), ".dotnet", exe),
    "/usr/share/dotnet/dotnet",
    "/usr/lib/dotnet/dotnet",
    "/usr/local/share/dotnet/dotnet",
    "/snap/bin/dotnet",
    "C:\\Program Files\\dotnet\\dotnet.exe",
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return undefined;
}

export function exec(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs = 10 * 60 * 1000,
  signal?: AbortSignal,
  /** Extra env vars layered over the inherited ones (e.g. DOTNET_ROOT for global-tool shims). */
  envExtra?: NodeJS.ProcessEnv
): Promise<ExecResult> {
  let env = envExtra ? { ...process.env, ...envExtra } : process.env;
  if (cmd === "dotnet") {
    cmd = resolveDotnet();
    // Persistent MSBuild between runs cuts incremental-build startup.
    if (env.DOTNET_CLI_USE_MSBUILD_SERVER === undefined) {
      env = { ...env, DOTNET_CLI_USE_MSBUILD_SERVER: "1" };
    }
    // The .NET 10 terminal logger writes ANSI cursor/progress codes even when
    // piped on Windows; captured output must be plain text.
    if (env.MSBUILDTERMINALLOGGER === undefined) {
      env = { ...env, MSBUILDTERMINALLOGGER: "off" };
    }
    if (path.isAbsolute(cmd)) {
      // DOTNET_ROOT so the host resolves runtimes, and PATH so build targets
      // that shell out to `dotnet`/tools (NSwag, protoc, etc.) find it too.
      const dir = path.dirname(cmd);
      env = {
        ...env,
        DOTNET_ROOT: dir,
        PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
      };
    }
  }
  return new Promise((resolve) => {
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const child = execFile(
      cmd,
      args,
      { cwd, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true, signal },
      (err, stdout, stderr) => {
        if (timer) clearTimeout(timer);
        const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
        let code = typeof e?.code === "number" ? e.code : e ? 1 : 0;
        let errText = stderr ?? "";
        if (timedOut && !signal?.aborted) {
          if (code === 0) code = 124;
          errText +=
            `${errText && !errText.endsWith("\n") ? "\n" : ""}impact: \`${path.basename(cmd)} ${args[0] ?? ""}\` ` +
            `ran longer than ${formatSeconds(timeoutMs)} and was killed\n`;
          resolve({ code, stdout: stdout ?? "", stderr: errText, timedOut: true });
          return;
        }
        if (e?.code === "ABORT_ERR" || signal?.aborted) {
          errText = "cancelled";
        } else if (e?.code === "ENOENT") {
          errText =
            `'${cmd}' was not found. Install the .NET SDK or point the ` +
            `dotnetImpact.dotnetPath setting at the dotnet executable.` +
            (errText ? `\n${errText}` : "");
        }
        resolve({ code, stdout: stdout ?? "", stderr: errText });
      }
    );
    let exited = false;
    child.once("exit", () => (exited = true));
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        // The callback waits for stdout/stderr to close: a process that
        // exited but left a background child holding them (`dotnet-coverage
        // collect --background`) would keep it waiting for good. Close them,
        // as execFile's own timeout does; only a process still running when
        // the limit hit counts as timed out.
        if (!exited) {
          timedOut = true;
          killTree(child.pid);
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, timeoutMs);
    }
  });
}

export async function git(repo: string, args: string[]): Promise<ExecResult> {
  return exec("git", args, repo);
}

/**
 * Root of the per-repo caches: ~/.impact, or IMPACT_CACHE_DIR when set. The
 * override is read on every call so the test suite and the benches can point
 * a whole run at a throwaway directory (see scripts/run-tests.mjs).
 */
export function cacheRoot(): string {
  const override = process.env.IMPACT_CACHE_DIR;
  return override ? path.resolve(override) : path.join(os.homedir(), ".impact");
}

/** Cache directory for a repo, outside the repo so we never pollute or trigger watchers. */
export function cacheDirFor(repoRoot: string): string {
  const hash = crypto.createHash("sha1").update(path.resolve(repoRoot).toLowerCase()).digest("hex").slice(0, 12);
  return path.join(cacheRoot(), `${path.basename(repoRoot)}-${hash}`);
}

/**
 * The repository a checkout belongs to: its git common directory, resolved.
 * Every worktree of one clone shares it (and with it the object store), so
 * it identifies "the same repository" across checkout paths. Read from the
 * `.git` entry without spawning git; undefined when there is none.
 */
export function gitCommonDirSync(repoRoot: string): string | undefined {
  let dir = path.resolve(repoRoot);
  for (;;) {
    const dotGit = path.join(dir, ".git");
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(dotGit);
    } catch {
      st = undefined;
    }
    if (st?.isDirectory()) return realOrResolved(dotGit);
    if (st?.isFile()) {
      try {
        const m = fs.readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+?)\s*$/m);
        if (!m) return undefined;
        const gitdir = path.resolve(dir, m[1]);
        // A linked worktree's gitdir holds a `commondir` file; a submodule's does not.
        try {
          const common = fs.readFileSync(path.join(gitdir, "commondir"), "utf8").trim();
          return realOrResolved(path.resolve(gitdir, common));
        } catch {
          return realOrResolved(gitdir);
        }
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Overwrite `dst` with a copy of `src` as a NEW file: copy to a temporary
 * name beside it, then rename over it. A plain copyFileSync onto an existing
 * file writes into its inode, i.e. THROUGH a hard link into whatever else
 * shares it (the NuGet package cache, another project's output, a sibling
 * shadow) once outputs are hard-linked. The rename only replaces this
 * directory entry. It also leaves a process that has the old file mapped
 * (a testhost on Linux) reading the old bytes instead of torn ones. Throws
 * like copyFileSync (e.g. dst held open on Windows); dst is then untouched.
 */
export function replaceFileCopy(src: string, dst: string): void {
  const tmp = `${dst}.impact-${process.pid}.tmp`;
  try {
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dst);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw e;
  }
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function toRepoRelative(repoRoot: string, file: string): string {
  return path.relative(repoRoot, path.resolve(file)).split(path.sep).join("/");
}

export interface StatusEntry {
  /** Two-character XY status from `git status --porcelain`. */
  status: string;
  file: string;
  /** For renames/copies: the path the file came from. */
  origin?: string;
}

/**
 * Parse `git status --porcelain -z` output. NUL-separated records; rename/copy
 * entries are followed by an extra NUL-separated record holding the origin path.
 */
export function parseStatusZ(stdout: string): StatusEntry[] {
  const chunks = stdout.split("\0");
  const out: StatusEntry[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (chunk.length < 4) continue;
    const status = chunk.slice(0, 2);
    const file = chunk.slice(3);
    let origin: string | undefined;
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      origin = chunks[++i] || undefined;
    }
    out.push({ status, file, origin });
  }
  return out;
}

/**
 * `dotnet test --filter` expression selecting whole test classes. The trailing
 * dot prevents substring over-match (class `Foo` must not select `FooBar`'s
 * tests); the `+` variant also matches tests in nested classes, since static
 * map rows fold `Ns.Outer+Inner` into `Ns.Outer`. Filter operator characters
 * in names are escaped.
 */
export function classFilter(classes: string[]): string {
  return classes
    .map((c) => {
      const esc = c.replace(/([()&|=!~])/g, "\\$1");
      return `FullyQualifiedName~${esc}.|FullyQualifiedName~${esc}+`;
    })
    .join("|");
}

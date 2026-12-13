/**
 * CLI surface of `impact serve` and the delegation hook `impact run` /
 * `impact affected` call before doing any work themselves.
 *
 *   impact serve [--idle-minutes N] [--warm-coverage]   foreground daemon
 *   impact serve --detach [--idle-minutes N]            background; returns when ready
 *   impact serve --stop                                  stop this repo's daemon
 *   impact serve --status                                pid, uptime, runs, resident memory
 */
import { ParsedArgs } from "../cliArgs";
import { executeRun, ExecuteRunOptions, planRun, RunPlan, RunReport } from "../cliRun";
import type { Runner } from "../runner";
import { daemonStatus, delegateRun, discover, startDetached, stopDaemon } from "./client";
import { runDaemon } from "./daemon";

export const DEFAULT_IDLE_MINUTES = 15;

function idleMinutes(parsed: ParsedArgs): number {
  const v = parsed.flags.get("--idle-minutes");
  return typeof v === "string" ? Number(v) : DEFAULT_IDLE_MINUTES;
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
}

export async function runServeCommand(parsed: ParsedArgs, repoRoot: string): Promise<number> {
  const modes = ["--detach", "--stop", "--status"].filter((f) => parsed.flags.has(f));
  if (modes.length > 1) {
    console.error(`${modes.join(" and ")} are mutually exclusive`);
    return 2;
  }
  if (parsed.flags.has("--status")) {
    const s = await daemonStatus(repoRoot);
    if (s.state === "none") {
      console.log("impact serve: not running");
      return 1;
    }
    if (s.state === "unresponsive" || !s.status) {
      console.log(`impact serve: pid ${s.info?.pid} is not answering`);
      return 1;
    }
    const st = s.status;
    console.log(`impact serve: running, pid ${st.pid}, build ${st.build}${s.state === "mismatch" ? " (DIFFERENT from this CLI; runs bypass it)" : ""}`);
    console.log(`  repository   ${st.repoRoot}`);
    console.log(`  up           ${duration(Date.now() - Date.parse(st.startedAt))}, ${st.runs} run(s)${st.busy ? ", busy" : ""}${st.queued ? `, ${st.queued} queued` : ""}`);
    console.log(
      `  idle         ${duration(st.idleMs)}` +
        (st.idleMinutes > 0 ? ` (exits after ${st.idleMinutes} min idle)` : " (idle exit off)")
    );
    if (st.lastRun)
      console.log(`  last run     ${st.lastRun.status}, ${st.lastRun.ms} ms, fast path ${st.lastRun.fastPath ?? "n/a"}`);
    if (st.foreignResets) console.log(`  warm resets  ${st.foreignResets} (another process changed the shadow or HEAD)`);
    console.log(`  memory       ${mb(st.memory.totalBytes)} resident in ${st.memory.processes.length} process(es)`);
    for (const p of st.memory.processes) console.log(`    ${String(p.pid).padStart(7)}  ${mb(p.rssBytes).padStart(7)}  ${p.name}`);
    return 0;
  }
  if (parsed.flags.has("--stop")) {
    const found = await discover(repoRoot);
    if (found.state === "none") {
      console.log("impact serve: not running");
      return 0;
    }
    const info = found.state === "unresponsive" ? found.info : found.conn.info;
    const conn = found.state === "unresponsive" ? null : found.conn;
    const ok = await stopDaemon(repoRoot, conn, info);
    console.log(ok ? `impact serve: stopped (pid ${info.pid})` : `impact serve: pid ${info.pid} did not stop`);
    return ok ? 0 : 1;
  }
  if (parsed.flags.has("--detach")) {
    const found = await discover(repoRoot);
    if (found.state === "running") {
      console.log(`impact serve: already running (pid ${found.conn.welcome.pid})`);
      found.conn.close();
      return 0;
    }
    if (found.state === "mismatch") await stopDaemon(repoRoot, found.conn, found.conn.info);
    if (found.state === "unresponsive") {
      console.error(`impact serve: pid ${found.info.pid} holds this repository but is not answering; try --stop`);
      return 1;
    }
    const conn = await startDetached(repoRoot, {
      idleMinutes: idleMinutes(parsed),
      warmCoverage: parsed.flags.has("--warm-coverage"),
    });
    if (!conn) return 1;
    console.log(`impact serve: running (pid ${conn.welcome.pid})`);
    conn.close();
    return 0;
  }
  return runDaemon(repoRoot, {
    idleMinutes: idleMinutes(parsed),
    warmCoverage: parsed.flags.has("--warm-coverage"),
  });
}

/** Daemon use is opt-out per call: --no-daemon or IMPACT_NO_DAEMON=1. */
export function daemonBypassed(parsed: ParsedArgs): boolean {
  return parsed.flags.has("--no-daemon") || process.env.IMPACT_NO_DAEMON === "1";
}

/**
 * Drop-in for executeRun in src/cli.ts: the daemon's report when this repo
 * has a running daemon of the same build, the in-process executeRun
 * otherwise. Progress lines are replayed through opts.onProgress before the
 * report is returned, so the CLI renders exactly what it would have printed
 * itself. Auto-start only when asked (--daemon or IMPACT_DAEMON=1).
 */
export async function executeRunServed(parsed: ParsedArgs, runner: Runner, opts: ExecuteRunOptions): Promise<RunReport> {
  // Planned only when a daemon would be auto-started, and then reused by the
  // in-process run: the selection is never computed twice.
  let plan: RunPlan | undefined;
  const planProgress: string[] = []; // printed only if the plan is what runs
  if (!daemonBypassed(parsed)) {
    const autoStart = parsed.flags.has("--daemon") || process.env.IMPACT_DAEMON === "1";
    const served = await delegateRun(runner.repoRoot, opts, {
      autoStart,
      idleMinutes: DEFAULT_IDLE_MINUTES,
      onLiveProgress: (line) => opts.onProgress?.(line, true),
      // A run decided before the shadow lock (no map with the automatic map
      // build off, not a .NET repo or no test projects, nothing affected, no
      // dotnet, no commits) gives a daemon nothing to keep warm: don't
      // start one to idle for 15 minutes. A run that builds the map first
      // (needs-map) does start one: the map build runs in it.
      worthStarting: async () => {
        plan = await planRun(runner, { ...opts, onProgress: (l) => planProgress.push(l) });
        return plan.kind !== "decided";
      },
    }).catch((e: Error) => {
      process.stderr.write(`impact: daemon unavailable (${e.message}); running in-process\n`);
      return null;
    });
    if (served) {
      for (const line of served.progress) opts.onProgress?.(line);
      return served.report;
    }
  }
  for (const line of planProgress) opts.onProgress?.(line);
  return executeRun(runner, opts, plan);
}

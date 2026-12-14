#!/usr/bin/env node
/**
 * Impact CLI — same core as the VS Code extension, callable from
 * pre-commit hooks and AI coding agents. Reference: docs/cli.md.
 *
 *   impact build-map [--refresh] [--parallel <n>] [--if-missing] [--capture]   build/refresh the impact map
 *              (--capture: also run test projects not yet observed by file capture)
 *   impact affected [file ...] [--base <ref>] [--staged] [--format lines|json]
 *   impact run [file ...] [--base <ref>] [--staged] [--strict] [--format text|json]
 *              [--timeout <s>] [--wait-lock <s>] [--no-build-map]   run affected tests
 *              (builds the map first when the checkout has none, unless
 *              --no-build-map or IMPACT_NO_AUTO_MAP=1)
 *   impact status
 *   impact doctor [--format text|json]                              why a run was not verified
 *   impact cache <status|prune|clear> [--dry-run]                  cache usage / cleanup (core/cacheCli.ts)
 *   impact init [--claude-code] [--git-hook <kind>] ... [--dry-run] hooks/agents setup (core/cliInit.ts)
 *   impact hook claude-code                                        Claude Code hook, JSON on stdin (core/cliHook.ts)
 *
 * Selection (CLI-only; the extension keeps its own save-driven path):
 *   file args     exactly those files — lint-staged / pre-commit pass staged
 *                 filenames as trailing arguments, agents pass what they edited
 *   --staged      the index only: the tight pre-commit mode
 *   --base <ref>  <ref>...HEAD plus the dirty tree
 *   (default)     auto-detected base...HEAD plus the dirty tree — pre-push,
 *                 CI, post-commit verification
 *
 * `run` exit codes are the contract (core/cliRun.ts exitCodeFor):
 *   0 verified pass, or nothing affected
 *   1 affected tests failed, or the build failed
 *   2 usage
 *   3 NOT VERIFIED (no map with --no-build-map, lock not acquired, timeout, no dotnet, internal
 *     error), under --strict (alias --ci) only. Without --strict a
 *     not-verified run warns on stderr and exits 0 so infrastructure never
 *     blocks a commit; internal errors keep exit 1 there.
 *   130 / 143 interrupted by SIGINT / SIGTERM (children killed, lock released).
 *
 * The CLI never wires warm sessions or hot patching itself: every run is the
 * plain build + dotnet test path, which is exactly right on a throwaway
 * runner. `impact serve` (docs/serve.md) is the opt-in exception: a per-repo
 * daemon with warm sessions that `run` hands its executeRun call to.
 */
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { runCacheCommand } from "./core/cacheCli";
import { recordCacheUse, releaseCacheUse } from "./core/cachePrune";
import { cliChangeSet } from "./core/changeset";
import { parseCliArgs, secondsValue, validateCommandArgs } from "./core/cliArgs";
import { extraCommand } from "./core/cliExtra";
import {
  exitCodeFor,
  notVerified,
  orderedReport,
  resolveFileArgs,
  RunReport,
} from "./core/cliRun";
import { collectDoctor, renderDoctor } from "./core/doctor";
import { acquireShadowLock } from "./core/lock";
import { Runner } from "./core/runner";
import { executeRunServed, runServeCommand } from "./core/serve/serveCli";
import { cacheDirFor, git, setDotnetPath } from "./core/util";

const USAGE =
  "usage: impact <build-map|affected|run|status|doctor> [file ...] " +
  "[--base <ref>] [--staged] [--refresh] [--parallel <n>] " +
  "[--if-missing] [--capture] [--format lines|text|json] [--strict] [--timeout <s>] [--wait-lock <s>] [--daemon|--no-daemon]\n" +
  "       [--no-build-map]\n" +
  "       impact cache <status|prune|clear> [--dry-run] [--stale-days <n>] [--max-size-gb <n>]\n" +
  "       impact serve [--idle-minutes <n>] [--detach|--stop|--status]\n" +
  "       impact init [--git-hook pre-commit|pre-push] [--lint-staged] [--pre-commit-config]\n" +
  "                   [--claude-code] [--agents-md] [--pi] [--ci github] [--dry-run] [--force]\n" +
  "       impact hook claude-code [--timeout <seconds>] [--no-daemon]";

/** Default wait for the shadow lock, as before --wait-lock existed. */
const DEFAULT_WAIT_LOCK_S = 10;

// A consumer that closes stdout early (`impact affected | head -1`) must not
// crash the process with an EPIPE stack trace: drop the rest of the output.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code !== "EPIPE") throw e;
  });
}

/** Write and wait until it's flushed, so process.exit can't truncate it. */
function writeOut(text: string): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 10_000).unref(); // a destroyed stream may never call back
    try {
      process.stdout.write(text, () => resolve());
    } catch {
      resolve();
    }
  });
}

/** IMPACT_NO_AUTO_MAP=1 (also true/yes/on) switches the automatic map build off. */
function envOff(v: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((v ?? "").trim().toLowerCase());
}

/**
 * `impact build-map --capture`: run every test project whose file-capture
 * observation is incomplete in full, once, so data-file changes can narrow
 * to classes from then on (docs/file-capture.md). Test failures are
 * reported, not fatal: the observation still counts (failing classes are
 * always selected for their project's data files).
 */
async function observeWithCapture(runner: Runner): Promise<void> {
  if (!runner.fileCaptureOn) {
    console.error("file capture is off (IMPACT_FILE_CAPTURE=0); nothing to observe");
    return;
  }
  const pending = runner.incompleteCaptureProjects();
  if (pending.length === 0) {
    console.log("file capture: every test project is completely observed");
    return;
  }
  process.stderr.write(`file capture: running ${pending.length} test project(s) in full: ${pending.map((p) => p.name).join(", ")}\n`);
  const prevLog = runner.logSink;
  runner.logSink = (m) => {
    if (m.startsWith("file capture:")) process.stderr.write(`${m}\n`);
    prevLog(m);
  };
  try {
    const r = await runner.runAffected({ classes: [], fallbackProjects: pending, changedFiles: [] });
    const failed = r.outcomes.filter((o) => !o.passed && !o.skipped).length;
    console.log(`file capture: observed ${r.outcomes.length} test(s)${failed > 0 ? `, ${failed} failing` : ""}`);
  } finally {
    runner.logSink = prevLog;
  }
  for (const s of runner.fileCaptureStatus()) console.log(`  ${s.project}: ${s.status}`);
}

async function findRepoRoot(cwd: string): Promise<string> {
  const res = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (res.code !== 0) throw new Error("not inside a git repository");
  return path.resolve(res.stdout.trim());
}

/**
 * Every descendant of this process (children, testhosts, msbuild nodes),
 * deepest first. POSIX via ps; Windows via CIM. Best effort: [] on failure.
 */
function descendants(): Array<{ pid: number; name: string }> {
  let rows: Array<{ pid: number; ppid: number; name: string }> = [];
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.Name)\" }",
        ],
        { encoding: "utf8", windowsHide: true, timeout: 15_000 }
      );
      rows = parsePs(out);
    } else {
      rows = parsePs(execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 5_000 }));
    }
  } catch {
    return [];
  }
  const byParent = new Map<number, typeof rows>();
  for (const r of rows) {
    if (!byParent.has(r.ppid)) byParent.set(r.ppid, []);
    byParent.get(r.ppid)!.push(r);
  }
  const out: Array<{ pid: number; name: string }> = [];
  const walk = (pid: number) => {
    for (const c of byParent.get(pid) ?? []) {
      walk(c.pid);
      if (!/^(ps|powershell(\.exe)?)$/i.test(path.basename(c.name))) out.push({ pid: c.pid, name: c.name });
    }
  };
  walk(process.pid);
  return out;
}

function parsePs(text: string): Array<{ pid: number; ppid: number; name: string }> {
  const rows: Array<{ pid: number; ppid: number; name: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3] });
  }
  return rows;
}

/**
 * Kill this process's descendants. `spareGit` leaves git processes alone so
 * a checkout in the shadow can finish instead of leaving a half-written
 * tree (the run waits for it; recoverShadow cleans up what remains).
 */
function killDescendants(spareGit: boolean): void {
  for (const d of descendants()) {
    if (spareGit && /^git(\.exe)?$/i.test(path.basename(d.name))) continue;
    try {
      process.kill(d.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** Remove the shadow lock if this process holds it (signal exits skip finally blocks). */
function dropOwnLock(repoRoot: string | undefined): void {
  if (!repoRoot) return;
  const file = path.join(cacheDirFor(repoRoot), "shadow.lock");
  try {
    if (Number(fs.readFileSync(file, "utf8")) === process.pid) fs.rmSync(file, { force: true });
  } catch {
    /* no lock */
  }
}

let currentRepo: string | undefined;
let onSignal: ((sig: NodeJS.Signals) => void) | undefined;
const SIGNAL_EXIT: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (onSignal) return onSignal(sig);
    killDescendants(false);
    dropOwnLock(currentRepo);
    process.exit(SIGNAL_EXIT[sig]);
  });
}

function renderHuman(r: RunReport, strict: boolean, cliFlag: string): void {
  const out = (s: string) => process.stdout.write(`${s}\n`);
  const err = (s: string) => process.stderr.write(`${s}\n`);
  const secs = `${(r.summary.durationMs / 1000).toFixed(1)}s`;
  const total = r.summary.passed + r.summary.failed + r.summary.skipped;
  switch (r.status) {
    case "nothing-affected":
      out(r.changedFiles.length === 0 ? "no changes detected; nothing to run" : "no tests affected by this change");
      return;
    case "passed":
      out(
        `${r.summary.passed}/${total} passed` +
          (r.summary.skipped ? `, ${r.summary.skipped} skipped` : "") +
          ` (${r.ranClasses.length} classes` +
          (r.fallbackProjects.length ? ` + ${r.fallbackProjects.length} full projects` : "") +
          `, ${secs})`
      );
      if (r.detail) out(r.detail);
      return;
    case "build-failed":
    case "failed": {
      if (r.status === "build-failed") {
        out("BUILD FAILED");
        for (const e of r.buildErrors) {
          const where = e.line > 0 ? `${e.file}:${e.line}:${e.column}` : e.file;
          out(`${where}: error ${e.code}: ${e.message}`);
        }
      }
      for (const f of r.failures) {
        out(`FAIL ${f.test}${f.file ? `  ${f.file}${f.line ? `:${f.line}` : ""}` : ""}`);
        const lines = f.message.split("\n");
        for (const l of lines.slice(0, 6)) out(`  ${l}`);
        if (lines.length > 6) out("  …");
      }
      if (r.detail) out(r.detail);
      out(
        `${r.summary.passed}/${total} passed` +
          (r.summary.skipped ? `, ${r.summary.skipped} skipped` : "") +
          ` — ${r.status === "build-failed" ? "BUILD FAILED" : "FAILED"} (${secs})`
      );
      return;
    }
    default: {
      const why =
        r.reason === "no-map"
          ? r.detail ?? "no impact map yet"
          : r.reason === "lock-busy"
            ? "another impact process holds the shadow worktree"
            : r.detail ?? "not verified";
      err(
        `impact: NOT VERIFIED (${r.reason}): ${why}; ` +
          (strict ? `failing (${cliFlag})` : "skipping — tests did not run (use --strict to fail instead)")
      );
      if (r.reason !== "no-map" && r.reason !== "lock-busy" && r.reason !== "dotnet-missing")
        err("run `impact doctor` for details");
    }
  }
}

async function runCommand(
  parsed: ReturnType<typeof parseCliArgs>,
  repoRoot: string | undefined,
  repoError: string | undefined
): Promise<number> {
  const strict = parsed.flags.has("--strict") || parsed.flags.has("--ci");
  const cliFlag = parsed.flags.has("--strict") ? "--strict" : "--ci";
  const json = parsed.flags.get("--format") === "json";
  const base = parsed.flags.get("--base") as string | undefined;
  const staged = parsed.flags.has("--staged");
  const emit = async (r: RunReport): Promise<number> => {
    const report = orderedReport(r);
    if (json) await writeOut(`${JSON.stringify(report)}\n`);
    else renderHuman(report, strict, cliFlag);
    return exitCodeFor(report, strict);
  };

  if (!repoRoot) return emit(notVerified("not-a-git-repo", repoError ?? "not inside a git repository"));
  if (parsed.files.length > 0 && (base || staged)) {
    process.stderr.write(`file arguments and --base/--staged are mutually exclusive\n${USAGE}\n`);
    return emit(notVerified("usage", "file arguments and --base/--staged are mutually exclusive"));
  }
  // An explicit base the user typed must resolve; a typo'd ref in a pre-push
  // hook must not silently select nothing and green-light the push.
  if (base) {
    const ok = await git(repoRoot, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
    if (ok.code !== 0) {
      process.stderr.write(`--base ${base}: unknown revision\n`);
      return emit(notVerified("usage", `--base ${base}: unknown revision`));
    }
  }

  // Build the map first when the checkout has none (cliRun.ts autoBuildMap).
  const autoMap = !parsed.flags.has("--no-build-map") && !envOff(process.env.IMPACT_NO_AUTO_MAP);
  const ctrl = new AbortController();
  const timeoutS = parsed.flags.has("--timeout") ? secondsValue(parsed.flags.get("--timeout") as string) : undefined;
  const waitLockS = parsed.flags.has("--wait-lock")
    ? secondsValue(parsed.flags.get("--wait-lock") as string)
    : DEFAULT_WAIT_LOCK_S;
  let interruptedBy: NodeJS.Signals | undefined;
  const abort = (why: "timeout" | "interrupted") => {
    if (ctrl.signal.aborted) return;
    // Tree first: aborting makes execFile kill its direct child at once,
    // which would orphan the testhosts and msbuild nodes below it (they
    // reparent to init and drop out of our process tree).
    killDescendants(true);
    ctrl.abort(why);
  };
  const timer = timeoutS !== undefined ? setTimeout(() => abort("timeout"), timeoutS * 1000) : undefined;
  onSignal = (sig) => {
    if (interruptedBy) {
      // Second signal: stop waiting for a graceful finish.
      killDescendants(false);
      dropOwnLock(repoRoot);
      process.exit(SIGNAL_EXIT[sig]);
    }
    interruptedBy = sig;
    abort("interrupted");
  };

  // impact serve: a running daemon for this repo returns the report
  // executeRun would (src/core/serve/serveCli.ts); --no-daemon bypasses.
  const running = executeRunServed(parsed, new Runner(repoRoot), {
    files: parsed.files,
    cwd: process.cwd(),
    base,
    staged,
    signal: ctrl.signal,
    waitLockMs: waitLockS * 1000,
    autoMap,
    onProgress: (line) => process.stderr.write(`${line}\n`),
  });
  // A run that ignores the abort (a hung non-abortable step) still ends
  // within a bounded grace period after it.
  const graceful = new Promise<RunReport | undefined>((resolve) => {
    ctrl.signal.addEventListener("abort", () => setTimeout(() => resolve(undefined), 45_000).unref(), {
      once: true,
    });
  });
  let report = await Promise.race([running, graceful]);
  if (timer) clearTimeout(timer);
  if (!report) {
    const why = ctrl.signal.reason === "timeout" ? "timeout" : "interrupted";
    report = notVerified(why, "the run did not stop within 45 s of being aborted");
  }
  if (ctrl.signal.aborted) {
    killDescendants(false); // anything left is an orphan of the aborted run
    dropOwnLock(repoRoot);
  }
  onSignal = undefined;
  const code = await emit(report);
  return interruptedBy ? SIGNAL_EXIT[interruptedBy] : code;
}

/** The version of the package this CLI ships in (the npm package or the extension). */
function cliVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version")) {
    await writeOut(`${cliVersion()}\n`);
    return 0;
  }
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help")) {
    await writeOut(`${USAGE}\n`);
    return 0;
  }
  const extra = extraCommand(argv); // init, hook (core/cliExtra.ts)
  if (extra) return extra;
  const parsed = parseCliArgs(argv);
  const argErrors = [...parsed.errors, ...validateCommandArgs(parsed)];
  if (argErrors.length > 0) {
    for (const e of argErrors) console.error(e);
    console.error(USAGE);
    // `run --format json` promises one JSON object on stdout, usage errors included.
    const fmt = argv.indexOf("--format");
    if (parsed.command === "run" && fmt >= 0 && argv[fmt + 1] === "json") {
      await writeOut(`${JSON.stringify(orderedReport(notVerified("usage", argErrors.join("; "))))}\n`);
    }
    return 2;
  }
  // The CLI has no settings file: IMPACT_DOTNET plays dotnetImpact.dotnetPath.
  if (process.env.IMPACT_DOTNET) setDotnetPath(process.env.IMPACT_DOTNET);

  if (parsed.command === "cache") {
    return runCacheCommand(parsed, await findRepoRoot(process.cwd()).catch(() => undefined));
  }
  let repoRoot: string | undefined;
  let repoError: string | undefined;
  try {
    repoRoot = await findRepoRoot(process.cwd());
  } catch (e) {
    repoError = (e as Error).message;
  }
  if (parsed.command === "doctor") {
    const info = await collectDoctor(repoRoot, process.cwd());
    if (parsed.flags.get("--format") === "json") await writeOut(`${JSON.stringify(info)}\n`);
    else await writeOut(renderDoctor(info));
    return 0;
  }
  // impact serve (src/core/serve, docs/serve.md): the daemon itself.
  if (parsed.command === "serve") {
    if (!repoRoot) throw new Error(repoError ?? "not inside a git repository");
    // The daemon shuts down gracefully on its own signal handlers (removes
    // serve.json and its socket, disposes children); the CLI's
    // kill-and-exit default must not pre-empt that.
    if (!["--detach", "--stop", "--status"].some((f) => parsed.flags.has(f))) onSignal = () => undefined;
    return runServeCommand(parsed, repoRoot);
  }
  if (!["build-map", "affected", "run", "status"].includes(parsed.command ?? "")) {
    console.error(USAGE);
    return 2;
  }
  if (repoRoot) {
    currentRepo = repoRoot;
    // Owner + last-used for the cache pruner; this process counts as a user until it exits.
    recordCacheUse(repoRoot);
    process.on("exit", () => releaseCacheUse(repoRoot!));
  }
  if (parsed.command === "run") return runCommand(parsed, repoRoot, repoError);
  if (!repoRoot) throw new Error(repoError ?? "not inside a git repository");

  const runner = new Runner(repoRoot);
  // Cache seeding / orphan sweep notices (siblings.ts); other runner logs stay quiet.
  runner.logSink = (m) => {
    if (/^(seeded from |seed: |cache: removed )/.test(m)) process.stderr.write(`${m}\n`);
  };
  const base = parsed.flags.get("--base") as string | undefined;
  const staged = parsed.flags.has("--staged");
  if (base) {
    const ok = await git(repoRoot, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
    if (ok.code !== 0) {
      console.error(`--base ${base}: unknown revision`);
      return 2;
    }
  }

  switch (parsed.command) {
    case "build-map": {
      // The cached-CI no-op: a restored cache already holds the map, so the
      // pipeline step costs nothing. `--refresh` composes for a forced pass.
      if (parsed.flags.has("--if-missing") && !parsed.flags.has("--refresh") && runner.map.classCount > 0) {
        console.log(`impact map present (${runner.map.classCount} test classes); skipping build`);
        return 0;
      }
      const head = await git(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
      if (head.code !== 0) {
        console.error("the repository has no commits yet; commit once, then run `impact build-map`");
        return 1;
      }
      const release = await acquireShadowLock(repoRoot);
      if (!release) {
        console.error("another impact process holds the shadow worktree; try again shortly");
        return 1;
      }
      try {
        await runner.prepare();
        const configured = Number(parsed.flags.get("--parallel") ?? 0);
        const parallel =
          configured > 0 ? configured : Math.max(1, Math.min(12, os.cpus().length - 2));
        const discovered = await runner.discoverAll({
          parallel,
          onPhase: (message) => process.stderr.write(`${message}\n`),
        });
        const res = await runner.buildMap({
          refresh: parsed.flags.has("--refresh"),
          discovered,
          onPhase: (message) => process.stderr.write(`${message}\n`),
          onProgress: (done, total, current) =>
            process.stderr.write(`[${done + 1}/${total}] ${current}\n`),
        });
        console.log(`mapped ${res.mapped} test classes; ${res.failed.length} failures`);
        for (const f of res.failed) console.error(`  failed: ${f}`);
        if (parsed.flags.has("--capture")) await observeWithCapture(runner);
        return 0;
      } finally {
        release();
      }
    }
    case "affected": {
      if (parsed.files.length > 0 && (base || staged)) {
        console.error("file arguments and --base/--staged are mutually exclusive");
        console.error(USAGE);
        return 2;
      }
      const json = parsed.flags.get("--format") === "json";
      if (runner.map.classCount === 0) {
        console.error("no impact map yet — run `impact build-map` first; skipping");
        // JSON consumers still get a parseable answer; mapReady lets a
        // pipeline distinguish "cold map, fall back to the full suite" from
        // "nothing affected".
        if (json) await writeOut(`${JSON.stringify({ mapReady: false, classes: [], projects: [], changedFiles: [] })}\n`);
        return 0;
      }
      // Selection only: no shadow, no lock — cheap enough for any hook.
      let files: string[];
      if (parsed.files.length > 0) {
        const { inside, outside } = resolveFileArgs(repoRoot, process.cwd(), parsed.files);
        if (outside.length > 0) console.error(`ignoring ${outside.length} path(s) outside the repository`);
        files = inside;
      } else {
        const sel = await cliChangeSet(repoRoot, { base, staged });
        if (sel.error) console.error(`warning: ${sel.error}; committed changes are not included`);
        files = sel.files;
      }
      const affected = runner.computeAffected(files);
      if (json) {
        await writeOut(
          `${JSON.stringify({
            mapReady: true,
            classes: affected.classes,
            projects: affected.fallbackProjects.map((p) => p.name),
            changedFiles: affected.changedFiles,
          })}\n`
        );
        return 0;
      }
      const lines = [...affected.classes, ...affected.fallbackProjects.map((p) => `project:${p.name}`)];
      if (lines.length > 0) await writeOut(`${lines.join("\n")}\n`);
      return 0;
    }
    case "status": {
      console.log(`impact map: ${runner.map.classCount} test classes mapped`);
      const b = runner.bindings.summary;
      if (b.total > 0)
        console.log(`learned bindings: ${b.total} (${b.mined} mined, ${b.parsed} parsed)`);
      return 0;
    }
    default:
      console.error(USAGE);
      return 2;
  }
}

/** Exit once both streams have drained (pipe writes can be asynchronous). */
async function exitFlushed(code: number): Promise<never> {
  await Promise.all(
    [process.stdout, process.stderr].map(
      (s) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 10_000).unref(); // a destroyed stream may never call back
          try {
            s.write("", () => resolve());
          } catch {
            resolve();
          }
        })
    )
  );
  process.exit(code);
}

main().then(
  (code) => exitFlushed(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    return exitFlushed(1);
  }
);

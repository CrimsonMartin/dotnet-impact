/**
 * The `run` / `affected` command bodies as the daemon executes them: the
 * same steps, messages and exit codes as the in-process CLI (src/cli.ts),
 * with output going to an injected sink instead of the console and an abort
 * signal for a client that disconnects mid-run.
 *
 * INTERIM: this mirrors cli.ts line for line until the agent-contract
 * refactor exposes the run body as `executeRun` in src/core/cliRun.ts; then
 * both paths call that one function and this file shrinks to rendering.
 * test/serve-parity.test.ts holds the two paths to identical stdout, stderr
 * and exit codes in the meantime.
 */
import * as path from "path";
import { cliChangedFiles } from "../changeset";
import { ParsedArgs } from "../cliArgs";
import { acquireShadowLock } from "../lock";
import { Runner } from "../runner";
import { git } from "../util";

export interface Io {
  out(s: string): void;
  err(s: string): void;
}

const USAGE =
  "usage: impact <build-map|affected|run|status> [file ...] " +
  "[--base <ref>] [--staged] [--refresh] [--parallel <n>] " +
  "[--if-missing] [--format lines|json] [--ci]\n" +
  "       impact cache <status|prune|clear> [--dry-run] [--stale-days <n>] [--max-size-gb <n>]";

export interface RunContext {
  repoRoot: string;
  cwd: string;
  runner: Runner;
  io: Io;
  signal?: AbortSignal;
  /** How long the shadow lock may be waited for (in-process default: 10 s). */
  waitLockMs?: number;
  /**
   * The lock wait already expired while the request sat in the daemon's
   * queue: report it as held without trying (an in-process acquire would
   * succeed re-entrantly against the daemon's own run).
   */
  lockUnavailable?: boolean;
}

export async function runCommandBody(parsed: ParsedArgs, ctx: RunContext): Promise<number> {
  const { repoRoot, runner, io } = ctx;
  const log = (s: string) => io.out(`${s}\n`);
  const error = (s: string) => io.err(`${s}\n`);
  const base = parsed.flags.get("--base") as string | undefined;
  const staged = parsed.flags.has("--staged");

  if (base) {
    const ok = await git(repoRoot, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
    if (ok.code !== 0) {
      error(`--base ${base}: unknown revision`);
      return 2;
    }
  }

  const selectFiles = async (): Promise<string[]> =>
    parsed.files.length > 0
      ? parsed.files.map((f) => path.resolve(ctx.cwd, f))
      : cliChangedFiles(repoRoot, { base, staged });

  switch (parsed.command) {
    case "affected": {
      if (parsed.files.length > 0 && (base || staged)) {
        error("file arguments and --base/--staged are mutually exclusive");
        error(USAGE);
        return 2;
      }
      const json = parsed.flags.get("--format") === "json";
      if (runner.map.classCount === 0) {
        error("no impact map yet — run `impact build-map` first; skipping");
        if (json) log(JSON.stringify({ mapReady: false, classes: [], projects: [], changedFiles: [] }));
        return 0;
      }
      const affected = runner.computeAffected(await selectFiles());
      if (json) {
        log(
          JSON.stringify({
            mapReady: true,
            classes: affected.classes,
            projects: affected.fallbackProjects.map((p) => p.name),
            changedFiles: affected.changedFiles,
          })
        );
        return 0;
      }
      for (const c of affected.classes) log(c);
      for (const p of affected.fallbackProjects) log(`project:${p.name}`);
      return 0;
    }
    case "run": {
      if (parsed.files.length > 0 && (base || staged)) {
        error("file arguments and --base/--staged are mutually exclusive");
        error(USAGE);
        return 2;
      }
      const ci = parsed.flags.has("--ci");
      if (runner.map.classCount === 0) {
        error("no impact map yet — run `impact build-map` first;" + (ci ? " failing (--ci)" : " skipping"));
        return ci ? 1 : 0;
      }
      const release = ctx.lockUnavailable ? null : await acquireShadowLock(repoRoot, ctx.waitLockMs ?? 10_000);
      if (!release) {
        error("another impact process holds the shadow worktree — " + (ci ? "failing (--ci)" : "skipped"));
        return ci ? 1 : 0;
      }
      try {
        await runner.prepare();
        const changed = await selectFiles();
        if (changed.length === 0) {
          log("no changes detected; nothing to run");
          return 0;
        }
        const affected = runner.computeAffected(changed);
        if (affected.classes.length === 0 && affected.fallbackProjects.length === 0) {
          log("no tests affected by this change");
          return 0;
        }
        log(
          `running ${affected.classes.length} mapped test classes` +
            (affected.fallbackProjects.length
              ? ` + ${affected.fallbackProjects.length} full project(s) (unmapped files)`
              : "")
        );
        const result = await runner.runAffected(affected, ctx.signal);
        if (result.cancelled) throw new Error("run cancelled");
        const failed = result.outcomes.filter((o) => !o.passed && !o.skipped);
        const skipped = result.outcomes.filter((o) => o.skipped);
        for (const f of failed) error(`FAIL ${f.method}\n  ${f.message ?? ""}`);
        log(
          `${result.outcomes.length - failed.length - skipped.length}/${result.outcomes.length} passed` +
            (skipped.length ? `, ${skipped.length} skipped` : "") +
            (result.ok ? "" : " — FAILED")
        );
        if (!result.ok && result.outcomes.length === 0) error(result.output);
        return result.ok ? 0 : 1;
      } finally {
        release();
      }
    }
    default:
      error(USAGE);
      return 2;
  }
}

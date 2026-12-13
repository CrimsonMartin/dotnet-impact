// Bench smoke guard — runs bench.mjs and startup.mjs on the SMALL scaffold
// fixture and fails on functional regressions of the performance paths, not
// on raw milliseconds:
//
//   * either bench erroring out, or an edit / save that does not pass
//   * fast-path hits dropping (every steady edit must be hot-patched)
//   * an unchanged tree triggering a build or a static-map recompute
//   * steady `impact run` calls through `impact serve` missing the fast path
//     (bench/cli.mjs: a fresh CLI process per call, like an agent)
//   * a warm reopen (nothing changed while closed) starting a dotnet process,
//     rebuilding the map, or reporting phantom changes before it is ready
//   * a new git worktree of the fixture not being seeded from its cache, or
//     building before it is ready, or a deleted worktree's cache surviving
//   * the first `impact run` in a new worktree not building (or seeding) the
//     map itself and returning a verified pass
//
// The only timing checks are ceilings an order of magnitude above what a
// loaded CI runner measures: they catch "the warm path fell back to a build"
// (seconds instead of milliseconds), never a 20% drift. Use bench.mjs /
// startup.mjs on the large fixture plus compare*.mjs for real measurements.
//
// Everything lives in one temp directory (fixture + an isolated Impact cache
// root via IMPACT_CACHE_DIR) that is removed afterwards.
//
// Usage:
//   npm run bench:smoke                      (compiles first)
//   node bench/smoke.mjs [--out <dir>] [--edits N] [--sessions N] [--keep]
//
// --out   where bench.json / startup.json / smoke.json go (default bench/results/smoke)
// --keep  leave the temp directory in place and print its path
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ext = path.join(here, "..");
const argv = process.argv.slice(2);
const get = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
};
const outDir = path.resolve(get("--out", path.join(here, "results", "smoke")));
const edits = Number(get("--edits", "3"));
const sessions = Number(get("--sessions", "3"));
const keep = argv.includes("--keep");

/** Generous ceilings (ms) for paths that must stay on their warm route. */
const BUDGET = {
  /** Reopen until idle, small fixture: ~0.1-0.3 s measured; a fallback build is 5 s+. */
  ready_ms: 5_000,
  /** buildMap on an unchanged tree in the same session: a stamp walk, ~10 ms. */
  buildMap_warm_ms: 2_000,
  /** Hot-patched edit -> results, median: ~0.1-0.3 s measured; a rebuild + cold host is 5 s+. */
  edit_cycle_ms: 4_000,
};

/** Per-step limit; the whole smoke takes about 2 minutes locally. */
const STEP_TIMEOUT_MS = 12 * 60 * 1000;

if (!fs.existsSync(path.join(ext, "out/core/runner.js"))) {
  console.error("smoke: out/ is missing. Run `npm run compile` first (or use `npm run bench:smoke`).");
  process.exit(2);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "impact-smoke-"));
const fixture = path.join(work, "fixture");
const env = { ...process.env, IMPACT_CACHE_DIR: path.join(work, "cache") };
fs.mkdirSync(outDir, { recursive: true });

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
};
function step(title, script, args) {
  console.log(`\n--- ${title} ---`);
  const started = Date.now();
  // A hung bench must fail here with a message, not at the CI job timeout.
  const res = spawnSync(process.execPath, [path.join(here, script), ...args], {
    stdio: "inherit",
    env,
    timeout: STEP_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  const why = res.error?.code === "ETIMEDOUT" ? `no exit after ${STEP_TIMEOUT_MS / 60000} min, killed` : `exit ${res.status ?? res.signal}`;
  check(`${script} exits cleanly`, res.status === 0, res.status === 0 ? `${secs}s` : why);
  return res.status === 0;
}
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const benchOut = path.join(outDir, "bench.json");
const startupOut = path.join(outDir, "startup.json");
const newWorktreeOut = path.join(outDir, "new-worktree.json");
for (const f of [benchOut, startupOut, newWorktreeOut]) fs.rmSync(f, { force: true });

try {
  if (step("scaffold (small)", "scaffold.mjs", [fixture, "small"])) {
    // ---- bench.mjs: cold pass + one steady pass ----
    if (step("bench.mjs", "bench.mjs", ["--root", fixture, "--ext", ext, "--label", "smoke", "--runs", "2", "--edits", String(edits), "--out", benchOut])) {
      const bench = readJson(benchOut);
      check("bench.mjs wrote results", bench);
      for (const p of bench?.passes ?? []) {
        const tag = `bench pass ${p.pass}`;
        check(`${tag}: warm-up edit passes`, p.warmup_ok === true, p.warmup_output_tail ?? "");
        check(`${tag}: all ${edits} edits pass`, p.edit_ok === edits, `${p.edit_ok}/${edits}`);
        check(`${tag}: all ${edits} edits take the fast path`, p.fastpath_hits === edits, `${p.fastpath_hits}/${edits} hits`);
        check(`${tag}: edits start no dotnet process`, p.edit_cycle_spawns?.dotnet === 0, JSON.stringify(p.edit_cycle_spawns));
        const phases = p.buildMap_warm_phases ?? [];
        check(
          `${tag}: unchanged buildMap does not build`,
          p.buildMap_warm_spawns?.dotnet === 0 && !phases.some((m) => /^building /.test(m)),
          `${JSON.stringify(p.buildMap_warm_spawns)} ${JSON.stringify(phases)}`
        );
        check(
          `${tag}: unchanged buildMap does not recompute the static map`,
          !phases.some((m) => m.includes("computing static impact map")),
          JSON.stringify(phases)
        );
        check(
          `${tag}: unchanged buildMap within ${BUDGET.buildMap_warm_ms} ms`,
          p.buildMap_warm < BUDGET.buildMap_warm_ms,
          `${Math.round(p.buildMap_warm)} ms`
        );
        check(
          `${tag}: coverage refresh drains both queued classes`,
          p.refreshed === (p.refresh_classes ?? []).length && p.refreshed > 0,
          `${p.refreshed}/${(p.refresh_classes ?? []).length}`
        );
      }
      const steadyEdit = bench?.edit_cycle?.steady_median_ms;
      check(`steady edit cycle median within ${BUDGET.edit_cycle_ms} ms`, steadyEdit > 0 && steadyEdit < BUDGET.edit_cycle_ms, `${steadyEdit} ms`);
    }

    // ---- startup.mjs: reopened sessions on the caches bench.mjs left ----
    if (step("startup.mjs", "startup.mjs", ["--root", fixture, "--ext", ext, "--label", "smoke", "--runs", String(sessions), "--out", startupOut])) {
      const startup = readJson(startupOut);
      check("startup.mjs wrote results", startup);
      const all = startup?.sessions ?? [];
      // Session 1 reopens on whatever bench.mjs left behind (it ends on an
      // edit); sessions 2..N are reopens with nothing changed while closed.
      const steady = all.slice(1);
      check("startup: at least one steady session", steady.length > 0, `${steady.length}`);
      for (const s of all) {
        const tag = `startup session ${s.session}`;
        check(`${tag}: both saves pass`, s.save_1_ok === true && s.save_2_ok === true, `save_1=${s.save_1_ok} save_2=${s.save_2_ok}`);
        check(`${tag}: second save takes the fast path`, s.save_2_fastpath === true, s.save_2_timing ?? "");
        check(`${tag}: saves run tests`, s.tests_per_save > 0, `${s.tests_per_save}`);
      }
      for (const s of steady) {
        const tag = `startup session ${s.session} (warm reopen)`;
        check(`${tag}: no dotnet process before ready`, s.spawns?.ready?.dotnet === 0, (s.ready_dotnet_spawns ?? []).join("; "));
        check(`${tag}: map complete, buildMap skipped`, s.unmapped === 0 && s.buildMap === 0, `unmapped=${s.unmapped}`);
        check(`${tag}: no phantom changes while closed`, s.changed_while_closed === 0, `${s.changed_while_closed} file(s)`);
        check(`${tag}: tree populated`, s.tree_items > 0 && s.tree_items === all[0].tree_items, `${s.tree_items} items (session 1: ${all[0].tree_items})`);
        check(`${tag}: same tests per save`, s.tests_per_save === all[0].tests_per_save, `${s.tests_per_save} vs ${all[0].tests_per_save}`);
      }
      if (steady.length) {
        const ready = Math.round(median(steady.map((s) => s.ready_ms)));
        check(`warm reopen ready (median) within ${BUDGET.ready_ms} ms`, ready < BUDGET.ready_ms, `${ready} ms`);
      }

      // ---- new worktrees of the same repo: seeded from the fixture's cache ----
      const reference = all[0];
      if (step("startup.mjs --scenario new-worktree", "startup.mjs", ["--root", fixture, "--ext", ext, "--label", "smoke", "--scenario", "new-worktree", "--runs", "2", "--out", newWorktreeOut])) {
        const nw = readJson(newWorktreeOut)?.sessions ?? [];
        check("new-worktree: two sessions", nw.length === 2, `${nw.length}`);
        for (const s of nw) {
          const tag = `new worktree ${s.session}`;
          // (Test lists are seeded only for projects the sibling's uncommitted edit does not touch.)
          check(`${tag}: seeded (map, build outputs)`, /^seeded: map \d+ classes.*build outputs/.test(s.seeded ?? ""), s.seeded ?? "");
          // The fixture's own checkout ends bench.mjs/startup.mjs with an
          // uncommitted edit every test class reads: those seeded rows are
          // widened and ask for one map build (with seeded build outputs).
          // Without such rows a new worktree is ready without building.
          if (s.unmapped === 0) {
            check(`${tag}: ready without a build (one restore at most)`, (s.spawns?.ready?.dotnet ?? 99) <= 1, (s.ready_dotnet_spawns ?? []).join("; "));
          } else {
            check(`${tag}: widened seeded rows get their map build`, s.buildMap > 0, `unmapped=${s.unmapped}`);
          }
          check(`${tag}: same tree as the sibling`, reference && s.tree_items === reference.tree_items, `${s.tree_items} vs ${reference?.tree_items}`);
          check(`${tag}: both saves pass, same tests`, s.save_1_ok === true && s.save_2_ok === true && s.tests_per_save === reference?.tests_per_save, `save_1=${s.save_1_ok} save_2=${s.save_2_ok} tests=${s.tests_per_save}`);
          check(`${tag}: second save takes the fast path`, s.save_2_fastpath === true, s.save_2_timing ?? "");
        }
        if (nw[1]) check("new worktree 2: the deleted worktree 1's cache was swept", nw[1].orphans_swept >= 1, `${nw[1].orphans_swept}`);
      }

      // ---- the CLI in a new worktree: the first `impact run` builds the map itself ----
      console.log("\n--- impact run in a new worktree (automatic map build) ---");
      const wt = path.join(work, "fixture-cli-wt");
      const git = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8", env });
      if (git(fixture, "worktree", "add", "-q", "--detach", wt, "HEAD").status === 0) {
        const support = path.join(wt, "src", "Core", "Support.cs");
        fs.writeFileSync(support, fs.readFileSync(support, "utf8").replace(/int n = x \+ \d+;/, "int n = x + 77;"));
        const started = Date.now();
        const run = spawnSync(
          process.execPath,
          [path.join(ext, "out", "cli.js"), "run", "--strict", "--format", "json", "--no-daemon", "src/Core/Support.cs"],
          { cwd: wt, encoding: "utf8", env, timeout: STEP_TIMEOUT_MS, killSignal: "SIGKILL" }
        );
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        process.stderr.write(run.stderr ?? "");
        const lines = (run.stdout ?? "").split("\n").filter(Boolean);
        let report = null;
        try {
          report = lines.length === 1 ? JSON.parse(lines[0]) : null;
        } catch {
          /* checked below */
        }
        check("cli new worktree: stdout is one JSON report", report, (run.stdout ?? "").slice(0, 300));
        check(
          "cli new worktree: first run is verified (passed, exit 0), not no-map",
          run.status === 0 && report?.status === "passed",
          `exit ${run.status}, ${report?.status}${report?.reason ? `/${report.reason}` : ""}, ${secs}s`
        );
        check(
          "cli new worktree: the run created the map (autoMap) and said so on stderr",
          (report?.autoMap?.action === "built" || report?.autoMap?.action === "seeded") && /impact map \[\d+s\]: (built|seeded): /.test(run.stderr ?? ""),
          JSON.stringify(report?.autoMap)
        );
        check("cli new worktree: seeded from the fixture's cache", /seeded from /.test(run.stderr ?? ""), "");
        git(fixture, "worktree", "remove", "--force", wt);
      } else {
        check("cli new worktree: git worktree add", false);
      }
    }

    // ---- cli.mjs: `impact run` through `impact serve` (fresh CLI process per call) ----
    const cliOut = path.join(outDir, "cli.json");
    fs.rmSync(cliOut, { force: true });
    if (step("cli.mjs (impact serve)", "cli.mjs", ["--root", fixture, "--ext", ext, "--edits", String(edits), "--out", cliOut])) {
      const cli = readJson(cliOut);
      check("cli.mjs wrote results", cli);
      check(
        `serve: all ${edits} steady daemon runs take the fast path`,
        cli?.steady?.fastpath_hits === edits,
        `${cli?.steady?.fastpath_hits}/${edits} hits`
      );
      check(
        `serve: steady daemon run median within ${BUDGET.edit_cycle_ms} ms`,
        cli?.steady?.median_ms > 0 && cli.steady.median_ms < BUDGET.edit_cycle_ms,
        `${cli?.steady?.median_ms} ms`
      );
      check(
        "serve: rude edit falls back to a build and passes",
        cli?.runs?.d_daemon_rude_edit?.code === 0 && cli.runs.d_daemon_rude_edit.fastPath !== "hit",
        JSON.stringify(cli?.runs?.d_daemon_rude_edit)
      );
      check("serve: daemon stopped afterwards", cli?.stopped === true);
    }
  }
} finally {
  if (keep) {
    console.log(`\nkept ${work}`);
  } else {
    try {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.error(`smoke: could not remove ${work}: ${err.message}`);
    }
  }
}

const failed = checks.filter((c) => !c.ok);
console.log("\n=== bench smoke ===");
for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"}  ${c.name}${c.detail ? `  [${c.detail}]` : ""}`);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
fs.writeFileSync(path.join(outDir, "smoke.json"), JSON.stringify({ timestamp: new Date().toISOString(), budgets: BUDGET, checks }, null, 2));
process.exit(failed.length ? 1 : 0);

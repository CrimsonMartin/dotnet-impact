/**
 * The file-capture scenario against one fixture (capture-fixture.ts), real
 * SDK and real test processes, through the CLI. Shared by the suite's
 * end-to-end test (capture-e2e.test.ts) and the CI matrix
 * (capture-matrix.test.ts). Not a test file itself: exports only.
 *
 * Outcome per fixture:
 *   "narrowing"    edges recorded for the right classes and every data-file
 *                  change ran exactly the expected classes (or the whole
 *                  project where the trust rule says so), reporting the
 *                  truly failing tests;
 *   "unsupported"  capture reported the runtime/OS/framework unsupported
 *                  and every change fell back to the whole project, with
 *                  the reason in the detail and the failing tests reported.
 * Anything else throws (an assertion): wrong narrowing, a crash, results
 * that differ from a run without capture.
 */
import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RunReport } from "../core/cliRun";
import { FILE_EDGES_FILE, FileEdgesData } from "../core/fileEdges";
import { cacheDirFor } from "../core/util";
import { CaptureCombo, scaffoldCaptureRepo } from "./capture-fixture";

const CLI = path.join(__dirname, "..", "cli.js");

export interface ScenarioResult {
  outcome: "narrowing" | "unsupported" | "baseline-fails";
  /** Why capture was unsupported, or notes (e.g. directory listings not captured). */
  detail: string;
  steps: string[];
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cli(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.stdin.end("");
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
}

function oneJson(r: CliResult): RunReport {
  const lines = r.stdout.split("\n").filter((l) => l.trim().startsWith("{"));
  assert.equal(lines.length, 1, `expected one JSON report, got:\n${r.stdout}\nstderr:\n${r.stderr.slice(-4000)}`);
  return JSON.parse(lines[lines.length - 1]);
}

/** What the capture files say, for a failure message: status lines and a sample of records. */
function captureDump(cacheDir: string): string {
  const dir = path.join(cacheDir, "capture");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return `no capture directory (${String(e)})`;
  }
  const out: string[] = [`${names.length} file(s) in ${dir}`];
  for (const n of names.slice(0, 8)) {
    const lines = fs.readFileSync(path.join(dir, n), "utf8").split("\n");
    out.push(`${n}: ${lines.length} line(s)`);
    out.push(...lines.filter((l) => /"k":"(h|p|fw|fail|note)"/.test(l)).slice(0, 6));
    out.push(...lines.filter((l) => /rows|"k":"d"/.test(l)).slice(0, 6));
  }
  return out.join("\n").slice(0, 6000);
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/**
 * Run the scenario. `cacheDir` isolates the Impact cache (IMPACT_CACHE_DIR);
 * `forceFail` simulates an unsupported runtime (IMPACT_CAPTURE_FORCE_FAIL).
 */
export async function runCaptureScenario(
  combo: CaptureCombo,
  tfms: string[],
  opts: { cacheDir: string; root?: string; forceFail?: boolean; log?: (m: string) => void }
): Promise<ScenarioResult> {
  const log = opts.log ?? (() => undefined);
  const root = scaffoldCaptureRepo(combo, tfms, opts.root);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    IMPACT_CACHE_DIR: opts.cacheDir,
    IMPACT_FILE_CAPTURE: "1",
    IMPACT_NO_DAEMON: "1",
  };
  if (opts.forceFail) env.IMPACT_CAPTURE_FORCE_FAIL = "1";
  else delete env.IMPACT_CAPTURE_FORCE_FAIL;
  const steps: string[] = [];
  const step = (s: string) => {
    steps.push(s);
    log(`  ${combo.framework}/${combo.host} ${tfms.join(";")}: ${s}`);
  };
  const write = async (rel: string, text: string) => {
    await tick();
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  // Testing Platform projects run through `impact serve` (warm server-mode
  // sessions with per-test outcomes; the console fallback cannot attribute
  // NUnit/MSTest failures to classes); VSTest projects through `dotnet test`.
  const daemon = combo.host === "mtp";
  const runEnv: NodeJS.ProcessEnv = { ...env };
  if (daemon) delete runEnv.IMPACT_NO_DAEMON;
  let lastStderr = "";
  const run = async (...files: string[]) => {
    const r = await cli(root, ["run", "--format", "json", daemon ? "--daemon" : "--no-daemon", "--timeout", "900", ...files], runEnv);
    const report = oneJson(r);
    assert.notEqual(report.status, "not-verified", `${JSON.stringify(report)}\n${r.stderr.slice(-4000)}`);
    assert.notEqual(report.status, "build-failed", `${JSON.stringify(report)}\n${r.stderr.slice(-4000)}`);
    lastStderr = r.stderr;
    return { report, stderr: r.stderr };
  };
  const failingClasses = (r: RunReport) => [...new Set(r.failures.map((f) => f.class))].sort();
  const expectFailures = (r: RunReport, classes: string[], msg: string) => {
    assert.equal(r.status, "failed", msg);
    if (r.failures.length > 0) {
      assert.deepEqual(failingClasses(r), classes, msg);
      return;
    }
    // The Testing Platform console path cannot attribute NUnit failures to
    // classes (no failures listed); the stack trace in detail names them.
    // (detail holds the last lines of the output only).
    assert.ok(classes.some((c) => (r.detail ?? "").includes(`${c}.`)), `${classes.join(", ")} must fail: ${msg}`);
  };

  // Observe: the map, then every not yet observed test project in full.
  const map = await cli(root, ["build-map", "--capture"], env);
  assert.equal(map.code, 0, `build-map --capture failed:\n${map.stdout}\n${map.stderr.slice(-4000)}`);
  step("build-map --capture: exit 0");
  lastStderr = `${map.stdout}\n${map.stderr}`;
  // Every fixture test passes at "-v1". Failing tests in the observation
  // run are compared with the same whole-project run without capture: a
  // difference means capture changed results.
  const failingObserved = Number(map.stdout.match(/observed \d+ test\(s\), (\d+) failing/)?.[1] ?? 0);
  if (failingObserved > 0) {
    const plainEnv = { ...env, IMPACT_FILE_CAPTURE: "0" };
    const plain = oneJson(await cli(root, ["run", "--format", "json", "--no-daemon", "tests/Cap/Data/unread.txt"], plainEnv));
    const messages = plain.failures.map((f) => `${f.class}.${f.test}: ${f.message.split("\n")[0]}`).slice(0, 10).join("\n");
    if (plain.summary.failed === failingObserved) {
      // The same tests fail through Impact without capture: a problem of
      // this platform that capture neither causes nor hides. Reported as
      // its own outcome; nothing about capture can be asserted on top.
      step(`${failingObserved} fixture test(s) fail through impact here with and without capture`);
      if (daemon) await cli(root, ["serve", "--stop"], runEnv);
      return {
        outcome: "baseline-fails",
        detail: `${failingObserved} test(s) fail with and without capture: ${plain.failures[0]?.message.split("\n")[0].slice(0, 200) ?? plain.status}`,
        steps,
      };
    }
    throw new Error(
      `the observation run had ${failingObserved} failing test(s) with capture on; the same run without capture: ` +
        `${plain.summary.failed} failing (status ${plain.status})\n${messages}\n${(plain.detail ?? "").slice(0, 1500)}\n${map.stdout}`
    );
  }

  // Read the store as the CLI left it (the test process shares IMPACT_CACHE_DIR).
  const saved = process.env.IMPACT_CACHE_DIR;
  process.env.IMPACT_CACHE_DIR = opts.cacheDir;
  // The CLI names the cache after the root git reports (on Windows the
  // long form of an 8.3 temp path): find the one that holds the store.
  let cacheDir = cacheDirFor(root);
  try {
    for (const n of fs.readdirSync(opts.cacheDir)) {
      if (fs.existsSync(path.join(opts.cacheDir, n, FILE_EDGES_FILE))) cacheDir = path.join(opts.cacheDir, n);
    }
  } catch {
    /* keep the computed one */
  }
  let store: FileEdgesData;
  try {
    store = JSON.parse(fs.readFileSync(path.join(cacheDir, FILE_EDGES_FILE), "utf8"));
  } catch (e) {
    throw new Error(`no ${FILE_EDGES_FILE} after build-map --capture: ${String(e)}\n${map.stderr.slice(-4000)}\n--- capture files ---\n${captureDump(cacheDir)}`);
  } finally {
    if (saved === undefined) delete process.env.IMPACT_CACHE_DIR;
    else process.env.IMPACT_CACHE_DIR = saved;
  }
  const obs = store.projects["tests/cap/cap.csproj"];
  assert.ok(obs, `no observation of tests/Cap/Cap.csproj: ${JSON.stringify(store)}`);
  const observedClasses = Object.keys(obs.classes);

  if (observedClasses.length === 0) {
    // ---- unsupported: everything must fall back, results unchanged ----
    assert.ok(obs.unsupported, `neither observed nor reported unsupported: ${JSON.stringify(obs)}\n${map.stderr.slice(-4000)}`);
    if (opts.forceFail) assert.match(obs.unsupported, /IMPACT_CAPTURE_FORCE_FAIL/);
    step(`unsupported: ${obs.unsupported}`);
    await write("tests/Cap/Data/read.txt", "read-v2");
    const { report } = await run("tests/Cap/Data/read.txt");
    assert.deepEqual(report.fallbackProjects, ["Cap"], JSON.stringify(report));
    assert.deepEqual(report.ranClasses, [], JSON.stringify(report));
    assert.equal(report.status, "failed", JSON.stringify(report));
    expectFailures(report, ["Cap.ReadTests"], JSON.stringify(report));
    assert.match(JSON.stringify(report.dataFiles ?? []), /capture unsupported/, JSON.stringify(report));
    step("read.txt changed: whole project ran, Cap.ReadTests failed, reason reported");
    await write("tests/Cap/Data/read.txt", "read-v1");
    if (daemon) await cli(root, ["serve", "--stop"], runEnv);
    return { outcome: "unsupported", detail: obs.unsupported, steps };
  }

  try {
    return await narrowingSteps();
  } catch (e) {
    if (e instanceof Error) e.message += `\n--- stderr of the last run ---\n${lastStderr.slice(-3000)}\n--- capture files ---\n${captureDump(cacheDir)}`;
    throw e;
  } finally {
    if (daemon) await cli(root, ["serve", "--stop"], runEnv);
  }

  async function narrowingSteps(): Promise<ScenarioResult> {
    // ---- (1) edges recorded for the right classes ----
    assert.ok(!opts.forceFail, "forced failure must not observe anything");
    const cls = (name: string) => {
      const entry = Object.entries(obs.classes).find(([k]) => k.replace(/\+/g, ".") === name);
      assert.ok(entry, `class ${name} not observed: ${observedClasses.join(", ")}`);
      return entry[1];
    };
    assert.deepEqual(cls("Cap.ReadTests").files, ["tests/cap/data/read.txt"]);
    assert.deepEqual(cls("Cap.FixtureTests").files, ["tests/cap/data/fixture.txt"]);
    assert.deepEqual(cls("Cap.AsyncTests").files, ["tests/cap/data/async.txt", "tests/cap/data/pool.txt"]);
    assert.deepEqual(cls("Cap.LinkedTests").files, ["src/lib/assets/linked.txt"]);
    assert.deepEqual(cls("Cap.RowsTests").files, ["tests/cap/data/rows/a.txt", "tests/cap/data/rows/b.txt"]);
    assert.deepEqual(cls("Cap.PlainTests").files, []);
    assert.deepEqual(cls("Cap.CacheA").files, []);
    assert.deepEqual(cls("Cap.CacheB").files, []);
    assert.ok("tests/cap/data/lazy.txt" in obs.projectFiles, `the Lazy<T> cache read must count for the project: ${JSON.stringify(obs.projectFiles)}`);
    const dirs = obs.dirs;
    if (dirs) assert.deepEqual(cls("Cap.RowsTests").dirs, ["tests/cap/data/rows"]);
    step(`edges recorded for 8 classes${dirs ? " (with directory listings)" : " (directory listings not captured here)"}`);

    // ---- (2) a data file read in a test runs only its class ----
    await write("tests/Cap/Data/read.txt", "read-v2");
    let { report: r } = await run("tests/Cap/Data/read.txt");
    assert.deepEqual(r.ranClasses, ["Cap.ReadTests"], JSON.stringify(r));
    assert.deepEqual(r.fallbackProjects, [], JSON.stringify(r));
    assert.equal(r.status, "failed", JSON.stringify(r));
    expectFailures(r, ["Cap.ReadTests"], JSON.stringify(r));
    assert.deepEqual(r.dataFiles, [{ file: "tests/Cap/Data/read.txt", narrowed: { Cap: 1 } }], JSON.stringify(r));
    if (r.failures.length > 0) assert.match(r.detail ?? "", /narrowed by file capture/);
    step("read.txt changed: ran Cap.ReadTests only, its failure reported");
    await write("tests/Cap/Data/read.txt", "read-v1");
    ({ report: r } = await run("tests/Cap/Data/read.txt"));
    assert.equal(r.status, "passed", JSON.stringify(r));
    assert.deepEqual(r.ranClasses, ["Cap.ReadTests"], JSON.stringify(r));

    // Class fixture / OneTimeSetUp / ClassInitialize, thread pool, linked file.
    for (const [file, text, klass] of [
      ["tests/Cap/Data/fixture.txt", "fixture-v2", "Cap.FixtureTests"],
      ["tests/Cap/Data/pool.txt", "pool-v2", "Cap.AsyncTests"],
      ["src/Lib/Assets/linked.txt", "linked-v2", "Cap.LinkedTests"],
    ] as const) {
      await write(file, text);
      const { report } = await run(file);
      assert.deepEqual(report.ranClasses, [klass], `${file}: ${JSON.stringify(report)}`);
      assert.deepEqual(report.fallbackProjects, [], `${file}: ${JSON.stringify(report)}`);
      expectFailures(report, [klass], `${file}: ${JSON.stringify(report)}`);
      // Back to green (a class whose last run failed joins every selection).
      await write(file, text.replace("-v2", "-v1"));
      const { report: back } = await run(file);
      assert.equal(back.status, "passed", `${file}: ${JSON.stringify(back)}`);
      assert.deepEqual(back.ranClasses, [klass], `${file}: ${JSON.stringify(back)}`);
      step(`${path.basename(file)} changed: ran ${klass} only, its failure reported`);
    }

    // ---- (3) a file read through a Lazy<T> cache two classes use: whole project ----
    await write("tests/Cap/Data/lazy.txt", "lazy-v2");
    ({ report: r } = await run("tests/Cap/Data/lazy.txt"));
    assert.deepEqual(r.fallbackProjects, ["Cap"], JSON.stringify(r));
    expectFailures(r, ["Cap.CacheA", "Cap.CacheB"], JSON.stringify(r));
    assert.match(JSON.stringify(r.dataFiles), /outside a single test class/);
    await write("tests/Cap/Data/lazy.txt", "lazy-v1");
    step("lazy.txt changed: whole project ran, Cap.CacheA and Cap.CacheB failed");

    // ---- (4) a never-observed file and a new file: whole project ----
    await write("tests/Cap/Data/unread.txt", "unread-v2");
    ({ report: r } = await run("tests/Cap/Data/unread.txt"));
    assert.deepEqual(r.fallbackProjects, ["Cap"], JSON.stringify(r));
    assert.equal(r.status, "passed", JSON.stringify(r));
    assert.match(JSON.stringify(r.dataFiles), /no test was seen reading it/);
    step("unread.txt changed: whole project ran (never observed)");
    await write("tests/Cap/Data/brand-new.txt", "new");
    ({ report: r } = await run("tests/Cap/Data/brand-new.txt"));
    assert.deepEqual(r.fallbackProjects, ["Cap"], JSON.stringify(r));
    assert.match(JSON.stringify(r.dataFiles), /new file/);
    step("new file outside any listed folder: whole project ran");

    // A new file in the folder RowsTests enumerates: RowsTests (directory
    // listings captured), else the whole project; the new row fails either way.
    await write("tests/Cap/Data/rows/c.txt", "bad");
    ({ report: r } = await run("tests/Cap/Data/rows/c.txt"));
    expectFailures(r, ["Cap.RowsTests"], JSON.stringify(r));
    if (dirs) {
      assert.deepEqual(r.ranClasses, ["Cap.RowsTests"], JSON.stringify(r));
      assert.deepEqual(r.fallbackProjects, [], JSON.stringify(r));
      step("new row file: ran Cap.RowsTests only (folder listing), the new row failed");
    } else {
      assert.deepEqual(r.fallbackProjects, ["Cap"], JSON.stringify(r));
      step("new row file: whole project ran (directory listings not captured here), the new row failed");
    }
    return { outcome: "narrowing", detail: dirs ? "" : "directory listings not captured", steps };
  }
}

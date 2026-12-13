// Startup bench — what a user waits for when VS Code is REOPENED on a repo
// Impact has already seen (warm caches on disk, nothing changed while closed),
// and what the first two saves of the new session cost.
//
// Mirrors extension.ts activate(): each phase below is the same core call the
// extension makes, in the same order.
//
//   ctor             new Runner (loads the map + learned bindings from disk)
//   hot_init         HotPatcher.prepareRunsettings (hook helper stamp check)
//   tree_cache       Test Explorer tree from the discovery cache
//   prepare          shadow ensure + overlay sync + project graph
//   discoverAll      freshness check of every test project (cached = no build)
//   tree_final       tree rebuilt from the discovery result
//   buildMap         only when discovery reports classes the map lacks
//   startup_changes  out-of-session change digest (#33)
//   confirm          background, after ready: the test framework's listing of
//                    projects that were listed from build metadata
//                    (--authoritative: discovery waits for the framework
//                    listing instead, as before fast discovery)
//   warm             startup warm-up (when the runner has one): test hosts +
//                    hot-patch baselines readied in the background
//   save_1 / save_2  edit Core.Support.Do -> prepare -> computeAffected ->
//                    runAffected -> digest re-baseline (the save loop)
//
// "ready_ms" = everything up to and including startup_changes: the time until
// the tree is final and the extension is idle. Each session also records how
// many processes it started ("spawns": dotnet / git / other, for the ready
// phases, the warm-up and each save): counts stay comparable on a busy
// machine where milliseconds do not. smoke.mjs asserts on them. Runs N sessions; the first one
// may still be paying for whatever the previous bench left behind, so the
// reported number is the median of sessions 2..N.
//
// --scenario picks what happened to the repo while VS Code was closed; the
// change is applied before EVERY session, so each one reopens onto it:
//
//   warm            nothing changed (default)
//   cold            first open ever: the per-repo cache (shadow worktree,
//                   builds, map, discovery) is deleted before each session
//   edit-test       one .cs file in a test project was edited
//   edit-src        one .cs file in a non-test project was edited
//   commit          one .cs edit was committed (HEAD moved: the shadow
//                   worktree has to follow it)
//   touch-fixture   a non-code content file (.xml/.json/.txt) inside a test
//                   project got a new mtime
//   new-worktree    a brand-new checkout of a repo Impact already knows
//                   (what an AI agent does for every task): before each
//                   session a fresh `git worktree add` of HEAD is made next
//                   to --root and the session runs there; --root's own cache
//                   is the sibling it may seed from (siblings.ts). The
//                   previous session's worktree is removed first, so its
//                   cache is an orphan the next session sweeps. Reports the
//                   new cache's disk use ("cache_mb"). --no-seed measures the
//                   same with seeding off (IMPACT_SEED=0).
//   session-edit    the everyday reopen: in the PREVIOUS session the user
//                   edited a test file in each of the two largest test
//                   projects and saved (the shadow was rebuilt, as a save
//                   does), then closed the editor. Nothing changed since,
//                   but the discovery cache still describes the tree as it
//                   was before those edits.
//
// The edited file is picked from the project graph (the test project with the
// most .cs files; the non-test project most test projects depend on) unless
// --edit <repo-relative path> names one. Edits append a comment line and are
// reverted when the bench ends (the commit scenario leaves its commits).
//
// With --startup-run the bench also does what the extension does next when
// the #33 digest reports changes: run the affected tests ("startup_run").
// "verified_ms" = ready_ms + startup_run: the moment the tree's verdicts are
// about the code on disk again.
//
// Usage:
//   node bench/scaffold.mjs /tmp/fixture large
//   node bench/bench.mjs --root /tmp/fixture --runs 1 --edits 1   # warm the caches
//   node bench/startup.mjs --root /tmp/fixture --label baseline --runs 4 --out /tmp/startup.json
//   node bench/startup.mjs --root /tmp/fixture --scenario edit-test --no-saves --startup-run --runs 4
import { execFileSync, execSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
// Must load before anything from out/: wraps child_process to count spawns.
import { spawnLog, spawnsSince, countSpawns, describeSpawns } from "./spawns.mjs";

const argv = process.argv.slice(2);
const get = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
};
const root = get("--root", null);
const ext = get("--ext", path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const label = get("--label", "run");
const runs = Number(get("--runs", "4"));
const out = get("--out", null);
const noSaves = argv.includes("--no-saves");
// Saves default to the scaffolded fixture's hot-edit target; a real repo
// names its own harmless method-body edit: --edit-regex's match is replaced
// by --replace with "%N" set to a fresh number.
const editRel = get("--edit-file", "src/Core/Support.cs");
const editRegex = new RegExp(get("--edit-regex", "x \\+ \\d+"));
const editReplace = get("--replace", "x + %N");
// Opt-in startup warm-up (dotnetImpact.warmStart): off unless asked for.
const warmStart = argv.includes("--warm-start");
const warmMaxHosts = Number(get("--warm-max-hosts", "2"));
// Think time between the two saves (0 = back to back, the worst case for
// anything the first save leaves running in the background).
const pauseMs = Number(get("--pause", "0"));
const startupRun = argv.includes("--startup-run");
const authoritative = argv.includes("--authoritative");
const scenario = get("--scenario", "warm");
const editOverride = get("--edit", null);
const SCENARIOS = ["warm", "cold", "edit-test", "edit-src", "commit", "touch-fixture", "session-edit", "new-worktree"];
if (argv.includes("--no-seed")) process.env.IMPACT_SEED = "0";
if (!root || !SCENARIOS.includes(scenario)) {
  console.error(
    "usage: node bench/startup.mjs --root <fixtureDir> [--ext <repoDir>] [--label L] [--runs N]\n" +
      `         [--scenario ${SCENARIOS.join("|")}] [--edit <repo-relative file>]\n` +
      "         [--startup-run] [--authoritative] [--no-saves] [--no-seed] [--out file]\n" +
      "         [--warm-start] [--warm-max-hosts N] [--reuse] [--pause ms] [--trace]\n" +
      "         [--edit-file rel --edit-regex re --replace text]"
  );
  process.exit(2);
}

const load = (rel) => import(path.join(ext, "out/core", rel));
const { Runner } = await load("runner.js");
const { HotPatcher } = await load("hotpatch.js");
const { SessionRunner } = await load("vstestSession.js");
const { cacheDirFor, toRepoRelative } = await load("util.js");
const cachePrune = await load("cachePrune.js");
const siblings = await load("siblings.js").catch(() => null);
const { testProjects, buildProjectGraph, projectForFile } = await load("projects.js");
const { classOf } = await load("discover.js");
const locate = await load("locate.js");
// Present once the tree model lives in core (it used to be inline in
// extension.ts, which this bench cannot import: it needs the vscode module).
const treeModel = await load("treeModel.js").catch(() => null);

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
async function timed(fn) {
  const start = performance.now();
  const value = await fn();
  return { ms: performance.now() - start, value };
}

/** The tree-building work of extension.ts rebuildTree, minus the vscode calls. */
function legacyTree(runner, discovered) {
  let items = 0;
  for (const p of testProjects(runner.projectGraph())) {
    const rel = toRepoRelative(runner.repoRoot, p.csproj);
    const methodsByClass = new Map();
    for (const m of discovered[rel] ?? []) {
      const cls = classOf(m);
      if (!cls) continue;
      if (!methodsByClass.has(cls)) methodsByClass.set(cls, []);
      methodsByClass.get(cls).push(m);
    }
    const locations = locate.locateClasses(p.dir);
    const classes = new Set([
      ...methodsByClass.keys(),
      ...runner.map.classes().filter((c) => runner.map.entry(c)?.csproj === rel),
    ]);
    for (const cls of [...classes].sort()) {
      const loc = locations.get(cls) ?? locations.get(locate.stripNesting(cls));
      const methods = (methodsByClass.get(cls) ?? []).sort();
      const names = methods.map((m) => m.slice(cls.length + 1) || m);
      if (loc) locate.locateMethods(loc.file, names);
      items += 1 + methods.length;
    }
  }
  return items;
}
const buildTree = (runner, discovered) =>
  treeModel ? treeModel.countItems(treeModel.buildTreeModel(runner, discovered)) : legacyTree(runner, discovered);

function cachedDiscovery(repoRoot) {
  const cached = {};
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDirFor(repoRoot), "discovery-cache.json"), "utf8"));
    for (const [rel, entry] of Object.entries(raw?.projects ?? {})) cached[rel] = entry.methods;
  } catch {
    /* first session */
  }
  return cached;
}

// ---------- scenarios: what changed while the editor was closed ----------

const SKIP = new Set(["bin", "obj", "node_modules", ".git", ".vs", ".impact", "packages"]);
function filesUnder(dir, re, into = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return into;
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP.has(e.name.toLowerCase())) filesUnder(p, re, into);
    } else if (re.test(e.name)) into.push(p);
  }
  return into;
}

/** Pick the file(s) a scenario edits; repo-relative, deterministic for a given tree. */
function pickTargets() {
  if (editOverride) return [editOverride];
  const graph = buildProjectGraph(root);
  const all = [...graph.projects.values()];
  const tests = all.filter((p) => p.isTestProject);
  const rel = (f) => path.relative(root, f).split(path.sep).join("/");
  // A nested project dir would attribute a file to two projects; keep to
  // files whose nearest project is the picked one.
  const own = (p, re) =>
    filesUnder(p.dir, re).filter(
      (f) => !all.some((q) => q !== p && q.dir.startsWith(p.dir + path.sep) && f.startsWith(q.dir + path.sep))
    );
  const middle = (xs) => xs[Math.floor(xs.length / 2)];
  if (scenario === "edit-test" || scenario === "session-edit") {
    const ranked = tests.map((p) => own(p, /\.cs$/)).filter((cs) => cs.length > 0).sort((a, b) => b.length - a.length);
    return ranked.slice(0, scenario === "session-edit" ? 2 : 1).map((cs) => rel(middle(cs)));
  }
  if (scenario === "touch-fixture") {
    const best = tests.map((p) => own(p, /\.(xml|json|txt)$/i)).sort((a, b) => b.length - a.length)[0];
    return best?.length ? [rel(middle(best))] : [];
  }
  // edit-src / commit: the non-test project most test projects depend on.
  const reach = (p, seen = new Set()) => {
    for (const r of p.references) {
      const dep = graph.projects.get(path.resolve(r).toLowerCase());
      if (dep && !seen.has(dep)) {
        seen.add(dep);
        reach(dep, seen);
      }
    }
    return seen;
  };
  const score = new Map();
  for (const t of tests) for (const d of reach(t)) if (!d.isTestProject) score.set(d, (score.get(d) ?? 0) + 1);
  const best = [...score.entries()].sort((a, b) => b[1] - a[1] || (a[0].csproj < b[0].csproj ? -1 : 1))[0]?.[0];
  const cs = best ? own(best, /\.cs$/) : [];
  return cs.length ? [rel(middle(cs))] : [];
}

const mutating = scenario !== "warm" && scenario !== "cold" && scenario !== "new-worktree";
const targets = mutating ? pickTargets() : [];
if (mutating && targets.length === 0) {
  console.error(`scenario ${scenario}: no suitable file found under ${root}; pass --edit <file>`);
  process.exit(2);
}
const originals = new Map(
  scenario === "touch-fixture" ? [] : targets.map((t) => [t, fs.readFileSync(path.join(root, t), "utf8")])
);
const gitIn = (args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] }).toString();

/** The checkout a session runs in: --root, or the fresh worktree of new-worktree. */
let sessionRoot = root;
let previousWorktree = null;
function dropPreviousWorktree() {
  if (!previousWorktree) return;
  cachePrune.releaseCacheUse(previousWorktree);
  try {
    gitIn(["worktree", "remove", "--force", previousWorktree]);
  } catch {
    fs.rmSync(previousWorktree, { recursive: true, force: true });
    try {
      gitIn(["worktree", "prune"]);
    } catch {
      /* ignore */
    }
  }
  previousWorktree = null;
}

/** Apply the scenario's out-of-session change before session `n`. */
async function mutate(n) {
  if (scenario === "warm") return;
  if (scenario === "new-worktree") {
    // --root is a checkout in use (cache owner recorded, as its host does).
    if (n === 1) cachePrune.recordCacheUse(root);
    // The agent finished its last task and deleted that worktree: its cache
    // is now an orphan (swept by the next prepare()).
    dropPreviousWorktree();
    const wt = path.join(path.dirname(root), `${path.basename(root)}-wt-${process.pid}-${n}`);
    gitIn(["worktree", "add", "-q", "--detach", wt, "HEAD"]);
    previousWorktree = wt;
    sessionRoot = wt;
    // What the extension and the CLI do on open: owner + in-use marker.
    cachePrune.recordCacheUse(wt);
    return;
  }
  if (scenario === "cold") {
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
    try {
      gitIn(["worktree", "prune"]);
    } catch {
      /* not fatal: ensureShadow prunes too */
    }
    return;
  }
  if (scenario === "touch-fixture") {
    const now = new Date();
    for (const t of targets) fs.utimesSync(path.join(root, t), now, now);
    return;
  }
  const line = `// impact startup bench ${scenario} ${Date.now()}-${n}\n`;
  if (scenario === "commit") {
    for (const t of targets) fs.appendFileSync(path.join(root, t), line);
    gitIn(["add", "--", ...targets]);
    gitIn(["-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "commit", "-q", "--no-verify", "-m", `bench: startup commit scenario ${n}`]);
    return;
  }
  for (const t of targets) fs.writeFileSync(path.join(root, t), originals.get(t) + line);
  if (scenario === "session-edit") {
    // The previous session: its saves rebuilt the edited test projects in the
    // shadow and re-baselined the change digest. It never re-ran discovery.
    const previous = new Runner(root);
    try {
      await previous.prepare();
      const graph = previous.projectGraph();
      const rels = targets.map((t) => toRepoRelative(root, projectForFile(graph, path.join(root, t)).csproj));
      await previous.buildShadowProjects(rels);
      previous.recordSourceDigest();
    } finally {
      previous.staticMapper?.dispose?.();
    }
  }
}
function restore() {
  if (scenario === "commit") return;
  for (const [t, text] of originals) fs.writeFileSync(path.join(root, t), text);
}
if (targets.length > 0) {
  // Only the top-level directories: file names can be private.
  const tops = [...new Set(targets.map((t) => t.split("/")[0]))].join("/, ");
  console.log(`scenario ${scenario}: ${targets.length} file(s) under ${tops}/ change before each session`);
}

const supportFile = () => path.join(sessionRoot, editRel);
const supportRel = editRel;
let literal = 1000 + Math.floor(Math.random() * 100000);
const setLiteral = (k) => {
  const before = fs.readFileSync(supportFile(), "utf8");
  const after = before.replace(editRegex, editReplace.replace("%N", String(k)));
  if (after === before) throw new Error(`--edit-regex matched nothing (or changed nothing) in ${editRel}`);
  fs.writeFileSync(supportFile(), after);
};

/**
 * Resident memory of everything this session left running: the process tree
 * under this node process (session helper, vstest.console, testhosts, delta
 * service), in MB by role. Linux only; elsewhere the record is omitted.
 */
function residentMemory() {
  if (process.platform !== "linux") return undefined;
  const procs = new Map();
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const rss = Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0);
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
      procs.set(Number(pid), { ppid, rss, cmd });
    } catch {
      /* exited mid-walk */
    }
  }
  const roleOf = (cmd) =>
    /ImpactRunner\.dll/.test(cmd) ? "helper"
    : /ImpactDeltas\.dll/.test(cmd) ? "delta_service"
    : /vstest\.console/.test(cmd) ? "vstest_console"
    : /testhost/.test(cmd) ? "testhost"
    : /ImpactStaticMap/.test(cmd) ? "static_map"
    : "other";
  const mem = { total_mb: 0, processes: 0, by_role: {} };
  const walk = (parent) => {
    for (const [pid, p] of procs) {
      if (p.ppid !== parent) continue;
      const role = roleOf(p.cmd);
      const mb = p.rss / 1024;
      mem.total_mb += mb;
      mem.processes++;
      const r = (mem.by_role[role] ??= { count: 0, mb: 0 });
      r.count++;
      r.mb += mb;
      walk(pid);
    }
  };
  walk(process.pid);
  mem.total_mb = Math.round(mem.total_mb);
  for (const r of Object.values(mem.by_role)) r.mb = Math.round(r.mb);
  return mem;
}

const sessions = [];
for (let n = 1; n <= runs; n++) {
  const rec = { session: n };
  const logs = [];
  const logAt = [];
  const log = (m) => {
    logs.push(m);
    logAt.push(performance.now());
  };
  rec.spawns = {};
  const spawnMark = spawnLog.length;
  let runner;
  let hot;
  await mutate(n);
  try {
    rec.ctor = (await timed(() => {
      runner = new Runner(sessionRoot);
      runner.logSink = log;
    })).ms;
    hot = new HotPatcher(sessionRoot, path.join(ext, "helper-deltas"), path.join(ext, "helper-hotpatch"), log);
    rec.hot_init = (await timed(() => hot.prepareRunsettings())).ms;
    runner.hotpatch = hot;
    // dotnetImpact.reusePreviousBuild: hot-patch the first save instead of building.
    if (argv.includes("--reuse")) runner.reusePreviousBuild = true;
    runner.sessions = new SessionRunner(sessionRoot, path.join(ext, "helper"), log, hot.runsettingsFile);

    rec.tree_cache = (await timed(() => buildTree(runner, cachedDiscovery(sessionRoot)))).ms;
    rec.prepare = (await timed(() => runner.prepare())).ms;
    // The extension lists changed projects from build metadata (fast) and
    // confirms through the test framework in the background ("confirm").
    const disc = await timed(() => runner.discoverAll({ fast: !authoritative }));
    rec.discoverAll = disc.ms;
    const tree = await timed(() => buildTree(runner, disc.value));
    rec.tree_final = tree.ms;
    rec.tree_items = tree.value;

    const owners = new Set();
    for (const methods of Object.values(disc.value)) for (const m of methods) owners.add(classOf(m));
    const unmapped =
      typeof runner.unmappedClasses === "function"
        ? runner.unmappedClasses(disc.value)
        : [...owners].filter((c) => c && !runner.map.has(c));
    rec.unmapped = unmapped.length;
    // extension.ts buildMapWithProgress: prepare() again, then the map.
    rec.buildMap =
      unmapped.length > 0
        ? (await timed(async () => {
            await runner.prepare();
            return runner.buildMap({ discovered: disc.value });
          })).ms
        : 0;

    const changes = await timed(() => runner.sourceChangesSinceLastSession());
    rec.startup_changes = changes.ms;
    rec.changed_while_closed = changes.value.length;
    rec.ready_ms =
      rec.ctor + rec.hot_init + rec.tree_cache + rec.prepare + rec.discoverAll + rec.tree_final + rec.buildMap + rec.startup_changes;
    if (scenario === "new-worktree") {
      rec.cache_mb_ready = Math.round((await cachePrune.diskUsage(cacheDirFor(sessionRoot))) / 1024 / 1024);
      const seeded = logs.find((m) => m.startsWith("seeded from"));
      rec.seeded = seeded ? seeded.replace(/^seeded from [^:]*:/, "seeded:").slice(0, 300) : "not seeded";
      console.log(`  ${rec.seeded}`);
      const swept = logs.filter((m) => m.startsWith("cache: removed"));
      rec.orphans_swept = swept.length;
      for (const m of logs.filter((l) => l.startsWith("seed:"))) console.log(`  ${m.slice(0, 200)}`);
      if (swept.length) console.log(`  orphan sweep: ${swept.length} cache(s) removed`);
    }
    const readySpawns = spawnsSince(spawnMark);
    rec.spawns.ready = countSpawns(readySpawns);
    rec.ready_dotnet_spawns = describeSpawns(readySpawns.filter((e) => e.kind === "dotnet"));

    if (startupRun && changes.value.length > 0) {
      // extension.ts runStartupChanges -> executeRun(changed files).
      const mark = logs.length;
      const run = await timed(async () => {
        await runner.prepare();
        const affected = runner.computeAffected(changes.value);
        const res = await runner.runAffected(affected);
        runner.recordSourceDigest();
        return res;
      });
      rec.startup_run = run.ms;
      rec.startup_run_tests = run.value.outcomes.length;
      rec.startup_run_ok = run.value.ok;
      rec.startup_run_timing = logs.slice(mark).find((m) => m.startsWith("timing:")) ?? "";
      rec.verified_ms = rec.ready_ms + rec.startup_run;
    }

    if (typeof runner.confirmDiscovery === "function") {
      // Background, after ready: the framework's listing of metadata-listed projects.
      const mark = logs.length;
      const confirm = await timed(async () => {
        await runner.prepare();
        return runner.confirmDiscovery({});
      });
      if (confirm.value) {
        rec.confirm = confirm.ms;
        rec.confirm_projects = Object.keys(confirm.value.methods).length;
        rec.confirm_differing = Object.keys(confirm.value.differences).length;
      }
      for (const m of logs.slice(mark)) if (m.startsWith("discovery:")) console.log(`  ${m.slice(0, 160)}`);
    }

    if (warmStart && typeof runner.warmStart === "function") {
      const warmMark = spawnLog.length;
      const warm = await timed(() => runner.warmStart({ maxHosts: warmMaxHosts }));
      rec.warm = warm.ms;
      rec.warm_result = warm.value;
      rec.spawns.warm = countSpawns(spawnsSince(warmMark));
      await new Promise((r) => setTimeout(r, 1000));
      rec.mem_after_warm = residentMemory();
    }

    if (!noSaves) {
      const save = async () => {
        const mark = logs.length;
        const spawned = spawnLog.length;
        setLiteral(++literal);
        const t = await timed(async () => {
          await runner.prepare();
          const affected = runner.computeAffected([supportRel]);
          const res = await runner.runAffected(affected);
          runner.recordSourceDigest();
          return res;
        });
        const line = logs.slice(mark).find((m) => m.startsWith("timing:")) ?? "";
        // Every log line of the save with its offset: the phase breakdown
        // (helper ready, delta service ready, hotpatch decisions).
        const t0 = performance.now() - t.ms;
        const trace = logs
          .slice(mark)
          .map((m, i) => `+${Math.round(logAt[mark + i] - t0)}ms ${m.split("\n")[0].slice(0, 160)}`);
        return {
          ms: t.ms,
          ok: t.value.ok,
          tests: t.value.outcomes.length,
          timing: line,
          trace,
          fastpath: logs.slice(mark).some((m) => m.includes("fastpath=hit")),
          spawns: countSpawns(spawnsSince(spawned)),
        };
      };
      const s1 = await save();
      rec.save_1 = s1.ms;
      rec.save_1_timing = s1.timing;
      rec.save_1_ok = s1.ok;
      rec.save_1_trace = s1.trace;
      rec.save_1_fastpath = s1.fastpath;
      rec.spawns.save_1 = s1.spawns;
      if (pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
      const s2 = await save();
      rec.save_2 = s2.ms;
      rec.save_2_timing = s2.timing;
      rec.save_2_ok = s2.ok;
      rec.save_2_trace = s2.trace;
      rec.save_2_fastpath = s2.fastpath;
      rec.spawns.save_2 = s2.spawns;
      rec.tests_per_save = s2.tests;
      await new Promise((r) => setTimeout(r, 1000));
      rec.mem_after_saves = residentMemory();
    }
  } finally {
    try { runner?.sessions?.dispose(true); } catch { /* gone */ }
    try { runner?.staticMapper?.dispose?.(); } catch { /* gone */ }
    try { hot?.dispose(); } catch { /* gone */ }
  }
  if (scenario === "new-worktree") {
    rec.cache_mb = Math.round((await cachePrune.diskUsage(cacheDirFor(sessionRoot))) / 1024 / 1024);
  }
  sessions.push(rec);
  const flat = Object.fromEntries(
    Object.entries(rec).filter(([, v]) => typeof v === "number").map(([k, v]) => [k, Math.round(v)])
  );
  console.log(`session ${n}: ${JSON.stringify(flat)}`);
  console.log(`  spawns ${JSON.stringify(rec.spawns)}`);
  if (rec.save_1_timing) console.log(`  save_1 ${rec.save_1_timing}\n  save_2 ${rec.save_2_timing}`);
  if (argv.includes("--trace") && rec.save_1_trace) console.log("  " + rec.save_1_trace.join("\n  "));
  if (rec.mem_after_warm) console.log(`  resident after warm-up: ${JSON.stringify(rec.mem_after_warm)}`);
  if (rec.mem_after_saves) console.log(`  resident after saves: ${JSON.stringify(rec.mem_after_saves)}`);
  // Let the previous session's processes exit before the next one starts.
  await new Promise((r) => setTimeout(r, 2500));
}

restore();
if (scenario === "new-worktree") {
  dropPreviousWorktree();
  cachePrune.releaseCacheUse(root);
  // The last worktree's cache is an orphan now; sweep it like the next
  // agent's start would.
  if (siblings) await siblings.sweepOrphanSiblings(root).catch(() => undefined);
  else fs.rmSync(cacheDirFor(sessionRoot), { recursive: true, force: true });
}

const PHASES = ["ctor", "hot_init", "tree_cache", "prepare", "discoverAll", "tree_final", "buildMap", "startup_changes", "ready_ms", "startup_run", "verified_ms", "confirm", "warm", "save_1", "save_2", "cache_mb_ready", "cache_mb"];
// Session 1 may still be paying for whatever ran before the bench; a cold
// session never does (its cache was just deleted), so every cold one counts;
// so does every new-worktree one (each runs in a checkout it has never seen).
const steady = sessions.length > 1 && scenario !== "cold" && scenario !== "new-worktree" ? sessions.slice(1) : sessions;
const summary = {};
for (const k of PHASES) {
  const xs = steady.map((s) => s[k]).filter((v) => typeof v === "number");
  if (xs.length) summary[k] = Math.round(median(xs));
}
console.log(`\n=== startup summary: ${scenario} (median of ${steady.length} session(s), ms) ===`);
for (const [k, v] of Object.entries(summary)) console.log(`${k.padEnd(16)} ${String(v).padStart(8)}`);

if (out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const git = (() => { try { return execSync("git rev-parse --short HEAD", { cwd: ext }).toString().trim(); } catch { return "noc"; } })();
  fs.writeFileSync(out, JSON.stringify({ label, scenario, root, git, timestamp: new Date().toISOString(), summary, sessions }, null, 2));
  console.log(`\nwrote ${out}`);
}

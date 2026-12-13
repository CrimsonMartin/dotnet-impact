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
// Usage:
//   node bench/scaffold.mjs /tmp/fixture large
//   node bench/bench.mjs --root /tmp/fixture --runs 1 --edits 1   # warm the caches
//   node bench/startup.mjs --root /tmp/fixture --label baseline --runs 4 --out /tmp/startup.json
import { execSync } from "node:child_process";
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
const warmMaxHosts = Number(get("--warm-max-hosts", "4"));
// Think time between the two saves (0 = back to back, the worst case for
// anything the first save leaves running in the background).
const pauseMs = Number(get("--pause", "0"));
if (!root) {
  console.error("usage: node bench/startup.mjs --root <fixtureDir> [--ext <repoDir>] [--label L] [--runs N] [--no-saves] [--warm-start] [--reuse] [--pause ms] [--trace] [--edit-file rel --edit-regex re --replace text] [--out file]");
  process.exit(2);
}

const load = (rel) => import(path.join(ext, "out/core", rel));
const { Runner } = await load("runner.js");
const { HotPatcher } = await load("hotpatch.js");
const { SessionRunner } = await load("vstestSession.js");
const { cacheDirFor, toRepoRelative } = await load("util.js");
const { testProjects } = await load("projects.js");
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

const supportFile = path.join(root, editRel);
const supportRel = editRel;
let literal = 1000 + Math.floor(Math.random() * 100000);
const setLiteral = (k) => {
  const before = fs.readFileSync(supportFile, "utf8");
  const after = before.replace(editRegex, editReplace.replace("%N", String(k)));
  if (after === before) throw new Error(`--edit-regex matched nothing (or changed nothing) in ${editRel}`);
  fs.writeFileSync(supportFile, after);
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
  try {
    rec.ctor = (await timed(() => {
      runner = new Runner(root);
      runner.logSink = log;
    })).ms;
    hot = new HotPatcher(root, path.join(ext, "helper-deltas"), path.join(ext, "helper-hotpatch"), log);
    rec.hot_init = (await timed(() => hot.prepareRunsettings())).ms;
    runner.hotpatch = hot;
    // dotnetImpact.reusePreviousBuild: hot-patch the first save instead of building.
    if (argv.includes("--reuse")) runner.reusePreviousBuild = true;
    runner.sessions = new SessionRunner(root, path.join(ext, "helper"), log, hot.runsettingsFile);

    rec.tree_cache = (await timed(() => buildTree(runner, cachedDiscovery(root)))).ms;
    rec.prepare = (await timed(() => runner.prepare())).ms;
    const disc = await timed(() => runner.discoverAll({}));
    rec.discoverAll = disc.ms;
    const tree = await timed(() => buildTree(runner, disc.value));
    rec.tree_final = tree.ms;
    rec.tree_items = tree.value;

    const owners = new Set();
    for (const methods of Object.values(disc.value)) for (const m of methods) owners.add(classOf(m));
    const unmapped = [...owners].filter((c) => c && !runner.map.has(c));
    rec.unmapped = unmapped.length;
    rec.buildMap = unmapped.length > 0 ? (await timed(() => runner.buildMap({ discovered: disc.value }))).ms : 0;

    const changes = await timed(() => runner.sourceChangesSinceLastSession());
    rec.startup_changes = changes.ms;
    rec.changed_while_closed = changes.value.length;
    rec.ready_ms =
      rec.ctor + rec.hot_init + rec.tree_cache + rec.prepare + rec.discoverAll + rec.tree_final + rec.buildMap + rec.startup_changes;
    const readySpawns = spawnsSince(spawnMark);
    rec.spawns.ready = countSpawns(readySpawns);
    rec.ready_dotnet_spawns = describeSpawns(readySpawns.filter((e) => e.kind === "dotnet"));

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

const PHASES = ["ctor", "hot_init", "tree_cache", "prepare", "discoverAll", "tree_final", "buildMap", "startup_changes", "ready_ms", "warm", "save_1", "save_2"];
const steady = sessions.length > 1 ? sessions.slice(1) : sessions;
const summary = {};
for (const k of PHASES) {
  const xs = steady.map((s) => s[k]).filter((v) => typeof v === "number");
  if (xs.length) summary[k] = Math.round(median(xs));
}
console.log("\n=== startup summary (median of sessions 2..N, ms) ===");
for (const [k, v] of Object.entries(summary)) console.log(`${k.padEnd(16)} ${String(v).padStart(8)}`);

if (out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const git = (() => { try { return execSync("git rev-parse --short HEAD", { cwd: ext }).toString().trim(); } catch { return "noc"; } })();
  fs.writeFileSync(out, JSON.stringify({ label, root, git, timestamp: new Date().toISOString(), summary, sessions }, null, 2));
  console.log(`\nwrote ${out}`);
}

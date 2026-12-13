// CLI wall-time bench for `impact serve` — times `impact run <file>` exactly
// as an agent calls it (a fresh `node out/cli.js` process per call) on a
// scaffolded fixture:
//
//   (a) no daemon          --no-daemon: shadow sync + build + dotnet test
//   (b) daemon, first run  first request after `impact serve --detach`
//   (c) daemon, steady     method-body edits (median); each must hit the fast path
//   (d) daemon, rude edit  an edit the EnC engine refuses (MethodImpl change): build path
//
// plus the daemon's resident memory (`impact serve --status`) after (c).
//
// Usage:
//   node bench/scaffold.mjs /tmp/fixture large
//   IMPACT_CACHE_DIR=/tmp/cache node bench/cli.mjs --root /tmp/fixture [--edits 5] [--out file.json]
//
// The map is built first when missing (not timed). The daemon is stopped at
// the end; the process exits 1 when any run fails or `serve --status` still
// finds a daemon afterwards.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const get = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
};
const root = get("--root", null);
const ext = get("--ext", path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const edits = Number(get("--edits", "5"));
const out = get("--out", null);
if (!root) {
  console.error("usage: node bench/cli.mjs --root <fixtureDir> [--ext <repoDir>] [--edits N] [--out file]");
  process.exit(2);
}
const cli = path.join(ext, "out", "cli.js");
const supportRel = "src/Core/Support.cs";
const supportFile = path.join(root, supportRel);
const original = fs.readFileSync(supportFile, "utf8");

function impact(args, { quiet = false } = {}) {
  const t0 = process.hrtime.bigint();
  const res = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", env: process.env, timeout: 30 * 60 * 1000 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (!quiet && res.status !== 0) process.stderr.write(res.stdout + res.stderr);
  return { ms: Math.round(ms), code: res.status, stdout: res.stdout, stderr: res.stderr };
}

let literal = 100;
/** Method-body edit: EnC-applicable. */
function bodyEdit() {
  literal++;
  fs.writeFileSync(supportFile, original.replace(/int n = x \+ \d+;/, `int n = x + ${literal};`));
}
/**
 * Rude edit: toggles a MethodImpl attribute on the edited method, which the
 * EnC engine refuses (not an applicable delta) while every caller stays
 * binary compatible, so the run must take the build path and still pass.
 * (A signature change is refused too, but today's minimal rebuild does not
 * recompile callers in other projects for it, with or without the daemon.)
 */
let rude = false;
function rudeEdit() {
  literal++;
  rude = !rude;
  const attr = "[System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]\n    ";
  fs.writeFileSync(
    supportFile,
    original
      .replace("public static int Do(int x)", `${rude ? attr : ""}public static int Do(int x)`)
      .replace(/int n = x \+ \d+;/, `int n = x + ${literal};`)
  );
}

/** Last `timing: fastpath=` label the daemon logged. */
function lastFastPath() {
  const cacheDir = spawnSync(process.execPath, ["-e", `console.log(require(${JSON.stringify(path.join(ext, "out/core/util.js"))}).cacheDirFor(${JSON.stringify(root)}))`], { encoding: "utf8" }).stdout.trim();
  try {
    const log = fs.readFileSync(path.join(cacheDir, "serve.log"), "utf8");
    const all = [...log.matchAll(/timing: fastpath=(\S+)/g)];
    return all.length ? all[all.length - 1][1] : null;
  } catch {
    return null;
  }
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

const result = { root, edits, runs: {} };
let failed = 0;
const record = (name, r, extra = {}) => {
  result.runs[name] = { ms: r.ms, code: r.code, ...extra };
  if (r.code !== 0) failed++;
  console.log(`${name.padEnd(28)} ${String(r.ms).padStart(7)} ms  exit ${r.code}${extra.fastPath ? `  fastpath=${extra.fastPath}` : ""}`);
};

try {
  impact(["serve", "--stop"], { quiet: true });
  if (/ 0 test classes/.test(impact(["status"]).stdout)) {
    console.log("building the impact map (not timed)…");
    const bm = impact(["build-map"]);
    if (bm.code !== 0) throw new Error("build-map failed");
  }
  // Settle the shadow on the unedited tree so (a) measures one edit's cost.
  impact(["run", supportRel, "--no-daemon"], { quiet: true });

  bodyEdit();
  record("a_no_daemon", impact(["run", supportRel, "--no-daemon"]));

  const det = impact(["serve", "--detach"]);
  result.detach_ms = det.ms;
  if (det.code !== 0) throw new Error("serve --detach failed");

  bodyEdit();
  record("b_daemon_first", impact(["run", supportRel]), { fastPath: lastFastPath() });

  const steady = [];
  let hits = 0;
  // The first emit after a build pays the delta service's warm-up; one
  // unrecorded edit gets it out of the way, as an agent's second edit would.
  bodyEdit();
  record("c_daemon_warmup_edit", impact(["run", supportRel]), { fastPath: lastFastPath() });
  for (let i = 0; i < edits; i++) {
    bodyEdit();
    const r = impact(["run", supportRel]);
    const fp = lastFastPath();
    if (fp === "hit") hits++;
    steady.push(r.ms);
    record(`c_daemon_steady_${i + 1}`, r, { fastPath: fp });
  }
  result.steady = { median_ms: steady.length ? median(steady) : null, fastpath_hits: hits, edits };

  const st = impact(["serve", "--status"]);
  const mem = st.stdout.match(/memory\s+(\d+) MB resident in (\d+) process/);
  result.memory = mem ? { totalMb: Number(mem[1]), processes: Number(mem[2]), detail: st.stdout } : { detail: st.stdout };

  rudeEdit();
  record("d_daemon_rude_edit", impact(["run", supportRel]), { fastPath: lastFastPath() });
  rudeEdit(); // and back: rude again
  record("d_daemon_rude_revert", impact(["run", supportRel]), { fastPath: lastFastPath() });
  bodyEdit();
  record("c_daemon_after_rude", impact(["run", supportRel]), { fastPath: lastFastPath() });
} catch (e) {
  console.error(`bench/cli: ${e.message}`);
  failed++;
} finally {
  fs.writeFileSync(supportFile, original);
  impact(["serve", "--stop"], { quiet: true });
  const after = impact(["serve", "--status"], { quiet: true });
  result.stopped = after.code !== 0;
  if (!result.stopped) failed++;
}

console.log(
  `\nsteady median ${result.steady?.median_ms ?? "?"} ms, fast path ${result.steady?.fastpath_hits ?? 0}/${edits}` +
    (result.memory?.totalMb ? `, daemon tree ${result.memory.totalMb} MB in ${result.memory.processes} processes` : "")
);
if (out) {
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
}
process.exit(failed ? 1 : 0);

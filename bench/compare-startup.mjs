// Before/after table for two startup.mjs result files, as Markdown ready to
// paste into a PR body.
// Usage: node bench/compare-startup.mjs <before.json> <after.json>
//
// Milliseconds are the median of sessions 2..N (startup.mjs "summary").
// Process counts are the worst session of 2..N: a count that moved is a
// behaviour change, not noise.
import * as fs from "node:fs";

const [beforePath, afterPath] = process.argv.slice(2);
if (!beforePath || !afterPath) {
  console.error("usage: node bench/compare-startup.mjs <before.json> <after.json>");
  process.exit(2);
}
const a = JSON.parse(fs.readFileSync(beforePath, "utf8"));
const b = JSON.parse(fs.readFileSync(afterPath, "utf8"));

const PHASES = ["ctor", "hot_init", "tree_cache", "prepare", "discoverAll", "tree_final", "buildMap", "startup_changes", "ready_ms", "warm", "save_1", "save_2"];
/** Below both thresholds a difference is indistinguishable from scheduling noise. */
const NOISE_PCT = 5;
const NOISE_MS = 5;

const steady = (r) => (r.sessions.length > 1 ? r.sessions.slice(1) : r.sessions);
const worst = (r, pick) => {
  const xs = steady(r).map(pick).filter((v) => typeof v === "number");
  return xs.length ? Math.max(...xs) : null;
};
const cell = (v) => (v === null || v === undefined ? "n/a" : String(v));

const lines = [];
lines.push(`**startup: ${a.label} (${a.git ?? "?"}) -> ${b.label} (${b.git ?? "?"})**, ${steady(a).length} vs ${steady(b).length} steady sessions`);
lines.push("");
lines.push("| phase | before (ms) | after (ms) | delta (ms) | delta (%) | verdict |");
lines.push("|---|---:|---:|---:|---:|---|");
for (const k of PHASES) {
  const av = a.summary[k];
  const bv = b.summary[k];
  if (av === undefined && bv === undefined) continue;
  if (av === undefined || bv === undefined) {
    lines.push(`| ${k} | ${cell(av)} | ${cell(bv)} | | | ${av === undefined ? "new" : "gone"} |`);
    continue;
  }
  const d = bv - av;
  const pct = av > 0 ? (d / av) * 100 : 0;
  const verdict = Math.abs(d) < NOISE_MS || Math.abs(pct) < NOISE_PCT ? "noise" : d < 0 ? "faster" : "SLOWER";
  const name = k === "ready_ms" ? "**ready**" : k;
  lines.push(`| ${name} | ${av} | ${bv} | ${d > 0 ? "+" : ""}${d} | ${pct > 0 ? "+" : ""}${pct.toFixed(1)}% | ${verdict} |`);
}

lines.push("");
lines.push("| count (worst steady session) | before | after |");
lines.push("|---|---:|---:|");
const counts = [
  ["dotnet processes before ready", (s) => s.spawns?.ready?.dotnet],
  ["git processes before ready", (s) => s.spawns?.ready?.git],
  ["dotnet processes in warm-up", (s) => s.spawns?.warm?.dotnet],
  ["dotnet processes in save_1", (s) => s.spawns?.save_1?.dotnet],
  ["dotnet processes in save_2", (s) => s.spawns?.save_2?.dotnet],
  ["classes missing from the map", (s) => s.unmapped],
  ["files reported changed while closed", (s) => s.changed_while_closed],
  ["tree items", (s) => s.tree_items],
  ["tests per save", (s) => s.tests_per_save],
];
for (const [name, pick] of counts) {
  const av = worst(a, pick);
  const bv = worst(b, pick);
  if (av === null && bv === null) continue;
  lines.push(`| ${name} | ${cell(av)} | ${cell(bv)} |`);
}
const fast = (r, k) => `${steady(r).filter((s) => s[k] === true).length}/${steady(r).length}`;
if (steady(a).some((s) => "save_1_fastpath" in s) || steady(b).some((s) => "save_1_fastpath" in s)) {
  lines.push(`| save_1 fast-path hits | ${fast(a, "save_1_fastpath")} | ${fast(b, "save_1_fastpath")} |`);
  lines.push(`| save_2 fast-path hits | ${fast(a, "save_2_fastpath")} | ${fast(b, "save_2_fastpath")} |`);
}
console.log(lines.join("\n"));

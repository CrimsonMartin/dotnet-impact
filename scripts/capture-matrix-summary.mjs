// Markdown table of file-capture matrix results (src/test/capture-matrix.test.ts),
// for the CI job summary: one row per OS x framework/host, one column per
// target framework, each cell "narrowing works", "unsupported, fell back"
// or "FAILED", so unsupported cells are visible rather than silently green.
//
// Usage: node scripts/capture-matrix-summary.mjs <results.json>...
import * as fs from "node:fs";
import * as path from "node:path";

function files(args) {
  const out = [];
  for (const a of args) {
    let st;
    try {
      st = fs.statSync(a);
    } catch {
      continue;
    }
    if (st.isDirectory()) out.push(...files(fs.readdirSync(a).map((n) => path.join(a, n))));
    else if (a.endsWith(".json")) out.push(a);
  }
  return out;
}

const cells = [];
for (const f of files(process.argv.slice(2))) {
  try {
    const data = JSON.parse(fs.readFileSync(f, "utf8"));
    if (Array.isArray(data)) cells.push(...data);
  } catch {
    /* not a results file */
  }
}
if (cells.length === 0) {
  console.log("## File capture matrix\n\nNo results (the matrix job produced none).");
  process.exit(0);
}
const tfms = [...new Set(cells.map((c) => c.tfm))].sort((a, b) => Number(a.replace(/\D/g, "")) - Number(b.replace(/\D/g, "")));
const rows = new Map();
for (const c of cells) {
  const k = `${c.os} | ${c.framework}/${c.host}`;
  if (!rows.has(k)) rows.set(k, new Map());
  rows.get(k).set(c.tfm, c);
}
const label = (c) => {
  if (!c) return "not run";
  if (c.outcome === "narrowing") return c.detail ? `narrowing works (${c.detail})` : "narrowing works";
  if (c.outcome === "unsupported") return `unsupported, fell back: ${c.detail.split("\n")[0].slice(0, 120)}`;
  if (c.outcome === "baseline-fails") return `fails without capture too (not a capture result): ${c.detail.split("\n")[0].slice(0, 120)}`;
  return `**FAILED**: ${c.detail.split("\n")[0].slice(0, 160)}`;
};
const lines = ["## File capture matrix", "", `| OS | framework/host | ${tfms.join(" | ")} |`, `|---|---|${tfms.map(() => "---").join("|")}|`];
for (const k of [...rows.keys()].sort()) {
  const row = rows.get(k);
  lines.push(`| ${k} | ${tfms.map((t) => label(row.get(t)).replace(/\|/g, "\\|")).join(" | ")} |`);
}
const count = (o) => cells.filter((c) => c.outcome === o).length;
lines.push("", `${count("narrowing")} narrowing, ${count("unsupported")} unsupported (fell back), ${count("baseline-fails")} failing without capture too, ${count("failed")} failed, of ${cells.length} cells.`);
console.log(lines.join("\n"));

// Process-spawn counter for the benches and the smoke guard.
//
// Wall time on a shared machine is noise; the number of processes a phase
// starts is not. Everything in out/core starts processes through
// child_process.execFile (util.exec) or child_process.spawn (the resident
// helpers), and the compiled CommonJS looks both up on the module object at
// call time, so wrapping them here sees every spawn without a hook in the
// product code. Import this module BEFORE loading anything from out/.
//
//   import { spawnLog, spawnsSince, countSpawns } from "./spawns.mjs";
//   const mark = spawnLog.length;
//   await runner.prepare();
//   countSpawns(spawnsSince(mark))   // { dotnet: 0, git: 3, other: 0 }
import cp from "node:child_process";
import * as path from "node:path";

/** Every spawn since this module loaded: { kind, cmd, args }. */
export const spawnLog = [];

function kindOf(cmd) {
  const base = path.basename(String(cmd)).toLowerCase().replace(/\.exe$/, "");
  if (base === "dotnet") return "dotnet";
  if (base === "git") return "git";
  return "other";
}
function record(cmd, args) {
  const list = Array.isArray(args) ? args.map(String) : [];
  spawnLog.push({ kind: kindOf(cmd), cmd: String(cmd), args: list });
}

if (!cp.__impactSpawnCounter) {
  cp.__impactSpawnCounter = true;
  const { execFile, spawn } = cp;
  cp.execFile = function (cmd, args, ...rest) {
    record(cmd, args);
    return execFile.call(this, cmd, args, ...rest);
  };
  cp.spawn = function (cmd, args, ...rest) {
    record(cmd, args);
    return spawn.call(this, cmd, args, ...rest);
  };
}

export const spawnsSince = (mark) => spawnLog.slice(mark);

export function countSpawns(entries = spawnLog) {
  const counts = { dotnet: 0, git: 0, other: 0 };
  for (const e of entries) counts[e.kind]++;
  return counts;
}

/** Short one-line descriptions, for failure messages: "dotnet build X.csproj --nologo". */
export const describeSpawns = (entries) =>
  entries.map((e) => `${path.basename(e.cmd)} ${e.args.slice(0, 3).map((a) => path.basename(a)).join(" ")}`.trim());

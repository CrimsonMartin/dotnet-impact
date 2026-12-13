/**
 * Process-tree helpers for the daemon: who are my descendants, how much
 * memory do they hold, and make sure none outlives me. Linux reads /proc,
 * macOS asks `ps`; Windows reports the daemon alone and leaves tree kills to
 * `taskkill /T`.
 */
import { execFileSync } from "child_process";
import * as fs from "fs";

export interface ProcInfo {
  pid: number;
  ppid: number;
  name: string;
  rssBytes: number;
}

function linuxRss(pid: number): number {
  try {
    const m = fs.readFileSync(`/proc/${pid}/status`, "utf8").match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Number(m[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}

/** `dotnet` alone says nothing: name a dotnet host after the dll it runs (testhost, vstest.console, ImpactDeltas, ...). */
function linuxLabel(pid: number, comm: string): string {
  try {
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    const dll = args.find((a) => /\.dll$/i.test(a));
    if (dll) return `${comm} ${dll.split(/[\\/]/).pop()}`;
  } catch {
    /* exited */
  }
  return comm;
}

function linuxTable(): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const e of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${e}/stat`, "utf8");
      // comm is parenthesised and may contain spaces/parens: split after the LAST ')'.
      const close = stat.lastIndexOf(")");
      const name = stat.slice(stat.indexOf("(") + 1, close);
      const rest = stat.slice(close + 2).split(" ");
      // rest[0]=state rest[1]=ppid; rss is read for descendants only (below)
      out.push({ pid: Number(e), ppid: Number(rest[1]), name, rssBytes: -1 });
    } catch {
      /* exited mid-scan */
    }
  }
  return out;
}

function psTable(): ProcInfo[] {
  try {
    const text = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss=,comm="], { encoding: "utf8" });
    const out: ProcInfo[] = [];
    for (const line of text.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
      if (m) out.push({ pid: +m[1], ppid: +m[2], rssBytes: +m[3] * 1024, name: m[4].split("/").pop() ?? m[4] });
    }
    return out;
  } catch {
    return [];
  }
}

function table(): ProcInfo[] {
  if (process.platform === "linux") return linuxTable();
  if (process.platform === "win32") return [];
  return psTable();
}

/** Every live descendant of `root` (not including root), breadth-first. */
export function descendants(root: number = process.pid): ProcInfo[] {
  const all = table();
  const byParent = new Map<number, ProcInfo[]>();
  for (const p of all) {
    if (!byParent.has(p.ppid)) byParent.set(p.ppid, []);
    byParent.get(p.ppid)!.push(p);
  }
  const out: ProcInfo[] = [];
  const queue = [root];
  const seen = new Set<number>([root]);
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const c of byParent.get(pid) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      if (c.rssBytes < 0) {
        c.rssBytes = linuxRss(c.pid);
        c.name = linuxLabel(c.pid, c.name);
      }
      out.push(c);
      queue.push(c.pid);
    }
  }
  return out;
}

/** This process plus its descendants, with resident set sizes. */
export function treeMemory(): { totalBytes: number; processes: ProcInfo[] } {
  const self: ProcInfo = { pid: process.pid, ppid: process.ppid, name: "impact serve", rssBytes: process.memoryUsage().rss };
  const processes = [self, ...descendants()];
  return { totalBytes: processes.reduce((s, p) => s + p.rssBytes, 0), processes };
}

/** SIGKILL every descendant still alive (Windows: taskkill /T on direct children is not available here; no-op). */
export function killDescendants(signal: NodeJS.Signals = "SIGKILL"): number {
  let n = 0;
  // Deepest first, so a parent cannot respawn a child we just killed.
  for (const p of descendants().reverse()) {
    try {
      process.kill(p.pid, signal);
      n++;
    } catch {
      /* gone */
    }
  }
  return n;
}

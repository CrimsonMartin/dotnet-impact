import * as fs from "fs";
import * as path from "path";
import { detectBase } from "./changeset";
import { lockInfo } from "./lock";
import { ImpactMap } from "./map";
import { buildProjectGraph, testProjects } from "./projects";
import { cacheDirFor, exec, git, locateDotnet } from "./util";
import { vstestSupportsSessions } from "./vstestSession";

/**
 * `impact doctor`: everything needed to explain a not-verified run, gathered
 * read-only (no lock taken, nothing built or written). The JSON form is part
 * of the CLI contract (docs/cli.md); fields are only ever added.
 */
export interface DoctorReport {
  schema: 1;
  repoRoot: string | null;
  /** Set when repoRoot is null. */
  repoError?: string;
  head: { commit: string | null; branch: string | null; detached: boolean; shallow: boolean } | null;
  cacheDir: string | null;
  map: { present: boolean; classes: number; updatedAt: string | null; ageSeconds: number | null };
  projects: { total: number; test: number } | null;
  base: { ref: string | null; source: "auto" | "none"; mergeBase: boolean | null };
  lock: { held: boolean; pid: number | null; ageSeconds: number | null; stale: boolean };
  shadow: { present: boolean; path: string | null };
  dotnet: { path: string | null; version: string | null; error?: string };
  sessions: { vstestConsole: string | null; supportsSessions: boolean | null; usedByCli: false };
}

export async function collectDoctor(repoRoot: string | undefined, cwd: string): Promise<DoctorReport> {
  const report: DoctorReport = {
    schema: 1,
    repoRoot: repoRoot ?? null,
    head: null,
    cacheDir: null,
    map: { present: false, classes: 0, updatedAt: null, ageSeconds: null },
    projects: null,
    base: { ref: null, source: "none", mergeBase: null },
    lock: { held: false, pid: null, ageSeconds: null, stale: false },
    shadow: { present: false, path: null },
    dotnet: { path: null, version: null },
    sessions: { vstestConsole: null, supportsSessions: null, usedByCli: false },
  };
  if (!repoRoot) report.repoError = "not inside a git repository";

  if (repoRoot) {
    const cache = cacheDirFor(repoRoot);
    report.cacheDir = cache;
    const [commit, branch, shallow] = await Promise.all([
      git(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]),
      git(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      git(repoRoot, ["rev-parse", "--is-shallow-repository"]),
    ]);
    report.head = {
      commit: commit.code === 0 ? commit.stdout.trim() : null,
      branch: branch.code === 0 ? branch.stdout.trim() : null,
      detached: branch.code !== 0 && commit.code === 0,
      shallow: shallow.stdout.trim() === "true",
    };

    const mapFile = path.join(cache, "impact-map.json");
    const map = new ImpactMap(repoRoot);
    report.map.classes = map.classCount;
    report.map.present = map.classCount > 0;
    try {
      const st = fs.statSync(mapFile);
      report.map.updatedAt = st.mtime.toISOString();
      report.map.ageSeconds = Math.round((Date.now() - st.mtimeMs) / 1000);
    } catch {
      /* no map file */
    }

    try {
      const graph = buildProjectGraph(repoRoot);
      report.projects = { total: graph.projects.size, test: testProjects(graph).length };
    } catch {
      report.projects = null;
    }

    const base = await detectBase(repoRoot);
    if (base) {
      report.base.ref = base;
      report.base.source = "auto";
      if (report.head.commit) {
        const mb = await git(repoRoot, ["merge-base", base, "HEAD"]);
        report.base.mergeBase = mb.code === 0;
      }
    }

    const lock = lockInfo(path.join(cache, "shadow.lock"));
    report.lock = {
      held: lock.held,
      pid: lock.pid ?? null,
      ageSeconds: lock.ageMs !== undefined ? Math.round(lock.ageMs / 1000) : null,
      stale: lock.stale === true,
    };
    const shadowDir = path.join(cache, "shadow");
    report.shadow = { present: fs.existsSync(path.join(shadowDir, ".git")), path: shadowDir };
  }

  const dotnet = locateDotnet();
  report.dotnet.path = dotnet ?? null;
  if (!dotnet) {
    report.dotnet.error = "not found on PATH, DOTNET_ROOT, ~/.dotnet or system locations (set IMPACT_DOTNET)";
  } else {
    const dir = repoRoot ?? cwd;
    const v = await exec("dotnet", ["--version"], dir, 30_000);
    if (v.code === 0) report.dotnet.version = v.stdout.trim();
    else report.dotnet.error = (v.stderr || v.stdout).trim().split(/\r?\n/)[0] || `exit ${v.code}`;
    // The newest SDK's vstest.console decides whether warm test sessions
    // (used by the editor, not the CLI) work without the NuGet fallback.
    const sdks = await exec("dotnet", ["--list-sdks"], dir, 30_000);
    let best: { version: string; p: string } | undefined;
    for (const line of sdks.stdout.split(/\r?\n/)) {
      const m = line.match(/^(\d+)\.(\d+)\.(\d+)[^ ]* \[(.+)\]$/);
      if (!m) continue;
      const version = line.split(" ")[0];
      const p = path.join(m[4], version, "vstest.console.dll");
      if (!fs.existsSync(p)) continue;
      const key = (s: string) => s.split(/[.-]/).slice(0, 3).map((n) => Number(n) || 0);
      const newer = (a: string, b: string) => {
        const [x, y] = [key(a), key(b)];
        for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
        return false;
      };
      if (!best || newer(version, best.version)) best = { version, p };
    }
    if (best) {
      report.sessions.vstestConsole = best.p;
      report.sessions.supportsSessions = vstestSupportsSessions(best.p);
    }
  }
  return report;
}

function age(seconds: number | null): string {
  if (seconds === null) return "unknown age";
  if (seconds < 120) return `${seconds}s old`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min old`;
  if (seconds < 172800) return `${Math.round(seconds / 3600)} h old`;
  return `${Math.round(seconds / 86400)} days old`;
}

export function renderDoctor(r: DoctorReport): string {
  const lines: string[] = [];
  const row = (k: string, v: string) => lines.push(`${(k + ":").padEnd(12)} ${v}`);
  row("repo", r.repoRoot ?? `none (${r.repoError})`);
  if (r.head) {
    row(
      "HEAD",
      r.head.commit
        ? `${r.head.commit.slice(0, 12)} ${r.head.branch ? `on ${r.head.branch}` : "(detached)"}` +
            (r.head.shallow ? ", shallow clone" : "")
        : "no commits yet (run and build-map need one)"
    );
  }
  if (r.cacheDir) row("cache", r.cacheDir);
  row(
    "map",
    r.map.present
      ? `${r.map.classes} test classes, ${age(r.map.ageSeconds)}`
      : "none — run `impact build-map` (runs report not-verified until then)"
  );
  if (r.projects) row("projects", `${r.projects.total} (${r.projects.test} test projects)`);
  if (r.repoRoot) {
    row(
      "base",
      r.base.ref
        ? `${r.base.ref} (auto-detected)` +
            (r.base.mergeBase === false ? " — NO merge base with HEAD: default selection cannot diff it" : "")
        : "none detected: default selection is the dirty tree only"
    );
    row(
      "lock",
      r.lock.held
        ? `held by pid ${r.lock.pid ?? "?"} for ${age(r.lock.ageSeconds).replace(" old", "")}`
        : r.lock.stale
          ? `stale (pid ${r.lock.pid ?? "?"} is gone); the next run reclaims it`
          : "free"
    );
    row("shadow", r.shadow.present ? r.shadow.path! : "not created yet");
  }
  row(
    "dotnet",
    r.dotnet.path
      ? `${r.dotnet.path}${r.dotnet.version ? ` (SDK ${r.dotnet.version})` : ""}` +
          (r.dotnet.error ? ` — ${r.dotnet.error}` : "")
      : `MISSING — ${r.dotnet.error}`
  );
  row(
    "sessions",
    r.sessions.vstestConsole === null
      ? "unknown (no SDK vstest.console found)"
      : r.sessions.supportsSessions
        ? "supported by the SDK's vstest (editor only; CLI runs use dotnet test)"
        : "not in this SDK's vstest; the editor fetches vstest 18.9 from NuGet (CLI runs use dotnet test)"
  );
  return `${lines.join("\n")}\n`;
}

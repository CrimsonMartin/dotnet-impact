import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { ProjectGraph, ProjectInfo, sourceFingerprints, sourceStamp, stampNewestMs } from "./projects";
import { findBuiltDll } from "./staticmap";
import { cacheDirFor, toRepoRelative } from "./util";

/**
 * Reusing a previous session's build without rebuilding.
 *
 * After a reopen nothing is warm, and the first save used to pay for an
 * msbuild whose only purpose was to re-establish what the cache already
 * holds: built dlls in the shadow and, per project, the complog (baseline)
 * its hot-patch deltas are computed from. This module decides when that
 * persisted state may be trusted, so testhosts can start on the dlls that are
 * already there and the save can go out as a delta.
 *
 * The bar is "provably the same code", never "probably": a host started on a
 * dll that is not what the baseline describes, or a baseline that is not the
 * source on disk, yields deltas against the wrong module or silently drops a
 * change — a stale green. Every check below must hold for EVERY project in
 * the reference closure of the test projects involved; one miss and the
 * caller takes the build path exactly as before.
 *
 *   1. stamp     the project's source stamp equals the one recorded at its
 *                last successful shadow build (own-stamps.json). When files
 *                being saved live in the project, the stamp necessarily
 *                moved: then file count + path digest must still match and no
 *                OTHER file may be newer than the recorded build.
 *   2. dll       the built dll is byte-for-byte the one the baseline's build
 *                produced (sha256 recorded at snapshot time), and every copy
 *                of it in a test output dir — what the host actually loads —
 *                is that same file.
 *   3. content   (delta service, loadVerified) the pdb next to the dll is
 *                the dll's own, its document hashes equal the complog's
 *                sources and its reference list (by module version id) equals
 *                the complog's — every input of a deterministic build, so
 *                the dll is that compilation's output; and every source the
 *                complog embeds == the shadow file now, except the files
 *                being saved.
 *
 * (1) and (2) cost a directory walk and a few hashes and spawn nothing, so a
 * session that cannot reuse its cache finds out in milliseconds.
 */

const BASELINE_DLLS = "baseline-dlls.json";
const RECENT_RUNS = "recent-runs.json";

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  } catch {
    /* best effort: a missing record only costs a build */
  }
}

export function fileSha(file: string): string | null {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Remember which dll a freshly snapshotted baseline belongs to (null drops
 * the record). Called right after the build's complog is written, while the
 * dll on disk is certainly that build's output.
 */
export function recordBaselineDll(repoRoot: string, projectRel: string, dll: string | null): void {
  const file = path.join(cacheDirFor(repoRoot), BASELINE_DLLS);
  const records = readJson<Record<string, string>>(file, {});
  const sha = dll ? fileSha(dll) : null;
  if (sha) records[projectRel] = sha;
  else delete records[projectRel];
  writeJson(file, records);
}

/** Note that these test projects just ran; warm start prefers them. */
export function recordRecentRuns(repoRoot: string, testRels: Iterable<string>): void {
  const file = path.join(cacheDirFor(repoRoot), RECENT_RUNS);
  const records = readJson<Record<string, number>>(file, {});
  const now = Date.now();
  for (const rel of testRels) records[rel] = now;
  writeJson(file, records);
}

export function recentRuns(repoRoot: string): Record<string, number> {
  return readJson<Record<string, number>>(path.join(cacheDirFor(repoRoot), RECENT_RUNS), {});
}

/**
 * Order test projects for a bounded warm-up: owners of the last failures
 * first (the tests most likely to be re-run), then most recently run, then
 * the rest in their given order.
 */
export function warmOrder(
  testRels: string[],
  failingRels: Set<string>,
  recent: Record<string, number>
): string[] {
  const rank = (rel: string): number => (failingRels.has(rel) ? 0 : recent[rel] ? 1 : 2);
  return testRels
    .map((rel, i) => ({ rel, i }))
    .sort((a, b) => rank(a.rel) - rank(b.rel) || (recent[b.rel] ?? 0) - (recent[a.rel] ?? 0) || a.i - b.i)
    .map((x) => x.rel);
}

export interface ReusableProject {
  info: ProjectInfo;
  rel: string;
  dll: string;
  /** Present when the project has a hot-patch baseline that needs the content check. */
  complog?: string;
  /** The baseline predates dll records: record this dll once check (3) has proven the pair. */
  adoptDll: boolean;
}

/**
 * Checks (1) and (2) for one closure: every project's persisted build must
 * still be current. `exemptRel` are the repo-relative files being saved.
 * `testOutDirs` are the output dirs of the test projects about to be hosted.
 */
export function reusableBuild(args: {
  repoRoot: string;
  shadowDir: string;
  projects: ProjectInfo[];
  exemptRel: string[];
  testOutDirs: string[];
}): { ok: true; projects: ReusableProject[] } | { ok: false; reason: string } {
  const { repoRoot, shadowDir } = args;
  const cache = cacheDirFor(repoRoot);
  const ownStamps = readJson<Record<string, string>>(path.join(cache, "own-stamps.json"), {});
  const binlogs = readJson<Record<string, string>>(path.join(cache, "binlogs.json"), {});
  const dllRecords = readJson<Record<string, string>>(path.join(cache, BASELINE_DLLS), {});
  const exempt = new Set(args.exemptRel);
  const out: ReusableProject[] = [];

  for (const info of args.projects) {
    const rel = toRepoRelative(repoRoot, info.csproj);
    const built = ownStamps[rel];
    if (!built) return { ok: false, reason: `${info.name}: no recorded shadow build` };

    const complog = binlogs[rel] && fs.existsSync(binlogs[rel]) ? binlogs[rel] : undefined;

    // (1) sources unchanged since that build.
    const now = sourceStamp(info.dir);
    if (now !== built) {
      const dirRel = toRepoRelative(repoRoot, info.dir);
      const savedHere = [...exempt].filter((f) => dirRel === "" || dirRel === "." || f.startsWith(dirRel + "/"));
      // Without a baseline nothing can account for a moved stamp.
      if (savedHere.length === 0 || !complog) {
        return { ok: false, reason: `${info.name}: sources changed since its last shadow build` };
      }
      const [count, , digest] = now.split(":");
      const [builtCount, , builtDigest] = built.split(":");
      if (count !== builtCount || digest !== builtDigest) {
        return { ok: false, reason: `${info.name}: files added, removed or moved since its last shadow build` };
      }
      const builtNewest = stampNewestMs(built);
      for (const [file, fp] of sourceFingerprints(repoRoot, info.dir)) {
        if (exempt.has(file)) continue;
        if (Number(fp.split(":")[0]) > builtNewest) {
          return { ok: false, reason: `${info.name}: ${path.basename(file)} changed since its last shadow build` };
        }
      }
    }

    // (2) the dll is the one that build produced, wherever a host loads it from.
    const dll = findBuiltDll(shadowDir, info, repoRoot);
    const sha = dll ? fileSha(dll) : null;
    if (!dll || !sha) return { ok: false, reason: `${info.name}: no built dll in the shadow` };
    let adopt = false;
    if (complog) {
      // A record that disagrees is a dll some other build wrote since. No
      // record at all (baselines older than the records) decides nothing
      // here: check (3) proves the pair from the pdb, and the caller then
      // adopts this dll (recordBaselineDll).
      const recorded = dllRecords[rel];
      if (recorded && recorded !== sha) {
        return { ok: false, reason: `${info.name}: dll was rebuilt after its baseline` };
      }
      adopt = !recorded;
    }
    for (const outDir of args.testOutDirs) {
      const copy = path.join(outDir, path.basename(dll));
      if (path.resolve(copy) === path.resolve(dll) || !fs.existsSync(copy)) continue;
      if (fileSha(copy) !== sha) {
        return { ok: false, reason: `${info.name}: a test output dir holds a different copy of its dll` };
      }
    }
    out.push({ info, rel, dll, complog, adoptDll: adopt });
  }
  return { ok: true, projects: out };
}

/** A project and everything it references, transitively. */
export function referenceClosure(graph: ProjectGraph, roots: ProjectInfo[]): ProjectInfo[] {
  const seen = new Map<string, ProjectInfo>();
  const walk = (info: ProjectInfo): void => {
    const key = path.resolve(info.csproj).toLowerCase();
    if (seen.has(key)) return;
    seen.set(key, info);
    for (const ref of info.references) {
      const dep = graph.projects.get(path.resolve(ref).toLowerCase());
      if (dep) walk(dep);
    }
  };
  for (const r of roots) walk(r);
  return [...seen.values()];
}

export interface WarmStartResult {
  /** Testhosts started by this warm-up. */
  hosts: number;
  /** Baselines verified and loaded into the delta service. */
  baselines: number;
  ms: number;
  cancelled: boolean;
  /** Test projects left cold, with the reason (they take the build path or warm lazily). */
  skipped: Array<{ project: string; reason: string }>;
}

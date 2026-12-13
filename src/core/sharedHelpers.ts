/**
 * Content-addressed helper builds shared by every repo cache.
 *
 * The four .NET helpers Impact runs (ImpactRunner, ImpactStaticMap,
 * ImpactDeltas, ImpactHotPatch) are a pure function of their own source
 * files and build flags; nothing in them depends on the repo under test.
 * They used to be built into each repo's cache (`<cache>/<name>-bin`), so
 * every new checkout, every agent worktree and every test fixture paid four
 * `dotnet build`s before its first useful action. Now each distinct build
 * lives once under `<cacheRoot>/helpers/<key>`, where the key names the
 * helper and hashes its sources and flags.
 *
 * A build is published by renaming a fully built temporary directory onto
 * the key, under a per-key lock, so a reader either sees no directory or a
 * complete one, and concurrent processes never build the same key twice or
 * share a half-written output. A published directory is never written again:
 * a running helper process can keep its dll open (Windows locks it) without
 * blocking anyone, because a source change produces a new key.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { acquireFileLock } from "./lock";
import { cacheRoot, exec } from "./util";

export const HELPERS_DIR = "helpers";
/** Written last inside a published build: its presence marks the build complete. */
const STAMP = ".source-stamp";
/** Touched on use (at most hourly) so the pruner can drop builds nobody uses. */
const LAST_USED = ".last-used";
const TOUCH_MS = 60 * 60 * 1000;

export interface HelperSpec {
  /** Assembly name, e.g. "ImpactStaticMap"; the published dll is `<name>.dll`. */
  name: string;
  /** Project file to build. */
  csproj: string;
  /** Source text the build is a function of (callers hash their own file sets). */
  source: string;
  /** Extra msbuild arguments, part of the key (e.g. -p:ImpactBundleVstest=true). */
  extraArgs?: string[];
  /** Variant suffix in the directory name, for humans reading the cache. */
  variant?: string;
  /** Extra check on a published build (e.g. a recorded tool path still exists). */
  isUsable?: (dir: string) => boolean;
  log?: (msg: string) => void;
  /** Lock wait; a concurrent build of the same key is awaited this long. */
  lockWaitMs?: number;
  timeoutMs?: number;
}

export function helpersRoot(): string {
  return path.join(cacheRoot(), HELPERS_DIR);
}

export function helperKey(spec: Pick<HelperSpec, "name" | "source" | "extraArgs" | "variant">): string {
  const h = crypto
    .createHash("sha1")
    .update(spec.source)
    .update("\0")
    .update((spec.extraArgs ?? []).join("\0"))
    .digest("hex")
    .slice(0, 16);
  return `${spec.name.toLowerCase()}${spec.variant ? `-${spec.variant}` : ""}-${h}`;
}

function published(dir: string, dll: string, key: string, spec: HelperSpec): boolean {
  try {
    if (!fs.existsSync(dll) || fs.readFileSync(path.join(dir, STAMP), "utf8") !== key) return false;
  } catch {
    return false;
  }
  return spec.isUsable ? spec.isUsable(dir) : true;
}

const touched = new Map<string, number>();
function touch(dir: string): void {
  const now = Date.now();
  if (now - (touched.get(dir) ?? 0) < TOUCH_MS) return;
  touched.set(dir, now);
  try {
    fs.writeFileSync(path.join(dir, LAST_USED), String(now));
  } catch {
    /* read-only cache: harmless */
  }
}

/**
 * Path of the helper's dll, building it first when no complete build of
 * this exact source exists. Returns undefined when the build fails (logged).
 */
export async function ensureSharedHelper(spec: HelperSpec): Promise<{ dll: string; dir: string; key: string } | undefined> {
  const root = helpersRoot();
  const key = helperKey(spec);
  const dir = path.join(root, key);
  const dll = path.join(dir, `${spec.name}.dll`);
  if (published(dir, dll, key, spec)) {
    touch(dir);
    return { dll, dir, key };
  }
  fs.mkdirSync(root, { recursive: true });
  const release = await acquireFileLock(path.join(root, `${key}.lock`), spec.lockWaitMs ?? 10 * 60 * 1000, {
    exclusive: true,
  });
  if (!release) {
    spec.log?.(`${spec.name} helper: another process is still building it; giving up for now`);
    return undefined;
  }
  try {
    // Someone else may have published it while we waited.
    if (published(dir, dll, key, spec)) {
      touch(dir);
      return { dll, dir, key };
    }
    spec.log?.(`building ${spec.name} helper (one-time, shared by all repos)…`);
    const tmp = path.join(root, `${key}.tmp-${process.pid}`);
    fs.rmSync(tmp, { recursive: true, force: true });
    const res = await exec(
      "dotnet",
      ["build", spec.csproj, "-c", "Release", "-o", tmp, "--nologo", "-v", "quiet", ...(spec.extraArgs ?? [])],
      path.dirname(spec.csproj),
      spec.timeoutMs ?? 5 * 60 * 1000
    );
    if (res.code !== 0 || !fs.existsSync(path.join(tmp, `${spec.name}.dll`))) {
      spec.log?.(`${spec.name} helper build failed: ${(res.stderr || res.stdout).slice(0, 500)}`);
      fs.rmSync(tmp, { recursive: true, force: true });
      return undefined;
    }
    fs.writeFileSync(path.join(tmp, STAMP), key);
    // An incomplete or unusable directory under the key (crash before the
    // rename on a filesystem without atomic directory replace, or a build
    // whose isUsable check fails now) is moved aside, never built into.
    if (fs.existsSync(dir)) {
      const aside = path.join(root, `${key}.old-${process.pid}-${Date.now()}`);
      try {
        fs.renameSync(dir, aside);
        fs.rmSync(aside, { recursive: true, force: true });
      } catch {
        /* a Windows file lock on the old copy: leave it for the pruner */
      }
    }
    fs.renameSync(tmp, dir);
    if (spec.isUsable && !spec.isUsable(dir)) return undefined;
    touch(dir);
    return { dll, dir, key };
  } finally {
    release();
  }
}

/**
 * Shared helper builds that can go: for each helper name every build but the
 * most recently used one, once unused for `unusedDays`, plus leftovers of
 * interrupted builds. Locked keys are skipped. Returns removed directory names.
 */
export async function pruneSharedHelpers(
  opts: { unusedDays?: number; now?: number; dryRun?: boolean; cacheRoot?: string } = {}
): Promise<Array<{ name: string; dir: string }>> {
  const root = opts.cacheRoot ? path.join(opts.cacheRoot, HELPERS_DIR) : helpersRoot();
  const now = opts.now ?? Date.now();
  const maxAge = (opts.unusedDays ?? 14) * 24 * 60 * 60 * 1000;
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const lastUsed = (dir: string): number => {
    try {
      return Number(fs.readFileSync(path.join(dir, LAST_USED), "utf8")) || fs.statSync(dir).mtimeMs;
    } catch {
      try {
        return fs.statSync(dir).mtimeMs;
      } catch {
        return 0;
      }
    }
  };
  const byHelper = new Map<string, Array<{ name: string; dir: string; used: number }>>();
  const out: Array<{ name: string; dir: string }> = [];
  for (const name of names) {
    const dir = path.join(root, name);
    const leftover = name.match(/^(.*)\.(tmp|old)-(\d+)/);
    if (leftover) {
      // An interrupted build's temp dir: its pid is gone or it is a day old.
      const pid = Number(leftover[3]);
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (e) {
        alive = (e as NodeJS.ErrnoException).code === "EPERM";
      }
      if (!alive || now - lastUsed(dir) > 24 * 60 * 60 * 1000) out.push({ name, dir });
      continue;
    }
    if (name.endsWith(".lock")) continue;
    const m = name.match(/^(.*)-[0-9a-f]{16}$/);
    if (!m) continue;
    const list = byHelper.get(m[1]) ?? [];
    list.push({ name, dir, used: lastUsed(dir) });
    byHelper.set(m[1], list);
  }
  for (const list of byHelper.values()) {
    list.sort((a, b) => b.used - a.used);
    for (const b of list.slice(1)) {
      if (now - b.used < maxAge) continue;
      if (fs.existsSync(path.join(root, `${b.name}.lock`))) continue;
      out.push(b);
    }
  }
  if (!opts.dryRun) {
    for (const o of out) {
      try {
        fs.rmSync(o.dir, { recursive: true, force: true });
      } catch {
        /* e.g. a Windows lock on a dll a helper process still runs */
      }
    }
  }
  return out.map(({ name, dir }) => ({ name, dir }));
}

import { git, parseStatusZ } from "./util";

/**
 * CLI-only change selection. The extension's selection path
 * (Runner.changedFiles, save events) is pinned and must not change; everything
 * here is reached exclusively from cli.ts.
 */

export interface DiffEntry {
  /** Status letter(s) from `git diff --name-status`, e.g. "M", "A", "R100". */
  status: string;
  file: string;
  /** For renames/copies: the path the file came from. */
  origin?: string;
}

/**
 * Parse `git diff --name-status -z` output: NUL-separated records of
 * status, path — with rename/copy records carrying origin then destination.
 */
export function parseNameStatusZ(stdout: string): DiffEntry[] {
  const chunks = stdout.split("\0");
  const out: DiffEntry[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const status = chunks[i];
    if (!status) continue;
    if (status[0] === "R" || status[0] === "C") {
      const origin = chunks[++i];
      const file = chunks[++i];
      if (file) out.push({ status, file, origin });
    } else {
      const file = chunks[++i];
      if (file) out.push({ status, file });
    }
  }
  return out;
}

/**
 * Auto-detect the diff base for "what did this branch change":
 * the branch's upstream, else origin/HEAD, else probe origin/main and
 * origin/master (origin/HEAD only exists after a clone or an explicit
 * `git remote set-head`, so locally-inited repos need the probe).
 */
export async function detectBase(repoRoot: string): Promise<string | undefined> {
  const upstream = await git(repoRoot, [
    "rev-parse",
    "--abbrev-ref",
    "--symbolic-full-name",
    "@{upstream}",
  ]);
  if (upstream.code === 0 && upstream.stdout.trim()) return upstream.stdout.trim();
  const originHead = await git(repoRoot, ["rev-parse", "--abbrev-ref", "origin/HEAD"]);
  if (originHead.code === 0) {
    const ref = originHead.stdout.trim();
    if (ref && ref !== "origin/HEAD") return ref;
  }
  for (const ref of ["origin/main", "origin/master"]) {
    const probe = await git(repoRoot, ["rev-parse", "--verify", "--quiet", ref]);
    if (probe.code === 0) return ref;
  }
  return undefined;
}

/**
 * Files the branch's commits changed: `base...HEAD` (three-dot — the diff of
 * merge-base(base, HEAD) against HEAD, so drift committed on base is excluded).
 * Rename origins are included: the old path's tests are still affected.
 * A failing diff (no merge base, unborn HEAD) degrades to an empty list;
 * committedDiff reports the failure instead.
 */
export async function committedDiffFiles(repoRoot: string, base: string): Promise<string[]> {
  return (await committedDiff(repoRoot, base)).files;
}

/** committedDiffFiles plus git's error when the diff could not be computed. */
export async function committedDiff(
  repoRoot: string,
  base: string
): Promise<{ files: string[]; error?: string }> {
  const res = await git(repoRoot, ["diff", "--name-status", "-z", `${base}...HEAD`]);
  if (res.code !== 0) {
    const why = (res.stderr || res.stdout).trim().split(/\r?\n/)[0] || `exit ${res.code}`;
    return { files: [], error: why };
  }
  const files: string[] = [];
  for (const e of parseNameStatusZ(res.stdout)) {
    files.push(e.file);
    if (e.origin) files.push(e.origin);
  }
  return { files };
}

export interface CliSelection {
  /** Explicit base ref; overrides auto-detection. */
  base?: string;
  /** Index only — the tight pre-commit mode; skips base auto-detection. */
  staged?: boolean;
}

export interface CliChangeSet {
  /** Repo-relative changed files. */
  files: string[];
  /** The base the committed part was diffed against, if any. */
  base?: string;
  baseSource: "explicit" | "auto" | "none";
  /**
   * Set when a base was known but `base...HEAD` failed (shallow clone without
   * the merge base, unrelated histories). The committed part is then unknown
   * and `files` holds only the uncommitted part.
   */
  error?: string;
}

/** cliChangeSet's file list alone (a failed base diff contributes nothing). */
export async function cliChangedFiles(repoRoot: string, opts: CliSelection): Promise<string[]> {
  return (await cliChangeSet(repoRoot, opts)).files;
}

/**
 * The CLI changed-set (repo-relative paths):
 *   --staged            index only
 *   --base <ref>        ref...HEAD ∪ dirty tree (∪ index only, with --staged)
 *   (default)           auto-detected base...HEAD ∪ dirty tree
 * No resolvable base (no remote, detached HEAD without an upstream) and a
 * branch not ahead of its base collapse to the dirty tree, i.e.
 * Runner.changedFiles()'s default. A base that resolves but cannot be diffed
 * is reported in `error`, never silently dropped.
 */
export async function cliChangeSet(repoRoot: string, opts: CliSelection): Promise<CliChangeSet> {
  const files = new Set<string>();
  const base = opts.base ?? (opts.staged ? undefined : await detectBase(repoRoot));
  const baseSource = opts.base ? "explicit" : base ? "auto" : "none";
  let error: string | undefined;
  if (base) {
    // An unborn HEAD has no committed work to diff: nothing is missing.
    const head = await git(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (head.code === 0) {
      const diff = await committedDiff(repoRoot, base);
      for (const f of diff.files) files.add(f);
      if (diff.error) error = `cannot diff ${base}...HEAD: ${diff.error}`;
    }
  }
  if (opts.staged) {
    const res = await git(repoRoot, ["diff", "--name-status", "-z", "--cached"]);
    for (const e of parseNameStatusZ(res.stdout)) {
      files.add(e.file);
      if (e.origin) files.add(e.origin);
    }
  } else {
    const res = await git(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all"]);
    for (const e of parseStatusZ(res.stdout)) {
      files.add(e.file);
      if (e.origin) files.add(e.origin);
    }
  }
  return { files: [...files], base, baseSource, error };
}

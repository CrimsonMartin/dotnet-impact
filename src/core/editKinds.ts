import * as fs from "fs";
import * as path from "path";
import {
  BUILD_SETTINGS_NAMES,
  CODE_EXTENSIONS,
  IGNORED_DIRS,
  inputClassUnder,
  isBuildSettingsFile,
  isCodeName,
  isNonInputName,
  SOLUTION_EXTENSIONS,
} from "./inputs";
import { matchesItem } from "./items";
import { buildProjectGraph, ITEM_INDEX_FILE, ItemIndex, itemIndexOf } from "./projects";
import { cacheDirFor, cacheRoot } from "./util";

export { BUILD_SETTINGS_NAMES, CODE_EXTENSIONS, isBuildSettingsFile, SOLUTION_EXTENSIONS };

/**
 * Which edited files can change test outcomes: the one decision
 * (editTarget / shouldRunFor) every per-edit entry point shares: the
 * Claude Code hook (cliHook.ts), the pi extension (piImpact.ts) and the
 * VS Code extension's save handler, file watcher and startup check
 * (extension.ts, externalWatch.ts). It rests on the same file-name rule
 * (inputs.ts inputClass) and project items (projects.ts projectsForInput)
 * as the runner's project-level fallback and the freshness stamps, so the
 * entry points never start a run the runner would answer with nothing, and
 * never skip a file the runner would select. Kept free of `vscode`, so the
 * CLI loads it and the hook decides in microseconds when the file's name
 * and place settle it.
 */

/** Every extension that counts as code (C#, MSBuild, solution files); any other file counts as content. */
export const EDIT_EXTENSIONS = [...CODE_EXTENSIONS, ...SOLUTION_EXTENSIONS];

/**
 * The editor's file watcher glob: every file. Project inputs have any
 * extension (a test reads a .txt, .pdf, .png copied to its output); the
 * decision (shouldRunFor) drops build output, dot directories and
 * non-inputs.
 */
export const EDIT_WATCH_GLOB = "**/*";

export type EditKind = "code" | "content";

/**
 * Whether an edited file's name and place can make it a test input, and if
 * so, which kind: "code" (C#, MSBuild, solution, build settings) or
 * "content" (any other file: relevant inside a .NET project, or where a
 * project's item takes it in; see editTarget). `root`, when known, is the
 * repository root: below it, files under build output, package and VCS
 * folders never count; directories above it do not count, so a checkout
 * under e.g. `~/.local`, `~/bin` or `.claude/worktrees` is not mistaken for
 * a dot or build-output directory. Without a root only the name counts.
 */
export function editKind(file: string, root?: string): EditKind | undefined {
  if (path.basename(file) === "") return undefined;
  if (root && inputClassUnder(root, file) === "never") return undefined;
  return isCodeName(file) ? "code" : "content";
}

export interface EditFilterDeps {
  /** The git work tree of a file (default findRepoRoot). */
  repoRootOf?: (file: string) => string | undefined;
  /** Code (C#, MSBuild, solution files): under a project or solution file (default underDotnetProject). */
  underProject?: (file: string, root: string) => boolean;
  /** Project content: under a project file (default inDotnetProject). */
  inProject?: (file: string, root: string) => boolean;
  /**
   * Shared MSBuild inputs (build settings files, .props/.targets): a project
   * or solution sits at or below the directory they apply to (default
   * dotnetBelow: the file's directory for a build settings file, the
   * repository root for other MSBuild files).
   */
  projectBelow?: (file: string, root: string) => boolean;
  /**
   * The repository's project item patterns (default loadItemIndex: the
   * index the last run wrote, else a scan of the project files).
   */
  itemIndex?: (root: string) => ItemIndex;
  /** impact's cache root, whose shadow worktrees are never edits (default util.cacheRoot). */
  cacheRoot?: () => string;
}

/** Where an edit that should start a run belongs: its repository, and its kind. */
export interface EditTarget {
  root: string;
  kind: EditKind;
}

/**
 * Whether an edit to `file` (absolute) should start a run, and in which
 * repository: the one decision of every per-edit entry point (the agent
 * hooks; the editor's saves, file watcher and startup check). The file must
 * be inside a git repository, not in impact's cache (shadow worktrees, git
 * work trees of their own), and not under build output, package or VCS
 * folders (inputs.ts IGNORED_DIRS). Then:
 *
 * - code (C#, MSBuild, solution files) counts under a project or solution
 *   file; build settings files and .props/.targets also where a project or
 *   solution sits at or below them;
 * - any other file counts under a project file (the runner's ownership
 *   rule: any extension), unless its name is a non-input (documentation,
 *   dot files, editor leftovers, the JavaScript toolchain's json) or it is
 *   in a dot directory;
 * - any file also counts when a project's item takes it in (a link or glob
 *   from another directory, an explicitly named README.md), as the runner
 *   sees it (projects.ts projectsForInput, through the item index).
 *
 * Anything else would come back nothing-affected or not-verified, or, in a
 * checkout without an impact map, put the no-map note on every such edit.
 * Cheap: the name decides first, then a few stats and readdirs, and the
 * item index only for files no project directory holds.
 */
export function editTarget(file: string, deps: EditFilterDeps = {}): EditTarget | undefined {
  if (editKind(file) === undefined) return undefined;
  const root = (deps.repoRootOf ?? findRepoRoot)(file);
  if (!root || !isInside(file, root)) return undefined;
  if (isInside(file, (deps.cacheRoot ?? cacheRoot)())) return undefined;
  const kind = editKind(file, root);
  if (!kind) return undefined;
  // Documentation names are non-inputs at a project or repository root only (projectsForInput).
  const dir = path.dirname(path.resolve(file));
  const docsHere =
    isNonInputName(file, true) === isNonInputName(file, false) ||
    dir === path.resolve(root) ||
    projectDirOrGone(dir);
  const cls = inputClassUnder(root, file, docsHere);
  const listed = () => itemsTakeIn(file, root, cls === "input", deps);
  const ok =
    kind === "code"
      ? (deps.underProject ?? underDotnetProject)(file, root) ||
        (isSharedMsbuildName(file) && (deps.projectBelow ?? dotnetBelow)(file, root)) ||
        listed()
      : (cls === "input" && (deps.inProject ?? inDotnetProject)(file, root)) || listed();
  return ok ? { root, kind } : undefined;
}

/**
 * Whether some project item takes `file` in: a resolved pattern matching
 * it, or, for a file whose name and place make it an input, an unresolved
 * one (which may match anything). The runner's rule (projectsForInput).
 */
function itemsTakeIn(file: string, root: string, ordinary: boolean, deps: EditFilterDeps): boolean {
  const index = (deps.itemIndex ?? loadItemIndex)(root);
  return index.patterns.some((p) => (p.resolved || ordinary) && matchesItem(p, file));
}

/**
 * The item index of a repository: what the last run wrote to its cache
 * (projects.ts writeItemIndex, refreshed with every project scan), else a
 * scan of its project files now (a checkout no run has seen yet).
 */
export function loadItemIndex(root: string): ItemIndex {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(cacheDirFor(root), ITEM_INDEX_FILE), "utf8")) as ItemIndex;
    if (parsed && parsed.v === 1 && Array.isArray(parsed.patterns)) return parsed;
  } catch {
    /* no run has written one: scan */
  }
  return itemIndexOf(buildProjectGraph(root));
}

/**
 * Whether `dir` holds a project file, or cannot be read (a directory gone
 * with the file: no fixture left to protect, so documentation rules apply).
 */
function projectDirOrGone(dir: string): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return true;
  }
  return names.some((n) => /\.csproj$/i.test(n));
}

/** Build settings files and .props/.targets: MSBuild inputs that can apply to projects elsewhere in the tree. */
function isSharedMsbuildName(file: string): boolean {
  return isBuildSettingsFile(file) || /\.(props|targets)$/i.test(file);
}

/** Whether an edit to `file` should start a run (editTarget). */
export function shouldRunFor(file: string, deps: EditFilterDeps = {}): boolean {
  return editTarget(file, deps) !== undefined;
}

/** How long cachedEditFilterDeps reuses a repository's item index. */
const INDEX_TTL_MS = 5000;

/**
 * `deps` with its file system lookups memoized per directory, for callers
 * that judge many files (a watcher burst, an agent session). Every lookup
 * depends only on the file's directory (and the root); an entry older than
 * `ttlMs` is looked up again, so a project file created meanwhile is seen.
 * The item index is memoized per repository for at most INDEX_TTL_MS, so a
 * link added to a project file in a long session is seen.
 */
export function cachedEditFilterDeps(
  deps: EditFilterDeps = {},
  ttlMs = Infinity,
  now: () => number = Date.now
): EditFilterDeps {
  function memo<R>(fn: (file: string, root: string) => R): (file: string, root: string) => R {
    const cache = new Map<string, { at: number; value: R }>();
    return (file, root) => {
      const key = `${root}\0${path.dirname(path.resolve(file))}`;
      const t = now();
      const hit = cache.get(key);
      if (hit && t - hit.at < ttlMs) return hit.value;
      const value = fn(file, root);
      if (cache.size >= 4096) cache.clear();
      cache.set(key, { at: t, value });
      return value;
    };
  }
  const rootOf = memo((file) => (deps.repoRootOf ?? findRepoRoot)(file));
  const indexes = new Map<string, { at: number; value: ItemIndex }>();
  const index = (root: string): ItemIndex => {
    const t = now();
    const hit = indexes.get(root);
    if (hit && t - hit.at < Math.min(ttlMs, INDEX_TTL_MS)) return hit.value;
    const value = (deps.itemIndex ?? loadItemIndex)(root);
    indexes.set(root, { at: t, value });
    return value;
  };
  return {
    repoRootOf: (file) => rootOf(file, ""),
    underProject: memo(deps.underProject ?? underDotnetProject),
    inProject: memo(deps.inProject ?? inDotnetProject),
    projectBelow: memo(deps.projectBelow ?? dotnetBelow),
    itemIndex: index,
    cacheRoot: deps.cacheRoot,
  };
}

/** The git work tree containing `file` (a `.git` dir or worktree file), without spawning git. */
export function findRepoRoot(file: string, exists: (p: string) => boolean = fs.existsSync): string | undefined {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (exists(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function underAncestorWith(
  file: string,
  root: string,
  match: RegExp,
  readdir: (dir: string) => string[]
): boolean {
  let dir = path.dirname(path.resolve(file));
  const top = path.resolve(root);
  if (!isInside(dir, top)) return false;
  for (;;) {
    if (readdir(dir).some((n) => match.test(n))) return true;
    if (dir === top) return false;
    const parent = path.dirname(dir);
    if (parent === dir || !isInside(parent, top)) return false;
    dir = parent;
  }
}

const PROJECT_OR_SOLUTION = /\.(csproj|fsproj|vbproj|sln|slnx)$/i;
const PROJECT_ONLY = /\.(csproj|fsproj|vbproj)$/i;

/**
 * Whether `file` sits under a .NET project or solution of `root`: some
 * directory from the file's up to the repo root holds a project or solution
 * file. A handful of readdirs, cached by the caller per directory.
 */
export function underDotnetProject(file: string, root: string, readdir: (dir: string) => string[] = safeReaddir): boolean {
  return underAncestorWith(file, root, PROJECT_OR_SOLUTION, readdir);
}

/**
 * Whether `file` belongs to a .NET project: some directory from the file's
 * up to the repo root holds a project file (a solution does not count). The
 * runner's own guard for content files (projectForFile in runner.ts), so a
 * content edit outside every project is dropped before a run is spawned.
 */
export function inDotnetProject(file: string, root: string, readdir: (dir: string) => string[] = safeReaddir): boolean {
  return underAncestorWith(file, root, PROJECT_ONLY, readdir);
}

/**
 * Whether a .NET project or solution sits at or below the directory a shared
 * MSBuild input applies to (the file's own directory for a build settings
 * file such as a global.json next to `src/`, the repository root for other
 * .props/.targets files, which a project anywhere may import). Looks at most
 * `depth` directory levels down, skipping build output, package and dot
 * directories: a few readdirs, cached by the caller per directory.
 */
export function dotnetBelow(
  file: string,
  root: string,
  readdir: (dir: string) => string[] = safeReaddir,
  depth = 3
): boolean {
  const start = isBuildSettingsFile(file) ? path.dirname(path.resolve(file)) : path.resolve(root);
  const walk = (dir: string, left: number): boolean => {
    const names = readdir(dir);
    if (names.some((n) => PROJECT_OR_SOLUTION.test(n))) return true;
    if (left === 0) return false;
    for (const n of names) {
      if (n.startsWith(".") || IGNORED_DIRS.has(n.toLowerCase()) || path.extname(n) !== "") continue;
      if (walk(path.join(dir, n), left - 1)) return true;
    }
    return false;
  };
  return walk(start, depth);
}

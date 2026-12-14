import * as fs from "fs";
import * as path from "path";
import { BUILD_SETTINGS_NAMES, isBuildSettingsFile } from "./projects";
import { cacheRoot } from "./util";

export { BUILD_SETTINGS_NAMES, isBuildSettingsFile };

/**
 * Which edited files can change test outcomes: the one list the runner's
 * project-level fallback (runner.ts) uses, and the one decision
 * (editTarget / shouldRunFor) every per-edit entry point shares: the
 * Claude Code hook (cliHook.ts), the pi extension (piImpact.ts) and the
 * VS Code extension's save handler, file watcher and startup check
 * (extension.ts, externalWatch.ts). Kept free of heavy imports and of
 * `vscode`, so the CLI loads it and the hook decides in microseconds.
 */

/** C# sources and MSBuild files: worth a run when edited under a .NET project or solution. */
export const CODE_EXTENSIONS = [".cs", ".csproj", ".props", ".targets"];
/** Solution files: not inputs of the runner's fallback, but an edit to one is worth a run. */
export const SOLUTION_EXTENSIONS = [".sln", ".slnx"];
/**
 * Project content (views, resources, config, data files): the runner runs a
 * project's dependent tests in full when one changes inside that project and
 * ignores it anywhere else.
 */
export const CONTENT_EXTENSIONS = [".razor", ".cshtml", ".resx", ".config", ".json", ".xml"];

/** Every extension whose edit an entry point hands to a run. */
export const EDIT_EXTENSIONS = [...CODE_EXTENSIONS, ...SOLUTION_EXTENSIONS, ...CONTENT_EXTENSIONS];

/**
 * Build settings files (projects.ts BUILD_SETTINGS_NAMES: Directory.Build.props/
 * .targets/.rsp, Directory.Packages.props, global.json, nuget.config,
 * .editorconfig, .globalconfig) count as code wherever a .NET project sits at
 * or below them: MSBuild, the SDK and NuGet read them from every directory
 * above a project, and the runner rebuilds and runs every project they apply to.
 */
const BUILD_SETTINGS_EXTENSIONS = [
  ...new Set(BUILD_SETTINGS_NAMES.map((n) => n.slice(n.lastIndexOf(".")).toLowerCase())),
].filter((e) => !EDIT_EXTENSIONS.includes(e));

/**
 * The editor's file watcher glob: every extension the decision can accept
 * (shouldRunFor filters the rest), plus the extensions of the build settings
 * names (`*.editorconfig` matches `.editorconfig`).
 */
export const EDIT_WATCH_GLOB = `**/*.{${[...EDIT_EXTENSIONS, ...BUILD_SETTINGS_EXTENSIONS].map((e) => e.slice(1)).join(",")}}`;

/** Unmapped changed files that justify project-level fallback runs (runner.ts). */
export const FALLBACK_FILE_RE = new RegExp(
  `\\.(${[...CODE_EXTENSIONS, ...CONTENT_EXTENSIONS].map((e) => e.slice(1)).join("|")})$`,
  "i"
);

/**
 * Directories whose files are never test inputs: build output, VCS, package
 * caches, Visual Studio state, impact's own folder. The segments the shadow
 * overlay never copies (worktree.ts OVERLAY_SKIP_SEGMENTS), so an edit
 * there could not reach a run anyway.
 */
const IGNORED_DIRS = new Set(["bin", "obj", "node_modules", ".git", ".vs", ".impact", "packages"]);
/** JSON files of the JavaScript toolchain that sit in .NET project folders (SPA front ends). */
const IGNORED_NAMES = /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|jsconfig\.json|tsconfig(\..+)?\.json)$/i;

export type EditKind = "code" | "content";

/**
 * Whether an edited file's name and place make it a test input, and if so,
 * which kind: "code" (C#, MSBuild, solution) or "content" (only relevant
 * inside a .NET project; see inDotnetProject). `root`, when known, is the
 * repository root: directories above it do not count, so a checkout under
 * e.g. `~/.local`, `~/bin` or `.claude/worktrees` is not mistaken for a dot
 * or build-output directory. Without a root only the name counts. The full
 * decision, with the repository and project checks, is editTarget.
 */
export function editKind(file: string, root?: string): EditKind | undefined {
  const ext = path.extname(file).toLowerCase();
  const kind: EditKind | undefined =
    isBuildSettingsFile(file) || CODE_EXTENSIONS.includes(ext) || SOLUTION_EXTENSIONS.includes(ext)
      ? "code"
      : CONTENT_EXTENSIONS.includes(ext)
        ? "content"
        : undefined;
  if (!kind) return undefined;
  if (IGNORED_NAMES.test(path.basename(file))) return undefined;
  // Directories are only judged below a known repository root.
  if (!root) return kind;
  const dirs = path.relative(root, file).split(/[\\/]+/).slice(0, -1);
  for (const d of dirs) {
    const s = d.toLowerCase();
    if (IGNORED_DIRS.has(s)) return undefined;
    // Tool settings (.claude, .vscode, .github, .config, ...) are not
    // project content. Code keeps its old rule: only build output and
    // package folders drop it.
    if (kind === "content" && s.startsWith(".") && s !== "..") return undefined;
  }
  return kind;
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
 * hooks; the editor's saves, file watcher and startup check). A file counts
 * when its kind does (editKind, judged below its git work tree: no build
 * output or package folders, no JavaScript toolchain json, no content in
 * dot directories), it is inside a git repository, and it sits under a
 * .NET project: code (C#, MSBuild, solution files) under a project or
 * solution file, content (json, xml, config, resx, razor, cshtml) under a
 * project file, the runner's own rule for content. Anything else would come
 * back nothing-affected or not-verified, or, in a checkout without an
 * impact map, put the no-map note on every such edit. Files in impact's
 * cache (shadow worktrees, git work trees of their own) never count. Cheap:
 * the name decides first, then a few stats and readdirs.
 */
export function editTarget(file: string, deps: EditFilterDeps = {}): EditTarget | undefined {
  if (editKind(file) === undefined) return undefined;
  const root = (deps.repoRootOf ?? findRepoRoot)(file);
  if (!root || !isInside(file, root)) return undefined;
  if (isInside(file, (deps.cacheRoot ?? cacheRoot)())) return undefined;
  const kind = editKind(file, root);
  if (!kind) return undefined;
  const ok =
    kind === "code"
      ? (deps.underProject ?? underDotnetProject)(file, root) ||
        (isSharedMsbuildName(file) && (deps.projectBelow ?? dotnetBelow)(file, root))
      : (deps.inProject ?? inDotnetProject)(file, root);
  return ok ? { root, kind } : undefined;
}

/** Build settings files and .props/.targets: MSBuild inputs that can apply to projects elsewhere in the tree. */
function isSharedMsbuildName(file: string): boolean {
  return isBuildSettingsFile(file) || /\.(props|targets)$/i.test(file);
}

/** Whether an edit to `file` should start a run (editTarget). */
export function shouldRunFor(file: string, deps: EditFilterDeps = {}): boolean {
  return editTarget(file, deps) !== undefined;
}

/**
 * `deps` with its file system lookups memoized per directory, for callers
 * that judge many files (a watcher burst, an agent session). Every lookup
 * depends only on the file's directory (and the root); an entry older than
 * `ttlMs` is looked up again, so a project file created meanwhile is seen.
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
  return {
    repoRootOf: (file) => rootOf(file, ""),
    underProject: memo(deps.underProject ?? underDotnetProject),
    inProject: memo(deps.inProject ?? inDotnetProject),
    projectBelow: memo(deps.projectBelow ?? dotnetBelow),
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

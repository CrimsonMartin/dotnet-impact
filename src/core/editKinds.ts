import * as fs from "fs";
import * as path from "path";

/**
 * Which edited files can change test outcomes: the one list the runner's
 * project-level fallback (runner.ts) and the per-edit agent entry points
 * (the Claude Code hook, cliHook.ts; the pi extension, piImpact.ts) share.
 * Kept free of heavy imports so the hook can decide in microseconds.
 */

/** C# sources and MSBuild files: always worth a run when edited inside a repository. */
export const CODE_EXTENSIONS = [".cs", ".csproj", ".props", ".targets"];
/** Solution files: not inputs of the runner's fallback, but an edit to one is worth a run. */
export const SOLUTION_EXTENSIONS = [".sln", ".slnx"];
/**
 * Project content (views, resources, config, data files): the runner runs a
 * project's dependent tests in full when one changes inside that project and
 * ignores it anywhere else.
 */
export const CONTENT_EXTENSIONS = [".razor", ".cshtml", ".resx", ".config", ".json", ".xml"];

/** Every extension whose edit an agent entry point hands to `impact run`. */
export const EDIT_EXTENSIONS = [...CODE_EXTENSIONS, ...SOLUTION_EXTENSIONS, ...CONTENT_EXTENSIONS];

/** Unmapped changed files that justify project-level fallback runs (runner.ts). */
export const FALLBACK_FILE_RE = new RegExp(
  `\\.(${[...CODE_EXTENSIONS, ...CONTENT_EXTENSIONS].map((e) => e.slice(1)).join("|")})$`,
  "i"
);

/** Directories whose files are never test inputs: build output, VCS, package caches. */
const IGNORED_DIRS = new Set(["bin", "obj", "node_modules", ".git"]);
/** JSON files of the JavaScript toolchain that sit in .NET project folders (SPA front ends). */
const IGNORED_NAMES = /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|jsconfig\.json|tsconfig(\..+)?\.json)$/i;

export type EditKind = "code" | "content";

/**
 * Whether an edited file is one an agent entry point should run tests for,
 * and if so, which kind: "code" (C#, MSBuild, solution) or "content" (only
 * relevant inside a .NET project; see inDotnetProject). `root`, when known,
 * is the repository root: directories above it do not count, so a checkout
 * under e.g. `~/.local`, `~/bin` or `.claude/worktrees` is not mistaken for
 * a dot or build-output directory. Without a root only the name counts.
 */
export function editKind(file: string, root?: string): EditKind | undefined {
  const ext = path.extname(file).toLowerCase();
  const kind: EditKind | undefined =
    CODE_EXTENSIONS.includes(ext) || SOLUTION_EXTENSIONS.includes(ext)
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

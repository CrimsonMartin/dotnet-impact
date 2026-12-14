import * as path from "path";

/**
 * Which files can be inputs of a .NET project, by name and place: the one
 * rule behind the edit filter every per-edit entry point shares
 * (editKinds.ts editTarget), the runner's project-level fallback
 * (projects.ts projectsForInput) and the freshness stamps and fingerprints
 * (projects.ts sourceStamp/sourceFingerprints). Kept free of heavy imports:
 * the Claude Code hook loads it on every edit.
 *
 * Any extension counts: a project's tests can read any file it copies to
 * the output directory, embeds, or that sits in its source tree. Only build
 * output, package and VCS folders, files in dot directories, and names that
 * are obviously not inputs (documentation, VCS and editor files, the
 * JavaScript toolchain's json) are left out, and those only until a
 * project's own item names them (projects.ts ProjectInfo.items).
 */

/** C# sources and MSBuild files: worth a run when edited under a .NET project or solution. */
export const CODE_EXTENSIONS = [".cs", ".csproj", ".props", ".targets"];
/** Solution files: not inputs of the runner's fallback, but an edit to one is worth a run. */
export const SOLUTION_EXTENSIONS = [".sln", ".slnx"];

/**
 * Files MSBuild, the SDK or NuGet pick up by name from a project's directory
 * or any directory above it, without a project importing them:
 * Directory.Build.props/.targets (imported by Microsoft.Common.props/
 * .targets), Directory.Build.rsp (msbuild switches), Directory.Packages.props
 * (central package versions), global.json (SDK and MSBuild SDK versions, test
 * runner), nuget.config (package sources), .editorconfig/.globalconfig
 * (analyzer options and severities: an error severity fails the build).
 */
export const BUILD_SETTINGS_NAMES = [
  "Directory.Build.props",
  "Directory.Build.targets",
  "Directory.Build.rsp",
  "Directory.Packages.props",
  "global.json",
  "nuget.config",
  ".editorconfig",
  ".globalconfig",
];
const BUILD_SETTINGS_LOWER = new Set(BUILD_SETTINGS_NAMES.map((n) => n.toLowerCase()));

/** Whether a file (path or name) is a build settings file (BUILD_SETTINGS_NAMES, any case). */
export function isBuildSettingsFile(file: string): boolean {
  return BUILD_SETTINGS_LOWER.has(path.basename(file).toLowerCase());
}

/**
 * Directories whose files are never inputs: build output, VCS, package
 * caches, Visual Studio state, impact's own folder. The project scan, the
 * stamps and the shadow overlay (worktree.ts OVERLAY_SKIP_SEGMENTS) skip
 * the same segments, so an edit there could not reach a run anyway. Not
 * even a project's item overrides this.
 */
export const IGNORED_DIRS = new Set(["bin", "obj", "node_modules", ".git", ".vs", ".impact", "packages"]);

/** JSON files of the JavaScript toolchain that sit in .NET project folders (SPA front ends). */
const JS_TOOLCHAIN_NAMES = /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|jsconfig\.json|tsconfig(\..+)?\.json)$/i;
/** Documentation at a project or repository root. */
const DOC_NAMES =
  /^(readme|license|licence|changelog|changes|history|contributing|contributors|authors|notice|third[-_]?party[-_]?notices|copying|security|code_of_conduct|codeowners)(\.(md|markdown|txt|rst|adoc))?$/i;
/** Editor swap and backup files, merge leftovers, OS folder metadata. */
const JUNK_NAMES = /(~|\.swp|\.swo|\.swx|\.tmp|\.bak|\.orig|\.rej)$|^#.*#$|^\.#|^(thumbs\.db|desktop\.ini)$/i;

/** C#, MSBuild, solution or build settings file: the edit filter's "code" kind. */
export function isCodeName(file: string): boolean {
  const ext = path.extname(file).toLowerCase();
  return isBuildSettingsFile(file) || CODE_EXTENSIONS.includes(ext) || SOLUTION_EXTENSIONS.includes(ext);
}

/**
 * Names that are not inputs unless a project's item names them: dot files
 * other than the build settings files (.gitignore, .gitattributes, .gitkeep,
 * .DS_Store, tool rc files), editor and merge leftovers, the JavaScript
 * toolchain's json (package.json, tsconfig.json, ...), and, when `docsHere`
 * (the file sits at a project or repository root), documentation (README,
 * LICENSE, CHANGELOG, ...). A readme.md deeper down, in a Fixtures folder,
 * may well be test data.
 */
export function isNonInputName(file: string, docsHere = true): boolean {
  const name = path.basename(file);
  if (isBuildSettingsFile(name)) return false;
  return name.startsWith(".") || (docsHere && DOC_NAMES.test(name)) || JUNK_NAMES.test(name) || JS_TOOLCHAIN_NAMES.test(name);
}

/** Whether a directory name (one segment) holds build output, packages, VCS or impact state. */
export function isIgnoredDir(segment: string): boolean {
  return IGNORED_DIRS.has(segment.toLowerCase());
}

/**
 * How a file at `dirs` (its directory segments, relative to a repository
 * root or project directory) named `name` counts:
 *
 * - "never": under an ignored directory (IGNORED_DIRS);
 * - "input": code anywhere else; any other file outside dot directories
 *   whose name is not a non-input name (isNonInputName);
 * - "listed-only": a non-input name (documentation only when `docsHere`:
 *   by default, directly in the directory `dirs` are relative to, a project
 *   or repository root), or a non-code file in a dot directory
 *   (.vscode, .github, .config, ...): an input only where a project's item
 *   names it explicitly.
 */
export type InputClass = "never" | "input" | "listed-only";

export function inputClass(dirs: string[], name: string, docsHere: boolean = dirs.every((d) => d === "" || d === ".")): InputClass {
  let dotDir = false;
  for (const d of dirs) {
    if (d === "" || d === "." || d === "..") continue;
    if (isIgnoredDir(d)) return "never";
    if (d.startsWith(".")) dotDir = true;
  }
  if (isCodeName(name)) return "input";
  if (dotDir || isNonInputName(name, docsHere)) return "listed-only";
  return "input";
}

/** inputClass of `file` judged below `root` (directories above the root do not count). */
export function inputClassUnder(root: string, file: string, docsHere?: boolean): InputClass {
  const rel = path.relative(root, file);
  const parts = rel.split(/[\\/]+/);
  const dirs = parts.slice(0, -1);
  return inputClass(dirs, parts[parts.length - 1] ?? "", docsHere ?? dirs.length === 0);
}

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface ProjectInfo {
  /** Absolute path to the .csproj (within whichever tree it was scanned from). */
  csproj: string;
  /** Directory containing the csproj. */
  dir: string;
  name: string;
  /** Output assembly name (<AssemblyName> override, else project name). */
  assemblyName: string;
  references: string[]; // absolute csproj paths
  isTestProject: boolean;
  /**
   * Test project running through Microsoft.Testing.Platform instead of
   * VSTest (#23): no vstest hosting, no TRX logger, no --list-tests output —
   * the runner routes these through the MTP app's own surfaces.
   */
  /**
   * Runs on Microsoft.Testing.Platform (adapter-less xunit v3, MSTest.Sdk,
   * or explicit MTP properties). Optional so synthetic graphs in tests and
   * future constructors default to the VSTest pipeline.
   */
  usesMtpRunner?: boolean;
  /**
   * Files outside the project directory that MSBuild reads when it builds
   * this project (absolute, in the scanned tree): build settings files
   * (Directory.Build.props, global.json, ...) in the directories above it,
   * MSBuild files outside every project, and files its csproj imports by a
   * resolvable path. Part of the project's freshness stamp and fingerprints
   * (projectStamp, projectFingerprints), so an edit to one rebuilds the
   * project. See projectsUsingBuildFile for the rule.
   */
  buildInputs?: string[];
  /** Files the csproj imports (`<Import Project="..."/>`) by a resolvable path, absolute; existing or not. */
  imports?: string[];
}

export interface ProjectGraph {
  root: string;
  projects: Map<string, ProjectInfo>; // key: absolute csproj path (normalized)
  /** reverse edges: csproj -> projects that reference it */
  referencedBy: Map<string, Set<string>>;
  /**
   * Shared MSBuild inputs found by the scan (absolute): build settings files
   * anywhere, and .props/.targets files outside every project directory.
   */
  buildFiles?: string[];
  /** Resolved imports of shared MSBuild files: imported file (normalized) -> the file and its importers (absolute). */
  importedBy?: Map<string, { file: string; importers: string[] }>;
}

const SKIP_DIRS = new Set(["bin", "obj", "node_modules", ".git", ".vs", ".impact", "packages"]);

/**
 * A subdirectory with its own `.git` entry (a directory for a nested clone, a
 * file for a worktree or submodule) is a different repository: its csproj
 * copies are not this repo's projects, and the shadow worktree never contains
 * its files, so anything found there could never build or run. Claude Code
 * keeps worktrees at `.claude/worktrees/<name>/` inside the repo — scanning
 * them produced one duplicate, forever-childless Test Explorer project node
 * per worktree.
 */
function isNestedRepo(dir: string): boolean {
  return fs.existsSync(path.join(dir, ".git"));
}

function findCsprojFiles(root: string, buildFiles: string[] = []): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        const p = path.join(dir, e.name);
        if (!SKIP_DIRS.has(e.name.toLowerCase()) && !isNestedRepo(p)) walk(p);
      } else if (e.name.endsWith(".csproj")) {
        out.push(path.join(dir, e.name));
      } else if (isBuildSettingsFile(e.name) || MSBUILD_FILE_RE.test(e.name)) {
        buildFiles.push(path.join(dir, e.name));
      }
    }
  };
  walk(root);
  return out;
}

/**
 * Files MSBuild, the SDK or NuGet pick up by name from a project's directory
 * or any directory above it, without a project importing them:
 * Directory.Build.props/.targets (imported by Microsoft.Common.props/
 * .targets), Directory.Build.rsp (msbuild switches), Directory.Packages.props
 * (central package versions), global.json (SDK and MSBuild SDK versions, test
 * runner), nuget.config (package sources), .editorconfig/.globalconfig
 * (analyzer options and severities: an error severity fails the build). The
 * edit filter (editKinds.ts) uses this same list.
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

const MSBUILD_FILE_RE = /\.(props|targets)$/i;
const IMPORT_RE = /<Import\s[^>]*>/gi;
const IMPORT_PROJECT_RE = /\sProject\s*=\s*"([^"]+)"/i;

/**
 * The files `content` (an MSBuild file at `file`) imports by a path this scan
 * can resolve: relative, absolute, or under $(MSBuildThisFileDirectory) (and
 * $(MSBuildProjectDirectory) when the file is the project). Imports through
 * other properties, SDKs or wildcards are not followed; the rule for files
 * outside every project (projectsUsingBuildFile) covers what they reach.
 */
export function resolvableImports(file: string, content: string, projectDir?: string): string[] {
  const out: string[] = [];
  const here = path.dirname(file);
  for (const m of content.matchAll(IMPORT_RE)) {
    const project = m[0].match(IMPORT_PROJECT_RE);
    // An SDK import resolves inside the SDK, not next to this file.
    if (!project || /\sSdk\s*=/i.test(m[0])) continue;
    let p = project[1].trim();
    p = p.replace(/\$\(MSBuildThisFileDirectory\)/gi, here + path.sep);
    if (projectDir) p = p.replace(/\$\(MSBuildProjectDirectory\)/gi, projectDir + path.sep);
    if (p === "" || /[$%@*?]/.test(p)) continue;
    p = p.split("\\").join(path.sep).split("/").join(path.sep);
    out.push(path.resolve(here, p));
  }
  return out;
}

/** Property/package shapes that mark a csproj as MTP-native (no VSTest host). */
const MTP_PROPS_RE =
  /<(TestingPlatformDotnetTestSupport|UseMicrosoftTestingPlatformRunner|EnableMSTestRunner|EnableNUnitRunner|EnableAspireTestingPlatform)>\s*true\s*</i;
const MSTEST_SDK_RE = /Sdk\s*=\s*"MSTest\.Sdk[/"]/i;
const XUNIT_V3_RE = /PackageReference\s+Include\s*=\s*"xunit\.v3/i;
const VSTEST_ADAPTER_RE =
  /PackageReference\s+Include\s*=\s*"(xunit\.runner\.visualstudio|NUnit3TestAdapter|MSTest\.TestAdapter|Microsoft\.NET\.Test\.Sdk)"/i;

/**
 * True when the csproj runs its tests through Microsoft.Testing.Platform
 * INSTEAD of VSTest (#23). xunit.v3 with the VSTest adapter present stays on
 * the classic path (it hosts fine); without the adapter it is MTP-only.
 */
export function usesMtpRunner(csprojContent: string): boolean {
  if (MTP_PROPS_RE.test(csprojContent) || MSTEST_SDK_RE.test(csprojContent)) return true;
  return XUNIT_V3_RE.test(csprojContent) && !VSTEST_ADAPTER_RE.test(csprojContent);
}

const TEST_PACKAGE_RE =
  /PackageReference\s+Include\s*=\s*"(Microsoft\.NET\.Test\.Sdk|xunit[^"]*|NUnit[^"]*|MSTest[^"]*|Microsoft\.Testing\.Platform[^"]*)"/i;
const PROJECT_REF_RE = /ProjectReference\s+Include\s*=\s*"([^"]+)"/gi;

function norm(p: string): string {
  return path.resolve(p).toLowerCase();
}

export function buildProjectGraph(root: string): ProjectGraph {
  const projects = new Map<string, ProjectInfo>();
  const candidates: string[] = [];
  for (const csproj of findCsprojFiles(root, candidates)) {
    let content = "";
    try {
      content = fs.readFileSync(csproj, "utf8");
    } catch {
      continue;
    }
    const refs: string[] = [];
    for (const m of content.matchAll(PROJECT_REF_RE)) {
      const rel = m[1].split("\\").join(path.sep).split("/").join(path.sep);
      refs.push(path.resolve(path.dirname(csproj), rel));
    }
    const name = path.basename(csproj, ".csproj");
    const asmMatch = content.match(/<AssemblyName>([^<$]+)<\/AssemblyName>/i);
    projects.set(norm(csproj), {
      csproj,
      dir: path.dirname(csproj),
      name,
      assemblyName: asmMatch ? asmMatch[1].trim() : name,
      references: refs,
      isTestProject: TEST_PACKAGE_RE.test(content) || usesMtpRunner(content),
      usesMtpRunner: usesMtpRunner(content),
      imports: resolvableImports(csproj, content, path.dirname(csproj)),
    });
  }

  const referencedBy = new Map<string, Set<string>>();
  for (const [key, p] of projects) {
    for (const ref of p.references) {
      const rk = norm(ref);
      if (!referencedBy.has(rk)) referencedBy.set(rk, new Set());
      referencedBy.get(rk)!.add(key);
    }
  }
  const graph: ProjectGraph = { root, projects, referencedBy };
  attachBuildInputs(graph, candidates);
  return graph;
}

/**
 * Work out the shared MSBuild inputs of every project (ProjectInfo.buildInputs)
 * from the files the scan found: build settings files anywhere, .props/
 * .targets outside every project, plus what those and the csproj files import.
 */
function attachBuildInputs(graph: ProjectGraph, candidates: string[]): void {
  const buildFiles = candidates.filter((f) => isBuildSettingsFile(f) || !projectForFile(graph, f));
  graph.buildFiles = buildFiles;
  // Imports of the shared files themselves (a Directory.Build.props pulling
  // in build/common.props): the imported file applies wherever its importer does.
  const importedBy = new Map<string, { file: string; importers: string[] }>();
  for (const f of buildFiles) {
    if (!MSBUILD_FILE_RE.test(f)) continue;
    let content = "";
    try {
      content = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const imp of resolvableImports(f, content)) {
      const k = norm(imp);
      if (!importedBy.has(k)) importedBy.set(k, { file: imp, importers: [] });
      importedBy.get(k)!.importers.push(f);
    }
  }
  graph.importedBy = importedBy;

  const inputs = new Map<string, Map<string, string>>();
  for (const p of graph.projects.values()) inputs.set(norm(p.csproj), new Map());
  const add = (p: ProjectInfo, f: string) => {
    // Stamped files under the project's own directory are in its own walk already.
    if (isInside(f, p.dir) && STAMP_FILE_RE.test(path.basename(f))) return;
    inputs.get(norm(p.csproj))!.set(norm(f), f);
  };
  const seen = new Set<string>();
  for (const f of [...buildFiles, ...[...importedBy.values()].map((v) => v.file)]) {
    if (seen.has(norm(f))) continue;
    seen.add(norm(f));
    for (const p of projectsUsingBuildFile(graph, f) ?? []) add(p, f);
  }
  for (const p of graph.projects.values()) {
    for (const imp of p.imports ?? []) add(p, imp);
    p.buildInputs = [...inputs.get(norm(p.csproj))!.values()].sort();
  }
}

function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The projects an edit to `file` (absolute; existing or deleted) can change
 * the build of, when it is a shared MSBuild input; undefined for any other
 * file (the caller's ordinary ownership rule applies). Over-selects rather
 * than under-selects:
 *
 * - a build settings file (BUILD_SETTINGS_NAMES) applies to every project at
 *   or below its directory. MSBuild only imports the nearest Directory.Build.*
 *   file, but a nearer one often imports its parent, so the nearest-file rule
 *   is not used to narrow this down;
 * - a .props/.targets file outside every project directory applies to every
 *   project: Directory.Build.props, a csproj or an SDK may import it through
 *   a path this scan cannot resolve;
 * - a file a csproj imports by a resolvable path applies to that project, and
 *   one a shared MSBuild file imports applies wherever that file does.
 *
 * An empty list means a shared input that no project picks up (a global.json
 * in a docs folder).
 */
export function projectsUsingBuildFile(graph: ProjectGraph, file: string, depth = 0): ProjectInfo[] | undefined {
  const found = new Map<string, ProjectInfo>();
  let shared = false;
  if (isBuildSettingsFile(file)) {
    shared = true;
    const dir = path.dirname(file);
    for (const p of graph.projects.values()) if (isInside(p.dir, dir)) found.set(norm(p.csproj), p);
  } else if (MSBUILD_FILE_RE.test(file) && !projectForFile(graph, file)) {
    shared = true;
    for (const p of graph.projects.values()) found.set(norm(p.csproj), p);
  }
  const k = norm(file);
  for (const p of graph.projects.values()) {
    if ((p.imports ?? []).some((i) => norm(i) === k)) {
      shared = true;
      found.set(norm(p.csproj), p);
    }
  }
  if (depth < 8) {
    for (const importer of graph.importedBy?.get(k)?.importers ?? []) {
      const via = projectsUsingBuildFile(graph, importer, depth + 1);
      if (!via) continue;
      shared = true;
      for (const p of via) found.set(norm(p.csproj), p);
    }
  }
  return shared ? [...found.values()] : undefined;
}

/**
 * Why projects ran in full because shared MSBuild inputs changed (AffectedSet
 * buildFiles); undefined when none did. One sentence for logs and reports.
 */
export function buildFilesDetail(buildFiles: string[] | undefined): string | undefined {
  if (!buildFiles || buildFiles.length === 0) return undefined;
  const shown = buildFiles.slice(0, 3).join(", ") + (buildFiles.length > 3 ? `, +${buildFiles.length - 3} more` : "");
  return (
    `shared MSBuild/SDK settings changed (${shown}): ` +
    "every project they apply to was rebuilt and its dependent test projects ran in full"
  );
}

/** Test projects that are, or (transitively) reference, any of `starts`. */
export function dependentTestProjects(graph: ProjectGraph, starts: ProjectInfo[]): ProjectInfo[] {
  const seen = new Set<string>(starts.map((s) => norm(s.csproj)));
  const queue = [...seen];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const parent of graph.referencedBy.get(cur) ?? []) {
      if (!seen.has(parent)) {
        seen.add(parent);
        queue.push(parent);
      }
    }
  }
  return [...seen].map((k) => graph.projects.get(k)!).filter((p) => p && p.isTestProject);
}

/** Find the project whose directory contains the given file (nearest ancestor wins). */
export function projectForFile(graph: ProjectGraph, file: string): ProjectInfo | undefined {
  const f = norm(file);
  let best: ProjectInfo | undefined;
  for (const p of graph.projects.values()) {
    const d = norm(p.dir) + path.sep;
    if (f.startsWith(d) && (!best || p.dir.length > best.dir.length)) best = p;
  }
  return best;
}

/** All test projects that (transitively) reference the project containing `file`. */
export function affectedTestProjects(graph: ProjectGraph, file: string): ProjectInfo[] {
  const start = projectForFile(graph, file);
  if (!start) return [...graph.projects.values()].filter((p) => p.isTestProject);
  return dependentTestProjects(graph, [start]);
}

export function testProjects(graph: ProjectGraph): ProjectInfo[] {
  return [...graph.projects.values()].filter((p) => p.isTestProject);
}

/**
 * File types whose change can alter a build's output: code that compiles,
 * and content MSBuild may copy to the output directory (`None`/`Content`
 * with `CopyToOutputDirectory`) or embed. The freshness stamp is the
 * "does this project need rebuilding?" signal for the minimal build, the
 * build-skip shortcut, discovery caching, and the startup change digest —
 * so it must not be blind to content files. A fixture xml edited under a
 * `CopyToOutputDirectory` glob used to leave the stamp unchanged, the
 * project skipped its rebuild, and the test compared against the STALE
 * fixture in the build output while a direct `dotnet test` in the working
 * tree passed (#43). The list is intentionally a superset of the build-
 * relevant set in editKinds.ts (FALLBACK_FILE_RE): extra extensions cost a
 * cheap incremental no-op rebuild at worst, a missed one costs a red lie.
 * `.editorconfig`, `.globalconfig` and `.rsp` are build settings files
 * (BUILD_SETTINGS_NAMES) with no other extension to match.
 */
const STAMP_FILE_RE =
  /\.(cs|csproj|props|targets|razor|cshtml|resx|config|json|xml|xsl|xsd|txt|sql|tsql|csv|md|html|htm|yml|yaml|editorconfig|globalconfig|rsp)$/i;

/**
 * Freshness stamp for a project INCLUDING everything it transitively
 * references — unchanged stamp means a rebuild would be a no-op.
 */
export function transitiveSourceStamp(
  graph: ProjectGraph,
  csprojAbs: string,
  memo: Map<string, string> = new Map()
): string {
  const key = path.resolve(csprojAbs).toLowerCase();
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  memo.set(key, ""); // cycle guard
  const info = graph.projects.get(key);
  if (!info) return "";
  const parts = [sourceStamp(info.dir)];
  for (const ref of [...info.references].sort()) {
    parts.push(transitiveSourceStamp(graph, ref, memo));
  }
  const stamp = parts.join("+");
  memo.set(key, stamp);
  return stamp;
}

/**
 * Freshness stamp for a project directory: newest source/content mtime +
 * file count + a digest of the relative paths. Count catches deletions; the
 * path digest catches moves — dragging a file into a subfolder preserves both
 * its mtime and the count, and a stamp blind to paths kept serving the
 * pre-move FQNs from the discovery cache (#17). Discovery can be skipped
 * while the stamp holds. "Source" means STAMP_FILE_RE — code AND build
 * content, so fixture edits invalidate just like code edits (#43).
 */
/**
 * The newest source mtime encoded in a sourceStamp(). Unparseable stamps
 * report Infinity — "newer than anything" — so callers treating post-sync
 * stamps as unproven never record garbage as built.
 */
export function stampNewestMs(stamp: string): number {
  const newest = Number(stamp.split(":")[1]);
  return Number.isFinite(newest) ? newest : Infinity;
}

/**
 * Every source/content file under a project directory, repo-relative, paired
 * with a "mtime:size" fingerprint — the file-level counterpart to
 * sourceStamp(), for diffing a tree against how it looked in an earlier
 * session (#33). Walks exactly what sourceStamp() stamps, so build output
 * never registers — and content files count, so out-of-session fixture edits
 * are visible at startup just like code edits (#43).
 */
export function sourceFingerprints(
  root: string,
  dir: string,
  into: Map<string, string> = new Map(),
  extra: string[] = []
): Map<string, string> {
  for (const f of extra) {
    try {
      const s = fs.statSync(f);
      into.set(path.relative(root, f).split(path.sep).join("/"), `${Math.round(s.mtimeMs)}:${s.size}`);
    } catch {
      /* not there (an import of a file that does not exist): nothing to fingerprint */
    }
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return into;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name.toLowerCase()) && !isNestedRepo(p)) sourceFingerprints(root, p, into);
    } else if (STAMP_FILE_RE.test(e.name)) {
      try {
        const s = fs.statSync(p);
        into.set(path.relative(root, p).split(path.sep).join("/"), `${Math.round(s.mtimeMs)}:${s.size}`);
      } catch {
        /* vanished mid-walk (a build replacing outputs): skip */
      }
    }
  }
  return into;
}

/**
 * A project's freshness stamp: sourceStamp of its directory plus the shared
 * MSBuild inputs above or beside it (ProjectInfo.buildInputs), so an edit to
 * a Directory.Build.props next to the solution moves the stamp of every
 * project it applies to. `tree` maps a path of the scanned tree to the tree
 * being stamped (the shadow, a sibling checkout); default: the same tree.
 */
export function projectStamp(info: ProjectInfo, tree: (p: string) => string = (p) => p): string {
  return sourceStamp(tree(info.dir), (info.buildInputs ?? []).map(tree));
}

/** sourceFingerprints of a project directory plus its shared MSBuild inputs (see projectStamp). */
export function projectFingerprints(root: string, info: ProjectInfo, into: Map<string, string> = new Map()): Map<string, string> {
  return sourceFingerprints(root, info.dir, into, info.buildInputs ?? []);
}

export function sourceStamp(projectDir: string, extra: string[] = []): string {
  let newest = 0;
  const rels: string[] = [];
  for (const f of extra) {
    try {
      const m = fs.statSync(f).mtimeMs;
      if (m > newest) newest = m;
      rels.push(path.relative(projectDir, f).split(path.sep).join("/"));
    } catch {
      /* not there: absent from the digest, so creating it moves the stamp */
    }
  }
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        const p = path.join(dir, e.name);
        if (!SKIP_DIRS.has(e.name.toLowerCase()) && !isNestedRepo(p)) walk(p);
      } else if (STAMP_FILE_RE.test(e.name)) {
        const p = path.join(dir, e.name);
        rels.push(path.relative(projectDir, p).split(path.sep).join("/"));
        try {
          const m = fs.statSync(p).mtimeMs;
          if (m > newest) newest = m;
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(projectDir);
  const digest = crypto.createHash("sha1").update(rels.sort().join("\n")).digest("hex").slice(0, 12);
  return `${rels.length}:${Math.round(newest)}:${digest}`;
}

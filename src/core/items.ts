import * as fs from "fs";
import * as path from "path";
import { isIgnoredDir } from "./inputs";

/**
 * MSBuild items as files: a static reading of the `Include`/`Update`/
 * `Remove` items in a project file and the MSBuild files it imports, so the
 * runner knows which files outside a project's own directory the project
 * pulls in (`<None Include="..\Other\Data\**" CopyToOutputDirectory=.../>`,
 * `<Content Include="..\shared\x.json" Link="x.json"/>`) and which files the
 * project names explicitly (a README.md it copies to the output).
 *
 * Cheap by design (no MSBuild evaluation: `dotnet msbuild -getItem` costs
 * ~0.6 s per project), and conservative where it cannot be precise:
 *
 * - conditions are ignored: every item counts as if its condition held;
 * - properties are expanded from the PropertyGroups of the same files (every
 *   definition is a candidate value) and from the well-known ones
 *   ($(MSBuildThisFileDirectory), $(MSBuildProjectDirectory), $(ProjectDir),
 *   $(SolutionDir), ...). Configuration-like properties match any one path
 *   segment; build output, SDK and package locations match nothing (files
 *   there are never inputs). Any other property, property function or
 *   environment variable matches anything, so `$(Unknown)\data\*.txt`
 *   matches every `data/*.txt` in the repository and a bare `$(Unknown)`
 *   matches every file: an unresolvable pattern over-selects, never under-;
 * - `Exclude` and a later `Remove` of the same item type in the same file
 *   narrow an include only when fully resolved;
 * - item references (`@(Other)`) and metadata (`%(...)`) add nothing: the
 *   items they name are counted where they are declared;
 * - `Update` adds no item (it only changes existing ones), but it does name
 *   a file explicitly.
 *
 * `Link`/`LinkBase` say where a file lands in the output, not whether it is
 * an input; they are kept for reporting and for a later per-file narrowing.
 */

/** One `Include`/`Update` pattern of a project, resolved to absolute paths. */
export interface ItemPattern {
  /** Item type (None, Content, EmbeddedResource, Compile, ...). */
  type: string;
  op: "include" | "update";
  /** The pattern part as written. */
  raw: string;
  /** File that declares the item. */
  declaredIn: string;
  /** Matcher over absolute paths with `/` separators, case-insensitive (regex source). */
  re: string;
  /** No property in the pattern was left unknown (an unknown one matches anything). */
  resolved: boolean;
  /**
   * The literal directory (or file) every match lies under, when resolved:
   * where expandItemPattern walks.
   */
  base?: string;
  /** Resolved Exclude/Remove patterns that take files back out (regex sources). */
  excludes?: string[];
  link?: string;
  linkBase?: string;
}

/** Item types whose Include is not a file of the repository. */
const NON_FILE_ITEMS = new Set(
  [
    "PackageReference",
    "PackageVersion",
    "GlobalPackageReference",
    "PackageDownload",
    "ProjectReference",
    "FrameworkReference",
    "Reference",
    "COMReference",
    "Using",
    "InternalsVisibleTo",
    "AssemblyAttribute",
    "AssemblyMetadata",
    "Folder",
    "ProjectCapability",
    "SupportedPlatform",
    "TrimmerRootAssembly",
    "DotNetCliToolReference",
    "Service",
    "NuGetAuditSuppress",
    "RuntimeHostConfigurationOption",
    "FileWrites",
    "FileWritesShareable",
    "ProjectConfiguration",
    "BuildOutputInPackage",
    "Sdk",
  ].map((s) => s.toLowerCase())
);

/** Elements that are MSBuild structure, never items. */
const STRUCTURE = new Set(
  ["Project", "PropertyGroup", "ItemGroup", "ItemDefinitionGroup", "Target", "Import", "ImportGroup", "Choose", "When", "Otherwise", "UsingTask", "Output", "ProjectExtensions"].map(
    (s) => s.toLowerCase()
  )
);

/** Properties naming build output locations: what they point at is never an input. */
const OUTPUT_PROPS = new Set(
  [
    "OutDir",
    "OutputPath",
    "TargetDir",
    "TargetPath",
    "IntermediateOutputPath",
    "BaseOutputPath",
    "BaseIntermediateOutputPath",
    "MSBuildProjectExtensionsPath",
    "ProjectIntermediateOutputPath",
    "PublishDir",
    "PublishUrl",
    "PackageOutputPath",
    "DocumentationFile",
    "ProjectAssetsFile",
  ].map((s) => s.toLowerCase())
);
/** Properties naming the SDK, MSBuild or NuGet's package folders: outside the repository's sources. */
const TOOL_PROPS = new Set(
  [
    "MSBuildExtensionsPath",
    "MSBuildExtensionsPath32",
    "MSBuildExtensionsPath64",
    "MSBuildSDKsPath",
    "MSBuildToolsPath",
    "MSBuildBinPath",
    "MSBuildFrameworkToolsPath",
    "NetCoreRoot",
    "NetCoreTargetingPackRoot",
    "DOTNET_HOST_PATH",
    "NuGetPackageRoot",
    "NuGetPackageFolders",
    "RestorePackagesPath",
    "VSToolsPath",
    "MicrosoftNETBuildTasksDirectory",
  ].map((s) => s.toLowerCase())
);
/** Properties whose value is one path segment of unknown spelling (a configuration, a framework). */
const SEGMENT_PROPS = new Set(
  [
    "Configuration",
    "Platform",
    "PlatformName",
    "TargetFramework",
    "TargetFrameworks",
    "TargetFrameworkIdentifier",
    "TargetFrameworkVersion",
    "RuntimeIdentifier",
    "RuntimeIdentifiers",
    "Language",
    "Culture",
    "LangVersion",
    "AssemblyName",
    "RootNamespace",
    "TargetName",
    "TargetExt",
    "Version",
    "PackageVersion",
  ].map((s) => s.toLowerCase())
);

// Placeholders left in an expanded pattern (never in real paths).
const WILD = "\u0001"; // unknown: anything, separators included
const SEG = "\u0002"; // one path segment of any spelling
const NEVER = "\u0003"; // a location that holds no inputs

interface RawItem {
  type: string;
  op: "include" | "update" | "remove";
  value: string;
  exclude?: string;
  link?: string;
  linkBase?: string;
  file: string;
}

interface PropDef {
  value: string;
  /** Directory of the file that defines it (its $(MSBuildThisFileDirectory)). */
  dir: string;
}

/** Strip XML comments (items in them are not items). */
function uncomment(content: string): string {
  return content.replace(/<!--[\s\S]*?-->/g, "");
}

const ATTR_RE = /([A-Za-z_][\w.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function attrs(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(ATTR_RE)) out.set(m[1].toLowerCase(), m[2] ?? m[3] ?? "");
  return out;
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** MSBuild escapes (%3B, %24, ...) in item specs. */
function msbuildUnescape(s: string): string {
  return s.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

const TAG_RE = /<([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;

/** The items (Include/Update/Remove elements) of one MSBuild file, in document order. */
export function parseItems(file: string, content: string): RawItem[] {
  const text = uncomment(content);
  const out: RawItem[] = [];
  for (const m of text.matchAll(TAG_RE)) {
    const type = m[1];
    const lower = type.toLowerCase();
    if (STRUCTURE.has(lower) || NON_FILE_ITEMS.has(lower) || !m[2]) continue;
    const a = attrs(m[2]);
    const op = a.has("include") ? "include" : a.has("update") ? "update" : a.has("remove") ? "remove" : undefined;
    if (!op) continue;
    let link = a.get("link");
    let linkBase = a.get("linkbase");
    if (m[3] !== "/") {
      // Metadata as child elements: <None Include="x"><Link>y</Link></None>.
      const end = text.indexOf(`</${type}>`, (m.index ?? 0) + m[0].length);
      const next = text.indexOf("<", (m.index ?? 0) + m[0].length);
      if (end >= 0 && next >= 0 && next <= end) {
        const body = text.slice((m.index ?? 0) + m[0].length, end);
        link ??= body.match(/<Link>([^<]*)<\/Link>/i)?.[1];
        linkBase ??= body.match(/<LinkBase>([^<]*)<\/LinkBase>/i)?.[1];
      }
    }
    out.push({
      type,
      op,
      value: xmlUnescape(a.get(op)!),
      exclude: a.has("exclude") ? xmlUnescape(a.get("exclude")!) : undefined,
      link: link?.trim() || undefined,
      linkBase: linkBase?.trim() || undefined,
      file,
    });
  }
  return out;
}

/** Property definitions of one MSBuild file: name (lower case) -> every value it is given. */
export function parseProperties(file: string, content: string, into: Map<string, PropDef[]> = new Map()): Map<string, PropDef[]> {
  const text = uncomment(content);
  const dir = path.dirname(file);
  for (const g of text.matchAll(/<PropertyGroup\b[^>]*>([\s\S]*?)<\/PropertyGroup>/gi)) {
    for (const p of g[1].matchAll(/<([A-Za-z_][\w.-]*)(?:\s[^>]*)?>([^<]*)<\/\1>/g)) {
      const k = p[1].toLowerCase();
      const list = into.get(k) ?? [];
      const value = xmlUnescape(p[2].trim());
      if (!list.some((d) => d.value === value && d.dir === dir)) list.push({ value, dir });
      into.set(k, list);
    }
  }
  return into;
}

export interface ResolveContext {
  /** The project's directory. */
  projectDir: string;
  /** The project file. */
  projectFile: string;
  /** Directories of the repository's solution files ($(SolutionDir) candidates). */
  solutionDirs: string[];
  /** Properties defined in the project's MSBuild files (parseProperties). */
  props: Map<string, PropDef[]>;
}

const MAX_CANDIDATES = 16;

/** Index of the `)` closing the `$(` at `start`, or -1. */
function closingParen(s: string, start: number): number {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * `s` with every $(Property) expanded, as candidate strings (one per
 * combination of definitions, capped); unknown properties become WILD,
 * segment-like ones SEG, output and tool locations NEVER.
 */
function expand(s: string, ctx: ResolveContext, thisDir: string, seen: Set<string> = new Set(), depth = 0): string[] {
  const at = s.indexOf("$(");
  if (at < 0) return [s];
  const close = closingParen(s, at + 1);
  if (close < 0) return [s.slice(0, at) + WILD];
  const head = s.slice(0, at);
  const inner = s.slice(at + 2, close).trim();
  const tails = expand(s.slice(close + 1), ctx, thisDir, seen, depth);
  const values = propertyValues(inner, ctx, thisDir, seen, depth);
  const out: string[] = [];
  for (const v of values) for (const t of tails) if (out.length < MAX_CANDIDATES) out.push(head + v + t);
  return out;
}

function propertyValues(inner: string, ctx: ResolveContext, thisDir: string, seen: Set<string>, depth: number): string[] {
  // Property functions ($([System.IO.Path]::Combine(...)), $(X.Trim())): not evaluated.
  if (!/^[A-Za-z_][\w-]*$/.test(inner)) return [WILD];
  const k = inner.toLowerCase();
  const sep = "/";
  switch (k) {
    case "msbuildthisfiledirectory":
      return [thisDir + sep];
    case "msbuildprojectdirectory":
      return [slashPath(ctx.projectDir)];
    case "projectdir":
      return [slashPath(ctx.projectDir) + sep];
    case "msbuildprojectfullpath":
      return [slashPath(ctx.projectFile)];
    case "msbuildprojectname":
      return [path.basename(ctx.projectFile, path.extname(ctx.projectFile))];
    case "msbuildprojectfile":
      return [path.basename(ctx.projectFile)];
    case "solutiondir":
      return ctx.solutionDirs.length > 0 ? ctx.solutionDirs.map((d) => slashPath(d) + sep) : [WILD];
  }
  if (OUTPUT_PROPS.has(k) || TOOL_PROPS.has(k) || /^pkg[A-Za-z_]/.test(inner)) return [NEVER];
  if (SEGMENT_PROPS.has(k)) return [SEG];
  const defs = ctx.props.get(k);
  if (!defs || defs.length === 0 || depth >= 6 || seen.has(k)) return [WILD];
  const next = new Set(seen).add(k);
  const out: string[] = [];
  for (const d of defs) {
    for (const v of expand(d.value, ctx, d.dir, next, depth + 1)) {
      if (!out.includes(v) && out.length < MAX_CANDIDATES) out.push(v);
    }
  }
  return out.length > 0 ? out : [WILD];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Regex source for a glob tail (`/` separators, placeholders allowed). */
function globTail(rest: string): string {
  let out = "";
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (c === "*" && rest[i + 1] === "*") {
      i++;
      if (rest[i + 1] === "/") {
        i++;
        out += "(?:.*/)?";
      } else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === WILD) out += ".*";
    else if (c === SEG) out += "[^/]*";
    else out += escapeRe(c);
  }
  return out;
}

const IS_ABS = /^(\/|[A-Za-z]:\/)/;

/** A path in `/` form, the form patterns match against. */
export function slashPath(p: string): string {
  return p.split("\\").join("/");
}

/**
 * One expanded pattern (absolute or relative to the project directory) as a
 * matcher; undefined when it can match nothing (it points into build output
 * or the SDK).
 */
function compile(expanded: string, projectDir: string): { re: string; resolved: boolean; base?: string } | undefined {
  if (expanded.includes(NEVER)) return undefined;
  let s = slashPath(msbuildUnescape(expanded.trim()));
  if (s === "") return undefined;
  const resolved = !s.includes(WILD);
  if (!IS_ABS.test(s) && !s.startsWith(WILD)) s = slashPath(projectDir) + "/" + s;
  if (s.startsWith(WILD)) return { re: `^${globTail(s)}$`, resolved: false };
  const firstWild = s.search(/[*?\u0001\u0002]/);
  const literalEnd = firstWild < 0 ? s.length : s.lastIndexOf("/", firstWild);
  const literal = s.slice(0, literalEnd < 0 ? 0 : literalEnd);
  const rest = s.slice(literal.length);
  // `..` after a wildcard can climb anywhere: match everything.
  if (/(^|\/)\.\.(\/|$)/.test(rest)) return { re: "^.*$", resolved: false };
  let base = slashPath(path.resolve(literal || "/"));
  if (base.length > 1 && base.endsWith("/")) base = base.slice(0, -1);
  if (/^[A-Za-z]:$/.test(base)) base += "/";
  const prefix = base === "/" || base.endsWith(":/") ? base.slice(0, -1) : base;
  const re = `^${escapeRe(prefix)}${globTail(rest)}$`;
  return resolved ? { re, resolved, base } : { re, resolved };
}

/**
 * The item patterns of a project from its MSBuild files (`sources`: the
 * project file and the files it imports, with their contents), resolved
 * against `ctx`. Includes and Updates only; Exclude/Remove narrow them.
 */
export function resolveItemPatterns(sources: Array<{ file: string; content: string }>, ctx: ResolveContext): ItemPattern[] {
  const out: ItemPattern[] = [];
  for (const src of sources) {
    const items = parseItems(src.file, src.content);
    const thisDir = path.dirname(src.file);
    const matchers = (value: string) => {
      const list: Array<{ raw: string; m: { re: string; resolved: boolean; base?: string } }> = [];
      for (const part of value.split(";")) {
        const raw = part.trim();
        // Item references and metadata name items declared elsewhere.
        if (raw === "" || raw.includes("@(") || raw.includes("%(")) continue;
        for (const e of expand(raw, ctx, slashPath(thisDir))) {
          const m = compile(e, ctx.projectDir);
          if (m) list.push({ raw, m });
        }
      }
      return list;
    };
    const fromThisFile: ItemPattern[] = [];
    for (const it of items) {
      if (it.op === "remove") {
        // A later Remove of the same type in the same file takes resolved matches out.
        const removes = matchers(it.value).filter((x) => x.m.resolved).map((x) => x.m.re);
        if (removes.length === 0) continue;
        for (const p of fromThisFile) {
          if (p.op === "include" && p.type.toLowerCase() === it.type.toLowerCase()) p.excludes = [...(p.excludes ?? []), ...removes];
        }
        continue;
      }
      const excludes = it.exclude ? matchers(it.exclude).filter((x) => x.m.resolved).map((x) => x.m.re) : [];
      for (const { raw, m } of matchers(it.value)) {
        const p: ItemPattern = { type: it.type, op: it.op, raw, declaredIn: src.file, re: m.re, resolved: m.resolved };
        if (m.base) p.base = m.base;
        if (excludes.length > 0) p.excludes = [...excludes];
        if (it.link) p.link = it.link;
        if (it.linkBase) p.linkBase = it.linkBase;
        fromThisFile.push(p);
      }
    }
    out.push(...fromThisFile);
  }
  return out;
}

const compiled = new Map<string, RegExp>();
function regex(source: string): RegExp {
  let r = compiled.get(source);
  if (!r) {
    r = new RegExp(source, "i");
    if (compiled.size > 10_000) compiled.clear();
    compiled.set(source, r);
  }
  return r;
}

/** Whether `file` (absolute) matches the pattern and none of its excludes. */
export function matchesItem(p: Pick<ItemPattern, "re" | "excludes">, file: string): boolean {
  const f = slashPath(path.resolve(file));
  if (!regex(p.re).test(f)) return false;
  return !(p.excludes ?? []).some((x) => regex(x).test(f));
}

/** Files one walk of an expansion may visit before it gives up (a pattern over a whole drive). */
export const MAX_EXPANDED_FILES = 50_000;

/**
 * The existing files a resolved include matches (absolute), skipping build
 * output, package and VCS folders and nested repositories, and anything
 * under `skipDir` (the project's own directory, stamped by its own walk).
 * A literal file is returned whether it exists or not, so creating it
 * moves the stamp. `memo` shares walks between projects of one scan.
 */
export function expandItemPattern(p: ItemPattern, skipDir?: string, memo: Map<string, string[]> = new Map()): string[] {
  if (!p.resolved || !p.base || p.op !== "include") return [];
  // Everything under the project's own directory is in its own walk already.
  if (skipDir && (path.resolve(p.base) + path.sep).startsWith(path.resolve(skipDir) + path.sep)) return [];
  const key = `${p.re}\0${(p.excludes ?? []).join("\0")}`;
  let all = memo.get(key);
  if (!all) {
    all = [];
    const base = p.base;
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(base);
    } catch {
      st = undefined;
    }
    if (!st || !st.isDirectory()) {
      if (!/[*?]/.test(p.raw) && matchesItem(p, base)) all.push(path.resolve(base));
    } else {
      let visited = 0;
      const walk = (dir: string) => {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (visited >= MAX_EXPANDED_FILES) return;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (isIgnoredDir(e.name) || fs.existsSync(path.join(full, ".git"))) continue;
            walk(full);
          } else {
            visited++;
            if (matchesItem(p, full)) all!.push(full);
          }
        }
      };
      walk(path.resolve(base));
    }
    memo.set(key, all);
  }
  if (!skipDir) return all;
  const skip = path.resolve(skipDir) + path.sep;
  return all.filter((f) => !f.startsWith(skip));
}

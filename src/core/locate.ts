import * as fs from "fs";
import * as path from "path";

export interface SourceLocation {
  file: string; // absolute path
  line: number; // 0-based
}

const SKIP_DIRS = new Set(["bin", "obj", "node_modules", ".git"]);
const NAMESPACE_RE = /^\s*namespace\s+([A-Za-z_][\w.]*)/;
const CLASS_RE = /^\s*(?:\[[^\]]*\]\s*)*(?:public|internal|protected|private)?\s*(?:sealed\s+|abstract\s+|static\s+|partial\s+)*class\s+([A-Za-z_]\w*)/;

/**
 * Scan a project directory for class declarations and return
 * fully-qualified-name -> source location. Regex-based: handles file-scoped and
 * block namespaces, attributes, and modifiers; ignores nested-class dotting
 * subtleties (rare in test code).
 */
export function locateClasses(projectDir: string): Map<string, SourceLocation> {
  const out = new Map<string, SourceLocation>();
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase())) walk(p);
      } else if (e.name.endsWith(".cs")) {
        scanFile(p, out);
      }
    }
  };
  walk(projectDir);
  return out;
}

function scanFile(file: string, out: Map<string, SourceLocation>): void {
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const [fqn, line] of scanClasses(content)) {
    if (!out.has(fqn)) out.set(fqn, { file, line });
  }
}

/** Class declarations in one file's text: [fully-qualified name, 0-based line], in file order. */
export function scanClasses(content: string): Array<[string, number]> {
  const found: Array<[string, number]> = [];
  let ns = "";
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const nsMatch = lines[i].match(NAMESPACE_RE);
    if (nsMatch) {
      ns = nsMatch[1];
      continue;
    }
    const clsMatch = lines[i].match(CLASS_RE);
    if (clsMatch) found.push([ns ? `${ns}.${clsMatch[1]}` : clsMatch[1], i]);
  }
  return found;
}

/** Directories locateClasses() never descends into. */
export function isLocateSkippedDir(name: string): boolean {
  return SKIP_DIRS.has(name.toLowerCase());
}

/** Find the declaration line of a method within a source file (0-based), if present. */
export function locateMethod(file: string, methodName: string): number | undefined {
  return locateMethods(file, [methodName]).get(methodName);
}

/**
 * Declaration lines (0-based) for several methods of one source file, with a
 * single file read — rebuilding the tree locates every method of a class.
 */
export function locateMethods(file: string, methodNames: string[]): Map<string, number> {
  const out = new Map<string, number>();
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  const pending = methodNames.map((name) => ({
    name,
    re: new RegExp(`^\\s*(?:public|internal|protected|private).*\\b${escapeRe(name)}\\s*[(<]`),
  }));
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length && out.size < pending.length; i++) {
    for (const p of pending) {
      if (!out.has(p.name) && p.re.test(lines[i])) out.set(p.name, i);
    }
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * xUnit renders nested classes as Ns.Outer+Inner while locateClasses keys on
 * Ns.Inner (it ignores nesting): bridge the two naming schemes.
 */
export function stripNesting(cls: string): string {
  const plus = cls.lastIndexOf("+");
  if (plus < 0) return cls;
  const dot = cls.lastIndexOf(".", cls.indexOf("+"));
  const inner = cls.slice(plus + 1);
  return dot < 0 ? inner : `${cls.slice(0, dot)}.${inner}`;
}

import * as fs from "fs";
import * as path from "path";
import { isLocateSkippedDir, locateMethods, scanClasses, SourceLocation } from "./locate";

interface CachedFile {
  /** "mtimeMs:size" of the file when it was scanned. */
  fp: string;
  /** scanClasses() output. */
  classes: Array<[string, number]>;
  /** Method name -> declaration line; -1 = looked for and not declared here. */
  methods: Record<string, number>;
}

/**
 * Class and method source locations that survive a restart.
 *
 * Building the Test Explorer tree used to read every .cs file of every test
 * project to run two regexes over it — twice per startup (the tree from the
 * discovery cache, then the tree after discovery). A file whose mtime and
 * size are unchanged scans to the same lines, so its result is kept on disk
 * and the file is only stat'ed.
 *
 * Locations feed the gutter and "go to test", never a verdict: a wrong line
 * is cosmetic, and any real edit changes the fingerprint and rescans.
 */
export class LocateCache {
  private files: Record<string, CachedFile> = {};
  private dirty = false;

  /** `cacheFile` undefined keeps everything in memory. */
  constructor(private readonly cacheFile?: string) {
    if (!cacheFile) return;
    try {
      const loaded = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (loaded?.version === 1 && loaded.files && typeof loaded.files === "object") this.files = loaded.files;
    } catch {
      /* cold or unreadable: rescan */
    }
  }

  /** The cached scan of `file`, rescanned when its fingerprint moved. */
  private entry(file: string): CachedFile | undefined {
    let fp: string;
    try {
      const s = fs.statSync(file);
      fp = `${s.mtimeMs}:${s.size}`;
    } catch {
      if (this.files[file]) {
        delete this.files[file];
        this.dirty = true;
      }
      return undefined;
    }
    const cached = this.files[file];
    if (cached && cached.fp === fp) return cached;
    let content: string;
    try {
      content = fs.readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
    const fresh: CachedFile = { fp, classes: scanClasses(content), methods: {} };
    this.files[file] = fresh;
    this.dirty = true;
    return fresh;
  }

  /** locateClasses() with unchanged files answered from the cache. */
  classesIn(projectDir: string): Map<string, SourceLocation> {
    const out = new Map<string, SourceLocation>();
    const seen = new Set<string>();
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
          if (!isLocateSkippedDir(e.name)) walk(p);
        } else if (e.name.endsWith(".cs")) {
          seen.add(p);
          for (const [fqn, line] of this.entry(p)?.classes ?? []) {
            if (!out.has(fqn)) out.set(fqn, { file: p, line });
          }
        }
      }
    };
    walk(projectDir);
    // Files that left the project must not pile up in the cache forever.
    const prefix = projectDir + path.sep;
    for (const f of Object.keys(this.files)) {
      if (f.startsWith(prefix) && !seen.has(f)) {
        delete this.files[f];
        this.dirty = true;
      }
    }
    return out;
  }

  /** locateMethods() with unchanged files answered from the cache. */
  methodsIn(file: string, methodNames: string[]): Map<string, number> {
    const out = new Map<string, number>();
    const cached = this.entry(file);
    if (!cached) return out;
    const missing = methodNames.filter((n) => !Object.prototype.hasOwnProperty.call(cached.methods, n));
    if (missing.length > 0) {
      const found = locateMethods(file, missing);
      for (const n of missing) cached.methods[n] = found.get(n) ?? -1;
      this.dirty = true;
    }
    for (const n of methodNames) {
      const line = cached.methods[n];
      if (line >= 0) out.set(n, line);
    }
    return out;
  }

  /** Persist if anything changed since load. Best-effort: a lost write costs a rescan. */
  save(): void {
    if (!this.cacheFile || !this.dirty) return;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(this.cacheFile, JSON.stringify({ version: 1, files: this.files }));
      this.dirty = false;
    } catch {
      /* next session rescans */
    }
  }
}

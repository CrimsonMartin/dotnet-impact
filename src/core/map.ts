import * as fs from "fs";
import * as path from "path";
import { cacheDirFor } from "./util";

export interface MapEntry {
  csproj: string; // repo-relative path of the owning test project
  files: string[]; // repo-relative source files this class's tests execute
  /** How this row was produced; absent means "coverage" (pre-marker rows). */
  source?: "static" | "coverage";
  updatedAt: string;
  /**
   * Repo-relative files of types this class DIRECTLY references that are
   * interfaces or abstract classes (self-tuning map, #31). A static fact
   * independent of how the row was produced; absent on rows written before
   * the field existed (treated as []).
   */
  abstractFiles?: string[];
  /**
   * Seeded from another checkout's cache and not provably valid here
   * (siblings.ts): the row is widened to an over-approximation and counts as
   * unmapped, so the next map build recomputes it. Rows written by this
   * checkout never carry it.
   */
  seeded?: boolean;
}

export interface ImpactMapData {
  version: 1;
  entries: Record<string, MapEntry>; // key: test class FQN
}

export class ImpactMap {
  private data: ImpactMapData;
  private inverted: Map<string, Set<string>> | null = null; // file -> class FQNs
  private readonly file: string;

  constructor(private readonly repoRoot: string) {
    this.file = path.join(cacheDirFor(repoRoot), "impact-map.json");
    this.data = { version: 1, entries: {} };
    this.reload();
  }

  /** Re-read the map from disk (after a seed wrote it); keeps the current rows when there is none. */
  reload(): void {
    try {
      const loaded = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (loaded?.version === 1) this.data = loaded;
    } catch {
      /* fresh map */
    }
    this.inverted = null;
  }

  /** Classes whose rows were seeded from another checkout and still await a recompute. */
  seededClasses(): string[] {
    return Object.keys(this.data.entries).filter((c) => this.data.entries[c].seeded);
  }

  /** After a complete map build: remaining seeded rows keep their (widened) files, lose the flag. */
  settleSeeded(): void {
    for (const e of Object.values(this.data.entries)) if (e.seeded) delete e.seeded;
  }

  get classCount(): number {
    return Object.keys(this.data.entries).length;
  }

  classes(): string[] {
    return Object.keys(this.data.entries);
  }

  has(classFqn: string): boolean {
    return classFqn in this.data.entries;
  }

  entry(classFqn: string): MapEntry | undefined {
    return this.data.entries[classFqn];
  }

  update(classFqn: string, csproj: string, files: string[]): void {
    const existing = this.data.entries[classFqn];
    this.data.entries[classFqn] = {
      csproj,
      files,
      source: "coverage",
      // Direct-referenced abstractions are a static fact: keep them when a
      // measured row replaces a static one (#31 mining needs them).
      abstractFiles: existing?.abstractFiles,
      updatedAt: new Date().toISOString(),
    };
    this.inverted = null;
  }

  /**
   * Write a statically-derived row. Static never clobbers measured coverage:
   * the write is skipped when a coverage row already exists (unless `force`).
   */
  updateStatic(
    classFqn: string,
    csproj: string,
    files: string[],
    force = false,
    abstractFiles?: string[]
  ): boolean {
    const existing = this.data.entries[classFqn];
    if (!force && existing && (existing.source ?? "coverage") === "coverage") return false;
    this.data.entries[classFqn] = {
      csproj,
      files,
      source: "static",
      abstractFiles,
      updatedAt: new Date().toISOString(),
    };
    this.inverted = null;
    return true;
  }

  remove(classFqn: string): void {
    delete this.data.entries[classFqn];
    this.inverted = null;
  }

  /**
   * Drop entries for classes that no longer exist. `discovered` maps each
   * successfully-discovered test project (repo-relative csproj) to its live
   * class FQNs: entries in those projects but not those sets die, as do
   * entries whose project is gone from the graph. Entries in a live project
   * whose discovery failed this round are kept (no evidence they died).
   * Returns the removed class FQNs.
   */
  prune(discovered: Map<string, Set<string>>, liveProjects: Set<string>): string[] {
    const removed: string[] = [];
    for (const [cls, e] of Object.entries(this.data.entries)) {
      const live = discovered.get(e.csproj);
      if (live ? !live.has(cls) : !liveProjects.has(e.csproj)) removed.push(cls);
    }
    for (const cls of removed) this.remove(cls);
    return removed;
  }

  save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 1));
  }

  private invert(): Map<string, Set<string>> {
    if (!this.inverted) {
      this.inverted = new Map();
      for (const [cls, e] of Object.entries(this.data.entries)) {
        for (const f of e.files) {
          const key = f.toLowerCase();
          if (!this.inverted.has(key)) this.inverted.set(key, new Set());
          this.inverted.get(key)!.add(cls);
        }
      }
    }
    return this.inverted;
  }

  /**
   * Classes whose tests execute any of the changed files (repo-relative paths).
   * `unknownFiles` receives every changed file no mapped test touches — callers
   * decide which of those warrant project-level fallback.
   */
  affectedClasses(changedFiles: string[], unknownFiles?: string[]): string[] {
    const idx = this.invert();
    const classes = new Set<string>();
    for (const f of changedFiles) {
      const hits = idx.get(f.split(path.sep).join("/").toLowerCase());
      if (hits) for (const c of hits) classes.add(c);
      else unknownFiles?.push(f);
    }
    return [...classes].sort();
  }
}

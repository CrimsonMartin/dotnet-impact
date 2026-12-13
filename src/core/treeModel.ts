import * as path from "path";
import { classOf } from "./discover";
import { stripNesting } from "./locate";
import { LocateCache } from "./locateCache";
import { ImpactMap } from "./map";
import { ProjectGraph, testProjects } from "./projects";
import { cacheDirFor, toRepoRelative } from "./util";

/**
 * The Test Explorer tree as plain data: projects -> classes -> methods, with
 * source locations from the real repo. The extension only renders it (and
 * diffs it against what is already on screen), so everything that decides
 * WHAT is in the tree is testable without the editor.
 */
export interface TreeMethod {
  /** Method FQN as discovery listed it (theory args stripped): the item id. */
  id: string;
  /** Method name relative to its class. */
  label: string;
  /** 0-based declaration line in the class's file, when found. */
  line?: number;
}

export interface TreeClass {
  /** Class FQN (Ns.Outer+Inner for nested classes): the item id. */
  id: string;
  label: string;
  /** Absolute path of the declaring file, when found. */
  file?: string;
  line?: number;
  methods: TreeMethod[];
}

export interface TreeProject {
  /** Absolute csproj path: the item id. */
  id: string;
  /** Repo-relative csproj path: the key used by discovery and the map. */
  rel: string;
  label: string;
  classes: TreeClass[];
}

export interface TreeModel {
  projects: TreeProject[];
}

/** What buildTreeModel needs from a Runner (kept structural for tests). */
export interface TreeSource {
  readonly repoRoot: string;
  readonly map: Pick<ImpactMap, "classes" | "entry">;
  projectGraph(): ProjectGraph;
}

export function locateCacheFor(repoRoot: string): LocateCache {
  return new LocateCache(path.join(cacheDirFor(repoRoot), "locate-cache.json"));
}

/**
 * Projects, their classes and methods. A project's classes are the ones
 * discovery listed plus the ones the impact map knows for it (so a project
 * whose discovery has not come back yet still shows its classes); methods
 * come from discovery alone. Every test project gets a node even when empty.
 *
 * `locations` defaults to the repo's persisted locate cache, loaded for this
 * call and saved after it; a long-lived caller passes its own instance.
 */
export function buildTreeModel(
  source: TreeSource,
  discovered: Record<string, string[]>,
  locations?: LocateCache
): TreeModel {
  const cache = locations ?? locateCacheFor(source.repoRoot);
  const mapped = new Map<string, string[]>(); // csproj rel -> mapped class FQNs
  for (const cls of source.map.classes()) {
    const rel = source.map.entry(cls)?.csproj;
    if (!rel) continue;
    if (!mapped.has(rel)) mapped.set(rel, []);
    mapped.get(rel)!.push(cls);
  }

  const projects: TreeProject[] = [];
  for (const p of testProjects(source.projectGraph())) {
    const rel = toRepoRelative(source.repoRoot, p.csproj);
    // Group discovered method FQNs under their classes.
    const methodsByClass = new Map<string, string[]>();
    for (const m of discovered[rel] ?? []) {
      const cls = classOf(m);
      if (!cls) continue;
      if (!methodsByClass.has(cls)) methodsByClass.set(cls, []);
      methodsByClass.get(cls)!.push(m);
    }

    const where = cache.classesIn(p.dir);
    const classIds = new Set<string>([...methodsByClass.keys(), ...(mapped.get(rel) ?? [])]);
    const classes: TreeClass[] = [];
    for (const cls of [...classIds].sort()) {
      const loc = where.get(cls) ?? where.get(stripNesting(cls));
      const ids = [...new Set(methodsByClass.get(cls) ?? [])].sort();
      const names = ids.map((m) => m.slice(cls.length + 1) || m);
      const lines = loc ? cache.methodsIn(loc.file, names) : new Map<string, number>();
      classes.push({
        id: cls,
        label: cls.split(".").pop() ?? cls,
        file: loc?.file,
        line: loc?.line,
        methods: ids.map((id, i) => ({ id, label: names[i], line: lines.get(names[i]) })),
      });
    }
    projects.push({ id: p.csproj, rel, label: p.name, classes });
  }
  if (!locations) cache.save();
  return { projects };
}

/** Class + method items in the model (project nodes excluded). */
export function countItems(model: TreeModel): number {
  let n = 0;
  for (const p of model.projects) for (const c of p.classes) n += 1 + c.methods.length;
  return n;
}

/** Class FQN -> repo-relative csproj of its test project. */
export function classOwnersOf(model: TreeModel): Map<string, string> {
  const owners = new Map<string, string>();
  for (const p of model.projects) for (const c of p.classes) owners.set(c.id, p.rel);
  return owners;
}

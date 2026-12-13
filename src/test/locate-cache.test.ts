import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { locateClasses } from "../core/locate";
import { LocateCache } from "../core/locateCache";
import { ProjectGraph } from "../core/projects";
import { buildTreeModel, countItems, classOwnersOf } from "../core/treeModel";

const A = `namespace My.Tests;

public class ATests
{
    public void One() { }

    public void Two() { }
}
`;

function scaffold(): { dir: string; a: string; cacheFile: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impact-loccache-"));
  fs.mkdirSync(path.join(dir, "proj", "sub"), { recursive: true });
  const a = path.join(dir, "proj", "ATests.cs");
  fs.writeFileSync(a, A);
  fs.writeFileSync(path.join(dir, "proj", "sub", "BTests.cs"), "namespace My.Tests\n{\n    class BTests { }\n}\n");
  fs.mkdirSync(path.join(dir, "proj", "obj"));
  fs.writeFileSync(path.join(dir, "proj", "obj", "Gen.cs"), "class Generated { }");
  return { dir, a, cacheFile: path.join(dir, "locate-cache.json") };
}

const plain = (m: Map<string, { file: string; line: number }>) =>
  [...m.entries()].map(([k, v]) => `${k}@${path.basename(v.file)}:${v.line}`).sort();

test("LocateCache: classesIn matches locateClasses, cold and from disk", () => {
  const { dir, cacheFile } = scaffold();
  try {
    const proj = path.join(dir, "proj");
    const expected = plain(locateClasses(proj));
    assert.deepEqual(expected, ["My.Tests.ATests@ATests.cs:2", "My.Tests.BTests@BTests.cs:2"]);

    const cold = new LocateCache(cacheFile);
    assert.deepEqual(plain(cold.classesIn(proj)), expected);
    cold.save();
    assert.ok(fs.existsSync(cacheFile));

    const warm = new LocateCache(cacheFile);
    assert.deepEqual(plain(warm.classesIn(proj)), expected);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocateCache: an unchanged fingerprint is answered without reading; a changed one rescans", () => {
  const { dir, a, cacheFile } = scaffold();
  try {
    const proj = path.join(dir, "proj");
    // A whole-second mtime, so utimes can restore it exactly below.
    const whole = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    fs.utimesSync(a, whole, whole);
    const first = new LocateCache(cacheFile);
    first.classesIn(proj);
    first.save();

    // Same size, same mtime, different text: only a cache that never opens
    // the file can still answer "ATests".
    const before = fs.statSync(a);
    fs.writeFileSync(a, A.replace("ATests", "ZTests"));
    fs.utimesSync(a, before.atime, before.mtime);
    const cached = new LocateCache(cacheFile);
    assert.ok(cached.classesIn(proj).has("My.Tests.ATests"), "fingerprint unchanged: served from the cache");

    // Any real edit moves mtime: the file is rescanned, the old class is gone.
    fs.utimesSync(a, new Date(), new Date(before.mtimeMs + 5000));
    const rescanned = new LocateCache(cacheFile);
    const now = rescanned.classesIn(proj);
    assert.ok(now.has("My.Tests.ZTests"));
    assert.ok(!now.has("My.Tests.ATests"));

    // A size change alone (mtime restored) rescans too.
    fs.writeFileSync(a, A.replace("ATests", "LongerNameTests"));
    fs.utimesSync(a, new Date(), new Date(before.mtimeMs + 5000));
    rescanned.save();
    assert.ok(new LocateCache(cacheFile).classesIn(proj).has("My.Tests.LongerNameTests"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocateCache: deleted files leave the result and the cache; build dirs are never scanned", () => {
  const { dir, a, cacheFile } = scaffold();
  try {
    const proj = path.join(dir, "proj");
    const cache = new LocateCache(cacheFile);
    assert.ok(!cache.classesIn(proj).has("Generated"), "obj/ is skipped");
    cache.save();
    fs.rmSync(a);
    const after = new LocateCache(cacheFile);
    assert.deepEqual(plain(after.classesIn(proj)), ["My.Tests.BTests@BTests.cs:2"]);
    after.save();
    assert.ok(!fs.readFileSync(cacheFile, "utf8").includes("ATests.cs"), "the dead file's row is dropped");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocateCache: methodsIn finds lines, remembers misses, and follows edits", () => {
  const { dir, a, cacheFile } = scaffold();
  try {
    const cache = new LocateCache(cacheFile);
    assert.deepEqual([...cache.methodsIn(a, ["One", "Two", "Nope"]).entries()], [["One", 4], ["Two", 6]]);
    cache.save();

    const warm = new LocateCache(cacheFile);
    assert.deepEqual([...warm.methodsIn(a, ["Two", "Nope"]).entries()], [["Two", 6]]);
    // A name not asked for before is resolved on demand.
    fs.writeFileSync(a, A.replace("    public void Two() { }", "\n    public void Two() { }\n    public void Three() { }"));
    fs.utimesSync(a, new Date(), new Date(Date.now() + 5000));
    assert.deepEqual([...warm.methodsIn(a, ["Two", "Three"]).entries()], [["Two", 7], ["Three", 8]]);
    assert.equal(warm.methodsIn(path.join(dir, "missing.cs"), ["One"]).size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildTreeModel: discovery ∪ map classes, nested-class locations, method lines, empty projects", () => {
  const { dir } = scaffold();
  try {
    const proj = path.join(dir, "proj");
    const empty = path.join(dir, "empty");
    fs.mkdirSync(empty);
    fs.writeFileSync(
      path.join(proj, "Nested.cs"),
      "namespace My.Tests;\npublic class Outer\n{\n    public class Inner\n    {\n        public void Deep() { }\n    }\n}\n"
    );
    const info = (d: string, name: string) => ({
      csproj: path.join(d, `${name}.csproj`),
      dir: d,
      name,
      assemblyName: name,
      references: [],
      isTestProject: true,
    });
    const graph: ProjectGraph = {
      root: dir,
      projects: new Map([
        ["p", info(proj, "Proj")],
        ["e", info(empty, "Empty")],
      ]),
      referencedBy: new Map(),
    };
    const mapRows: Record<string, { csproj: string }> = {
      "My.Tests.ATests": { csproj: "proj/Proj.csproj" },
      "My.Tests.MapOnly": { csproj: "proj/Proj.csproj" },
      "Other.Elsewhere": { csproj: "gone/Gone.csproj" },
    };
    const source = {
      repoRoot: dir,
      projectGraph: () => graph,
      map: {
        classes: () => Object.keys(mapRows),
        entry: (c: string) => mapRows[c] as never,
      },
    };
    const model = buildTreeModel(
      source,
      {
        "proj/Proj.csproj": [
          "My.Tests.ATests.Two",
          "My.Tests.ATests.One",
          "My.Tests.ATests.One", // theory rows collapse to one FQN upstream; duplicates must not double items
          "My.Tests.Outer+Inner.Deep",
          "My.Tests.Ghost.Unlocated",
        ],
      },
      new LocateCache()
    );

    assert.deepEqual(model.projects.map((p) => [p.label, p.rel, p.classes.length]), [
      ["Proj", "proj/Proj.csproj", 4],
      ["Empty", "empty/Empty.csproj", 0],
    ]);
    const byId = new Map(model.projects[0].classes.map((c) => [c.id, c]));
    const a = byId.get("My.Tests.ATests")!;
    assert.equal(path.basename(a.file!), "ATests.cs");
    assert.equal(a.line, 2);
    assert.deepEqual(a.methods, [
      { id: "My.Tests.ATests.One", label: "One", line: 4 },
      { id: "My.Tests.ATests.Two", label: "Two", line: 6 },
    ]);
    // Nested: frameworks say Outer+Inner, the locator knows Inner.
    const inner = byId.get("My.Tests.Outer+Inner")!;
    assert.equal(inner.label, "Outer+Inner");
    assert.equal(path.basename(inner.file!), "Nested.cs");
    assert.deepEqual(inner.methods, [{ id: "My.Tests.Outer+Inner.Deep", label: "Deep", line: 5 }]);
    // Map-only class: shown (no methods yet). Unlocatable class: shown without a file.
    assert.deepEqual(byId.get("My.Tests.MapOnly")!.methods, []);
    assert.equal(byId.get("My.Tests.Ghost")!.file, undefined);
    assert.equal(byId.get("My.Tests.Ghost")!.methods[0].line, undefined);
    assert.ok(!byId.has("Other.Elsewhere"), "another project's map rows stay out");

    assert.equal(countItems(model), 4 + 2 + 1 + 1);
    assert.equal(classOwnersOf(model).get("My.Tests.Outer+Inner"), "proj/Proj.csproj");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

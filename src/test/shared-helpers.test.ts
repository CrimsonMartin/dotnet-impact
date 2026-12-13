import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { ensureSharedHelper, helperKey, helpersRoot, pruneSharedHelpers } from "../core/sharedHelpers";
import { dotnetOrNull } from "./deltas-helper";

/**
 * Helper builds are content-addressed and shared by every repo cache:
 * concurrent first uses build once, a source change is a new key (the old
 * build is never written to), and leftovers of interrupted builds are pruned.
 */

function helperProject(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impact-shared-helper-"));
  fs.writeFileSync(
    path.join(dir, "Hello.csproj"),
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>'
  );
  fs.writeFileSync(path.join(dir, "Program.cs"), body);
  return dir;
}

test("shared helper: concurrent first uses build once; a source change is a new build", { timeout: 600_000 }, async () => {
  if (!dotnetOrNull()) return;
  const prev = process.env.IMPACT_CACHE_DIR;
  process.env.IMPACT_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "impact-shared-root-"));
  try {
    const dir = helperProject('System.Console.WriteLine("one");');
    const logs: string[] = [];
    const spec = () => ({
      name: "Hello",
      csproj: path.join(dir, "Hello.csproj"),
      source: fs.readFileSync(path.join(dir, "Program.cs"), "utf8"),
      log: (m: string) => logs.push(m),
    });
    const results = await Promise.all([ensureSharedHelper(spec()), ensureSharedHelper(spec()), ensureSharedHelper(spec())]);
    for (const r of results) assert.ok(r && fs.existsSync(r.dll), `built: ${logs.join(" | ")}`);
    assert.equal(new Set(results.map((r) => r!.dll)).size, 1, "one shared location");
    assert.equal(logs.filter((m) => m.startsWith("building")).length, 1, `built exactly once: ${logs.join(" | ")}`);
    assert.ok(results[0]!.dir.startsWith(helpersRoot()));
    const first = results[0]!;
    const firstMtime = fs.statSync(first.dll).mtimeMs;

    // Reuse: no build.
    const again = await ensureSharedHelper(spec());
    assert.equal(again!.dll, first.dll);
    assert.equal(logs.filter((m) => m.startsWith("building")).length, 1);

    // Source change: a new key, the old build left as it was (a running
    // helper may still hold it open).
    fs.writeFileSync(path.join(dir, "Program.cs"), 'System.Console.WriteLine("two");');
    const changed = await ensureSharedHelper(spec());
    assert.ok(changed && changed.dll !== first.dll);
    assert.equal(changed.key, helperKey(spec()));
    assert.equal(fs.statSync(first.dll).mtimeMs, firstMtime, "published builds are never rewritten");

    // Leftovers of an interrupted build (dead pid) are pruned; the newest
    // build of each helper always stays.
    const leftover = path.join(helpersRoot(), `${changed.key}.tmp-2147483646`);
    fs.mkdirSync(leftover);
    const pruned = await pruneSharedHelpers({ unusedDays: 0, now: Date.now() + 60_000 });
    const names = pruned.map((p) => p.name);
    assert.ok(names.includes(path.basename(leftover)));
    assert.ok(names.includes(first.key), "the superseded build goes once unused");
    assert.ok(!names.includes(changed.key), "the newest build stays");
    assert.ok(fs.existsSync(changed.dll));
  } finally {
    if (prev === undefined) delete process.env.IMPACT_CACHE_DIR;
    else process.env.IMPACT_CACHE_DIR = prev;
  }
});

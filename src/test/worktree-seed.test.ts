import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { recordCacheUse, releaseCacheUse } from "../core/cachePrune";
import { Runner } from "../core/runner";
import { sweepOrphanSiblings } from "../core/siblings";
import { cacheDirFor, resolveDotnet } from "../core/util";
import { dotnetOrNull } from "./deltas-helper";

/**
 * A new git worktree of a repo Impact already knows starts from its
 * sibling's cache (siblings.ts) — on real builds, and never into a stale
 * result:
 *
 *  - a clean worktree at the same commit gets the map, discovery and build
 *    outputs and is ready without a build;
 *  - a method edited in the new worktree BEFORE its first run is what its
 *    test sees, although build outputs were seeded from a sibling that
 *    built the old body;
 *  - a worktree at a different commit runs that commit's code;
 *  - a seeded row the new tree's code invalidates is widened, asks for a map
 *    build, and the map build replaces it with the real closure;
 *  - two worktrees running at once each see their own code;
 *  - deleting a worktree and sweeping removes its cache and unregisters its
 *    shadow from the repository.
 */

const LIB = `namespace Demo;

public static class Calc
{
    public static int Add(int a, int b) => a + b;
}
`;
const TESTS = `using Xunit;

namespace Demo.Tests;

public class CalcTests
{
    [Fact]
    public void Adds() => Assert.Equal(5, Demo.Calc.Add(2, 3));
}
`;
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv }).toString();

function scaffold(dotnet: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-wtseed-"));
  fs.mkdirSync(path.join(root, "src", "Calc"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests", "Calc.Tests"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "Calc", "Calc.csproj"),
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>'
  );
  fs.writeFileSync(path.join(root, "src", "Calc", "Calc.cs"), LIB);
  fs.writeFileSync(
    path.join(root, "tests", "Calc.Tests", "Calc.Tests.csproj"),
    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework><IsPackable>false</IsPackable></PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />
    <PackageReference Include="xunit" Version="2.9.0" />
    <PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" />
    <ProjectReference Include="../../src/Calc/Calc.csproj" />
  </ItemGroup>
</Project>`
  );
  fs.writeFileSync(path.join(root, "tests", "Calc.Tests", "CalcTests.cs"), TESTS);
  fs.writeFileSync(path.join(root, ".gitignore"), "bin/\nobj/\n");
  const run = (...args: string[]) => execFileSync(dotnet, args, { cwd: root, stdio: "pipe" });
  run("new", "sln", "-n", "Demo", "--format", "sln");
  run("sln", "Demo.sln", "add", "--in-root", "src/Calc/Calc.csproj");
  run("sln", "Demo.sln", "add", "--in-root", "tests/Calc.Tests/Calc.Tests.csproj");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  return root;
}

const TESTS_REL = "tests/Calc.Tests/Calc.Tests.csproj";
const CALC = (root: string) => path.join(root, "src", "Calc", "Calc.cs");
const setAdd = (root: string, body: string) =>
  fs.writeFileSync(CALC(root), LIB.replace("=> a + b;", `=> ${body};`));

test("new worktree: seeded from its sibling, never stale", { timeout: 1_800_000 }, async () => {
  if (!dotnetOrNull()) return; // no SDK on this machine: nothing to test against
  const root = scaffold(resolveDotnet());
  const worktrees: string[] = [];
  const runners: Runner[] = [];
  const open = async (dir: string) => {
    const logs: string[] = [];
    const runner = new Runner(dir);
    runner.logSink = (m) => logs.push(m);
    runners.push(runner);
    recordCacheUse(dir);
    await runner.prepare();
    return { runner, logs };
  };
  const addWorktree = (name: string) => {
    const wt = `${root}-${name}`;
    git(root, "worktree", "add", "-q", "--detach", wt, "HEAD");
    worktrees.push(wt);
    return wt;
  };
  const runCalc = async (runner: Runner, dir: string) => {
    await runner.prepare(); // what every run does first: mirror the checkout into its shadow
    const affected = runner.computeAffected([CALC(dir)]);
    assert.ok(affected.classes.includes("Demo.Tests.CalcTests"), `CalcTests selected for Calc.cs: ${JSON.stringify(affected)}`);
    const res = await runner.runAffected(affected);
    const adds = res.outcomes.find((o) => o.method.endsWith("CalcTests.Adds"));
    assert.ok(adds, `Adds ran: ${res.output.slice(0, 2000)}`);
    return adds!;
  };

  try {
    // The sibling: the main checkout, fully opened once.
    const main = await open(root);
    const d0 = await main.runner.discoverAll({});
    await main.runner.buildMap({ discovered: d0 });
    assert.ok(main.runner.map.has("Demo.Tests.CalcTests"));
    const mainRow = main.runner.map.entry("Demo.Tests.CalcTests")!;
    assert.equal((await runCalc(main.runner, root)).passed, true);

    // 1. Clean worktree, same commit: everything seeded, ready without a build.
    const clean = addWorktree("clean");
    const c = await open(clean);
    assert.ok(c.runner.lastSeed, `seeded; logs: ${c.logs.join(" | ")}`);
    assert.ok(c.logs.some((m) => /^seeded from .*map 1 classes.*discovery 1 projects.*helpers.*build outputs/.test(m)), c.logs.join(" | "));
    assert.equal(c.runner.lastSeed!.sameState, true);
    assert.ok(c.runner.lastSeed!.build!.files > 0, "NuGet assets etc. copied");
    assert.ok(c.runner.lastSeed!.build!.skippedFirstParty > 0, "first-party assemblies never copied");
    assert.deepEqual(c.runner.map.entry("Demo.Tests.CalcTests")!.files, mainRow.files);
    assert.equal(c.runner.map.entry("Demo.Tests.CalcTests")!.seeded, undefined);
    const dc = await c.runner.discoverAll({});
    assert.deepEqual(dc[TESTS_REL], ["Demo.Tests.CalcTests.Adds"]);
    assert.deepEqual(c.runner.unmappedClasses(dc), [], "nothing to recompute: same commit, same files");
    // No first-party dll came from the sibling: each one in the new shadow is built here.
    const shadowCalc = path.join(cacheDirFor(clean), "shadow", "src", "Calc", "bin");
    assert.ok(!fs.existsSync(path.join(shadowCalc, "Debug", "net10.0", "Calc.dll")), "Calc.dll not seeded");
    assert.equal((await runCalc(c.runner, clean)).passed, true);

    // 2. Method edited in the new worktree before its first run: the test sees the edit.
    const edited = addWorktree("edited");
    setAdd(edited, "a + b + 1");
    const e = await open(edited);
    assert.ok(e.runner.lastSeed, e.logs.join(" | "));
    assert.equal(e.runner.lastSeed!.sameState, false);
    const eRow = e.runner.map.entry("Demo.Tests.CalcTests")!;
    assert.equal(eRow.seeded, true, "the row reads the edited file: widened until recomputed");
    const r2 = await runCalc(e.runner, edited);
    assert.equal(r2.passed, false, "the edit is what runs, not the sibling's build");
    assert.match(r2.message ?? "", /6/);

    // 3. A different commit than the sibling's: that commit's code runs.
    const other = addWorktree("other");
    setAdd(other, "a - b");
    git(other, "commit", "-qam", "subtract");
    const o = await open(other);
    assert.ok(o.runner.lastSeed, o.logs.join(" | "));
    assert.equal(o.runner.lastSeed!.distance, 1);
    const r3 = await runCalc(o.runner, other);
    assert.equal(r3.passed, false);
    assert.match(r3.message ?? "", /-1/);

    // 4. Two worktrees at once: each sees its own code.
    setAdd(edited, "a + b");
    const [a, b] = await Promise.all([runCalc(e.runner, edited), runCalc(o.runner, other)]);
    assert.equal(a.passed, true, `edited worktree back to a + b passes: ${a.message}`);
    assert.equal(b.passed, false, "the other worktree still runs a - b");
    assert.match(b.message ?? "", /-1/);

    // 5. Seeded map corrected: the new commit gives the test a new dependency.
    const grown = addWorktree("grown");
    fs.writeFileSync(path.join(grown, "src", "Calc", "Extra.cs"), "namespace Demo;\npublic static class Extra { public static int One() => 1; }\n");
    fs.writeFileSync(
      path.join(grown, "tests", "Calc.Tests", "CalcTests.cs"),
      TESTS.replace("    [Fact]\n    public void Adds()", "    [Fact]\n    public void One() => Assert.Equal(1, Demo.Extra.One());\n\n    [Fact]\n    public void Adds()")
    );
    git(grown, "add", "-A");
    git(grown, "commit", "-qm", "extra");
    const g = await open(grown);
    const gRow = g.runner.map.entry("Demo.Tests.CalcTests")!;
    assert.equal(gRow.seeded, true);
    assert.ok(gRow.files.includes("src/Calc/Extra.cs"), "widened row already over-approximates the new file");
    const dg = await g.runner.discoverAll({});
    assert.deepEqual(g.runner.unmappedClasses(dg), ["Demo.Tests.CalcTests"], "a seeded row asks for a map build");
    await g.runner.buildMap({ discovered: dg });
    const fixed = g.runner.map.entry("Demo.Tests.CalcTests")!;
    assert.equal(fixed.seeded, undefined, "recomputed");
    assert.equal(fixed.source, "static");
    assert.ok(fixed.files.includes("src/Calc/Extra.cs"), "the real closure has the new dependency");
    assert.deepEqual(g.runner.unmappedClasses(dg), []);

    // 6. The agent deletes a worktree: the next sweep removes its cache and its shadow registration.
    const gone = cacheDirFor(clean);
    const goneShadow = fs.realpathSync(path.join(gone, "shadow"));
    c.runner.sessions?.dispose(true);
    c.runner.staticMapper.dispose();
    releaseCacheUse(clean);
    git(root, "worktree", "remove", "--force", clean);
    worktrees.splice(worktrees.indexOf(clean), 1);
    const removed = await sweepOrphanSiblings(root);
    assert.ok(removed.includes(path.basename(gone)), `swept: ${JSON.stringify(removed)}`);
    assert.ok(!fs.existsSync(gone));
    assert.ok(!git(root, "worktree", "list", "--porcelain").includes(goneShadow));
  } finally {
    for (const r of runners) {
      try {
        r.staticMapper.dispose();
      } catch {
        /* gone */
      }
      releaseCacheUse(r.repoRoot);
    }
    for (const wt of worktrees) {
      try {
        git(root, "worktree", "remove", "--force", wt);
      } catch {
        fs.rmSync(wt, { recursive: true, force: true });
      }
    }
  }
});

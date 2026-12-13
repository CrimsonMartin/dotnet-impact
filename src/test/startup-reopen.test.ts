import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { testProjects } from "../core/projects";
import { Runner } from "../core/runner";
import { findBuiltDll } from "../core/staticmap";
import { cacheDirFor, resolveDotnet } from "../core/util";
import { dotnetOrNull } from "./deltas-helper";

/**
 * Reopening a repo, on real builds. Each `new Runner` is a new session; what
 * the previous one left on disk decides how much work the next one does.
 *
 *  - the static map is not recomputed when the helper would read exactly the
 *    assemblies and sources it read last time — and IS recomputed when the
 *    map file is gone or a source changed;
 *  - a test project whose sources changed is brought up to date by the
 *    minimal build (no solution build), and its new test shows up in the
 *    metadata listing;
 *  - a test project that an earlier session already rebuilt is re-listed
 *    without any build at all.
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
    // __MORE__
}
`;
const more = (name: string) => `
    [Fact]
    public void ${name}() => Assert.True(true);
    // __MORE__`;

function scaffold(dotnet: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-reopen-"));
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
  const run = (cmd: string, ...args: string[]) =>
    execFileSync(cmd, args, {
      cwd: root,
      stdio: "pipe",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
  run(dotnet, "new", "sln", "-n", "Demo", "--format", "sln");
  // One project per call, no solution folders: the SDK 11 CLI rejects the
  // two-project form ("Solution folder 'src' already contains a project…").
  run(dotnet, "sln", "Demo.sln", "add", "--in-root", "src/Calc/Calc.csproj");
  run(dotnet, "sln", "Demo.sln", "add", "--in-root", "tests/Calc.Tests/Calc.Tests.csproj");
  run("git", "init", "-q");
  run("git", "add", "-A");
  run("git", "commit", "-qm", "init");
  return root;
}

test("reopen: static map skip across sessions, minimal build for discovery, no build when already built", { timeout: 900_000 }, async () => {
  if (!dotnetOrNull()) return; // no SDK on this machine: nothing to test against
  const root = scaffold(resolveDotnet());
  const testsRel = "tests/Calc.Tests/Calc.Tests.csproj";
  const testsFile = path.join(root, "tests", "Calc.Tests", "CalcTests.cs");
  const cache = cacheDirFor(root);
  const runners: Runner[] = [];
  /** A new session: fresh Runner, shadow synced; returns it with its phase log. */
  const session = async () => {
    const phases: string[] = [];
    const runner = new Runner(root);
    runner.logSink = (m) => phases.push(m);
    runners.push(runner);
    await runner.prepare();
    return { runner, phases, onPhase: (m: string) => phases.push(m) };
  };
  const computed = (phases: string[]) => phases.some((m) => m === "computing static impact map");
  const skipped = (phases: string[]) => phases.some((m) => m.includes("computed in an earlier session"));

  try {
    // Session 1: first open. Everything is built, listed and mapped.
    const s1 = await session();
    const d1 = await s1.runner.discoverAll({ fast: true, onPhase: s1.onPhase });
    assert.deepEqual(d1[testsRel], ["Demo.Tests.CalcTests.Adds"]);
    await s1.runner.buildMap({ discovered: d1, onPhase: s1.onPhase });
    assert.ok(computed(s1.phases), "first session computes the map");
    assert.ok(s1.runner.map.has("Demo.Tests.CalcTests"));
    assert.ok(fs.existsSync(path.join(cache, "staticmap-stamp.json")));
    assert.deepEqual(s1.runner.unmappedClasses(d1), []);

    // Session 2: nothing changed. Same assemblies, same sources: no recomputation.
    const s2 = await session();
    const d2 = await s2.runner.discoverAll({ fast: true, onPhase: s2.onPhase });
    await s2.runner.buildMap({ discovered: d2, onPhase: s2.onPhase });
    assert.ok(skipped(s2.phases), `identical inputs must skip; phases: ${s2.phases.join(" | ")}`);
    assert.ok(!computed(s2.phases));

    // `refresh` asks for a clean baseline: never skipped.
    const s2b = await session();
    await s2b.runner.buildMap({ discovered: d2, refresh: true, onPhase: s2b.onPhase });
    assert.ok(computed(s2b.phases), "refresh recomputes");

    // The map file is gone: the recorded identity must not vouch for an empty map.
    fs.rmSync(path.join(cache, "impact-map.json"));
    const s3 = await session();
    assert.equal(s3.runner.map.classCount, 0);
    await s3.runner.buildMap({ discovered: d2, onPhase: s3.onPhase });
    assert.ok(computed(s3.phases), "a lost map recomputes");
    assert.ok(s3.runner.map.has("Demo.Tests.CalcTests"));

    // A run records the shadow builds (own-stamps) the way any save does.
    await s3.runner.runAffected({
      classes: [],
      fallbackProjects: testProjects(s3.runner.projectGraph()),
      changedFiles: [],
    });
    assert.ok(fs.existsSync(path.join(cache, "own-stamps.json")));

    // Session 4: a test was added while closed. Discovery brings the test
    // project up to date with the minimal build — not the solution — and the
    // new test is in the metadata listing.
    fs.writeFileSync(testsFile, TESTS.replace("    // __MORE__", more("AddedWhileClosed")));
    const s4 = await session();
    const d4 = await s4.runner.discoverAll({ fast: true, onPhase: s4.onPhase });
    assert.deepEqual(d4[testsRel], ["Demo.Tests.CalcTests.AddedWhileClosed", "Demo.Tests.CalcTests.Adds"]);
    assert.ok(!s4.phases.some((m) => m.startsWith("building solution")), `no solution build; phases: ${s4.phases.join(" | ")}`);
    assert.ok(s4.phases.some((m) => m.startsWith("checking builds of 1 changed test project")));
    // Sources changed, so did the assemblies: the map must be recomputed.
    await s4.runner.buildMap({ discovered: d4, onPhase: s4.onPhase });
    assert.ok(computed(s4.phases), "changed sources recompute the map");
    assert.ok(!skipped(s4.phases));
    // The framework agrees with the metadata listing.
    const confirmed = await s4.runner.confirmDiscovery({});
    assert.deepEqual(confirmed?.differences, {});
    assert.deepEqual(confirmed?.methods[testsRel], d4[testsRel]);

    // Session 5: the test project is edited and a run rebuilds it (as a save
    // would) — the discovery cache still holds the old stamp. Session 6 must
    // re-list it WITHOUT building: the assembly is already current.
    fs.writeFileSync(
      testsFile,
      TESTS.replace("    // __MORE__", more("AddedWhileClosed") ).replace("    // __MORE__", more("AddedInSession"))
    );
    const s5 = await session();
    await s5.runner.runAffected({
      classes: [],
      fallbackProjects: testProjects(s5.runner.projectGraph()),
      changedFiles: [],
    });
    const info = testProjects(s5.runner.projectGraph())[0];
    const dll = findBuiltDll(path.join(cache, "shadow"), info, root)!;
    const builtAt = fs.statSync(dll).mtimeMs;

    const s6 = await session();
    const d6 = await s6.runner.discoverAll({ fast: true, onPhase: s6.onPhase });
    assert.ok(d6[testsRel].includes("Demo.Tests.CalcTests.AddedInSession"), `listed: ${d6[testsRel].join(", ")}`);
    assert.equal(fs.statSync(dll).mtimeMs, builtAt, "an assembly already built from the current sources is not rebuilt");
    assert.ok(!s6.phases.some((m) => m.startsWith("building")), `no build at all; phases: ${s6.phases.join(" | ")}`);
  } finally {
    for (const r of runners) r.staticMapper.dispose();
    fs.rmSync(cache, { recursive: true, force: true });
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: root });
    } catch {
      /* ignore */
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

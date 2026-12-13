import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { Runner } from "../core/runner";
import { cacheDirFor } from "../core/util";
import { dotnetOrNull } from "./deltas-helper";

/**
 * Metadata listing vs the frameworks' own, on real builds: for xunit, NUnit
 * and MSTest, every shape the metadata reader claims to understand must list
 * EXACTLY what the framework lists — plain tests, parameterized tests (one
 * FQN), nested classes, tests inherited from abstract bases (same assembly,
 * generic, and another assembly), attributes derived from the framework's,
 * static classes — and nothing for look-alikes (helper methods, MSTest
 * methods outside a [TestClass]).
 *
 * The whole fast path runs for real: discoverAll({ fast }) builds and reads
 * metadata through the helper, confirmDiscovery() asks each framework, and
 * the two must agree with no difference logged.
 */

const TEST_SDK = `<PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />`;
const XUNIT = `${TEST_SDK}
    <PackageReference Include="xunit" Version="2.9.0" />
    <PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" />`;

interface Project {
  dir: string;
  packages: string;
  refs?: string[];
  source: string;
  expected: string[];
}

const PROJECTS: Record<string, Project> = {
  Shared: {
    dir: "tests/Shared",
    packages: XUNIT,
    source: `using Xunit;

namespace Shapes.Shared;

public abstract class SharedBase
{
    [Fact]
    public void SharedInherited() { }
}

public class SharedOwn
{
    [Fact]
    public void Z() { }
}
`,
    expected: ["Shapes.Shared.SharedOwn.Z"],
  },
  X: {
    dir: "tests/X",
    packages: XUNIT,
    refs: ["../Shared/Shared.csproj"],
    source: `using Xunit;

namespace Shapes.X;

public class Plain
{
    [Fact]
    public void A() { }

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    public void T(int x) { Assert.True(x > 0); }

    internal void NotATest() { }
}

public class Outer
{
    public class Inner
    {
        [Fact]
        public void N() { }
    }
}

public abstract class Base
{
    [Fact]
    public void Inherited() { }

    [Fact]
    public virtual void Overridable() { }
}

public class Derived : Base
{
    [Fact]
    public void Own() { }

    public override void Overridable() { }
}

public abstract class GenericBase<T>
{
    [Fact]
    public void G() { }
}

public class Closed : GenericBase<int> { }

public class FromShared : Shapes.Shared.SharedBase { }

public class MyFactAttribute : FactAttribute { }

public class Custom
{
    [MyFact]
    public void C() { }
}

public static class Statics
{
    [Fact]
    public static void S() { }
}
`,
    expected: [
      "Shapes.X.Closed.G",
      "Shapes.X.Custom.C",
      "Shapes.X.Derived.Inherited",
      "Shapes.X.Derived.Overridable",
      "Shapes.X.Derived.Own",
      "Shapes.X.FromShared.SharedInherited",
      "Shapes.X.Outer+Inner.N",
      "Shapes.X.Plain.A",
      "Shapes.X.Plain.T",
      "Shapes.X.Statics.S",
    ],
  },
  N: {
    dir: "tests/N",
    packages: `${TEST_SDK}
    <PackageReference Include="NUnit" Version="4.2.2" />
    <PackageReference Include="NUnit3TestAdapter" Version="4.6.0" />`,
    source: `using NUnit.Framework;

namespace Shapes.N;

public class Plain
{
    [Test]
    public void A() { }

    [TestCase(1)]
    [TestCase(2)]
    public void T(int x) { Assert.That(x, Is.GreaterThan(0)); }

    internal void NotATest() { }
}

public class Outer
{
    public class Inner
    {
        [Test]
        public void N() { }
    }
}

public abstract class Base
{
    [Test]
    public void Inherited() { }
}

public class Derived : Base
{
    [Test]
    public void Own() { }
}

public class MyTestAttribute : TestAttribute { }

public class Custom
{
    [MyTest]
    public void C() { }
}

public class Sourced
{
    private static readonly int[] Data = { 1, 2 };

    [TestCaseSource(nameof(Data))]
    public void S(int x) { Assert.That(x, Is.GreaterThan(0)); }
}
`,
    expected: [
      "Shapes.N.Custom.C",
      "Shapes.N.Derived.Inherited",
      "Shapes.N.Derived.Own",
      "Shapes.N.Outer+Inner.N",
      "Shapes.N.Plain.A",
      "Shapes.N.Plain.T",
      "Shapes.N.Sourced.S",
    ],
  },
  M: {
    dir: "tests/M",
    packages: `${TEST_SDK}
    <PackageReference Include="MSTest.TestFramework" Version="3.6.3" />
    <PackageReference Include="MSTest.TestAdapter" Version="3.6.3" />`,
    source: `using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Shapes.M;

[TestClass]
public class Plain
{
    [TestMethod]
    public void A() { }

    [DataTestMethod]
    [DataRow(1)]
    [DataRow(2)]
    public void T(int x) { Assert.IsTrue(x > 0); }

    internal void NotATest() { }
}

[TestClass]
public class Outer
{
    [TestClass]
    public class Inner
    {
        [TestMethod]
        public void N() { }
    }
}

public abstract class Base
{
    [TestMethod]
    public void Inherited() { }
}

[TestClass]
public class Derived : Base
{
    [TestMethod]
    public void Own() { }
}

public class MyTestMethodAttribute : TestMethodAttribute { }

[TestClass]
public class Custom
{
    [MyTestMethod]
    public void C() { }
}

public class NoTestClass
{
    [TestMethod]
    public void Ignored() { }
}
`,
    expected: [
      "Shapes.M.Custom.C",
      "Shapes.M.Derived.Inherited",
      "Shapes.M.Derived.Own",
      "Shapes.M.Outer+Inner.N",
      "Shapes.M.Plain.A",
      "Shapes.M.Plain.T",
    ],
  },
};

function scaffold(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-metadisc-"));
  for (const [name, p] of Object.entries(PROJECTS)) {
    fs.mkdirSync(path.join(root, p.dir), { recursive: true });
    fs.writeFileSync(
      path.join(root, p.dir, `${name}.csproj`),
      `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <IsPackable>false</IsPackable>
    <TreatWarningsAsErrors>false</TreatWarningsAsErrors>
  </PropertyGroup>
  <ItemGroup>
    ${p.packages}
    ${(p.refs ?? []).map((r) => `<ProjectReference Include="${r}" />`).join("\n    ")}
  </ItemGroup>
</Project>`
    );
    fs.writeFileSync(path.join(root, p.dir, `${name}Tests.cs`), p.source);
  }
  fs.writeFileSync(path.join(root, ".gitignore"), "bin/\nobj/\n");
  // Dated in the past: discovery rows are only cached for sources older than
  // the overlay sync (#16).
  const old = new Date(Date.now() - 120_000);
  for (const [name, p] of Object.entries(PROJECTS)) {
    for (const f of [`${name}.csproj`, `${name}Tests.cs`]) fs.utimesSync(path.join(root, p.dir, f), old, old);
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  return root;
}

test("metadata listing equals the framework listing: xunit, NUnit, MSTest shapes", { timeout: 900_000 }, async () => {
  if (!dotnetOrNull()) return; // no SDK on this machine: nothing to test against
  const root = scaffold();
  const logs: string[] = [];
  const runner = new Runner(root);
  runner.logSink = (m) => {
    logs.push(m);
    console.log(`   ${m.slice(0, 300)}`);
  };
  const rel = (name: string) => `${PROJECTS[name].dir}/${name}.csproj`;
  try {
    await runner.prepare();
    const fast = await runner.discoverAll({ fast: true });
    for (const [name, p] of Object.entries(PROJECTS)) {
      assert.deepEqual(fast[rel(name)], p.expected, `${name}: metadata listing`);
    }
    const cachePath = path.join(cacheDirFor(root), "discovery-cache.json");
    const rowsBefore = JSON.parse(fs.readFileSync(cachePath, "utf8")).projects;
    for (const name of Object.keys(PROJECTS)) {
      assert.ok(rowsBefore[rel(name)]?.unconfirmed, `${name}: listed from metadata, awaiting confirmation`);
    }

    // The frameworks' verdict, through the real listing commands.
    await runner.prepare();
    const confirmed = await runner.confirmDiscovery({});
    assert.ok(confirmed, "there were rows to confirm");
    assert.deepEqual(confirmed!.differences, {}, "metadata and framework listings must agree on every shape");
    for (const [name, p] of Object.entries(PROJECTS)) {
      assert.deepEqual(confirmed!.methods[rel(name)], p.expected, `${name}: framework listing`);
    }
    assert.ok(!logs.some((l) => l.includes("differs from the test framework")), "no mismatch may be logged");
    const rowsAfter = JSON.parse(fs.readFileSync(cachePath, "utf8")).projects;
    for (const name of Object.keys(PROJECTS)) {
      assert.equal(rowsAfter[rel(name)].unconfirmed, undefined, `${name}: confirmed`);
      assert.equal(rowsAfter[rel(name)].mismatch, undefined, `${name}: no mismatch remembered`);
    }
  } finally {
    runner.staticMapper.dispose();
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: root });
    } catch {
      /* ignore */
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

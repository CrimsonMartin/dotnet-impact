/**
 * Fixture repository for file capture (docs/file-capture.md): one test
 * project per framework/host combination, the same scenarios in each.
 * Shared by the end-to-end tests (capture-e2e.test.ts) and the CI matrix
 * (capture-matrix.test.ts). Not a test file itself: exports only.
 *
 * Layout:
 *   src/Lib/Lib.csproj, Lib.cs, Assets/linked.txt   (a product project)
 *   tests/Cap/Cap.csproj, Tests.cs, Data/...        (the test project)
 *
 * Scenarios (class: what it reads):
 *   ReadTests     Data/read.txt in a test
 *   FixtureTests  Data/fixture.txt in a class fixture / OneTimeSetUp / ClassInitialize
 *   RowsTests     every file in Data/rows, enumerated by its data source (theory rows)
 *   CacheA/B      Data/lazy.txt through a static Lazy<T> in a helper type both use
 *   AsyncTests    Data/async.txt after awaits, Data/pool.txt on the thread pool
 *   LinkedTests   Data/linked.txt, linked from src/Lib/Assets/linked.txt
 *   PlainTests    nothing
 * Data/unread.txt is copied to the output and never read.
 * Every read asserts the file's "-v1" content, so writing anything else
 * fails exactly the reading tests.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type CaptureFramework = "xunit2" | "xunit3" | "nunit" | "mstest";
export type CaptureHost = "vstest" | "mtp";

export interface CaptureCombo {
  framework: CaptureFramework;
  host: CaptureHost;
}

/** Every framework/host pair the product supports (xUnit v2 has no Testing Platform runner). */
export const CAPTURE_COMBOS: CaptureCombo[] = [
  { framework: "xunit2", host: "vstest" },
  { framework: "xunit3", host: "vstest" },
  { framework: "xunit3", host: "mtp" },
  { framework: "nunit", host: "vstest" },
  { framework: "nunit", host: "mtp" },
  { framework: "mstest", host: "vstest" },
  { framework: "mstest", host: "mtp" },
];

export const CAPTURE_CLASSES = [
  "Cap.ReadTests",
  "Cap.FixtureTests",
  "Cap.RowsTests",
  "Cap.CacheA",
  "Cap.CacheB",
  "Cap.AsyncTests",
  "Cap.LinkedTests",
  "Cap.PlainTests",
];

const VCS_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

const TEST_SDK = "18.3.0";
const XUNIT2 = "2.9.3";
const XUNIT_VS = "3.1.5";
const XUNIT3 = "4.0.4";
const NUNIT = "4.6.1";
const NUNIT_ADAPTER = "6.2.0";
const MSTEST = "4.1.0";

function packages(c: CaptureCombo): string {
  const ref = (id: string, v: string) => `    <PackageReference Include="${id}" Version="${v}" />`;
  const vstest = c.host === "vstest" ? [ref("Microsoft.NET.Test.Sdk", TEST_SDK)] : [];
  switch (c.framework) {
    case "xunit2":
      return [...vstest, ref("xunit", XUNIT2), ref("xunit.runner.visualstudio", XUNIT_VS)].join("\n");
    case "xunit3":
      return [...vstest, ref("xunit.v3", XUNIT3), ...(c.host === "vstest" ? [ref("xunit.runner.visualstudio", XUNIT_VS)] : [])].join("\n");
    case "nunit":
      return [...vstest, ref("NUnit", NUNIT), ref("NUnit3TestAdapter", NUNIT_ADAPTER)].join("\n");
    case "mstest":
      return [...vstest, ref("MSTest.TestAdapter", MSTEST), ref("MSTest.TestFramework", MSTEST)].join("\n");
  }
}

function hostProps(c: CaptureCombo): string {
  const exe = c.framework === "xunit3" || c.host === "mtp" ? "<OutputType>Exe</OutputType>" : "";
  // xunit.v3 4.x is a Testing Platform app by default, which `dotnet test`
  // on SDK 10+ refuses to run through VSTest.
  if (c.host === "vstest") return c.framework === "xunit3" ? `${exe}<IsTestingPlatformApplication>false</IsTestingPlatformApplication>` : exe;
  const runner =
    c.framework === "nunit"
      ? "<EnableNUnitRunner>true</EnableNUnitRunner>"
      : c.framework === "mstest"
        ? "<EnableMSTestRunner>true</EnableMSTestRunner>"
        : "<UseMicrosoftTestingPlatformRunner>true</UseMicrosoftTestingPlatformRunner>";
  return `${exe}${runner}`;
}

export function captureCsproj(c: CaptureCombo, tfms: string[]): string {
  return `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFrameworks>${tfms.join(";")}</TargetFrameworks>
    <IsPackable>false</IsPackable><IsTestProject>true</IsTestProject>
    <ImplicitUsings>enable</ImplicitUsings><Nullable>disable</Nullable>
    <SuppressTfmSupportBuildWarnings>true</SuppressTfmSupportBuildWarnings>
    <CheckEolTargetFramework>false</CheckEolTargetFramework>
    ${hostProps(c)}
  </PropertyGroup>
  <ItemGroup>
${packages(c)}
  </ItemGroup>
  <ItemGroup>
    <ProjectReference Include="..\\..\\src\\Lib\\Lib.csproj" />
  </ItemGroup>
  <ItemGroup>
    <None Update="Data\\**" CopyToOutputDirectory="PreserveNewest" />
    <None Include="..\\..\\src\\Lib\\Assets\\linked.txt" Link="Data\\linked.txt" CopyToOutputDirectory="PreserveNewest" />
  </ItemGroup>
</Project>
`;
}

const COMMON = `namespace Cap;

static class D
{
    public static string P(params string[] p) => Path.Combine(AppContext.BaseDirectory, "Data", Path.Combine(p));
    public static string Read(params string[] p) => File.ReadAllText(P(p)).Trim();
}

// A process-lifetime cache of a type that is no test class: the first class
// to ask opens the file, the other one never does.
static class SharedCache
{
    static readonly Lazy<string> L = new(() => D.Read("lazy.txt"));
    public static string Value => L.Value;
}
`;

function testsCs(f: CaptureFramework): string {
  switch (f) {
    case "xunit2":
    case "xunit3":
      return `using Xunit;
${COMMON}
public class ReadTests { [Fact] public void Read() => Assert.Equal("read-v1", D.Read("read.txt")); }

public class Fx { public readonly string V = D.Read("fixture.txt"); }
public class FixtureTests : IClassFixture<Fx>
{
    readonly Fx fx;
    public FixtureTests(Fx fx) => this.fx = fx;
    [Fact] public void Fixture() => Assert.Equal("fixture-v1", fx.V);
}

public class RowsTests
{
    public static IEnumerable<object[]> Rows()
    {
        foreach (var f in Directory.GetFiles(D.P("rows")).OrderBy(x => x, StringComparer.Ordinal))
            yield return new object[] { Path.GetFileName(f) };
    }
    [Theory, MemberData(nameof(Rows))] public void Row(string name) => Assert.StartsWith("row", D.Read("rows", name));
}

public class CacheA { [Fact] public void A() => Assert.Equal("lazy-v1", SharedCache.Value); }
public class CacheB { [Fact] public void B() => Assert.Equal("lazy-v1", SharedCache.Value); }

public class AsyncTests
{
    [Fact] public async Task Async() { await Task.Yield(); await Task.Delay(5); Assert.Equal("async-v1", (await File.ReadAllTextAsync(D.P("async.txt"))).Trim()); }
    [Fact] public async Task Pool() { var s = await Task.Run(() => D.Read("pool.txt")); Assert.Equal("pool-v1", s); }
}

public class LinkedTests { [Fact] public void Linked() => Assert.Equal("linked-v1", D.Read("linked.txt")); }
public class PlainTests { [Fact] public void Nothing() => Assert.Equal(2, 1 + 1); }
`;
    case "nunit":
      return `using NUnit.Framework;
[assembly: Parallelizable(ParallelScope.Fixtures)]
[assembly: LevelOfParallelism(4)]
${COMMON}
public class ReadTests { [Test] public void Read() => Assert.That(D.Read("read.txt"), Is.EqualTo("read-v1")); }

public class FixtureTests
{
    string v;
    [OneTimeSetUp] public void Setup() => v = D.Read("fixture.txt");
    [Test] public void Fixture() => Assert.That(v, Is.EqualTo("fixture-v1"));
}

public class RowsTests
{
    static IEnumerable<string> Rows() => Directory.GetFiles(D.P("rows")).OrderBy(x => x, StringComparer.Ordinal).Select(Path.GetFileName).ToList();
    [TestCaseSource(nameof(Rows))] public void Row(string name) => Assert.That(D.Read("rows", name), Does.StartWith("row"));
}

public class CacheA { [Test] public void A() => Assert.That(SharedCache.Value, Is.EqualTo("lazy-v1")); }
public class CacheB { [Test] public void B() => Assert.That(SharedCache.Value, Is.EqualTo("lazy-v1")); }

public class AsyncTests
{
    [Test] public async Task Async() { await Task.Yield(); await Task.Delay(5); Assert.That((await File.ReadAllTextAsync(D.P("async.txt"))).Trim(), Is.EqualTo("async-v1")); }
    [Test] public async Task Pool() { var s = await Task.Run(() => D.Read("pool.txt")); Assert.That(s, Is.EqualTo("pool-v1")); }
}

public class LinkedTests { [Test] public void Linked() => Assert.That(D.Read("linked.txt"), Is.EqualTo("linked-v1")); }
public class PlainTests { [Test] public void Nothing() => Assert.That(1 + 1, Is.EqualTo(2)); }
`;
    case "mstest":
      return `using Microsoft.VisualStudio.TestTools.UnitTesting;
[assembly: Parallelize(Workers = 4, Scope = ExecutionScope.ClassLevel)]
${COMMON}
[TestClass] public class ReadTests { [TestMethod] public void Read() => Assert.AreEqual("read-v1", D.Read("read.txt")); }

[TestClass]
public class FixtureTests
{
    static string v;
    [ClassInitialize] public static void Init(TestContext _) => v = D.Read("fixture.txt");
    [TestMethod] public void Fixture() => Assert.AreEqual("fixture-v1", v);
}

[TestClass]
public class RowsTests
{
    public static IEnumerable<object[]> Rows => Directory.GetFiles(D.P("rows")).OrderBy(x => x, StringComparer.Ordinal).Select(f => new object[] { Path.GetFileName(f) }).ToList();
    [TestMethod, DynamicData(nameof(Rows))] public void Row(string name) => Assert.IsTrue(D.Read("rows", name).StartsWith("row"), name);
}

[TestClass] public class CacheA { [TestMethod] public void A() => Assert.AreEqual("lazy-v1", SharedCache.Value); }
[TestClass] public class CacheB { [TestMethod] public void B() => Assert.AreEqual("lazy-v1", SharedCache.Value); }

[TestClass]
public class AsyncTests
{
    [TestMethod] public async Task Async() { await Task.Yield(); await Task.Delay(5); Assert.AreEqual("async-v1", (await File.ReadAllTextAsync(D.P("async.txt"))).Trim()); }
    [TestMethod] public async Task Pool() { var s = await Task.Run(() => D.Read("pool.txt")); Assert.AreEqual("pool-v1", s); }
}

[TestClass] public class LinkedTests { [TestMethod] public void Linked() => Assert.AreEqual("linked-v1", D.Read("linked.txt")); }
[TestClass] public class PlainTests { [TestMethod] public void Nothing() => Assert.AreEqual(2, 1 + 1); }
`;
  }
}

/** The test project's data files and their "-v1" contents. */
export const CAPTURE_DATA: Record<string, string> = {
  "tests/Cap/Data/read.txt": "read-v1",
  "tests/Cap/Data/fixture.txt": "fixture-v1",
  "tests/Cap/Data/rows/a.txt": "row-a",
  "tests/Cap/Data/rows/b.txt": "row-b",
  "tests/Cap/Data/lazy.txt": "lazy-v1",
  "tests/Cap/Data/async.txt": "async-v1",
  "tests/Cap/Data/pool.txt": "pool-v1",
  "tests/Cap/Data/unread.txt": "unread-v1",
  "src/Lib/Assets/linked.txt": "linked-v1",
};

/** TFMs the visible SDKs can build and the installed runtimes can run (net8.0..net11.0). */
export function availableTfms(dotnet = "dotnet"): string[] {
  let sdks = "";
  let runtimes = "";
  try {
    sdks = execFileSync(dotnet, ["--list-sdks"], { encoding: "utf8" });
    runtimes = execFileSync(dotnet, ["--list-runtimes"], { encoding: "utf8" });
  } catch {
    return [];
  }
  const sdkMajor = Math.max(0, ...[...sdks.matchAll(/^(\d+)\./gm)].map((m) => Number(m[1])));
  const rt = new Set([...runtimes.matchAll(/^Microsoft\.NETCore\.App (\d+)\./gm)].map((m) => Number(m[1])));
  return [8, 9, 10, 11].filter((v) => v <= sdkMajor && rt.has(v)).map((v) => `net${v}.0`);
}

function solution(projects: string[]): string {
  const type = "{9A19103F-16F7-4668-BE54-9A1E7A4F7556}";
  const guid = (i: number) => `{6F1A0D2C-0000-4000-8000-00000000000${i + 1}}`;
  const lines = ["", "Microsoft Visual Studio Solution File, Format Version 12.00", "# Visual Studio Version 17"];
  projects.forEach((p, i) => {
    const name = path.basename(p.replace(/\\/g, "/"), ".csproj");
    lines.push(`Project("${type}") = "${name}", "${p}", "${guid(i)}"`, "EndProject");
  });
  lines.push("Global", "\tGlobalSection(SolutionConfigurationPlatforms) = preSolution", "\t\tDebug|Any CPU = Debug|Any CPU", "\t\tRelease|Any CPU = Release|Any CPU", "\tEndGlobalSection");
  lines.push("\tGlobalSection(ProjectConfigurationPlatforms) = postSolution");
  projects.forEach((_, i) => {
    for (const c of ["Debug", "Release"]) {
      lines.push(`\t\t${guid(i)}.${c}|Any CPU.ActiveCfg = ${c}|Any CPU`, `\t\t${guid(i)}.${c}|Any CPU.Build.0 = ${c}|Any CPU`);
    }
  });
  lines.push("\tEndGlobalSection", "EndGlobal", "");
  return lines.join("\r\n");
}

/** Write the fixture repository (committed, one commit) and return its root. */
export function scaffoldCaptureRepo(c: CaptureCombo, tfms: string[], root?: string): string {
  root ??= fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `impact-capture-${c.framework}-${c.host}-`)));
  const files: Record<string, string> = {
    ...CAPTURE_DATA,
    "src/Lib/Lib.csproj": `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFrameworks>${tfms.join(";")}</TargetFrameworks><ImplicitUsings>enable</ImplicitUsings><Nullable>disable</Nullable><CheckEolTargetFramework>false</CheckEolTargetFramework></PropertyGroup>
</Project>
`,
    "src/Lib/Lib.cs": "namespace Lib;\npublic static class Version { public static string Name => \"lib\"; }\n",
    "tests/Cap/Cap.csproj": captureCsproj(c, tfms),
    "tests/Cap/Tests.cs": testsCs(c.framework),
    ".gitignore": "bin/\nobj/\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  // Written by hand: `dotnet sln add` differs between SDKs (11 adds
  // referenced projects itself and then fails on the duplicate).
  fs.writeFileSync(path.join(root, "Capture.sln"), solution(["src\\Lib\\Lib.csproj", "tests\\Cap\\Cap.csproj"]));
  const run = (cmd: string, args: string[]) =>
    execFileSync(cmd, args, { cwd: root, env: { ...process.env, ...VCS_ENV }, stdio: "ignore" });
  run("git", ["init", "-q"]);
  run("git", ["add", "-A"]);
  run("git", ["commit", "-qm", "capture fixture"]);
  return root;
}

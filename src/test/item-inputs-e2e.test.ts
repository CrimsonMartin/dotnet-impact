import * as assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { RunReport } from "../core/cliRun";
import { cacheDirFor } from "../core/util";
import { dotnetOrNull } from "./deltas-helper";

/**
 * Data files read by tests, real SDK, real processes. The small scaffold
 * plus: test project T0 copies its Data folder (a .txt and a .pdf) to its
 * output; test project T1 references no product project and links T0's
 * Data folder by a glob, a template file of the Core project and a file
 * outside every project. Before: a .txt or .pdf edit came back
 * nothing-affected (exit 0), and the linked template ran only the tests of
 * Core's dependents (T0) and reported a pass while T1's test failed.
 */

const CLI = path.join(__dirname, "..", "cli.js");
const SCAFFOLD = path.join(__dirname, "..", "..", "bench", "scaffold.mjs");
const POSIX = process.platform !== "win32";
const VCS_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cli(cwd: string, args: string[], stdin?: string): Promise<CliResult> {
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env: process.env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.stdin.end(stdin ?? "");
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
}

function oneJson(r: CliResult): RunReport {
  const lines = r.stdout.split("\n").filter((l) => l.length > 0);
  assert.equal(lines.length, 1, `stdout must be exactly one JSON line, got:\n${r.stdout}\nstderr:\n${r.stderr.slice(-3000)}`);
  return JSON.parse(lines[0]);
}

const T1_CSPROJ = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework><IsPackable>false</IsPackable><ImplicitUsings>enable</ImplicitUsings><Nullable>disable</Nullable></PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />
    <PackageReference Include="xunit" Version="2.9.0" />
    <PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" />
  </ItemGroup>
  <ItemGroup>
    <None Include="..\\T0\\Data\\**" LinkBase="Shared" CopyToOutputDirectory="PreserveNewest" />
    <Content Include="..\\..\\src\\Core\\Templates\\template.xml" Link="template.xml" CopyToOutputDirectory="PreserveNewest" />
    <None Include="$(MSBuildThisFileDirectory)..\\..\\shared\\config.json" Link="config.json" CopyToOutputDirectory="PreserveNewest" />
  </ItemGroup>
</Project>
`;

const T0_DATA_TESTS = `using System.IO;
using Xunit;

namespace T0;

public class DataTests
{
    static string Out(params string[] p) => Path.Combine(System.AppContext.BaseDirectory, Path.Combine(p));
    [Fact] public void Rates() => Assert.Equal("1.0", File.ReadAllText(Out("Data", "rates.txt")));
    [Fact] public void Logo() => Assert.Equal("%PDF-1.4 v1", File.ReadAllText(Out("Data", "logo.pdf")));
    // From the source tree, by a relative path up from bin/Debug/net10.0/: never copied.
    [Fact] public void Notes() => Assert.Equal("note-v1", File.ReadAllText(Out("..", "..", "..", "Source", "notes.dat")));
}
`;

const T1_TESTS = `using System.IO;
using Xunit;

namespace T1;

public class LinkedTests
{
    static string Out(params string[] p) => Path.Combine(System.AppContext.BaseDirectory, Path.Combine(p));
    [Fact] public void Rates() => Assert.Equal("1.0", File.ReadAllText(Out("Shared", "rates.txt")));
    [Fact] public void Template() => Assert.Equal("<t>v1</t>", File.ReadAllText(Out("template.xml")));
    [Fact] public void Config() => Assert.Equal("{\\"v\\":1}", File.ReadAllText(Out("config.json")));
}
`;

function scaffold(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-items-e2e-")));
  execFileSync(process.execPath, [SCAFFOLD, root, "small"], { stdio: "ignore" });
  const files: Record<string, string> = {
    "tests/T0/Data/rates.txt": "1.0",
    "tests/T0/Data/logo.pdf": "%PDF-1.4 v1",
    "tests/T0/Source/notes.dat": "note-v1",
    "tests/T0/DataTests.cs": T0_DATA_TESTS,
    "src/Core/Templates/template.xml": "<t>v1</t>",
    "shared/config.json": '{"v":1}',
    "tests/T1/T1.csproj": T1_CSPROJ,
    "tests/T1/LinkedTests.cs": T1_TESTS,
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  const t0 = path.join(root, "tests", "T0", "T0.csproj");
  fs.writeFileSync(
    t0,
    fs
      .readFileSync(t0, "utf8")
      .replace("</Project>", '  <ItemGroup>\n    <None Update="Data\\**" CopyToOutputDirectory="PreserveNewest" />\n  </ItemGroup>\n</Project>')
  );
  execFileSync("dotnet", ["sln", "Bench.sln", "add", "tests/T1/T1.csproj"], { cwd: root, stdio: "ignore" });
  const vcs = (...args: string[]) => execFileSync("git", args, { cwd: root, env: { ...process.env, ...VCS_ENV }, stdio: "ignore" });
  vcs("add", "-A");
  vcs("commit", "-qm", "data files");
  return root;
}

function cleanup(root: string): void {
  fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test(
  "real SDK: data files of any extension and files linked into a second test project run the tests that read them",
  { timeout: 20 * 60_000, skip: !POSIX },
  async () => {
    if (!dotnetOrNull()) return;
    const root = scaffold();
    const write = async (rel: string, text: string) => {
      await tick();
      fs.writeFileSync(path.join(root, rel), text);
    };
    try {
      const map = await cli(root, ["build-map"]);
      assert.equal(map.code, 0, map.stderr.slice(-3000));
      const run = (...files: string[]) => cli(root, ["run", "--strict", "--format", "json", "--no-daemon", ...files]);
      const failing = (r: RunReport) => r.failures.map((f) => f.test).sort();

      // A .txt data file T0 copies to its output and T1 links by a glob:
      // both projects run, both copies are refreshed, both tests fail.
      await write("tests/T0/Data/rates.txt", "9.9");
      const txt = await run("tests/T0/Data/rates.txt");
      const t = oneJson(txt);
      assert.equal(t.status, "failed", `${JSON.stringify(t)}\n${txt.stderr.slice(-3000)}`);
      assert.equal(txt.code, 1);
      assert.deepEqual([...t.fallbackProjects].sort(), ["T0", "T1"]);
      assert.deepEqual(failing(t), ["T0.DataTests.Rates", "T1.LinkedTests.Rates"]);
      assert.match(t.detail ?? "", /tests\/T0\/Data\/rates\.txt -> T0, T1/);

      // Back: green.
      await write("tests/T0/Data/rates.txt", "1.0");
      const back = oneJson(await run("tests/T0/Data/rates.txt"));
      assert.equal(back.status, "passed", JSON.stringify(back));

      // A binary data file (.pdf): copied into the shadow and to the output.
      await write("tests/T0/Data/logo.pdf", "%PDF-1.4 v2");
      const pdf = oneJson(await run("tests/T0/Data/logo.pdf"));
      assert.equal(pdf.status, "failed", JSON.stringify(pdf));
      assert.deepEqual(failing(pdf), ["T0.DataTests.Logo"]);
      await write("tests/T0/Data/logo.pdf", "%PDF-1.4 v1");

      // Read from the source tree by a relative path: the owner runs.
      await write("tests/T0/Source/notes.dat", "note-v2");
      const notes = oneJson(await run("tests/T0/Source/notes.dat"));
      assert.equal(notes.status, "failed", JSON.stringify(notes));
      assert.deepEqual(notes.fallbackProjects, ["T0"]);
      assert.deepEqual(failing(notes), ["T0.DataTests.Notes"]);
      await write("tests/T0/Source/notes.dat", "note-v1");

      // A Core file linked into T1 (which references nothing): Core's
      // dependents and T1 run; T1's failure is reported (was: T0 only, passed).
      await write("src/Core/Templates/template.xml", "<t>v2</t>");
      const linked = await run("src/Core/Templates/template.xml");
      const l = oneJson(linked);
      assert.equal(l.status, "failed", `${JSON.stringify(l)}\n${linked.stderr.slice(-3000)}`);
      assert.equal(linked.code, 1);
      assert.deepEqual([...l.fallbackProjects].sort(), ["T0", "T1"]);
      assert.deepEqual(failing(l), ["T1.LinkedTests.Template"]);
      await write("src/Core/Templates/template.xml", "<t>v1</t>");

      // A file outside every project that T1 links: T1 runs.
      await write("shared/config.json", '{"v":2}');
      const outside = oneJson(await run("shared/config.json"));
      assert.equal(outside.status, "failed", JSON.stringify(outside));
      assert.deepEqual(outside.fallbackProjects, ["T1"]);
      assert.deepEqual(failing(outside), ["T1.LinkedTests.Config"]);

      // An unrelated repository-root file: nothing affected, exit 0.
      await write("notes.txt", "unrelated");
      const unrelated = await run("notes.txt");
      const u = oneJson(unrelated);
      assert.equal(u.status, "nothing-affected", JSON.stringify(u));
      assert.equal(unrelated.code, 0);
      assert.deepEqual(u.fallbackProjects, []);

      // The Claude Code hook: blocks with T1's failure for the linked file
      // outside every project, stays silent for the unrelated one.
      const payload = (file: string) =>
        JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", cwd: root, tool_input: { file_path: path.join(root, file) } });
      const hook = await cli(root, ["hook", "claude-code", "--no-daemon"], payload("shared/config.json"));
      assert.equal(hook.code, 0, hook.stderr.slice(-3000));
      const out = JSON.parse(hook.stdout);
      assert.equal(out.decision, "block", hook.stdout);
      assert.match(out.reason, /LinkedTests/);
      const quiet = await cli(root, ["hook", "claude-code", "--no-daemon"], payload("notes.txt"));
      assert.equal(quiet.code, 0);
      assert.equal(quiet.stdout.trim(), "");
    } finally {
      cleanup(root);
    }
  }
);

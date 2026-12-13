import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { AffectedSet, Runner } from "../core/runner";
import { cacheDirFor } from "../core/util";
import { SessionRunner } from "../core/vstestSession";
import { dotnetOrNull } from "./deltas-helper";

/**
 * A build superseded mid-compile (a newer save, a save preempting the
 * startup warm-up) used to be killed. Killing the msbuild client does not
 * stop the compile: the MSBuild server and the compiler server finish it and
 * write the assembly seconds later — from the sources as they were before
 * the superseding save. That late output is NEWER than the edited source, so
 * the next build finds the project up to date, skips the compile, and the
 * tests run the previous edit: green on code that is no longer on disk.
 * (Seen in CI as "save after a warm-up cancelled at 600ms must be RED".)
 *
 * The library carries a large generated file so its compile takes seconds:
 * the abort lands inside the compile every time, not once in a while.
 */

const CALC = `namespace Demo;

public static class Calc
{
    public static int Twice(int x)
    {
        return x * 2;
    }
}
`;

const TESTS = `using Xunit;

namespace Demo.Tests;

public class CalcTests
{
    [Fact]
    public void Doubles() => Assert.Equal(8, Demo.Calc.Twice(4));
}
`;

const CALC_REL = "src/Lib/Calc.cs";
const TESTS_REL = "tests/Demo.Tests/Demo.Tests.csproj";

function scaffold(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-superseded-"));
  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  };
  write(
    "src/Lib/Lib.csproj",
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n'
  );
  write(CALC_REL, CALC);
  const slow: string[] = ["using System.Linq;", "namespace Demo.Generated;"];
  for (let i = 0; i < 6000; i++) {
    slow.push(
      `public static class C${i} { public static int F(int x) { var a = x + ${i}; var b = a * 2; ` +
        `return Enumerable.Range(0, b).Select(v => v + a).Where(v => v % 3 == ${i % 3}).Sum(); } }`
    );
  }
  write("src/Lib/Generated.cs", slow.join("\n") + "\n");
  write(
    TESTS_REL,
    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework><IsPackable>false</IsPackable></PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />
    <PackageReference Include="xunit" Version="2.9.0" />
    <PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" />
    <ProjectReference Include="../../src/Lib/Lib.csproj" />
  </ItemGroup>
</Project>
`
  );
  write("tests/Demo.Tests/CalcTests.cs", TESTS);
  write(".gitignore", "bin/\nobj/\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "demo");
  return root;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a build superseded mid-compile cannot make the next build skip the newer edit", { timeout: 900_000 }, () =>
  supersededBuild(false));

// The CLI ends a run on --timeout (or a signal) by killing its whole process
// tree, the build included. The build is then not waited for; it is marked
// as cut off, and the next build cleans up after it before compiling.
test("a build killed mid-compile is redone from scratch by the next build", { timeout: 900_000 }, () =>
  supersededBuild(true));

async function supersededBuild(killed: boolean): Promise<void> {
  const dotnet = dotnetOrNull();
  if (!dotnet || (killed && process.platform === "win32")) return; // no SDK; the kill uses pkill

  const root = scaffold();
  const calc = path.join(root, CALC_REL);
  const ext = path.join(__dirname, "..", "..");
  const logs: string[] = [];
  const log = (m: string) => {
    logs.push(m);
    console.log(`   [log] ${m.split("\n")[0]}`);
  };
  const runner = new Runner(root);
  runner.logSink = log;
  runner.sessions = new SessionRunner(root, path.join(ext, "helper"), log, undefined);
  const affected = (changed: string[]): AffectedSet => ({
    classes: ["Demo.Tests.CalcTests"],
    fallbackProjects: [],
    changedFiles: changed,
    classOwners: { "Demo.Tests.CalcTests": TESTS_REL },
  });
  const failed = (res: Awaited<ReturnType<Runner["runAffected"]>>) =>
    res.outcomes.filter((o) => !o.passed && !o.skipped).map((o) => o.method);

  try {
    // First session state: restored, built, green.
    const shadow = await runner.prepare();
    execFileSync(dotnet, ["build", path.join(shadow.dir, TESTS_REL), "--nologo", "-v", "quiet"], {
      cwd: shadow.dir,
      stdio: "pipe",
      timeout: 600_000,
      env: { ...process.env, MSBUILDTERMINALLOGGER: "off" },
    });
    const first = await runner.runAffected(affected([]));
    assert.equal(first.ok, true, `initial run must be green: ${first.output.slice(-400)}`);

    // Save A: a harmless edit. Its build is superseded while the library is
    // compiling (the binlog appears when msbuild starts on the project).
    fs.writeFileSync(calc, CALC.replace("return x * 2;", "return x * 2; // save A"));
    await runner.prepare();
    const binlog = path.join(cacheDirFor(root), "binlogs", "Lib.binlog");
    const before = fs.existsSync(binlog) ? fs.statSync(binlog).mtimeMs : 0;
    const abort = new AbortController();
    const tA = Date.now();
    const saveA = runner.runAffected(affected([CALC_REL]), abort.signal);
    for (let i = 0; i < 600 && !(fs.existsSync(binlog) && fs.statSync(binlog).mtimeMs !== before); i++) await sleep(50);
    await sleep(1200);
    abort.abort();
    if (killed) {
      try {
        execFileSync("pkill", ["-KILL", "-f", path.join(shadow.dir, "src", "Lib", "Lib.csproj")]);
      } catch {
        /* nothing matched: the build was past its client already */
      }
    }
    const superseded = await saveA;
    assert.equal(superseded.cancelled, true);
    log(`>> save A superseded; its run returned after ${Date.now() - tA}ms`);

    // Save B: the breaking edit, synced into the shadow right away. Then a
    // few seconds pass before its build starts — in the extension that is
    // the cold-start proof and the refused delta; here, a pause.
    fs.writeFileSync(calc, CALC.replace("x * 2", "x * 3"));
    await runner.prepare();
    await sleep(12_000);
    const saveB = await runner.runAffected(affected([CALC_REL]));
    assert.ok(saveB.outcomes.length > 0, "the tests must have run");
    assert.deepEqual(
      failed(saveB).map((m) => m.split(".").pop()),
      ["Doubles"],
      `save B's edit is on disk and must be RED: outcomes=${JSON.stringify(saveB.outcomes.map((o) => [o.method, o.passed]))} ` +
        `(${logs.filter((l) => l.startsWith("timing:")).pop()})`
    );

    // And the fix reads green.
    fs.writeFileSync(calc, CALC);
    await runner.prepare();
    const fixed = await runner.runAffected(affected([CALC_REL]));
    assert.equal(failed(fixed).length, 0, `fix must be green, got [${failed(fixed)}]`);
  } finally {
    runner.sessions?.dispose(true);
    await sleep(500);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

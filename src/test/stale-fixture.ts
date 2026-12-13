import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HotPatcher } from "../core/hotpatch";
import { AffectedSet, Runner } from "../core/runner";
import { cacheDirFor } from "../core/util";
import { SessionRunner } from "../core/vstestSession";

/**
 * Shared fixture for the stale-result tests (stale-dependency-copy,
 * unaccounted-changes, reset-live-hosts, replaced-testhost, warm-paths). Not a test file itself
 * — the runner's glob only picks up *.test.js.
 *
 *   src/LibA   Calc.cs, Helper.cs      <- tests/ATests, tests/A2Tests
 *   src/LibB   Greeter.cs              <- tests/BTests
 *
 * Two test projects share LibA, so a build for one of them leaves the other
 * with its own copy of LibA.dll; BTests shares nothing with them, so a build
 * of LibA's closure is "a build outside BTests' closure".
 */

export const CALC = `namespace Demo;

public static class Calc
{
    public static int Twice(int x)
    {
        return Helper.Scale(x);
    }
}
`;

export const HELPER = `namespace Demo;

public static class Helper
{
    public static int Scale(int x)
    {
        return x * 2;
    }
}
`;

export const GREETER = `namespace Demo;

public static class Greeter
{
    public static string Greet(string name)
    {
        return "hello " + name;
    }
}
`;

export const A_TESTS = `using Xunit;

namespace Demo.ATests;

public class CalcTests
{
    [Fact]
    public void Doubles() => Assert.Equal(8, Demo.Calc.Twice(4));
}
`;

export const A2_TESTS = `using Xunit;

namespace Demo.A2Tests;

public class MoreCalcTests
{
    [Fact]
    public void Still_doubles()
    {
        var expected = 6;
        Assert.Equal(expected, Demo.Calc.Twice(3));
    }
}
`;

export const B_TESTS = `using Xunit;

namespace Demo.BTests;

public class GreeterTests
{
    [Fact]
    public void Greets()
    {
        var expected = "hello bob";
        Assert.Equal(expected, Demo.Greeter.Greet("bob"));
    }
}
`;

const LIB_CSPROJ = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
  </PropertyGroup>
</Project>
`;

const testCsproj = (lib: string) => `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <IsPackable>false</IsPackable>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />
    <PackageReference Include="xunit" Version="2.9.0" />
    <PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" />
  </ItemGroup>
  <ItemGroup>
    <ProjectReference Include="../../src/${lib}/${lib}.csproj" />
  </ItemGroup>
</Project>
`;

export const CALC_REL = "src/LibA/Calc.cs";
export const HELPER_REL = "src/LibA/Helper.cs";
export const GREETER_REL = "src/LibB/Greeter.cs";
export const A_TESTS_REL = "tests/ATests/ATests.csproj";
export const A2_TESTS_REL = "tests/A2Tests/A2Tests.csproj";
export const B_TESTS_REL = "tests/BTests/BTests.csproj";
export const A_TESTS_FILE = "tests/ATests/CalcTests.cs";
export const A2_TESTS_FILE = "tests/A2Tests/MoreCalcTests.cs";
export const B_TESTS_FILE = "tests/BTests/GreeterTests.cs";

export const A_CLASS = "Demo.ATests.CalcTests";
export const A2_CLASS = "Demo.A2Tests.MoreCalcTests";
export const B_CLASS = "Demo.BTests.GreeterTests";
export const ALL_CLASSES = [A_CLASS, A2_CLASS, B_CLASS];

const OWNERS: Record<string, string> = {
  [A_CLASS]: A_TESTS_REL,
  [A2_CLASS]: A2_TESTS_REL,
  [B_CLASS]: B_TESTS_REL,
};

export function scaffold(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-stale-"));
  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  };
  write("src/LibA/LibA.csproj", LIB_CSPROJ);
  write(CALC_REL, CALC);
  write(HELPER_REL, HELPER);
  write("src/LibB/LibB.csproj", LIB_CSPROJ);
  write(GREETER_REL, GREETER);
  write(A_TESTS_REL, testCsproj("LibA"));
  write(A_TESTS_FILE, A_TESTS);
  write(A2_TESTS_REL, testCsproj("LibA"));
  write(A2_TESTS_FILE, A2_TESTS);
  write(B_TESTS_REL, testCsproj("LibB"));
  write(B_TESTS_FILE, B_TESTS);
  write(".gitignore", "bin/\nobj/\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "demo");
  return root;
}

export interface SaveResult {
  res: Awaited<ReturnType<Runner["runAffected"]>>;
  /** Methods that ran and failed (skips excluded), sorted. */
  failed: string[];
  /** Methods that ran and passed. */
  passed: string[];
  skipped: string[];
  /** "method: first line of the failure message" for every failed test. */
  why: string[];
  timing: string;
  logs: string[];
}

export const has = (names: string[], part: string): boolean => names.some((n) => n.includes(part));

/** One "VS Code window": everything a session holds in memory, on one repo. */
export class Session {
  readonly logs: string[] = [];
  readonly runner: Runner;
  readonly hot: HotPatcher;

  private constructor(readonly root: string) {
    const ext = path.join(__dirname, "..", "..");
    const log = (m: string) => {
      this.logs.push(m);
      console.log(`   [log] ${m.split("\n")[0]}`);
    };
    this.runner = new Runner(root);
    this.runner.logSink = log;
    this.hot = new HotPatcher(root, path.join(ext, "helper-deltas"), path.join(ext, "helper-hotpatch"), log);
    this.runner.sessions = new SessionRunner(root, path.join(ext, "helper"), log, this.hot.runsettingsFile);
  }

  static async open(root: string): Promise<Session> {
    const s = new Session(root);
    assert.equal(await s.hot.prepareRunsettings(), true, "hot-patch hook must build");
    s.runner.hotpatch = s.hot;
    await s.runner.prepare();
    return s;
  }

  /**
   * What a first session leaves behind: discovery's build of the test
   * projects (restore included), a first full run that records the build
   * stamps, and one real edit per library and per test project — the builds
   * that write their hot-patch baselines. Ends with every test project
   * hosted, everything green and nothing hot-patched.
   */
  async firstEverSession(dotnet: string): Promise<void> {
    const shadow = await this.runner.prepare();
    for (const rel of [A_TESTS_REL, A2_TESTS_REL, B_TESTS_REL]) {
      execFileSync(dotnet, ["build", path.join(shadow.dir, rel), "--nologo", "-v", "quiet"], {
        cwd: shadow.dir,
        stdio: "pipe",
        timeout: 300_000,
        env: { ...process.env, MSBUILDTERMINALLOGGER: "off" },
      });
    }
    const first = await this.run(ALL_CLASSES);
    assert.equal(first.res.ok, true, `initial suite must be green: ${first.res.output.slice(-400)}`);
    assert.equal(first.passed.length, 3);
    for (const rel of [CALC_REL, GREETER_REL, A_TESTS_FILE, A2_TESTS_FILE, B_TESTS_FILE]) {
      const abs = path.join(this.root, rel);
      fs.writeFileSync(abs, fs.readFileSync(abs, "utf8") + "// built\n");
    }
    const built = await this.save([CALC_REL, GREETER_REL, A_TESTS_FILE, A2_TESTS_FILE, B_TESTS_FILE], ALL_CLASSES);
    assert.match(built.timing, /fastpath=miss/, "no baseline yet: the first edit builds");
    assert.equal(built.failed.length, 0);
    assert.equal(built.passed.length, 3);
  }

  /** The current content of a fixture file with one replacement applied. */
  edit(rel: string, from: string, to: string): void {
    const abs = path.join(this.root, rel);
    const before = fs.readFileSync(abs, "utf8");
    assert.ok(before.includes(from), `${rel} does not contain ${JSON.stringify(from)}`);
    fs.writeFileSync(abs, before.replace(from, to));
  }

  /** A save: `changed` are the files the editor reported, `classes` what the map selected. */
  async save(changed: string[], classes: string[] = ALL_CLASSES, signal?: AbortSignal): Promise<SaveResult> {
    const affected: AffectedSet = {
      classes,
      fallbackProjects: [],
      changedFiles: changed,
      classOwners: OWNERS,
    };
    const mark = this.logs.length;
    await this.runner.prepare();
    const res = await this.runner.runAffected(affected, signal);
    const logs = this.logs.slice(mark);
    const names = (pick: (o: (typeof res.outcomes)[number]) => boolean) =>
      res.outcomes.filter(pick).map((o) => o.method).sort();
    return {
      res,
      failed: names((o) => !o.passed && !o.skipped),
      passed: names((o) => o.passed && !o.skipped),
      skipped: names((o) => o.skipped === true),
      why: res.outcomes
        .filter((o) => !o.passed && !o.skipped)
        .map((o) => `${o.method}: ${(o.message ?? "").split("\n").slice(0, 6).join(" / ")}`),
      timing: logs.find((l) => l.startsWith("timing:")) ?? "",
      logs,
    };
  }

  /** An explicit run from the tree: no changed files, always the build path. */
  run(classes: string[]): Promise<SaveResult> {
    return this.save([], classes);
  }

  /** Pids of the testhosts registered with the hot-patch hook and still alive. */
  hostPids(): number[] {
    try {
      return fs
        .readdirSync(path.join(cacheDirFor(this.root), "hotpatch-hosts"))
        .map(Number)
        .filter((pid) => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        });
    } catch {
      return [];
    }
  }

  /** The live testhost that has `testDllName` on its command line (Linux/macOS: via ps). */
  hostPidFor(testDllName: string): number | undefined {
    for (const pid of this.hostPids()) {
      try {
        const cmd = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
        if (cmd.includes(testDllName)) return pid;
      } catch {
        /* gone */
      }
    }
    return undefined;
  }

  shadowOut(testProject: string, file: string): string {
    return path.join(cacheDirFor(this.root), "shadow", "tests", testProject, "bin", "Debug", "net10.0", file);
  }

  /** Close the window and remove the fixture and its cache. */
  async close(): Promise<void> {
    await this.stop();
    fs.rmSync(this.root, { recursive: true, force: true });
    fs.rmSync(cacheDirFor(this.root), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  /** Close the window: every process dies, the cache directory stays for the next session. */
  async stop(): Promise<void> {
    this.runner.sessions?.dispose(true);
    this.runner.staticMapper?.dispose?.();
    this.hot.dispose();
    for (let i = 0; i < 50 && this.hostPids().length > 0; i++) await new Promise((r) => setTimeout(r, 100));
    for (const pid of this.hostPids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  }
}

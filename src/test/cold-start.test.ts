import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { HotPatcher } from "../core/hotpatch";
import { Runner, AffectedSet } from "../core/runner";
import { cacheDirFor } from "../core/util";
import { SessionRunner } from "../core/vstestSession";
import { warmOrder } from "../core/warm";
import { dotnetOrNull } from "./deltas-helper";

/**
 * Reusing the previous session's build on the first save (and the opt-in
 * warm start built on the same proof), end to end: real git repo, real
 * builds, real testhosts, and "sessions" that end the way closing VS Code
 * ends them — every process gone, only the cache directory left.
 *
 * Two things are asserted throughout, in this order of importance:
 *   1. the verdict is never stale: an edit that breaks a test turns it RED
 *      whichever path the save takes, including edits made while "closed";
 *   2. the path is the expected one: fast path when the cache provably still
 *      is the code on disk, build path whenever it is not.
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

const GREETER = `namespace Demo;

public static class Greeter
{
    public static string Greet(string name)
    {
#if SHOUT
        return "HELLO " + name;
#else
        return "hello " + name;
#endif
    }
}
`;

const CALC_TESTS = `using Xunit;

namespace Demo.CalcTests;

public class CalcTests
{
    [Fact]
    public void Doubles() => Assert.Equal(8, Demo.Calc.Twice(4));
}
`;

const GREETER_TESTS = `using Xunit;

namespace Demo.GreeterTests;

public class GreeterTests
{
    [Fact]
    public void Greets() => Assert.Equal("hello bob", Demo.Greeter.Greet("bob"));

    [Fact]
    public void Still_doubles() => Assert.Equal(6, Demo.Calc.Twice(3));
}
`;

const LIB_CSPROJ = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
  </PropertyGroup>
</Project>
`;

const TEST_CSPROJ = `<Project Sdk="Microsoft.NET.Sdk">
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
    <ProjectReference Include="../../src/Lib/Lib.csproj" />
  </ItemGroup>
</Project>
`;

const CALC_REL = "src/Lib/Calc.cs";
const GREETER_REL = "src/Lib/Greeter.cs";
const CALC_TESTS_REL = "tests/CalcTests/CalcTests.csproj";
const GREETER_TESTS_REL = "tests/GreeterTests/GreeterTests.csproj";

function scaffold(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-cold-start-"));
  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  };
  write("src/Lib/Lib.csproj", LIB_CSPROJ);
  write(CALC_REL, CALC);
  write(GREETER_REL, GREETER);
  write(CALC_TESTS_REL, TEST_CSPROJ);
  write("tests/CalcTests/CalcTests.cs", CALC_TESTS);
  write(GREETER_TESTS_REL, TEST_CSPROJ);
  write("tests/GreeterTests/GreeterTests.cs", GREETER_TESTS);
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

/** One "VS Code window": everything a session holds in memory, on one repo. */
class Session {
  readonly logs: string[] = [];
  readonly runner: Runner;
  private readonly hot: HotPatcher;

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
    s.runner.reusePreviousBuild = true; // dotnetImpact.reusePreviousBuild, on
    await s.runner.prepare();
    return s;
  }

  /**
   * What activation leaves behind before the first save: discovery's build
   * of the test projects (restore included, no baselines), a first run that
   * records the build stamps, and one real edit of the library — the build
   * that writes its hot-patch baseline.
   */
  async firstEverSession(dotnet: string): Promise<void> {
    const shadow = await this.runner.prepare();
    for (const rel of [CALC_TESTS_REL, GREETER_TESTS_REL]) {
      execFileSync(dotnet, ["build", path.join(shadow.dir, rel), "--nologo", "-v", "quiet"], {
        cwd: shadow.dir,
        stdio: "pipe",
        timeout: 300_000,
        env: { ...process.env, MSBUILDTERMINALLOGGER: "off" },
      });
    }
    const first = await this.save([]);
    assert.equal(first.res.ok, true, "initial suite must be green");
    assert.equal(first.ran, 3);
    assert.match(first.timing, /fastpath=off/);
    fs.writeFileSync(path.join(this.root, CALC_REL), CALC.replace("return x * 2;", "return x * 2; // built"));
    const built = await this.save([CALC_REL]);
    assert.match(built.timing, /fastpath=miss/, "no baseline yet: the first edit builds");
    assert.equal(built.failed.length, 0);
  }

  /** End on a real build, like a session whose last save took the build path. */
  async settle(): Promise<void> {
    await this.runner.prepare();
    const built = await this.runner.buildShadowProjects([CALC_TESTS_REL, GREETER_TESTS_REL]);
    assert.equal(built.ok, true, "settling build must succeed");
  }

  /** A save of `changed` that affects both test classes (or just `only`). */
  async save(changed: string[], signal?: AbortSignal, only?: string[]) {
    const affected: AffectedSet = {
      classes: only ?? ["Demo.CalcTests.CalcTests", "Demo.GreeterTests.GreeterTests"],
      fallbackProjects: [],
      changedFiles: changed,
      classOwners: {
        "Demo.CalcTests.CalcTests": CALC_TESTS_REL,
        "Demo.GreeterTests.GreeterTests": GREETER_TESTS_REL,
      },
    };
    const mark = this.logs.length;
    await this.runner.prepare();
    const res = await this.runner.runAffected(affected, signal);
    const logs = this.logs.slice(mark);
    return {
      res,
      failed: res.outcomes.filter((o) => !o.passed && !o.skipped).map((o) => o.method).sort(),
      ran: res.outcomes.length,
      timing: logs.find((l) => l.startsWith("timing:")) ?? "",
      logs,
    };
  }

  liveHosts(): number {
    try {
      return fs.readdirSync(path.join(cacheDirFor(this.root), "hotpatch-hosts")).filter((pid) => {
        try {
          process.kill(Number(pid), 0);
          return true;
        } catch {
          return false;
        }
      }).length;
    } catch {
      return 0;
    }
  }

  /** Close the window: every process dies, the cache directory stays. */
  async close(): Promise<void> {
    this.runner.sessions?.dispose(true);
    this.runner.staticMapper?.dispose?.();
    this.hot.dispose();
    // Let the testhosts go before the next session counts live hosts.
    for (let i = 0; i < 50 && this.liveHosts() > 0; i++) await new Promise((r) => setTimeout(r, 100));
  }
}

const has = (names: string[], part: string): boolean => names.some((n) => n.includes(part));

test("first save after a reopen: fast path only when the previous build provably matches", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return; // no SDK on this machine: nothing to test against

  const root = scaffold();
  const calc = path.join(root, CALC_REL);
  const greeter = path.join(root, GREETER_REL);
  let session = await Session.open(root);
  const reopen = async () => {
    await session.close();
    session = await Session.open(root);
    assert.equal(session.liveHosts(), 0, "a reopened session starts with no testhost");
  };

  try {
    // ---- session 1: the build that later sessions may reuse ----
    await session.firstEverSession(dotnet);

    // ---- nothing changed while closed: the first save is a hot patch ----
    await reopen();
    {
      fs.writeFileSync(calc, CALC.replace("x * 2", "x * 3"));
      const broken = await session.save([CALC_REL]);
      assert.match(broken.timing, /fastpath=hit/, `first save must reuse the previous build: ${broken.logs.join(" | ")}`);
      assert.ok(broken.logs.some((l) => l.includes("previous build verified")));
      assert.ok(has(broken.failed, "Doubles") && has(broken.failed, "Still_doubles"),
        `the breaking edit must be RED in both test projects, got [${broken.failed}]`);
      assert.ok(!has(broken.failed, "Greets"));

      // Same content the dlls were built from, written anew: green again.
      fs.writeFileSync(calc, CALC.replace("x * 2", "x  *  2"));
      const fixed = await session.save([CALC_REL]);
      assert.match(fixed.timing, /fastpath=hit/);
      assert.equal(fixed.failed.length, 0, `fix must be green, got [${fixed.failed}]`);
    }

    // ---- the last session's edits were only ever hot-patched ----
    // Calc.cs differs from the dll on disk, and is the file being saved: the
    // delta carries the whole difference, whichever path is taken.
    await reopen();
    {
      fs.writeFileSync(calc, CALC.replace("x * 2", "x * 5"));
      const broken = await session.save([CALC_REL]);
      assert.ok(has(broken.failed, "Doubles"), `must be RED, got [${broken.failed}] (${broken.timing})`);
      fs.writeFileSync(calc, CALC);
      assert.equal((await session.save([CALC_REL])).failed.length, 0);
    }

    // ---- another file changed while closed: build path ----
    // Greeter.cs is edited behind the tool's back; the new session's first
    // save names only Calc.cs. A delta against the old baseline would carry
    // Calc.cs alone and Greets would stay green on the old Greeter.
    await session.close();
    fs.writeFileSync(greeter, GREETER.replace('"hello "', '"howdy "'));
    session = await Session.open(root);
    {
      fs.writeFileSync(calc, CALC.replace("x * 2", "x  * 2"));
      const save = await session.save([CALC_REL]);
      assert.match(save.timing, /fastpath=miss/, `a file changed while closed must force a build: ${save.logs.join(" | ")}`);
      assert.ok(save.logs.some((l) => /cold start: .*using build path/.test(l)));
      assert.ok(has(save.failed, "Greets"), `the change made while closed must be RED, got [${save.failed}]`);
      assert.ok(!has(save.failed, "Doubles"));

      fs.writeFileSync(greeter, GREETER);
      const fixed = await session.save([GREETER_REL]);
      assert.equal(fixed.failed.length, 0, `restored Greeter must be green, got [${fixed.failed}]`);
    }

    // Settle on a real build so the next scenarios start from a clean cache.
    await reopen();
    fs.writeFileSync(calc, CALC.replace("return x * 2;", "return x * 2; // settled"));
    {
      session.runner.reusePreviousBuild = false; // the default: a cold save builds
      const settle = await session.save([CALC_REL, GREETER_REL]);
      assert.match(settle.timing, /fastpath=miss/, "reusePreviousBuild=false must build");
      assert.equal(settle.failed.length, 0);
      session.runner.reusePreviousBuild = true;
    }

    // ---- the dll was rebuilt behind the baseline's back: build path ----
    // Same sources, same references, different program: an out-of-band build
    // with a preprocessor symbol. Every stamp still matches; only the dll's
    // identity gives it away. Running it would turn Greets red ("HELLO").
    await session.close();
    {
      const shadowLib = path.join(cacheDirFor(root), "shadow", "src", "Lib", "Lib.csproj");
      assert.ok(fs.existsSync(shadowLib), "shadow layout changed; update this test");
      execFileSync(
        dotnet,
        ["msbuild", shadowLib, "-t:Build", "-p:BuildProjectReferences=false", "-p:DefineConstants=SHOUT", "-restore:false", "-nologo", "-v:q"],
        { cwd: path.dirname(shadowLib), stdio: "pipe", timeout: 300_000, env: { ...process.env, MSBUILDTERMINALLOGGER: "off" } }
      );
    }
    session = await Session.open(root);
    {
      fs.writeFileSync(calc, CALC.replace("return x * 2;", "return x * 2; // settled again"));
      const save = await session.save([CALC_REL]);
      assert.match(save.timing, /fastpath=miss/, `a rebuilt dll must force a build: ${save.logs.join(" | ")}`);
      assert.ok(
        save.logs.some((l) => /cold start: .*(rebuilt after its baseline|baseline mismatch)/.test(l)),
        `the refusal must name the dll: ${save.logs.join(" | ")}`
      );
      assert.equal(save.failed.length, 0, `the rebuild must restore the real program, got [${save.failed}]`);
    }

    // ---- idle release: hot-patched edits must survive the processes ----
    {
      fs.writeFileSync(calc, CALC.replace("x * 2", "x * 7"));
      const broken = await session.save([CALC_REL]);
      assert.match(broken.timing, /fastpath=hit/);
      assert.ok(has(broken.failed, "Doubles"));

      session.runner.releaseWarmProcesses();
      for (let i = 0; i < 50 && session.liveHosts() > 0; i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(session.liveHosts(), 0, "idle release must stop every testhost");

      // Greeter is saved next; Calc.cs still holds the x * 7 that only ever
      // existed as a delta in the hosts that are now gone.
      fs.writeFileSync(greeter, GREETER.replace("#else", "#else // touched"));
      const after = await session.save([GREETER_REL]);
      assert.ok(has(after.failed, "Doubles") && has(after.failed, "Still_doubles"),
        `the earlier breaking edit must still be RED after an idle release, got [${after.failed}] (${after.timing})`);

      fs.writeFileSync(calc, CALC);
      assert.equal((await session.save([CALC_REL])).failed.length, 0);
    }
  } finally {
    await session.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  }
});

test("warm start: bounded, cancellable, and never a stale verdict", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return;

  const root = scaffold();
  const calc = path.join(root, CALC_REL);
  let session = await Session.open(root);
  const reopen = async () => {
    await session.close();
    session = await Session.open(root);
  };

  try {
    await session.firstEverSession(dotnet);

    // ---- warm start, then the first save is already a hot patch ----
    await reopen();
    {
      const warm = await session.runner.warmStart({ maxHosts: 4 });
      assert.equal(warm.hosts, 2, `both test projects must be warmed: ${JSON.stringify(warm)}`);
      assert.ok(warm.baselines >= 1, `the library's baseline must be verified and loaded: ${JSON.stringify(warm)}`);
      assert.equal(session.liveHosts(), 2);
      assert.ok(session.logs.some((l) => /^warm start: 2 hosts, \d+ baselines in \d+ ms/.test(l)));

      fs.writeFileSync(calc, CALC.replace("x * 2", "x * 3"));
      const broken = await session.save([CALC_REL]);
      assert.match(broken.timing, /fastpath=hit/);
      assert.ok(has(broken.failed, "Doubles") && has(broken.failed, "Still_doubles"), `got [${broken.failed}]`);
      fs.writeFileSync(calc, CALC);
      assert.equal((await session.save([CALC_REL])).failed.length, 0);
    }

    // ---- edits that were only ever hot-patched are not in the dlls ----
    // The session above ended on deltas: Calc.cs is newer than the build.
    // Nothing may be warmed on dlls that are not the source...
    await reopen();
    {
      const warm = await session.runner.warmStart({ maxHosts: 4, build: false });
      assert.equal(warm.hosts, 0, `unbuilt edits must leave the session cold: ${JSON.stringify(warm)}`);
      assert.equal(session.liveHosts(), 0);
    }
    // ...so the warm-up builds what is behind first, and then the proof holds.
    {
      const warm = await session.runner.warmStart({ maxHosts: 4 });
      assert.equal(warm.hosts, 2, `the warm-up must catch the build up: ${JSON.stringify(warm)}`);
      assert.ok(session.logs.some((l) => /warm start: \d+ test project\(s\) were behind their sources — rebuilt/.test(l)));
      fs.writeFileSync(calc, CALC.replace("x * 2", "x * 9"));
      const broken = await session.save([CALC_REL]);
      assert.match(broken.timing, /fastpath=hit/);
      assert.ok(has(broken.failed, "Doubles") && has(broken.failed, "Still_doubles"), `got [${broken.failed}]`);
      fs.writeFileSync(calc, CALC);
      assert.equal((await session.save([CALC_REL])).failed.length, 0);
      await session.settle();
    }

    // ---- host limit: the project left cold is warmed by the save that needs it ----
    await reopen();
    {
      const warm = await session.runner.warmStart({ maxHosts: 1 });
      assert.equal(warm.hosts, 1);
      assert.ok(warm.skipped.some((s) => s.reason === "host limit"), JSON.stringify(warm));
      assert.equal(session.liveHosts(), 1);

      fs.writeFileSync(calc, CALC.replace("x * 2", "x * 3"));
      const broken = await session.save([CALC_REL]);
      // The un-warmed project's host must not come up on the pre-edit dll
      // after the delta went to the other one.
      assert.ok(has(broken.failed, "Doubles") && has(broken.failed, "Still_doubles"),
        `both projects must see the edit, got [${broken.failed}] (${broken.timing})`);
      assert.equal(session.liveHosts(), 2);
      fs.writeFileSync(calc, CALC);
      assert.equal((await session.save([CALC_REL])).failed.length, 0);
    }

    // ---- a save preempts the warm-up, at any point ----
    for (const delayMs of [0, 150, 600, 1500]) {
      await session.settle();
      await reopen();
      const abort = new AbortController();
      // Every other round also leaves a build to catch up on, so the abort
      // lands in the build as well as in the loads and the host starts.
      if (delayMs !== 150) fs.writeFileSync(calc, CALC.replace("return x * 2;", `return x * 2; // ${delayMs}`));
      const warming = session.runner.warmStart({ maxHosts: 4, signal: abort.signal });
      await new Promise((r) => setTimeout(r, delayMs));
      abort.abort();
      const warm = await warming;
      fs.writeFileSync(calc, CALC.replace("x * 2", `x * ${3 + delayMs}`));
      const broken = await session.save([CALC_REL]);
      assert.ok(has(broken.failed, "Doubles") && has(broken.failed, "Still_doubles"),
        `save after a warm-up cancelled at ${delayMs}ms must be RED, got [${broken.failed}] ` +
          `(${broken.timing}; warm=${JSON.stringify(warm)})`);
      fs.writeFileSync(calc, CALC);
      const fixed = await session.save([CALC_REL]);
      assert.equal(fixed.failed.length, 0, `and green again, got [${fixed.failed}]`);
    }

    // ---- a stale tree is never warmed ----
    await session.settle();
    await session.close();
    fs.writeFileSync(path.join(root, GREETER_REL), GREETER.replace('"hello "', '"howdy "'));
    session = await Session.open(root);
    {
      const cold = await session.runner.warmStart({ maxHosts: 4, build: false });
      assert.equal(cold.hosts, 0, `nothing may be warmed on a changed tree: ${JSON.stringify(cold)}`);
      assert.equal(session.liveHosts(), 0);
      // With the build, the hosts come up on the tree as it is NOW: the
      // change made while closed is in the dlls, not lost behind a baseline.
      const warm = await session.runner.warmStart({ maxHosts: 4 });
      assert.equal(warm.hosts, 2, JSON.stringify(warm));
      fs.writeFileSync(calc, CALC.replace("return x * 2;", "return x * 2; // unrelated"));
      const save = await session.save([CALC_REL]);
      assert.match(save.timing, /fastpath=hit/);
      assert.ok(has(save.failed, "Greets"), `the change made while closed must be RED, got [${save.failed}]`);
      assert.ok(!has(save.failed, "Doubles"));
    }
  } finally {
    await session.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  }
});

test("a testhost that starts after a delta never runs the pre-edit dll", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return;

  // Two test projects share a library; only one of them has a host when the
  // library is hot-patched. The other's host would start afterwards, load
  // the library from disk — the build BEFORE the edit — and report green on
  // code that no longer exists. (It did: the delta went to one host and the
  // second project's verdict came from the stale dll.)
  const root = scaffold();
  const calc = path.join(root, CALC_REL);
  const session = await Session.open(root);
  session.runner.reusePreviousBuild = false; // defaults: this is not about reuse
  try {
    await session.firstEverSession(dotnet); // both projects built; ends on a build with both hosted
    session.runner.sessions!.dispose(true);
    for (let i = 0; i < 50 && session.liveHosts() > 0; i++) await new Promise((r) => setTimeout(r, 100));

    // Only CalcTests runs: one host, and a build that fans the new Lib.dll
    // into CalcTests' output dir alone.
    fs.writeFileSync(calc, CALC.replace("return x * 2;", "return x * 2; // one host"));
    const one = await session.save([CALC_REL], undefined, ["Demo.CalcTests.CalcTests"]);
    assert.equal(one.failed.length, 0);
    assert.equal(session.liveHosts(), 1);

    // Generation 0, GreeterTests has no host and its copy of Lib.dll is the
    // older build: the save must not be patched into CalcTests' host only.
    fs.writeFileSync(calc, CALC.replace("x * 2", "x * 3"));
    const broken = await session.save([CALC_REL]);
    assert.ok(has(broken.failed, "Doubles") && has(broken.failed, "Still_doubles"),
      `the project whose host started late must see the edit, got [${broken.failed}] (${broken.timing})`);

    // Deltas committed (generation > 0), then a host goes missing: same rule.
    fs.writeFileSync(calc, CALC.replace("x * 2", "x * 4"));
    const patched = await session.save([CALC_REL]);
    assert.match(patched.timing, /fastpath=hit/);
    assert.ok(has(patched.failed, "Doubles"));
    const greeterDll = fs
      .readdirSync(path.join(cacheDirFor(root), "shadow", "tests", "GreeterTests", "bin", "Debug", "net10.0"))
      .find((f) => f === "GreeterTests.dll");
    assert.ok(greeterDll, "shadow layout changed; update this test");
    await session.runner.sessions!.release(
      path.join(cacheDirFor(root), "shadow", "tests", "GreeterTests", "bin", "Debug", "net10.0", greeterDll)
    );
    fs.writeFileSync(calc, CALC.replace("x * 2", "x * 2 + 0"));
    const fixed = await session.save([CALC_REL]);
    assert.match(fixed.timing, /fastpath=off\(cold-testhost\)/, `a missing host past generation 0 must build: ${fixed.logs.join(" | ")}`);
    assert.equal(fixed.failed.length, 0, `the fix must be green in BOTH projects, got [${fixed.failed}]`);
  } finally {
    await session.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  }
});

test("warm order: last failures, then most recent, then the rest", () => {
  const order = warmOrder(["a", "b", "c", "d"], new Set(["c"]), { a: 10, d: 20 });
  assert.deepEqual(order, ["c", "d", "a", "b"]);
  assert.deepEqual(warmOrder(["a", "b"], new Set(), {}), ["a", "b"]);
});

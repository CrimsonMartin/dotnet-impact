import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { hookOutputFor } from "../core/cliHook";
import { emptyReport, exitCodeFor, runVerdict, RunVerdictInput } from "../core/cliRun";
import { explicitRunText } from "../core/piImpact";
import type { RunGap } from "../core/runner";
import { classesWithoutResults, TestOutcome } from "../core/trx";
import { exec, formatSeconds, testRunTimeoutMs } from "../core/util";

/**
 * A run reports `passed` only on positive evidence: a result for every
 * selected class, and every test invocation finished within the test-run
 * timeout having reported. The false green this guards against: a hung test
 * killed by the 10-minute exec timeout, `dotnet test` exiting 0 on the
 * SIGTERM without a TRX, and the empty result read as a pass.
 */

const pass = (cls: string, m = "Works"): TestOutcome => ({ classFqn: cls, method: `${cls}.${m}`, passed: true, skipped: false });
const fail = (cls: string, m = "Breaks"): TestOutcome => ({
  classFqn: cls,
  method: `${cls}.${m}`,
  passed: false,
  skipped: false,
  message: "boom",
});
const skip = (cls: string, m = "Later", message?: string): TestOutcome => ({
  classFqn: cls,
  method: `${cls}.${m}`,
  passed: false,
  skipped: true,
  message,
});
const timeoutGap: RunGap = {
  kind: "timeout",
  target: "tests/T/T.csproj",
  detail: "dotnet test of tests/T/T.csproj ran longer than the 600 s test-run timeout (IMPACT_TEST_TIMEOUT) and was killed with its test host",
};
const silentGap: RunGap = {
  kind: "no-results",
  target: "tests/T/T.csproj",
  detail: "dotnet test of tests/T/T.csproj exited 0 without writing any test results",
};

const verdict = (over: Partial<RunVerdictInput>) =>
  runVerdict({ ok: true, outcomes: [], ranClasses: [], output: "", buildErrors: 0, ...over });

test("runVerdict: results for every selected class pass", () => {
  assert.deepEqual(verdict({ ranClasses: ["A", "B"], outcomes: [pass("A"), pass("B")] }), { status: "passed" });
});

test("runVerdict: selected classes and zero results is not-verified/no-results, never passed", () => {
  const v = verdict({ ranClasses: ["Ns.ATests", "Ns.BTests"] });
  assert.equal(v.status, "not-verified");
  assert.equal(v.reason, "no-results");
  assert.match(v.detail!, /no test results for 2 selected class\(es\): Ns\.ATests, Ns\.BTests/);
});

test("runVerdict: the observed false green — timed-out dotnet test, 0/0/0 — is not-verified/timeout naming the limit", () => {
  const v = verdict({ ranClasses: ["Ns.ATests", "Ns.BTests"], gaps: [timeoutGap] });
  assert.equal(v.status, "not-verified");
  assert.equal(v.reason, "timeout");
  assert.match(v.detail!, /600 s test-run timeout \(IMPACT_TEST_TIMEOUT\)/);
  assert.match(v.detail!, /no test results for 2 selected class/);
  // Even when the killed process's exit code is not ok.
  assert.equal(verdict({ ok: false, ranClasses: ["A"], gaps: [timeoutGap] }).reason, "timeout");
});

test("runVerdict: partial results — the host died after some classes reported — leave the rest unverified", () => {
  const v = verdict({ ranClasses: ["A", "B", "C"], outcomes: [pass("A")] });
  assert.equal(v.status, "not-verified");
  assert.equal(v.reason, "no-results");
  assert.match(v.detail!, /2 selected class\(es\): B, C/);
  const t = verdict({ ok: false, ranClasses: ["A", "B"], outcomes: [pass("A")], gaps: [timeoutGap] });
  assert.equal(t.status, "not-verified");
  assert.equal(t.reason, "timeout");
  assert.match(t.detail!, /: B$/);
});

test("runVerdict: failures reported before the host died make the run failed, with the gap in detail", () => {
  const v = verdict({ ok: false, ranClasses: ["A", "B"], outcomes: [fail("A")], gaps: [timeoutGap] });
  assert.equal(v.status, "failed");
  assert.equal(v.reason, undefined);
  assert.match(v.detail!, /^also not verified: dotnet test of tests\/T\/T\.csproj ran longer than the 600 s/);
  assert.deepEqual(verdict({ ok: false, ranClasses: ["A"], outcomes: [fail("A")] }), { status: "failed" });
});

test("runVerdict: skipped results are evidence — an all-skipped selection passes", () => {
  assert.deepEqual(verdict({ ranClasses: ["A"], outcomes: [skip("A")] }), { status: "passed" });
});

test("runVerdict: whole-project runs — an empty test project passes, a silent process does not", () => {
  // Fallback-only run (no mapped classes) of a project with no tests: dotnet
  // test exits 0 and writes an empty TRX, so there is no gap.
  assert.deepEqual(verdict({ ranClasses: [] }), { status: "passed" });
  const v = verdict({ ranClasses: [], gaps: [silentGap] });
  assert.equal(v.status, "not-verified");
  assert.equal(v.reason, "no-results");
  assert.match(v.detail!, /exited 0 without writing any test results/);
  assert.equal(verdict({ ranClasses: [], gaps: [timeoutGap] }).reason, "timeout");
});

test("runVerdict: build failures and aborts keep their precedence; a crash without results stays failed", () => {
  assert.deepEqual(verdict({ buildErrors: 2, ranClasses: ["A"], gaps: [timeoutGap] }), { status: "build-failed" });
  assert.deepEqual(verdict({ ok: false, ranClasses: ["A"], outcomes: [skip("A", "M", "build failed")] }), {
    status: "build-failed",
  });
  const a = verdict({ aborted: "timeout", ranClasses: ["A"] });
  assert.equal(a.status, "not-verified");
  assert.equal(a.reason, "timeout");
  assert.match(a.detail!, /--timeout/);
  const crash = verdict({ ok: false, ranClasses: ["A"], output: "Test host process crashed" });
  assert.equal(crash.status, "failed");
  assert.match(crash.detail!, /crashed/);
});

test("classesWithoutResults: matches the run filter — nested classes and parameterized fixtures count", () => {
  const outcomes = [pass("Ns.Outer+Inner"), pass("Ns.Fixture(1)"), skip("Ns.Skipped"), pass("Ns.FooBar")];
  assert.deepEqual(classesWithoutResults(["Ns.Outer", "Ns.Fixture", "Ns.Skipped", "Ns.Foo", "Ns.Gone"], outcomes), [
    "Ns.Foo",
    "Ns.Gone",
  ]);
  assert.deepEqual(classesWithoutResults([], []), []);
});

test("no-results and test-run timeouts exit 3 under --strict and 0 without it (the documented contract)", () => {
  for (const reason of ["no-results", "timeout"] as const) {
    const r = { ...emptyReport(), status: "not-verified" as const, reason };
    assert.equal(exitCodeFor(r, true), 3);
    assert.equal(exitCodeFor(r, false), 0);
  }
});

test("hook and pi texts: a test-run timeout is not the caller's budget and not 'no tests ran'", () => {
  const report = {
    status: "not-verified" as const,
    reason: "timeout",
    detail: timeoutGap.detail,
    summary: { passed: 0, failed: 0, skipped: 0, durationMs: 1 },
  };
  const hook = hookOutputFor(report, "src/A.cs")!.hookSpecificOutput!.additionalContext;
  assert.match(hook, /not verified \(timeout: dotnet test of tests\/T\/T\.csproj ran longer than the 600 s/);
  assert.match(hook, /did not all report a result; a test may hang\. Treat the edit as untested\./);
  assert.doesNotMatch(hook, /time budget|No tests ran/);
  const budget = hookOutputFor({ ...report, detail: "time budget (--timeout) ran out before the run finished" }, "src/A.cs")!;
  assert.match(budget.hookSpecificOutput!.additionalContext, /hook's time budget\. No tests ran for it\./);
  const noResults = hookOutputFor({ ...report, reason: "no-results", detail: silentGap.detail }, "src/A.cs")!;
  assert.match(noResults.hookSpecificOutput!.additionalContext, /Treat the edit as untested/);
  assert.match(explicitRunText(report, "src/A.cs"), /did not all report a result \(a test may hang\)\. Do not treat the change as tested\./);
});

test("testRunTimeoutMs: IMPACT_TEST_TIMEOUT seconds, else 10 min", () => {
  const prev = process.env.IMPACT_TEST_TIMEOUT;
  try {
    delete process.env.IMPACT_TEST_TIMEOUT;
    assert.equal(testRunTimeoutMs(), 600_000);
    process.env.IMPACT_TEST_TIMEOUT = "2.5";
    assert.equal(testRunTimeoutMs(), 2500);
    process.env.IMPACT_TEST_TIMEOUT = "nonsense";
    assert.equal(testRunTimeoutMs(), 600_000);
    assert.equal(formatSeconds(600_000), "600 s");
    assert.equal(formatSeconds(1500), "1.5 s");
  } finally {
    if (prev === undefined) delete process.env.IMPACT_TEST_TIMEOUT;
    else process.env.IMPACT_TEST_TIMEOUT = prev;
  }
});

test("exec: a command that exits 0 when killed on its timeout reports timedOut, a nonzero code, and its children die", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impact-exec-timeout-"));
  const pidFile = path.join(dir, "child.pid");
  try {
    // Like `dotnet test`: exits 0 on SIGTERM, with a grandchild doing the work.
    const script = `trap 'exit 0' TERM; sleep 60 & echo $! > '${pidFile}'; wait`;
    const t0 = Date.now();
    const r = await exec("sh", ["-c", script], dir, 700);
    assert.equal(r.timedOut, true);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /ran longer than 0\.7 s and was killed/);
    assert.ok(Date.now() - t0 < 10_000);
    const child = Number(fs.readFileSync(pidFile, "utf8"));
    const t1 = Date.now();
    const alive = () => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    while (alive() && Date.now() - t1 < 5000) await new Promise((res) => setTimeout(res, 50));
    assert.equal(alive(), false, "the grandchild is killed with the tree");
    // A command that exits at once but leaves a background child holding its
    // output (dotnet-coverage collect --background): the call returns at the
    // limit with the command's own exit code, not a timeout, and the
    // background child is left alone.
    const bgFile = path.join(dir, "bg.pid");
    const bg = await exec("sh", ["-c", `sleep 60 & echo $! > '${bgFile}'; exit 0`], dir, 700);
    assert.equal(bg.code, 0);
    assert.equal(bg.timedOut, undefined);
    const bgPid = Number(fs.readFileSync(bgFile, "utf8"));
    try {
      process.kill(bgPid, 0);
      process.kill(bgPid, "SIGKILL");
    } catch {
      assert.fail("the background child of an exited command must not be killed");
    }
    const ok = await exec("sh", ["-c", "exit 0"], dir, 5000);
    assert.equal(ok.timedOut, undefined);
    assert.equal(ok.code, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

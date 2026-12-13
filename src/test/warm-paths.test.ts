import * as assert from "node:assert/strict";
import { test } from "node:test";
import { fileSha } from "../core/warm";
import { dotnetOrNull } from "./deltas-helper";
import { A2_CLASS, A_CLASS, CALC_REL, has, HELPER_REL, scaffold, Session } from "./stale-fixture";

/**
 * The warm-start and idle-release paths, checked for the same failure the
 * save path had: a verdict from binaries older than the sources.
 *
 *   - warm start rebuilds the test projects it is about to host when they
 *     are behind their sources — a build for SOME test projects, which used
 *     to leave the others on their old copy of a shared library;
 *   - idle release stops the warm processes, and a save can arrive while
 *     they are still on their way out.
 */

test("warm start: a rebuild for the hosted project leaves no old library copy for the others", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return; // no SDK on this machine: nothing to test against

  const root = scaffold();
  let session = await Session.open(root);
  try {
    await session.firstEverSession(dotnet);

    // The session ends on a hot-patched, breaking edit that only ATests ran:
    // sources ahead of every dll, ATests the most recently run project.
    session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) + 1;");
    const patched = await session.save([CALC_REL], [A_CLASS]);
    assert.match(patched.timing, /fastpath=hit/, `expected a hot patch: ${patched.logs.join(" | ")}`);
    assert.ok(has(patched.failed, "Doubles"));
    await session.stop();

    // Reopen with warm start, one host: ATests is behind its sources, so
    // LibA is rebuilt for it before its host starts.
    session = await Session.open(root);
    const warm = await session.runner.warmStart({ maxHosts: 1 });
    assert.equal(warm.hosts, 1, `warm start must host one project: ${JSON.stringify(warm)}`);
    assert.ok(session.hostPidFor("ATests"), "ATests ran last and must be the hosted project");

    // An explicit run of A2Tests: nothing of its own changed, LibA is already
    // built — and its verdict must come from that build.
    const a2 = await session.run([A2_CLASS]);
    assert.ok(
      has(a2.failed, "Still_doubles"),
      `A2Tests ran an older copy of LibA: passed=[${a2.passed}] failed=[${a2.why}] (${a2.timing})`
    );
    assert.equal(
      fileSha(session.shadowOut("A2Tests", "LibA.dll")),
      fileSha(session.shadowOut("ATests", "LibA.dll")),
      "every test output dir must hold the current build of LibA"
    );
  } finally {
    await session.close();
  }
});

test("idle release: a save that arrives while the processes are still exiting is not stale", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return;

  const session = await Session.open(scaffold());
  try {
    await session.firstEverSession(dotnet);
    for (const reuse of [false, true]) {
      session.runner.reusePreviousBuild = reuse;

      // A breaking edit that only ever exists as a delta in the warm hosts.
      session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) + 1;");
      const patched = await session.save([CALC_REL], [A_CLASS, A2_CLASS]);
      assert.match(patched.timing, /fastpath=hit/, `expected a hot patch (reuse=${reuse}): ${patched.logs.join(" | ")}`);
      assert.equal(patched.failed.length, 2);

      // Idle release, and the next save right behind it: the old hosts are
      // still alive (they get a moment to shut down) and still registered.
      session.runner.releaseWarmProcesses();
      session.edit(HELPER_REL, "return x * 2;", "return x * 2 + 0;");
      const after = await session.save([HELPER_REL], [A_CLASS, A2_CLASS]);
      assert.ok(
        has(after.failed, "Doubles") && has(after.failed, "Still_doubles"),
        `the hot-patched edit must survive the release (reuse=${reuse}): passed=[${after.passed}] failed=[${after.why}] (${after.timing})`
      );

      // Back to green for the next round.
      session.edit(CALC_REL, "return Helper.Scale(x) + 1;", "return Helper.Scale(x);");
      session.edit(HELPER_REL, "return x * 2 + 0;", "return x * 2;");
      const green = await session.save([CALC_REL, HELPER_REL], [A_CLASS, A2_CLASS]);
      assert.equal(green.failed.length, 0, `restored sources must be green (reuse=${reuse}), got [${green.why}]`);
      assert.equal(green.passed.length, 2);
    }
  } finally {
    await session.close();
  }
});

import * as assert from "node:assert/strict";
import { test } from "node:test";
import { dotnetOrNull } from "./deltas-helper";
import { A_CLASS, B_CLASS, CALC_REL, GREETER_REL, has, scaffold, Session } from "./stale-fixture";

/**
 * hotpatch.reset() after a partial build. A build that really recompiles
 * something ends the delta epoch: baselines are reloaded from disk and the
 * generation count goes back to 0. A testhost OUTSIDE that build's closure
 * was not restarted by it, and may still hold deltas of the old epoch in
 * memory while its dlls on disk — and the baselines just reloaded from them
 * — are the build before those deltas. The next delta for it is then
 * computed against code the host is not running.
 */

test("a build outside a hot-patched host's closure does not leave it on a foreign baseline", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return; // no SDK on this machine: nothing to test against

  const session = await Session.open(scaffold());
  try {
    await session.firstEverSession(dotnet);

    // Epoch 1: a body edit in LibB, hot-patched into BTests' host. Same
    // result, different code (and a string literal the delta carries).
    session.edit(GREETER_REL, 'return "hello " + name;', 'return "hello " + name.Trim();');
    const patched = await session.save([GREETER_REL], [B_CLASS]);
    assert.match(patched.timing, /fastpath=hit/, `expected a hot patch: ${patched.logs.join(" | ")}`);
    assert.equal(patched.failed.length, 0);

    // A real build of LibA for ATests: nothing in BTests' closure is built.
    session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) + 0;");
    const built = await session.run([A_CLASS]);
    assert.match(built.timing, /build=[1-9]/);
    assert.equal(built.failed.length, 0);

    // Epoch 2: the breaking edit, then the fix. Whatever path these take,
    // BTests must run this code — not deltas computed against the
    // pre-epoch-1 baseline applied on top of epoch 1's delta.
    session.edit(GREETER_REL, 'return "hello " + name.Trim();', 'return "howdy " + name;');
    const broken = await session.save([GREETER_REL], [B_CLASS]);
    assert.ok(
      has(broken.failed, "Greets"),
      `BTests did not see the breaking edit: passed=[${broken.passed}] failed=[${broken.why}] (${broken.timing})`
    );
    assert.match(broken.why.join(), /howdy bob/, `the failure must be the edit's, not a broken patch: ${broken.why}`);

    // And the fix reads green again.
    session.edit(GREETER_REL, 'return "howdy " + name;', 'return "hello " + name;');
    const fixed = await session.save([GREETER_REL], [B_CLASS]);
    assert.equal(fixed.failed.length, 0, `fix must be green, got [${fixed.why}] (${fixed.timing})`);
    assert.equal(fixed.passed.length, 1);
  } finally {
    await session.close();
  }
});

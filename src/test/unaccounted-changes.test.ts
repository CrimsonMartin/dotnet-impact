import * as assert from "node:assert/strict";
import { test } from "node:test";
import { dotnetOrNull } from "./deltas-helper";
import { A2_CLASS, A_CLASS, CALC_REL, has, HELPER_REL, scaffold, Session } from "./stale-fixture";

/**
 * A hot patch carries the files it is given. Whatever else changed on disk
 * since the live hosts' code was built or patched has to reach them too —
 * through the delta or through a build — or tests go green on code that is
 * missing an edit.
 *
 * Two families:
 *   1. a failed build in between (fix from a different file, fix while
 *      another file also changed): suspected, and shown here NOT to go stale —
 *      a failed build drops every baseline, so the next save builds;
 *   2. a change that no save names while the hosts stay warm (a save run
 *      pushed aside by an explicit run, an external change the watcher did
 *      not report): this one did go green on the old code.
 */

const CLASSES = [A_CLASS, A2_CLASS];

test("after a failed build the next save accounts for every pending file", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return; // no SDK on this machine: nothing to test against

  const session = await Session.open(scaffold());
  try {
    await session.firstEverSession(dotnet); // warm hosts, baselines for every project

    // ---- fix from a different file ----
    // Save A: does not compile (Offset does not exist yet).
    session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) + Helper.Offset();");
    const broken = await session.save([CALC_REL], CLASSES);
    assert.equal(broken.res.ok, false, "a failed build must fail the run");
    assert.equal(broken.passed.length + broken.failed.length, 0, "nothing may run against the old binaries");
    assert.ok(broken.skipped.length > 0);

    // Save B: Helper.cs makes the project compile again. Calc.cs is still
    // changed and still unseen by any host.
    session.edit(HELPER_REL, "public static int Scale", "public static int Offset() => 1;\n    public static int Scale");
    await session.runner.prepare();
    assert.ok(
      session.runner.computeAffected([HELPER_REL]).changedFiles.includes(CALC_REL),
      "selection for the fixing save must include the file whose build failed"
    );
    const fixed = await session.save([HELPER_REL], CLASSES);
    assert.match(fixed.why.join(), /Expected: 8\b[^]*Actual: +9\b/, `Calc.cs's edit must be in the code under test: ${fixed.why} (${fixed.timing})`);
    assert.ok(has(fixed.failed, "Doubles") && has(fixed.failed, "Still_doubles"), `got [${fixed.why}]`);

    // ---- fix A while B also changed ----
    session.edit(CALC_REL, "Helper.Offset();", "Helper.Offset()"); // syntax error
    const brokenAgain = await session.save([CALC_REL], CLASSES);
    assert.equal(brokenAgain.res.ok, false);
    assert.equal(brokenAgain.passed.length + brokenAgain.failed.length, 0);

    session.edit(CALC_REL, "Helper.Offset()", "Helper.Offset();");
    session.edit(HELPER_REL, "return x * 2;", "return x * 3;");
    const both = await session.save([CALC_REL], CLASSES); // the save names Calc.cs only
    assert.match(both.why.join(), /Expected: 8\b[^]*Actual: +13\b/, `Helper.cs's edit must be in the code under test: ${both.why} (${both.timing})`);

    // ---- and back to green ----
    session.edit(CALC_REL, "return Helper.Scale(x) + Helper.Offset();", "return Helper.Scale(x);");
    session.edit(HELPER_REL, "return x * 3;", "return x * 2;");
    const green = await session.save([CALC_REL, HELPER_REL], CLASSES);
    assert.equal(green.failed.length, 0, `restored sources must be green, got [${green.why}]`);
    assert.equal(green.passed.length, 2);
  } finally {
    await session.close();
  }
});

test("a file that changed without any save naming it still reaches the warm hosts", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return;

  const session = await Session.open(scaffold());
  try {
    await session.firstEverSession(dotnet);

    // Helper.cs changes on disk and nothing reports it (its save's run was
    // superseded by an explicit run; or git changed it and the watcher is
    // off). The next save names Calc.cs only — a harmless edit there.
    session.edit(HELPER_REL, "return x * 2;", "return x * 3;");
    session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) + 0;");
    const save = await session.save([CALC_REL], CLASSES);
    assert.match(
      save.why.join(),
      /Expected: 8\b[^]*Actual: +12\b/,
      `Helper.cs's edit is on disk and must be in the code under test: passed=[${save.passed}] failed=[${save.why}] (${save.timing})`
    );
    assert.ok(has(save.failed, "Doubles") && has(save.failed, "Still_doubles"));
    assert.match(save.timing, /fastpath=hit/, `both files are hot-patchable: ${save.logs.join(" | ")}`);
    assert.ok(save.logs.some((l) => l.includes("src/LibA/Helper.cs") && l.includes("included")));

    // Reverted the same way; the save names the other file again.
    session.edit(HELPER_REL, "return x * 3;", "return x * 2;");
    session.edit(CALC_REL, "return Helper.Scale(x) + 0;", "return Helper.Scale(x);");
    const back = await session.save([CALC_REL], CLASSES);
    assert.equal(back.failed.length, 0, `reverted sources must be green, got [${back.why}] (${back.timing})`);
    assert.equal(back.passed.length, 2);

    // Nothing pending any more: a plain save is a plain single-file delta.
    session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) - 0;");
    const plain = await session.save([CALC_REL], CLASSES);
    assert.match(plain.timing, /fastpath=hit/);
    assert.ok(!plain.logs.some((l) => l.includes("changed without a save")), plain.logs.join(" | "));
    assert.equal(plain.failed.length, 0);

    // A new source file nobody named cannot be a delta: the save builds.
    session.edit(CALC_REL, "return Helper.Scale(x) - 0;", "return Helper.Scale(x) + Extra.One;");
    const fs = await import("node:fs");
    const path = await import("node:path");
    fs.writeFileSync(
      path.join(session.root, "src/LibA/Extra.cs"),
      "namespace Demo;\n\npublic static class Extra\n{\n    public const int One = 1;\n}\n"
    );
    const added = await session.save([CALC_REL], CLASSES);
    assert.match(added.why.join(), /Expected: 8\b[^]*Actual: +9\b/, `got [${added.why}] (${added.timing})`);
    assert.match(added.timing, /fastpath=miss/, "an added file must take the build path");
  } finally {
    await session.close();
  }
});

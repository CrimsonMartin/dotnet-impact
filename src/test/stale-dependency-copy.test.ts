import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { fileSha } from "../core/warm";
import { dotnetOrNull } from "./deltas-helper";
import { A2_CLASS, A2_TESTS_FILE, A_CLASS, CALC_REL, has, scaffold, Session } from "./stale-fixture";

/**
 * Stale dependency copies. A minimal build compiles the changed library once
 * and copies its dll into the output dirs of the test projects it was asked
 * to build for. A test project that shares the library but was not part of
 * that run kept its older copy — and a later run of that project alone found
 * its own sources unchanged, built nothing, and ran the old library.
 *
 * Both ways of getting there are covered: an explicit run from the tree
 * (build path, nothing to build) and a save that selects only that project
 * (fast path into a host that was started on the old copy).
 */

test("a test project that sat out a dependency's rebuild never runs its old copy (explicit run)", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return; // no SDK on this machine: nothing to test against

  const session = await Session.open(scaffold());
  try {
    await session.firstEverSession(dotnet);

    // A breaking library edit, run for ATests only (an explicit run of that
    // class from the tree): LibA is rebuilt for ATests.
    session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) + 1;");
    const a = await session.run([A_CLASS]);
    assert.ok(has(a.failed, "Doubles"), `ATests must see the edit, got failed=[${a.failed}]`);

    // Then A2Tests alone. Its own sources did not change; its verdict must
    // still come from the library as it is now.
    const a2 = await session.run([A2_CLASS]);
    assert.ok(
      has(a2.failed, "Still_doubles"),
      `A2Tests ran an older copy of LibA: passed=[${a2.passed}] failed=[${a2.failed}] (${a2.timing})`
    );
    assert.equal(
      fileSha(session.shadowOut("A2Tests", "LibA.dll")),
      fileSha(session.shadowOut("ATests", "LibA.dll")),
      "every test output dir must hold the current build of LibA"
    );

    // And back: the fix is seen by both, whichever runs first.
    session.edit(CALC_REL, "return Helper.Scale(x) + 1;", "return Helper.Scale(x);");
    const fixedA2 = await session.run([A2_CLASS]);
    assert.equal(fixedA2.failed.length, 0, `fix must be green in A2Tests, got [${fixedA2.failed}]`);
    const fixedA = await session.run([A_CLASS]);
    assert.equal(fixedA.failed.length, 0, `fix must be green in ATests, got [${fixedA.failed}]`);
  } finally {
    await session.close();
  }
});

test("a save that selects only the test project that sat out a rebuild is not patched into its old host", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return;

  const session = await Session.open(scaffold());
  try {
    await session.firstEverSession(dotnet); // every project hosted, baselines for all

    // LibA is rebuilt for ATests only; A2Tests' host stays up, holding the
    // library it loaded before the edit.
    session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) + 1;");
    const a = await session.run([A_CLASS]);
    assert.ok(has(a.failed, "Doubles"), `ATests must see the edit, got failed=[${a.failed}]`);

    // A body edit in A2Tests' own test file selects A2Tests alone. Its host
    // is alive and its baseline is current, so the save is hot-patchable —
    // but the verdict must not come from the pre-edit library in that host.
    session.edit(A2_TESTS_FILE, "var expected = 6;", "var expected = 6 + 0;");
    const a2 = await session.save([A2_TESTS_FILE], [A2_CLASS]);
    assert.ok(
      has(a2.failed, "Still_doubles"),
      `A2Tests ran the pre-edit LibA: passed=[${a2.passed}] failed=[${a2.why}] (${a2.timing})`
    );
    assert.match(a2.why.join(), /Expected: 6\b[^]*Actual: +7\b/, `the failure must be the edit's: ${a2.why}`);
    assert.ok(fs.existsSync(session.shadowOut("A2Tests", "LibA.dll")));
    assert.equal(
      fileSha(session.shadowOut("A2Tests", "LibA.dll")),
      fileSha(session.shadowOut("ATests", "LibA.dll")),
      "every test output dir must hold the current build of LibA"
    );
  } finally {
    await session.close();
  }
});

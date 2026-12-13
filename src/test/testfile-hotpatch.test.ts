import * as assert from "node:assert/strict";
import { test } from "node:test";
import { dotnetOrNull } from "./deltas-helper";
import { A2_CLASS, A2_TESTS_FILE, scaffold, Session } from "./stale-fixture";

/**
 * A body edit in a TEST file, hot-patched while the library it calls is part
 * of the same delta session. The session named each project after its output
 * file ("LibA.dll"); as a project reference that became the identity the
 * test project compiled against, the delta carried an assembly reference to
 * "LibA.dll", and the patched method failed with FileNotFoundException — red
 * on an edit that changed nothing.
 */

test("a hot-patched body edit in a test file still resolves the library it calls", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return;

  const session = await Session.open(scaffold());
  try {
    await session.firstEverSession(dotnet);

    session.edit(A2_TESTS_FILE, "var expected = 6;", "var expected = 6 + 0;");
    const same = await session.save([A2_TESTS_FILE], [A2_CLASS]);
    assert.match(same.timing, /fastpath=hit/, `expected a hot patch: ${same.logs.join(" | ")}`);
    assert.equal(same.failed.length, 0, `an edit that changes nothing must stay green, got [${same.why}]`);
    assert.equal(same.passed.length, 1);

    session.edit(A2_TESTS_FILE, "var expected = 6 + 0;", "var expected = 7;");
    const red = await session.save([A2_TESTS_FILE], [A2_CLASS]);
    assert.match(red.timing, /fastpath=hit/);
    assert.match(red.why.join(), /Expected: 7\b[^]*Actual: +6\b/, `the failure must be the edit's: [${red.why}]`);
  } finally {
    await session.close();
  }
});

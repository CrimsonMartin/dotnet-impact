import * as assert from "node:assert/strict";
import { test } from "node:test";
import { dotnetOrNull } from "./deltas-helper";
import { A2_CLASS, A_CLASS, CALC_REL, scaffold, Session } from "./stale-fixture";

/**
 * An API change that is source-compatible but not binary-compatible: a
 * public method gains a defaulted parameter. A minimal build compiled only
 * the library (BuildProjectReferences=false) and copied its dll next to
 * test assemblies that still call the old signature: MissingMethodException,
 * red on code that compiles and is correct. The same mechanism keeps a
 * default value (or a const) that the compiler inlined into the caller at
 * its old value: green or red about a number that is no longer in the
 * source.
 *
 * Dependents are rebuilt when the API surface of a project they reference
 * is not the one they were last compiled against.
 */

const CLASSES = [A_CLASS, A2_CLASS];

test("a source-compatible API change in a library rebuilds the test projects that call it", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet) return; // no SDK on this machine: nothing to test against

  const session = await Session.open(scaffold());
  try {
    await session.firstEverSession(dotnet);

    // A defaulted parameter: every caller still compiles, none still binds.
    session.edit(CALC_REL, "public static int Twice(int x)", "public static int Twice(int x, int bonus = 0)");
    session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) + bonus;");
    const added = await session.save([CALC_REL], CLASSES);
    assert.equal(added.failed.length, 0, `the change is compatible and must stay green, got [${added.why}] (${added.timing})`);
    assert.equal(added.passed.length, 2);

    // The default's value is compiled into the callers: changing it must
    // reach them too.
    session.edit(CALC_REL, "int bonus = 0", "int bonus = 1");
    const inlined = await session.save([CALC_REL], CLASSES);
    assert.match(inlined.why.join(), /Expected: 8\b[^]*Actual: +9\b/, `callers must see the new default, got passed=[${inlined.passed}] failed=[${inlined.why}] (${inlined.timing})`);
    assert.equal(inlined.failed.length, 2);

    // A body edit afterwards does not rebuild anybody but the library.
    session.edit(CALC_REL, "return Helper.Scale(x) + bonus;", "return Helper.Scale(x) + bonus - 1;");
    const body = await session.save([CALC_REL], CLASSES);
    assert.equal(body.failed.length, 0, `got [${body.why}] (${body.timing})`);
    assert.equal(body.passed.length, 2);

    // An explicit run of ONE test project after another surface change: the
    // other one, run later on its own, still has to be rebuilt for it.
    session.edit(CALC_REL, "int bonus = 1", "int bonus = 1, int unused = 0");
    const one = await session.run([A_CLASS]);
    assert.equal(one.failed.length, 0, `got [${one.why}] (${one.timing})`);
    const other = await session.run([A2_CLASS]);
    assert.equal(other.failed.length, 0, `A2Tests still calls the old signature: [${other.why}] (${other.timing})`);
    assert.equal(other.passed.length, 1);
  } finally {
    await session.close();
  }
});

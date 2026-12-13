import * as assert from "node:assert/strict";
import { test } from "node:test";
import { dotnetOrNull } from "./deltas-helper";
import { A2_CLASS, A_CLASS, CALC_REL, has, scaffold, Session } from "./stale-fixture";

/**
 * After a hot patch the dlls on disk are older than the code under test;
 * only the patched testhosts hold it. A testhost that died between saves
 * (OOM kill, crash) while others stayed up: the delta went to the survivors,
 * the dead project's run fell back to `dotnet test --no-build` — the
 * pre-edit dll — and reported green.
 */

test("a testhost killed between saves does not put its project's run on the pre-edit dll", { timeout: 900_000 }, async () => {
  const dotnet = dotnetOrNull();
  if (!dotnet || process.platform === "win32") return; // finds the host by its command line via ps

  const session = await Session.open(scaffold());
  try {
    await session.firstEverSession(dotnet);

    const pid = session.hostPidFor("A2Tests");
    assert.ok(pid, `no live testhost for A2Tests among ${session.hostPids()}`);
    process.kill(pid, "SIGKILL");
    for (let i = 0; i < 50 && session.hostPids().includes(pid); i++) await new Promise((r) => setTimeout(r, 100));

    // ATests' host is alive and takes the delta; A2Tests has none.
    session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) + 1;");
    const broken = await session.save([CALC_REL], [A_CLASS, A2_CLASS]);
    assert.ok(has(broken.failed, "Doubles"), `ATests must be RED, got [${broken.why}]`);
    assert.ok(
      has(broken.failed, "Still_doubles"),
      `A2Tests ran the pre-edit dll: passed=[${broken.passed}] failed=[${broken.why}] (${broken.logs.join(" | ")})`
    );
    assert.equal(broken.passed.length, 0);

    // The fix goes green in both, and the session is hot-patchable again.
    session.edit(CALC_REL, "return Helper.Scale(x) + 1;", "return Helper.Scale(x);");
    const fixed = await session.save([CALC_REL], [A_CLASS, A2_CLASS]);
    assert.equal(fixed.failed.length, 0, `fix must be green, got [${fixed.why}]`);
    assert.equal(fixed.passed.length, 2);
    session.edit(CALC_REL, "return Helper.Scale(x);", "return Helper.Scale(x) + 0;");
    const again = await session.save([CALC_REL], [A_CLASS, A2_CLASS]);
    assert.match(again.timing, /fastpath=hit/, `expected a hot patch again: ${again.logs.join(" | ")}`);
    assert.equal(again.passed.length, 2);
  } finally {
    await session.close();
  }
});

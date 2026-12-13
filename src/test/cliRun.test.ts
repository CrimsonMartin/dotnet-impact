import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  emptyReport,
  exitCodeFor,
  MAX_MESSAGE_CHARS,
  notVerified,
  orderedReport,
  resolveFileArgs,
  RunReport,
  truncateMessage,
} from "../core/cliRun";

const report = (status: RunReport["status"], reason?: RunReport["reason"]): RunReport => ({
  ...emptyReport(),
  status,
  reason,
});

test("exitCodeFor: the documented exit-code table", () => {
  for (const strict of [false, true]) {
    assert.equal(exitCodeFor(report("passed"), strict), 0);
    assert.equal(exitCodeFor(report("nothing-affected"), strict), 0);
    assert.equal(exitCodeFor(report("failed"), strict), 1);
    assert.equal(exitCodeFor(report("build-failed"), strict), 1);
    assert.equal(exitCodeFor(report("not-verified", "usage"), strict), 2);
  }
  for (const reason of ["no-map", "lock-busy", "timeout", "dotnet-missing", "no-commits", "base-diff-failed"] as const) {
    assert.equal(exitCodeFor(report("not-verified", reason), false), 0, `${reason}: hooks never block`);
    assert.equal(exitCodeFor(report("not-verified", reason), true), 3, `${reason}: strict`);
  }
  // Internal errors keep their historical 1 without --strict, move to 3 with it.
  assert.equal(exitCodeFor(report("not-verified", "internal-error"), false), 1);
  assert.equal(exitCodeFor(report("not-verified", "internal-error"), true), 3);
  assert.equal(exitCodeFor(report("not-verified", "not-a-git-repo"), false), 1);
  assert.equal(exitCodeFor(report("not-verified", "not-a-git-repo"), true), 3);
});

test("truncateMessage: short messages untouched, long ones cut with a marker", () => {
  assert.equal(truncateMessage("  Assert.Equal() Failure\r\nExpected: 5  "), "Assert.Equal() Failure\nExpected: 5");
  const long = "x".repeat(MAX_MESSAGE_CHARS * 3);
  const cut = truncateMessage(long);
  assert.ok(cut.length < MAX_MESSAGE_CHARS + 20);
  assert.match(cut, /… \(truncated\)$/);
});

test("orderedReport: stable key order, undefined optionals dropped", () => {
  const messy = {
    changedFiles: ["a.cs"],
    fastPath: undefined,
    failures: [{ line: 3, file: "t.cs", message: "m", class: "C", test: "C.T" }],
    summary: { durationMs: 5, skipped: 0, failed: 1, passed: 0 },
    status: "failed",
    schema: 1,
    buildErrors: [],
    ranClasses: ["C"],
    fallbackProjects: [],
    reason: undefined,
  } as unknown as RunReport;
  const json = JSON.stringify(orderedReport(messy));
  assert.equal(
    json,
    '{"schema":1,"status":"failed","summary":{"passed":0,"failed":1,"skipped":0,"durationMs":5},' +
      '"failures":[{"test":"C.T","class":"C","message":"m","file":"t.cs","line":3}],"buildErrors":[],' +
      '"ranClasses":["C"],"fallbackProjects":[],"changedFiles":["a.cs"]}'
  );
  const nv = JSON.stringify(orderedReport(notVerified("lock-busy", "held")));
  assert.match(nv, /^\{"schema":1,"status":"not-verified","reason":"lock-busy","detail":"held","summary"/);
});

test("resolveFileArgs: cwd-relative, absolute, deleted, outside and symlinked paths", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-args-")));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "A.cs"), "");
  try {
    const r = resolveFileArgs(repo, path.join(repo, "src"), [
      "A.cs",
      path.join(repo, "src", "A.cs"),
      "Gone.cs", // deleted: resolves by path alone
      "../../outside.cs",
      "/elsewhere/x.cs",
    ]);
    assert.deepEqual(r.inside, ["src/A.cs", "src/A.cs", "src/Gone.cs"]);
    assert.deepEqual(r.outside, ["../../outside.cs", "/elsewhere/x.cs"]);
    if (process.platform !== "win32") {
      // The repo reached through a symlink (macOS /tmp → /private/tmp, a
      // symlinked checkout): still inside, deleted files included.
      const link = path.join(tmp, "link");
      fs.symlinkSync(repo, link);
      const viaLink = resolveFileArgs(repo, link, ["src/A.cs", "src/Deleted.cs"]);
      assert.deepEqual(viaLink.inside, ["src/A.cs", "src/Deleted.cs"]);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

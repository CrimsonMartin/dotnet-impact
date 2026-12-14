import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { availableTfms, CaptureCombo } from "./capture-fixture";
import { runCaptureScenario } from "./capture-scenario";
import { dotnetOrNull } from "./deltas-helper";

/**
 * File capture end to end (docs/file-capture.md), real SDK and test
 * processes: xUnit v2 through `dotnet test` (the CLI's build path) and
 * xUnit v3 on Microsoft.Testing.Platform through `impact serve` (warm
 * server-mode sessions carrying the hot-patch hook next to the capture
 * hook), plus a forced capture failure. Each asserts that edges are
 * recorded for the right classes, that a changed data file then runs only
 * the classes that read it and reports the failing test, that a file read
 * through a Lazy<T> cache, a never-observed file and a new file run the
 * whole project, and that an unsupported runtime falls back with the
 * reason in the report. NUnit and MSTest, both hosts, every target
 * framework and Windows/macOS run in CI (capture-matrix.test.ts).
 */

const POSIX = process.platform !== "win32";

function tfm(): string | undefined {
  const all = availableTfms();
  return all.includes("net10.0") ? "net10.0" : all[all.length - 1];
}

async function scenario(combo: CaptureCombo, forceFail = false) {
  const t = tfm();
  if (!dotnetOrNull() || !t) return;
  const cacheDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "impact-capture-cache-")));
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `impact-capture-${combo.framework}-`)));
  try {
    const r = await runCaptureScenario(combo, [t], { cacheDir, root, forceFail, log: (m) => console.log(m) });
    assert.equal(r.outcome, forceFail ? "unsupported" : "narrowing", r.detail);
    if (forceFail) assert.match(r.detail, /IMPACT_CAPTURE_FORCE_FAIL/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

test("file capture e2e: xUnit v2 on VSTest (dotnet test path)", { timeout: 25 * 60_000, skip: !POSIX }, () =>
  scenario({ framework: "xunit2", host: "vstest" })
);

test("file capture e2e: xUnit v3 on Testing Platform (impact serve, warm sessions)", { timeout: 25 * 60_000, skip: !POSIX }, () =>
  scenario({ framework: "xunit3", host: "mtp" })
);

test("file capture e2e: an unsupported runtime (forced) falls back to the whole project with the reason", { timeout: 25 * 60_000, skip: !POSIX }, () =>
  scenario({ framework: "xunit2", host: "vstest" }, true)
);

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { availableTfms, CAPTURE_COMBOS } from "./capture-fixture";
import { runCaptureScenario } from "./capture-scenario";

/**
 * The CI matrix for file capture (docs/file-capture.md, the capture-matrix
 * job in .github/workflows/ci.yml): the capture scenario for every
 * framework/host pair of IMPACT_CAPTURE_MATRIX ("xunit2", "xunit3",
 * "nunit", "mstest" or "all") on every target framework the visible SDKs
 * and runtimes support (IMPACT_CAPTURE_TFMS=net8.0,... narrows it), one
 * fixture per target framework so each cell gets its own outcome.
 *
 * A cell passes as "narrowing" (edges recorded, narrowing correct) or
 * "unsupported" (reported unsupported, everything fell back, results
 * unchanged). Anything else fails the test and the cell reads "failed".
 * Results go to IMPACT_CAPTURE_MATRIX_OUT (JSON) for
 * scripts/capture-matrix-summary.mjs. Skipped unless IMPACT_CAPTURE_MATRIX
 * is set.
 */

const which = process.env.IMPACT_CAPTURE_MATRIX;

interface Cell {
  os: string;
  framework: string;
  host: string;
  tfm: string;
  /** baseline-fails: the fixture fails through Impact on this platform with capture off too (capture changed nothing). */
  outcome: "narrowing" | "unsupported" | "baseline-fails" | "failed";
  detail: string;
  seconds: number;
}

test("file capture matrix", { skip: !which, timeout: 4 * 60 * 60_000 }, async () => {
  const combos = CAPTURE_COMBOS.filter((c) => which === "all" || c.framework === which);
  const tfms = process.env.IMPACT_CAPTURE_TFMS ? process.env.IMPACT_CAPTURE_TFMS.split(",") : availableTfms();
  if (tfms.length === 0) throw new Error("no target framework is buildable and runnable here (dotnet --list-sdks / --list-runtimes)");
  const osName = `${process.platform}-${process.arch}`;
  // Plus one cell per job with capture forced to fail (IMPACT_CAPTURE_FORCE_FAIL):
  // the fallback path, asserted on every OS.
  const jobs: Array<{ c: (typeof combos)[number]; tfm: string; forced?: boolean }> = [
    ...combos.flatMap((c) => tfms.map((tfm) => ({ c, tfm }))),
    { c: combos[0], tfm: tfms[tfms.length - 1], forced: true },
  ];
  const cells: Cell[] = [];
  const out = process.env.IMPACT_CAPTURE_MATRIX_OUT ?? path.resolve("capture-matrix.json");
  const parallel = Number(process.env.IMPACT_CAPTURE_PARALLEL ?? 2) || 1;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
      for (;;) {
        const job = jobs[next++];
        if (!job) return;
        const t0 = Date.now();
        // Real path: on macOS the temp dir is under /var, a symlink to /private/var.
        const cacheDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "impact-cm-cache-")));
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `impact-cm-${job.c.framework}-${job.c.host}-`)));
        const cell: Cell = {
          os: osName,
          framework: job.c.framework,
          host: job.forced ? `${job.c.host} (forced unsupported)` : job.c.host,
          tfm: job.tfm,
          outcome: "failed",
          detail: "",
          seconds: 0,
        };
        try {
          const r = await runCaptureScenario(job.c, [job.tfm], {
            forceFail: job.forced,
            cacheDir,
            root,
            log: (m) => console.log(m),
          });
          if (job.forced && r.outcome !== "unsupported") throw new Error(`forced failure must fall back, got ${r.outcome}`);
          cell.outcome = r.outcome;
          cell.detail = r.detail;
        } catch (e) {
          cell.detail = (e instanceof Error ? e.message : String(e)).slice(0, 4000);
          console.log(`FAILED ${job.c.framework}/${job.c.host} ${job.tfm}: ${cell.detail}`);
        } finally {
          cell.seconds = Math.round((Date.now() - t0) / 1000);
          cells.push(cell);
          fs.writeFileSync(out, JSON.stringify(cells, null, 1));
          try {
            fs.rmSync(root, { recursive: true, force: true });
            fs.rmSync(cacheDir, { recursive: true, force: true });
          } catch {
            /* Windows: a dll still held; the runner is discarded */
          }
        }
      }
    })
  );
  console.log("\n" + cells.map((c) => `${c.os} ${c.framework}/${c.host} ${c.tfm}: ${c.outcome}${c.detail ? ` (${c.detail.split("\n")[0]})` : ""}`).join("\n"));
  const failed = cells.filter((c) => c.outcome === "failed");
  if (failed.length > 0) {
    throw new Error(`${failed.length} cell(s) failed:\n${failed.map((c) => `${c.framework}/${c.host} ${c.tfm}: ${c.detail}`).join("\n\n")}`);
  }
});

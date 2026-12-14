import * as assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * The published CLI package (scripts/build-npm.mjs -> dotnet-impact) as a
 * user gets it: assembled, packed with `npm pack`, installed from the
 * tarball into a scratch project, then driven through its bin shims against
 * a scaffolded .NET repo. Catches what a checkout never would: a file left
 * out of `files`, a helper source dir resolved outside the package, a
 * dependency that only devDependencies happened to provide.
 */

const REPO = path.join(__dirname, "..", "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(cmd: string, args: string[], cwd: string, timeout = 600_000): Promise<Run> {
  try {
    const r = await execFileAsync(cmd, args, {
      cwd,
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, MSBUILDTERMINALLOGGER: "off" },
      shell: process.platform === "win32",
    });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

test("npm package: packs the CLI only and runs from the installed tarball", { timeout: 1_200_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "impact-npm-"));
  try {
    // --- assemble + pack -------------------------------------------------
    const pkgDir = path.join(tmp, "pkg");
    execFileSync(process.execPath, [path.join(REPO, "scripts", "build-npm.mjs"), "--out", pkgDir, "--version", "0.0.0-test"], {
      stdio: "pipe",
    });
    const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    assert.equal(manifest.name, "dotnet-impact");
    assert.deepEqual(manifest.bin, { impact: "out/cli.js", "dotnet-impact": "out/cli.js" });
    assert.equal(manifest.devDependencies, undefined);
    assert.ok(manifest.engines?.node);
    // pi package (pi docs, packages.md): the extension, no peerDependencies.
    assert.deepEqual(manifest.pi, { extensions: ["./out/pi/extension.js"] });
    assert.ok(manifest.keywords.includes("pi-package"));
    assert.equal(manifest.peerDependencies, undefined);

    const packed = await run(npm, ["pack", "--json", "--pack-destination", tmp], pkgDir);
    assert.equal(packed.code, 0, packed.stderr);
    // npm <= 10 prints an array, npm 11 an object keyed by package name.
    const report = JSON.parse(packed.stdout);
    const info = Array.isArray(report) ? report[0] : Object.values(report)[0] as { files: Array<{ path: string }>; filename: string };
    const files: string[] = info.files.map((f: { path: string }) => f.path);
    for (const must of ["out/cli.js", "out/core/runner.js", "out/pi/extension.js", "out/core/piImpact.js", "helper-static/Program.cs", "helper-static/ImpactStaticMap.csproj", "helper-capture/ImpactCapture.csproj", "helper-capture/Capture.cs", "LICENSE", "THIRD-PARTY-NOTICES.md", "README.md", "package.json"]) {
      assert.ok(files.includes(must), `tarball lacks ${must}`);
    }
    for (const f of files) {
      assert.ok(!f.startsWith("out/test/"), `tarball ships a test: ${f}`);
      assert.ok(!f.endsWith(".map"), `tarball ships a source map: ${f}`);
      assert.ok(!/\/(bin|obj)\//.test(f), `tarball ships build output: ${f}`);
      assert.ok(!["out/extension.js", "out/cacheCommands.js"].includes(f), `tarball ships extension code: ${f}`);
      assert.ok(!f.startsWith("src/") && !f.startsWith("bench/") && !f.startsWith("docs/"), `tarball ships ${f}`);
    }
    const tarball = path.join(tmp, info.filename);

    // --- fixture + install ---------------------------------------------------
    // The tools project sits inside the repo (git-excluded), which is how an
    // agent setup would look, so `npx` run from it still finds the repo.
    const fixture = path.join(tmp, "repo");
    execFileSync(process.execPath, [path.join(REPO, "bench", "scaffold.mjs"), fixture, "small"], { stdio: "pipe" });
    fs.appendFileSync(path.join(fixture, ".git", "info", "exclude"), "\n/tools/\n");
    const tools = path.join(fixture, "tools");
    fs.mkdirSync(tools);
    fs.writeFileSync(path.join(tools, "package.json"), JSON.stringify({ name: "tools", private: true }));
    const installed = await run(npm, ["install", "--no-audit", "--no-fund", "--prefer-offline", tarball], tools);
    assert.equal(installed.code, 0, installed.stderr);

    const bin = (name: string) =>
      path.join(tools, "node_modules", ".bin", process.platform === "win32" ? `${name}.cmd` : name);
    const impact = (args: string[]) => run(bin("impact"), args, fixture);

    // Helper sources must resolve inside the installed package, not the repo.
    const installedPkg = path.join(tools, "node_modules", "dotnet-impact");
    assert.ok(fs.existsSync(path.join(installedPkg, "helper-static", "Program.cs")));

    // --- drive it ------------------------------------------------------------
    const status = await run(npm, ["exec", "--no", "--", "dotnet-impact", "status"], tools);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /impact map: 0 test classes mapped/);
    const status2 = await impact(["status"]);
    assert.equal(status2.code, 0, status2.stderr);

    // init from the package pins the installed version in the CI workflow.
    const initDry = await impact(["init", "--claude-code", "--ci", "github", "--dry-run"]);
    assert.equal(initDry.code, 0, initDry.stdout + initDry.stderr);
    assert.match(initDry.stdout, /npm install -g dotnet-impact@0\.0\.0-test/);
    assert.ok(!fs.existsSync(path.join(fixture, "CLAUDE.md")), "--dry-run wrote CLAUDE.md");

    const built = await impact(["build-map"]);
    assert.equal(built.code, 0, built.stderr);
    assert.match(built.stdout, /mapped \d+ test classes; 0 failures/);

    const target = path.join(fixture, "src", "Core", "Support.cs");
    const original = fs.readFileSync(target, "utf8");
    fs.writeFileSync(target, original.replace("x + 1;", "x + 2;"));

    const affected = await impact(["affected", "src/Core/Support.cs", "--format", "json"]);
    assert.equal(affected.code, 0, affected.stderr);
    const sel = JSON.parse(affected.stdout);
    assert.equal(sel.mapReady, true);
    assert.ok(sel.classes.length > 0, "the hot-edit target affects every test class");

    const passed = await impact(["run", "src/Core/Support.cs"]);
    assert.equal(passed.code, 0, passed.stdout + passed.stderr);

    fs.writeFileSync(target, original.replace("return n;", 'throw new System.InvalidOperationException("boom");'));
    const failed = await impact(["run", "src/Core/Support.cs"]);
    assert.equal(failed.code, 1, failed.stdout + failed.stderr);

    // The daemon from the package: it builds helper-deltas/-hotpatch/helper
    // from the package root, so a missing helper source dir shows up here.
    try {
      const none = await impact(["serve", "--status"]);
      assert.equal(none.code, 1, none.stdout + none.stderr);
      assert.match(none.stdout, /not running/);
      fs.writeFileSync(target, original.replace("x + 1;", "x + 4;"));
      const served = await impact(["run", "src/Core/Support.cs", "--daemon", "--strict", "--format", "json"]);
      assert.equal(served.code, 0, served.stdout + served.stderr);
      assert.equal(JSON.parse(served.stdout).status, "passed");
      assert.doesNotMatch(served.stderr, /daemon unavailable|running in-process|could not start the daemon|daemon exited|did not become ready/, "the run must be the daemon's");
      const up = await impact(["serve", "--status"]);
      assert.equal(up.code, 0, up.stdout + up.stderr);
      assert.match(up.stdout, /impact serve: running, pid \d+/);
      assert.match(up.stdout, /1 run\(s\)/);
    } finally {
      const stopped = await impact(["serve", "--stop"]);
      assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr);
    }
    const gone = await impact(["serve", "--status"]);
    assert.match(gone.stdout, /not running/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

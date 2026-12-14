// Test entry point: runs `node --test` with an isolated Impact cache root so
// a test run leaves nothing behind in ~/.impact.
//
// Every Runner/HotPatcher/SessionRunner a test creates keeps its state under
// cacheDirFor(repo) (shadow worktree, helper builds, map, stamps). With the
// default root that is ~/.impact/<fixture>-<hash>, one directory per temp
// fixture, and most tests never remove it. Here the root is a per-run temp
// directory (IMPACT_CACHE_DIR), removed when the run ends, pass or fail.
//
// Usage:
//   node scripts/run-tests.mjs                          the whole suite
//   node scripts/run-tests.mjs out/test/map.test.js     selected files
//   node scripts/run-tests.mjs --test-concurrency=4     extra `node --test` flags
//   IMPACT_KEEP_TEST_CACHE=1 node scripts/run-tests.mjs keep the cache root (debugging)
//
// An IMPACT_CACHE_DIR already present in the environment is used as-is and
// not removed: the caller owns it.
//
// Leak check: ~/.impact is listed before and after. New entries mean some
// test reached the default root anyway (say, a child process started with a
// scrubbed environment). That fails the run under CI, where nothing else
// writes there; locally it is only reported, because another editor window
// or test run may have created them. The shared dotnet-coverage install
// (~/.impact/dc-tool) is not per-repo state and is exempt.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith("-"));
const files = args.filter((a) => !a.startsWith("-"));
if (files.length === 0) files.push("out/test/*.test.js");

const inherited = process.env.IMPACT_CACHE_DIR;
const cacheRoot = inherited || fs.mkdtempSync(path.join(os.tmpdir(), "impact-test-cache-"));
const keep = Boolean(inherited) || Boolean(process.env.IMPACT_KEEP_TEST_CACHE);

/** Repos whose shadow worktree lives under the cache root (read from each shadow's .git pointer). */
function shadowedRepos() {
  const repos = new Set();
  let entries = [];
  try {
    entries = fs.readdirSync(cacheRoot);
  } catch {
    return repos;
  }
  for (const name of entries) {
    try {
      const pointer = fs.readFileSync(path.join(cacheRoot, name, "shadow", ".git"), "utf8");
      const m = pointer.match(/^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/m);
      if (m) repos.add(m[1]);
    } catch {
      /* no shadow in this cache */
    }
  }
  return repos;
}

const defaultRoot = path.join(os.homedir(), ".impact");
const listDefaultRoot = () => {
  try {
    return fs.readdirSync(defaultRoot);
  } catch {
    return [];
  }
};
const before = new Set(listDefaultRoot());
/** Entries that appeared in ~/.impact during the run. */
function leaked() {
  if (path.resolve(cacheRoot) === defaultRoot) return [];
  return listDefaultRoot().filter((name) => !before.has(name) && name !== "dc-tool");
}

let cleaned = false;
function cleanup() {
  if (cleaned || keep) return;
  cleaned = true;
  const repos = shadowedRepos();
  try {
    // Test hosts and helpers may take a moment to let go of their files.
    fs.rmSync(cacheRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    console.error(`run-tests: could not remove ${cacheRoot}: ${err.message}`);
  }
  // The fixtures that outlive the run still list the shadow we just removed.
  for (const repo of repos) {
    if (fs.existsSync(path.join(repo, ".git"))) {
      spawnSync("git", ["worktree", "prune"], { cwd: repo, stdio: "ignore" });
    }
  }
}

const child = spawn(process.execPath, ["--test", ...flags, ...files], {
  stdio: "inherit",
  // File capture (docs/file-capture.md) is on by default for users; the
  // suite turns it off unless asked (IMPACT_FILE_CAPTURE=1), so the tests of
  // other features keep their selections and timings. The capture tests set
  // it for the processes they start.
  env: { ...process.env, IMPACT_CACHE_DIR: cacheRoot, IMPACT_FILE_CAPTURE: process.env.IMPACT_FILE_CAPTURE ?? "0" },
});
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => child.kill(sig));
}
child.on("error", (err) => {
  console.error(`run-tests: ${err.message}`);
  cleanup();
  process.exit(1);
});
child.on("exit", (code, signal) => {
  cleanup();
  let status = signal ? 1 : (code ?? 1);
  const leaks = leaked();
  if (leaks.length > 0) {
    const strict = Boolean(process.env.CI);
    console.error(
      `run-tests: ${leaks.length} new entr${leaks.length === 1 ? "y" : "ies"} in ${defaultRoot} during the run` +
        (strict ? "" : " (not necessarily from this run)") +
        `:\n  ${leaks.slice(0, 20).join("\n  ")}`
    );
    if (strict && status === 0) status = 1;
  }
  process.exit(status);
});

// Lists (default) or removes (--delete) Impact cache directories that test
// runs leaked into ~/.impact before the suite got its own cache root.
//
// A directory is a candidate only when ALL of these hold:
//   1. its name is `<basename>-<12 hex>` where <basename> looks like a test
//      fixture made by fs.mkdtemp: `impact-<something>-<6 chars>`
//   2. the repo it was a cache for can be identified, either from the shadow
//      worktree's `.git` pointer or because <tmpdir>/<basename> hashes to the
//      directory's suffix
//   3. that repo no longer exists on disk
// Anything else (real repos, the shared dotnet-coverage install, caches whose
// source cannot be identified) is left alone and listed under "kept".
//
// Usage:
//   node scripts/clean-test-caches.mjs             dry run: list + sizes
//   node scripts/clean-test-caches.mjs --delete    remove the candidates
//   node scripts/clean-test-caches.mjs --root DIR  a cache root other than ~/.impact
//   node scripts/clean-test-caches.mjs --verbose   also list what is kept, and why
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const argv = process.argv.slice(2);
const doDelete = argv.includes("--delete");
const verbose = argv.includes("--verbose");
const rootIdx = argv.indexOf("--root");
const root = rootIdx >= 0 ? path.resolve(argv[rootIdx + 1]) : path.join(os.homedir(), ".impact");

const TEST_CACHE = /^(impact-[A-Za-z0-9._-]+-[A-Za-z0-9]{6})-([0-9a-f]{12})$/;

/** Same derivation as cacheDirFor() in src/core/util.ts. */
const suffixFor = (repo) =>
  crypto.createHash("sha1").update(path.resolve(repo).toLowerCase()).digest("hex").slice(0, 12);

/** The repo a cache belongs to, or null when it cannot be established. */
function sourceRepoOf(cacheDir, basename, suffix) {
  // A shadow worktree's .git file reads "gitdir: <repo>/.git/worktrees/<name>".
  try {
    const pointer = fs.readFileSync(path.join(cacheDir, "shadow", ".git"), "utf8");
    const m = pointer.match(/^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/m);
    if (m && path.basename(m[1]) === basename && suffixFor(m[1]) === suffix) return m[1];
  } catch {
    /* no shadow (the fixture was not a git repo, or prepare() never ran) */
  }
  const guesses = new Set([os.tmpdir(), "/tmp", process.env.TMPDIR, process.env.TEMP, process.env.TMP].filter(Boolean));
  for (const dir of guesses) {
    const repo = path.join(dir, basename);
    if (suffixFor(repo) === suffix) return repo;
  }
  return null;
}

function sizeOf(dir) {
  try {
    // du is an order of magnitude faster than walking 19 GB in JS.
    return Number(execFileSync("du", ["-sk", dir], { encoding: "utf8" }).split(/\s/)[0]) * 1024;
  } catch {
    let total = 0;
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) walk(p);
        else total += fs.lstatSync(p).size;
      }
    };
    try { walk(dir); } catch { /* partial */ }
    return total;
  }
}
const human = (bytes) =>
  bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(1)} GB` : `${(bytes / 2 ** 20).toFixed(1)} MB`;

if (!fs.existsSync(root)) {
  console.log(`${root} does not exist; nothing to clean`);
  process.exit(0);
}

const candidates = [];
const kept = [];
for (const e of fs.readdirSync(root, { withFileTypes: true })) {
  if (!e.isDirectory()) continue;
  const dir = path.join(root, e.name);
  const m = e.name.match(TEST_CACHE);
  if (!m) {
    kept.push([e.name, "not a test-fixture name"]);
    continue;
  }
  const repo = sourceRepoOf(dir, m[1], m[2]);
  if (!repo) kept.push([e.name, "source repo could not be identified"]);
  else if (fs.existsSync(repo)) kept.push([e.name, `source repo still exists: ${repo}`]);
  else candidates.push({ name: e.name, dir, repo });
}

let total = 0;
const byPrefix = new Map();
for (const c of candidates) {
  c.bytes = sizeOf(c.dir);
  total += c.bytes;
  const prefix = c.name.replace(/-[A-Za-z0-9]{6}-[0-9a-f]{12}$/, "");
  const agg = byPrefix.get(prefix) ?? { n: 0, bytes: 0 };
  agg.n++;
  agg.bytes += c.bytes;
  byPrefix.set(prefix, agg);
}

console.log(`${root}: ${candidates.length} leaked test cache(s), ${human(total)}; ${kept.length} other entr${kept.length === 1 ? "y" : "ies"} kept`);
for (const [prefix, agg] of [...byPrefix].sort((a, b) => b[1].bytes - a[1].bytes)) {
  console.log(`  ${String(agg.n).padStart(4)}  ${human(agg.bytes).padStart(10)}  ${prefix}-*`);
}
if (verbose) {
  console.log("\nkept:");
  for (const [name, why] of kept) console.log(`  ${name}  (${why})`);
}

if (!doDelete) {
  if (candidates.length) console.log("\ndry run: nothing removed. Re-run with --delete to remove them.");
  process.exit(0);
}

let removed = 0;
let freed = 0;
for (const c of candidates) {
  try {
    fs.rmSync(c.dir, { recursive: true, force: true, maxRetries: 3 });
    removed++;
    freed += c.bytes;
  } catch (err) {
    console.error(`  could not remove ${c.name}: ${err.message}`);
  }
}
console.log(`\nremoved ${removed}/${candidates.length} directories, ${human(freed)}`);

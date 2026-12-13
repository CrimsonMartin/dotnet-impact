import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

// Every test in this file runs against a throwaway cache root; nothing here
// may ever look at the real ~/.impact.
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-cacheroot-")));
process.env.IMPACT_CACHE_DIR = ROOT;

import {
  autoPrune,
  clearRepoCache,
  findUnusedInCache,
  PathEscapeError,
  planPrune,
  probeSource,
  pruneCaches,
  readCacheMeta,
  recordCacheUse,
  releaseCacheUse,
  resolveInside,
  scanCaches,
} from "../core/cachePrune";
import { hash as coverageCopyKey } from "../core/coverageSession";
import { cacheDirFor, cacheRoot } from "../core/util";

const DAY = 24 * 60 * 60 * 1000;
const tmpDirs: string[] = [ROOT];
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });

/** Tmp git repo with one committed project; lives in its own parent so it can be deleted whole. */
function scaffoldRepo(): string {
  const root = path.join(tmp("impact-cp-src-"), "repo");
  fs.mkdirSync(path.join(root, "src", "A"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "A", "A.csproj"), `<Project Sdk="Microsoft.NET.Sdk"></Project>`);
  fs.writeFileSync(path.join(root, "src", "A", "A.cs"), "class A {}");
  fs.writeFileSync(path.join(root, "keep.txt"), "keeps the parent non-empty after the repo is gone");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  return root;
}

/** Delete the repo but leave a sibling so its parent does not look like a bare mount point. */
function deleteRepo(repo: string): void {
  fs.writeFileSync(path.join(path.dirname(repo), "sibling.txt"), "x");
  fs.rmSync(repo, { recursive: true, force: true });
}

function addShadow(repo: string): string {
  const cache = cacheDirFor(repo);
  fs.mkdirSync(cache, { recursive: true });
  const shadow = path.join(cache, "shadow");
  git(repo, "worktree", "add", "-q", "--detach", shadow, "HEAD");
  return shadow;
}

/** A cache with every kind of content: heavy parts and the small learned state. */
function fillCache(repo: string, heavyBytes = 64 * 1024): string {
  const cache = cacheDirFor(repo);
  fs.mkdirSync(path.join(cache, "coverage-warm", "bin", "abc"), { recursive: true });
  fs.writeFileSync(path.join(cache, "coverage-warm", "bin", "abc", "A.dll"), Buffer.alloc(heavyBytes, 1));
  fs.mkdirSync(path.join(cache, "binlogs"), { recursive: true });
  fs.writeFileSync(path.join(cache, "binlogs", "A.binlog"), Buffer.alloc(4096, 1));
  fs.mkdirSync(path.join(cache, "helper-bin"), { recursive: true });
  fs.writeFileSync(path.join(cache, "helper-bin", "ImpactRunner.dll"), Buffer.alloc(4096, 1));
  for (const f of ["impact-map.json", "learned-bindings.json", "discovery-cache.json", "binlogs.json", "own-stamps.json"])
    fs.writeFileSync(path.join(cache, f), "{}");
  return cache;
}

/** Own the cache as Impact would, without leaving this process marked as a live user. */
function own(repo: string, now = Date.now()): void {
  recordCacheUse(repo, { now });
  releaseCacheUse(repo);
}

function worktrees(repo: string): string {
  return git(repo, "worktree", "list", "--porcelain");
}

test("recordCacheUse: writes owner meta and an in-use marker, at most once an hour", () => {
  const repo = scaffoldRepo();
  const cache = cacheDirFor(repo);
  const t0 = Date.now();
  recordCacheUse(repo, { now: t0, extensionVersion: "9.9.9" });
  const meta = readCacheMeta(cache)!;
  assert.equal(meta.repoRoot, path.resolve(repo));
  assert.equal(meta.extensionVersion, "9.9.9");
  assert.equal(Date.parse(meta.lastUsed), t0);
  assert.ok(fs.existsSync(path.join(cache, "in-use", String(process.pid))));

  recordCacheUse(repo, { now: t0 + 10 * 60 * 1000, extensionVersion: "9.9.9" });
  assert.equal(Date.parse(readCacheMeta(cache)!.lastUsed), t0, "within the hour: no rewrite");
  recordCacheUse(repo, { now: t0 + 61 * 60 * 1000, extensionVersion: "9.9.9" });
  assert.equal(Date.parse(readCacheMeta(cache)!.lastUsed), t0 + 61 * 60 * 1000);
  assert.equal(readCacheMeta(cache)!.createdAt, new Date(t0).toISOString());

  releaseCacheUse(repo);
  assert.ok(!fs.existsSync(path.join(cache, "in-use", String(process.pid))));
});

test("orphan (meta): source repo gone -> whole cache removed; live repo kept", async () => {
  const gone = scaffoldRepo();
  const live = scaffoldRepo();
  own(gone);
  own(live);
  fillCache(gone);
  fillCache(live);
  deleteRepo(gone);

  const report = (await pruneCaches())!;
  assert.ok(!fs.existsSync(cacheDirFor(gone)));
  assert.ok(fs.existsSync(path.join(cacheDirFor(live), "coverage-warm")));
  const a = report.actions.find((x) => x.cache.dir === cacheDirFor(gone))!;
  assert.equal(a.reason, "orphaned");
  assert.ok(a.freedBytes >= 64 * 1024);
  assert.match(report.summary, /^cache: freed .* \(1 orphaned\)$/);
  fs.rmSync(cacheDirFor(live), { recursive: true, force: true });
});

test("orphan (legacy gitfile): no meta, shadow's git directory gone -> removed; present -> kept", async () => {
  const gone = scaffoldRepo();
  const live = scaffoldRepo();
  addShadow(gone);
  addShadow(live);
  deleteRepo(gone);

  const { caches } = await scanCaches();
  const g = caches.find((c) => c.dir === cacheDirFor(gone))!;
  assert.equal(g.owner, "gitfile");
  assert.equal(g.sourceState, "missing");
  assert.equal(caches.find((c) => c.dir === cacheDirFor(live))!.sourceState, "present");

  await pruneCaches();
  assert.ok(!fs.existsSync(cacheDirFor(gone)));
  assert.ok(fs.existsSync(path.join(cacheDirFor(live), "shadow", ".git")));
  await clearRepoCache(live);
});

test("source on a volume that looks unmounted is not treated as gone", async () => {
  const mount = tmp("impact-cp-mnt-"); // empty directory = bare mount point
  assert.equal(probeSource(path.join(mount, "source", "repo")), "unreachable");
  assert.equal(probeSource(path.join(path.parse(mount).root, "impact-no-such-volume", "repo")), "unreachable");
  fs.writeFileSync(path.join(mount, "other"), "x");
  assert.equal(probeSource(path.join(mount, "source", "repo")), "missing");

  const repo = path.join(tmp("impact-cp-mnt-"), "source", "repo");
  own(repo);
  fillCache(repo);
  await pruneCaches();
  assert.ok(fs.existsSync(path.join(cacheDirFor(repo), "coverage-warm")), "unreachable source: untouched while fresh");
  fs.rmSync(cacheDirFor(repo), { recursive: true, force: true });
});

test("stale tiers: heavy parts go after staleDays (worktree deregistered), everything after removeAfterDays", async () => {
  const repo = scaffoldRepo();
  own(repo);
  const shadow = addShadow(repo);
  const cache = fillCache(repo);
  for (const f of ["locate-cache.json", "staticmap-stamp.json", "testlist-input-2147483646.json"])
    fs.writeFileSync(path.join(cache, f), "{}");
  assert.match(worktrees(repo), /shadow/);

  // Not stale yet.
  await pruneCaches({ now: Date.now() + 29 * DAY });
  assert.ok(fs.existsSync(shadow));

  const report = (await pruneCaches({ now: Date.now() + 31 * DAY }))!;
  assert.equal(report.actions.find((a) => a.cache.dir === cache)!.reason, "stale");
  for (const gone of ["shadow", "coverage-warm", "binlogs", "helper-bin", "binlogs.json", "own-stamps.json", "testlist-input-2147483646.json"])
    assert.ok(!fs.existsSync(path.join(cache, gone)), `${gone} removed`);
  for (const kept of ["impact-map.json", "learned-bindings.json", "discovery-cache.json", "cache-meta.json", "locate-cache.json", "staticmap-stamp.json"])
    assert.ok(fs.existsSync(path.join(cache, kept)), `${kept} kept`);
  assert.doesNotMatch(worktrees(repo), /shadow/, "no stale worktree registration in the source repo");
  assert.ok(!fs.existsSync(path.join(cache, "shadow.lock")), "lock released");

  // Already stripped: a later pass has nothing to do and says nothing.
  const again = (await pruneCaches({ now: Date.now() + 40 * DAY }))!;
  assert.equal(again.actions.length, 0);
  assert.equal(again.summary, "");

  const late = (await pruneCaches({ now: Date.now() + 181 * DAY }))!;
  assert.equal(late.actions.find((a) => a.cache.dir === cache)!.reason, "expired");
  assert.ok(!fs.existsSync(cache));
});

test("staleDays setting is honoured", async () => {
  const repo = scaffoldRepo();
  own(repo);
  const cache = fillCache(repo);
  await pruneCaches({ now: Date.now() + 8 * DAY, staleDays: 7 });
  assert.ok(!fs.existsSync(path.join(cache, "coverage-warm")));
  assert.ok(fs.existsSync(path.join(cache, "impact-map.json")));
  fs.rmSync(cache, { recursive: true, force: true });
});

test("unowned legacy cache (no meta, no shadow): removed whole once stale, kept while fresh", async () => {
  const cache = path.join(ROOT, "impact-leftover-abc123-0123456789ab");
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, "last-failures.json"), "[]");
  await pruneCaches();
  assert.ok(fs.existsSync(cache));
  const report = (await pruneCaches({ now: Date.now() + 31 * DAY }))!;
  assert.equal(report.actions.find((a) => a.cache.dir === cache)!.reason, "unowned");
  assert.ok(!fs.existsSync(cache));

  // The same, but holding learned state: treated as stale, the state survives.
  const learned = path.join(ROOT, "some-repo-0123456789ac");
  fs.mkdirSync(path.join(learned, "staticmap-bin"), { recursive: true });
  fs.writeFileSync(path.join(learned, "staticmap-bin", "ImpactStaticMap.dll"), "x");
  fs.writeFileSync(path.join(learned, "impact-map.json"), "{}");
  const r2 = (await pruneCaches({ now: Date.now() + 31 * DAY }))!;
  assert.deepEqual(r2.actions.map((a) => [a.cache.dir, a.kind, a.reason]), [[learned, "heavy", "stale"]]);
  assert.ok(!fs.existsSync(path.join(learned, "staticmap-bin")));
  assert.ok(fs.existsSync(path.join(learned, "impact-map.json")));
  fs.rmSync(learned, { recursive: true, force: true });
});

test("entries that are not cache directories are never touched", async () => {
  fs.mkdirSync(path.join(ROOT, "dc-tool"));
  fs.writeFileSync(path.join(ROOT, "dc-tool", "tool"), "x");
  fs.writeFileSync(path.join(ROOT, "notes-0123456789ab"), "a file, not a directory");
  await pruneCaches({ now: Date.now() + 1000 * DAY });
  assert.ok(fs.existsSync(path.join(ROOT, "dc-tool", "tool")));
  assert.ok(fs.existsSync(path.join(ROOT, "notes-0123456789ab")));
  fs.rmSync(path.join(ROOT, "dc-tool"), { recursive: true });
  fs.rmSync(path.join(ROOT, "notes-0123456789ab"));
});

test("size budget: least recently used repos lose their heavy parts first; the current repo never", async () => {
  const t0 = Date.now();
  const MB = 1024 * 1024;
  const repos = [scaffoldRepo(), scaffoldRepo(), scaffoldRepo(), scaffoldRepo()];
  // repos[0] is the oldest AND the current repo; then 1 (older), 2, 3 (newest).
  repos.forEach((r, i) => {
    own(r, t0 - (20 - i) * DAY);
    fillCache(r, MB);
  });
  // Used 6 days ago: inside the protection window, so never evicted for the budget.
  const recent = scaffoldRepo();
  own(recent, t0 - 6 * DAY);
  fillCache(recent, MB);
  const opts = { currentRepo: repos[0], now: t0 };
  const { caches } = await scanCaches(opts);
  const total = caches.reduce((n, c) => n + c.sizeBytes, 0);

  // Budget one byte under the total: exactly one eviction, the LRU non-current repo.
  const plan = planPrune(caches, { ...opts, maxSizeBytes: total - 1 });
  assert.deepEqual(plan.actions.map((a) => [a.cache.dir, a.kind, a.reason]), [[cacheDirFor(repos[1]), "heavy", "budget"]]);

  // Budget of one byte: everything evictable goes, oldest first, current stays, and we say so.
  const report = (await pruneCaches({ ...opts, maxSizeBytes: 1 }))!;
  assert.deepEqual(
    report.actions.map((a) => a.cache.dir),
    [cacheDirFor(repos[1]), cacheDirFor(repos[2]), cacheDirFor(repos[3])]
  );
  assert.ok(report.overBudget);
  assert.match(report.summary, /3 over budget/);
  assert.ok(fs.existsSync(path.join(cacheDirFor(repos[0]), "coverage-warm", "bin", "abc", "A.dll")), "current untouched");
  for (const r of repos.slice(1)) {
    assert.ok(!fs.existsSync(path.join(cacheDirFor(r), "coverage-warm")));
    assert.ok(fs.existsSync(path.join(cacheDirFor(r), "impact-map.json")), "learned state survives eviction");
  }
  assert.ok(
    fs.existsSync(path.join(cacheDirFor(recent), "coverage-warm", "bin", "abc", "A.dll")),
    "recently used repo keeps its heavy parts even though the total is still over budget"
  );
  // One day later it is past the window and goes like any other.
  const later = (await pruneCaches({ ...opts, now: t0 + DAY, maxSizeBytes: 1 }))!;
  assert.deepEqual(later.actions.map((a) => [a.cache.dir, a.reason]), [[cacheDirFor(recent), "budget"]]);
  for (const r of [...repos, recent]) fs.rmSync(cacheDirFor(r), { recursive: true, force: true });
});

test("current repo is never evicted, even orphan-shaped or ancient", async () => {
  const repo = scaffoldRepo();
  own(repo);
  const cache = fillCache(repo);
  const report = (await pruneCaches({ currentRepo: repo, now: Date.now() + 1000 * DAY, maxSizeBytes: 1 }))!;
  assert.equal(report.actions.length, 0);
  assert.ok(fs.existsSync(path.join(cache, "coverage-warm", "bin", "abc", "A.dll")));
  fs.rmSync(cache, { recursive: true, force: true });
});

test("held shadow lock or a live user -> skipped, nothing deleted", async () => {
  const locked = scaffoldRepo();
  const used = scaffoldRepo();
  own(locked);
  fillCache(locked);
  fillCache(used);
  fs.writeFileSync(path.join(cacheDirFor(locked), "shadow.lock"), String(process.pid)); // a live holder
  recordCacheUse(used); // this process has it open
  deleteRepo(locked);
  deleteRepo(used);

  const report = (await pruneCaches())!;
  assert.equal(report.actions.length, 0);
  assert.ok(fs.existsSync(path.join(cacheDirFor(locked), "coverage-warm")));
  assert.ok(fs.existsSync(path.join(cacheDirFor(used), "coverage-warm")));
  const reasons = report.skipped.map((s) => s.reason).sort();
  assert.match(reasons[0], /in use by pid/);
  assert.match(reasons[1], /shadow lock held/);

  // A lock left by a dead process and a marker of a dead pid do not block.
  fs.writeFileSync(path.join(cacheDirFor(locked), "shadow.lock"), "2147483646");
  releaseCacheUse(used);
  fs.writeFileSync(path.join(cacheDirFor(used), "in-use", "2147483646"), "x");
  await pruneCaches();
  assert.ok(!fs.existsSync(cacheDirFor(locked)));
  assert.ok(!fs.existsSync(cacheDirFor(used)));
});

test("path escape: nothing outside the cache root is deleted", async () => {
  const outside = tmp("impact-cp-outside-");
  fs.writeFileSync(path.join(outside, "precious.txt"), "do not delete");
  fs.mkdirSync(path.join(outside, "dir"));
  fs.writeFileSync(path.join(outside, "dir", "precious.txt"), "do not delete");

  assert.throws(() => resolveInside(ROOT, path.join(outside, "precious.txt")), PathEscapeError);
  assert.throws(() => resolveInside(ROOT, path.join(ROOT, "..", path.basename(outside))), PathEscapeError);
  assert.throws(() => resolveInside(ROOT, ROOT), PathEscapeError);
  assert.equal(resolveInside(ROOT, path.join(ROOT, "x-0123456789ab")), path.join(ROOT, "x-0123456789ab"));

  // A cache directory that is itself a symlink out of the root: skipped.
  const linkCache = path.join(ROOT, "linked-0123456789ab");
  fs.symlinkSync(outside, linkCache, "dir");
  assert.throws(() => resolveInside(ROOT, path.join(linkCache, "precious.txt")), PathEscapeError);

  // A real cache holding symlinks (as `shadow` and as a plain entry) that point out.
  const repo = scaffoldRepo();
  own(repo);
  const cache = fillCache(repo);
  fs.symlinkSync(path.join(outside, "dir"), path.join(cache, "shadow"), "dir");
  fs.symlinkSync(outside, path.join(cache, "staticmap-bin"), "dir");
  deleteRepo(repo);

  const report = (await pruneCaches({ now: Date.now() + 1000 * DAY }))!;
  assert.ok(report.skipped.some((s) => s.name === "linked-0123456789ab" && /symlink/.test(s.reason)));
  assert.ok(!fs.existsSync(cache), "the cache itself is removed, links and all");
  assert.ok(fs.lstatSync(linkCache).isSymbolicLink(), "symlinked cache dir left alone");
  assert.equal(fs.readFileSync(path.join(outside, "precious.txt"), "utf8"), "do not delete");
  assert.equal(fs.readFileSync(path.join(outside, "dir", "precious.txt"), "utf8"), "do not delete");
  fs.rmSync(linkCache);
});

test("meta naming another repo is not trusted", async () => {
  const repo = scaffoldRepo();
  const other = scaffoldRepo();
  own(repo);
  const cache = fillCache(repo);
  const meta = readCacheMeta(cache)!;
  fs.writeFileSync(path.join(cache, "cache-meta.json"), JSON.stringify({ ...meta, repoRoot: other }));
  deleteRepo(other);
  const { caches } = await scanCaches();
  const c = caches.find((x) => x.dir === cache)!;
  assert.equal(c.owner, "unknown");
  assert.equal(c.sourceState, "unknown");
  fs.rmSync(cache, { recursive: true, force: true });
});

test("dry run changes nothing and reports what it would free", async () => {
  const repo = scaffoldRepo();
  own(repo);
  const cache = fillCache(repo);
  deleteRepo(repo);
  const before = fs.readdirSync(ROOT).sort();
  const report = (await pruneCaches({ dryRun: true }))!;
  assert.deepEqual(fs.readdirSync(ROOT).sort(), before);
  assert.ok(fs.existsSync(path.join(cache, "coverage-warm", "bin", "abc", "A.dll")));
  assert.ok(!fs.existsSync(path.join(cache, "shadow.lock")));
  assert.match(report.summary, /^cache: would free .* \(1 orphaned\)$/);
  assert.ok(report.freedBytes >= 64 * 1024);
  fs.rmSync(cache, { recursive: true, force: true });
});

test("tidy current repo: dead coverage copies, build logs and target frameworks go; live ones stay", async () => {
  const repo = scaffoldRepo();
  own(repo);
  const shadow = addShadow(repo);
  const cache = cacheDirFor(repo);
  const proj = path.join(shadow, "src", "A");
  const mk = (rel: string, mtime?: Date) => {
    const p = path.join(proj, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "x");
    if (mtime) fs.utimesSync(p, mtime, mtime);
  };
  const old = new Date(Date.now() - 10 * DAY);
  const older = new Date(Date.now() - 20 * DAY);
  // net6.0 was built before the last restore, which now targets net8.0 only.
  mk("bin/Debug/net6.0/A.dll", old);
  mk("obj/Debug/net6.0/A.dll", old);
  mk("bin/Debug/net8.0/A.dll");
  mk("obj/Debug/net8.0/A.dll");
  // A Release build of net8.0 older than the Debug one: never loaded again.
  mk("bin/Release/net8.0/A.dll", older);
  mk("obj/Release/net8.0/A.dll", older);
  // net7.0 is not targeted either, but something wrote it after the restore: no proof, kept.
  mk("bin/Debug/net7.0/A.dll");
  mk("bin/Debug/not-a-tfm/A.dll", old);
  fs.writeFileSync(
    path.join(proj, "obj", "project.assets.json"),
    JSON.stringify({ targets: { "net8.0": {} }, project: { frameworks: { "net8.0": { targetAlias: "net8.0" } } } })
  );
  const restoredAt = new Date(Date.now() - 5 * DAY);
  fs.utimesSync(path.join(proj, "obj", "project.assets.json"), restoredAt, restoredAt);

  const liveKey = coverageCopyKey(path.join(proj, "bin", "Debug", "net8.0"));
  // A complete copy, a copy of a vanished dir, an abandoned copy and one still being written.
  const abandonedKey = coverageCopyKey(path.join(proj, "bin", "Debug", "net7.0"));
  const inFlightKey = coverageCopyKey(path.join(proj, "bin", "Debug", "not-a-tfm"));
  for (const k of [liveKey, "deadbeef", abandonedKey, inFlightKey]) {
    fs.mkdirSync(path.join(cache, "coverage-warm", "bin", k), { recursive: true });
    fs.writeFileSync(path.join(cache, "coverage-warm", "bin", k, "A.dll"), "x");
  }
  fs.writeFileSync(path.join(cache, "coverage-warm", "bin", liveKey, ".impact-cov-stamp"), "stamp");
  fs.utimesSync(path.join(cache, "coverage-warm", "bin", abandonedKey), old, old);
  fs.mkdirSync(path.join(cache, "binlogs"));
  for (const f of ["testlist-input-2147483646.json", `testlist-input-${process.pid}.json`]) fs.writeFileSync(path.join(cache, f), "[]");
  for (const f of ["A.binlog", "A.complog", "Gone.binlog", "Gone.complog", "notes.txt"])
    fs.writeFileSync(path.join(cache, "binlogs", f), "x");

  const found = (await findUnusedInCache(repo)).map((u) => path.relative(cache, u.path).split(path.sep).join("/")).sort();
  assert.deepEqual(found, [
    "binlogs/Gone.binlog",
    "testlist-input-2147483646.json",
    "binlogs/Gone.complog",
    `coverage-warm/bin/${abandonedKey}`,
    "coverage-warm/bin/deadbeef",
    "shadow/src/A/bin/Debug/net6.0",
    "shadow/src/A/bin/Release/net8.0",
    "shadow/src/A/obj/Debug/net6.0",
    "shadow/src/A/obj/Release/net8.0",
  ].sort());

  const dry = (await pruneCaches({ currentRepo: repo, dryRun: true }))!;
  assert.equal(dry.current.items.length, 9);
  assert.ok(fs.existsSync(path.join(cache, "coverage-warm", "bin", "deadbeef")));

  const report = (await pruneCaches({ currentRepo: repo }))!;
  assert.equal(report.current.items.length, 9);
  assert.match(report.summary, /9 unused in this repo/);
  for (const rel of found) assert.ok(!fs.existsSync(path.join(cache, rel)), `${rel} removed`);
  for (const rel of [
    `coverage-warm/bin/${liveKey}/A.dll`,
    "binlogs/A.binlog",
    "binlogs/A.complog",
    "binlogs/notes.txt",
    `testlist-input-${process.pid}.json`,
    "shadow/src/A/bin/Debug/net8.0/A.dll",
    "shadow/src/A/bin/Debug/net7.0/A.dll",
    "shadow/src/A/bin/Debug/not-a-tfm/A.dll",
    "shadow/src/A/A.cs",
  ])
    assert.ok(fs.existsSync(path.join(cache, rel)), `${rel} kept`);

  // While one of our own shadow phases holds the lock the tidy pass stands down.
  fs.mkdirSync(path.join(cache, "coverage-warm", "bin", "deadbeef"));
  fs.writeFileSync(path.join(cache, "shadow.lock"), String(process.pid));
  const busy = (await pruneCaches({ currentRepo: repo }))!;
  assert.equal(busy.current.items.length, 0);
  assert.ok(fs.existsSync(path.join(cache, "coverage-warm", "bin", "deadbeef")));
  fs.rmSync(path.join(cache, "shadow.lock"));

  assert.equal(typeof (await clearRepoCache(repo)), "number");
});

test("tidy: tracked files under bin/ are never removed", async () => {
  const repo = scaffoldRepo();
  fs.mkdirSync(path.join(repo, "src", "A", "bin", "Debug", "net6.0"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "A", "bin", "Debug", "net6.0", "vendored.dll"), "x");
  git(repo, "add", "-f", "-A");
  git(repo, "commit", "-qm", "vendored");
  own(repo);
  const shadow = addShadow(repo);
  const proj = path.join(shadow, "src", "A");
  const old = new Date(Date.now() - 10 * DAY);
  fs.utimesSync(path.join(proj, "bin", "Debug", "net6.0", "vendored.dll"), old, old);
  fs.mkdirSync(path.join(proj, "obj"));
  fs.writeFileSync(path.join(proj, "obj", "project.assets.json"), JSON.stringify({ targets: { "net8.0": {} } }));
  assert.deepEqual(await findUnusedInCache(repo), []);
  await clearRepoCache(repo);
});

test("clearRepoCache: removes the cache and its worktree registration; busy -> reason, nothing removed", async () => {
  const repo = scaffoldRepo();
  recordCacheUse(repo); // our own marker must not block our own clear
  addShadow(repo);
  const cache = fillCache(repo);

  fs.writeFileSync(path.join(cache, "shadow.lock"), String(process.pid));
  assert.equal(await clearRepoCache(repo), "shadow lock held");
  assert.ok(fs.existsSync(path.join(cache, "shadow", ".git")));
  fs.rmSync(path.join(cache, "shadow.lock"));

  const freed = await clearRepoCache(repo);
  assert.ok(typeof freed === "number" && freed > 64 * 1024);
  assert.ok(!fs.existsSync(cache));
  assert.doesNotMatch(worktrees(repo), /shadow/);
  assert.equal(await clearRepoCache(repo), 0, "nothing left: a no-op");
});

test("autoPrune: at most once a day, and never while another process prunes", async () => {
  const repo = scaffoldRepo();
  own(repo);
  const cache = fillCache(repo);
  deleteRepo(repo);
  fs.rmSync(path.join(ROOT, ".prune-state.json"), { force: true });

  fs.writeFileSync(path.join(ROOT, ".prune.lock"), String(process.pid)); // someone is pruning
  assert.equal(await autoPrune(), null);
  assert.ok(fs.existsSync(cache));
  fs.rmSync(path.join(ROOT, ".prune.lock"));

  const lines: string[] = [];
  const first = await autoPrune({ log: (m) => lines.push(m) });
  assert.ok(first);
  assert.ok(!fs.existsSync(cache));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^cache: freed \d+ kB \(1 orphaned\)$/);
  assert.ok(!fs.existsSync(path.join(ROOT, ".prune.lock")));

  const repo2 = scaffoldRepo();
  own(repo2);
  fillCache(repo2);
  deleteRepo(repo2);
  assert.equal(await autoPrune(), null, "second pass within the day");
  assert.ok(fs.existsSync(cacheDirFor(repo2)));
  assert.ok(await autoPrune({ now: Date.now() + DAY + 1000 }));
  assert.ok(!fs.existsSync(cacheDirFor(repo2)));
});

test("impact cache status|prune|clear", async () => {
  const { runCacheCommand } = await import("../core/cacheCli");
  const { parseCliArgs, validateCommandArgs } = await import("../core/cliArgs");
  const run = async (argv: string[], repo?: string) => {
    const parsed = parseCliArgs(argv);
    assert.deepEqual([...parsed.errors, ...validateCommandArgs(parsed)], []);
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCacheCommand(parsed, repo, (l) => out.push(l), (l) => err.push(l));
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const gone = scaffoldRepo();
  const live = scaffoldRepo();
  own(gone);
  own(live);
  fillCache(gone);
  addShadow(live);
  fillCache(live);
  deleteRepo(gone);
  const goneName = path.basename(cacheDirFor(gone));

  const status = await run(["cache", "status"], live);
  assert.equal(status.code, 0);
  assert.match(status.out, new RegExp(`${goneName}.*source gone`));
  assert.match(status.out, new RegExp(`${path.basename(cacheDirFor(live))}.*current`));

  const dry = await run(["cache", "prune", "--dry-run"], live);
  assert.equal(dry.code, 0);
  assert.match(dry.out, new RegExp(`would remove cache ${goneName} \\(orphaned`));
  assert.ok(fs.existsSync(cacheDirFor(gone)));

  const real = await run(["cache", "prune"], live);
  assert.match(real.out, new RegExp(`removed cache ${goneName} \\(orphaned`));
  // fillCache's dead coverage copy and its per-repo helper build (superseded by the shared one)
  assert.match(real.out, /cache: freed .* \(1 orphaned, 2 unused in this repo\)/);
  assert.match(real.out, /removed helper-bin \(per-repo helper build superseded by the shared one\)/);
  assert.ok(!fs.existsSync(cacheDirFor(gone)));
  assert.ok(fs.existsSync(path.join(cacheDirFor(live), "shadow")), "current repo untouched");

  const clear = await run(["cache", "clear"], live);
  assert.equal(clear.code, 0);
  assert.ok(!fs.existsSync(cacheDirFor(live)));
  assert.doesNotMatch(worktrees(live), /shadow/);

  assert.equal((await run(["cache", "clear"])).code, 1, "clear needs a repository");
  assert.equal((await run(["cache"])).code, 2);
  assert.equal((await run(["cache", "bogus"])).code, 2);
  assert.equal((await run(["cache", "status", "--dry-run"])).code, 2);
  assert.equal((await run(["cache", "prune", "--stale-days", "soon"])).code, 2);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["status", "--dry-run"])), ["--dry-run is not valid for status"]);
});

test("the cache root honours IMPACT_CACHE_DIR", () => {
  assert.equal(cacheRoot(), ROOT);
  assert.equal(path.dirname(cacheDirFor("/somewhere/repo")), ROOT);
});

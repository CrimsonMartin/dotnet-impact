import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { recordCacheUse, releaseCacheUse } from "../core/cachePrune";
import type { ImpactMapData } from "../core/map";
import { buildProjectGraph } from "../core/projects";
import { findSiblingCaches, seedMapRows, sweepOrphanSiblings } from "../core/siblings";
import { cacheDirFor, gitCommonDirSync, replaceFileCopy } from "../core/util";

/**
 * Worktree cache seeding without a .NET SDK: repository identity, sibling
 * discovery, the map-row translation rules, and the orphan sweep that
 * removes a deleted worktree's cache together with its shadow registration.
 */

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv }).toString();

function repo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-seed-unit-"));
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write("src/Lib/Lib.csproj", '<Project Sdk="Microsoft.NET.Sdk"></Project>');
  write("src/Lib/A.cs", "class A {}");
  write("src/Lib/B.cs", "class B {}");
  write("src/Other/Other.csproj", '<Project Sdk="Microsoft.NET.Sdk"></Project>');
  write("src/Other/O.cs", "class O {}");
  write(
    "tests/T/T.csproj",
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="2.9.0" />' +
      '<ProjectReference Include="../../src/Lib/Lib.csproj" /></ItemGroup></Project>'
  );
  write("tests/T/ATests.cs", "class ATests {}");
  write("tests/T/BTests.cs", "class BTests {}");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  return root;
}

const siblingMap = (): ImpactMapData => ({
  version: 1,
  entries: {
    "T.ATests": { csproj: "tests/T/T.csproj", files: ["tests/T/ATests.cs", "src/Lib/A.cs"], source: "coverage", updatedAt: "x" },
    "T.BTests": { csproj: "tests/T/T.csproj", files: ["tests/T/BTests.cs", "src/Lib/B.cs"], source: "static", updatedAt: "x" },
    "Gone.Tests": { csproj: "tests/Gone/Gone.csproj", files: ["tests/Gone/G.cs"], source: "static", updatedAt: "x" },
  },
});

test("seedMapRows: identical trees keep every row of an existing project as it is", () => {
  const root = repo();
  const r = seedMapRows(siblingMap(), root, buildProjectGraph(root), new Set());
  assert.equal(r.kept, 2);
  assert.equal(r.widened, 0);
  assert.equal(r.dropped, 1, "a test project that does not exist here is not seeded");
  assert.deepEqual(r.entries["T.ATests"].files, ["tests/T/ATests.cs", "src/Lib/A.cs"]);
  assert.equal(r.entries["T.ATests"].source, "coverage");
  assert.equal(r.entries["T.ATests"].seeded, undefined);
});

test("seedMapRows: a row reading a differing file is widened to its project closure and marked seeded", () => {
  const root = repo();
  const r = seedMapRows(siblingMap(), root, buildProjectGraph(root), new Set(["src/lib/a.cs"]));
  assert.equal(r.kept, 1, "BTests read nothing that differs");
  assert.equal(r.widened, 1);
  const a = r.entries["T.ATests"];
  assert.equal(a.seeded, true);
  assert.equal(a.source, "static", "measured coverage of other code is not trusted; static recompute replaces it");
  // Every .cs file of tests/T and src/Lib (its closure), nothing from src/Other.
  assert.deepEqual(a.files, ["src/Lib/A.cs", "src/Lib/B.cs", "tests/T/ATests.cs", "tests/T/BTests.cs"]);
  assert.equal(r.entries["T.BTests"].seeded, undefined);
});

test("seedMapRows: a file new to the sibling's map inside the closure widens every row of that closure", () => {
  const root = repo();
  fs.writeFileSync(path.join(root, "src", "Lib", "New.cs"), "partial class B {}");
  const graph = buildProjectGraph(root);
  const r = seedMapRows(siblingMap(), root, graph, new Set(["src/lib/new.cs"]));
  assert.equal(r.widened, 2, "an added file (partial class, extension method) can change any binding in the closure");
  assert.ok(r.entries["T.BTests"].files.includes("src/Lib/New.cs"));
  // Outside the closure: nothing to widen.
  const r2 = seedMapRows(siblingMap(), root, graph, new Set(["src/other/new.cs"]));
  assert.equal(r2.widened, 0);
  assert.equal(r2.kept, 2);
});

test("replaceFileCopy never writes through a hard link", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impact-replace-"));
  const shared = path.join(dir, "nuget-cache.dll"); // e.g. the package cache's file
  const out = path.join(dir, "out.dll"); // a test output dir's hard link to it
  const fresh = path.join(dir, "fresh.dll");
  fs.writeFileSync(shared, "package bytes");
  fs.linkSync(shared, out);
  fs.writeFileSync(fresh, "new build");
  replaceFileCopy(fresh, out);
  assert.equal(fs.readFileSync(out, "utf8"), "new build");
  assert.equal(fs.readFileSync(shared, "utf8"), "package bytes", "the other link keeps its bytes");
  assert.equal(fs.statSync(shared).nlink, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["fresh.dll", "nuget-cache.dll", "out.dll"], "no temp file left");
});

test("repository identity: every worktree of one clone has the same git common dir", () => {
  const root = repo();
  const wt = `${root}-wt`;
  git(root, "worktree", "add", "-q", "--detach", wt, "HEAD");
  try {
    const main = gitCommonDirSync(root);
    assert.ok(main && main.endsWith(".git"));
    assert.equal(gitCommonDirSync(wt), main);
    assert.equal(gitCommonDirSync(path.join(wt, "src", "Lib")), main, "found from a subdirectory too");
    const other = repo();
    assert.notEqual(gitCommonDirSync(other), main);
  } finally {
    git(root, "worktree", "remove", "--force", wt);
  }
});

test("sibling discovery: caches whose shadow is registered in the same repository, never the own cache", () => {
  const prevRoot = process.env.IMPACT_CACHE_DIR;
  process.env.IMPACT_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "impact-seed-root-"));
  try {
    const root = repo();
    const wt = `${root}-wt`;
    git(root, "worktree", "add", "-q", "--detach", wt, "HEAD");
    // A shadow for the main checkout (registered in root/.git) and an
    // unrelated repo's cache.
    git(root, "worktree", "add", "-q", "--detach", path.join(cacheDirFor(root), "shadow"), "HEAD");
    recordCacheUse(root);
    releaseCacheUse(root);
    const other = repo();
    git(other, "worktree", "add", "-q", "--detach", path.join(cacheDirFor(other), "shadow"), "HEAD");
    const sibs = findSiblingCaches(wt, gitCommonDirSync(wt)!);
    assert.deepEqual(sibs.map((s) => s.name), [path.basename(cacheDirFor(root))]);
    assert.equal(sibs[0].repoRoot, path.resolve(root));
    assert.equal(sibs[0].repoPresent, true);
    assert.ok(sibs[0].shadowDir);
    assert.deepEqual(findSiblingCaches(root, gitCommonDirSync(root)!), [], "the own cache is not a sibling");
  } finally {
    if (prevRoot === undefined) delete process.env.IMPACT_CACHE_DIR;
    else process.env.IMPACT_CACHE_DIR = prevRoot;
  }
});

test("orphan sweep: a deleted worktree's cache goes, shadow registration included; live ones stay", async () => {
  const prevRoot = process.env.IMPACT_CACHE_DIR;
  process.env.IMPACT_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "impact-seed-root-"));
  try {
    const root = repo();
    const agent = `${root}-agent`;
    const live = `${root}-live`;
    for (const wt of [agent, live]) {
      git(root, "worktree", "add", "-q", "--detach", wt, "HEAD");
      git(root, "worktree", "add", "-q", "--detach", path.join(cacheDirFor(wt), "shadow"), "HEAD");
      recordCacheUse(wt);
      releaseCacheUse(wt);
    }
    const agentShadow = fs.realpathSync(path.join(cacheDirFor(agent), "shadow"));
    assert.match(git(root, "worktree", "list", "--porcelain"), new RegExp(agentShadow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    // The agent finished: its worktree is removed, its cache is an orphan.
    git(root, "worktree", "remove", "--force", agent);
    const removed = await sweepOrphanSiblings(root, { force: true });
    assert.deepEqual(removed, [path.basename(cacheDirFor(agent))]);
    assert.ok(!fs.existsSync(cacheDirFor(agent)), "orphaned cache removed");
    assert.ok(fs.existsSync(path.join(cacheDirFor(live), "shadow", ".git")), "a live sibling's cache is untouched");
    const list = git(root, "worktree", "list", "--porcelain");
    assert.ok(!list.includes(agentShadow), "the orphan's shadow is no longer registered in the repository");

    // Throttled: a second sweep right away does not even look.
    git(root, "worktree", "remove", "--force", live);
    assert.deepEqual(await sweepOrphanSiblings(root), []);
    assert.deepEqual(await sweepOrphanSiblings(root, { force: true }), [path.basename(cacheDirFor(live))]);
  } finally {
    if (prevRoot === undefined) delete process.env.IMPACT_CACHE_DIR;
    else process.env.IMPACT_CACHE_DIR = prevRoot;
  }
});

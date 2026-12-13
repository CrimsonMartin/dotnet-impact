import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { diffListings, MetadataLister, outermostClass } from "../core/discover";
import { Runner } from "../core/runner";
import { cacheDirFor } from "../core/util";

/**
 * Fast discovery: test lists read from build metadata first, confirmed by the
 * test framework's own listing afterwards. These pin the contract between the
 * two passes — what is trusted when, and every way a metadata row is thrown
 * away — with both listings stubbed (the real readers have their own tests).
 */

const T = "tests/T/T.csproj";
const U = "tests/U/U.csproj";
const CSPROJ = `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup></Project>`;

function scaffoldGitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-fastdisc-test-"));
  for (const name of ["T", "U"]) {
    fs.mkdirSync(path.join(root, "tests", name), { recursive: true });
    fs.writeFileSync(path.join(root, "tests", name, `${name}.csproj`), CSPROJ);
    fs.writeFileSync(path.join(root, "tests", name, `${name}Tests.cs`), `class ${name}Tests {}`);
    // Dated in the past: rows are only cached for sources older than the
    // overlay sync (#16), and touch() below moves forward from here.
    const old = new Date(Date.now() - 120_000);
    for (const f of [`${name}.csproj`, `${name}Tests.cs`]) fs.utimesSync(path.join(root, "tests", name, f), old, old);
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  return root;
}

function cleanup(root: string): void {
  fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
  try {
    execFileSync("git", ["worktree", "prune"], { cwd: root });
  } catch {
    /* ignore */
  }
  fs.rmSync(root, { recursive: true, force: true });
}

/** Stubbed listings: what metadata says and what the framework says, per project. */
function harness(root: string) {
  const state = {
    metadata: { [T]: ["Ns.TTests.A", "Ns.TTests.B"], [U]: ["Ns.UTests.X"] } as Record<string, string[]>,
    framework: { [T]: ["Ns.TTests.A", "Ns.TTests.B"], [U]: ["Ns.UTests.X"] } as Record<string, string[]>,
    helperStamp: "helper-1",
    metadataCalls: [] as string[][],
    frameworkCalls: [] as string[],
    frameworkThrows: false,
    builds: 0,
  };
  const listImpl: MetadataLister = async (items) => {
    state.metadataCalls.push(items.map((i) => i.csproj).sort());
    const projects: Record<string, string[]> = {};
    for (const i of items) if (state.metadata[i.csproj]) projects[i.csproj] = state.metadata[i.csproj];
    return { projects, helperStamp: state.helperStamp };
  };
  const discoverImpl = async (csproj: string) => {
    const rel = csproj.includes(`${path.sep}U${path.sep}`) ? U : T;
    state.frameworkCalls.push(rel);
    if (state.frameworkThrows) throw new Error("boom");
    return state.framework[rel];
  };
  const buildImpl = async () => {
    state.builds++;
  };
  const logs: string[] = [];
  const runner = new Runner(root);
  runner.logSink = (m) => logs.push(m);
  const touch = (name: string, aheadMs: number) =>
    fs.utimesSync(path.join(root, "tests", name, `${name}Tests.cs`), new Date(), new Date(Date.now() - 60_000 + aheadMs));
  const rows = () =>
    JSON.parse(fs.readFileSync(path.join(cacheDirFor(root), "discovery-cache.json"), "utf8")).projects as Record<
      string,
      { stamp: string; methods: string[]; unconfirmed?: string; mismatch?: string }
    >;
  return { state, runner, logs, touch, rows, seams: { listImpl, discoverImpl, buildImpl } };
}

test("diffListings / outermostClass", () => {
  assert.deepEqual(diffListings(["a", "b", "x"], ["b", "a", "c"]), { missed: ["c"], extra: ["x"] });
  assert.deepEqual(diffListings(["a"], ["a"]), { missed: [], extra: [] });
  assert.equal(outermostClass("Ns.Outer+Inner+Deep"), "Ns.Outer");
  assert.equal(outermostClass("Ns.Plain"), "Ns.Plain");
});

test("fast discovery: metadata lists, nothing asks the framework, rows are unconfirmed until confirmed", async () => {
  const root = scaffoldGitRepo();
  const { state, runner, rows, seams } = harness(root);
  try {
    const d1 = await runner.discoverAll({ ...seams, fast: true });
    assert.deepEqual(d1, { [T]: ["Ns.TTests.A", "Ns.TTests.B"], [U]: ["Ns.UTests.X"] });
    assert.deepEqual(state.metadataCalls, [[T, U]], "one metadata read covers every dirty project");
    assert.deepEqual(state.frameworkCalls, [], "the framework listing is not on the fast path");
    assert.equal(rows()[T].unconfirmed, "helper-1");
    assert.equal(runner.hasUnconfirmedDiscovery(), true);

    // Reopen before confirmation: a fast caller is served the unconfirmed rows as-is.
    const again = await new Runner(root).discoverAll({ ...seams, fast: true });
    assert.deepEqual(again, d1);
    assert.equal(state.metadataCalls.length, 1);

    // Confirmation: same lists -> rows become plain authoritative rows.
    const res = await runner.confirmDiscovery(seams);
    assert.deepEqual(state.frameworkCalls.sort(), [T, U]);
    assert.deepEqual(res?.differences, {});
    assert.deepEqual(Object.keys(res!.methods).sort(), [T, U]);
    assert.equal(rows()[T].unconfirmed, undefined);
    assert.equal(rows()[T].mismatch, undefined);
    assert.equal(runner.hasUnconfirmedDiscovery(), false);
    assert.equal(await runner.confirmDiscovery(seams), null, "nothing left to confirm");

    // Now even an authoritative caller is served from the cache.
    await runner.discoverAll(seams);
    assert.equal(state.frameworkCalls.length, 2);
  } finally {
    cleanup(root);
  }
});

test("fast discovery: an authoritative caller never trusts an unconfirmed row", async () => {
  const root = scaffoldGitRepo();
  const { state, runner, rows, seams } = harness(root);
  try {
    state.metadata[T] = ["Ns.TTests.A"]; // metadata misses B
    await runner.discoverAll({ ...seams, fast: true });
    const d = await runner.discoverAll(seams); // e.g. the CLI's build-map
    assert.deepEqual(d[T], ["Ns.TTests.A", "Ns.TTests.B"]);
    assert.deepEqual(state.frameworkCalls.sort(), [T, U]);
    assert.equal(rows()[T].unconfirmed, undefined);
    assert.equal(runner.hasUnconfirmedDiscovery(), false);
  } finally {
    cleanup(root);
  }
});

test("fast discovery: a disagreement logs, takes the framework's list, and is remembered per project", async () => {
  const root = scaffoldGitRepo();
  const { state, runner, logs, touch, rows, seams } = harness(root);
  try {
    state.metadata[T] = ["Ns.TTests.A", "Ns.TTests.Phantom"]; // misses B, invents Phantom
    const d1 = await runner.discoverAll({ ...seams, fast: true });
    assert.deepEqual(d1[T], ["Ns.TTests.A", "Ns.TTests.Phantom"]);

    const res = await runner.confirmDiscovery(seams);
    assert.deepEqual(res?.differences, { [T]: { missed: ["Ns.TTests.B"], extra: ["Ns.TTests.Phantom"] } });
    assert.deepEqual(res?.methods[T], ["Ns.TTests.A", "Ns.TTests.B"]);
    assert.deepEqual(rows()[T].methods, ["Ns.TTests.A", "Ns.TTests.B"]);
    assert.equal(rows()[T].mismatch, "helper-1");
    assert.equal(rows()[U].mismatch, undefined, "the agreeing project keeps the fast path");
    const line = logs.find((l) => l.startsWith("discovery: T:"));
    assert.ok(line, "the difference must be visible in the log");
    assert.match(line!, /1 missed, 1 extra/);
    assert.match(line!, /\+Ns\.TTests\.B/);
    assert.match(line!, /-Ns\.TTests\.Phantom/);

    // Both projects change: T goes straight to the framework, U stays on metadata.
    state.frameworkCalls.length = 0;
    state.metadataCalls.length = 0;
    touch("T", 5000);
    touch("U", 5000);
    const d2 = await runner.discoverAll({ ...seams, fast: true });
    assert.deepEqual(state.frameworkCalls, [T]);
    assert.deepEqual(d2[T], ["Ns.TTests.A", "Ns.TTests.B"]);
    assert.equal(rows()[T].unconfirmed, undefined);
    assert.equal(rows()[T].mismatch, "helper-1", "the memory survives the re-listing");
    assert.equal(rows()[U].unconfirmed, "helper-1");

    // A new helper build gets another chance to agree.
    state.helperStamp = "helper-2";
    state.metadata[T] = ["Ns.TTests.A", "Ns.TTests.B"];
    state.frameworkCalls.length = 0;
    touch("T", 10_000);
    await runner.discoverAll({ ...seams, fast: true });
    assert.deepEqual(state.frameworkCalls, []);
    assert.equal(rows()[T].unconfirmed, "helper-2");
    await runner.confirmDiscovery(seams);
    assert.equal(rows()[T].mismatch, undefined);
    assert.equal(rows()[T].unconfirmed, undefined);
  } finally {
    cleanup(root);
  }
});

test("fast discovery: an empty or missing metadata list falls back to the framework at once", async () => {
  const root = scaffoldGitRepo();
  const { state, runner, rows, seams } = harness(root);
  try {
    state.metadata[T] = []; // empty is never trusted: it would blank the project
    delete state.metadata[U]; // assembly unreadable
    const d = await runner.discoverAll({ ...seams, fast: true });
    assert.deepEqual(state.frameworkCalls.sort(), [T, U]);
    assert.deepEqual(d[T], ["Ns.TTests.A", "Ns.TTests.B"]);
    assert.equal(rows()[T].unconfirmed, undefined);
    assert.equal(runner.hasUnconfirmedDiscovery(), false);

    // Helper unavailable altogether: same.
    state.frameworkCalls.length = 0;
    const d2 = await runner.discoverAll({ ...seams, fast: true, force: true, listImpl: async () => null });
    assert.deepEqual(state.frameworkCalls.sort(), [T, U]);
    assert.deepEqual(d2[U], ["Ns.UTests.X"]);
  } finally {
    cleanup(root);
  }
});

test("confirmDiscovery: no verdict leaves the row unconfirmed (failure, empty listing, abort, moved sources)", async () => {
  const root = scaffoldGitRepo();
  const { state, runner, logs, touch, rows, seams } = harness(root);
  try {
    await runner.discoverAll({ ...seams, fast: true });

    state.frameworkThrows = true;
    assert.equal(await runner.confirmDiscovery(seams), null);
    assert.equal(rows()[T].unconfirmed, "helper-1");
    assert.ok(logs.some((l) => l.includes("framework listing failed")));
    state.frameworkThrows = false;

    // An exit-0 listing that printed nothing is not evidence the tests are gone.
    state.framework[T] = [];
    const partial = await runner.confirmDiscovery(seams);
    assert.deepEqual(Object.keys(partial!.methods), [U]);
    assert.equal(rows()[T].unconfirmed, "helper-1");
    assert.deepEqual(rows()[T].methods, ["Ns.TTests.A", "Ns.TTests.B"]);
    assert.equal(rows()[T].mismatch, undefined);
    state.framework[T] = ["Ns.TTests.A", "Ns.TTests.B"];

    // Aborted before it starts: nothing is listed, nothing changes.
    const aborted = new AbortController();
    aborted.abort();
    state.frameworkCalls.length = 0;
    assert.equal(await runner.confirmDiscovery({ ...seams, signal: aborted.signal }), null);
    assert.deepEqual(state.frameworkCalls, []);
    assert.equal(rows()[T].unconfirmed, "helper-1");

    // Sources moved since the metadata read: the row is stale, not confirmable.
    touch("T", 5000);
    assert.equal(await runner.confirmDiscovery(seams), null);
    assert.deepEqual(state.frameworkCalls, []);
    assert.equal(rows()[T].unconfirmed, "helper-1");
    // ...and the next discovery re-lists it.
    state.metadataCalls.length = 0;
    await runner.discoverAll({ ...seams, fast: true });
    assert.deepEqual(state.metadataCalls, [[T]]);
  } finally {
    cleanup(root);
  }
});

test("fast discovery: map rows are pruned on the framework's word only; nested classes keep their top-level row", async () => {
  const root = scaffoldGitRepo();
  const { state, runner, seams } = harness(root);
  try {
    runner.map.update("Ns.TTests", T, ["tests/T/TTests.cs"]);
    runner.map.update("Ns.Gone", T, ["tests/T/TTests.cs"]);
    runner.map.update("Ns.Outer", U, ["tests/U/UTests.cs"]);
    state.metadata[U] = ["Ns.Outer+Inner.X"];
    state.framework[U] = ["Ns.Outer+Inner.X"];

    await runner.discoverAll({ ...seams, fast: true });
    assert.ok(runner.map.has("Ns.Gone"), "a metadata-only listing must not kill map rows");

    await runner.confirmDiscovery(seams);
    assert.ok(!runner.map.has("Ns.Gone"), "confirmed absent: pruned (#17)");
    assert.ok(runner.map.has("Ns.TTests"));
    assert.ok(runner.map.has("Ns.Outer"), "Ns.Outer+Inner is alive, so the folded Ns.Outer row stays");

    assert.deepEqual(runner.unmappedClasses({ [T]: ["Ns.TTests.A", "Ns.New.M"], [U]: ["Ns.Outer+Inner.X"] }), ["Ns.New"]);
  } finally {
    cleanup(root);
  }
});

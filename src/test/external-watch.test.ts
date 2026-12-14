import * as assert from "node:assert/strict";
import { test } from "node:test";
import { EditFilterDeps } from "../core/editKinds";
import { ExternalChangeBatcher, startupTriggers } from "../core/externalWatch";

/**
 * #10 pure-logic surface: the batching, gating, and de-dup decisions behind
 * external-change run triggers, driven with a manual clock and scheduler so
 * every timing rule is deterministic.
 */

/**
 * The run decision's file system lookups (editKinds.ts shouldRunFor), faked:
 * /repo and C:\\repo are git work trees; everything under src/ belongs to a
 * project, the repo root holds the solution.
 */
const fakeFs: EditFilterDeps = {
  repoRootOf: (f) => (f.startsWith("/repo/") ? "/repo" : f.startsWith("C:\\repo\\") ? "C:\\repo" : undefined),
  underProject: () => true,
  inProject: (f) => /[\\/]src[\\/]/i.test(f),
  cacheRoot: () => "/home/u/.impact",
};

/** Manual scheduler: timers fire only when advance() crosses their deadline. */
function harness(over: Partial<{ debounceMs: number; saveDedupMs: number; dirty: Set<string> }> = {}) {
  const dirty = over.dirty ?? new Set<string>();
  let clock = 100_000;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextTimer = 1;
  const batches: string[][] = [];
  const batcher = new ExternalChangeBatcher({
    debounceMs: () => over.debounceMs ?? 1000,
    saveDedupMs: () => over.saveDedupMs ?? 3000,
    isDirtyInEditor: (f) => dirty.has(f),
    filterDeps: fakeFs,
    onBatch: (files) => batches.push([...files].sort()),
    now: () => clock,
    schedule: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: clock + ms, fn });
      return () => timers.delete(id);
    },
  });
  const advance = (ms: number) => {
    const target = clock + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      clock = due[1].at;
      timers.delete(due[0]);
      due[1].fn();
    }
    clock = target;
  };
  return { batcher, batches, advance, dirty };
}

test("a burst of changes flushes as ONE batch after the rolling window closes", () => {
  const { batcher, batches, advance } = harness();
  assert.equal(batcher.noteChange("/repo/src/A.cs"), "queued");
  advance(400);
  assert.equal(batcher.noteChange("/repo/src/B.cs"), "queued");
  advance(400);
  assert.equal(batcher.noteChange("/repo/src/C.cs"), "queued");
  assert.deepEqual(batches, [], "nothing flushes while the burst is still rolling");

  advance(999);
  assert.deepEqual(batches, [], "window measures from the LAST event");
  advance(1);
  assert.deepEqual(batches, [["/repo/src/A.cs", "/repo/src/B.cs", "/repo/src/C.cs"]]);

  // The next event starts a fresh batch.
  batcher.noteChange("/repo/src/D.cs");
  advance(1000);
  assert.deepEqual(batches[1], ["/repo/src/D.cs"]);
});

test("a save's own watcher echo is dropped inside the dedup window, accepted after it", () => {
  const { batcher, batches, advance } = harness();
  batcher.noteSave("/repo/src/A.cs");
  advance(500);
  assert.equal(batcher.noteChange("/repo/src/A.cs"), "recent-save", "the echo must not double-trigger");
  // A genuinely external change to the same file later runs normally.
  advance(3000);
  assert.equal(batcher.noteChange("/repo/src/A.cs"), "queued");
  advance(1000);
  assert.deepEqual(batches, [["/repo/src/A.cs"]]);
});

test("a file with a dirty editor open is the user's mid-edit — the disk event is ignored", () => {
  const { batcher, batches, advance, dirty } = harness();
  dirty.add("/repo/src/A.cs");
  assert.equal(batcher.noteChange("/repo/src/A.cs"), "dirty-editor");
  assert.equal(batcher.noteChange("/repo/src/B.cs"), "queued", "clean files still queue");
  advance(1000);
  assert.deepEqual(batches, [["/repo/src/B.cs"]]);
});

test("non-source and build-output paths never queue", () => {
  const { batcher } = harness();
  assert.equal(batcher.noteChange("/repo/README.md"), "not-source");
  assert.equal(batcher.noteChange("/repo/src/bin/Debug/gen.cs"), "not-source");
  assert.equal(batcher.noteChange("/repo/src/obj/Debug/x.AssemblyInfo.cs"), "not-source");
  assert.equal(batcher.noteChange("/repo/.git/sneaky.cs"), "not-source");
  assert.equal(batcher.noteChange("C:\\repo\\src\\OBJ\\gen.cs"), "not-source", "Windows separators + case");
  assert.equal(batcher.noteChange("/repo/src/View.razor"), "queued");
  assert.equal(batcher.noteChange("/repo/src/Page.cshtml"), "queued");
});

test("dispose cancels a pending flush; nothing fires afterwards", () => {
  const { batcher, batches, advance } = harness();
  batcher.noteChange("/repo/src/A.cs");
  batcher.dispose();
  advance(5000);
  assert.deepEqual(batches, []);
});

test("watcher events go through the shared run decision: kinds, ignore rules, content only inside a project", () => {
  const { batcher } = harness();
  const verdict = (f: string) => batcher.noteChange(f);
  assert.equal(verdict("/repo/src/A.CS"), "queued", "extension gate is case-insensitive");
  assert.equal(verdict("/repo/src/binary/A.cs"), "queued", "'binary' is not the 'bin' segment");
  assert.equal(verdict("/repo/src/objects/A.cs"), "queued", "'objects' is not the 'obj' segment");
  for (const f of ["src/Lib/Lib.csproj", "Directory.Build.props", "src/Lib/x.targets", "S.sln", "S.slnx"])
    assert.equal(verdict(`/repo/${f}`), "queued", f);
  for (const f of ["appsettings.json", "App.config", "Strings.resx", "data.xml", "I.razor", "V.cshtml"])
    assert.equal(verdict(`/repo/src/Web/${f}`), "queued", f);
  assert.equal(verdict("/repo/docs/openapi.json"), "not-source", "content outside every project");
  assert.equal(verdict("/repo/src/Web/package.json"), "not-source", "JavaScript toolchain json");
  assert.equal(verdict("/repo/src/Web/ClientApp/tsconfig.app.json"), "not-source");
  assert.equal(verdict("/repo/src/.vscode/settings.json"), "not-source", "content in a dot directory");
  assert.equal(verdict("/repo/src/Web/node_modules/x/y.json"), "not-source");
  assert.equal(verdict("/repo/packages/Foo.1.0/build/Foo.targets"), "not-source", "NuGet packages folder");
  assert.equal(verdict("/repo/src/.vs/x.cs"), "not-source");
  assert.equal(verdict("/elsewhere/A.cs"), "not-source", "outside any repository");
});

test("build output churn (a build rewriting obj/ and bin/) never queues a run", () => {
  const { batcher, batches, advance } = harness();
  for (const f of [
    "/repo/src/Lib/obj/project.assets.json",
    "/repo/src/Lib/obj/Lib.csproj.nuget.g.props",
    "/repo/src/Lib/obj/Lib.csproj.nuget.g.targets",
    "/repo/src/Lib/obj/Debug/net8.0/Lib.AssemblyInfo.cs",
    "/repo/src/Lib/obj/Debug/net8.0/Lib.GlobalUsings.g.cs",
    "/repo/src/Lib/bin/Debug/net8.0/Lib.deps.json",
    "/repo/src/Lib/bin/Debug/net8.0/Lib.runtimeconfig.json",
    "/repo/src/Lib/bin/Debug/net8.0/Lib.xml",
    "/repo/src/Lib/bin/Debug/net8.0/appsettings.json",
    "/repo/src/Lib/BIN/Release/x.config",
  ]) {
    assert.equal(batcher.noteChange(f), "not-source", f);
  }
  advance(5000);
  assert.deepEqual(batches, []);
});

test("impact's own shadow worktrees (git work trees under the cache root) never queue", () => {
  const shadow = "/home/u/.impact/repo-0123456789ab/shadow";
  // A shadow is a git worktree: its own root, with projects under it.
  const deps: EditFilterDeps = { ...fakeFs, repoRootOf: (f) => (f.startsWith(shadow) ? shadow : undefined) };
  const b = new ExternalChangeBatcher({
    debounceMs: () => 1000,
    saveDedupMs: () => 3000,
    isDirtyInEditor: () => false,
    onBatch: () => undefined,
    filterDeps: deps,
    schedule: () => () => undefined,
  });
  assert.equal(b.noteChange(`${shadow}/src/Lib/A.cs`), "not-source");
  assert.equal(b.noteChange(`${shadow}/src/Web/appsettings.json`), "not-source");
  assert.equal(b.noteChange(`${shadow}/.impact-runsettings.xml`), "not-source");
});

test("startup changes use the same decision: data files in a project count, docs and toolchain json are dropped", () => {
  const changed = [
    "src/Lib/A.cs",
    "src/Lib/Lib.csproj",
    "src/Web/appsettings.json",
    "src/Web/Pages/Index.cshtml",
    "src/Lib/Fixtures/data.txt",
    "src/Lib/README.md",
    "src/Lib/schema.sql",
    "src/Web/package.json",
  ];
  assert.deepEqual(startupTriggers("/repo", changed, fakeFs), [
    "src/Lib/A.cs",
    "src/Lib/Lib.csproj",
    "src/Web/appsettings.json",
    "src/Web/Pages/Index.cshtml",
    "src/Lib/Fixtures/data.txt",
    "src/Lib/schema.sql",
  ]);
});

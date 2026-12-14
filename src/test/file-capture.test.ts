import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  CaptureMapper,
  captureEnv,
  dotnetTestEnvArgs,
  fileCaptureOn,
  ingestCapture,
  readCapture,
  runsettingsEnv,
  sweepCapture,
} from "../core/capture";
import { dataFilesOf, orderedReport, emptyReport } from "../core/cliRun";
import {
  applyRun,
  canonClass,
  captureStatus,
  completeness,
  emptyProject,
  FileEdgesData,
  narrowFor,
  ProjectContext,
  ProjectObservation,
  ProjectRun,
  pruneClasses,
} from "../core/fileEdges";
import { buildProjectGraph, inputFilesDetail } from "../core/projects";

/**
 * File capture (docs/file-capture.md), the parts without a test process:
 * the store, the trust rule, reading capture files, mapping opened paths to
 * source files, ingesting a run. capture-e2e.test.ts covers real processes.
 */

const T0 = 1_000_000;

function run(over: Partial<ProjectRun> & { observed?: ProjectRun["observed"] }): ProjectRun {
  return {
    csproj: "tests/Cap/Cap.csproj",
    t: T0,
    observed: new Map(),
    projectFiles: new Set(),
    projectDirs: new Set(),
    full: false,
    captured: true,
    dirs: true,
    ...over,
  };
}
const obs = (files: string[], dirs: string[] = [], failed = false) => ({ failed, files: new Set(files), dirs: new Set(dirs) });

function ctx(over: Partial<ProjectContext> = {}): ProjectContext {
  return {
    csproj: "tests/Cap/Cap.csproj",
    classes: ["Cap.A", "Cap.B", "Cap.Rows"],
    lastChange: () => T0 - 10,
    testSourcesChanged: false,
    ...over,
  };
}

function observed(): ProjectObservation {
  const data = applyRun(
    { version: 1, projects: {} },
    run({
      observed: new Map([
        ["Cap.A", obs(["tests/cap/data/a.txt", "tests/cap/data/shared.txt"])],
        ["Cap.B", obs(["tests/cap/data/shared.txt"])],
        ["Cap.Rows", obs(["tests/cap/data/rows/1.txt"], ["tests/cap/data/rows"])],
      ]),
      projectFiles: new Set(["tests/cap/data/cache.txt"]),
      full: true,
      inventory: new Map([
        ["tests/cap/data/a.txt", T0 - 100],
        ["tests/cap/data/shared.txt", T0 - 100],
        ["tests/cap/data/rows/1.txt", T0 - 100],
        ["tests/cap/data/cache.txt", T0 - 100],
        ["tests/cap/data/unread.txt", T0 - 100],
      ]),
    })
  );
  return data.projects["tests/cap/cap.csproj"];
}

test("canonClass: nested and generic spellings compare equal", () => {
  assert.equal(canonClass("Ns.Outer+Inner"), "Ns.Outer.Inner");
  assert.equal(canonClass("Ns.Outer/Inner"), "Ns.Outer.Inner");
  assert.equal(canonClass("Ns.G`1"), "Ns.G");
  assert.equal(canonClass("Ns.G`1[[System.Int32, System.Private.CoreLib]]"), "Ns.G");
});

test("applyRun: a class's edges are replaced when it runs again, and kept when it does not", () => {
  let data: FileEdgesData = { version: 1, projects: {} };
  data = applyRun(data, run({ observed: new Map([["Cap.A", obs(["x.txt"])], ["Cap.B", obs(["y.txt"])]]) }));
  data = applyRun(data, run({ t: T0 + 5, observed: new Map([["Cap.A", obs(["z.txt"])]]) }));
  const p = data.projects["tests/cap/cap.csproj"];
  assert.deepEqual(p.classes["Cap.A"], { t: T0 + 5, files: ["z.txt"] });
  assert.deepEqual(p.classes["Cap.B"], { t: T0, files: ["y.txt"] });
});

test("applyRun: a class run again in the same warm process only adds edges", () => {
  let data: FileEdgesData = { version: 1, projects: {} };
  data = applyRun(data, run({ observed: new Map([["Cap.A", obs(["static.txt"])]]) }));
  data = applyRun(data, run({ t: T0 + 5, observed: new Map([["Cap.A", { ...obs(["read.txt"]), union: true }]]) }));
  assert.deepEqual(data.projects["tests/cap/cap.csproj"].classes["Cap.A"].files, ["read.txt", "static.txt"]);
});

test("applyRun: whole-project reads are replaced only by a full run", () => {
  let data: FileEdgesData = { version: 1, projects: {} };
  data = applyRun(data, run({ projectFiles: new Set(["a.txt"]) }));
  data = applyRun(data, run({ projectFiles: new Set(["b.txt"]) }));
  assert.deepEqual(Object.keys(data.projects["tests/cap/cap.csproj"].projectFiles).sort(), ["a.txt", "b.txt"]);
  data = applyRun(data, run({ projectFiles: new Set(["c.txt"]), full: true }));
  assert.deepEqual(Object.keys(data.projects["tests/cap/cap.csproj"].projectFiles), ["c.txt"]);
});

test("applyRun: inventory keeps when a file was first seen; a file written after the run started is younger", () => {
  let data: FileEdgesData = { version: 1, projects: {} };
  data = applyRun(data, run({ inventory: new Map([["old.txt", T0 - 50], ["late.txt", T0 + 20]]) }));
  data = applyRun(data, run({ t: T0 + 100, inventory: new Map([["old.txt", T0 + 90], ["new.txt", T0 + 1]]) }));
  const inv = data.projects["tests/cap/cap.csproj"].inventory;
  assert.deepEqual(inv, { "old.txt": T0, "new.txt": T0 + 100 });
});

test("applyRun: unsupported is recorded and cleared by the next captured observation", () => {
  let data: FileEdgesData = { version: 1, projects: {} };
  data = applyRun(data, run({ captured: false, unsupported: "CoreCLR version 12.0.0 is not supported" }));
  assert.equal(data.projects["tests/cap/cap.csproj"].unsupported, "CoreCLR version 12.0.0 is not supported");
  data = applyRun(data, run({ observed: new Map([["Cap.A", obs([])]]) }));
  assert.equal(data.projects["tests/cap/cap.csproj"].unsupported, undefined);
});

test("pruneClasses: classes no longer discovered are dropped", () => {
  let data: FileEdgesData = { version: 1, projects: {} };
  data = applyRun(data, run({ observed: new Map([["Cap.A", obs([])], ["Cap.Gone", obs(["g.txt"])]]) }));
  data = pruneClasses(data, new Map([["tests/cap/cap.csproj", ["Cap.A"]]]));
  assert.deepEqual(Object.keys(data.projects["tests/cap/cap.csproj"].classes), ["Cap.A"]);
});

test("trust rule: narrows to the classes seen reading a file", () => {
  const o = observed();
  assert.deepEqual(narrowFor("tests/Cap/Data/a.txt", o, ctx()), { narrowed: true, classes: ["Cap.A"] });
  assert.deepEqual(narrowFor("tests/Cap/Data/shared.txt", o, ctx()), { narrowed: true, classes: ["Cap.A", "Cap.B"] });
});

test("trust rule (i): a class not observed, or observed before its code changed, keeps the project in full", () => {
  const o = observed();
  const more = narrowFor("tests/Cap/Data/a.txt", o, ctx({ classes: ["Cap.A", "Cap.B", "Cap.Rows", "Cap.New"] }));
  assert.equal(more.narrowed, false);
  assert.match((more as { reason: string }).reason, /3 of 4 classes/);
  const stale = narrowFor("tests/Cap/Data/a.txt", o, ctx({ lastChange: (c) => (c === "Cap.B" ? T0 + 1 : T0 - 10) }));
  assert.equal(stale.narrowed, false);
  assert.match((stale as { reason: string }).reason, /2 of 3 classes observed since their last change/);
  assert.match((narrowFor("x", undefined, ctx()) as { reason: string }).reason, /not observed with file capture yet/);
});

test("trust rule (i): a class capture saw starting that discovery does not list keeps the project in full", () => {
  const o = { ...observed(), unknown: ["Cap.Hidden"] };
  const r = narrowFor("tests/Cap/Data/a.txt", o, ctx());
  assert.equal(r.narrowed, false);
  assert.match((r as { reason: string }).reason, /discovery does not list \(Cap\.Hidden\)/);
});

test("trust rule (ii)/(iii): unread files and whole-project reads keep the project in full", () => {
  const o = observed();
  assert.deepEqual(narrowFor("tests/Cap/Data/unread.txt", o, ctx()), { narrowed: false, reason: "no test was seen reading it" });
  const cached = narrowFor("tests/Cap/Data/cache.txt", o, ctx());
  assert.equal(cached.narrowed, false);
  assert.match((cached as { reason: string }).reason, /outside a single test class/);
});

test("trust rule (iv): new files narrow only through a folder listing; test sources in the change set keep the project in full", () => {
  const o = observed();
  assert.deepEqual(narrowFor("tests/Cap/Data/rows/2.txt", o, ctx()), { narrowed: true, classes: ["Cap.Rows"] });
  assert.match((narrowFor("tests/Cap/Data/other/2.txt", o, ctx()) as { reason: string }).reason, /no test was seen listing/);
  assert.match(
    (narrowFor("tests/Cap/Data/rows/2.txt", { ...o, dirs: false }, ctx()) as { reason: string }).reason,
    /directory listings are not captured/
  );
  assert.match(
    (narrowFor("tests/Cap/Data/rows/2.txt", { ...o, projectDirs: { "tests/cap/data/rows": T0 } }, ctx()) as { reason: string }).reason,
    /listed outside any test class/
  );
  // A file first seen after the oldest observation is new to it.
  const younger = { ...o, inventory: { ...o.inventory, "tests/cap/data/a.txt": T0 + 1 } };
  assert.match((narrowFor("tests/Cap/Data/a.txt", younger, ctx()) as { reason: string }).reason, /new file in a folder no test was seen listing/);
  assert.match(
    (narrowFor("tests/Cap/Data/a.txt", o, ctx({ testSourcesChanged: true })) as { reason: string }).reason,
    /C# sources/
  );
});

test("trust rule: classes whose last observed run failed always join", () => {
  const data = applyRun(
    { version: 1, projects: { "tests/cap/cap.csproj": observed() } },
    run({ t: T0 + 1, observed: new Map([["Cap.B", obs(["tests/cap/data/shared.txt"], [], true)]]) })
  );
  assert.deepEqual(narrowFor("tests/Cap/Data/a.txt", data.projects["tests/cap/cap.csproj"], ctx()), {
    narrowed: true,
    classes: ["Cap.A", "Cap.B"],
  });
});

test("captureStatus and completeness for doctor", () => {
  assert.match(captureStatus(observed(), ctx()), /^complete \(3 classes\)$/);
  assert.match(captureStatus(undefined, ctx()), /not observed/);
  const unsupported = { ...emptyProject("tests/Cap/Cap.csproj"), unsupported: "forced" };
  assert.equal(captureStatus(unsupported, ctx()), "unsupported: forced");
  const c = completeness(observed(), ctx());
  assert.deepEqual(c, { complete: true, oldest: T0 });
});

test("fileCaptureOn: IMPACT_FILE_CAPTURE wins over the setting, the setting over the default", () => {
  const saved = process.env.IMPACT_FILE_CAPTURE;
  try {
    delete process.env.IMPACT_FILE_CAPTURE;
    assert.equal(fileCaptureOn(false), false);
    assert.equal(fileCaptureOn(true), true);
    process.env.IMPACT_FILE_CAPTURE = "0";
    assert.equal(fileCaptureOn(true), false);
    process.env.IMPACT_FILE_CAPTURE = "1";
    assert.equal(fileCaptureOn(false), true);
  } finally {
    if (saved === undefined) delete process.env.IMPACT_FILE_CAPTURE;
    else process.env.IMPACT_FILE_CAPTURE = saved;
  }
});

test("captureEnv: appends to an existing startup hook; env args and runsettings escape", () => {
  const env = captureEnv("/repo", "/h/ImpactCapture.dll", "/h/ImpactHotPatch.dll");
  assert.equal(env.DOTNET_STARTUP_HOOKS, `/h/ImpactHotPatch.dll${path.delimiter}/h/ImpactCapture.dll`);
  assert.match(env.IMPACT_CAPTURE_ROOTS, /\|/);
  assert.deepEqual(dotnetTestEnvArgs({ A: "1", B: "x y" }), ["-e", "A=1", "-e", "B=x y"]);
  assert.deepEqual(dotnetTestEnvArgs(null), []);
  assert.equal(runsettingsEnv({ K: "a&b<c>" }), "  <K>a&amp;b&lt;c&gt;</K>");
});

test("inputFilesDetail: narrowed files and the reason a project still ran in full", () => {
  const d = inputFilesDetail([
    { file: "tests/T0/Data/a.txt", testProjects: [], narrowed: { T0: 2 } },
    { file: "tests/T0/Data/b.txt", testProjects: ["T0"], reasons: { T0: "no test was seen reading it" } },
  ])!;
  assert.match(d, /tests\/T0\/Data\/b\.txt -> T0 \(file capture: no test was seen reading it\)/);
  assert.match(d, /narrowed by file capture .*tests\/T0\/Data\/a\.txt -> 2 classes of T0/);
  assert.equal(inputFilesDetail([{ file: "x", testProjects: ["T0"] }])!.includes("file capture"), false);
});

test("report: dataFiles lists what file capture made of each data file, in the ordered report", () => {
  const dataFiles = dataFilesOf({
    inputFiles: [
      { file: "a.txt", testProjects: [], narrowed: { T0: 1 } },
      { file: "b.txt", testProjects: ["T0"], reasons: { T0: "new file" } },
      { file: "c.txt", testProjects: ["T0"] },
    ],
  });
  assert.deepEqual(dataFiles, [
    { file: "a.txt", narrowed: { T0: 1 } },
    { file: "b.txt", fullProjects: { T0: "new file" } },
  ]);
  const r = orderedReport({ ...emptyReport(), status: "passed", dataFiles });
  assert.deepEqual(JSON.parse(JSON.stringify(r)).dataFiles, dataFiles);
  assert.equal("dataFiles" in orderedReport({ ...emptyReport(), status: "passed" }), false);
});

// ---- reading, mapping, ingesting ----------------------------------------------

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-capture-unit-")));
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const line = (o: object) => JSON.stringify(o) + "\n";

test("readCapture: headers, patch status, failures, partial lines, parts of one process", () => {
  const dir = tmp();
  try {
    const now = Date.now();
    write(
      path.join(dir, "cap-11-100.jsonl"),
      line({ k: "h", v: 1, pid: 11, t: now - 5000, base: "/out/" }) +
        line({ k: "p", open: 3, dir: true }) +
        line({ k: "m", t: now - 4000, c: "Cap.Old" }) +
        line({ k: "m", t: now, c: "Cap.A" }) +
        line({ k: "o", t: now, p: "/out/Data/a.txt", c: "Cap.A" }) +
        '{"k":"o","t":'
    );
    write(path.join(dir, "cap-11-100-1.jsonl"), line({ k: "h", v: 1, pid: 11, t: now - 5000, base: "/out/" }) + line({ k: "o", t: now + 1, p: "/out/b.txt" }));
    // A pid that is surely gone: a child that already exited.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    write(path.join(dir, `cap-${dead}-200.jsonl`), line({ k: "h", v: 1, pid: dead, t: now }) + line({ k: "fail", why: "forced" }));
    write(path.join(dir, "notes.txt"), "ignored");
    const procs = readCapture(dir, now - 1000).sort((a, b) => (a.pid === 11 ? -1 : b.pid === 11 ? 1 : 0));
    assert.equal(procs.length, 2);
    assert.equal(procs[0].ok, true);
    assert.equal(procs[0].dirs, true);
    assert.equal(procs[0].base, "/out/");
    assert.deepEqual(procs[0].records.map((r) => r.k + (r.c ?? "")).sort(), ["mCap.A", "o", "oCap.A"]);
    assert.equal(procs[0].firstMarker.get("Cap.Old"), now - 4000);
    assert.equal(procs[1].ok, false);
    assert.equal(procs[1].fail, "forced");
    // The partial line completes later and is read incrementally.
    fs.appendFileSync(path.join(dir, "cap-11-100.jsonl"), `${now + 2},"p":"/out/c.txt","c":"Cap.A"}\n`);
    const again = readCapture(dir, now - 1000).find((p) => p.pid === 11)!;
    assert.ok(again.records.some((r) => r.p === "/out/c.txt"));
    // Old files of gone processes are swept.
    fs.utimesSync(path.join(dir, `cap-${dead}-200.jsonl`), new Date(0), new Date(0));
    assert.equal(sweepCapture(dir, 60_000), 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function captureRepo(): { root: string; shadow: string; out: string } {
  const root = tmp();
  write(
    path.join(root, "tests/Cap/Cap.csproj"),
    `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>
  <PackageReference Include="xunit" Version="2.9.3" />
  <None Update="Data\\**" CopyToOutputDirectory="PreserveNewest" />
  <None Include="..\\..\\src\\Lib\\Assets\\linked.txt" Link="Data\\renamed.txt" CopyToOutputDirectory="PreserveNewest" />
  <ProjectReference Include="..\\..\\src\\Lib\\Lib.csproj" />
</ItemGroup></Project>`
  );
  write(path.join(root, "tests/Cap/Tests.cs"), "class T {}");
  write(path.join(root, "tests/Cap/Data/a.txt"), "a");
  write(path.join(root, "tests/Cap/Data/rows/1.txt"), "1");
  write(path.join(root, "tests/Cap/Data/x/same.txt"), "x");
  write(path.join(root, "tests/Cap/Data/y/same.txt"), "y");
  write(path.join(root, "tests/Cap/Data/lazy.txt"), "l");
  write(path.join(root, "src/Lib/Lib.csproj"), `<Project Sdk="Microsoft.NET.Sdk"></Project>`);
  write(path.join(root, "src/Lib/Assets/linked.txt"), "linked");
  const shadow = path.join(root, ".shadow");
  const out = path.join(shadow, "tests/Cap/bin/Debug/net10.0");
  return { root, shadow, out };
}

test("CaptureMapper: output copies, links, same-named files, source paths, unmappable paths", () => {
  const { root, shadow, out } = captureRepo();
  try {
    const graph = buildProjectGraph(root);
    const closure = [...graph.projects.values()];
    const m = new CaptureMapper(root, shadow, graph, closure);
    assert.deepEqual(m.file(path.join(out, "Data/a.txt"), out + "/"), ["tests/Cap/Data/a.txt"]);
    assert.deepEqual(m.file(path.join(out, "Data/renamed.txt"), out), ["src/Lib/Assets/linked.txt"]);
    assert.deepEqual(m.file(path.join(out, "Data/x/same.txt"), out), ["tests/Cap/Data/x/same.txt"]);
    // No exact target: every input with that name (over-attribution).
    assert.deepEqual(m.file(path.join(out, "elsewhere/same.txt"), out).sort(), ["tests/Cap/Data/x/same.txt", "tests/Cap/Data/y/same.txt"]);
    assert.deepEqual(m.file(path.join(out, "Cap.dll"), out), []);
    assert.deepEqual(m.file(path.join(shadow, "tests/Cap/Data/a.txt"), out), ["tests/Cap/Data/a.txt"]);
    assert.deepEqual(m.file(path.join(root, "tests/Cap/Data/a.txt"), out), ["tests/Cap/Data/a.txt"]);
    assert.deepEqual(m.file(path.join(shadow, "src/Lib/bin/Debug/x.txt"), out), []);
    assert.deepEqual(m.file("/somewhere/else.txt", out), []);
    assert.deepEqual(m.dir(path.join(out, "Data/rows"), out), ["tests/Cap/Data/rows"]);
    assert.deepEqual(m.dir(out, out), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ingestCapture: marked classes with outcomes are observed, unscoped and foreign-cache reads count for the project", () => {
  const { root, shadow, out } = captureRepo();
  const dir = path.join(root, ".capture");
  try {
    const graph = buildProjectGraph(root);
    const since = Date.now() - 100;
    write(
      path.join(dir, "cap-77-1.jsonl"),
      line({ k: "h", v: 1, pid: 77, t: since + 1, base: out + "/" }) +
        line({ k: "p", open: 3, dir: true }) +
        line({ k: "fw", n: "xunit2", ok: true }) +
        line({ k: "m", t: since + 2, c: "Cap.A" }) +
        line({ k: "m", t: since + 2, c: "Cap.Rows" }) +
        line({ k: "m", t: since + 2, c: "Cap.Lazy" }) +
        line({ k: "m", t: since + 2, c: "Cap.Hidden" }) +
        line({ k: "o", t: since + 3, p: path.join(out, "Data/a.txt"), c: "Cap.A" }) +
        line({ k: "d", t: since + 3, p: path.join(out, "Data/rows"), c: "Cap.Rows" }) +
        line({ k: "o", t: since + 3, p: path.join(out, "Data/rows/1.txt"), c: "Cap.Rows" }) +
        line({ k: "o", t: since + 3, p: path.join(out, "Data/lazy.txt"), c: "Cap.Lazy", f: "c" }) +
        line({ k: "o", t: since + 3, p: path.join(out, "Data/x/same.txt") }) +
        line({ k: "o", t: since + 3, p: path.join(out, "Data/a.txt"), c: "Cap.NotRun" })
    );
    const outcome = (cls: string, passed = true) => ({ classFqn: cls, method: "M", passed, skipped: false });
    const runs = ingestCapture({
      repoRoot: root,
      shadowDir: shadow,
      graph,
      since,
      t: since,
      dir,
      projects: [
        {
          csproj: "tests/Cap/Cap.csproj",
          closure: [...graph.projects.values()],
          outputDirs: [out],
          full: false,
          ok: true,
          outcomes: [outcome("Cap.A"), outcome("Cap.Rows", false), outcome("Cap.Lazy"), outcome("Cap.Unmarked")],
          discovered: ["Cap.A", "Cap.Rows", "Cap.Lazy", "Cap.Unmarked", "Cap.NotRun"],
        },
      ],
    });
    assert.equal(runs.length, 1);
    const r = runs[0];
    assert.deepEqual([...r.observed.keys()].sort(), ["Cap.A", "Cap.Lazy", "Cap.Rows"]);
    assert.deepEqual([...r.observed.get("Cap.A")!.files], ["tests/cap/data/a.txt"]);
    assert.equal(r.observed.get("Cap.Rows")!.failed, true);
    assert.deepEqual([...r.observed.get("Cap.Rows")!.dirs], ["tests/cap/data/rows"]);
    assert.deepEqual([...r.observed.get("Cap.Lazy")!.files], []);
    assert.deepEqual([...r.projectFiles].sort(), ["tests/cap/data/lazy.txt", "tests/cap/data/x/same.txt"]);
    assert.deepEqual(r.unknown, ["Cap.Hidden"]);
    assert.equal(r.captured, true);
    assert.equal(r.dirs, true);
    assert.ok(r.inventory!.has("tests/cap/data/a.txt"));
    assert.ok(!r.inventory!.has("tests/cap/tests.cs"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ingestCapture: a failed process reports unsupported and observes nothing", () => {
  const { root, shadow, out } = captureRepo();
  const dir = path.join(root, ".capture");
  try {
    const graph = buildProjectGraph(root);
    const since = Date.now() - 100;
    write(
      path.join(dir, "cap-78-1.jsonl"),
      line({ k: "h", v: 1, pid: 78, t: since + 1, base: out }) +
        line({ k: "fail", t: since + 1, why: "file patches failed on .NET 12.0.0: PlatformNotSupportedException" })
    );
    const [r] = ingestCapture({
      repoRoot: root,
      shadowDir: shadow,
      graph,
      since,
      t: since,
      dir,
      projects: [
        {
          csproj: "tests/Cap/Cap.csproj",
          closure: [...graph.projects.values()],
          outputDirs: [out],
          full: true,
          ok: true,
          outcomes: [{ classFqn: "Cap.A", method: "M", passed: true, skipped: false }],
          discovered: ["Cap.A"],
        },
      ],
    });
    assert.equal(r.captured, false);
    assert.equal(r.observed.size, 0);
    assert.match(r.unsupported!, /PlatformNotSupportedException/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

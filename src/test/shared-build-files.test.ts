import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  buildProjectGraph,
  ProjectGraph,
  projectFingerprints,
  projectStamp,
  projectsUsingBuildFile,
  resolvableImports,
  sourceStamp,
} from "../core/projects";
import { Runner } from "../core/runner";
import { cacheDirFor } from "../core/util";

/**
 * Shared MSBuild inputs: files no project directory owns that still change
 * every build they apply to (Directory.Build.props next to the solution,
 * Directory.Packages.props, global.json, nuget.config, .editorconfig, a
 * build/common.props imported from elsewhere). An edit to one must select
 * the projects it applies to (projectsUsingBuildFile, Runner.computeAffected)
 * and move their freshness stamps (projectStamp), or the run answers
 * "nothing affected" / rebuilds nothing: a green that verified nothing.
 */

const csproj = (body = "") => `<Project Sdk="Microsoft.NET.Sdk">${body}</Project>`;
const testCsproj = (refs: string[]) =>
  csproj(
    `<ItemGroup><PackageReference Include="xunit" Version="2.9.0" />` +
      refs.map((r) => `<ProjectReference Include="${r}" />`).join("") +
      `</ItemGroup>`
  );

function fixture(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-shared-build-")));
  const files: Record<string, string> = {
    "Shop.sln": "",
    "Directory.Build.props": `<Project><Import Project="build/common.props" /></Project>`,
    "Directory.Packages.props": "<Project />",
    "global.json": "{}",
    "nuget.config": "<configuration />",
    ".editorconfig": "root = true",
    "renovate.json": "{}",
    "build/common.props": "<Project />",
    "build/unused.targets": "<Project />",
    "docs/global.json": "{}",
    "src/Directory.Build.props": `<Project><Import Project="$(MSBuildThisFileDirectory)../Directory.Build.props" /></Project>`,
    "src/Lib/Lib.csproj": csproj(`<Import Project="..\\Shared\\shared.targets" />`),
    "src/Lib/Cart.cs": "class Cart {}",
    "src/Lib/Lib.props": "<Project />",
    "src/Shared/Shared.csproj": csproj(),
    "src/Shared/shared.targets": "<Project />",
    "src/Other/Other.csproj": csproj(),
    "tests/Lib.Tests/Lib.Tests.csproj": testCsproj(["../../src/Lib/Lib.csproj"]),
    "tests/Other.Tests/Other.Tests.csproj": testCsproj(["../../src/Other/Other.csproj"]),
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

function names(graph: ProjectGraph, file: string): string[] | undefined {
  return projectsUsingBuildFile(graph, file)
    ?.map((p) => p.name)
    .sort();
}

const ALL = ["Lib", "Lib.Tests", "Other", "Other.Tests", "Shared"];

test("which projects a shared MSBuild input applies to", () => {
  const root = fixture();
  try {
    const g = buildProjectGraph(root);
    const at = (rel: string) => path.join(root, rel);
    // Build settings files: every project at or below their directory.
    for (const f of ["Directory.Build.props", "Directory.Packages.props", "global.json", "nuget.config", ".editorconfig"])
      assert.deepEqual(names(g, at(f)), ALL, f);
    assert.deepEqual(names(g, at("NuGet.Config")), ALL, "any spelling, deleted or new");
    assert.deepEqual(names(g, at("Directory.Build.targets")), ALL, "a file that does not exist yet");
    assert.deepEqual(names(g, at("src/Directory.Build.props")), ["Lib", "Other", "Shared"]);
    assert.deepEqual(names(g, at("docs/global.json")), [], "applies to no project");
    // A nested Directory.Build.props inside a project applies to that project only.
    assert.deepEqual(names(g, at("src/Lib/Directory.Build.props")), ["Lib"]);
    // .props/.targets outside every project: all projects (imports may be unresolvable).
    assert.deepEqual(names(g, at("build/common.props")), ALL);
    assert.deepEqual(names(g, at("build/unused.targets")), ALL);
    // A file a csproj imports from another project's folder: the importer too.
    assert.deepEqual(names(g, at("src/Shared/shared.targets")), ["Lib"]);
    // Not shared MSBuild inputs: the ordinary ownership rule applies.
    assert.equal(names(g, at("renovate.json")), undefined, "unrelated repo-root json");
    assert.equal(names(g, at("src/Lib/Lib.props")), undefined, "a .props a project owns");
    assert.equal(names(g, at("src/Lib/Cart.cs")), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildInputs: the shared files of each project, outside its own directory", () => {
  const root = fixture();
  try {
    const g = buildProjectGraph(root);
    const inputs = (name: string) =>
      [...g.projects.values()]
        .find((p) => p.name === name)!
        .buildInputs!.map((f) => path.relative(root, f).split(path.sep).join("/"))
        .sort();
    assert.deepEqual(inputs("Lib"), [
      ".editorconfig",
      "Directory.Build.props",
      "Directory.Packages.props",
      "build/common.props",
      "build/unused.targets",
      "global.json",
      "nuget.config",
      "src/Directory.Build.props",
      "src/Shared/shared.targets",
    ]);
    assert.deepEqual(inputs("Other.Tests"), [
      ".editorconfig",
      "Directory.Build.props",
      "Directory.Packages.props",
      "build/common.props",
      "build/unused.targets",
      "global.json",
      "nuget.config",
    ]);
    assert.ok(!inputs("Other").includes("docs/global.json"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolvableImports follows relative and $(MSBuildThisFileDirectory) paths, skips the rest", () => {
  const file = path.join(path.sep, "r", "src", "Directory.Build.props");
  const got = resolvableImports(
    file,
    `<Import Project="../build/a.props" /><Import Project="$(MSBuildThisFileDirectory)b.targets" Condition="x" />` +
      `<Import Project="$(RepoRoot)eng/c.props" /><Import Project="Sdk.props" Sdk="Microsoft.NET.Sdk" />` +
      `<Import Project="..\\build\\*.props" />`
  );
  assert.deepEqual(got, [
    path.join(path.sep, "r", "build", "a.props"),
    path.join(path.sep, "r", "src", "b.targets"),
  ]);
});

test("a project's stamp and fingerprints move when a shared input above it changes, appears or goes", () => {
  const root = fixture();
  try {
    const g = buildProjectGraph(root);
    const lib = [...g.projects.values()].find((p) => p.name === "Lib")!;
    const props = path.join(root, "Directory.Build.props");
    const before = projectStamp(lib);
    const dirOnly = sourceStamp(lib.dir);
    const later = new Date(Date.now() + 5000);
    fs.writeFileSync(props, `<Project><PropertyGroup><DefineConstants>X</DefineConstants></PropertyGroup></Project>`);
    fs.utimesSync(props, later, later);
    assert.notEqual(projectStamp(lib), before, "edited Directory.Build.props");
    assert.equal(sourceStamp(lib.dir), dirOnly, "the directory walk alone never saw it (the bug)");
    assert.equal(projectFingerprints(root, lib).get("Directory.Build.props")?.split(":")[0], String(later.getTime()));

    // Created after the scan: a Directory.Build.targets is picked up by the next scan.
    const s1 = projectStamp(lib);
    fs.writeFileSync(path.join(root, "Directory.Build.targets"), "<Project />");
    const lib2 = [...buildProjectGraph(root).projects.values()].find((p) => p.name === "Lib")!;
    assert.notEqual(projectStamp(lib2), s1, "new Directory.Build.targets");
    // Deleted: the count moves.
    const s2 = projectStamp(lib2);
    fs.rmSync(path.join(root, "global.json"));
    assert.notEqual(projectStamp(lib2), s2, "deleted global.json");

    // A project the file does not apply to keeps its stamp.
    const other = [...g.projects.values()].find((p) => p.name === "Other")!;
    const o = projectStamp(other);
    fs.writeFileSync(path.join(root, "src", "Shared", "shared.targets"), "<Project><!-- edit --></Project>");
    fs.utimesSync(path.join(root, "src", "Shared", "shared.targets"), later, new Date(later.getTime() + 1000));
    assert.equal(projectStamp(other), o, "an import of Lib's only");

    // Mapping to another tree (the shadow) keeps the same relative layout.
    const shadow = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-shared-shadow-")));
    try {
      fs.cpSync(root, shadow, { recursive: true, preserveTimestamps: true });
      const mapped = projectStamp(lib2, (f) => path.join(shadow, path.relative(root, f)));
      assert.equal(mapped.split(":")[0], projectStamp(lib2).split(":")[0], "same file count");
      assert.equal(mapped.split(":")[2], projectStamp(lib2).split(":")[2], "same path digest");
    } finally {
      fs.rmSync(shadow, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A Runner over the fixture with a map that covers Cart.cs from Lib.Tests and nothing else. */
function runnerFor(root: string): Runner {
  const runner = new Runner(root);
  (runner as unknown as { map: { data: { entries: Record<string, unknown> } } }).map.data = {
    entries: {
      "Lib.Tests.CartTests": {
        csproj: "tests/Lib.Tests/Lib.Tests.csproj",
        files: ["src/Lib/Cart.cs"],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      "Other.Tests.OtherTests": {
        csproj: "tests/Other.Tests/Other.Tests.csproj",
        files: ["src/Other/Other.cs"],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    },
  };
  return runner;
}

test("computeAffected: a shared MSBuild input runs the test projects it applies to in full", () => {
  const root = fixture();
  try {
    const runner = runnerFor(root);
    const sel = (...files: string[]) => {
      const a = runner.computeAffected(files);
      return { classes: a.classes, full: a.fallbackProjects.map((p) => p.name).sort(), buildFiles: a.buildFiles };
    };
    for (const f of ["Directory.Build.props", "Directory.Packages.props", "global.json", "nuget.config", ".editorconfig", "build/common.props"]) {
      assert.deepEqual(sel(f), { classes: [], full: ["Lib.Tests", "Other.Tests"], buildFiles: [f] }, f);
    }
    // Only the test projects that reference a project it applies to.
    assert.deepEqual(sel("src/Shared/shared.targets"), { classes: [], full: ["Lib.Tests"], buildFiles: ["src/Shared/shared.targets"] });
    assert.deepEqual(sel("src/Directory.Build.props"), {
      classes: [],
      full: ["Lib.Tests", "Other.Tests"],
      buildFiles: ["src/Directory.Build.props"],
    });
    // Unchanged: an unrelated repo-root json, a settings file no project is under.
    assert.deepEqual(sel("renovate.json"), { classes: [], full: [], buildFiles: undefined });
    assert.deepEqual(sel("docs/global.json"), { classes: [], full: [], buildFiles: undefined });
    assert.deepEqual(sel("src/Lib/Cart.cs"), { classes: ["Lib.Tests.CartTests"], full: [], buildFiles: undefined });
    // Mixed: the mapped class is folded into its project's full run.
    assert.deepEqual(sel("src/Lib/Cart.cs", "Directory.Build.props"), {
      classes: [],
      full: ["Lib.Tests", "Other.Tests"],
      buildFiles: ["Directory.Build.props"],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** Tmp repo under version control: classlib L, test project T referencing it. */
function vcsRepo(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-shared-build-vcs-")));
  const files: Record<string, string> = {
    "src/L/L.csproj": csproj(),
    "src/L/Thing.cs": "class Thing {}",
    "tests/T/T.csproj": testCsproj(["../../src/L/L.csproj"]),
    "tests/T/ThingTests.cs": "class ThingTests {}",
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  const vcs = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
  vcs("init", "-q");
  vcs("add", "-A");
  vcs("commit", "-qm", "init");
  return root;
}

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

test("minimalBuild: a shared MSBuild input rebuilds every project it applies to, restoring when restore inputs moved", async () => {
  const root = vcsRepo();
  try {
    const runner = new Runner(root);
    const built: string[] = [];
    runner.msbuildImpl = async (csprojShadowAbs, _binlog, restore) => {
      const name = path.basename(csprojShadowAbs, ".csproj");
      built.push(`${name}${restore ? "+restore" : ""}`);
      const outDir = path.join(path.dirname(csprojShadowAbs), "bin", "Debug", "net10.0");
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, `${name}.dll`), "");
      const refDir = path.join(path.dirname(csprojShadowAbs), "obj", "Debug", "net10.0", "ref");
      fs.mkdirSync(refDir, { recursive: true });
      fs.writeFileSync(path.join(refDir, `${name}.dll`), "surface");
      return { code: 0 };
    };
    const build = async (): Promise<string[]> => {
      built.length = 0;
      await tick(); // edits must predate the sync to be recorded as built
      await runner.prepare();
      const ok = await (runner as unknown as { minimalBuild(rels: Set<string>): Promise<boolean> }).minimalBuild(
        new Set(["tests/T/T.csproj"])
      );
      assert.ok(ok, "minimal build failed");
      return [...built].sort();
    };
    // No restore recorded yet (no solution build seen): restore once.
    assert.deepEqual(await build(), ["L+restore", "T+restore"]);
    assert.deepEqual(await build(), [], "unchanged tree builds nothing");

    // A Directory.Build.props above both project directories: owned by no
    // project, applies to both. Untracked files reach the shadow too.
    fs.writeFileSync(path.join(root, "Directory.Build.props"), "<Project />");
    assert.deepEqual(await build(), ["L+restore", "T+restore"], "new Directory.Build.props");
    assert.ok(fs.existsSync(path.join(cacheDirFor(root), "shadow", "Directory.Build.props")), "copied into the shadow");
    assert.deepEqual(await build(), []);

    // A source edit: no restore.
    fs.appendFileSync(path.join(root, "src", "L", "Thing.cs"), "\n// edit\n");
    assert.deepEqual(await build(), ["L"]);

    // A package version bump in Directory.Packages.props: both restore.
    fs.writeFileSync(path.join(root, "Directory.Packages.props"), "<Project />");
    assert.deepEqual(await build(), ["L+restore", "T+restore"], "new Directory.Packages.props");
    fs.writeFileSync(
      path.join(root, "Directory.Packages.props"),
      `<Project><ItemGroup><PackageVersion Include="xunit" Version="2.9.3" /></ItemGroup></Project>`
    );
    assert.deepEqual(await build(), ["L+restore", "T+restore"], "edited Directory.Packages.props");

    // A package change in the library's csproj: the test project carries the
    // library's packages in its assets and output, so it restores and builds too.
    fs.writeFileSync(path.join(root, "src", "L", "L.csproj"), csproj("<PropertyGroup><X>1</X></PropertyGroup>"));
    assert.deepEqual(await build(), ["L+restore", "T+restore"], "edited L.csproj");

    // An .editorconfig: rebuilds (analyzer severities), no restore.
    fs.writeFileSync(path.join(root, ".editorconfig"), "root = true");
    assert.deepEqual(await build(), ["L", "T"], "new .editorconfig");
    assert.deepEqual(await build(), []);
  } finally {
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

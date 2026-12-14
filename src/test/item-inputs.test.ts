import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { inputClass } from "../core/inputs";
import { expandItemPattern, ItemPattern, matchesItem, parseItems, parseProperties, resolveItemPatterns } from "../core/items";
import {
  buildProjectGraph,
  fallbackDetail,
  ITEM_INDEX_FILE,
  itemIndexOf,
  ProjectGraph,
  projectFingerprints,
  projectsForInput,
  projectStamp,
} from "../core/projects";
import { Runner } from "../core/runner";
import { cacheDirFor } from "../core/util";

/**
 * Project inputs that are not code: data files of any extension a test
 * reads (copied to the output, embedded, or read from the source tree), and
 * files a project pulls in from elsewhere through an item link or glob. A
 * change to one must run the tests of every project it is an input of
 * (projectsForInput, Runner.computeAffected) and move those projects'
 * freshness stamps, so the build refreshes the output copy. Before: a .txt
 * or .pdf came back nothing-affected (exit 0), and a file linked into a
 * second test project ran only its owner's tests.
 */

const ctx = (props = new Map<string, Array<{ value: string; dir: string }>>()) => ({
  projectDir: "/repo/tests/B",
  projectFile: "/repo/tests/B/B.csproj",
  solutionDirs: ["/repo"],
  props,
});
function patterns(xml: string, file = "/repo/tests/B/B.csproj", extra: Array<{ file: string; content: string }> = []): ItemPattern[] {
  const sources = [{ file, content: xml }, ...extra];
  const props = new Map<string, Array<{ value: string; dir: string }>>();
  for (const s of sources) parseProperties(s.file, s.content, props);
  return resolveItemPatterns(sources, ctx(props));
}
const matches = (ps: ItemPattern[], f: string) => ps.some((p) => matchesItem(p, f));

test("items: Include globs, literal links, Link/LinkBase metadata, child metadata", () => {
  const ps = patterns(`<Project>
  <ItemGroup>
    <None Include="..\\A\\Data\\**" LinkBase="Shared" CopyToOutputDirectory="PreserveNewest" />
    <Content Include="..\\..\\src\\Core\\Templates\\template.xml;..\\..\\shared\\*.json" Link="x" />
    <EmbeddedResource Include="..\\..\\res\\**\\*.resx">
      <Link>Res\\%(RecursiveDir)%(Filename)%(Extension)</Link>
    </EmbeddedResource>
    <!-- <None Include="..\\..\\commented\\**" /> -->
    <PackageReference Include="xunit" Version="2.9.0" />
    <ProjectReference Include="..\\A\\A.csproj" />
  </ItemGroup>
</Project>`);
  assert.equal(ps.length, 4);
  assert.ok(ps.every((p) => p.resolved));
  assert.equal(ps[0].linkBase, "Shared");
  assert.equal(ps[0].base, "/repo/tests/A/Data");
  assert.equal(ps[1].link, "x");
  assert.equal(ps[3].link, "Res\\%(RecursiveDir)%(Filename)%(Extension)");
  assert.ok(matches(ps, "/repo/tests/A/Data/rates.txt"));
  assert.ok(matches(ps, "/repo/tests/A/Data/deep/er/logo.pdf"), "** spans directories");
  assert.ok(!matches(ps, "/repo/tests/A/Other/rates.txt"));
  assert.ok(matches(ps, "/repo/src/Core/Templates/template.xml"));
  assert.ok(matches(ps, "/repo/shared/config.json"));
  assert.ok(!matches(ps, "/repo/shared/sub/config.json"), "* stays in one directory");
  assert.ok(matches(ps, "/repo/res/Strings.resx"), "**/ matches zero directories");
  assert.ok(matches(ps, "/repo/res/a/b/Strings.resx"));
  assert.ok(!matches(ps, "/repo/commented/x.txt"), "commented-out items are not items");
  assert.ok(!matches(ps, "/repo/tests/A/A.csproj"), "references are not file items");
  assert.ok(matches(ps, "/REPO/TESTS/A/DATA/RATES.TXT"), "case-insensitive (Windows file systems)");
});

test("items: Update names a file without adding it; Remove and Exclude narrow includes when resolved", () => {
  const ps = patterns(`<Project><ItemGroup>
    <None Update="README.md" CopyToOutputDirectory="Always" />
    <None Include="..\\..\\data\\**" Exclude="..\\..\\data\\skip\\**" />
    <Content Include="..\\..\\web\\**" />
    <Content Remove="..\\..\\web\\node\\**" />
    <None Include="..\\..\\later\\**" />
    <Content Remove="$(Unknown)\\**" />
  </ItemGroup></Project>`);
  const upd = ps.find((p) => p.op === "update")!;
  assert.equal(upd.re, "^/repo/tests/B/README\\.md$");
  assert.ok(matches(ps, "/repo/data/a.txt"));
  assert.ok(!matches(ps, "/repo/data/skip/a.txt"), "Exclude");
  assert.ok(matches(ps, "/repo/web/site.css"));
  assert.ok(!matches(ps, "/repo/web/node/x.js"), "a later Remove of the same type");
  assert.ok(matches(ps, "/repo/later/x.txt"), "a Remove only touches earlier includes of its type");
  // A Remove that cannot be resolved removes nothing (it might not match).
  assert.ok(matches(ps, "/repo/web/other.css"));
});

test("items: properties resolve from the project's files and the well-known ones; the rest over-selects", () => {
  const props = `<Project><PropertyGroup>
    <DataRoot>$(MSBuildThisFileDirectory)..\\testdata</DataRoot>
    <Loop>$(Loop);x</Loop>
  </PropertyGroup></Project>`;
  const ps = patterns(
    `<Project><ItemGroup>
    <None Include="$(DataRoot)\\**" />
    <None Include="$(MSBuildProjectDirectory)\\..\\A\\x.json" />
    <None Include="$(SolutionDir)shared\\s.json" />
    <None Include="$(OutDir)generated.json" />
    <None Include="$(NuGetPackageRoot)foo\\1.0\\content\\**" />
    <None Include="Data\\$(Configuration)\\*.txt" />
    <None Include="$(Mystery)\\fixtures\\*.dat" />
    <None Include="@(SomeItems)" />
    <None Include="%(Compile.Identity)" />
  </ItemGroup></Project>`,
    "/repo/tests/B/B.csproj",
    [{ file: "/repo/build/data.props", content: props }]
  );
  // $(MSBuildThisFileDirectory) in a property is the directory of the file defining it.
  assert.ok(matches(ps, "/repo/testdata/a/b.bin"));
  assert.ok(matches(ps, "/repo/tests/A/x.json"));
  assert.ok(matches(ps, "/repo/shared/s.json"), "$(SolutionDir): the solution's directory");
  assert.ok(!matches(ps, "/repo/tests/B/bin/Debug/generated.json"), "build output locations match nothing");
  assert.ok(matches(ps, "/repo/tests/B/Data/Release/notes.txt"), "configuration-like: any one segment");
  assert.ok(!matches(ps, "/repo/tests/B/Data/a/b/notes.txt"));
  // Unknown property: anything before the literal rest.
  const wild = ps.filter((p) => !p.resolved);
  assert.equal(wild.length, 1);
  assert.ok(wild.some((p) => matchesItem(p, "/anywhere/at/all/fixtures/x.dat")));
  assert.ok(!wild.some((p) => matchesItem(p, "/repo/fixtures/x.txt")));
  assert.equal(ps.filter((p) => p.raw.includes("@(") || p.raw.includes("%(")).length, 0, "item references add nothing");
  // A self-referencing property does not loop.
  const loop = patterns(`<Project><PropertyGroup><Loop>$(Loop);x</Loop></PropertyGroup><ItemGroup><None Include="$(Loop)" /></ItemGroup></Project>`);
  assert.ok(loop.length >= 1);
  // A bare unknown property and a property function match every file.
  const all = patterns(`<Project><ItemGroup><None Include="$(Nope)" /><None Include="$([System.IO.Path]::Combine($(A), 'b'))\\c.txt" /></ItemGroup></Project>`);
  assert.ok(all.every((p) => !p.resolved));
  assert.ok(matches(all, "/repo/whatever/file.bin"));
});

test("items: attribute order and quotes, MSBuild escapes, conditions ignored (counted as true)", () => {
  const items = parseItems(
    "/repo/tests/B/B.csproj",
    `<Project><ItemGroup Condition="'$(X)' == 'y'"><None CopyToOutputDirectory='Always' Condition="'$(A)' > '1'" Include='..\\..\\a%20b\\c.txt' /></ItemGroup></Project>`
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].op, "include");
  const ps = patterns(`<Project><ItemGroup><None Condition="false" Include="..\\..\\a%20b\\c.txt" /></ItemGroup></Project>`);
  assert.ok(matches(ps, "/repo/a b/c.txt"));
});

/** A repository with a linking test project, an owning test project, and a product project. */
function fixture(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-items-")));
  const csproj = (body = "") => `<Project Sdk="Microsoft.NET.Sdk">${body}</Project>`;
  const test = (refs: string[], items = "") =>
    csproj(
      `<ItemGroup><PackageReference Include="xunit" Version="2.9.0" />${refs.map((r) => `<ProjectReference Include="${r}" />`).join("")}</ItemGroup>${items}`
    );
  const files: Record<string, string> = {
    "Shop.sln": "",
    "README.md": "repo",
    "notes.txt": "repo-level, linked by nothing",
    "shared/config.json": "{}",
    "shared/.cache/x.json": "{}",
    "src/Core/Core.csproj": csproj(),
    "src/Core/Templates/template.xml": "<t/>",
    "src/Core/Core.cs": "class Core {}",
    "src/Core/README.md": "core",
    "tests/A/A.csproj": test(["../../src/Core/Core.csproj"], `<ItemGroup><None Update="Data\\**" CopyToOutputDirectory="PreserveNewest" /></ItemGroup>`),
    "tests/A/Data/rates.txt": "1.0",
    "tests/A/Data/logo.pdf": "%PDF",
    "tests/A/Source/notes.dat": "v1",
    "tests/A/README.md": "a",
    "tests/B/B.csproj": test(
      [],
      `<ItemGroup>
        <None Include="..\\A\\Data\\**" LinkBase="Shared" CopyToOutputDirectory="PreserveNewest" />
        <Content Include="..\\..\\src\\Core\\Templates\\template.xml" Link="template.xml" CopyToOutputDirectory="PreserveNewest" />
        <None Include="$(MSBuildThisFileDirectory)..\\..\\shared\\config.json" Link="config.json" CopyToOutputDirectory="PreserveNewest" />
        <None Update="README.md" CopyToOutputDirectory="Always" />
      </ItemGroup>`
    ),
    "tests/B/README.md": "b",
    "tests/C/C.csproj": test(["../../src/Core/Core.csproj"]),
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

function names(graph: ProjectGraph, root: string, rel: string): string[] {
  return projectsForInput(graph, path.join(root, rel))
    .map((p) => p.name)
    .sort();
}

test("projectsForInput: the owning project for any extension, plus every project whose items take the file in", () => {
  const root = fixture();
  try {
    const g = buildProjectGraph(root);
    assert.deepEqual(names(g, root, "tests/A/Data/rates.txt"), ["A", "B"], "owner + glob link from a second test project");
    assert.deepEqual(names(g, root, "tests/A/Data/logo.pdf"), ["A", "B"]);
    assert.deepEqual(names(g, root, "tests/A/Data/new/added.bin"), ["A", "B"], "a file the glob will pick up");
    assert.deepEqual(names(g, root, "tests/A/Source/notes.dat"), ["A"], "read by relative path: the owner");
    assert.deepEqual(names(g, root, "tests/A/Data/README.md"), ["A", "B"], "a documentation name below a project root is data");
    assert.deepEqual(names(g, root, "src/Core/Templates/template.xml"), ["B", "Core"], "product file linked into a test project");
    assert.deepEqual(names(g, root, "shared/config.json"), ["B"], "outside every project, linked");
    assert.deepEqual(names(g, root, "shared/other.json"), [], "outside every project, not linked");
    assert.deepEqual(names(g, root, "notes.txt"), [], "repo-root data no item names");
    assert.deepEqual(names(g, root, "README.md"), []);
    assert.deepEqual(names(g, root, "src/Core/README.md"), [], "documentation at a project root");
    assert.deepEqual(names(g, root, "tests/B/README.md"), ["B"], "documentation the project names (None Update)");
    assert.deepEqual(names(g, root, "tests/A/bin/Debug/net10.0/Data/rates.txt"), [], "build output never");
    assert.deepEqual(names(g, root, "tests/A/.vs/x.json"), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildInputs and stamps: a linked file moves the linking project's stamp; any data file moves its owner's", async () => {
  const root = fixture();
  try {
    const g = buildProjectGraph(root);
    const b = [...g.projects.values()].find((p) => p.name === "B")!;
    const a = [...g.projects.values()].find((p) => p.name === "A")!;
    const core = [...g.projects.values()].find((p) => p.name === "Core")!;
    const rel = (fs_: string[]) => fs_.map((f) => path.relative(root, f).split(path.sep).join("/")).sort();
    assert.deepEqual(rel(b.buildInputs ?? []), [
      "shared/config.json",
      "src/Core/Templates/template.xml",
      "tests/A/Data/logo.pdf",
      "tests/A/Data/rates.txt",
    ]);
    assert.deepEqual(rel(a.buildInputs ?? []), [], "its own files are in its own walk");
    const fp = [...projectFingerprints(root, b).keys()].sort();
    assert.ok(fp.includes("tests/A/Data/rates.txt") && fp.includes("tests/B/README.md"), fp.join(","));
    const fpA = [...projectFingerprints(root, a).keys()];
    assert.ok(fpA.includes("tests/A/Data/logo.pdf") && fpA.includes("tests/A/Source/notes.dat"), "any extension");
    assert.ok(!fpA.includes("tests/A/README.md"), "documentation no item names is not stamped");
    assert.ok(![...projectFingerprints(root, core).keys()].includes("src/Core/README.md"));

    const stamps = () => ({ a: projectStamp(a), b: projectStamp(b), core: projectStamp(core) });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    let before = stamps();
    await tick();
    fs.writeFileSync(path.join(root, "tests/A/Data/rates.txt"), "2.0");
    let after = stamps();
    assert.notEqual(after.a, before.a, "owner");
    assert.notEqual(after.b, before.b, "linking project");
    assert.equal(after.core, before.core);

    before = after;
    await tick();
    fs.writeFileSync(path.join(root, "src/Core/Templates/template.xml"), "<t2/>");
    after = stamps();
    assert.notEqual(after.b, before.b);
    assert.notEqual(after.core, before.core);
    assert.equal(after.a, before.a);

    before = after;
    await tick();
    fs.writeFileSync(path.join(root, "tests/A/README.md"), "edited");
    fs.writeFileSync(path.join(root, "src/Core/README.md"), "edited");
    assert.deepEqual(stamps(), before, "documentation edits rebuild nothing");
    fs.writeFileSync(path.join(root, "tests/B/README.md"), "edited");
    assert.notEqual(stamps().b, before.b, "a README the project copies to its output is stamped");

    // A glob's new file joins the linking project's inputs at the next scan.
    fs.writeFileSync(path.join(root, "tests/A/Data/added.csv"), "x");
    const b2 = [...buildProjectGraph(root).projects.values()].find((p) => p.name === "B")!;
    assert.ok(rel(b2.buildInputs ?? []).includes("tests/A/Data/added.csv"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("expandItemPattern skips build output and nested repositories, and keeps a missing literal file", () => {
  const root = fixture();
  try {
    fs.mkdirSync(path.join(root, "shared", "bin"), { recursive: true });
    fs.writeFileSync(path.join(root, "shared", "bin", "x.json"), "{}");
    fs.mkdirSync(path.join(root, "shared", "nested", ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, "shared", "nested", "y.json"), "{}");
    const [glob] = resolveItemPatterns([{ file: path.join(root, "x.csproj"), content: `<Project><ItemGroup><None Include="shared\\**" /></ItemGroup></Project>` }], {
      projectDir: root,
      projectFile: path.join(root, "x.csproj"),
      solutionDirs: [],
      props: new Map(),
    });
    const got = expandItemPattern(glob).map((f) => path.relative(root, f).split(path.sep).join("/")).sort();
    assert.deepEqual(got, ["shared/.cache/x.json", "shared/config.json"]);
    const [lit] = resolveItemPatterns([{ file: path.join(root, "x.csproj"), content: `<Project><ItemGroup><None Include="shared\\later.json" /></ItemGroup></Project>` }], {
      projectDir: root,
      projectFile: path.join(root, "x.csproj"),
      solutionDirs: [],
      props: new Map(),
    });
    assert.deepEqual(expandItemPattern(lit), [path.join(root, "shared", "later.json")], "creating it later moves the stamp");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function runnerFor(root: string): Runner {
  const runner = new Runner(root);
  (runner as unknown as { map: { data: { entries: Record<string, unknown> } } }).map.data = {
    entries: {
      "C.CoreTests": { csproj: "tests/C/C.csproj", files: ["src/Core/Core.cs"], updatedAt: "2026-01-01T00:00:00.000Z" },
    },
  };
  return runner;
}

test("computeAffected: data files run every test project they are an input of, and say which file did it", () => {
  const root = fixture();
  try {
    fs.mkdirSync(cacheDirFor(root), { recursive: true }); // a prepared checkout: the scan writes the index there
    const runner = runnerFor(root);
    const sel = (...files: string[]) => {
      const a = runner.computeAffected(files);
      return { classes: a.classes, full: a.fallbackProjects.map((p) => p.name).sort(), inputFiles: a.inputFiles };
    };
    assert.deepEqual(sel("tests/A/Data/rates.txt"), {
      classes: [],
      full: ["A", "B"],
      inputFiles: [{ file: "tests/A/Data/rates.txt", testProjects: ["A", "B"] }],
    });
    assert.deepEqual(sel("tests/A/Source/notes.dat").full, ["A"]);
    // Core owns it (A and C reference Core), B links it.
    assert.deepEqual(sel("src/Core/Templates/template.xml").full, ["A", "B", "C"]);
    assert.deepEqual(sel("shared/config.json").full, ["B"]);
    assert.deepEqual(sel("notes.txt"), { classes: [], full: [], inputFiles: undefined });
    assert.deepEqual(sel("README.md"), { classes: [], full: [], inputFiles: undefined });
    assert.deepEqual(sel("src/Core/README.md"), { classes: [], full: [], inputFiles: undefined });
    assert.deepEqual(sel("src/Core/Core.cs"), { classes: ["C.CoreTests"], full: [], inputFiles: undefined });
    const detail = fallbackDetail(runner.computeAffected(["tests/A/Data/rates.txt", "shared/config.json"]));
    assert.match(detail ?? "", /tests\/A\/Data\/rates\.txt -> A, B; shared\/config\.json -> B/);
    // Mixed with a shared MSBuild file: both reasons.
    fs.writeFileSync(path.join(root, "Directory.Build.props"), "<Project />");
    const both = fallbackDetail(runner.computeAffected(["Directory.Build.props", "shared/config.json"]));
    assert.match(both ?? "", /shared MSBuild\/SDK settings changed \(Directory\.Build\.props\).*shared\/config\.json -> B/);
    // The edit filter's index was written with the scan.
    const index = JSON.parse(fs.readFileSync(path.join(cacheDirFor(root), ITEM_INDEX_FILE), "utf8"));
    assert.deepEqual(index, itemIndexOf(buildProjectGraph(root)));
  } finally {
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("computeAffected: an unresolvable item pattern over-selects, and the file joins that project's stamp", () => {
  const root = fixture();
  try {
    fs.writeFileSync(
      path.join(root, "tests/C/C.csproj"),
      `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="2.9.0" /><None Include="$(FixtureRoot)\\**\\*.dat" CopyToOutputDirectory="PreserveNewest" /></ItemGroup></Project>`
    );
    fs.mkdirSync(path.join(root, "fixtures"), { recursive: true });
    fs.writeFileSync(path.join(root, "fixtures", "f.dat"), "x");
    const runner = runnerFor(root);
    const before = projectStamp([...runner.projectGraph().projects.values()].find((p) => p.name === "C")!);
    const a = runner.computeAffected(["fixtures/f.dat"]);
    assert.deepEqual(a.fallbackProjects.map((p) => p.name), ["C"], "may match: runs");
    assert.deepEqual(runner.computeAffected(["fixtures/f.txt"]).fallbackProjects, [], "the literal tail still has to match");
    assert.deepEqual(runner.computeAffected(["fixtures/README.md"]).fallbackProjects, [], "never for non-input names");
    const c = [...runner.projectGraph().projects.values()].find((p) => p.name === "C")!;
    assert.ok((c.buildInputs ?? []).includes(path.join(root, "fixtures", "f.dat")));
    assert.notEqual(projectStamp(c), before, "the next build refreshes the output copy");
  } finally {
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("inputClass: one name rule for the edit filter, the runner and the stamps", () => {
  assert.equal(inputClass([], "rates.txt"), "input");
  assert.equal(inputClass(["Data"], "logo.PDF"), "input");
  assert.equal(inputClass([], "Dockerfile"), "input");
  assert.equal(inputClass([], ".editorconfig"), "input", "build settings file");
  assert.equal(inputClass([".build"], "Tools.cs"), "input", "code in a dot directory");
  for (const n of ["README.md", "readme", "LICENSE", "LICENSE.txt", "CHANGELOG.md", "CONTRIBUTING.md", "THIRD-PARTY-NOTICES.TXT", ".gitignore", ".gitattributes", ".gitkeep", ".DS_Store", "Thumbs.db", "a.cs~", "a.swp", "#a.cs#", "x.orig", "package.json", "tsconfig.app.json"]) {
    assert.equal(inputClass([], n), "listed-only", n);
  }
  assert.equal(inputClass([".github", "workflows"], "ci.yml"), "listed-only");
  assert.equal(inputClass(["bin", "Debug"], "x.txt"), "never");
  assert.equal(inputClass(["node_modules", "x"], "x.cs"), "never");
  assert.equal(inputClass(["Packages"], "x.json"), "never", "case-insensitive");
  assert.equal(inputClass(["docs"], "guide.md"), "input", "other markdown can be a data file");
});

/** Tmp repo under version control for minimalBuild through the msbuild seam. */
function vcs(root: string): void {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
}

test("minimalBuild: a changed data file rebuilds its owner and every project linking it, documentation nothing", async () => {
  const root = fixture();
  vcs(root);
  try {
    const runner = new Runner(root);
    const built: string[] = [];
    runner.msbuildImpl = async (csprojShadowAbs) => {
      const name = path.basename(csprojShadowAbs, ".csproj");
      built.push(name);
      const outDir = path.join(path.dirname(csprojShadowAbs), "bin", "Debug", "net10.0");
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, `${name}.dll`), "");
      const refDir = path.join(path.dirname(csprojShadowAbs), "obj", "Debug", "net10.0", "ref");
      fs.mkdirSync(refDir, { recursive: true });
      fs.writeFileSync(path.join(refDir, `${name}.dll`), "surface");
      return { code: 0 };
    };
    const tick = () => new Promise((r) => setTimeout(r, 15));
    const build = async (): Promise<string[]> => {
      built.length = 0;
      await tick();
      await runner.prepare();
      const ok = await (runner as unknown as { minimalBuild(rels: Set<string>): Promise<boolean> }).minimalBuild(
        new Set(["tests/A/A.csproj", "tests/B/B.csproj", "tests/C/C.csproj"])
      );
      assert.ok(ok);
      return [...built].sort();
    };
    await build();
    assert.deepEqual(await build(), [], "unchanged tree builds nothing");
    fs.writeFileSync(path.join(root, "tests/A/Data/logo.pdf"), "%PDF v2");
    assert.deepEqual(await build(), ["A", "B"], "owner and the project linking it");
    assert.equal(fs.readFileSync(path.join(cacheDirFor(root), "shadow", "tests/A/Data/logo.pdf"), "utf8"), "%PDF v2", "in the shadow");
    fs.writeFileSync(path.join(root, "shared/config.json"), '{"v":2}');
    assert.deepEqual(await build(), ["B"], "a file outside every project rebuilds the project linking it");
    fs.writeFileSync(path.join(root, "src/Core/README.md"), "docs");
    assert.deepEqual(await build(), [], "documentation");
  } finally {
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

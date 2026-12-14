import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { claudeCodeHook, HookRunReport, RunImpact } from "../core/cliHook";
import { cachedEditFilterDeps, EDIT_WATCH_GLOB, editKind, editTarget, shouldRunFor } from "../core/editKinds";
import { buildProjectGraph, ITEM_INDEX_FILE, projectsForInput } from "../core/projects";
import { cacheDirFor } from "../core/util";
import { ExternalChangeBatcher, startupTriggers } from "../core/externalWatch";
import { PiImpactSession } from "../core/piImpact";

/**
 * One decision for every per-edit entry point (editKinds.ts editTarget):
 * the Claude Code hook, the pi extension, and the VS Code extension's save
 * handler, file watcher and startup check must agree on every path. Driven
 * against a real checkout on disk, each entry point with its own default
 * file system lookups, so a private filter creeping back into any of them
 * shows up here.
 */

const report: HookRunReport = { schema: 1, status: "nothing-affected" };

/**
 * A checkout under a directory named `bin` inside `.claude/worktrees`:
 * directories above the repository root never count.
 */
function fixture(): { base: string; root: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-parity-")));
  const root = path.join(base, "bin", ".claude", "worktrees", "repo");
  const files: Record<string, string> = {
    ".git/HEAD": "ref: refs/heads/main\n",
    "Shop.sln": "",
    "Directory.Build.props": "<Project />",
    // The fixture folder exists, as it does when one of its files is edited.
    "src/Lib/Fixtures/data.txt": "1.0",
    "src/Web/Web.csproj": "<Project />",
    "src/Lib/Lib.csproj": "<Project />",
    // Links data from outside every project and from another project, and names its README explicitly.
    "tests/Lib.Tests/Lib.Tests.csproj": [
      "<Project>",
      "  <ItemGroup>",
      '    <None Include="..\\..\\shared\\**" CopyToOutputDirectory="PreserveNewest" />',
      '    <Content Include="$(MSBuildThisFileDirectory)..\\..\\src\\Web\\Templates\\mail.html" Link="mail.html" />',
      '    <None Update="README.md" CopyToOutputDirectory="Always" />',
      "  </ItemGroup>",
      "</Project>",
    ].join("\n"),
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  fs.mkdirSync(path.join(base, "plain", "src"), { recursive: true }); // not a repository
  return { base, root };
}

/** Sample paths (repo-relative unless absolute-marked) and whether an edit to each must start a run. */
const TABLE: Array<[string, boolean, string]> = [
  // code
  ["src/Lib/Cart.cs", true, "C# source in a project"],
  ["src/Lib/CART.CS", true, "extension is case-insensitive"],
  ["src/Lib/Lib.csproj", true, "project file"],
  ["Directory.Build.props", true, "MSBuild file under the solution"],
  ["src/Lib/Build/Custom.targets", true, "MSBuild targets in a project"],
  ["Shop.sln", true, "solution"],
  ["Shop.slnx", true, "solution (slnx)"],
  ["tests/Lib.Tests/CartTests.cs", true, "test source"],
  [".build/Tools.cs", true, "code in a dot directory under the solution"],
  // build settings files: read by MSBuild, the SDK or NuGet from every directory above a project
  ["Directory.Build.targets", true, "MSBuild targets next to the solution"],
  ["Directory.Packages.props", true, "central package versions"],
  ["Directory.Build.rsp", true, "msbuild switches"],
  ["global.json", true, "SDK settings next to the solution (json outside every project)"],
  ["nuget.config", true, "package sources"],
  ["NuGet.Config", true, "package sources, other spelling"],
  [".editorconfig", true, "analyzer severities"],
  ["src/.editorconfig", true, "analyzer severities above projects"],
  [".globalconfig", true, "global analyzer config"],
  ["src/Lib/Directory.Build.props", true, "nested MSBuild settings in a project"],
  ["src/Lib/obj/Directory.Build.props", false, "settings name under obj"],
  ["node_modules/x/global.json", false, "settings name under node_modules"],
  // content in a project
  ["src/Web/appsettings.json", true, "json in a project"],
  ["src/Web/appsettings.Development.json", true, "json in a project"],
  ["src/Web/Pages/Index.cshtml", true, "view"],
  ["src/Web/Components/Counter.razor", true, "component"],
  ["src/Web/Resources/Strings.resx", true, "resource"],
  ["src/Web/web.config", true, "config"],
  ["src/Lib/Data/rates.xml", true, "data file"],
  // content outside every project
  ["docs/openapi.json", false, "content outside every project (a solution alone does not count)"],
  ["global.xml", false, "content at the repository root"],
  ["app.config", false, "config at the repository root"],
  // ignored names
  ["src/Web/package.json", false, "JavaScript toolchain json"],
  ["src/Web/ClientApp/package-lock.json", false, "JavaScript toolchain json"],
  ["src/Web/ClientApp/tsconfig.app.json", false, "JavaScript toolchain json"],
  ["src/Web/jsconfig.json", false, "JavaScript toolchain json"],
  // build output, package and VCS folders
  ["src/Lib/bin/Debug/net8.0/Lib.deps.json", false, "bin"],
  ["src/Lib/bin/Debug/net8.0/appsettings.json", false, "bin"],
  ["src/Lib/obj/project.assets.json", false, "obj"],
  ["src/Lib/obj/Lib.csproj.nuget.g.props", false, "obj"],
  ["src/Lib/obj/Debug/net8.0/Lib.AssemblyInfo.cs", false, "obj, code too"],
  ["src/Web/ClientApp/node_modules/x/data.json", false, "node_modules"],
  ["src/Web/ClientApp/node_modules/x/X.cs", false, "node_modules, code too"],
  [".git/hooks/info.xml", false, ".git"],
  ["packages/Foo.1.0.0/build/Foo.targets", false, "NuGet packages folder"],
  [".vs/Shop/config/applicationhost.config", false, ".vs"],
  // dot directories (content)
  [".vscode/settings.json", false, "editor settings"],
  ["src/Web/.vscode/launch.json", false, "editor settings in a project"],
  [".claude/settings.json", false, "agent settings"],
  [".github/workflows/x.json", false, "CI settings"],
  ["src/Web/.config/dotnet-tools.json", false, "tool manifest"],
  // any other extension in a project: tests read data copied to their output, or by relative path
  ["src/Lib/Fixtures/data.txt", true, "text fixture"],
  ["src/Lib/Fixtures/logo.pdf", true, "binary fixture"],
  ["src/Lib/Fixtures/rates.csv", true, "csv fixture"],
  ["src/Web/wwwroot/site.js", true, "script in a web project"],
  ["src/Lib/Script.csx", true, "C# script in a project"],
  ["tests/Lib.Tests/Data/input.bin", true, "data file of a test project"],
  // obvious non-inputs, unless a project item names them
  ["README.md", false, "markdown at the repository root"],
  ["src/Lib/README.md", false, "documentation at a project root"],
  ["src/Lib/LICENSE", false, "license"],
  ["src/Lib/CHANGELOG.md", false, "changelog"],
  ["src/Lib/Fixtures/readme.md", true, "a documentation name below the project root is data (a fixture)"],
  ["src/Lib/Fixtures/LICENSE.txt", true, "a documentation name below the project root is data"],
  ["src/Lib/Fixtures/.gitignore", false, "dot files anywhere"],
  ["src/Lib/.gitignore", false, "VCS file"],
  ["src/Lib/.gitkeep", false, "VCS placeholder"],
  ["src/Lib/Cart.cs.swp", false, "editor swap file"],
  ["src/Lib/Cart.cs~", false, "editor backup"],
  ["tests/Lib.Tests/README.md", true, "documentation an item names (None Update, copied to the output)"],
  // linked into a project from elsewhere
  ["shared/config.json", true, "outside every project, linked by a glob"],
  ["shared/deep/table.dat", true, "outside every project, linked by a glob (deeper)"],
  ["src/Web/Templates/mail.html", true, "in another project, linked by $(MSBuildThisFileDirectory)"],
  ["sharedother/config.json", false, "outside every project, linked by nothing"],
  ["docs/notes.txt", false, "data outside every project that no item names"],
  ["shared/bin/x.json", false, "build output under a linked folder"],
];

test("hook, pi and the editor's save, watcher and startup paths make the same decision for every sample path", async () => {
  const { base, root } = fixture();
  try {
    const hookRan: string[] = [];
    const runImpact: RunImpact = async (file) => {
      hookRan.push(file);
      return report;
    };
    const pi = new PiImpactSession({ resolveCli: () => undefined, runFor: () => async () => report, env: {} });
    const queued: string[] = [];
    const watcher = new ExternalChangeBatcher({
      debounceMs: () => 1,
      saveDedupMs: () => 1,
      isDirtyInEditor: () => false,
      onBatch: () => undefined,
      schedule: () => () => undefined,
    });
    // The extension's save handler: shouldRunFor with cached lookups.
    const editorDeps = cachedEditFilterDeps({}, 5000);
    const graph = buildProjectGraph(root);

    const all = [
      ...TABLE.map(([rel, want, why]) => [path.join(root, rel), want, why] as const),
      [path.join(base, "plain", "src", "A.cs"), false, "code outside any repository"] as const,
      [path.join(base, "plain", "src", "appsettings.json"), false, "content outside any repository"] as const,
    ];
    for (const [abs, want, why] of all) {
      const label = `${path.relative(base, abs)} (${why})`;
      hookRan.length = 0;
      await claudeCodeHook(
        JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit", cwd: root, tool_input: { file_path: abs } }),
        { runImpact }
      );
      const verdicts = {
        decision: shouldRunFor(abs),
        hook: hookRan.length === 1,
        pi: pi.onToolResult("write", { path: abs }, false, root),
        editorSave: shouldRunFor(abs, editorDeps),
        editorWatcher: watcher.noteChange(abs) === "queued",
        editorStartup: isInsideRoot(abs, root) && startupTriggers(root, [path.relative(root, abs)]).length === 1,
      };
      // The runner's own fallback agrees on every non-code file: it runs a
      // project for exactly the files the entry points start a run for.
      if (isInsideRoot(abs, root) && editKind(abs) === "content") {
        (verdicts as Record<string, boolean>).runner = projectsForInput(graph, abs).length > 0;
      }
      for (const [entry, got] of Object.entries(verdicts)) assert.equal(got, want, `${entry}: ${label}`);
      if (want) {
        queued.push(abs);
        assert.equal(editTarget(abs)?.root, root, label);
      }
    }
    assert.ok(queued.length > 10);
    watcher.dispose();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function isInsideRoot(abs: string, root: string): boolean {
  const rel = path.relative(root, abs);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

test("the editor's watcher glob covers every file: project inputs have any extension", () => {
  // The decision (shouldRunFor) drops build output, dot directories and
  // non-inputs; an extension list in the glob would hide data files from it.
  assert.equal(EDIT_WATCH_GLOB, "**/*");
});

test("the entry points read the item index the last run wrote, and scan the projects without one", () => {
  const { base, root } = fixture();
  const indexFile = path.join(cacheDirFor(root), ITEM_INDEX_FILE);
  try {
    const linked = path.join(root, "vendor", "fixtures", "big.json");
    // No index yet: the scan finds no item linking vendor/.
    assert.equal(shouldRunFor(linked), false);
    // A run's index (written with every project scan) says a project links it.
    const escaped = root.split(path.sep).join("/").replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
    const re = "^" + escaped + "/vendor/.*$";
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(indexFile, JSON.stringify({ v: 1, patterns: [{ re, resolved: true }] }));
    assert.equal(shouldRunFor(linked), true);
    assert.equal(shouldRunFor(path.join(root, "vendor", "README.md")), true, "a resolved item names even a non-input name");
    // An unresolved pattern matches anything, but never a non-input name or build output.
    fs.writeFileSync(indexFile, JSON.stringify({ v: 1, patterns: [{ re: "^.*$", resolved: false }] }));
    assert.equal(shouldRunFor(path.join(root, "anywhere", "x.dat")), true);
    assert.equal(shouldRunFor(path.join(root, "anywhere", "README.md")), false);
    assert.equal(shouldRunFor(path.join(root, "anywhere", "bin", "x.dat")), false);
  } finally {
    fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a build settings file above every project and solution counts when a project sits below it", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-parity-below-")));
  const root = path.join(base, "repo");
  const files: Record<string, string> = {
    ".git/HEAD": "ref: refs/heads/main\n",
    "src/Shop.sln": "",
    "src/area/Lib/Lib.csproj": "<Project />",
    "build/common.props": "<Project />",
    "docs/readme.md": "",
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  try {
    const cases: Array<[string, boolean, string]> = [
      ["global.json", true, "solution one level down"],
      [".editorconfig", true, "solution one level down"],
      ["Directory.Packages.props", true, "solution one level down"],
      ["build/common.props", true, "MSBuild file outside every project: any project may import it"],
      ["docs/global.json", false, "no project or solution at or below it"],
      ["docs/.editorconfig", false, "no project or solution at or below it"],
      ["docs/data.json", false, "content outside every project"],
    ];
    const cached = cachedEditFilterDeps({}, 5000);
    for (const [rel, want, why] of cases) {
      const abs = path.join(root, rel);
      assert.equal(shouldRunFor(abs), want, `${rel} (${why})`);
      assert.equal(shouldRunFor(abs, cached), want, `${rel} cached (${why})`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("cached lookups see a project file created after the cache entry expires", () => {
  const { base, root } = fixture();
  try {
    let now = 0;
    const deps = cachedEditFilterDeps({}, 5000, () => now);
    const file = path.join(root, "tools", "Gen", "settings.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    assert.equal(shouldRunFor(file, deps), false, "no project yet");
    fs.writeFileSync(path.join(root, "tools", "Gen", "Gen.csproj"), "<Project />");
    now = 1000;
    assert.equal(shouldRunFor(file, deps), false, "cached within the window");
    now = 6000;
    assert.equal(shouldRunFor(file, deps), true, "looked up again after it");
    assert.equal(shouldRunFor(file), true, "the uncached decision agrees");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

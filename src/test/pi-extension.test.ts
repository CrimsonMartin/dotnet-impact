import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { HookRunReport } from "../core/cliHook";
import {
  editedPath,
  explicitRunText,
  failureMessage,
  filesLabel,
  findRepoRoot,
  isRelevantFile,
  NO_MAP_NOTE,
  PiImpactSession,
  PiRunImpact,
  PiRunOptions,
  repoLooksDotnet,
  resolveCli,
  runArgs,
  stateFromEntries,
  underDotnetProject,
  inDotnetProject,
} from "../core/piImpact";
import impactPiExtension from "../pi/extension";

/**
 * The pi extension: which tool results queue a run, one run per repository
 * per turn, what the model is told for each report, the once-per-session
 * notes, and that runs for one repository never overlap. The impact run is
 * injected; the last tests load the real extension entry against a fake pi
 * API and the real CLI. Nothing here needs pi installed.
 */

const report = (r: Partial<HookRunReport>): HookRunReport => ({
  schema: 1,
  status: "passed",
  summary: { passed: 3, failed: 0, skipped: 0, durationMs: 1200 },
  failures: [],
  buildErrors: [],
  ...r,
});

const FAILED = report({
  status: "failed",
  summary: { passed: 2, failed: 1, skipped: 0, durationMs: 900 },
  failures: [
    {
      test: "Shop.Tests.CartTests.Total_includes_tax",
      class: "Shop.Tests.CartTests",
      message: "Assert.Equal() Failure: Expected 107\nActual 100",
      file: "tests/Shop.Tests/CartTests.cs",
      line: 27,
    },
  ],
});

const CLI = { command: "impact", prefix: [] };

/** A session over two fake repos, /r (a .NET repo) and /other (also .NET), with a recording runner. */
function harness(reports: Array<HookRunReport | ((files: string[]) => HookRunReport)> = []) {
  const calls: Array<{ files: string[]; opts: PiRunOptions }> = [];
  let cliPresent = true;
  const run: PiRunImpact = async (files, opts) => {
    calls.push({ files, opts });
    const next = reports.shift() ?? report({ status: "nothing-affected" });
    return typeof next === "function" ? next(files) : next;
  };
  const session = new PiImpactSession({
    resolveCli: () => (cliPresent ? CLI : undefined),
    runFor: () => run,
    env: {},
    repoRootOf: (f) => (f.startsWith("/r/") ? "/r" : f.startsWith("/other/") ? "/other" : undefined),
    isDotnet: (f) => !f.startsWith("/r/web/"),
    inProject: (f) => f.startsWith("/r/src/"),
  });
  return { session, calls, setCli: (v: boolean) => (cliPresent = v) };
}

test("only edit/write results on C#, MSBuild and project content files are picked up", () => {
  assert.equal(editedPath("edit", { path: "src/A.cs", edits: [] }, "/r"), path.resolve("/r", "src/A.cs"));
  assert.equal(editedPath("write", { path: "@src/A.cs", content: "" }, "/r"), path.resolve("/r", "src/A.cs"), "leading @ stripped");
  assert.equal(editedPath("write", { path: "/abs/B.cs" }, "/r"), path.resolve("/abs/B.cs"));
  assert.equal(editedPath("bash", { command: "sed -i s/a/b/ A.cs" }, "/r"), undefined);
  assert.equal(editedPath("read", { path: "A.cs" }, "/r"), undefined);
  assert.equal(editedPath("edit", { path: "" }, "/r"), undefined);
  assert.equal(editedPath("edit", null, "/r"), undefined);
  for (const f of ["A.cs", "a.CS", "P.csproj", "Directory.Build.props", "x.targets", "S.sln", "S.slnx"]) assert.ok(isRelevantFile(f), f);
  for (const f of ["appsettings.json", "App.config", "S.resx", "d.xml", "I.razor", "V.cshtml"]) assert.ok(isRelevantFile(f), f);
  // Any other file may be a project input (data copied to the output); the decision judges its place.
  for (const f of ["rates.txt", "logo.pdf", "x.ts", "a.csx"]) assert.ok(isRelevantFile(f), f);

  const { session } = harness();
  assert.equal(session.onToolResult("edit", { path: "src/A.cs" }, false, "/r"), true);
  assert.equal(session.onToolResult("edit", { path: "README.md" }, false, "/r"), false, "documentation");
  assert.equal(session.onToolResult("edit", { path: "src/B.cs" }, true, "/r"), false, "failed edit");
  assert.equal(session.onToolResult("write", { path: "/tmp/C.cs" }, false, "/r"), false, "outside any repo");
  assert.equal(session.onToolResult("write", { path: "web/D.cs" }, false, "/r"), false, "not under a .NET project");
  assert.equal(session.onToolResult("bash", { command: "touch E.cs" }, false, "/r"), false);
});

test("project content is queued only inside a .NET project; tool settings, package.json and build output never", () => {
  const { session } = harness();
  assert.equal(session.onToolResult("edit", { path: "src/Web/appsettings.json" }, false, "/r"), true);
  assert.equal(session.onToolResult("write", { path: "src/Web/Pages/Index.cshtml" }, false, "/r"), true);
  assert.equal(session.onToolResult("edit", { path: "src/Web/Resources/S.resx" }, false, "/r"), true);
  assert.equal(session.onToolResult("edit", { path: "docs/openapi.json" }, false, "/r"), false, "content outside every project");
  assert.equal(session.onToolResult("edit", { path: "package.json" }, false, "/r"), false);
  assert.equal(session.onToolResult("edit", { path: "src/Web/package.json" }, false, "/r"), false, "JavaScript toolchain json");
  assert.equal(session.onToolResult("edit", { path: ".claude/settings.json" }, false, "/r"), false);
  assert.equal(session.onToolResult("edit", { path: "src/.vscode/launch.json" }, false, "/r"), false, "dot directory");
  assert.equal(session.onToolResult("edit", { path: "src/Web/bin/Debug/appsettings.json" }, false, "/r"), false);
  assert.equal(session.onToolResult("edit", { path: "src/Web/node_modules/x/y.json" }, false, "/r"), false);
  assert.equal(session.onToolResult("edit", { path: "src/Web/obj/Gen.cs" }, false, "/r"), false, "build output, code too");
  assert.equal(session.onToolResult("edit", { path: "src/Web/Data/rates.txt" }, false, "/r"), true, "data file of any extension");
  assert.equal(session.onToolResult("edit", { path: "src/Web/README.md" }, false, "/r"), false, "documentation no item names");
  assert.equal(session.onToolResult("edit", { path: "docs/notes.txt" }, false, "/r"), false, "data outside every project");
});

test("a stray json edit in a checkout without a map runs nothing and leaves the no-map note unspent", async () => {
  const { session, calls } = harness([report({ status: "not-verified", reason: "no-map" })]);
  session.onToolResult("edit", { path: "package.json" }, false, "/r");
  session.onToolResult("edit", { path: "docs/data.json" }, false, "/r");
  assert.equal(session.hasPending(), false);
  assert.deepEqual(await session.onTurnEnd("/r"), { failing: false });
  assert.equal(calls.length, 0);
  assert.equal(session.snapshot().noMapNoted, false);
  session.onToolResult("edit", { path: "src/Web/appsettings.json" }, false, "/r");
  const out = await session.onTurnEnd("/r");
  assert.deepEqual(calls.map((c) => c.files), [["/r/src/Web/appsettings.json"]]);
  assert.match(out.message ?? "", /no impact map yet/);
});

test("content needs a project file above it; a solution alone does not count", () => {
  const tree: Record<string, string[]> = {
    "/r": ["Shop.sln", "src", "docs"],
    "/r/src": ["Web"],
    "/r/src/Web": ["Web.csproj", "Resources"],
    "/r/src/Web/Resources": ["S.resx"],
  };
  const readdir = (d: string) => tree[d] ?? [];
  assert.ok(inDotnetProject("/r/src/Web/Resources/S.resx", "/r", readdir));
  assert.ok(!inDotnetProject("/r/docs/data.json", "/r", readdir));
  assert.ok(underDotnetProject("/r/docs/data.json", "/r", readdir), "the code rule (solution counts) is unchanged");
  assert.ok(!inDotnetProject("/elsewhere/x.json", "/r", readdir));
});

test("repo root and .NET detection read the file system without spawning", () => {
  const dirs = new Set(["/r/.git"]);
  assert.equal(findRepoRoot("/r/src/Lib/A.cs", (p) => dirs.has(p)), "/r");
  assert.equal(findRepoRoot("/elsewhere/A.cs", (p) => dirs.has(p)), undefined);
  const tree: Record<string, string[]> = {
    "/r": ["Shop.sln", "src", "web"],
    "/r/src": ["Lib"],
    "/r/src/Lib": ["Lib.csproj", "A.cs"],
    "/r/web": ["site.cs"],
  };
  const readdir = (d: string) => tree[d] ?? [];
  assert.ok(underDotnetProject("/r/src/Lib/A.cs", "/r", readdir));
  assert.ok(underDotnetProject("/r/web/site.cs", "/r", readdir), "the root solution counts");
  assert.ok(!underDotnetProject("/r/web/site.cs", "/r", (d) => (d === "/r" ? ["web"] : readdir(d))));
  assert.ok(repoLooksDotnet("/r", readdir));
  assert.ok(repoLooksDotnet("/r", (d) => (d === "/r" ? ["src"] : readdir(d))), "a project two levels down");
  assert.ok(!repoLooksDotnet("/r", (d) => (d === "/r" ? ["package.json", "node_modules"] : d.includes("node_modules") ? ["X.csproj"] : [])));
});

test("the CLI: the package's own cli.js first, then impact on PATH, else none", () => {
  const sibling = "/pkg/out/cli.js";
  const onPath = path.join("/usr/local/bin", process.platform === "win32" ? "impact.cmd" : "impact");
  const env = { PATH: ["/nothing", "/usr/local/bin"].join(path.delimiter), PATHEXT: ".CMD" };
  assert.deepEqual(resolveCli({ siblingCli: sibling, env, exists: () => true, node: "/n/node" }), { command: "/n/node", prefix: [sibling] });
  const viaPath = resolveCli({ siblingCli: sibling, env, exists: (p) => p === onPath });
  assert.equal(viaPath?.command, onPath);
  assert.deepEqual(viaPath?.prefix, []);
  assert.equal(resolveCli({ siblingCli: sibling, env, exists: () => false }), undefined);
});

test("run arguments: strict JSON, bounded, never a map build after an edit, daemon left to IMPACT_DAEMON", () => {
  const args = runArgs(["/r/A.cs", "/r/B.cs"], { timeoutS: 180, buildMap: false });
  assert.deepEqual(args, ["run", "/r/A.cs", "/r/B.cs", "--strict", "--format", "json", "--timeout", "180", "--wait-lock", "180", "--no-build-map"]);
  assert.ok(!runArgs([], { timeoutS: 900, buildMap: true }).includes("--no-build-map"));
  assert.ok(!args.some((a) => a.includes("daemon")));
});

test("several edits in one turn are one run per repository; nothing pending, nothing run", async () => {
  const { session, calls } = harness([report({ status: "passed" }), report({ status: "nothing-affected" })]);
  assert.deepEqual(await session.onTurnEnd("/r"), { failing: false });
  assert.equal(calls.length, 0);
  session.onToolResult("edit", { path: "src/B.cs" }, false, "/r");
  session.onToolResult("edit", { path: "src/A.cs" }, false, "/r");
  session.onToolResult("edit", { path: "src/A.cs" }, false, "/r");
  session.onToolResult("write", { path: "/other/X.csproj" }, false, "/r");
  const out = await session.onTurnEnd("/r");
  assert.deepEqual(
    calls.map((c) => [c.files, c.opts.cwd, c.opts.buildMap, c.opts.timeoutS]),
    [
      [[path.resolve("/r/src/A.cs"), path.resolve("/r/src/B.cs")], "/r", false, 180],
      [[path.resolve("/other/X.csproj")], "/other", false, 180],
    ]
  );
  assert.equal(out.message, undefined, "pass and nothing-affected cost the model nothing");
  assert.equal(out.failing, false);
  assert.equal(out.status, "impact: 3 passed | impact: nothing affected");
  assert.equal(session.hasPending(), false);
  await session.onTurnEnd("/r");
  assert.equal(calls.length, 2, "the batch was consumed");
});

test("a failure gives the model a compact message; the fixing edit says it passes again, once", async () => {
  const { session } = harness([FAILED, report({ status: "passed" }), report({ status: "passed" })]);
  session.onToolResult("edit", { path: "src/Cart.cs" }, false, "/r");
  const fail = await session.onTurnEnd("/r");
  assert.equal(fail.failing, true);
  assert.equal(
    fail.message,
    "impact: 1 of 3 affected test(s) failed after the edit to src/Cart.cs.\n" +
      "- Shop.Tests.CartTests.Total_includes_tax (tests/Shop.Tests/CartTests.cs:27): Assert.Equal() Failure: Expected 107 Actual 100"
  );
  assert.equal(fail.status, "impact: 1 failed");
  session.onToolResult("edit", { path: "src/Cart.cs" }, false, "/r");
  const fixed = await session.onTurnEnd("/r");
  assert.equal(fixed.failing, false);
  assert.equal(fixed.message, "impact: the affected tests pass again after the edit to src/Cart.cs (3 passed).");
  session.onToolResult("edit", { path: "src/Cart.cs" }, false, "/r");
  assert.equal((await session.onTurnEnd("/r")).message, undefined, "later passes are silent again");
});

test("build errors are listed with file(line,col) and code", async () => {
  const broken = report({
    status: "build-failed",
    buildErrors: [{ file: "src/Cart.cs", line: 12, column: 5, code: "CS1002", message: "; expected" }],
  });
  assert.equal(
    failureMessage(broken, "src/Cart.cs"),
    "impact: the build failed after the edit to src/Cart.cs; affected tests did not run.\n- src/Cart.cs(12,5): CS1002 ; expected"
  );
  const { session } = harness([broken]);
  session.onToolResult("edit", { path: "src/Cart.cs" }, false, "/r");
  const out = await session.onTurnEnd("/r");
  assert.equal(out.failing, true);
  assert.match(out.message!, /CS1002/);
});

test("not verified never nags: one no-map note per session, timeouts and busy locks only in the footer", async () => {
  const noMap = report({ status: "not-verified", reason: "no-map", summary: undefined });
  const { session } = harness([
    noMap,
    noMap,
    report({ status: "not-verified", reason: "timeout", detail: "--timeout 180 s ran out" }),
    report({ status: "not-verified", reason: "lock-busy" }),
  ]);
  const turn = async () => {
    session.onToolResult("edit", { path: "src/A.cs" }, false, "/r");
    return session.onTurnEnd("/r");
  };
  const first = await turn();
  assert.equal(first.message, NO_MAP_NOTE);
  assert.equal(first.failing, false);
  assert.equal((await turn()).message, undefined, "the note is given once");
  const timeout = await turn();
  assert.equal(timeout.message, undefined);
  assert.equal(timeout.status, "impact: not verified (timeout)");
  assert.equal((await turn()).message, undefined);
});

test("no CLI: one user notice per session, no run, no model message", async () => {
  const { session, calls, setCli } = harness();
  setCli(false);
  session.onToolResult("edit", { path: "src/A.cs" }, false, "/r");
  const first = await session.onTurnEnd("/r");
  assert.match(first.notice!, /no `impact` CLI found/);
  assert.equal(first.message, undefined);
  session.onToolResult("edit", { path: "src/A.cs" }, false, "/r");
  const second = await session.onTurnEnd("/r");
  assert.equal(second.notice, undefined);
  assert.equal(calls.length, 0);
  assert.match((await session.runExplicit("/r", [], "/r")).text, /no `impact` CLI found/);
});

test("a cancelled run keeps its files for the next turn end", async () => {
  const { session, calls } = harness([report({ status: "not-verified", reason: "aborted" }), report({ status: "passed" })]);
  session.onToolResult("edit", { path: "src/A.cs" }, false, "/r");
  const out = await session.onTurnEnd("/r");
  assert.equal(out.status, "impact: cancelled");
  assert.ok(session.hasPending());
  session.onToolResult("edit", { path: "src/B.cs" }, false, "/r");
  await session.onTurnEnd("/r");
  assert.deepEqual(calls[1].files, [path.resolve("/r/src/A.cs"), path.resolve("/r/src/B.cs")]);
});

test("runs for one repository never overlap, across turn ends and on-demand runs", async () => {
  let active = 0;
  let maxActive = 0;
  const order: string[] = [];
  const session = new PiImpactSession({
    resolveCli: () => CLI,
    env: {},
    repoRootOf: () => "/r",
    isDotnet: () => true,
    runFor: () => async (files, opts) => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`start ${opts.buildMap ? "explicit" : "edit"}`);
      await new Promise((r) => setTimeout(r, 30));
      active--;
      order.push("end");
      return report({ status: opts.buildMap ? "passed" : "nothing-affected" });
    },
  });
  session.onToolResult("edit", { path: "/r/A.cs" }, false, "/r");
  const results = await Promise.all([session.runExplicit("/r", [], "/r"), session.onTurnEnd("/r"), session.runExplicit("/r", ["/r/A.cs"], "/r")]);
  assert.equal(maxActive, 1);
  assert.deepEqual(order, ["start explicit", "end", "start edit", "end", "start explicit", "end"]);
  assert.equal(results[0].text, "impact: 3 affected test(s) passed.");
  assert.equal(results[2].text, "impact: 3 affected test(s) passed for A.cs.");
});

test("on-demand runs may build the map, take the longer budget and always answer", async () => {
  const { session, calls } = harness([
    report({ status: "passed", autoMap: { action: "built" } } as Partial<HookRunReport>),
    report({ status: "not-verified", reason: "timeout", detail: "ran out" }),
    FAILED,
  ]);
  assert.equal((await session.runExplicit("/r", [], "/r")).text, "impact: 3 affected test(s) passed (impact map built first).");
  assert.equal(calls[0].opts.buildMap, true);
  assert.equal(calls[0].opts.timeoutS, 900);
  assert.match((await session.runExplicit("/r", [], "/r")).text, /^impact: not verified \(timeout: ran out\); no tests ran\. Retry/);
  assert.match((await session.runExplicit("/r", ["/r/src/Cart.cs"], "/r")).text, /^impact: 1 of 3 affected test\(s\) failed after the edit to src\/Cart\.cs\./);
  assert.match(explicitRunText(FAILED, ""), /^impact: 1 of 3 affected test\(s\) failed\.\n/);
  assert.equal(
    explicitRunText(report({ status: "build-failed", detail: "boom" }), ""),
    "impact: the build failed; affected tests did not run.\nboom"
  );
  assert.equal(explicitRunText(report({ status: "nothing-affected" }), ""), "impact: no test is affected by the changes.");
  assert.equal(filesLabel(["/r/a.cs", "/r/b.cs"], "/r"), "2 files (a.cs, b.cs)");
  assert.equal(filesLabel(["/x/a.cs"], "/r"), path.resolve("/x/a.cs"));
});

test("state survives a restart: failing repos and the no-map note come back from the session branch", async () => {
  const first = harness([FAILED, report({ status: "not-verified", reason: "no-map" })]);
  first.session.onToolResult("edit", { path: "src/Cart.cs" }, false, "/r");
  await first.session.onTurnEnd("/r");
  first.session.onToolResult("edit", { path: "/other/A.cs" }, false, "/r");
  await first.session.onTurnEnd("/r");
  const state = first.session.snapshot();
  assert.deepEqual(state, { failing: ["/r"], noMapNoted: true });
  const entries = [
    { type: "custom_message", customType: "impact", content: "old", display: true, details: { state: { failing: [], noMapNoted: false } } },
    { type: "custom_message", customType: "impact", content: "x", display: true, details: { state } },
    { type: "custom_message", customType: "someone-else", content: "y", display: true, details: { state: { failing: [] } } },
    { type: "message" },
  ];
  assert.deepEqual(stateFromEntries(entries, "impact"), state);
  assert.equal(stateFromEntries([], "impact"), undefined);
  const resumed = harness([report({ status: "passed" }), report({ status: "not-verified", reason: "no-map" })]);
  resumed.session.restore(stateFromEntries(entries, "impact"));
  resumed.session.restore("garbage");
  resumed.session.onToolResult("edit", { path: "src/Cart.cs" }, false, "/r");
  assert.match((await resumed.session.onTurnEnd("/r")).message!, /pass again/);
  resumed.session.onToolResult("edit", { path: "/other/A.cs" }, false, "/r");
  assert.equal((await resumed.session.onTurnEnd("/r")).message, undefined, "no-map note not repeated after resume");
});

test("IMPACT_PI_TIMEOUT sets the per-edit budget", async () => {
  const calls: number[] = [];
  const session = new PiImpactSession({
    resolveCli: () => CLI,
    env: { IMPACT_PI_TIMEOUT: "45" },
    repoRootOf: () => "/r",
    isDotnet: () => true,
    runFor: () => async (_f, opts) => {
      calls.push(opts.timeoutS);
      return report({ status: "passed" });
    },
  });
  session.onToolResult("edit", { path: "/r/A.cs" }, false, "/r");
  await session.onTurnEnd("/r");
  assert.deepEqual(calls, [45]);
});

// ---------------------------------------------------------------------------
// the extension entry against a fake pi API
// ---------------------------------------------------------------------------

type Handler = (event: unknown, ctx: unknown) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const tools: Array<{ name: string; execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }> }> }> = [];
  const sent: Array<{ content: string }> = [];
  const api = {
    on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
    registerCommand: (name: string, o: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, o),
    registerTool: (t: (typeof tools)[number]) => tools.push(t),
    sendMessage: (m: { content: string }) => sent.push(m),
  };
  const emit = async (name: string, event: unknown, ctx: unknown) => {
    let last: unknown;
    for (const h of handlers.get(name) ?? []) last = await h(event, ctx);
    return last;
  };
  return { api, handlers, commands, tools, sent, emit };
}

function ctxFor(cwd: string) {
  const statuses: Array<string | undefined> = [];
  const notices: string[] = [];
  return {
    statuses,
    notices,
    ctx: { cwd, hasUI: true, ui: { setStatus: (_k: string, t: string | undefined) => statuses.push(t), notify: (m: string) => notices.push(m) } },
  };
}

function scratchRepo(withProject: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "impact-pi-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "A.cs"), "class A {}\n");
  if (withProject) fs.writeFileSync(path.join(root, "src", "Lib.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return root;
}

test("IMPACT_PI=0 registers nothing", () => {
  const pi = fakePi();
  const saved = process.env.IMPACT_PI;
  process.env.IMPACT_PI = "0";
  try {
    impactPiExtension(pi.api as never);
  } finally {
    if (saved === undefined) delete process.env.IMPACT_PI;
    else process.env.IMPACT_PI = saved;
  }
  assert.equal(pi.handlers.size, 0);
  assert.equal(pi.commands.size, 0);
});

test("the extension entry: the tool only in .NET repos, a C# edit outside a project runs nothing", async () => {
  const plain = scratchRepo(false);
  try {
    const pi = fakePi();
    impactPiExtension(pi.api as never);
    assert.ok(pi.commands.has("impact"));
    const { ctx, statuses } = ctxFor(plain);
    await pi.emit("session_start", { reason: "startup" }, ctx);
    assert.equal(pi.tools.length, 0, "no .sln/.csproj: no tool, no prompt tokens");
    await pi.emit("tool_result", { toolName: "edit", input: { path: "src/A.cs" }, isError: false }, ctx);
    assert.equal(await pi.emit("turn_end", { outcome: "completed", entries: [] }, ctx), undefined);
    assert.deepEqual(statuses, [], "nothing ran");
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

test("the extension entry with the real CLI: no impact map gives the one-time note as a custom message", { timeout: 120_000 }, async () => {
  const root = scratchRepo(true);
  try {
    const pi = fakePi();
    impactPiExtension(pi.api as never);
    const { ctx, statuses } = ctxFor(root);
    await pi.emit("session_start", { reason: "startup" }, ctx);
    assert.deepEqual(pi.tools.map((t) => t.name), ["impact_run"]);
    const prior = { type: "custom", customType: "other-ext" };
    await pi.emit("tool_result", { toolName: "edit", input: { path: "src/A.cs" }, isError: false }, ctx);
    assert.equal(await pi.emit("turn_end", { outcome: "aborted", entries: [] }, ctx), undefined, "aborted turn: no run yet");
    const res = (await pi.emit("turn_end", { outcome: "completed", entries: [prior] }, ctx)) as { entries: unknown[]; continue?: boolean };
    assert.deepEqual(res.entries, [
      prior,
      { type: "custom_message", customType: "impact", content: NO_MAP_NOTE, display: true, details: { state: { failing: [], noMapNoted: true } } },
    ]);
    assert.equal(res.continue, undefined, "a note does not force a request");
    assert.deepEqual(statuses, ["impact: running affected tests…", "impact: not verified (no-map)"]);
    await pi.emit("tool_result", { toolName: "write", input: { path: "src/A.cs" }, isError: false }, ctx);
    assert.equal(await pi.emit("turn_end", { outcome: "completed", entries: [] }, ctx), undefined, "the note is not repeated");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

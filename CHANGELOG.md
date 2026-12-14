# Changelog

## Unreleased

- A `not-verified`/`no-results` report now ends its `detail` with the last lines the test runner printed (a filter that matched nothing, a test host that failed to start), so the cause can be read from the report.

## 0.6.3

- The Claude Code hook (`impact hook claude-code`) and the pi extension now also run the affected tests after an edit to a `.razor`, `.cshtml`, `.resx`, `.config`, `.json` or `.xml` file inside a .NET project, the file kinds `impact run` already handled with a project-level fallback; before, such edits ran no tests at all. Files of these kinds outside every project, under `bin/`, `obj/`, `node_modules/` or a dot directory (`.claude/`, `.vscode/`, ...), and JavaScript toolchain files (`package.json`, `tsconfig.json`, ...) start no run, so they produce no message, including in a checkout without an impact map. The generated lint-staged and pre-commit.com filters (`impact init`) are unchanged.
- The VS Code extension now decides which saved or changed files run tests with the same code as the Claude Code hook and the pi extension. Saving, or changing on disk outside the editor, a `.csproj`, `.props`, `.targets`, `.sln`, `.slnx`, `.resx`, `.config`, `.json` or `.xml` file now runs the affected tests like a `.cs`, `.razor` or `.cshtml` file already did, under the same rules: content files only inside a .NET project, nothing under `bin/`, `obj/`, `node_modules/`, `.git/`, `packages/` or `.vs/`, no content in dot directories, no JavaScript toolchain json. Changes made while VS Code was closed that no save would run for (`.txt`, `.md`, `.sql`, `.yaml` files in a project) no longer start a run at startup.
- The Claude Code hook no longer runs for a C#, MSBuild or solution file outside every git repository or outside every .NET project and solution (it used to start a run that reported not verified or nothing affected); the pi extension already skipped those. Files under `packages/` or `.vs/` no longer start a run from either.
- pi extension: the no-map note now says "edits are not being tested" instead of "C# edits are not being tested".
- An edit to a shared MSBuild input outside every project directory, such as a `Directory.Build.props` next to the solution, no longer comes back as "nothing affected" without building anything. `Directory.Build.props`, `Directory.Build.targets`, `Directory.Build.rsp`, `Directory.Packages.props`, `global.json`, `nuget.config`, `.editorconfig` and `.globalconfig` apply to every project at or below their directory; any other `.props`/`.targets` outside every project applies to all projects; a file a project imports by a relative path applies to that project. Those projects are rebuilt, and the test projects that depend on them run in full (`fallbackProjects`; `detail` names the file). The freshness stamps behind the minimal build, discovery cache, warm start and startup change check now include these files, so a run started for another edit rebuilds against them too instead of reusing binaries built without them. When a project's restore inputs changed (a `Directory.Packages.props` version bump, a `PackageReference` in a csproj, `nuget.config`, `global.json`), its minimal build restores first; before, the build ran with `-restore:false` and compiled and tested against the previously restored package version. The first minimal build after this update restores each project once. The Claude Code hook, the pi extension and the VS Code extension now also start a run for these build settings files, including a `global.json`, `nuget.config` or `.editorconfig` above the solution, when a .NET project or solution sits at or below them.
- pi extension: the notice for a missing `impact` CLI now says "edits are not being tested" instead of "C# edits are not being tested".
- A changed data file no longer comes back as "nothing affected" (exit 0) because of its extension. Any file in a project's directory, whatever its extension (a `.txt`, `.pdf`, `.csv`, `.png` a test reads from its output or from the source tree), now runs every test project that is or references that project, in full, after rebuilding them so their output copies are current. Before, only `.razor`, `.cshtml`, `.resx`, `.config`, `.json` and `.xml` files did, and other data files were also left out of the freshness stamps, so a run started for another edit could test against a stale output copy.
- A file a project takes in through an item from outside its own directory (`<None Include="..\OtherTests\Data\**" CopyToOutputDirectory="..."/>`, `<Content Include="..\shared\x.json" Link="x.json"/>`) now also runs that project's tests and rebuilds it so its output copy is refreshed; before, only the tests of the project whose directory held the file ran, and a file outside every project ran nothing, so a run could report `passed` while the linking project's tests failed. Item patterns are read statically from the csproj and the MSBuild files it imports, including globs, `Exclude`, a later `Remove`, `$(MSBuildThisFileDirectory)`, `$(MSBuildProjectDirectory)`, `$(SolutionDir)` and properties those files define; conditions count as true, and a pattern built from a property impact cannot resolve may match any file (it over-selects instead of missing a test). `detail` names the files that made whole projects run and the test projects each one ran.
- Not inputs, unless a project's item names them: files under `bin/`, `obj/`, `node_modules/`, `packages/`, `.vs/`, `.git/` (never), documentation (`README`, `LICENSE`, `CHANGELOG`, `CONTRIBUTING`, ...) at a project or repository root (deeper down, say in a `Fixtures` folder, such names are data), dot files other than the build settings files (`.gitignore`, `.gitattributes`, ...), editor swap and backup files, files in dot directories, and JavaScript toolchain json. A `README.md` a project copies to its output (`<None Update="README.md" CopyToOutputDirectory="..."/>`) counts. The Claude Code hook, the pi extension, the VS Code extension's saves, file watcher and startup check, the runner's fallback and the freshness stamps use this one rule; the hooks and the editor learn about linked files from an index each run writes to the cache (`item-index.json`), or from a scan of the project files when there is none yet. Changes made while VS Code was closed to data files in a project (`.txt`, `.sql`, ...) start a run at startup again.
- `impact run` no longer reports `passed` for a run that selected tests but got no results for them. A hung test used to be killed by the 10-minute test-run timeout, `dotnet test` exited 0 without writing results, and the run came back `passed` with 0/0/0 even under `--strict`. Now a test invocation that outlives the test-run timeout is killed with its test host (no orphaned testhost) and the run is `not-verified`/`timeout` with a `detail` naming the limit; a selected class with no result, or a test process that exits 0 without reporting, makes it `not-verified`/`no-results` (new reason); failures that did come back still make it `failed`. This holds in process, through `impact serve` (vstest and Testing.Platform sessions, which no longer re-run a timed-out invocation through `dotnet test`), for whole-project runs, and in the Claude Code hook and pi extension. The VS Code extension marks selected classes without results as errored instead of replaying an earlier pass for them. `IMPACT_TEST_TIMEOUT` (seconds, default 600) sets the test-run timeout.
- File capture: a changed data file now runs only the test classes seen opening it, instead of every test project that includes it in full. Ordinary test runs (CLI, `impact serve`, the Claude Code hook, the pi extension and the VS Code extension; VSTest and Microsoft.Testing.Platform) load a startup hook into the test processes that records, per test class, the files and folders under the repository it opens, for xUnit v2, xUnit v3, NUnit and MSTest, including class fixtures, `OneTimeSetUp`, `ClassInitialize` and data sources (MemberData, TestCaseSource, DynamicData), output copies and linked files mapped back to their source. A project narrows only when every one of its classes has been observed since the code its tests run last changed, the file was seen read by one of its classes and never outside a class or through a process-wide cache (a static constructor or `Lazy<T>` of another type), and the file is not new; a new file narrows only to the classes that list its folder. Anything else, including an unsupported runtime, OS or framework, runs the whole project as before, with the reason. The JSON report has a new optional `dataFiles` field (narrowed classes per project, or why a project ran in full); `detail` carries one short clause. `impact build-map --capture` observes every project that is not yet complete; `impact doctor` shows the capture status per test project. On by default; `dotnetImpact.fileCapture` or `IMPACT_FILE_CAPTURE=0` turns it off. Uses Harmony (MIT; 2.4.3 on .NET 8-10, 3.0.0-rc.11 on .NET 11), loaded into a private load context only while capture is on; folder listings are not captured on Windows. See docs/file-capture.md.
- A data-file change now restarts the warm test hosts (editor and `impact serve` sessions) of the test projects it runs and never takes the hot-patch path: a value a test cached from the file in static state (a `Lazy<T>`, a static field) during an earlier run used to keep serving the old content, so the run could pass against a file that had changed.
- A whole-project run of an NUnit test project on Microsoft.Testing.Platform through a warm session (the editor, `impact serve`) no longer reports `passed` with no results: NUnit's server-mode results name no class, so the run now goes through the app's console path, whose exit code reports the failure. Before, such a run reported a pass even with failing tests.
- The impact map now lists NUnit test classes whose tests use only `[TestCaseSource]`; they were missing, so a change to their code ran nothing on Testing Platform projects.

## 0.6.2

- pi extension: a `/impact` or `impact_run` over the whole working tree no longer ends its failure message with "after the edit to ."; it reads "1 of 3 affected test(s) failed."

## 0.6.1

- No functional changes. The npm package `dotnet-impact` is now published from the release workflow through npm trusted publishing (OIDC), with no stored token.

## 0.6.0

- `impact --version` (also `-v`, `version`) prints the package version, and `impact --help` prints usage and exits 0.
- `impact run` builds the impact map itself when the checkout has none (a
  fresh clone or a new git worktree), seeding it from another checkout of
  the same repository when possible, and then returns a real `passed`,
  `failed` or `build-failed` instead of `not-verified`/`no-map`. The map
  build happens once, under the shadow lock (a concurrent run waits for it
  with `--wait-lock` and reuses the map), reports its progress on stderr,
  counts against `--timeout` (a run cut off there is
  `not-verified`/`timeout`, and the next run continues from what finished),
  and also runs inside `impact serve`, whose map-build progress is relayed
  live. The JSON report of such a run has a new optional `autoMap` field
  (`action` `built` or `seeded`, `classes`, `durationMs`); `schema` stays 1.
  `--no-build-map` or `IMPACT_NO_AUTO_MAP=1` keeps the old answer. The
  hooks `impact init` generates (git hooks, lint-staged, pre-commit.com) and
  `impact hook claude-code` pass `--no-build-map`, so a commit or an edit
  never waits for a map build; re-run `impact init` to update existing hooks.
- `impact run --daemon` / `IMPACT_DAEMON=1` no longer start a daemon for a
  run that cannot use one (no impact map with the automatic map build off,
  nothing affected, no dotnet, no commits); such runs finish in-process and
  leave nothing idling.
- The extension drops its warm testhosts and hot-patch state before a test
  run when another process (`impact serve`, a CLI run, `build-map`) held
  the shadow worktree since its previous run, so that run builds instead of
  patching hosts that may be running replaced dlls.
- `impact doctor` reports the repository's `impact serve` daemon (pid,
  uptime, runs served, resident memory; `daemon` in `--format json`).
- The CLI is published to npm as `dotnet-impact` (`npm install -g
  dotnet-impact` puts `impact` and `dotnet-impact` on PATH; `npx
  dotnet-impact` works without installing), so agents, hooks and CI no
  longer need the extension or a checkout. The release workflow publishes
  it on version tags when an npm token or trusted publishing is configured.
- `impact init` sets a repository up for hooks and agents: `--git-hook
  pre-commit|pre-push`, `--lint-staged`, `--pre-commit-config`,
  `--claude-code` (a PostToolUse hook in `.claude/settings.json` plus a
  `CLAUDE.md` section), `--agents-md` and `--ci github`. It merges into
  existing files, is safe to re-run, shows a diff for every change and
  leaves files it cannot merge alone unless given `--force`; `--dry-run`
  writes nothing.
- `impact hook claude-code`: the Claude Code hook itself. It runs the tests
  affected by each edited C# or project file and reports failures and build
  errors back to the agent next to the edit. It uses the `impact serve`
  daemon by default (started on the first edit, about 0.9 GB resident until
  it idles out); `--no-daemon`, or `impact init --claude-code --no-daemon`,
  opts out.
- pi extension: the `dotnet-impact` npm package is also a pi package (`pi
  install npm:dotnet-impact`, or `impact init --pi` for the project's
  `.pi/settings.json`). After pi's `edit`/`write` tools change C# or
  project files it runs the affected tests once per assistant message
  (several edits, one run; never two runs on one repository at a time) and
  gives the model the failing tests or build errors; passes cost no tokens,
  a missing impact map is mentioned once per session. `/impact` and an
  `impact_run` tool run on demand. It uses a running `impact serve` daemon
  but starts one only with `IMPACT_DAEMON=1`; `IMPACT_PI=0` turns it off.
  See docs/agents.md.
- New guides: `docs/agents.md` and `docs/hooks.md`; `docs/ci.md` installs
  the CLI from npm.
- The VSIX no longer ships the benchmarks and docs (1.83 MB → 629 KB).
- `impact serve`: a per-repo daemon that keeps the extension's warm
  machinery (vstest/MTP test sessions, the hot-patch delta service) alive
  between CLI calls. While it runs, `impact run` hands the run to it and
  prints the same report and exit code it would have produced itself; a
  method-body edit then comes back in a few hundred milliseconds instead of
  a build plus `dotnet test`. `impact serve --detach` starts it in the
  background, `--status` shows its resident memory, `--stop` ends it, and it
  exits by itself after 15 idle minutes (`--idle-minutes`). Nothing starts a
  daemon unless asked: `impact serve`, or `impact run --daemon` /
  `IMPACT_DAEMON=1` to start one on demand. `--no-daemon` /
  `IMPACT_NO_DAEMON=1` bypass it. See docs/serve.md.
- CLI run reports list failures in a stable order, and failures from warm
  test sessions carry the message and stack trace separately, as `dotnet
  test` reports them (the stack trace also gives the Test Explorer a
  failure location for session runs now).
- CLI: `impact run` has an exit code for "not verified". 0 = verified pass or
  nothing affected, 1 = tests or build failed, 2 = usage, 3 = tests did not
  run (no map, shadow busy, timeout, no dotnet, no commits, a `--base` that
  can't be diffed, internal error), under the new `--strict` flag.
  **Changed:** `--ci` is now an alias of `--strict`, so a missing map or a
  busy shadow exits 3 instead of 1. Under `--strict` internal errors exit 3
  instead of 1. Without it nothing changes for hooks: a not-verified run
  warns and exits 0.
- CLI: `impact run --format json` prints one JSON report (status, counts,
  failing tests with file:line, build errors, the selection). The default
  text output now lists failing tests with file:line and is a single line on
  success. Progress goes to stderr.
- CLI: `--timeout <s>` aborts a run, kills its build/test processes and
  reports not verified; the command ends within 45 s of the timeout. A build
  cut off this way is redone from scratch by the next run (see the
  superseded-build fix below). A run handed to `impact serve` is cancelled
  there, where a build in flight finishes its current project first.
  `--wait-lock <s>` sets how long to wait for another impact process.
  SIGINT/SIGTERM kill the child processes and release the shadow lock.
- CLI: `impact doctor` shows why a run was not verified: map, base
  detection, lock holder, dotnet and session support. `IMPACT_DOTNET` sets
  the dotnet path.
- CLI fixes: in a shallow clone without the merge base, `--base` no longer
  quietly selects only uncommitted files (and passes). The run now reports
  not verified. `build-map` in a repository without commits says so. File
  arguments outside the repository are ignored. A git checkout killed
  mid-run no longer breaks the next run.
- The README's claim that the CLI default uses only the dirty tree was wrong:
  it uses the branch's committed changes since the auto-detected base plus
  the dirty tree. The CLI reference moved to `docs/cli.md`.
- A new checkout of a repository Impact already knows (a `git worktree`, as
  AI coding agents create one per task) no longer starts cold. Its cache is
  seeded from another checkout of the same repository: impact map rows that
  are provably valid for the new tree (rows reading a file that differs are
  widened to an over-approximation until the next map build), learned
  bindings, test lists of projects whose code is identical, and the
  reusable part of the shadow build outputs (NuGet assets, code generator
  outputs; never compiled first-party assemblies, never anything that
  embeds the other checkout's paths). Stamps, digests and hot-patch
  baselines are never shared. One output line says what was seeded. Turn it
  off with `dotnetImpact.cache.seedFromSiblings` /
  `dotnetImpact.cache.seedBuildOutputs` or `IMPACT_SEED=0` /
  `IMPACT_SEED_BUILD=0`. See docs/worktrees.md.
- The four helper programs are built once per helper version and shared by
  all repositories (`<cache root>/helpers/`), instead of once per repository
  cache. Concurrent first builds are serialized; a build is published by an
  atomic rename and never rewritten.
- The cache of a deleted checkout of the same repository (an agent's
  removed worktree) is removed, shadow worktree registration included, the
  next time a checkout of that repository opens, not at the next daily
  prune.
- Impact's own copy of rebuilt dependency outputs into test output folders
  replaces the destination file instead of writing into it, so it can never
  write through a hard link.
- Fix (stale green): a library rebuilt for one test project was copied only
  into the output dirs of the test projects in that run. Another test project
  sharing the library kept its older copy, and a later run of that project
  alone (an explicit run from the tree, or a save that selected only it)
  built nothing and ran the old library. Every run now checks that each test
  project it is about to run holds the current build of every project it
  references, a rebuilt library is copied to all test projects that share it,
  and their testhosts restart.
- Fix (stale green): a hot patch carried only the files the save named. A
  file that had changed on disk without reaching a run (its save's run was
  superseded by an explicit run, an external change with the watcher off or
  ignored) stayed out of the warm testhosts while tests kept passing on the
  old code. Impact now keeps its own record of what the binaries and the
  live hosts were made from; every file that differs joins the delta (or
  forces a build), and its tests are selected with the next save that runs
  tests of the same projects. A save run
  pushed aside by an explicit or coverage run is run afterwards instead of
  being dropped.
- Fix (stale green): with one testhost dead (killed, crashed) and others
  alive, a save was hot-patched into the survivors and the dead project's
  tests ran through `dotnet test --no-build`, on the dll from before the
  edit. A hot-patched run that would execute anywhere but in a patched host
  is now rebuilt and run again.
- Fix (stale green): a build superseded mid-compile (a newer save, a save
  preempting the startup warm-up) was killed, but the compile it had started
  finished on its own in the MSBuild/compiler server and wrote its assembly
  seconds later, from the sources as they were before the newer save. The
  next build found that output newer than the edited source, skipped the
  compile, and the tests ran the previous edit. A build in flight is now
  allowed to finish; the newer save waits for it (at most the rest of one
  project's build) instead of racing it. A build that is cut off anyway
  (the CLI's `--timeout` or a signal kills its process tree; the window
  closes mid-build) is marked, and the next build first waits until it can
  no longer be running (twice the longest build seen for those projects,
  at least 15 s and at most 3 min, counted from when it started) and then
  compiles those projects from scratch.
- Fix: an API change in a library that existing callers still compile
  against but no longer bind to (a public method gains a defaulted
  parameter) rebuilt only the library; the unchanged test projects failed
  with `MissingMethodException`, or, hot-patched, with "Attempted to invoke
  a deleted method implementation". A changed default value or constant
  stayed inlined in the callers at its old value. A project is now rebuilt
  when the API surface of a project it references (its reference assembly)
  is not the one it was last compiled against, and a library whose public
  signature changed is hot-patched only together with a dependent's code,
  never on its own.
- Fix: a build of one part of the solution reset the hot-patch state while
  testhosts outside that build still held earlier patches; the next patch for
  them was computed against a baseline they were not running
  (`BadImageFormatException` in the patched method, and a fix that stayed
  red). Ending a patch epoch now releases the testhosts that held its
  patches.
- Fix: a hot-patched edit in a test file failed with `FileNotFoundException:
  Could not load file or assembly 'X.dll'` when the library it calls was
  loaded in the same delta session.

## 0.5.0

- Faster startup when reopening a repo. Test projects whose sources changed
  since the last discovery are no longer rebuilt with a full `dotnet build`
  and listed with one `dotnet test --list-tests` process each: they get the
  same minimal rebuild a save uses (nothing at all when an earlier session
  already built them), and their tests are read from the built assemblies'
  metadata. The test framework's own listing then confirms in the
  background; a difference is logged, the framework's list wins, and that
  project skips the metadata shortcut from then on. Turn the shortcut off
  with `dotnetImpact.fastDiscovery`.
- The Test Explorer tree is updated in place instead of being cleared and
  rebuilt when discovery finishes; class and method locations are cached
  across sessions.
- The static impact map is not recomputed in a new session when nothing it
  is computed from changed, and a nested test class no longer makes every
  startup rebuild the map.
- The status bar names each startup stage, and the output channel gets a
  `startup:` line with the time each stage took.
- Fix: with .NET SDK 11 installed, the first test run hung forever. The
  vstest.console shipped in SDK 11 no longer has the test-session API the
  warm testhosts use, and the request was never answered. Impact now checks
  for that API, uses a bundled vstest (downloaded once from NuGet) when the
  SDK's lacks it, and every session start has a time limit.
- Fix (stale green): with two test projects sharing a library and only one
  holding a warm testhost, a breaking library edit was hot-patched into that
  host while the other project's host started later from the pre-edit dll
  and reported green. Every test project of a run now needs a current host
  before the fast path is taken; otherwise the save builds.
- The second save of a session no longer waits for the delta service's cold
  first compile: the service and the test session helper start alongside the
  first build, and the service warms up off the save path.
- Idle release: after `dotnetImpact.idleReleaseMinutes` (default 30, `0` =
  never) without a run, the warm test processes and the delta service are
  stopped and their memory freed. The next save starts cold.
- `dotnetImpact.warmStart` (off by default) starts testhosts and loads
  hot-patch baselines right after startup, capped by `warmStartMaxHosts`
  (default 2). `dotnetImpact.reusePreviousBuild` (off by default) hot-patches
  the first save onto the previous session's build when it provably matches.
- The cache in `~/.impact` cleans itself up: a daily background pass removes
  caches whose repository is gone, the rebuildable parts of caches unused
  for 30 days, and least-recently-used caches beyond a 20 GB budget (never
  one used in the last 7 days, never the open repository). New commands
  `Impact: Clear cache for this repository` and `Impact: Show cache usage`,
  and `impact cache status|prune|clear` in the CLI. See `docs/cache.md`.
- Tests no longer leave cache directories in `~/.impact`; CI pins .NET SDK
  10, also runs the bench smoke under SDK 11, and fails when a warm reopen
  starts a build or a second save misses the fast path.

## 0.4.9

- Live testing has its own **eye** in the Testing toolbar, and it reads the
  obvious way: **open eye = live** (saves run affected tests), **crossed
  eye = paused**. Pausing cancels the in-flight run immediately; resuming
  runs whatever changed while paused (the cancelled run's files included).
  Every window starts live. VS Code's built-in continuous-run eye is no
  longer used — it draws an open eye while off and a crossed eye while on,
  with fixed tooltips, and an extension cannot change either — so the
  profile no longer advertises continuous run. `Impact: Toggle live
  testing` (command id `dotnetImpact.toggleLiveTesting`, formerly
  `toggleAutoRun`) plus `Pause`/`Resume` commands mirror the eye.
- The `dotnetImpact.autoRunOnSave` setting is gone: the eye is the single
  save→run switch. External changes (git checkout/pull) follow it too:
  they run while live and wait for resume while paused.
- Fix: a run cancelled by a pause (or a newer save) no longer re-baselines
  the startup digest, so edits paused away and then closed on still run at
  the next startup. The Testing view's cancel button now aborts an explicit
  run.
- Fix: the "recovering shadow after the previous failed/aborted run" line
  is gone. A cancelled run needs no recovery: the next `prepare()` always
  re-mirrors sources, msbuild self-heals a half-built obj, and an aborted
  build already resets the hot-patch epoch.
- Fix: the hot-patch push protocol distinguishes "assembly not part of this
  host" (status 2, a skip) from a genuine apply failure (0). In a repo with
  several test projects each testhost has only its own reference closure,
  so the old binary protocol made every other host "reject" a delta and
  forced the build path for nearly every save. A referenced assembly the
  host has not loaded yet is loaded on demand and patched rather than
  skipped, so a host can never pick up the stale on-disk dll later.
- Status bar: back to the beaker; clicking it shows the Impact output.
- Tests: the eye's pause/resume/pending semantics and the 3-state push
  protocol are unit-tested.

## 0.4.8

- Fix: content files (xml fixtures and other non-code files under
  `CopyToOutputDirectory`) now invalidate the project freshness stamp
  exactly like code edits (#43). A fixture edit used to leave the stamp
  unchanged, so the minimal build skipped the test project's rebuild and
  the build output kept the stale fixture — impact reported false
  failures while a direct `dotnet test` in the working tree passed, and a
  new untracked fixture never reached the build output at all. The stamp
  (and the startup change digest) now cover the common fixture/content
  extensions: xml, xsl, xsd, txt, sql, tsql, csv, md, html, htm, yml,
  yaml.
- Tests: unit coverage for content-file stamping (edit/add/delete,
  extension matrix, transitive stamp, bin/obj exclusion, startup digest)
  plus an e2e regression driving the real build path with the issue's
  exact repro (modified tracked fixture + new untracked fixture +
  dependency edit).

## 0.4.7

- Performance: `buildMap` no longer pays the static-map rebuild cost when
  nothing changed — a source-stamp shadow skips no-op solution builds (H1)
  and skips static-map recomputation when the shadow is unchanged (H1b).
- Performance: a resident incremental static-map helper (H12) now maintains
  the map incrementally; the spawn is deferred until after the first one-shot
  so cold start is unaffected.
- Bench: new performance bench harness for large-repo tuning; the
  `dirty_leaf` op now uses the realistic per-save flow (resync before
  buildMap).
- Tests: ~215 new edge-case and unit tests across runner-core, staticmap,
  hotpatch, coverage, sessions/MTP parse, self-tuning store, worktree, and
  cli/lock/discovery areas; fixed 7 staticmap-csharp-gaps tests broken under
  dotnet 10.

## 0.4.6

- Keep minor edits on the hot-patch path after background map refresh: the
  classic coverage collector now instruments disposable output copies instead
  of DLLs memory-mapped by foreground test hosts. This also isolates the
  active-learning pass when warm coverage is unavailable.

## 0.4.5

- The static map now records, per test class, the source files of directly
  referenced interfaces and abstract classes (first step of the self-tuning
  map, #31): this is the attribution surface for dynamic edges that static
  analysis cannot see (DI bindings, reflection), and the helper's type index
  lets the extension resolve type names found in DI registration calls back
  to files. No behavior change yet — the data is collected, not consumed.
- Every coverage refresh now mines the gap between measured and static
  coverage (the Δ): each file a run executes that the static closure missed
  is attributed to the abstractions the class references, and the resulting
  binding edges (e.g. `IService.cs ⇒ ServiceImpl.cs`) are recorded in a
  per-repo store with confirmation/contradiction evidence. The store is
  collected, not yet consumed — selection changes land with the query-time
  application.
- Selection now applies the learned binding edges: editing a file that a
  binding points at selects every unmeasured test class that references the
  binding's abstraction — the transfer effect the per-class hybrid could not
  produce (a DI implementation edit now runs tests that were never
  coverage-measured). Measured rows stay ground truth and are never
  extended. `dotnetImpact.learnedBindings` (default on) turns the tier off;
  the CLI gets it for free since selection is shared.
- Fallback suppression is earned, not assumed. A "covered" file (one that
  stops triggering project-level fallback) is the ONE place a learned edge
  can reduce selection, so the rule is: a mined edge — which credits every
  abstraction the class references and may land on the wrong one — selects
  classes from the first confirmation but covers its target only from the
  SECOND (`MINED_CONFIRM_TO_COVER`); a parsed registration seed names its
  types precisely and covers immediately. In practice this is invisible in
  the common case (the evidence class's measured row still names the target
  file, so the fallback never triggers at all); it bites only when the
  target leaves every row — e.g. right after a refactor re-measured the
  evidence class — and then the pre-#31 fallback (whole project) still runs
  until the second confirmation. No under-selection is possible at any
  stage.
- Map builds now also SEED bindings from statically-visible DI
  registrations in source (`AddScoped<IService, ServiceImpl>()` and the
  `TryAdd*`/`AddSingleton`/`AddTransient`/Autofac `RegisterType` family,
  plus the `AddScoped<I>(new Impl())` form), resolved against the static
  map's type index — the transfer effect works on a fresh repo with zero
  test runs. Mined evidence wins over seeds; ambiguous or unresolvable type
  names yield no edge. Factory-lambda and convention-based registrations
  remain mining's job.
- Idle refresh passes now actively learn: when the queued refreshes are
  drained, the pass samples the unmeasured classes whose measurements would
  teach the most — unmeasured classes that reference abstractions with no
  binding AND no measured reference, scored by how many unmeasured classes
  share each abstraction (measuring one resolves it for all of them),
  budget 20 per drain (`Runner.learningBudget`), deterministic order. The
  samples flow through the existing low-priority warm pipeline and a
  foreground run still preempts them; sampling stops once every abstraction
  is resolved, and it honors the `dotnetImpact.learnedBindings` switch.
- Map builds now maintain the store: edges unseen for 30 days decay out,
  and edges whose abstraction or target file no longer exists in the tree
  are pruned (dead paths from refactors). `impact status` reports the store
  size with a mined/parsed breakdown when non-empty. Edges are evidence, not
  facts: the mining baseline is the PREVIOUS row of any source (static on
  first measurement, the previous coverage row on re-measurements), so a
  changed world both contradicts stale edges (target no longer hit) and
  attributes freshly-appearing files to new ones in the same measurements;
  `contradicts >= 4 && contradicts > 2*confirms` drops an edge and reverts
  selection — pinned by an e2e that flips the fixture's convention-based
  registration to a second implementation and watches the learned edge die
  and the fallback return while the new reality is learned.
- `Runner.resyncShadow()` re-mirrors the real repo's uncommitted state into
  the shadow worktree (used by the contradiction e2e after an out-of-band
  edit; the watch path will use it too).

## 0.4.2

- Changes made while VS Code was closed are now detected at startup (#33):
  Impact records a digest of the source tree and, on activation, re-walks
  and diffs it — edits, additions and deletions that landed from another
  editor, a `git pull`, or a branch switch trigger the affected tests and
  their rebuild, instead of the tree sitting on the previous session's
  verdicts until the next save. A cold cache records a baseline rather
  than treating everything as changed, edits already tested in a session
  don't re-fire at the next startup, and `dotnetImpact.watchExternalChanges`
  (which governs the same "changes Impact didn't cause" story in-session)
  turns it off.

## 0.4.1

- Fixed the class icon staying green when a failed build skipped its tests:
  the explorer's class rollup treated "no failures" as passed, so an
  all-skipped class got an explicit green check painted over its grey
  method rows. The rollup now distinguishes skipped from passed — a class
  whose every method skipped shows grey, one where anything really ran
  and nothing failed shows green, and any real failure stays red.

## 0.4.0

- Compile errors now surface as red squigglies in the editor — no C# Dev
  Kit needed. Every failed build's msbuild output is parsed into VS Code
  diagnostics with exact spans (previously that output was silently
  discarded on the minimal-build path), and on the hot-patch fast path the
  resident Roslyn session returns structured diagnostics with a refused
  save, so squigglies land in ~100ms without waiting for a build. Rude
  edits (valid C# the runtime can't hot-patch) never squiggle. Diagnostics
  clear per project on its next clean build or clean delta emit, so they
  can't go stale — and warnings survive a green build (a clean compile's
  output is parsed too, not discarded). `dotnetImpact.surfaceBuildWarnings`
  defaults to `auto`: warnings squiggle only when the C# extension isn't
  installed, since its language server already shows them live and doubling
  up would duplicate markers (`on`/`off` override). The status bar
  now says `✗ build failed (N errors)` instead of the misleading
  `✗ 0 failing` when a run dies in the compiler.

- Tests no longer run against stale binaries after a failed build: a test
  project whose build (or a dependency's) fails has its affected tests
  reported as skipped ("build failed") — grey in the explorer, never a
  stale green — while unrelated projects that still build keep running
  for real. Failure-first ordering ignores the skips, and coverage runs
  skip the same way so stale hits can't poison the map.

- Failed tests now carry an inline annotation at the failing assert line:
  the TRX stack trace is resolved to the first frame inside the repo
  (shadow-worktree paths mapped back to the workspace) and attached as the
  test message's location.

## 0.3.0

- Solution-wide Edit and Continue (#22): all loaded projects now share one
  Roslyn workspace with metadata references rewired into project
  references, so a single save that spans projects — a signature change in
  a library plus its call-site fixes — hot-patches every touched module in
  one emit instead of falling to the build path. The API-surface guard
  relaxes only for projects whose transitive dependents are all loaded in
  the session (computed from the project graph); anything less refuses
  exactly as before. Mid-epoch reloads are refused (a restarted session
  would re-baseline from disk behind the hosts' committed generation) and
  the delta reply is now uniformly `updates[]`, one entry per module.

- Microsoft Testing Platform support (#23): MTP-native test projects
  (xunit v3 with `UseMicrosoftTestingPlatformRunner`, and MSTest 4+) get
  their own warm server-mode sessions with hot patching, per-test
  attribution, and coverage — full parity with the VSTest path. Benchmarked
  on the same xunit v3 suite, MTP-native warm saves land in ~200ms vs
  ~1.3s through the VSTest adapter; xunit v3's VSTest adapter runs test
  code in an unhooked child process and can never take a hot patch, so
  MTP is the recommended shape for xunit v3 projects. MSTest 3.x runs
  under MTP with run-level results (per-test attribution needs 4+).
  Projects without a warm session fall back to `dotnet test` execution
  with the fast path off.

- CI integration (#24): `impact run --ci` makes a pipeline fail (exit 1)
  where hook safety would soft-skip — a cold map or a held shadow lock —
  so a PR job can never green-light untested code; local hook behavior is
  unchanged. `impact affected --format json` emits a machine-readable
  selection (`mapReady`, `classes`, `projects`, `changedFiles`) for
  workflow branching, and `impact build-map --if-missing` is the cached-CI
  no-op warmer. `docs/ci.md` carries a complete GitHub Actions recipe
  (map cached across runs, affected-only PR builds, full-suite fallback).

- Fixed a silent-green in repos without a `.gitignore` (#28): untracked
  `bin`/`obj` output mirrored into the shadow worktree could get picked up
  as the hot-patch baseline, whose PDB matched no source document — the
  save then "passed" without any code applied. Build-output directories
  are never mirrored now, and the delta service refuses any baseline
  whose PDB documents match nothing in the loaded compilation.

- Fixed NUnit and MSTest test discovery returning empty when the adapter
  lists bare display names: fully qualified names are now recovered via
  `vstest --ListFullyQualifiedTests`, restoring class-level selection for
  both frameworks. Also fixed `--parallel` silently accepting non-numeric
  values.

## 0.2.10

- Affected runs now also trigger on external file changes (#10): `git
  checkout` / `pull` / `revert`, scripts, or another editor writing source
  files fires the same affected-test pipeline as an editor save. A file
  with unsaved editor changes is left alone (the explicit save stays its
  trigger); a save's own watcher echo never double-triggers; and batchy git
  operations collect under a longer rolling debounce
  (`dotnetImpact.externalDebounceMs`, default 1s) so a pull touching
  hundreds of files becomes one run — which for large sets naturally
  approaches a full run via the map's fallback machinery. Git-driven
  structural changes usually land on the minimal-rebuild path (seconds),
  not the hot-patch loop. `dotnetImpact.watchExternalChanges` (default on)
  turns it off.

## 0.2.9

- Live map refresh is ~3x faster per class (#3): coverage is now collected
  through a resident `dotnet-coverage` server session with statically
  instrumented copies of the built test outputs running on a dedicated warm
  testhost fleet — measured ~0.5s per class against ~1.7s for the classic
  `dotnet test --collect` spin-up. The instrumented copies never share
  hosts with the hot-patch fast path (rewritten IL can't take EnC deltas),
  are re-mirrored automatically after every rebuild, and any failure at any
  stage (tool unavailable, instrument/server/snapshot error) falls back to
  the classic per-class collector run. The `dotnet-coverage` tool installs
  itself on first use; `dotnetImpact.warmCoverageRefresh` turns the
  pipeline off.

## 0.2.8

- Hot-patch capability handshake (#11 P2): every testhost now reports its
  runtime's actual hot-reload capability set
  (`MetadataUpdater.GetCapabilities()`) when it registers, and delta
  generation is gated on the intersection across the live fleet instead of
  an assumed modern-CoreCLR list. Edits a runtime can't apply are refused
  up front with the engine's own ENC reason and fall to the build path,
  rather than emitting deltas that would die inside the host.

- Multi-file saves hot-patch as one unit (#11 P3): all changed files of a
  project now enter a single Edit-and-Continue emit, so interdependent
  edits — a method added in one file, called from another — patch together
  where per-file emission used to refuse them and rebuild.

- The extension now takes the cross-process shadow lock (#8) around its
  shadow-mutating phases (runs, coverage runs, discovery, map build and
  refresh), closing the race with CLI hook invocations (lint-staged,
  pre-commit). Waits are abortable — a newer save supersedes a run still
  queued on the lock — and background work skips rather than camps when a
  CLI process holds the shadow. The lock is re-entrant within a process,
  so the extension's own overlapping phases behave exactly as before.

## 0.2.7

- Fixed a save that could stay silently GREEN after a breaking edit. Any
  build that bypassed the baseline snapshot (test discovery's solution
  build, a manual `dotnet build`) rewrote the shadow dll+pdb while the fast
  path kept loading the previous complog; Roslyn's EnC engine then held
  every baseline document out-of-sync and answered each edit with "no
  changes to apply", which the runner treated as a benign no-op — saves
  reported `fastpath=hit ... 0 delta(s)` while warm testhosts kept running
  the pre-edit assembly. The delta service now verifies the complog's
  source checksums against the dll's PDB at load and refuses a mismatched
  pair ("baseline mismatch"), a "no changes" verdict carrying an ENC
  diagnostic is refused instead of swallowed, and no-op saves log the
  engine's reason. Refusals fall to the build path, which rebuilds and
  re-snapshots a coherent baseline. Regression-tested at both layers: the
  mismatched-pair refusal in the delta service, and the full README-gif
  scenario (real git repo, real builds, warm testhosts) asserting a
  breaking edit always turns the affected test red.

- New README demo GIFs, re-recorded with the mouse cursor parked out of the
  way of the edits.

## 0.2.6

- Fixed stale assemblies after an edit raced the shadow sync (#16): a save
  landing between the overlay sync and the incremental build's freshness-stamp
  read was recorded as built even though the compiled shadow source predated
  it. The project then looked up to date forever while dependents rebuilt
  against members its binary didn't have, surfacing as a misleading
  `MissingMethodException` deep in a dependent project's tests. Stamps (and
  discovery-cache rows) are now recorded only when every source file predates
  the sync; a raced edit costs a single extra project build on the next run
  instead of a stale-binary run.

## 0.2.5

- Fixed stale entries lingering in the Test Explorer after a test class was
  moved or deleted (most visible on Windows): moving a class into a subfolder
  kept its old namespace in the pane, because the freshness stamp saw an
  unchanged file count and mtime and skipped re-discovery, while the impact
  map kept resurrecting the dead class on every tree rebuild. The stamp now
  folds in a digest of project-relative paths, discovery prunes the map (and
  lastFailures) as it goes, and results for methods that no longer exist are
  dropped so replay stops reporting phantom outcomes. Pruning is guarded: a
  discovery that succeeds but lists nothing never wipes a project's rows.

## 0.2.4

- Fixed a race that could abort a full run with "file not found" (most likely
  on Windows): scanning for built test dlls while MSBuild was still replacing
  outputs threw when a dll vanished between the directory listing and its
  stat. A vanished file is now treated as absent, and a dependency copy that
  loses the same race is skipped with a log line instead of failing the run.

## 0.2.3

- Test Explorer no longer shows duplicate, empty project entries when the repo
  contains git worktrees (e.g. Claude Code's `.claude/worktrees/`) or nested
  clones — the project scan now stays out of directories that are their own
  git repository.
- Non-`.cs` saves after a rebuild no longer fail with "complog … being used by
  another process": snapshot evicts the warm EnC session holding the old
  baseline before rewriting it, so the fast path recovers instead of falling
  back to full builds forever.
- Static impact map: enum and const-only files now map to the tests that use
  them (name-graph union), with a god-type cap to keep hub types from pulling
  in everything.
- Session runner correctness: abandoned test-host starts are swept, helper
  logs are forwarded, and multi-TFM test projects run every framework's tests.

## 0.2.2

- Adding a new test method (`[Fact]`, `[Theory]`, NUnit, MSTest) now takes one
  clean rebuild so the test runner discovers it immediately — hot-patching a
  new test was invisible to discovery. Body edits, helper methods, and new
  `[InlineData]` cases stay on the ~50ms hot path.

## 0.2.1

- README: demo GIFs recorded from real sessions — save-to-red-to-green, and
  adding a brand-new method as a hot patch.

## 0.2.0

- Hot patching now runs on Roslyn's Edit-and-Continue engine (the one behind
  `dotnet watch` hot reload): added methods, fields, types, and lambda edits
  hot-patch into live test hosts — not just method bodies. Rude edits log
  their ENC diagnostic as the fallback reason.
- API-surface guard: a changed or removed public/internal signature always
  rebuilds, so dependent test assemblies can never stay green against an API
  that no longer compiles.

## 0.1.9

- Windows: the delta service no longer holds baseline dlls open (file-lock
  build failures), pre-build session release now sweeps every warm session,
  and MSBuild terminal-logger escape codes are kept out of captured output.

## 0.1.8

- Fixed a silent init crash on fresh installs that permanently disabled the
  fast path (every save paid a full build + cold test host).

## 0.1.7

- The timing line now says why the fast path was not attempted
  (`fastpath=off(...)`), and activation logs a hot-patch ready/unavailable
  verdict.

## 0.1.6

- Repaired the hot-patch fast path: no-op builds no longer poison the
  baseline, Windows no longer kills warm hosts before trying to patch,
  preloaded baselines survive, and a restarted test host can't silently run
  stale code. Every run logs `timing: fastpath=... build=... tests=...`.

## 0.1.5

- Running icons spin down to the method level; run-all spins exactly what it
  executes.

## 0.1.4

- Test Explorer pre-populates method items at discovery time — class
  dropdowns are filled on startup, no run needed.

## 0.1.1 – 0.1.3

- Coverage run profile (native VS Code coverage view).
- Non-default profile when C# Dev Kit is present (no double Run All).
- Subset runs settle the counter at all/all without flashing queued icons.

## 0.1.0

- First marketplace release: affected-test selection from an IL impact map,
  shadow-worktree builds, warm test sessions, hot-patched saves, CLI for
  pre-commit hooks and agents.

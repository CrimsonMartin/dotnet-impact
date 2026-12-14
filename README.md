# Impact

**Live unit testing for .NET in VS Code — free and open source.**

Save a file, see the affected tests go green (or red) in **~50 milliseconds**. No
build, no test-host startup, no running the whole suite. The closest thing to
this is Visual Studio's Live Unit Testing, which requires an Enterprise license
and doesn't exist for VS Code at all.

![Break a method, save, watch the affected test go red in under 100ms — fix it, save, green again.](docs/demo.gif)

## Why it's fast

Most "run tests on save" tools pay the full toll every time: MSBuild spin-up,
test-host spawn, suite discovery — seconds of ceremony before a single assert
runs. Impact removes the toll booths:

- **Hot patching** — your edit is compiled into an [Edit-and-Continue
  delta](https://learn.microsoft.com/visualstudio/debugger/hot-reload) (the same
  engine behind `dotnet watch` hot reload) and injected into already-running
  test hosts. Method bodies, new methods, new fields, new types, lambdas — no
  build at all.
- **Warm test sessions** — pre-warmed testhosts stay alive between runs, so
  even when a real build is needed, running the tests costs milliseconds of
  dispatch instead of seconds of startup.
- **Affected-test selection** — an IL-based impact map (refined by measured
  coverage as tests run) knows which test classes can reach the file you
  changed, so only those run.
- **Shadow worktree** — everything happens in a background `git worktree`
  mirror of your repo, so background builds never fight your editor over
  `bin`/`obj`.

Adding a **brand-new method** and calling it is still a hot patch — the test
goes red in 48ms because the method you just wrote is already running inside
the warm test host:

![Add a new method and call it — the affected test runs the new code in 48ms, no build.](docs/demo-add-method.gif)

Every run logs an honest timing line to the *Impact* output channel:
`timing: fastpath=hit build=0ms tests=12ms total=36ms` — and when the fast path
can't be used (a changed public signature, a rude edit), it says exactly why
and falls back to a minimal rebuild.

## Performance

Measured with `bench/startup.mjs` (medians; see `docs/perf-testing.md`).

| | 0.4.9 | 0.5.0 |
|---|---:|---:|
| Reopen a repo after a session of edits (18 projects, 2,767 tests) | 6.8 s | 0.4 s |
| Reopen after a test file changed while closed (same repo) | 6.0 s | 3.3 s |
| Second save of a session (same repo) | 7.0 s | 3.3 s |
| Second save of a session (11-project fixture, 120 tests) | 2.6 s | 0.5 s |

How it compares (other tools' rows are from their own listings, December 2026):

| | Runs in VS Code | Runs only affected tests | Price |
|---|---|---|---|
| Impact | yes | yes | free, MIT |
| NCrunch | no (Visual Studio, Rider) | yes | $159 / $289 per seat |
| Visual Studio Live Unit Testing | no (Enterprise, Windows) | yes | $250 per user per month |
| `dotnet watch test` | terminal | no (whole project) | free |

## Getting started

1. Install [Impact](https://marketplace.visualstudio.com/items?itemName=crimsonmartin.impact)
   from the VS Code Marketplace, open a .NET repo with test projects.
2. The Testing panel populates with your tests (classes and methods) and an
   impact map builds in the background.
3. Live testing is on: save a `.cs` file and affected tests run automatically.
   The **eye** in the Testing toolbar pauses and resumes it — open eye =
   live, crossed eye = paused. Pausing cancels the in-flight run at once;
   resuming runs whatever changed while paused. Every new window starts
   live. (`Impact: Toggle live testing` in the command palette does the same.)

Works with xUnit, NUnit, and MSTest, both classic VSTest projects and
Microsoft.Testing.Platform apps (xunit.v3, MSTest.Sdk, the native NUnit/MSTest
runners). Coverage runs (native VS Code coverage view) are built in via the
*Coverage* profile; `Impact: Run affected tests now` runs everything
uncommitted on demand.

The first run on a repo pays a one-time setup: a full build, the impact map,
and a small local build of the helper services. After that, saves are fast.

## CLI (pre-commit hooks / AI agents)

The same engine ships as a CLI for hooks and coding agents:

Install: `npm install -g dotnet-impact` (or run it as `npx dotnet-impact <command>`).
Guides: [AI agents](docs/agents.md) · [git hooks](docs/hooks.md) · [CI](docs/ci.md).
For [pi](https://pi.dev): `pi install npm:dotnet-impact` adds an extension that runs the affected tests after each C# edit ([pi](docs/agents.md#pi)).

```
impact build-map                  # build or refresh the map (background/overnight)
impact build-map --if-missing     # no-op when a map already exists (CI warmer)
impact affected [file ...]        # print affected test classes (--format json for scripts)
impact run [file ...]             # run affected tests; exit 1 on failure
impact run --staged               # pre-commit mode (index only)
impact run --base <ref>           # everything the branch changed
impact run --strict               # exit 3 when nothing was verified (alias: --ci)
impact run --format json          # one JSON report on stdout (agents, scripts)
impact run --timeout <s>          # time budget; aborts and reports not verified
impact run --wait-lock <s>        # wait longer for a busy shadow (default 10)
impact status                     # map size and learned bindings
impact doctor                     # why a run was not verified (--format json)
impact serve --detach             # per-repo daemon: later runs hot-patch warm testhosts (docs/serve.md)
impact serve --status | --stop    # daemon pid, resident memory / stop it (idle exit after 15 min)
```

With no files and no `--base`/`--staged`, `affected` and `run` use what the
branch committed since its auto-detected base (`base...HEAD`) plus the dirty
tree (everything uncommitted).

Exit codes are the contract: 0 pass/nothing affected, 1 test or build failure,
2 usage, 3 not verified (with `--strict`).
Infrastructure never blocks a commit — no map yet or shadow busy warns and
exits 0. Full reference: [docs/cli.md](docs/cli.md). Pre-commit via lint-staged (`{ "*.cs": "impact run --no-build-map" }`) or a plain
hook with `impact run --staged --no-build-map`.

For an AI coding agent, `impact run <files>` after each edit gives sub-minute
feedback scoped to the blast radius of the change. Put that in your repo's
agent docs (`CLAUDE.md` or equivalent) so agents discover it.

![Claude Code changes a discount threshold, Impact's hook reports the one affected test that now fails, the agent updates the test, the hook reports 3 passed.](docs/demo-agent.gif)

In CI, the same selection turns a PR build into an affected-only run:
`impact run --base <PR base> --ci` (where `--ci` exits 3 instead of soft-skips
on missing infrastructure), with the map restored from a cache and
`build-map --if-missing` as the no-op warmer. Full recipe with a GitHub
Actions workflow: [docs/ci.md](docs/ci.md).

## How selection works

1. **Impact map** — built statically in seconds from the assemblies' IL
   metadata and portable PDBs: each test class's transitive type-reference
   closure becomes `source file → test classes`. Measured per-class coverage
   replaces the static rows as tests actually run, converging on observed
   truth (including DI/reflection edges static analysis can't see).
2. **On save** — changed files are looked up in the map; mapped files run just
   those test classes, unmapped files fall back to every test project that
   transitively references the changed project.

## Known blind spots (by design)

- Reflection / DI indirection: a config change that reroutes DI can affect
  tests the map doesn't predict. Non-`.cs` and unmapped files fall back to
  project-level selection.
- `.csproj` / config edits use the project-graph fallback, not the map.
  Shared build settings (`Directory.Build.props`, `Directory.Packages.props`,
  `global.json`, ...) rebuild and run every project at or below them.
- Data files (any extension) run every test project that contains them,
  links them or references a project that does, in full. A file outside
  every project that no project item names (say, read by a relative path)
  runs nothing.
- With file capture, a data file runs only the test classes seen opening it
  once every class of the project has been observed. Not seen: a value a
  helper caches in a hand-rolled static field (`data ??= File.ReadAllText(...)`)
  and other classes reuse, existence probes (`File.Exists`), files read by
  child processes or native code ([docs/file-capture.md](docs/file-capture.md#blind-spots)).
- A changed **public/internal signature** takes the rebuild path unless every
  project that consumes it is already in the hot-patch session (has a
  baseline from an earlier build). With all consumers present the engine
  recompiles them as part of the same delta; with any consumer missing it
  refuses, because a hot patch would leave that assembly green against an
  API that no longer compiles.

## Settings

All under `dotnetImpact.*`; defaults shown.

| Setting | Default | What it does |
| --- | --- | --- |
| `debounceMs` | `1500` | Quiet time after the last save before affected tests run. |
| `watchExternalChanges` | `true` | Also run on changes that land on disk without a save (git checkout/pull, other editors). |
| `externalDebounceMs` | `1000` | Burst window for those external changes: one git operation becomes one run. |
| `persistentTestSessions` | `true` | Keep warm testhosts alive between runs (the hot-patch fast path needs this). |
| `warmStart` | `false` | Start testhosts and load hot-patch baselines right after startup, so the first save is already a hot patch. Costs memory from the moment the window opens (~170 MB helper + vstest.console, ~100-175 MB per testhost, 250-400 MB delta service). |
| `warmStartMaxHosts` | `2` | Upper bound on testhosts `warmStart` starts; last-failed and most recently run projects first, the rest start with the first save that needs them. |
| `reusePreviousBuild` | `false` | First save after a reopen: hot-patch onto the previous session's build when it provably still matches, instead of building. Slower first save, faster second. |
| `idleReleaseMinutes` | `30` | Stop the warm test processes after this long without a run (`0` = keep them). The next save starts cold. |
| `autoBuildMap` | `true` | Build/refresh the impact map in the background when unmapped test classes exist. |
| `fastDiscovery` | `true` | At startup, list tests of changed test projects from build metadata first; the test framework's listing confirms in the background and corrects the tree if they differ. |
| `liveMapRefresh` | `true` | After each run, re-measure coverage for the classes that ran to keep map rows fresh. |
| `warmCoverageRefresh` | `true` | Collect that coverage through a resident `dotnet-coverage` session (installed on first use). |
| `learnedBindings` | `true` | Apply binding edges learned from coverage (DI implementations etc.) when selecting tests; only ever adds tests. |
| `fileCapture` | `true` | Record which test classes open which data files during test runs and run only those classes when such a file changes, falling back to the whole project whenever that is not provably safe ([docs/file-capture.md](docs/file-capture.md)). `IMPACT_FILE_CAPTURE=0` turns it off everywhere. |
| `surfaceBuildWarnings` | `"auto"` | Show build warnings as squigglies; `auto` = only when the C# extension isn't installed. Errors always show. |
| `testProjectGlobs` | `["**/*Test*.csproj", "**/*.Tests.csproj"]` | Which csproj files count as test projects. |
| `dotnetPath` | `""` | Explicit `dotnet` executable; empty = auto-detect. |
| `maxParallelCoverageRuns` | `0` | Parallel `--list-tests` discovery runs; `0` = cores minus 2, max 12. |

## Development

```
npm install
npm run compile     # or: npm run watch
npm test            # unit tests (node --test)
```

Launch with F5 (Extension Development Host). To try a build in your normal
VS Code instead: `npx @vscode/vsce package` then
`code --install-extension impact-*.vsix --force` and reload the window.

All state lives under `~/.impact/<repo>-<hash>/` — delete that folder to
reset everything (then `git worktree prune` in the repo).

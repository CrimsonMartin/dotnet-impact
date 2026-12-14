# Impact CLI reference

The CLI runs the same engine as the VS Code extension for consumers outside the
editor: git hooks (pre-commit, pre-push), AI coding agents, and CI. It selects
the test classes a change affects from the impact map and runs them in the
shadow worktree (`~/.impact/<repo>-<hash>/shadow`, a detached git worktree of
`HEAD` with your uncommitted files copied over).

The CLI does not use warm test sessions or hot patching. Every run builds what
changed and runs `dotnet test` on the affected projects. The exception is
opt-in: while `impact serve` runs for the repository, `impact run` hands its
run to that daemon, which keeps warm sessions and hot-patches method-body
edits, and returns the same report ([serve.md](serve.md)).

```
impact build-map [--refresh] [--parallel <n>] [--if-missing]
impact affected  [file ...] [--base <ref>] [--staged] [--format lines|json]
impact run       [file ...] [--base <ref>] [--staged] [--strict|--ci]
                 [--format text|json] [--timeout <s>] [--wait-lock <s>] [--daemon|--no-daemon]
                 [--no-build-map]
impact status
impact doctor    [--format text|json]
impact cache     <status|prune|clear> [--dry-run] [--stale-days <n>] [--max-size-gb <n>]
impact serve     [--idle-minutes <n>] [--detach|--stop|--status]
```

Unknown flags, and flags a command doesn't take, are usage errors (exit 2).
They are never ignored. `--` ends flag parsing, so every token after it is a
path.

## Selection modes

`affected` and `run` choose the changed files in one of three ways:

| Invocation | Changed files |
|---|---|
| `impact run a.cs b.cs` | exactly those files |
| `impact run --staged` | the index only (`git diff --cached`) |
| `impact run --base <ref>` | `<ref>...HEAD` (what this branch committed since the merge base) plus the dirty tree |
| `impact run` | `<auto base>...HEAD` plus the dirty tree |

The dirty tree is `git status --porcelain --untracked-files=all`, so it
includes untracked files. Both sides of a rename are selected. Deleted files
still select the tests that covered them.

**File arguments** are what lint-staged and pre-commit.com pass to a hook, and
what an agent passes for the files it edited. Relative paths resolve against
the current directory, so `impact run Foo.cs` works from a subdirectory.
Absolute paths are accepted. A path reached through a symlink is mapped back
into the repository. Paths outside the repository can't affect its tests, so
they are skipped with a note on stderr. File arguments cannot be combined with
`--base` or `--staged`.

**Auto-detected base**, in order: the branch's `@{upstream}`, then
`origin/HEAD`, then `origin/main`, then `origin/master`. If none resolves
(no remote, or a detached HEAD without an upstream), only the dirty tree is
used. A branch that is not ahead of its base contributes nothing from commits.

**`--base <ref>`** must resolve to a commit. A typo exits 2, so a mistyped ref
in a pre-push hook can't end up selecting nothing. If the ref resolves but
`<ref>...HEAD` cannot be computed (typically a shallow clone that lacks the
merge base), `run` reports **not verified** (`base-diff-failed`) and doesn't
fall back to the dirty tree. `affected` prints a warning on stderr and lists
the uncommitted part only.

Build outputs (`bin/`, `obj/`) never drive selection. Unmapped source and
project files make the test projects that reference them run in full
(`fallbackProjects`). So do shared MSBuild inputs that no project directory
contains: a `Directory.Build.props`/`.targets`/`.rsp`,
`Directory.Packages.props`, `global.json`, `nuget.config`, `.editorconfig` or
`.globalconfig` applies to every project at or below its directory, a
`.props`/`.targets` outside every project to every project, and a file a
project imports by a relative path to that project. Those projects are
rebuilt (restoring first when package or MSBuild settings changed) and the
test projects that depend on them run in full.

Any other changed file (data, content, resources, of any extension) is an
input of the project whose directory contains it and of every project whose
`Include`/`Update` items take it in (a link or glob from another directory,
such as `<None Include="..\Other\Data\**" CopyToOutputDirectory="..."/>`).
Those projects are rebuilt, so their output copies are current, and their
dependent test projects run in full. Not inputs: files under `bin/`, `obj/`,
`node_modules/`, `packages/`, `.vs/` or `.git/`, and, unless a project item
names them, documentation (`README`, `LICENSE`, `CHANGELOG`, ...) at a project
or repository root, dot files
(`.gitignore`, ...), editor backups, files in dot directories and JavaScript
toolchain json (`package.json`, `tsconfig.json`). A file outside every
project that no item names selects nothing. Item patterns are read
statically: conditions count as true, and a pattern built from a property
impact cannot resolve may match any file.

## `impact run`

### Exit codes

| Code | Meaning |
|---|---|
| 0 | verified: the affected tests passed, or nothing is affected |
| 1 | the code is broken: an affected test failed, or the build failed |
| 2 | usage error (unknown flag, bad value, unknown `--base`, file args with `--base`/`--staged`) |
| 3 | **not verified**, only with `--strict` (see below) |
| 130 / 143 | interrupted by SIGINT / SIGTERM |

A run is **not verified** when tests that should have run did not run, or did not report results:

| `reason` | When |
|---|---|
| `no-map` | there is no impact map, and the run did not build one: the automatic map build is off (`--no-build-map`, `IMPACT_NO_AUTO_MAP=1`), or the repository has no test projects; run `impact build-map` |
| `lock-busy` | another impact process held the shadow worktree past `--wait-lock` |
| `timeout` | `--timeout` ran out, or a test invocation ran past the test-run timeout (`IMPACT_TEST_TIMEOUT`, default 600 s) and was killed with its test host; `detail` names which and how long |
| `no-results` | tests were selected but results are missing: a selected class reported no result, or a test process exited 0 without reporting any |
| `interrupted` | SIGINT/SIGTERM (exit 130/143 regardless of `--strict`) |
| `dotnet-missing` | no `dotnet` executable was found |
| `no-commits` | the repository has no commits yet |
| `base-diff-failed` | the base resolves but `base...HEAD` can't be diffed |
| `not-a-git-repo` | not inside a git repository |
| `internal-error` | anything unexpected; `detail` has the message |

**Without `--strict`**, a not-verified run prints a warning on stderr and exits
0, so infrastructure never blocks a commit. The exceptions are `internal-error`
and `not-a-git-repo`, which exit 1 as they always have.

**With `--strict`** (alias `--ci`), every not-verified run exits 3. Use it
wherever a skipped run must not read as a pass: agents, CI, and pre-push hooks
that are meant to gate. Exit 1 then always means the code is broken, and exit 3
means "find out why nothing ran" (`impact doctor`).

Changed in this release: `--ci` used to exit 1 for a missing map or a busy
lock, so those looked the same as a test failure. They now exit 3. Under
`--strict`, internal errors also exit 3 instead of 1. A missing map no
longer stops a run at all unless the automatic map build is switched off
(below).

"Nothing affected" counts as verified. A clean tree, or a change no test
depends on, exits 0 even under `--strict`, and needs neither the map nor the
lock. (Without a map, "a change no test depends on" can only be decided
after the map is built; a clean tree is decided at once.)

### First run in a checkout: the automatic map build

A checkout that has no impact map yet (a fresh clone, or a new `git
worktree`, which gets its own cache) used to report `not-verified`/`no-map`
until someone ran `impact build-map`. Now `impact run` builds the map itself
and then runs as usual, so the first run returns a real `passed`, `failed`
or `build-failed`:

1. It checks what a build needs first (a `dotnet`, a commit to build).
2. It takes the shadow lock and creates the shadow worktree. A new cache
   is seeded from another checkout of the same repository when there is
   one ([worktrees.md](worktrees.md); `IMPACT_SEED=0` and
   `IMPACT_SEED_BUILD=0` apply as everywhere). If the seeded map has no row
   left to recompute, the build step is skipped.
3. Otherwise it discovers the tests and builds the map exactly as
   `impact build-map` does.
4. It selects the affected tests from the new map and runs them, under the
   same lock.

This is a one-time cost of about a solution build plus test discovery
(seconds on a small repository, minutes on a large one). Progress goes to
stderr, never to stdout, also with `--format json`, so an agent sees that a
map build is happening and how far it is:

```
impact: no impact map for this checkout yet; building it once before running tests (5 projects, 1 test projects). ...
impact map [0s]: preparing the shadow worktree (seeded from another checkout of this repository when there is one)
impact map [0s]: discovering tests in 1/1 changed projects
impact map [12s]: building solution Bench.sln
impact map [19s]: computing static impact map
impact map [19s]: built: 10 test classes in 19s; running the affected tests
```

The JSON report of that run carries `autoMap` (below).

- **`--timeout`** covers the map build too. If it runs out during the map
  build, the result is `not-verified`/`timeout` with a `detail` that says
  so, within `--timeout` + 45 s as always. Builds and test listings that
  finished are kept, so the next `impact run` continues from there instead
  of starting over; give the first run of a large repository a generous
  timeout, or run `impact build-map` once.
- **Concurrent first runs** in one checkout don't both build: the map is
  built under the shadow lock. A second run waits for the lock up to
  `--wait-lock` and then uses the map the first one built (or reports
  `lock-busy`, saying the holder is most likely building the map).
- **A compile error** does not stop the map build from finishing what it
  can; the run then builds the affected projects and reports
  `build-failed` with `buildErrors` (exit 1).
- **A repository without test projects** has nothing to map: the run
  reports `no-map` without building anything.
- Through `impact serve` the daemon builds the map, and its map-build
  progress lines are relayed to stderr as they happen (other progress
  arrives with the report). `run --daemon` starts a daemon for such a run.
- **Opting out:** `--no-build-map`, or `IMPACT_NO_AUTO_MAP=1` in the
  environment, keeps the previous behaviour: `not-verified`/`no-map` with
  the hint to run `impact build-map` (exit 3 under `--strict`, 0 without).
  The hooks `impact init` generates and `impact hook claude-code` pass
  `--no-build-map`: a commit or a per-edit hook must not wait minutes for a
  map build ([hooks.md](hooks.md)).

### Output

**Text (default).** Progress goes to stderr. On success stdout gets a single
line:

```
12/12 passed (3 classes, 4.2s)
```

On failure it lists each failing test with its location and the first lines
of its message:

```
FAIL Calc.Tests.CalcTests.Adds  tests/Calc.Tests/CalcTests.cs:10
  Assert.Equal() Failure: Values differ
  Expected: 5
  Actual:   -1
0/1 passed — FAILED (3.9s)
```

A build failure prints `BUILD FAILED` followed by `file:line:col: error CODE:
message` lines. A not-verified run writes nothing to stdout and a single
`impact: NOT VERIFIED (<reason>): ...` line to stderr.

**JSON (`--format json`).** stdout carries exactly one JSON object on a single
line. This holds for every outcome, including usage errors (`reason:
"usage"`, exit 2) and interrupts. Progress and warnings go to stderr.

```json
{
  "schema": 1,
  "status": "failed",
  "summary": { "passed": 0, "failed": 1, "skipped": 0, "durationMs": 3912 },
  "failures": [
    {
      "test": "Calc.Tests.CalcTests.Adds",
      "class": "Calc.Tests.CalcTests",
      "message": "Assert.Equal() Failure: Values differ\nExpected: 5\nActual:   -1",
      "file": "tests/Calc.Tests/CalcTests.cs",
      "line": 10
    }
  ],
  "buildErrors": [],
  "ranClasses": ["Calc.Tests.CalcTests"],
  "fallbackProjects": [],
  "changedFiles": ["src/Calc/Calc.cs"],
  "fastPath": "off"
}
```

| Field | |
|---|---|
| `schema` | `1`. Fields may be added within a schema version. Anything incompatible bumps it. |
| `status` | `passed`, `failed`, `build-failed`, `nothing-affected` or `not-verified` |
| `reason` | only when `not-verified`: one of the codes in the table above |
| `detail` | optional human sentence (why it is not verified, what "nothing affected" meant, the tail of a test run that failed without a failing test, or which shared MSBuild/SDK settings change or changed project files made whole projects run) |
| `summary` | `passed`, `failed`, `skipped` test counts and `durationMs` of the whole command |
| `failures` | `test` (as the framework names it, theory arguments included), `class`, `message`, plus `file`/`line` when known |
| `buildErrors` | `file`, `line`, `column` (1-based; 0 for project-level errors with no span), `code`, `message` |
| `ranClasses` | mapped test classes selected |
| `fallbackProjects` | test projects run in full because changed files aren't mapped (data and content files of a project, or linked into it, included), or because a shared MSBuild/SDK settings file they build with changed |
| `changedFiles` | the change set, repo-relative |
| `fastPath` | `hit`, `miss` or `off` (whether the run was hot-patched). An in-process run reports `off`; a run served by `impact serve` reports any of them. It is absent when nothing was built. |
| `autoMap` | only when this run created the checkout's impact map first: `{ "action": "built" \| "seeded", "classes": <test classes in the map>, "durationMs": <time of the map step> }`. `seeded` means a sibling checkout's map was taken over with nothing left to recompute. |
| `dataFiles` | only when data files (non-code project inputs) changed and file capture is on ([file-capture.md](file-capture.md)): one entry per file, `{ "file": ..., "narrowed": { <test project>: <classes run> }, "fullProjects": { <test project>: <why it ran in full> } }`, each map present only when not empty |

The keys always appear in the order shown, with absent optional fields left
out. Paths are repo-relative with forward slashes. A build error in a file
outside the repository keeps its absolute path. Messages are trimmed to 500
characters, and `failures` and `buildErrors` list at most 100 entries each.
`summary` still counts all of them.

`build-failed` takes precedence over `failed`. If the build is broken, some
tests did not run at all. Tests in projects whose build failed are reported
as skipped and never run against stale binaries.

Failure locations come from the first stack frame inside the repository. If
no frame resolves there, the location is the test method's declaration.

### Time budget and the lock

`--timeout <seconds>` bounds the whole command. When it expires the run is
aborted: the build or test process tree is killed (descendants first, so
testhosts and MSBuild nodes don't survive as orphans), the shadow lock is
released, and the run reports `not-verified`/`timeout`. A git checkout in the
shadow is allowed to finish, so the shadow is never left half-written. A run
that ignores the abort still ends at most 45 s later, so the command always
ends within `--timeout` + 45 s.

Killing a build does not stop the compile it started (it finishes in the
build servers and writes its output late), so a build that was cut off is
never trusted: the next run in that repository first waits until that
compile can no longer be running (twice the longest build seen for the
projects involved, at least 15 s and at most 3 min, counted from when the
cut-off build started; usually already past) and then compiles those
projects from scratch. When the run was handed to `impact serve`, the
timeout cancels it in the daemon, which does not kill a build in flight:
the project being built finishes, and the projects after it are not
started. Set the timeout a little
below your hook runner's own limit, so the report gets out before the hook is
killed.

`--wait-lock <seconds>` (default 10, `0` = don't wait) is how long to wait
when another impact process (another `run`, `build-map`, or the editor
extension's shadow phases) holds the shadow worktree. When the wait expires,
the result is `not-verified`/`lock-busy`. Several agents in one repository
should pass a `--wait-lock` close to their `--timeout`, so their runs queue up
instead of skipping. The lock can't block forever, because it is reclaimed at
once if its holder's pid is dead, or,
for a pid that can't be probed, after 15 minutes.

SIGINT and SIGTERM behave like a timeout (`reason: "interrupted"`) and exit
130/143. A second signal exits immediately. The next run cleans up anything a
killed git left in the shadow (a stale `index.lock`, a worktree whose HEAD no
longer resolves).

## `impact affected`

Selection only: no lock, no shadow, no build. It prints one test class per
line and `project:<name>` for projects that would run in full. With
`--format json` it prints:

```json
{ "mapReady": true, "classes": ["Ns.FooTests"], "projects": ["Other.Tests"], "changedFiles": ["src/Foo.cs"] }
```

`mapReady: false` (with empty lists) means there is no map yet. That is
different from "nothing affected", which is `mapReady: true` with empty
`classes` and `projects`. `affected` always exits 0 unless the arguments are
invalid (2) or it runs outside a git repository (1).

## `impact build-map`

Builds the solution in the shadow and computes the impact map. `--refresh`
redoes it from scratch, `--parallel <n>` bounds discovery concurrency, and
`--if-missing` skips when a map already exists (the cached-CI warmer). It
exits 1 if the lock is held (nothing was built, and the caller must know) or
the repository has no commits.

`--capture` then runs, in full, every test project whose file-capture
observation is not complete, so data-file changes narrow to the classes that
read them from the next run on ([file-capture.md](file-capture.md)). Failing
tests are listed but do not change the exit code; it prints each project's
capture status.

## `impact doctor`

Read-only diagnostics for a not-verified result. It takes no lock and builds
nothing.

```
repo:        /home/me/src/app
HEAD:        3f2a9c1d0b7e on feature/x
cache:       /home/me/.impact/app-1a2b3c4d5e6f
map:         412 test classes, 2 h old
projects:    9 (3 test projects)
base:        origin/main (auto-detected)
lock:        held by pid 81234 for 40s
shadow:      /home/me/.impact/app-1a2b3c4d5e6f/shadow
dotnet:      dotnet (SDK 10.0.403)
sessions:    supported by the SDK's vstest (editor only; CLI runs use dotnet test)
daemon:      running, pid 90112, up 12 min, 37 run(s) served, 896 MB in 7 process(es)
capture:     on; data-file changes narrow to classes per test project:
             App.Tests: complete (212 classes)
             Legacy.Tests: incomplete: 40 of 51 classes observed since their last change
```

`--format json` gives the same information as one object: `schema`,
`repoRoot`, `repoError`, `head {commit, branch, detached, shallow}`,
`cacheDir`, `map {present, classes, updatedAt, ageSeconds}`,
`projects {total, test}`, `base {ref, source, mergeBase}`,
`lock {held, pid, ageSeconds, stale}`, `shadow {present, path}`,
`dotnet {path, version, error?}` and
`sessions {vstestConsole, supportsSessions, usedByCli}` and
`daemon {state, pid, build, uptimeSeconds, idleSeconds, idleMinutes, runs,
memoryBytes, processes}` (`state`: `none`, `running`, `mismatch` for a daemon
of another Impact build, `unresponsive`; see [serve.md](serve.md)) and
`fileCapture {enabled, projects: [{project, status}]}` (`status`:
`complete (...)`, `incomplete: ...`, `unsupported: <reason>`, `not observed
with file capture yet`; [file-capture.md](file-capture.md)). It exits 0 even
outside a git repository.

## Environment

| Variable | |
|---|---|
| `IMPACT_DOTNET` | path to the `dotnet` executable (the CLI's counterpart of `dotnetImpact.dotnetPath`). Without it the CLI searches PATH, `DOTNET_ROOT`, `~/.dotnet` and the system install locations. |
| `IMPACT_CACHE_DIR` | cache root instead of `~/.impact` |
| `IMPACT_DAEMON=1` | `impact run` starts an `impact serve` daemon when none is running (as `--daemon`) |
| `IMPACT_NO_DAEMON=1` | `impact run` ignores a running daemon (as `--no-daemon`) |
| `IMPACT_NO_AUTO_MAP=1` | `impact run` does not build a missing map (as `--no-build-map`) |
| `IMPACT_TEST_TIMEOUT` | seconds one test invocation may run before it is killed and the run reports `not-verified`/`timeout` (default 600; read by `impact serve` from its own environment) |
| `IMPACT_SEED=0`, `IMPACT_SEED_BUILD=0` | no seeding of a new cache from a sibling checkout, or no seeding of its build outputs ([worktrees.md](worktrees.md)) |
| `IMPACT_FILE_CAPTURE=0` / `=1` | file capture off / on, over `dotnetImpact.fileCapture` ([file-capture.md](file-capture.md)) |
| `IMPACT_CAPTURE_FORCE_FAIL=1` | file capture reports every test process unsupported (a test seam: everything falls back to whole projects) |
| `IMPACT_CAPTURE_HARMONY=2` / `=3` | which Harmony the capture hook loads (default: 3 on .NET 11 and later, else 2) |

## Recipes

**AI coding agent** (put this in `CLAUDE.md` or your agent's equivalent):

```
After editing C# files, run: impact run --strict --format json --timeout 240 --wait-lock 200 <edited files>
After committing, run:       impact run --strict --format json --timeout 240 --wait-lock 200
Exit 0: verified. Exit 1: fix the failures/buildErrors in the report.
Exit 3: tests did not run — read "reason"; `impact doctor` explains it.
```

The first run in a new worktree builds the impact map first (minutes on a
large repository); the timeout above may cut it off, and the next run
continues where it stopped.

**pre-commit via lint-staged** (staged file names arrive as arguments):

```jsonc
{ "*.cs": "impact run --no-build-map" }
```

**pre-commit.com:**

```yaml
- repo: local
  hooks:
    - id: impact
      name: impact
      entry: impact run --no-build-map
      language: system
      files: \.cs$
```

**Plain pre-commit hook:** `impact run --staged --no-build-map`

Hooks pass `--no-build-map` so that a commit never waits for a checkout's
first map build; without a map they warn and let the commit through.

**pre-push hook** that gates on a verified result:

```sh
#!/bin/sh
impact run --strict --timeout 600
```

**Agent hook with a hard limit**, such as a harness that kills hooks after
300 s:

```sh
impact run --strict --format json --timeout 280 --wait-lock 120
```

**CI:** see [ci.md](ci.md) (`build-map --if-missing`, then
`run --base <PR base sha> --ci`).

## Design notes

- **Staged selection, working-tree execution.** The shadow is `HEAD` plus a
  copy of the working tree, not of the index. With partial staging,
  `impact run --staged` picks tests from staged files but runs them against
  unstaged code, so a hook can pass a commit whose staged content never ran.
  This is the problem pre-commit.com solves by stashing unstaged changes.
  Agents stage everything, so the index equals the worktree in the primary use
  case. An index-snapshot overlay (`git checkout-index`) remains the fix if it
  matters. It is still open.
- **Superset by default.** With no arguments, `run` takes the branch's
  committed diff plus the dirty tree. A superset is always correct (the map
  collapses files to classes and duplicates are dropped), but on a long-lived
  branch it is larger than one commit's minimum. Hooks that care about speed
  use `--staged` or file arguments. A "last verified commit" watermark is the
  candidate optimization if it bites.
- **The editor's selection is separate.** `Runner.changedFiles()` (the
  extension's *Run affected tests now*) is untouched. CLI selection lives in
  `core/changeset.ts`. The shadow lock is shared: the extension takes it for
  its shadow-mutating phases, so CLI runs and the editor's background work
  never touch the shadow at the same time.
- **Embedding.** `core/cliRun.ts` exports `executeRun(runner, opts)`, which
  returns the report above without touching the console or the process, so a
  long-lived host can run it on a warm `Runner`. The automatic map build is
  off there unless `opts.autoMap` is set (the CLI sets it).

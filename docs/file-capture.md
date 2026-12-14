# File capture: data-file changes run the classes that read them

A data file (any non-code file a test project copies to its output, links
from elsewhere, or reads from its source tree) is invisible to the impact
map, so a change to one runs every test project that includes it, in full
([cli.md](cli.md), `fallbackProjects`). File capture narrows that: during
ordinary test runs it records which test classes open which files, and a
later change to such a file runs only those classes, when that is provably
safe. Whenever it is not, the whole project runs as before, and the run
says why.

```
$ impact run tests/Orders.Tests/Data/invoice-42.json
1/1 passed (1 classes, 2.1s)
data files narrowed by file capture to the classes seen reading them (tests/Orders.Tests/Data/invoice-42.json -> 1 class of Orders.Tests)
```

It is on by default. `dotnetImpact.fileCapture: false` (VS Code) or
`IMPACT_FILE_CAPTURE=0` (everywhere; `1` forces it on) turns it off: no
startup hook, no Harmony in any test process, and data-file changes run whole
projects.

## How it works

1. **Recording.** Every test process Impact starts (warm vstest sessions and
   Testing Platform sessions of the editor and `impact serve`, `dotnet test`
   and Testing Platform apps of the CLI, hook and pi runs) carries a startup
   hook (`helper-capture/`, `DOTNET_STARTUP_HOOKS`). It patches the
   runtime's file-open entry point (`SafeFileHandle.Open`, every path
   overload) and, on Linux and macOS, its directory listing
   (`Interop.Sys.OpenDir`) with Harmony (on Windows the listing goes through
   code the runtime's precompiled image inlines, so folder listings are not
   recorded there and a new file always runs the whole project), and the test framework's class lifecycle (below). Each open of a
   path under the repository or the shadow worktree is written, with the test
   class running at that moment, to a per-process file in
   `<cache>/capture/`. Opens anywhere else cost one prefix comparison.
2. **Ingesting.** After a run, Impact reads the files the run's test
   processes wrote, maps every opened path to a repository file (below) and
   records, per test class, the files and folders it opened
   (`<cache>/file-edges.json`). A class's edges are replaced each time it
   runs with capture; classes no longer discovered are dropped at the next
   map build.
3. **Selecting.** For a changed data file and each test project that would
   otherwise run in full, the trust rule decides between "the classes seen
   reading it" and "the whole project".

### Class attribution

The class a file open belongs to is held in an `AsyncLocal` that flows with
`await`, `Task.Run`, `Parallel.For`, timers and threads the test starts, so
parallel classes in one test host never mix. Per framework:

| Framework | Run time | Class fixtures / setup | Data sources (discovery) |
| --- | --- | --- | --- |
| xUnit v2 | scope set when `XunitTestClassRunner` starts the class; it lasts for the class's whole run | class fixtures and the class's static constructor: the class; collection and assembly fixtures: no class (whole project) | `TheoryDiscoverer.Discover` (MemberData, ClassData): the declaring class |
| xUnit v3 | the framework's own `TestContext.Current` (class and test stages) | as v2 | `TheoryDiscoverer.Discover`: the declaring class |
| NUnit 3/4 | the framework's own `TestExecutionContext.CurrentContext.CurrentTest` | `OneTimeSetUp`: the fixture; `SetUpFixture`: whole project | `TestCaseSource`, `TestFixtureSource`, `ValueSource`: the declaring class |
| MSTest 3/4 | scope set per test by `UnitTestRunner.RunSingleTest(Async)`, which also runs `ClassInitialize` | `ClassInitialize`: the class; `AssemblyInitialize`/`AssemblyCleanup`: whole project | `DynamicData`: the declaring class |

A class counts as run with capture when its test process marked it starting
(per framework: the class runner, `TestContext.SetForTestClass`,
`WorkItem.Execute`, `RunSingleTest`) and the run reported its tests. Both
the VSTest and the Testing Platform host of each framework go through the
same patches.

Reads are widened to the **whole project** when they happen with no class
running (assembly-level setup, collection fixtures, a framework reading its
configuration), or inside a process-lifetime cache of another type: a
static constructor of a type that is not the test class, or a
`Lazy<T>`/`LazyInitializer` whose factory belongs to another type. A later
class reusing such a cached value never opens the file, so only the whole
project is safe. The stack is inspected only for opens under the repository
that have a class.

### From opened path to source file

Tests open the build's output copy (`bin/Debug/net10.0/Data/x.json`), not
the source file. Opens under the test process's output directory are matched
against the target path of every input file of the test project and the
projects it references: its path relative to the owning project directory,
or its `Link`/`LinkBase` (`%(RecursiveDir)`, `%(Filename)`, `%(Extension)`
expanded). Without an exact target, every input file with the same name
counts (several candidates: all of them; over-attributing only adds
classes). Opens elsewhere under the shadow worktree or the repository are
that file. Anything else (other build output, temporary files) is ignored,
which leaves a file nobody could be mapped to unobserved: its change runs the
whole project. This is static (no MSBuild evaluation per project), read from
the same item patterns as the project-level fallback ([cli.md](cli.md)).

Embedded resources are never opened as files; a change to one rebuilds the
assembly and keeps the whole-project run.

## The trust rule

A changed data file narrows from "every test project that includes it, in
full" to "the classes seen reading it" only if, for **each** such test
project:

1. **Complete observation.** Every currently discovered class of the
   project ran with capture after the last change to the code its tests run:
   the newest modification time of the files in its impact-map row (its test
   file and the product code it reaches) and of the project's MSBuild files
   is older than the run. Classes the capture saw starting that discovery
   does not list make the observation incomplete.
2. **An edge.** Some class of the project was seen opening the file.
3. **No whole-project read.** Nothing opened it outside a class or inside a
   foreign cache (above).
4. **Nothing new.** The file was present when those classes ran, and the
   change set does not touch the project's C# sources (a new or renamed
   test class may hide there).

A file that is new to the observation narrows only through folder listings:
to the classes that listed its folder (a `MemberData` enumerating
`Data/cases/*.json` picks up the new case), when listings are captured on
this platform, (1) holds, and nothing listed the folder outside a class.

Classes whose last observed run failed always join a narrowed selection (a
failing test may have stopped before it read the file). The narrowed classes
join the rest of the selection; a project already running in full for
another reason stays in full. Otherwise the project runs in full and the
reason is reported.

A warm test host keeps static state between runs, so a class that runs
again in the same host only adds edges (a value it cached in the first run is
not read again), and the hosts of the test projects a data-file change runs
are restarted before the run, so no cache serves the old content.

### Reports

The JSON report ([cli.md](cli.md)) gets `dataFiles`: per changed data file,
`narrowed` (test project → classes run) and `fullProjects` (test project →
why it still ran in full). `detail`, and with it the human output, the
Claude Code hook and the pi extension messages, carries one clause:
`data files narrowed by file capture to the classes seen reading them
(tests/T/Data/a.txt -> 2 classes of T)`, or `tests/T/Data/b.txt -> T (file
capture: no test was seen reading it)`.

Reasons a project still runs in full:

| Reason | What to do |
| --- | --- |
| `not observed with file capture yet` | run it once: any run of the whole project observes it; `impact build-map --capture` runs every project that needs it |
| `capture incomplete: n of m classes observed since their last change` | as above; classes rerun with every code change that selects them |
| `capture saw test classes discovery does not list (...)` | the project's test list is incomplete; `impact build-map` |
| `capture unsupported: <reason>` | the runtime, OS or framework could not be patched (below) |
| `no test was seen reading it` | the file is not read by any test (or through a path that could not be mapped) |
| `read outside a single test class (...)` | read by assembly setup, a collection fixture, or a process-wide cache |
| `new file ...` | new since the classes ran; runs whole until the project runs again |
| `the change also edits the project's C# sources` | a test class may have been added or renamed |

## Completing an observation

Any run of a whole test project with capture observes all of it, including
the first whole-project run a data-file change triggers.
`impact build-map --capture` builds the map and then runs, in full, every
test project whose observation is not complete. `impact doctor` shows the
state per project:

```
capture:     on; data-file changes narrow to classes per test project:
             Orders.Tests: complete (212 classes)
             Billing.Tests: incomplete: 40 of 51 classes observed since their last change
             Legacy.Tests: unsupported: file patches failed on .NET 12.0.0: ...
```

## Support and fallback

Harmony 2.4.3 runs the patches on .NET 8, 9 and 10; .NET 11 needs Harmony
3.0 (pre-release, 3.0.0-rc.11), which the helper ships next to it and loads
there (`IMPACT_CAPTURE_HARMONY=2|3` overrides the choice). Harmony is loaded
into a private `AssemblyLoadContext` together with a second copy of the
hook, so a test project's own Harmony or MonoMod reference keeps its own
copy; a process that loads either is reported unsupported instead of running
two detour engines. Harmony is only ever loaded in processes that carry the
hook, which needs capture on; the warm coverage fleet never carries it. The
helper builds once from source (NuGet restore of `Lib.Harmony`) and is shared
by every repository.

Only x64 test processes are supported. On macOS arm64 (the CI matrix,
.NET 8 to 11) tests that pass without the patches failed with them in place,
so any other architecture reports `capture unsupported: file capture is only
supported on x64 processes ...` and runs whole projects
(`IMPACT_CAPTURE_ANY_ARCH=1` lifts the check, for diagnostics only). After
patching, each process reads back a file and lists a folder it just wrote,
through the full recording path: a wrong read makes the process
unsupported, a wrong listing removes the listing patch.

Every failure falls back to the whole project, with the reason: the hook not
starting, Harmony refusing the runtime, a file patch missing, a test
framework patch missing (no class is ever marked), a process of the project
that was not captured (any target framework), or a capture file that is
missing. `IMPACT_CAPTURE_FORCE_FAIL=1` simulates an unsupported runtime (the
test seam the CI matrix and the end-to-end tests use).

The CI job `capture-matrix` runs the scenario for xUnit v2 (VSTest), xUnit
v3, NUnit and MSTest (each on VSTest and the Testing Platform), on .NET 8,
9, 10 and 11, on Linux, Windows and macOS, and prints each cell's outcome:
narrowing works, or reported unsupported and fell back.

### Hot patching

The capture hook sits next to the hot-patch hook in the warm hosts
(`DOTNET_STARTUP_HOOKS` holds both). Metadata deltas apply unchanged with
Harmony loaded: Harmony detours runtime and framework methods, never the
project's own assemblies. A data-file change itself never goes the hot-patch
way: the build refreshes the output copy.

## Overhead

Measured on the bench scaffolds and a micro benchmark (Linux, .NET 10); see
the numbers in the pull request that introduced capture. Each test process
pays Harmony's start-up once; each open under the repository pays a stack
inspection and one write; other opens pay a prefix check.

## Blind spots

- **Hand-rolled static caches.** `static string? data; ... data ??= File.ReadAllText(...)`
  in a helper type shared by several classes: the first class to ask opens
  the file, the others reuse the value and are never seen reading it. A
  static constructor or `Lazy<T>` of a non-test type is detected and widened
  to the whole project; this pattern is not. A test class's own static
  field read by another test class is the same case.
- **Existence probes.** `File.Exists`/`Directory.Exists` open nothing: a
  test that only probes for a file by name is not seen, so a new file it
  probes for, in a folder another class lists, selects only the listing
  class.
- **Child processes.** A file a test reads through a process it starts
  (`cat`, a CLI tool) is not seen; a .NET child inherits the hook but its
  opens belong to no class (whole project only if mapped).
- **Native code.** Files opened by native libraries (SQLite, image codecs)
  bypass `SafeFileHandle.Open`.
- **Paths that cannot be mapped.** A copy renamed by metadata other than
  `Link`/`LinkBase`, or a file produced at build time from a data file (a
  generated resource), stays unobserved: runs the whole project.
- **Old modification times.** Validity compares modification times; a tool
  that writes files with old timestamps (`cp -p`, archive extraction) can
  make a stale observation look current.

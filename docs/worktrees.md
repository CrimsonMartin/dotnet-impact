# Worktrees and multiple checkouts

Impact keeps one cache per checkout, keyed by the checkout's path
([cache.md](cache.md)). AI coding agents work in `git worktree`s, usually a
new one per task (Claude Code puts them at `<repo>/.claude/worktrees/<name>`,
other tools use sibling directories). Every new worktree is a new path, so
it used to start completely cold: a full solution build, a test listing per
project, the static map, and the helper builds, about as long as opening the
repo for the first time, plus several GB of disk.

A new checkout of a repository Impact already knows now starts from the
cache of another checkout of the same repository (a "sibling").

## Siblings

Two checkouts belong to the same repository when they share a git common
directory (`git rev-parse --git-common-dir`): every worktree of one clone
does, and so does the shadow worktree Impact keeps for each of them.
`cache-meta.json` records it for every cache; for older caches it is read
from the shadow's `.git` file.

When a checkout's shadow is created for the first time, Impact looks at up
to six sibling caches (most recently used first), and seeds from the best
one: the same commit if there is one, otherwise the nearest by commit
distance (at most 500 commits), a live checkout before an orphaned one. A
sibling whose shadow lock is held (it is building or running tests) is
skipped, never waited for; the chosen sibling's lock is held while Impact
compares and copies, so its shadow cannot change underneath.

One line in the output channel (and on stderr for the CLI) says what
happened, for example:

```
seeded from /src/app: map 287 classes, learned bindings, discovery 6 projects, helpers, build outputs (7086 files, 4924 MB, 8291 ms) in 9100 ms
```

`seeded-from.json` in the new cache keeps the details.

## What is shared, seeded, never shared

Everything below compares the new checkout with the sibling's shadow: the
files that differ are the commits between the two HEADs plus the
uncommitted changes on either side.

| State | Treatment | Why it is safe |
| --- | --- | --- |
| Helper builds | **shared** (`~/.impact/helpers/<helper>-<hash>`) | A pure function of the helper's own sources and flags. |
| Impact map rows | **seeded**, checked per row | A row (test class -> files its tests run) is kept as is when none of its files differ and no file unknown to the sibling's map appeared in the projects the test can reach. Any other row is widened to every `.cs` file of the test project and the projects it references, marked as seeded, and counts as unmapped, so the next map build recomputes it. A widened row can only select more tests, never fewer. |
| Learned bindings | **seeded** | Edges only ever add files to a selection; edges to files that do not exist here are dropped at the next map build. |
| Test lists (discovery) | **seeded** for projects whose whole project closure is identical | Requires the sibling's checkout to still exist and its row to still describe its files; the row is re-stamped for this checkout's files. |
| Shadow build outputs | **seeded**, the reusable part only | See below. |
| Build stamps, source digests, static-map stamp, overlay manifest | **never** | They describe one shadow's files and timestamps. |
| Hot-patch baselines (binlogs, complogs), coverage copies | **never** | They embed absolute paths of the other checkout; a baseline that does not match the PDBs it is applied to silently skips edits. |
| Last failures, locate cache | **never** | Per checkout; cheap to rebuild. |

### Build outputs

The new shadow gets a copy of the sibling shadow's `bin/obj` minus
everything that is not provably valid at the new location:

- **No compiled first-party output.** Every file named after one of the
  repository's projects or assemblies (`App.dll`, `App.pdb`,
  `App.deps.json`, `App.csproj.*` bookkeeping, generated `AssemblyInfo`,
  satellite assemblies, ...) and every binary under `obj` stays behind.
  Their PDBs record absolute source paths, and both the static map and hot
  patching read those paths. So every project still compiles once in the
  new shadow, exactly as a cold one does.
- **Nothing that mentions the sibling's location.** Each file is scanned
  for the sibling shadow's absolute path (as written and resolved, either
  separator, UTF-8 and UTF-16): restore outputs (`project.assets.json`,
  `nuget.g.props`), `FileListAbsolute.txt`, generated editorconfig,
  coverage source-root maps, a code generator's `#line` directives. MSBuild
  regenerates them for the new path. Restore runs once after the first
  sync, for the new location.
- **What remains is location-independent**: NuGet runtime assets copied
  into test output folders, code generator outputs (NSwag, OpenAPI
  clients), static web assets. Their timestamps are kept, and tracked
  source files whose content is identical in both trees get the sibling's
  timestamps. MSBuild's own up-to-date checks then reach the verdict they
  would reach in the sibling, which is the state a `git checkout` of this
  commit inside the sibling's shadow would leave behind; Impact does exactly
  that every time HEAD moves. Files that differ keep their new timestamps
  and rebuild.
- Build outputs are only seeded from a sibling shadow without untracked
  files (an extra input this tree lacks could leave a generator output
  looking current), into a shadow that has no outputs yet, and never as
  hard links (MSBuild and Impact replace output files, but other tools,
  e.g. coverlet's in-place instrumentation, write into them). A filesystem
  with copy-on-write clones (btrfs, XFS, APFS, ReFS) shares the blocks.

The guarantee that matters is unchanged: a test result is about the code
in the checkout. The seeded state can make the first build faster; it can
never make it skip a compilation.

### Measured

A real 18-project repository (287 test classes, NSwag code generation) and
the scaffolded large fixture, on Linux (tmpfs, no copy-on-write clones),
`bench/startup.mjs` without saves. The machine ran other build-heavy jobs
at the same time (load average 15 to 240), so single numbers vary by up to
2x; treat them as orders of magnitude.

Time until the tree is final and Impact is idle in a brand-new worktree:

| | before (0.5.0, cold) | seeding off (shared helpers only) | seeded |
| --- | --- | --- | --- |
| real repo, `--scenario cold` / `new-worktree` | 73 s, 134 s | 68 s, 61 s | 26 s, 25 s, 54 s |
| large fixture | 7.7 s | | 0.5 s (no dotnet process), 2.2 s with the restore |
| new cache on disk (real repo) | 6.9 GB | 7.0 GB | 6.8 GB |

The seeded worktree is ready without any build: its map and test lists
are seeded, so the first build happens on the first run. Its `prepare`
(about 25 s) is the worktree checkout, the build-output copy (8 to 10 s for
4.9 GB in 7,086 files) and one `dotnet restore`.

The build itself, a fresh worktree's solution build, interleaved A/B on the
real repo (seed time + build time): cold 80 s and 49 s; seeded 8.4 + 20.0 s
and 7.9 + 20.8 s. In every seeded build all 16 projects compiled (no
`CoreCompile` skipped), the 30 NSwag generations were skipped as up to date,
and afterwards no file in the new shadow contained the sibling's path.

`impact build-map` followed by `impact run <file>` in a new worktree: the
build-map times (before 100 s and 66 s, after 62 s and 161 s) were swamped
by the machine load; `run` took 4.5 to 6.7 s either way.

Disk: on a filesystem without copy-on-write clones the new shadow is as
big as a cold one, since most of it is NuGet assets that a build would copy
there anyway (5.9 GB of a measured 7.8 GB shadow was `bin/obj`, 77% of it
duplicate files). On btrfs, XFS (reflink), APFS or ReFS the seeded copy
shares blocks with the sibling. The orphan sweep keeps the number of
caches per repository at "checkouts that exist, plus at most one".

## Orphans

An agent that deletes its worktree after a task leaves an orphaned cache
(several GB). Whenever a checkout of the same repository opens, the caches
of siblings whose checkout is gone are removed, after the new checkout had
the chance to seed from them, and their shadow worktrees are unregistered
from the repository (`git worktree remove`, then `git worktree prune`). A
busy cache (lock held, a live Impact process using it) is skipped. The
daily prune ([cache.md](cache.md)) still handles everything else.

## Turning it off

| Setting | Environment (CLI too) | Effect |
| --- | --- | --- |
| `dotnetImpact.cache.seedFromSiblings` | `IMPACT_SEED=0` | No seeding at all. Helper builds stay shared. |
| `dotnetImpact.cache.seedBuildOutputs` | `IMPACT_SEED_BUILD=0` | Seed map, bindings and test lists, but let the first build start from empty `bin/obj`. |

## For agents using the CLI

The first `impact run` in a new worktree finds no map and creates one
before it runs anything: it creates the shadow (seeding it from a sibling
as described above, under the same switches), and unless the seeded map has
no row left to recompute, it builds the map with the seeded outputs,
recomputing only what the diff requires. Then it runs the affected tests and
returns a real result; the report carries `autoMap` (`built` or `seeded`).
Progress goes to stderr. `impact build-map` first still works and does the
same work up front. `--no-build-map` (or `IMPACT_NO_AUTO_MAP=1`) restores
the old behaviour (`not-verified`/`no-map`), and the hooks `impact init`
generates use it ([cli.md](cli.md#first-run-in-a-checkout-the-automatic-map-build)).
Two worktrees can run at the same time; each has its own shadow, lock and
build outputs.

## Hard-linked copy-local outputs (not enabled)

Most of a shadow's `bin` is NuGet runtime assets copied into every test
project's output folder. MSBuild can hard-link them instead
(`CreateHardLinksForCopyLocalIfPossible`), which would cut the disk use of
every shadow, seeded or not. It is not enabled:

- `CreateHardLinksForCopyLocalIfPossible` also links project references:
  a test project's copy of `App.dll` becomes the same file as `App`'s own
  output. The coverage fallback (coverlet) instruments first-party
  assemblies in place in the test output folder, which would then rewrite
  `App`'s build output, and anything that writes into a NuGet asset would
  rewrite the package cache for every repository.
- MSBuild's `Copy` (10.0.403, Linux) replaces a hard-linked destination
  instead of writing through it (checked), and Impact's own dependency
  fan-out now replaces files too, but Windows `CopyFile` semantics on hard
  links were not verified.

Measured on the real repository (clean solution build, same filesystem as
`~/.nuget/packages`, Linux): `bin/obj` took 5,137 MB beyond the package
cache with plain copies and 479 MB with
`-p:CreateHardLinksForCopyLocalIfPossible=true` (2,074 hard-linked files);
the build took 57 s vs 48 s. The saving is large, so it is worth enabling
once the hazards above are closed, for example by hard-linking only NuGet
assets (items with `NuGetPackageId` metadata) through a target Impact injects
into shadow builds, and by verifying Windows semantics.

# Cache

Each checkout gets `~/.impact/<repo>-<hash>/`, keyed by its path (set
`IMPACT_CACHE_DIR` to put the root elsewhere). Nearly all of it is
rebuildable: the shadow worktree with its build outputs, instrumented copies
for coverage, build logs. The impact map and learned bindings are small.

Shared by all checkouts:

- `~/.impact/helpers/<helper>-<source hash>/`: Impact's four helper
  programs, built once per helper version (not per repo), under a lock, and
  published by an atomic rename. A build is never rewritten; a new Impact
  version gets a new directory and the pruner drops old ones once unused for
  14 days.

A new checkout of a repository that already has a cache (a `git worktree`)
is seeded from it; see [worktrees.md](worktrees.md) for what is shared,
what is seeded and what never leaves its checkout.

## Layout of a checkout's cache

| Entry | What | Shared with other checkouts? |
| --- | --- | --- |
| `shadow/` | detached git worktree of the checkout, with its own `bin/obj` | never; its reusable build outputs can seed a new checkout's shadow |
| `impact-map.json` | test class -> files its tests execute | seeds a new checkout (rows checked against the diff) |
| `learned-bindings.json` | DI edges learned from coverage | seeds a new checkout |
| `discovery-cache.json` | test lists per project | seeds rows of projects whose code is identical |
| `own-stamps.json`, `build-stamp.json`, `source-digest.json`, `staticmap-stamp.json`, `overlay-manifest.json` | what this shadow was built from | never |
| `binlogs/`, `binlogs.json`, `baseline-dlls.json`, `hotpatch-hosts/` | hot-patch baselines (embed absolute paths) | never |
| `coverage-warm/` | instrumented copies | never |
| `cache-meta.json` | owner checkout, repository (git common dir), last use | never |
| `seeded-from.json` | what the first open seeded, from which sibling | never |

## Automatic cleanup

Once a day, in the background, Impact

- removes caches whose repository no longer exists;
- strips the rebuildable parts from repos not opened for `cache.staleDays`
  (map and learned bindings stay, so reopening is a rebuild, not a relearn)
  and removes the whole cache after `cache.removeAfterDays`;
- trims least recently used repos when the total exceeds `cache.maxSizeGb`,
  leaving alone any repo used within the last 7 days;
- drops outputs in the open repo's cache that nothing reads any more
  (deleted projects' build logs and coverage copies, retired target
  frameworks).

The repo you have open is never evicted, a cache another Impact process is
using is skipped, and the shadow is removed through `git worktree remove`
so your repo keeps no stale registration.

Caches of deleted checkouts of the same repository go sooner: whenever a
checkout opens, the caches of its siblings whose checkout no longer exists
are removed, after the new checkout had the chance to seed from them. An
agent that deletes its worktree after each task therefore leaves at most
one orphaned cache behind, not one per task until the daily prune. A
checkout on a volume that is merely unmounted is not treated as deleted.

## Settings

All under `dotnetImpact.*`; defaults shown.

| Setting | Default | What it does |
| --- | --- | --- |
| `cache.autoPrune` | `true` | Clean the cache up automatically. |
| `cache.staleDays` | `30` | Days without opening a repo before its rebuildable cache parts are removed. `0` disables. |
| `cache.removeAfterDays` | `180` | Days without opening a repo before its whole cache is removed. `0` disables. |
| `cache.maxSizeGb` | `20` | Size budget for all caches together; least recently used repos are trimmed first. `0` disables. |
| `fileCapture` | `true` | Record which test classes open which data files and run only those for a data-file change, when provably safe ([file-capture.md](file-capture.md)). `IMPACT_FILE_CAPTURE=0` turns it off for the CLI too. Its state is `file-edges.json` (kept like the map) and `capture/` (per-process records, removed with the shadow). |
| `cache.seedFromSiblings` | `true` | Seed a brand-new checkout's cache from another checkout of the same repository ([worktrees.md](worktrees.md)). `IMPACT_SEED=0` turns it off for the CLI too. |
| `cache.seedBuildOutputs` | `true` | Also seed the reusable shadow build outputs. `IMPACT_SEED_BUILD=0` turns it off for the CLI too. |

## By hand

**Impact: Show cache usage** and **Impact: Clear cache for this
repository** in the command palette, or from a terminal:

```
impact cache status               # per-repo sizes
impact cache prune --dry-run      # what a prune would remove
impact cache prune                # prune now (--stale-days <n>, --max-size-gb <n>)
impact cache clear                # remove this repository's cache
```

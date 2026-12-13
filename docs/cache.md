# Cache

Each repo gets `~/.impact/<repo>-<hash>/` (set `IMPACT_CACHE_DIR` to put the
root elsewhere). Nearly all of it is rebuildable: the shadow worktree with
its build outputs, instrumented copies for coverage, build logs, helper
builds. The impact map and learned bindings are small.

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

## Settings

All under `dotnetImpact.*`; defaults shown.

| Setting | Default | What it does |
| --- | --- | --- |
| `cache.autoPrune` | `true` | Clean the cache up automatically. |
| `cache.staleDays` | `30` | Days without opening a repo before its rebuildable cache parts are removed. `0` disables. |
| `cache.removeAfterDays` | `180` | Days without opening a repo before its whole cache is removed. `0` disables. |
| `cache.maxSizeGb` | `20` | Size budget for all caches together; least recently used repos are trimmed first. `0` disables. |

## By hand

**Impact: Show cache usage** and **Impact: Clear cache for this
repository** in the command palette, or from a terminal:

```
impact cache status               # per-repo sizes
impact cache prune --dry-run      # what a prune would remove
impact cache prune                # prune now (--stale-days <n>, --max-size-gb <n>)
impact cache clear                # remove this repository's cache
```

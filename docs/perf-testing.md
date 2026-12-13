# Performance testing

How to measure Impact's speed, and what CI enforces about it. The harness
itself is documented in [`bench/README.md`](../bench/README.md).

## The short version

| I want to... | run |
|---|---|
| check I did not break a fast path | `npm run bench:smoke` (about 2 minutes) |
| measure a reopened session | `node bench/startup.mjs` before and after, then `node bench/compare-startup.mjs` |
| measure the save loop / map build | `node bench/bench.mjs` before and after, then `node bench/compare.mjs` |
| run the unit and scenario tests | `npm test` |

## What CI enforces

Two jobs in `.github/workflows/ci.yml`:

**`test`** runs `npm test`: compile, then `scripts/run-tests.mjs`, which runs
`node --test` over `out/test/*.test.js` with an isolated cache root (below).

**`bench-smoke`** runs `npm run bench:smoke`: both benches on the small
scaffold fixture, checked for behaviour. It fails when

- a bench errors, or an edit or save does not come back green
- an edit after the warm-up misses the fast path, or starts a `dotnet` process
- `buildMap` on an unchanged tree builds, or recomputes the static map
- a warm reopen (nothing changed while the editor was closed) starts a
  `dotnet` process before it is ready, has to rebuild the map, reports files
  as changed, or builds a different tree than the previous session
- the second save of a session misses the fast path
- one of three ceilings is exceeded: warm reopen ready 5 s, unchanged
  `buildMap` 2 s, steady edit cycle 4 s. On the small fixture these measure
  about 30 ms, 5 ms and 130 ms; the ceilings exist to catch a warm path that
  silently fell back to a build, and are far too loose to catch drift.

Both jobs install the .NET 10 SDK into its own directory with
`actions/setup-dotnet` instead of using the runner's default. Hosted runners
moved to SDK 11 in December 2026, and under it `npm test` and `bench.mjs` hang
instead of failing (`bench.mjs` never finishes its first pass). Until that is
understood, CI measures Impact on the SDK its fixtures target. Each bench step
inside the smoke run is killed after 12 minutes so a hang reports as a failed
check, and the jobs have their own timeouts.

CI does **not** compare milliseconds between commits. Hosted runners are too
noisy for that, and a threshold tight enough to mean something would flake.
The results (`bench.json`, `startup.json`, `smoke.json`) are uploaded as the
`bench-smoke` artifact for reference.

## Counts before milliseconds

Both benches record how many processes each phase starts (`spawns` in the
JSON: `dotnet`, `git`, other), by wrapping `child_process` before the product
code loads (`bench/spawns.mjs`; nothing in `src/` is instrumented). A warm
path is one that does not start a compiler, a build or a test host, so "0
dotnet processes before ready" is the precise statement of what a tuning PR
must not break, and it reads the same on a laptop, on CI, and on a machine
running three other builds.

When a number is needed, follow the protocol in `bench/README.md`: same
fixture, same machine, same session, at least three runs, report the median of
the steady runs, and paste the `compare*.mjs` table into the PR.

## Measuring a startup change

```bash
node bench/scaffold.mjs /tmp/fixture large
git switch master && npm run compile
node bench/bench.mjs   --root /tmp/fixture --runs 1 --edits 1
node bench/startup.mjs --root /tmp/fixture --label before --runs 5 --out /tmp/before.json
git switch my-branch && npm run compile
node bench/startup.mjs --root /tmp/fixture --label after  --runs 5 --out /tmp/after.json
node bench/compare-startup.mjs /tmp/before.json /tmp/after.json
```

Set `IMPACT_CACHE_DIR=/tmp/bench-cache` for all four commands to keep the
fixture's cache out of `~/.impact`.

## Test isolation

Every `Runner` keeps its state (shadow worktree, helper builds, map, stamps)
in a per-repo cache directory, `~/.impact/<repo>-<hash>`. Tests create a
temporary repo per scenario, and most never removed its cache, so each run
left directories behind in the developer's real cache root.

- `IMPACT_CACHE_DIR` overrides the root (`cacheRoot()` in `src/core/util.ts`).
  It is read on every call; unset or empty means `~/.impact`.
- `npm test` goes through `scripts/run-tests.mjs`, which points
  `IMPACT_CACHE_DIR` at a fresh temp directory, removes it when the run ends
  (pass, fail or Ctrl-C), and runs `git worktree prune` in the fixture repos
  that are still around so they do not keep pointing at the deleted shadow.
- The script lists `~/.impact` before and after. New entries fail the run
  under `CI`; locally they are reported only, since another window may have
  made them. `~/.impact/dc-tool` (the shared `dotnet-coverage` install) is
  exempt: it is a tool cache, not per-repo state, and reinstalling it per run
  would need the network every time.
- Single files: `npm test -- out/test/map.test.js`, or after a compile
  `node scripts/run-tests.mjs out/test/map.test.js`. Calling `node --test`
  directly still works but writes to `~/.impact` again.
- `IMPACT_KEEP_TEST_CACHE=1` keeps the cache root for a post-mortem.

Directories leaked by earlier runs can be listed and removed with

```bash
npm run clean:test-caches              # dry run: counts and sizes
npm run clean:test-caches -- --delete  # remove them
```

It only touches directories named like a `mkdtemp` test fixture
(`impact-<name>-<6 chars>-<hash>`) whose source repo can be identified and no
longer exists. Real repo caches are never candidates.

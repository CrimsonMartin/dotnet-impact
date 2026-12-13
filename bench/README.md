# Performance bench

Drives the real `Runner` / `HotPatcher` / `SessionRunner` stack against a
scaffolded large .NET solution and times the operations a user feels on a big
repo. All tuning work in this repo must measure with this harness before/after
and keep only meaningful wins.

Three entry points:

| script | what it is for |
|--------|----------------|
| `bench.mjs` | steady-state operations in a live session (map build, edit cycle, refresh); compare with `compare.mjs` |
| `startup.mjs` | a REOPENED session, phase by phase, plus its first two saves; compare with `compare-startup.mjs` |
| `smoke.mjs` | pass/fail guard on the small fixture, run by CI (`npm run bench:smoke`); see [Smoke guard](#smoke-guard) |

Both benches record process counts next to milliseconds (`spawns.mjs` wraps
`child_process` before the product code loads): how many `dotnet` / `git`
processes a phase started. On a shared machine the counts are the part of the
output that is reproducible.

## Fixture

`scaffold.mjs` generates a solution with **simple code, complex impact**:
every method is a one-liner, but the reference graph is multi-layered — deep
`Work()` call chains, high fan-in hub types (god-percent cap), a project-level
cycle across domains, interface fan-out, inlined enum constants (name-graph
union blind spot), generic `Box<T>`/`Pair<T,U>` instantiations (MethodSpec
edges), and convention-based reflection DI (invisible to static analysis).
`Core.Support.Do` is the hot-edit target: a trivial method body called by every
test class.

| size | projects | classes |
|------|----------|---------|
| small | 5 | ~60 (sanity/debug) |
| large | 17 | ~1700 (the "large dotnet repo" target) |

## Running

The bench needs `dotnet` (10.x) + `node` (>=18). The host may lack dotnet — run
inside the cached devcontainer image:

```bash
# 1. one container per concurrent bench (unique name!), repo copied in
docker run -d --name impact-bench-<you> mcr.microsoft.com/devcontainers/dotnet:10.0 sleep infinity
docker exec impact-bench-<you> bash -lc '
  apt-get update -qq && apt-get install -y -qq nodejs npm git >/dev/null 2>&1
  git config --global --add safe.directory /tmp/impact
  git config --global --add safe.directory /tmp/fixture
  # copy the repo in: on the host, tar it to a file, then
  #   docker cp <tarfile> impact-bench-<you>:/tmp/impact-repo.tar
  # (a bind mount of the repo also works if the container can see the path)
  mkdir -p /tmp/impact && tar -xf /tmp/impact-repo.tar -C /tmp/impact
  cd /tmp/impact && npm ci --cache /tmp/npm-cache && npm run compile
'

# 2. scaffold + run (inside the container)
docker exec impact-bench-<you> bash -lc '
  cd /tmp/impact
  node bench/scaffold.mjs /tmp/fixture large
  node bench/bench.mjs --root /tmp/fixture --ext /tmp/impact --label <label> --runs 3 --edits 10 --out /tmp/<label>.json
'

# 3. fetch results + tear down
docker cp impact-bench-<you>:/tmp/<label>.json ./bench/results/<label>.json
docker rm -f impact-bench-<you>
```

`--runs 3`: pass 1 is cold (fresh shadow + discovery cache), passes 2–3 are
steady-state; reported `steady_median_ms` uses passes 2+.

## Measurement protocol (mandatory for tuning PRs)

1. **Same fixture**: identical `scaffold.mjs` output (re-scaffold per run).
2. **Same container image**, same host, no other heavy jobs running.
3. **≥3 runs per label** (`--runs 3`), report the steady-state median.
4. **Both labels in the same environment session** (baseline → change, back to
   baseline if in doubt) — never compare numbers from different days/machines.
5. **Correctness gate**: the full `npm test` suite (in-container) must pass,
   and `fastpath hits` must not drop for `edit_cycle`.
6. `compare.mjs` produces the table that goes in the PR body.

## Ops measured

| op | what it covers |
|----|----------------|
| `prepare` | shadow ensure + overlay sync (fresh Runner) |
| `projectGraph` | first `buildProjectGraph` |
| `discoverAll` | solution build + parallel `--list-tests` |
| `buildMap` | static IL map helper over all assemblies |
| `computeAffected_100` | 100 random changed-file queries |
| `resync` | per-save `prepare()` with one dirty file |
| `edit_cycle` | N real method-body edits through the fast path (per-edit wall time, fastpath hits) |
| `refreshPending_2` | classic-coverage refresh of 2 classes |

## Startup bench

`startup.mjs` mirrors `extension.ts` `activate()` for a repo Impact has already
seen (the header of the file lists the phases). It needs warm caches, so run
`bench.mjs` once first:

```bash
node bench/scaffold.mjs /tmp/fixture large
node bench/bench.mjs   --root /tmp/fixture --runs 1 --edits 1          # warm the caches
node bench/startup.mjs --root /tmp/fixture --label before --runs 5 --out /tmp/startup-before.json
# ...switch branch, npm run compile...
node bench/startup.mjs --root /tmp/fixture --label after  --runs 5 --out /tmp/startup-after.json
node bench/compare-startup.mjs /tmp/startup-before.json /tmp/startup-after.json
```

`compare-startup.mjs` prints two Markdown tables for the PR body: phase medians
(sessions 2..N) with a noise/faster/SLOWER verdict, and the counts (dotnet
processes before ready, classes missing from the map, files reported changed
while closed, fast-path hits per save). A count that moved is a behaviour
change; a millisecond delta under 5% or 5 ms is reported as noise.

`--scenario` picks what happened while the editor was closed (applied before every session; default `warm`):

| scenario | what changed while closed |
|----------|---------------------------|
| `warm` | nothing |
| `cold` | first open ever (the per-repo cache is deleted before each session) |
| `session-edit` | nothing since the last session, in which two test projects were edited and rebuilt by saves |
| `edit-test` | one `.cs` in a test project |
| `edit-src` | one `.cs` in a non-test project |
| `commit` | one committed `.cs` edit (HEAD moved) |
| `touch-fixture` | a content file (`.xml`/`.json`/`.txt`) in a test project |

```bash
node bench/startup.mjs --root /tmp/fixture --scenario edit-test --no-saves --startup-run --runs 5 --out /tmp/edit-test.json
```

`ready_ms` is the time until the tree is final; `startup_run` (with
`--startup-run`) is the affected-test run the extension starts for files that
changed while closed, and `verified_ms` their sum; `confirm` is the
background framework listing that follows a metadata-first discovery
(`--authoritative` makes discovery wait for the framework listing instead).
Medians of sessions 2..N; run both labels back to back, other load on the
machine moves these numbers a lot.

## Smoke guard

```bash
npm run bench:smoke          # compile + node bench/smoke.mjs
```

Scaffolds the small fixture into a temp directory with its own cache root
(`IMPACT_CACHE_DIR`), runs `bench.mjs --runs 2 --edits 3` and
`startup.mjs --runs 3`, then checks behaviour:

- both benches exit 0; every edit and save passes
- every edit after the warm-up takes the fast path and starts no `dotnet`
  process
- `buildMap` on an unchanged tree neither builds nor recomputes the static map
- a warm reopen (sessions 2..N) starts no `dotnet` process before it is ready,
  finds the map complete (`buildMap` skipped), reports no changes while closed,
  and builds the same tree as session 1
- the second save of every session takes the fast path
- three ceilings set roughly 10x above what a loaded machine measures (warm
  reopen ready, unchanged `buildMap`, steady edit cycle): they catch a warm
  path falling back to a build, not drift

Results land in `bench/results/smoke/` (`bench.json`, `startup.json`,
`smoke.json`); CI uploads them as the `bench-smoke` artifact. `--keep` leaves
the temp directory for inspection. If a tuning PR legitimately changes one of
these facts (say, a warm-up that deliberately starts hosts before ready), change
the check in `smoke.mjs` in the same PR and say why.

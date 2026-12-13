# Impact in CI: affected-only test runs on PR diffs

The impact map answers "which tests does this diff affect" — the same answer
that powers save-time runs in the editor. In CI it means a PR build runs the
affected slice in seconds while a full run stays on merge/main.

The loop:

```
impact build-map --if-missing            # no-op when the cache restored a map
impact run --base <PR base sha> --strict # affected tests only; non-zero on failure
```

`--strict` (alias `--ci`) flips the CLI's hook-safety rule: locally, a
missing map or a busy shadow warns and exits 0 so a commit is never blocked
on infrastructure — in a pipeline that same soft skip would green-light an
untested PR, so `--strict` exits 3 with the reason instead. Exit codes: 0 =
affected tests passed or nothing affected, 1 = test or build failures, 2 =
usage, 3 = not verified (missing map, busy shadow, timeout, a `--base` that
can't be diffed in a shallow clone, ...). With `fetch-depth: 0` the PR base
is always diffable. Full reference: [cli.md](cli.md).

## Getting the CLI onto a runner

The CLI is published to npm as `dotnet-impact` (bins: `impact`,
`dotnet-impact`). Pin the version you tested with:

```yaml
- uses: actions/setup-node@v5
  with:
    node-version: 24
- run: npm install -g dotnet-impact@<version>
# then: impact <command>
```

`impact init --ci github` writes the workflow below (with the version you
have installed) to `.github/workflows/impact.yml`.

Fallback, for a commit that is not released yet: build it from a checkout
(about 20s, cacheable like any npm dep):

```yaml
- uses: actions/checkout@v5
  with:
    repository: CrimsonMartin/dotnet-impact
    ref: <tag or sha>
    path: .impact-cli
- run: npm ci --prefix .impact-cli && npm run compile --prefix .impact-cli
# then: node .impact-cli/out/cli.js <command>
```

## Complete workflow

```yaml
name: affected-tests
on: pull_request

jobs:
  affected:
    runs-on: ubuntu-latest
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0          # --base needs the PR base commit reachable

      - uses: actions/setup-dotnet@v5
        with:
          dotnet-version: 10.0.x
      - uses: actions/setup-node@v5
        with:
          node-version: 24
      - run: npm install -g dotnet-impact@<version>

      # All impact state lives under ~/.impact/<repo>-<hash>. The hash covers
      # the absolute checkout path, which is stable on GitHub runners
      # (/home/runner/work/<repo>/<repo>), so the cache lines up run to run.
      # The shadow git worktree is excluded: it wires absolute paths into the
      # previous runner's checkout and must be recreated fresh instead.
      - name: Restore impact map
        uses: actions/cache@v4
        with:
          path: |
            ~/.impact
            !~/.impact/*/shadow
          key: impact-${{ runner.os }}-${{ hashFiles('**/*.csproj', '**/*.sln', '**/*.slnx') }}
          restore-keys: impact-${{ runner.os }}-

      - name: Build impact map (first run only)
        run: impact build-map --if-missing

      - name: Run affected tests
        run: impact run --base ${{ github.event.pull_request.base.sha }} --strict
```

The first PR on a cold cache pays the map build (a full solution build plus
the static map — roughly your build time plus seconds); every run after that
restores the map and goes straight to the affected slice. Rows refresh as
project files change via the `restore-keys` prefix fallback.

## Falling back to the full suite instead of building the map in-PR

If you'd rather never pay a map build inside a PR job, branch on
`affected --format json` — `mapReady: false` means the cache was cold:

```yaml
      - name: Select affected tests
        id: select
        run: |
          impact affected --base ${{ github.event.pull_request.base.sha }} --format json > affected.json
          echo "mapReady=$(jq -r .mapReady affected.json)" >> "$GITHUB_OUTPUT"

      - name: Run affected tests
        if: steps.select.outputs.mapReady == 'true'
        run: impact run --base ${{ github.event.pull_request.base.sha }} --strict

      - name: Full suite (cold map)
        if: steps.select.outputs.mapReady != 'true'
        run: dotnet test
```

and refresh the map on a schedule or on merge to main (`impact build-map
--refresh` under the same cache key).

The JSON shape: `{ "mapReady": bool, "classes": [FQNs], "projects":
[names run in full for unmapped files], "changedFiles": [repo-relative] }`.
Empty `classes` + `projects` with `mapReady: true` genuinely means nothing is
affected.

## Keep a full run somewhere

Affected selection is a bet on the map plus the fallback rules (see "Known
blind spots" in the README: reflection-by-name, config files, source
generators). Keep an unconditional `dotnet test` on merge to main or nightly
— impact narrows the inner loop; it doesn't replace the last line of defense.

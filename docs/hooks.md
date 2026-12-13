# Impact in git hooks

`impact run` is safe in a hook: failing tests or a broken build exit 1 and
stop the commit or push; infrastructure (no impact map yet, another impact
run holding the shadow worktree) prints a warning and exits 0, so a commit
is never blocked on something that is not your code. Skip a hook once with
`git commit --no-verify` / `git push --no-verify`.

Install the CLI first (`npm install -g dotnet-impact`, or use
`npx --yes dotnet-impact` wherever `impact` appears) and build the map once
with `impact build-map` (or a first `impact run` by hand, which builds it).
The generated hooks pass `--no-build-map`: `impact run` builds a missing
map by default, which takes about a solution build plus test discovery,
and a commit should not wait for that. Without a map a hook warns and lets
the commit through, as before. (Hooks written by an older `impact init`
lack the flag; re-run `impact init` with the same options to update them.
An existing lint-staged task is kept as it is.) Every option below can be previewed with
`--dry-run`; `impact init` never overwrites a file it did not write without
showing the diff and being given `--force`.

Which selection to use:

| hook | command | selects |
|---|---|---|
| pre-commit | `impact run --staged --no-build-map` | the index only |
| pre-commit via a framework | `impact run --no-build-map <files>` | the files the framework passes |
| pre-push | `impact run --no-build-map` | everything the branch changed (auto-detected base...HEAD) plus uncommitted edits |

A pre-commit run is an incremental build plus the affected tests, so seconds
to tens of seconds; if that is too slow for every commit, use pre-push.
Hooks never start the `impact serve` daemon; when one is already running for
the repo (say, started by an agent), it serves the hook's run, with the same
result and exit code ([serve.md](serve.md)).

## Plain git hook

```
impact init --git-hook pre-commit     # or: --git-hook pre-push
```

writes `.git/hooks/pre-commit` (or wherever `core.hooksPath` points, e.g. a
committed `.githooks/` or husky's `.husky/`), executable:

```sh
#!/bin/sh
# impact:managed
...
exec impact run --staged --no-build-map
```

An existing hook that impact did not write is left alone; init prints the
line to add to it. GUI git clients sometimes run hooks with a reduced PATH;
if `impact` is not found there, re-run init with `--command` and an absolute
path or the npx form.

## lint-staged (husky)

```
impact init --lint-staged
```

adds a task to the `lint-staged` key of `package.json` when there is one,
else to `.lintstagedrc.json` (created if missing):

```json
{ "*.{cs,csproj,props,targets,sln,slnx}": "impact run --no-build-map" }
```

lint-staged appends the staged files to the command, so impact runs exactly
the tests those files affect. An existing task for the same glob is kept
and impact is appended after it. lint-staged itself runs from a pre-commit
hook (`npx husky init` and `npx lint-staged` in `.husky/pre-commit`); init
does not install husky. Configs in JavaScript or YAML are not edited: init
prints the task to add.

## pre-commit (pre-commit.com)

```
impact init --pre-commit-config
pre-commit install
```

appends a local hook to `.pre-commit-config.yaml` (or creates the file),
between `# impact:begin` / `# impact:end` markers that later runs update:

```yaml
repos:
  # impact:begin (managed by `impact init`)
  - repo: local
    hooks:
      - id: impact
        name: impact (affected .NET tests)
        entry: impact run --no-build-map
        language: system
        files: '\.(cs|csproj|props|targets|sln|slnx)$'
        pass_filenames: true
        require_serial: true
  # impact:end
```

`require_serial: true` matters: without it pre-commit splits the file list
into parallel batches, each of which would queue for the shadow worktree and
pay its own build. If the config has another top-level key after `repos:`,
init does not guess where to insert and prints the block instead.

## Exit codes

0 passed or nothing affected (or, without `--strict`, nothing could be
verified: the warning is on stderr); 1 tests or build failed; 2 bad command
line. Hooks deliberately do not pass `--strict`. CI does: see
[ci.md](ci.md). For agents, see [agents.md](agents.md).

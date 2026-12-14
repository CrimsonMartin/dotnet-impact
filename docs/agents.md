# Impact for AI coding agents

An agent that edits C# wants one thing after each edit: did that break
anything? `impact run <files>` answers it with the tests the edit can affect,
not the whole suite, and says so in a JSON object the agent can act on.

## Install

```
npm install -g dotnet-impact     # puts `impact` (and `dotnet-impact`) on PATH
impact build-map                 # optional: the first `impact run` builds the map itself
```

Without a global install every command below also works as
`npx --yes dotnet-impact <command>`. Needs the .NET SDK, git and Node 18+.

## The contract

```
impact run [files...] --strict --format json [--timeout <s>] [--wait-lock <s>]
```

prints exactly one JSON object on stdout (full reference: [cli.md](cli.md)):

```json
{
  "schema": 1,
  "status": "failed",
  "summary": { "passed": 41, "failed": 1, "skipped": 0, "durationMs": 5321 },
  "failures": [
    { "test": "Shop.Tests.CartTests.Total_includes_tax", "class": "Shop.Tests.CartTests",
      "message": "Assert.Equal() Failure: Expected 107, Actual 100",
      "file": "tests/Shop.Tests/CartTests.cs", "line": 27 }
  ],
  "buildErrors": [],
  "ranClasses": ["Shop.Tests.CartTests"],
  "fallbackProjects": [],
  "changedFiles": ["src/Shop/Cart.cs"]
}
```

What the agent should do with it:

| exit | `status` | meaning | do |
|---|---|---|---|
| 0 | `passed` | every affected test passed | carry on |
| 0 | `nothing-affected` | no test depends on the change | carry on |
| 1 | `failed` | affected tests fail | fix what `failures` lists (`file`/`line` point at the test); change the test only when the behaviour change is intended |
| 1 | `build-failed` | the code does not compile; no tests ran | fix `buildErrors` first |
| 3 | `not-verified` | nothing was verified; `reason` says why | `no-map` (only with `--no-build-map`, or no test projects): run `impact build-map` once. `lock-busy`: another run holds the shadow worktree, retry (or pass `--wait-lock`). `timeout`: retry with a larger `--timeout` or fewer files; when `detail` names the test-run timeout, a test hangs. `no-results`: selected tests reported no result (a test host died, or a class renamed since the map was built). Never report the change as tested |
| 2 | – | bad command line | fix the command |

`--strict` (alias `--ci`) is what makes "not verified" a distinct exit 3.
Without it, infrastructure problems exit 0 so a git hook never blocks a
commit, which is the wrong default for an agent.

Which files to pass:

- after an edit: the files just edited (`impact run src/Shop/Cart.cs --daemon`);
- before declaring work done: no files, which selects everything the branch
  changed plus uncommitted edits (`impact run --strict --format json`).

Selection is a bet on the impact map (see "Known blind spots" in the
README). When a change is reflection- or configuration-driven, also run
`dotnet test` on the project.

### A new worktree

Each checkout has its own cache, so the first `impact run` in a new git
worktree finds no impact map. It builds one first (seeded from another
checkout of the same repository when possible, [worktrees.md](worktrees.md))
and then answers as usual: a real `passed`/`failed`/`build-failed`, with
`"autoMap": {"action": "built" | "seeded", "classes": ..., "durationMs": ...}`
in the report. That one run takes about a solution build plus test
discovery longer (minutes on a large repository); its progress goes to
stderr (`impact map [42s]: ...`), never to stdout. Give it a generous
`--timeout`: if the budget runs out during the map build the result is
`not-verified`/`timeout`, and the next run continues from what finished.
Two runs started at once in the same worktree build the map once (the
second waits up to `--wait-lock`). `--no-build-map` or
`IMPACT_NO_AUTO_MAP=1` keeps the old answer (`not-verified`/`no-map`)
instead.

## The daemon (`impact serve`)

Per-edit runs are what `impact serve` exists for. `impact run --daemon` (or
`IMPACT_DAEMON=1`) starts a per-repo daemon when none is running and hands
the run to it; the daemon keeps warm test hosts and a hot-patch delta
service, so a method-body edit comes back in about 0.4 s instead of a build
plus `dotnet test` (2.7 s on the large bench fixture; the first daemon
request pays about 7.5 s). Output, JSON and exit codes are those of an
in-process run, and a daemon that cannot start or fails mid-run makes the
CLI run in-process instead, within the same `--timeout`: never a result the
daemon did not produce.

The cost is memory: about 0.9 GB resident (daemon, delta service, session
helper, one ~100 MB testhost per test project) until `impact serve --stop`
or 15 idle minutes. `impact serve --status` shows it. Details:
[serve.md](serve.md).

Git hooks and CI do not start a daemon (a running one still serves their
runs); only the agent recipes here use `--daemon`.

## Claude Code

```
impact init --claude-code --dry-run    # review
impact init --claude-code
```

writes two things:

1. a PostToolUse hook in `.claude/settings.json` (merged into what is
   there; a second run changes nothing):

   ```json
   {
     "hooks": {
       "PostToolUse": [
         {
           "matcher": "Edit|MultiEdit|Write",
           "hooks": [
             { "type": "command", "command": "impact hook claude-code --timeout 240", "timeout": 330 }
           ]
         }
       ]
     }
   }
   ```

2. a marked section in `CLAUDE.md` telling the agent what the hook does and
   what to run before finishing (later `impact init` runs update the section
   in place and leave the rest of the file alone).

`impact hook claude-code` reads the hook input Claude Code writes to stdin
and does nothing unless `tool_input.file_path` is a `.cs`, `.csproj`,
`.props`, `.targets`, `.sln` or `.slnx` file inside a git repository and
under a .NET project or solution, a build settings file
(`Directory.Build.props`/`.targets`/`.rsp`, `Directory.Packages.props`,
`global.json`, `nuget.config`, `.editorconfig`, `.globalconfig`) with a .NET
project or solution at or below it, or any other file inside a .NET project
or taken in by a project's item (a link or glob from elsewhere), whatever
its extension (not under `bin/`, `obj/`, `node_modules/`, `packages/` or
`.vs/`; and unless a project item names it, not in a dot directory, not
documentation such as `README.md` or `LICENSE` at a project root, not a dot file such as
`.gitignore`, and not a JavaScript toolchain file such as `package.json` or
`tsconfig.json`). For those it runs
`impact run <that file> --strict --format json --timeout <s> --wait-lock <s> --daemon --no-build-map`
and answers in the hook output format:

- tests failed or the build broke: `{"decision": "block", "reason": "..."}`
  with a compact list (test, file:line, first line of the message; capped),
  which Claude Code places next to the edit's result;
- tests passed or the edit could not be verified: one line of
  `hookSpecificOutput.additionalContext`, no block;
- no impact map yet (a new worktree): the hook does not build it (it runs
  with `--no-build-map`; a map build takes minutes, too long for a per-edit
  hook). Its context line says so and tells the agent to run `impact run`
  once, which builds the map; later edits are verified as usual;
- nothing affected: no output.

It always exits 0 when it has a result, because Claude Code only reads hook
JSON on exit 0; exit 1 means the hook itself failed (bad stdin) and is shown
to the user, not the agent. The settings `timeout` is the hook's limit in
seconds; impact's own `--timeout` is 90 s lower (a timed-out run gets 45 s
to wind down, then the hook still needs to answer), so impact reports the
timeout instead of being killed. 240 s leaves ample room for the slow first
request that starts the daemon and builds its helpers.

The hook uses the daemon by default (see above): the first edit of a session
starts it, the following ones are hot patches. To keep the ~0.9 GB free,
install the hook without it: `impact init --claude-code --no-daemon` writes
`impact hook claude-code --timeout 240 --no-daemon`, and every edit then
pays an incremental build plus `dotnet test`.

References (Claude Code hooks documentation,
<https://code.claude.com/docs/en/hooks>, formerly
docs.claude.com/en/docs/claude-code/hooks): the settings schema (event →
matcher group → `{type, command, timeout}`), the PostToolUse input
(`tool_name`, `tool_input.file_path`, `tool_response`, `cwd`), exit-code
semantics (JSON parsed on exit 0; exit 2 shows stderr to Claude; other codes
are non-blocking errors) and the PostToolUse decision fields (`decision:
"block"` + `reason`, `hookSpecificOutput.additionalContext`).

The command in the generated files is `impact` when the running CLI is the
one on PATH, otherwise `npx --yes dotnet-impact`; pass `--command <cmd>` to
choose (say, `node tools/impact/out/cli.js`).

## pi

The `dotnet-impact` npm package is also a [pi](https://pi.dev) package: it
carries a pi extension next to the CLI, so one install gives pi both.

```
pi install npm:dotnet-impact        # every project (~/.pi/agent/settings.json)
pi install -l npm:dotnet-impact     # this project only (.pi/settings.json)
impact init --pi                    # same as -l, merged into .pi/settings.json (--dry-run, --force as usual)
```

A project entry is installed and loaded once you trust the project in pi.
To try it for one session: `pi -e npm:dotnet-impact`. The extension runs the
package's own `out/cli.js`, so `impact` does not have to be on PATH (it falls
back to `impact` on PATH when loaded from elsewhere). Needs the .NET SDK and
git, like the CLI.

What it does:

- **After edits.** When pi's `edit` or `write` tool changes a `.cs`,
  `.csproj`, `.props`, `.targets`, `.sln` or `.slnx` file that is inside a
  git repository and under a .NET project or solution, a build settings
  file such as `Directory.Build.props`, `Directory.Packages.props` or
  `global.json` (the same list as the Claude Code hook), or any other file
  under a .NET project or taken in by a project's item (with the same
  exclusions as the Claude Code hook), the file is queued.
  When the assistant message's tool calls have all finished (pi's
  `turn_end`, before the next model request), the queue runs once per
  repository: `impact run <files> --strict --format json --timeout 180 --wait-lock 180 --no-build-map`.
  Several edits in one message are one run; runs for one repository never
  overlap (they queue, and `--wait-lock` waits for any other impact process
  holding the shadow worktree).
- **What the model sees.** Failures and build errors come back as one
  message in the conversation (a pi custom message, shown in the transcript),
  the same compact list the Claude Code hook gives:

  ```
  impact: 7 of 10 affected test(s) failed after the edit to src/Domain0/D0_7.cs.
  - T0.T0_0Tests.Works (src/Domain0/D0_7.cs:8): System.FormatException : The input string 'boom' was not in a correct format.
  ...
  ```

  ```
  impact: the build failed after the edit to src/Cart.cs; affected tests did not run.
  - src/Cart.cs(12,5): CS1002 ; expected
  ```

  A pass or "nothing affected" costs no tokens: nothing is added, the pi
  footer shows `impact: 10 passed`. The one exception is the first pass
  after a failure in that repository, so the model knows the failure is
  gone: `impact: the affected tests pass again after the edit to src/Domain0/D0_7.cs (10 passed).`
- **Not verified never nags.** Without an impact map (a new worktree) the
  per-edit run does not build one; the model gets this note once per
  session, and the agent typically calls the tool right away:

  ```
  impact: this checkout has no impact map yet, so edits are not being tested. Call the impact_run tool once (the user can type /impact) to build it: about a solution build plus test discovery. Later edits are then tested automatically.
  ```

  A timeout, a busy lock, no dotnet and the like only show in the footer
  (`impact: not verified (timeout)`). Without any CLI, the user (not the
  model) gets one warning per session.
- **On demand.** `/impact [files...]` runs the tests affected by the given
  files, or with none by everything the branch changed plus uncommitted
  edits, and posts the result in the transcript (the model sees it too; no
  turn starts). In .NET repositories the extension also registers an
  `impact_run` tool (optional `files`) so the agent can do the same before
  it finishes. Both may build a missing map (timeout 900 s).
- **Not in the way.** Outside a git repository, outside a .NET project, for
  other file types and for edits made through `bash` it does nothing; the
  tool is not registered in repositories without a `.sln`, `.slnx` or
  project file in their top three levels, so other sessions pay no tokens
  for it. `Esc` cancels a run (the files are retried at the next turn end).
  After a restart or `/resume` the extension picks up the failing state and
  the no-map note from the session.

The daemon: unlike the Claude Code hook, the extension does not pass
`--daemon`, because installing a pi package is not a decision to keep
~0.9 GB resident. A running `impact serve` daemon serves its runs anyway;
set `IMPACT_DAEMON=1` in pi's environment to have the first run start one
(and `IMPACT_NO_DAEMON=1` to bypass it), exactly as for `impact run`.

| Variable | |
|---|---|
| `IMPACT_PI=0` | disable the extension (no events, command or tool) |
| `IMPACT_PI_TIMEOUT` | `--timeout`/`--wait-lock` seconds of the per-edit run (default 180) |
| `IMPACT_PI_EXPLICIT_TIMEOUT` | the same for `/impact` and `impact_run` (default 900) |

References (pi documentation, `docs/extensions.md` and `docs/packages.md`
of `@earendil-works/pi-coding-agent`, checked against pi 1.10.0): the
`tool_result` and `turn_end` events, `turn_end` returning `custom_message`
entries and `continue`, `pi.registerCommand`, `pi.registerTool` with a JSON
Schema, `pi.sendMessage`, and the package manifest (`pi.extensions`, the
`pi-package` keyword, host packages as peer dependencies, which this
extension avoids by importing nothing from pi).

## Other agents (AGENTS.md)

```
impact init --agents-md
```

adds the same instructions, without the hook paragraph, as a marked section
in `AGENTS.md`, the shared instructions file many coding agents read
(<https://agents.md>). The agent runs `impact run <edited files> --daemon --strict --format json`
itself.

## Cursor, Copilot and other rule files

There is no init option for these; paste the AGENTS.md section into the
tool's rules file (`.cursor/rules/impact.mdc`, `.github/copilot-instructions.md`,
`.windsurfrules`, ...). The essential lines:

```markdown
After editing C# or project files, run `impact run <edited files> --daemon --strict --format json`.
Before finishing, run `impact run --strict --format json`.
Exit 0: verified. Exit 1: fix `failures` / `buildErrors`. Exit 3 (`not-verified`):
no tests ran — `no-map` → `impact build-map`; `lock-busy` → retry; `timeout` → retry
with a larger `--timeout`. Never claim the change is tested on exit 3.
The first run in a new worktree builds the impact map first (minutes on a large repo).
```

## Cost

Each `impact run` without a daemon is an incremental build of the affected
projects plus a `dotnet test` of the affected classes in the shadow
worktree: seconds to tens of seconds, depending on the solution. The first
run in a checkout without a map also builds the map (a full solution build
plus test discovery, less when seeded from another worktree); run
`impact build-map` up front to pay that outside the agent's loop.
With the daemon, a method-body edit is a hot patch into warm test hosts
(about 0.4 s); edits the hot patcher refuses take the build path inside the
daemon (seconds).

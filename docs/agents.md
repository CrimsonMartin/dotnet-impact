# Impact for AI coding agents

An agent that edits C# wants one thing after each edit: did that break
anything? `impact run <files>` answers it with the tests the edit can affect,
not the whole suite, and says so in a JSON object the agent can act on.

## Install

```
npm install -g dotnet-impact     # puts `impact` (and `dotnet-impact`) on PATH
impact build-map                 # once per repo: builds the impact map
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
| 3 | `not-verified` | nothing was verified; `reason` says why | `no-map`: run `impact build-map` once. `lock-busy`: another run holds the shadow worktree, retry (or pass `--wait-lock`). `timeout`: retry with a larger `--timeout` or fewer files. Never report the change as tested |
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
`.props`, `.targets`, `.sln` or `.slnx` file. For those it runs
`impact run <that file> --strict --format json --timeout <s> --wait-lock <s> --daemon`
and answers in the hook output format:

- tests failed or the build broke: `{"decision": "block", "reason": "..."}`
  with a compact list (test, file:line, first line of the message; capped),
  which Claude Code places next to the edit's result;
- tests passed or the edit could not be verified: one line of
  `hookSpecificOutput.additionalContext`, no block;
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
```

## Cost

Each `impact run` without a daemon is an incremental build of the affected
projects plus a `dotnet test` of the affected classes in the shadow
worktree: seconds to tens of seconds, depending on the solution. The first
run on a repo (no map) costs a full build: do `impact build-map` up front.
With the daemon, a method-body edit is a hot patch into warm test hosts
(about 0.4 s); edits the hot patcher refuses take the build path inside the
daemon (seconds).

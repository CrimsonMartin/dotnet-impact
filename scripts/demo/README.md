# Agent demo clip

`docs/demo-agent.gif` is a recording of a real Claude Code session: the agent
changes a discount threshold, Impact's PostToolUse hook reports the one
affected test that now fails, the agent updates the test, and the hook reports
the affected tests passing. `docs/demo-agent.cast` is the asciicast it was
rendered from.

## Re-render (no agent session)

```
scripts/demo/record-agent-clip.sh --render-only
```

renders `docs/demo-agent.cast` to `docs/demo-agent.gif` with `agg`.

## Re-record

```
scripts/demo/record-agent-clip.sh            # --agent claude is the default
```

1. compiles the CLI from this checkout and puts an `impact` shim on `PATH`;
2. scaffolds `/tmp/demo/shop` (`--demo-dir` to change; it is wiped): the
   bench's small fixture (`bench/scaffold.mjs <dir> small`) plus
   `fixture/` (a `Pricing` class and its tests), then
   `impact init --claude-code --command impact`, a commit, and
   `impact build-map` (cache in `/tmp/demo/cache`, not `~/.impact`);
3. records `agents/claude.sh` with asciinema in a private tmux server sized
   100x34: it shows the hook line of `.claude/settings.json`, then runs
   `claude -p "<prompt>"` (model `sonnet`) with `--output-format stream-json
   --verbose --include-hook-events --setting-sources project` (only the
   fixture's settings: no user hooks, plugins or MCP servers;
   `--no-session-persistence`; edits plus `impact`/`git status|diff|grep`
   allowed), piped through `render-claude-stream.mjs`;
4. stops the fixture's `impact serve` daemon, refuses to keep a cast that
   contains `$HOME` or the user name, and renders the GIF.

Each run is one short agent session (about 20 s, a few cents). The prompt
(`DEMO_PROMPT`) produced the same arc in each of four trials on this fixture; the
model's wording differs from run to run. Look at the GIF before committing
it.

Tools (checked, never installed by the script): `tmux`, `node`, `dotnet`,
`git`, `claude` (logged in), `asciinema` (on `PATH`, else `uvx
asciinema@2.4.0`; or `ASCIINEMA=<cmd>`), and `agg` (on `PATH`, else
`~/.local/share/impact-demo-tools/agg`; or `AGG=<path>`): download the
`agg-x86_64-unknown-linux-musl` binary from
<https://github.com/asciinema/agg/releases>.

## What is real and what is not

- Every line comes from the commands that ran: the `grep` output, and
  Claude Code's own event stream for the session (tool calls, the diffs
  Claude Code reports for its edits, the hook output exactly as Claude Code
  passed it to the model, the model's text). The renderer chooses the layout
  (Claude Code's interactive UI is not shown), wraps long lines, cuts Bash
  output after three lines and omits file contents of `Read` calls and the
  model's thinking.
- Time is compressed: idle gaps longer than 3 s are cut to 3 s
  (`--idle-time-limit`, in the cast and in agg), which mostly shortens the
  first hook call (it starts the `impact serve` daemon) and the model's turns.
- The renderer waits 2.5 s after showing a hook result before it shows the
  next event, so the message can be read; the agent itself is not paused.

## Adding an agent

`--agent <name>` runs `agents/<name>.sh` inside the recording terminal, in
the fixture repository, with the `impact` shim on `PATH`. A pi variant needs
`agents/pi.sh` (project-local config only, written into the fixture by
`setup-fixture.sh`, say via `impact init --agents-md`), a renderer for its
output, and a `case` entry in `record-agent-clip.sh`.

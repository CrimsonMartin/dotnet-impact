#!/usr/bin/env bash
# The recorded session for --agent claude. Runs inside the recording
# terminal, in the fixture repository, with the `impact` shim on PATH.
#
# Claude Code runs non-interactively (`claude -p`) with project settings only
# (`--setting-sources project`: the fixture's .claude/settings.json with the
# hook `impact init --claude-code` wrote; no user-level hooks, plugins or MCP
# servers), and its stream-json events, hook events included, are rendered
# by render-claude-stream.mjs. Nothing is persisted to the session history.
#
# env: DEMO_PROMPT, DEMO_MODEL, DEMO_COLS, DEMO_SCRIPTS (scripts/demo), DEMO_RAW (optional)
set -uo pipefail

ps1=$'\e[1;34mshop\e[0m \e[2m$\e[0m '
say() { printf '%s%s\n' "$ps1" "$1" | fold -s -w "$DEMO_COLS"; }

printf '\e[?25l' # hide the cursor (the recording terminal is thrown away afterwards)
clear
say "grep impact .claude/settings.json"
grep impact .claude/settings.json | sed 's/^ *//'
sleep 2
echo
say "claude -p \"$DEMO_PROMPT\""
echo

raw_args=()
[[ -n "${DEMO_RAW:-}" ]] && raw_args=(--raw "$DEMO_RAW")

claude -p "$DEMO_PROMPT" \
  --model "$DEMO_MODEL" \
  --output-format stream-json --verbose --include-hook-events \
  --setting-sources project --strict-mcp-config --no-session-persistence \
  --permission-mode acceptEdits \
  --allowedTools "Bash(impact:*)" "Bash(git status:*)" "Bash(git diff:*)" "Bash(git grep:*)" "Bash(echo:*)" \
  </dev/null 2>&1 |
  node "$DEMO_SCRIPTS/render-claude-stream.mjs" --cwd "$PWD" --cols "$DEMO_COLS" "${raw_args[@]}"

sleep 4

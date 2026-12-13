#!/usr/bin/env bash
# Record docs/demo-agent.gif: a real coding-agent session on the bench's small
# fixture, with Impact's PostToolUse hook reporting the affected tests after
# each edit. See scripts/demo/README.md.
#
# usage: scripts/demo/record-agent-clip.sh [--agent claude] [--render-only]
#          [--cast <file>] [--gif <file>] [--demo-dir <dir>]
#   --agent        which agent session to record (claude; pi is planned)
#   --render-only  skip setup and recording; render the existing cast to GIF
#   --cast         asciicast path   (default docs/demo-agent.cast)
#   --gif          GIF path         (default docs/demo-agent.gif)
#   --demo-dir     scratch dir for the fixture (default /tmp/demo; it is wiped)
#
# env: DEMO_PROMPT, DEMO_MODEL (default sonnet), DEMO_COLS (100), DEMO_ROWS (34),
#      DEMO_IDLE (max seconds of idle time kept, default 3), DEMO_FONT_SIZE (17),
#      AGG (agg binary), ASCIINEMA (asciinema command)
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
agent=claude
render_only=0
cast=$repo/docs/demo-agent.cast
gif=$repo/docs/demo-agent.gif
demo=/tmp/demo

while [[ $# -gt 0 ]]; do
  case $1 in
    --agent) agent=$2; shift 2 ;;
    --render-only) render_only=1; shift ;;
    --cast) cast=$(realpath -m "$2"); shift 2 ;;
    --gif) gif=$(realpath -m "$2"); shift 2 ;;
    --demo-dir) demo=$(realpath -m "$2"); shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

export DEMO_COLS=${DEMO_COLS:-100}
export DEMO_ROWS=${DEMO_ROWS:-34}
export DEMO_MODEL=${DEMO_MODEL:-sonnet}
export DEMO_PROMPT=${DEMO_PROMPT:-"Marketing wants the bulk discount to start at 75 instead of 100. Make that change in src/Core/Pricing.cs. When you are done, reply in one or two sentences."}
export DEMO_SCRIPTS=$repo/scripts/demo
idle=${DEMO_IDLE:-3}
font_size=${DEMO_FONT_SIZE:-17}

case $agent in
  claude) agent_cli=claude ;;
  *) echo "--agent $agent is not implemented (only: claude)" >&2; exit 2 ;;
esac

# ---- tools ---------------------------------------------------------------
AGG=${AGG:-$(command -v agg || echo "$HOME/.local/share/impact-demo-tools/agg")}
if [[ -z ${ASCIINEMA:-} ]]; then
  if command -v asciinema >/dev/null; then ASCIINEMA=asciinema
  elif command -v uvx >/dev/null; then ASCIINEMA="uvx asciinema@2.4.0"
  fi
fi
missing=()
need() { command -v "$1" >/dev/null || missing+=("$1: $2"); }
[[ -x $AGG ]] || missing+=("agg: download a release binary from https://github.com/asciinema/agg/releases (e.g. agg-x86_64-unknown-linux-musl) to ~/.local/share/impact-demo-tools/agg, or set AGG=<path>")
if [[ $render_only == 0 ]]; then
  [[ -n ${ASCIINEMA:-} ]] || missing+=("asciinema: pipx install asciinema, or install uv (uvx asciinema@2.4.0 is used then), or set ASCIINEMA=<cmd>")
  need tmux "apt install tmux"
  need node "Node 18+"
  need npm "comes with Node"
  need dotnet ".NET SDK 10 (https://dot.net)"
  need git "apt install git"
  need "$agent_cli" "install and log in to the $agent CLI"
  [[ -d $repo/node_modules ]] || missing+=("node_modules: run npm ci in $repo")
fi
if [[ ${#missing[@]} -gt 0 ]]; then
  echo "missing tools:" >&2
  printf '  %s\n' "${missing[@]}" >&2
  exit 1
fi

# ---- setup + record --------------------------------------------------------
if [[ $render_only == 0 ]]; then
  (cd "$repo" && npm run --silent compile)
  "$repo/scripts/demo/setup-fixture.sh" "$repo" "$demo"

  export PATH="$demo/bin:$PATH" IMPACT_CACHE_DIR="$demo/cache"
  export DEMO_RAW=$demo/session.jsonl
  rm -f "$DEMO_RAW" "$cast.tmp"
  sock=impact-demo-$$
  # A private tmux server with a fixed window size: the cast gets exactly
  # DEMO_COLS x DEMO_ROWS whatever terminal this script runs in.
  tmux -L "$sock" -f /dev/null new-session -d -s rec -x "$DEMO_COLS" -y "$DEMO_ROWS" -c "$demo/shop" \
    "$ASCIINEMA rec --quiet --overwrite --idle-time-limit $idle --command 'bash $repo/scripts/demo/agents/$agent.sh' '$cast.tmp'"
  echo "recording (tmux -L $sock attach -t rec to watch)..."
  for _ in $(seq 1 600); do
    tmux -L "$sock" has-session -t rec 2>/dev/null || break
    sleep 1
  done
  tmux -L "$sock" kill-server 2>/dev/null || true
  (cd "$demo/shop" && impact serve --stop >/dev/null 2>&1) || true
  [[ -s $cast.tmp ]] || { echo "recording failed: no cast written" >&2; exit 1; }

  # Privacy guard: the cast must not name the home directory or user.
  if grep -q -e "$HOME" -e "$(id -un)" "$cast.tmp"; then
    echo "the cast mentions $HOME or $(id -un); not keeping it (see $cast.tmp)" >&2
    exit 1
  fi
  mv "$cast.tmp" "$cast"
  echo "cast: $cast (raw agent events: $DEMO_RAW)"
fi

# ---- render ----------------------------------------------------------------
"$AGG" --quiet --theme github-dark --font-size "$font_size" --line-height 1.35 \
  --idle-time-limit "$idle" --last-frame-duration 6 --fps-cap 15 \
  --font-family "DejaVu Sans Mono,Noto Sans Mono,Liberation Mono" \
  "$cast" "$gif"
echo "gif: $gif ($(du -h "$gif" | cut -f1))"

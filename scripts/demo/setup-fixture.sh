#!/usr/bin/env bash
# Scaffold the demo fixture: the bench's small solution plus a readable
# Pricing class and its tests (scripts/demo/fixture), Impact's Claude Code
# hook installed with `impact init --claude-code`, and the impact map built.
#
# usage: setup-fixture.sh <repo-root> <demo-root>
#   <demo-root>/shop   the fixture repository (git, one commit)
#   <demo-root>/bin    an `impact` shim running <repo-root>/out/cli.js
#   <demo-root>/cache  IMPACT_CACHE_DIR (keeps ~/.impact untouched)
set -euo pipefail

repo=$1
demo=$2
shop=$demo/shop

rm -rf "$shop" "$demo/cache"
mkdir -p "$demo/bin"

node "$repo/bench/scaffold.mjs" "$shop" small
cp -r "$repo/scripts/demo/fixture/." "$shop/"

printf '#!/bin/sh\nexec node "%s/out/cli.js" "$@"\n' "$repo" >"$demo/bin/impact"
chmod +x "$demo/bin/impact"

export PATH="$demo/bin:$PATH" IMPACT_CACHE_DIR="$demo/cache"
cd "$shop"
impact init --claude-code --command impact

git add -A
git -c user.name=demo -c user.email=demo@example.invalid commit -qm "Pricing rules, impact hook"

impact build-map
echo "fixture ready at $shop"

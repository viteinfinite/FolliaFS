#!/usr/bin/env bash
# Writes the demo site in examples/deck/ into a namespace with the `follia`
# CLI, so it can be viewed at http://demo.localhost:8787/deck/ (or
# http://localhost:8787/site/demo/deck/).
#
# Usage, with `pnpm dev` running in worker/:
#
#   scripts/seed-deck.sh
#
# Environment: FOLLIA_URL (default ws://localhost:8787), FOLLIA_NS (default
# demo), AGENT_TOKEN and ADMIN_TOKEN (default: the example tokens). Safe to
# rerun: the namespace is created only if it does not exist, and each file
# is read first, so it is created when absent and overwritten at the
# version just read otherwise (which resets the gate demo's changes).

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXAMPLE="$ROOT/examples/deck"
export FOLLIA_URL="${FOLLIA_URL:-ws://localhost:8787}"
export FOLLIA_NS="${FOLLIA_NS:-demo}"
export FOLLIA_TOKEN="${AGENT_TOKEN:-dev-agent-token}"
ADMIN_TOKEN="${ADMIN_TOKEN:-dev-admin-token}"

if ! curl -sf "${FOLLIA_URL/#ws/http}/health" >/dev/null; then
  echo "No server at $FOLLIA_URL: start it with \`pnpm dev\` in worker/." >&2
  exit 1
fi

cargo build --quiet --manifest-path "$ROOT/Cargo.toml" -p follia-cli
FOLLIA="$ROOT/target/debug/follia"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export FOLLIA_SESSION="$WORK/seed-session.json"

# Namespaces must exist before use; creating one that exists is a no-op.
FOLLIA_TOKEN="$ADMIN_TOKEN" FOLLIA_SESSION="" "$FOLLIA" namespace create >/dev/null

# Source file in examples/deck/ → path in the namespace. The deck lives
# under deck/; the 404 page and the data are at the namespace root.
#
# One commit per file, so the order matters: a file is written after the
# files it references. A stylesheet or module served from its snapshot
# (`/_s/<epoch>-<seq>/…`) loads what it references from that same snapshot,
# so style.css must not land before logo.svg exists.
FILES=(
  "logo.svg:deck/logo.svg"
  "format.js:deck/format.js"
  "data/prices.json:data/prices.json"
  "style.css:deck/style.css"
  "app.js:deck/app.js"
  "index.html:deck/index.html"
  "404.html:404.html"
)

for entry in "${FILES[@]}"; do
  source="${entry%%:*}"
  target="${entry#*:}"
  # Reading records the current version (or "absent") in the session, and
  # the write is based on it.
  "$FOLLIA" read "$target" >/dev/null
  "$FOLLIA" write "$target" -m "seed the demo deck" <"$EXAMPLE/$source" >/dev/null
  echo "wrote $target"
done

HTTP_URL="${FOLLIA_URL/#ws/http}"
PORT="${HTTP_URL##*:}"
echo
echo "Open http://$FOLLIA_NS.localhost:$PORT/deck/ (host mode)"
echo "  or $HTTP_URL/site/$FOLLIA_NS/deck/ (path mode)"

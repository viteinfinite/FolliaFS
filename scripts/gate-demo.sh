#!/usr/bin/env bash
# Phase 0 gate demo (docs/SPEC.md "V1 scope and roadmap"): two agents through
# the CLI and a scripted UI writer update the same files at the same time,
# with no lost update.
#
# Usage, with `pnpm dev` running in worker/ and the deck seeded
# (scripts/seed-deck.sh):
#
#   scripts/gate-demo.sh            # 5 rounds per writer
#   ROUNDS=8 scripts/gate-demo.sh
#
# Each of the three writers, concurrently, for every round: adds a line to
# deck/index.html (an `edit` anchored on `<!-- gate:end -->`) and a key to
# data/prices.json (a JSON Patch `add` under /gate). Every write is based on
# the version the writer just read; on a conflict (exit 3) it reads again
# and retries, never overwriting. At the end, every line and key must be
# there. Watch it live at http://demo.localhost:8787/deck/.
#
# Environment: FOLLIA_URL (default ws://localhost:8787), FOLLIA_NS (default
# demo), AGENT_TOKEN, HUMAN_TOKEN (default: the example tokens), ROUNDS.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export FOLLIA_URL="${FOLLIA_URL:-ws://localhost:8787}"
export FOLLIA_NS="${FOLLIA_NS:-demo}"
AGENT_TOKEN="${AGENT_TOKEN:-dev-agent-token}"
export HUMAN_TOKEN="${HUMAN_TOKEN:-dev-human-token}"
ROUNDS="${ROUNDS:-5}"
MAX_ATTEMPTS=30

if ! curl -sf "${FOLLIA_URL/#ws/http}/health" >/dev/null; then
  echo "No server at $FOLLIA_URL: start it with \`pnpm dev\` in worker/." >&2
  exit 1
fi

cargo build --quiet --manifest-path "$ROOT/Cargo.toml" -p follia-cli
FOLLIA="$ROOT/target/debug/follia"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
RUN="gate-$(date +%s)"
DECK="deck/index.html"
PRICES="data/prices.json"
STARTED=$SECONDS

# as NAME CMD...: runs the CLI as one agent session (its own FOLLIA_SESSION).
as() {
  local name="$1"
  shift
  FOLLIA_TOKEN="$AGENT_TOKEN" FOLLIA_SESSION="$WORK/$name.json" "$FOLLIA" "$@"
}

# --- setup: clear the previous run's lines and keys ------------------------------

if [[ "$(as setup read "$DECK")" == *'"not_found"'* ]]; then
  echo "$DECK is missing: run scripts/seed-deck.sh first." >&2
  exit 1
fi
as setup regex "$DECK" --pattern '(?s)<!-- gate:start -->.*<!-- gate:end -->' \
  --replacement $'<!-- gate:start -->\n<!-- gate:end -->' --expect-matches 1 -m "gate demo: reset" >/dev/null
as setup read "$PRICES" >/dev/null
as setup patch "$PRICES" -m "gate demo: reset" <<<'[{"op": "add", "path": "/gate", "value": {}}]' >/dev/null
echo "Gate demo $RUN: 2 CLI agents + 1 UI writer, $ROUNDS rounds each, namespace $FOLLIA_NS"

# --- the agents ------------------------------------------------------------------

# commit_with_retry NAME PATH INPUT CMD...: reads PATH, runs CMD (a write
# based on that read) with stdin from the file INPUT; on exit 3 (conflict)
# reads again and retries. Counts conflicts in $WORK/NAME.conflicts.
commit_with_retry() {
  local name="$1" path="$2" input="$3"
  shift 3
  local attempt code
  for ((attempt = 1; attempt <= MAX_ATTEMPTS; attempt++)); do
    as "$name" read "$path" >/dev/null </dev/null
    # Think time between reading and writing, as an agent would have.
    sleep "0.0$((RANDOM % 6))"
    set +e
    "$@" <"$input" >"$WORK/$name.out" 2>&1
    code=$?
    set -e
    if ((code == 0)); then
      return 0
    fi
    if ((code != 3)); then
      echo "$name: unexpected exit $code on $path: $(cat "$WORK/$name.out")" >&2
      return 1
    fi
    echo $(($(cat "$WORK/$name.conflicts") + 1)) >"$WORK/$name.conflicts"
  done
  echo "$name: gave up on $path after $MAX_ATTEMPTS conflicts" >&2
  return 1
}

agent_loop() {
  local name="$1" round
  echo 0 >"$WORK/$name.conflicts"
  local patch="$WORK/$name.patch.json"
  for ((round = 1; round <= ROUNDS; round++)); do
    commit_with_retry "$name" "$DECK" /dev/null \
      as "$name" edit "$DECK" --old "<!-- gate:end -->" \
      --new "<li>$RUN $name round $round</li>"$'\n'"<!-- gate:end -->" -m "$name: round $round on the deck"
    printf '[{"op": "add", "path": "/gate/%s-%s-r%d", "value": %d}]\n' "$RUN" "$name" "$round" "$round" >"$patch"
    commit_with_retry "$name" "$PRICES" "$patch" \
      as "$name" patch "$PRICES" -m "$name: round $round on the prices"
  done
  echo "{\"writer\":\"$name\",\"commits\":$((ROUNDS * 2)),\"conflicts\":$(cat "$WORK/$name.conflicts")}"
}

agent_loop agent-1 >"$WORK/agent-1.summary" &
PID_1=$!
agent_loop agent-2 >"$WORK/agent-2.summary" &
PID_2=$!
node "$ROOT/scripts/gate-ui-writer.mjs" "$RUN" "$ROUNDS" >"$WORK/ui.summary" &
PID_UI=$!

FAILED=0
for pid in "$PID_1" "$PID_2" "$PID_UI"; do
  if ! wait "$pid"; then
    FAILED=1
  fi
done

# --- check: every intended change is there --------------------------------------

as check read --raw "$DECK" >"$WORK/deck.html" 2>/dev/null
as check read --raw "$PRICES" >"$WORK/prices.json" 2>/dev/null
MISSING=0
for name in agent-1 agent-2 ui; do
  for ((round = 1; round <= ROUNDS; round++)); do
    if ! grep -qF "<li>$RUN $name round $round</li>" "$WORK/deck.html"; then
      echo "LOST: $DECK is missing $name round $round" >&2
      MISSING=$((MISSING + 1))
    fi
    if ! grep -qF "\"$RUN-$name-r$round\"" "$WORK/prices.json"; then
      echo "LOST: $PRICES is missing $name round $round" >&2
      MISSING=$((MISSING + 1))
    fi
  done
done

echo
echo "Writers:"
cat "$WORK/agent-1.summary" "$WORK/agent-2.summary" "$WORK/ui.summary" | sed 's/^/  /'
EXPECTED=$((3 * ROUNDS * 2))
echo "Changes intended: $EXPECTED, present: $((EXPECTED - MISSING)), lost: $MISSING"
echo "Elapsed: $((SECONDS - STARTED)) s"
if ((FAILED || MISSING)); then
  echo "FAIL"
  exit 1
fi
echo "PASS: no lost update"

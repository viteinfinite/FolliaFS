#!/usr/bin/env bash
# End-to-end check of the change stream (CP9) across a server restart.
#
# Starts its own dev server (wrangler dev on WATCH_E2E_PORT, default 8799,
# with its own state in a temporary directory, so a `pnpm dev` on 8787 and
# its data are left alone), then:
#
#   1. creates the namespace and data/prices.json;
#   2. starts two watchers on data/: `follia watch data/ --since <head>` and
#      `node examples/backend.mjs` (the TS client);
#   3. makes commits with the CLI (one outside data/, which neither watcher
#      may print);
#   4. restarts the server (kill, start again on the same state) and makes
#      more commits as soon as it answers, usually before the watchers'
#      backoff has reconnected them, so they get those commits as a backlog;
#   5. checks that each watcher printed every data/ commit seq exactly once,
#      in order, and nothing else.
#
# Usage, from anywhere (needs Rust, Node 22+, pnpm, worker/.dev.vars):
#
#   scripts/watch-e2e.sh
#
# Environment: WATCH_E2E_PORT, WATCH_E2E_INSPECTOR_PORT (default 9299),
# AGENT_TOKEN, READER_TOKEN, ADMIN_TOKEN (default: the example tokens of
# worker/.dev.vars.example; never printed). Prints PASS/FAIL per watcher and
# exits non-zero on failure. Every process it starts (wrangler, workerd,
# watchers) is stopped on exit, success or not.

set -euo pipefail
# Job control: each background job gets its own process group, so the
# server (wrangler → workerd) can be stopped as a whole. Jobs are disowned
# right away: they are tracked by process group, not by the job table.
set -m

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${WATCH_E2E_PORT:-8799}"
INSPECTOR_PORT="${WATCH_E2E_INSPECTOR_PORT:-9299}"
export FOLLIA_URL="ws://127.0.0.1:$PORT"
# The dev tokens cover `demo`; this server has its own state, so the
# namespace is fresh and separate from the one `pnpm dev` serves.
export FOLLIA_NS="demo"
AGENT_TOKEN="${AGENT_TOKEN:-dev-agent-token}"
READER_TOKEN="${READER_TOKEN:-dev-reader-token}"
ADMIN_TOKEN="${ADMIN_TOKEN:-dev-admin-token}"
HEALTH_URL="http://127.0.0.1:$PORT/health"

if curl -sf "$HEALTH_URL" >/dev/null 2>&1; then
  echo "Port $PORT is already in use; set WATCH_E2E_PORT to a free port." >&2
  exit 1
fi

WORK="$(mktemp -d)"
STATE="$WORK/state"
SERVER_PID=""
WATCH_PID=""
BACKEND_PID=""

# --- processes -----------------------------------------------------------------

# stop_group PID: TERM the process group led by PID, KILL it if it lingers.
stop_group() {
  local pid="$1"
  kill -TERM -- "-$pid" 2>/dev/null || return 0
  for _ in $(seq 1 50); do
    pgrep -g "$pid" >/dev/null 2>&1 || return 0
    sleep 0.2
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
}

cleanup() {
  for pid in "$WATCH_PID" "$BACKEND_PID" "$SERVER_PID"; do
    if [ -n "$pid" ]; then
      stop_group "$pid"
    fi
  done
  rm -rf "$WORK"
}
trap cleanup EXIT

# The server writes its state under $STATE, which survives a restart.
start_server() {
  "$ROOT/worker/node_modules/.bin/wrangler" dev --config "$ROOT/worker/wrangler.jsonc" --env dev \
    --ip 127.0.0.1 --port "$PORT" --inspector-port "$INSPECTOR_PORT" --persist-to "$STATE" \
    >>"$WORK/server.log" 2>&1 &
  SERVER_PID=$!
  disown "$SERVER_PID"
  for _ in $(seq 1 300); do
    if curl -sf "$HEALTH_URL" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.1
  done
  echo "The server did not start; its log:" >&2
  tail -n 40 "$WORK/server.log" >&2
  exit 1
}

stop_server() {
  stop_group "$SERVER_PID"
  SERVER_PID=""
  if pgrep -fl "wrangler.*--port $PORT" >/dev/null 2>&1; then
    echo "The server on port $PORT did not stop." >&2
    exit 1
  fi
}

# --- helpers -------------------------------------------------------------------

AGENT_SESSION="$WORK/agent-session.json"
agent() { FOLLIA_TOKEN="$AGENT_TOKEN" FOLLIA_SESSION="$AGENT_SESSION" "$FOLLIA" "$@"; }

# json_field FIELD: a top-level field of the JSON document on stdin.
json_field() {
  node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(JSON.parse(s)[process.argv[1]]));' "$1"
}

COMMITTED=()

# commit_prices N: updates data/prices.json at the version this session read.
commit_prices() {
  agent read data/prices.json >/dev/null
  COMMITTED+=("$(echo "{\"round\": $1}" | agent write data/prices.json -m "prices $1" | json_field seq)")
}

# commit_new_file N: creates data/items/N.json.
commit_new_file() {
  COMMITTED+=("$(echo "{\"item\": $1}" | agent write "data/items/$1.json" --create -m "item $1" | json_field seq)")
}

# wait_for_line FILE PATTERN: waits up to 30 s for a line matching PATTERN.
wait_for_line() {
  for _ in $(seq 1 300); do
    if grep -qE "$2" "$1" 2>/dev/null; then
      return 0
    fi
    sleep 0.1
  done
  echo "Timed out waiting for /$2/ in $(basename "$1")" >&2
  return 1
}

# --- build ---------------------------------------------------------------------

echo "Building the CLI, the WASM core, the TS client and the editor UI..."
cargo build --quiet --manifest-path "$ROOT/Cargo.toml" -p follia-cli
FOLLIA="$ROOT/target/debug/follia"
(cd "$ROOT/worker" && pnpm --silent build:wasm >/dev/null 2>&1)
(cd "$ROOT/packages/client-ts" && pnpm install --frozen-lockfile --silent >/dev/null && pnpm --silent build >/dev/null)
# The Worker serves the editor UI's build as its static assets: wrangler
# needs the folder to exist.
(cd "$ROOT/packages/editor-ui" && pnpm install --frozen-lockfile --silent >/dev/null && pnpm --silent build >/dev/null)

# --- scenario ------------------------------------------------------------------

start_server
echo "Server up on port $PORT (state in a temporary directory)."
FOLLIA_TOKEN="$ADMIN_TOKEN" FOLLIA_SESSION="" "$FOLLIA" namespace create >/dev/null
agent read data/prices.json >/dev/null
echo '{"round": 0}' | agent write data/prices.json -m "seed prices" >/dev/null
BASE="$(FOLLIA_TOKEN="$READER_TOKEN" FOLLIA_SESSION="" "$FOLLIA" list | json_field head_seq)"

FOLLIA_TOKEN="$READER_TOKEN" "$FOLLIA" watch data/ --since "$BASE" >"$WORK/watch.out" 2>"$WORK/watch.err" &
WATCH_PID=$!
disown "$WATCH_PID"
FOLLIA_TOKEN="$READER_TOKEN" node "$ROOT/examples/backend.mjs" >"$WORK/backend.out" 2>"$WORK/backend.err" &
BACKEND_PID=$!
disown "$BACKEND_PID"
wait_for_line "$WORK/watch.err" "watching"
wait_for_line "$WORK/backend.err" "watching"

echo "Watchers subscribed from seq $BASE; committing..."
commit_prices 1
commit_new_file 1
# Outside data/: neither watcher may print it.
echo "outside" | agent write "talks/watch-e2e.md" --create >/dev/null
commit_prices 2

echo "Restarting the server..."
stop_server
start_server
commit_new_file 2
commit_prices 3
commit_new_file 3
echo "Committed ${#COMMITTED[@]} commits under data/: ${COMMITTED[*]}"

LAST="${COMMITTED[${#COMMITTED[@]} - 1]}"
wait_for_line "$WORK/watch.out" "\"seq\":$LAST[,}]" || true
wait_for_line "$WORK/backend.out" "^change #$LAST " || true

# --- checks --------------------------------------------------------------------

EXPECTED="${COMMITTED[*]}"
WATCH_SEQS="$(node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
  console.log(lines.map((line) => { const event = JSON.parse(line); return event.op === "change" ? event.seq : event.op; }).join(" "));
' "$WORK/watch.out")"
BACKEND_SEQS="$(grep -E '^(change #|resync)' "$WORK/backend.out" | sed -E 's/^change #([0-9]+) .*/\1/; s/^(resync).*/\1/' | tr '\n' ' ' | sed 's/ $//')"

FAILED=0
check() {
  local name="$1" got="$2" log="$3"
  if [ "$got" = "$EXPECTED" ]; then
    echo "PASS  $name printed every commit exactly once, in order: $got"
  else
    echo "FAIL  $name printed [$got], expected [$EXPECTED]"
    echo "----- $name stderr:"
    tail -n 20 "$log"
    FAILED=1
  fi
}
check "follia watch" "$WATCH_SEQS" "$WORK/watch.err"
check "examples/backend.mjs" "$BACKEND_SEQS" "$WORK/backend.err"

# Where each watcher resumed after the restart (informational): below the
# first commit made after the restart means those commits came back as a
# backlog.
echo "follia watch subscriptions: $(grep -o 'from seq [0-9]*' "$WORK/watch.err" | tr '\n' ' ')"

exit "$FAILED"

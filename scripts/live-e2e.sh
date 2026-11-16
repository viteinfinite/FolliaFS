#!/usr/bin/env bash
# End-to-end check of live co-editing (CP14, CP15) in two real browsers,
# and of live pages (CP15), against `pnpm dev`.
#
# Usage, with `pnpm dev` running in worker/ (worker/.dev.vars copied from
# the example) and agent-browser installed (`npm i -g agent-browser`):
#
#   scripts/live-e2e.sh [SCREENSHOT_DIR]
#
# Scenario, on talks/2026-12-my-talk.md in the `demo` namespace:
#
#   1. window A (alice-ui) opens the file alone: plain mode;
#   2. window B (admin) opens it: the server starts a session, both
#      windows go live;
#   3. both type; each sees the other's text;
#   4. while A keeps typing, `follia log` shows a new human version about
#      every 15 s, attributed to the typists (author + co_authors);
#   5. A types; meanwhile the agent's `follia edit` (based on a version
#      older than the typing) merges into the session: exit 0, it lands in
#      both windows with no conflict and A's typing is kept;
#   6. the agent's `follia write` on a version older than A's latest typing
#      exits 3 with a diff (the session is saved first), and the windows
#      stay live;
#   7. B closes: A returns to plain mode, and the server has every word;
#   8. B opens the file again (both live), then `follia rm` ends the
#      session in both windows, which close the deleted file;
#   9. a third window opens a site page using /_follia/live.js; a commit
#      to the page reloads it.
#
# Environment: FOLLIA_URL (default ws://localhost:8787; the UI is opened on
# 127.0.0.1 at the same port), AGENT_TOKEN, HUMAN_TOKEN, ADMIN_TOKEN
# (default: the example tokens). Prints PASS/FAIL per step; exits non-zero
# on the first failure. Screenshots go to SCREENSHOT_DIR (default: a
# temporary folder, printed at the end).

set -euo pipefail

# Headed by default: on this machine a headless Chrome quits on its own
# about 30 s after it starts, before a page has seen two 15 s saves.
export AGENT_BROWSER_HEADED="${AGENT_BROWSER_HEADED:-1}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export FOLLIA_URL="${FOLLIA_URL:-ws://localhost:8787}"
export FOLLIA_NS="demo"
AGENT_TOKEN="${AGENT_TOKEN:-dev-agent-token}"
HUMAN_TOKEN="${HUMAN_TOKEN:-dev-human-token}"
ADMIN_TOKEN="${ADMIN_TOKEN:-dev-admin-token}"
HTTP_URL="${FOLLIA_URL/#ws/http}"
PORT="${HTTP_URL##*:}"
UI_URL="http://127.0.0.1:$PORT/ui/"
FILE="talks/2026-12-my-talk.md"
SHOTS="${1:-$(mktemp -d)}"
mkdir -p "$SHOTS"

if ! curl -sf "$HTTP_URL/health" >/dev/null; then
  echo "No server at $FOLLIA_URL: start it with \`pnpm dev\` in worker/." >&2
  exit 1
fi
command -v agent-browser >/dev/null || { echo "agent-browser is not installed." >&2; exit 1; }

cargo build --quiet --manifest-path "$ROOT/Cargo.toml" -p follia-cli
FOLLIA="$ROOT/target/debug/follia"
WORK="$(mktemp -d)"
A="follia-live-a-$$"
B="follia-live-b-$$"
C="follia-live-c-$$"
cleanup() {
  agent-browser --session "$A" close >/dev/null 2>&1 || true
  agent-browser --session "$B" close >/dev/null 2>&1 || true
  agent-browser --session "$C" close >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

agent() { FOLLIA_TOKEN="$AGENT_TOKEN" FOLLIA_SESSION="$WORK/agent.json" "$FOLLIA" "$@"; }
# win WINDOW agent-browser-args...
win() { local window="$1"; shift; agent-browser --session "$window" "$@"; }
js() { win "$1" eval "$2"; }
pass() { echo "PASS $1"; }
fail() {
  echo "FAIL $1" >&2
  win "$A" screenshot "$SHOTS/failure-a.png" >/dev/null 2>&1 || true
  win "$B" screenshot "$SHOTS/failure-b.png" >/dev/null 2>&1 || true
  win "$C" screenshot "$SHOTS/failure-c.png" >/dev/null 2>&1 || true
  exit 1
}
# wait_for WINDOW JS_CONDITION LABEL [TRIES]: polls the page (0.2 s per try, 100 tries).
wait_for() {
  for _ in $(seq 1 "${4:-100}"); do
    if [ "$(js "$1" "Boolean($2)" 2>/dev/null)" = "true" ]; then
      return 0
    fi
    sleep 0.2
  done
  fail "$3 (timed out waiting for: $2)"
}
status() { js "$1" 'document.querySelector(".file-header .status")?.textContent'; }
text_of() { js "$1" 'document.querySelector("textarea.editor")?.value'; }
# type_at WINDOW WHERE TEXT: puts the caret at the start or end, types with real key events.
type_at() {
  local position='t.value.length'
  [ "$2" = "start" ] && position='0'
  js "$1" "(() => { const t = document.querySelector('textarea.editor'); t.focus(); t.setSelectionRange($position, $position); return true; })()" >/dev/null
  win "$1" keyboard type "$3" >/dev/null
}
# live_saves: the session saves since the seed, oldest first, as JSON.
live_saves() {
  agent log "$FILE" --limit 50 | SEED_SEQ="$SEED_SEQ" python3 -c '
import json, os, sys
seed = int(os.environ["SEED_SEQ"])
commits = [c for c in json.load(sys.stdin)["commits"] if c.get("live_session") and c["seq"] > seed]
print(json.dumps(sorted(commits, key=lambda c: c["seq"])))'
}
sign_in_and_open() {
  win "$1" open "$UI_URL" >/dev/null
  win "$1" fill "#token" "$2" >/dev/null
  win "$1" fill "#namespace" "demo" >/dev/null
  win "$1" click "button[type=submit]" >/dev/null
  wait_for "$1" 'document.querySelector(".connection")?.textContent === "Live"' "sign in ($1)"
  js "$1" "document.querySelector('button[title^=\"$FILE \"]').click(); true" >/dev/null
  wait_for "$1" 'document.querySelector("textarea.editor") !== null' "open the file ($1)"
}

# --- seed ------------------------------------------------------------------------

SEED='---
title: Files that agents and people share
speaker: Simone Civetta
date: 2026-12-03
---

An abstract about files.
'
if agent read "$FILE" | grep -q '"not_found"'; then
  printf '%s' "$SEED" | agent write "$FILE" --create -m "Seed the talk" >/dev/null
else
  printf '%s' "$SEED" | agent write "$FILE" -m "Reset the talk for live-e2e" >/dev/null
fi
SEED_SEQ="$(agent log "$FILE" --limit 1 | sed -n 's/.*"seq": \([0-9]*\).*/\1/p' | head -1)"
pass "seeded $FILE (seq $SEED_SEQ)"

# --- 1. one editor: plain mode ---------------------------------------------------------

sign_in_and_open "$A" "$HUMAN_TOKEN"
wait_for "$A" 'document.querySelector(".file-header .status")?.textContent === "Saved"' "A in plain mode"
pass "A alone: plain mode ($(status "$A"))"

# --- 2. second editor: handoff -----------------------------------------------------------

sign_in_and_open "$B" "$ADMIN_TOKEN"
wait_for "$B" 'document.querySelector(".file-header .status")?.textContent.startsWith("Live")' "B joins the session"
wait_for "$A" 'document.querySelector(".file-header .status")?.textContent.startsWith("Live")' "A joins the session"
pass "B opened it: both live (A: $(status "$A"), B: $(status "$B"))"

# --- 3. both type -------------------------------------------------------------------------

type_at "$A" end "A types at the end. "
type_at "$B" start "B types at the start. "
both='(() => { const v = document.querySelector("textarea.editor").value; return v.includes("A types at the end.") && v.includes("B types at the start."); })()'
wait_for "$A" "$both" "A sees B's text"
wait_for "$B" "$both" "B sees A's text"
[ "$(text_of "$A")" = "$(text_of "$B")" ] || fail "both windows show the same text"
win "$A" screenshot "$SHOTS/1-window-a-live.png" >/dev/null
win "$B" screenshot "$SHOTS/2-window-b-live.png" >/dev/null
pass "both typed; each sees the other's text"

# --- 4. versions every ~15 s while typing ---------------------------------------------------

start=$(date +%s)
for i in $(seq 1 18); do
  type_at "$A" end "w$i "
  sleep 2
done
saves="$(live_saves)"
count="$(echo "$saves" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))')"
[ "$count" -ge 2 ] || fail "at least two live saves while typing for $(( $(date +%s) - start )) s (got $count)"
echo "$saves" | python3 -c '
import json, sys
commits = json.load(sys.stdin)
for c in commits:
    print("  #%s v%s %s by %s, co_authors %s" % (c["seq"], c["files"][0]["version"], c["kind"], c["author"], c.get("co_authors", [])))
gaps = [b["created_at"] - a["created_at"] for a, b in zip(commits, commits[1:])]
print("  gaps (ms):", gaps)
assert all(c["kind"] == "human" for c in commits), "live saves are human commits"
assert all(g >= 14000 for g in gaps), "saves come about every 15 s, not more often"
' || fail "live saves are human and about 15 s apart"
echo "$saves" | grep -q '"admin"' || fail "a save is attributed to admin (B typed in the first window)"
pass "follia log: $count live versions while typing"

# --- 5. an agent's edit merges into the session ---------------------------------------------

# The agent reads now; A then types, so the edit is based on a version older than A's typing.
agent read "$FILE" >/dev/null
type_at "$A" end "A keeps typing. "
wait_for "$B" 'document.querySelector("textarea.editor").value.includes("A keeps typing.")' "B sees A's new typing"
set +e
edit_out="$(agent edit "$FILE" --old "An abstract about files." --new "An abstract about files that agents and people share live." -m "Agent edit during a live session")"
edit_code=$?
set -e
[ "$edit_code" -eq 0 ] || fail "follia edit during the session exits 0 (got $edit_code: $edit_out)"
echo "$edit_out" | python3 -c '
import json, sys
result = json.load(sys.stdin)
merged = result.get("live_merged", [])
assert len(merged) == 1, result
print("  edit landed as v%s (seq %s), merged over seqs %s" % (result["files"][0]["version"], result["seq"], merged[0]["over"]))
' || fail "the edit is reported as merged into the session (live_merged)"
merged='(() => { const v = document.querySelector("textarea.editor").value; return v.includes("people share live.") && v.includes("A keeps typing."); })()'
wait_for "$A" "$merged" "the agent's edit reaches A, keeping A's typing"
wait_for "$B" "$merged" "the agent's edit reaches B"
for window in "$A" "$B"; do
  wait_for "$window" 'document.querySelector(".file-header .status")?.textContent.startsWith("Live")' "still live, no conflict view"
  wait_for "$window" 'document.querySelector(".file-header .version")?.textContent.includes("claude-agent")' "the window names the agent's version"
done
[ "$(text_of "$A")" = "$(text_of "$B")" ] || fail "both windows show the same text after the agent's edit"
win "$A" screenshot "$SHOTS/3-window-a-agent-edit.png" >/dev/null
win "$B" screenshot "$SHOTS/3-window-b-agent-edit.png" >/dev/null
pass "follia edit (exit 0) merged into the session: both windows have it, A's typing kept"

# --- 6. a whole-file write on an old version conflicts ------------------------------------------

agent read "$FILE" >/dev/null
type_at "$B" start "B again. "
wait_for "$A" 'document.querySelector("textarea.editor").value.startsWith("B again.")' "A sees B's typing"
sleep 1
set +e
write_out="$(printf 'The agent rewrites everything.\n' | agent write "$FILE" -m "Stale whole-file write")"
write_code=$?
set -e
[ "$write_code" -eq 3 ] || fail "a stale follia write exits 3 (got $write_code)"
echo "$write_out" | python3 -c '
import json, sys
error = json.load(sys.stdin)
assert error["status"] == "conflict", error
assert "+B again." in (error.get("diff") or ""), error.get("diff")
print("  conflict: v%s -> v%s, diff shows the typing" % (error["expected"], error["current_version"]))
' || fail "the conflict carries a diff with B's typing"
for window in "$A" "$B"; do
  wait_for "$window" 'document.querySelector(".file-header .status")?.textContent.startsWith("Live")' "still live after the refused write"
done
agent read "$FILE" --raw | grep -q "B again." || fail "B's typing was saved before the write was checked"
pass "follia write on an old version: exit 3 with a diff; the windows stay live"

# --- 7. back to one editor ------------------------------------------------------------------

win "$B" close >/dev/null
wait_for "$A" '!document.querySelector(".file-header .status")?.textContent.startsWith("Live")' "A back to plain mode"
wait_for "$A" 'document.querySelector(".file-header .status")?.textContent === "Saved"' "A saved in plain mode"
win "$A" screenshot "$SHOTS/5-window-a-plain.png" >/dev/null
content="$(agent read "$FILE" --raw)"
for word in "A types at the end." "B types at the start." "w18"; do
  echo "$content" | grep -q "$word" || fail "the server has \"$word\""
done
[ "$(js "$A" 'document.querySelector("textarea.editor").value')" = "$(printf '%s' "$content" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')" ] ||
  fail "A's text is the server's"
pass "B closed: A is back in plain mode ($(status "$A")), the server has every word"

type_at "$A" end "plain again."
wait_for "$A" 'document.querySelector(".file-header .status")?.textContent === "Saved"' "plain autosave after the session"
agent read "$FILE" --raw | grep -q "plain again." || fail "plain autosave works after the session"
pass "plain autosave works again"

# --- 8. delete ends the session in both windows ----------------------------------------------------

sign_in_and_open "$B" "$ADMIN_TOKEN"
wait_for "$B" 'document.querySelector(".file-header .status")?.textContent.startsWith("Live")' "B joins again"
wait_for "$A" 'document.querySelector(".file-header .status")?.textContent.startsWith("Live")' "A joins again"
agent read "$FILE" >/dev/null
rm_out="$(agent rm "$FILE" -m "Delete during a live session")" || fail "follia rm exits 0 ($rm_out)"
for window in "$A" "$B"; do
  wait_for "$window" 'document.querySelector("textarea.editor") === null && document.body.textContent.includes("was deleted")' "the deleted file closes ($window)"
done
win "$A" screenshot "$SHOTS/6-window-a-deleted.png" >/dev/null
win "$B" screenshot "$SHOTS/6-window-b-deleted.png" >/dev/null
pass "follia rm ended the session: both windows closed the file"

# --- 9. a live page reloads on commit -----------------------------------------------------------------

PAGE="live-e2e/index.html"
page() { printf '<!doctype html>\n<html><head><title>Live page</title>\n<script src="/_follia/live.js"></script></head>\n<body><h1>%s</h1></body></html>\n' "$1"; }
if agent read "$PAGE" | grep -q '"not_found"'; then
  page "Version 1" | agent write "$PAGE" --create -m "A live page" >/dev/null
else
  page "Version 1" | agent write "$PAGE" -m "Reset the live page" >/dev/null
fi
SITE_URL="$HTTP_URL/site/demo/live-e2e/"
win "$C" open "$SITE_URL" >/dev/null
wait_for "$C" 'document.querySelector("h1")?.textContent === "Version 1"' "the page shows version 1"
js "$C" 'window.followLiveMarker = "before"; true' >/dev/null
sleep 1
page "Version 2" | agent write "$PAGE" -m "Change the live page" >/dev/null
wait_for "$C" 'document.querySelector("h1")?.textContent === "Version 2" && window.followLiveMarker === undefined' "the page reloads with version 2"
win "$C" screenshot "$SHOTS/7-live-page-reloaded.png" >/dev/null
pass "the site page reloaded on commit ($(js "$C" 'document.querySelector("meta[name=follia-seq]").content'))"

echo "All live steps passed. Screenshots in $SHOTS"

#!/usr/bin/env bash
# End-to-end check of the editing UI (CP12, plain mode) in a real browser,
# against `pnpm dev`, while an agent edits the same file with the CLI.
#
# Usage, with `pnpm dev` running in worker/ (worker/.dev.vars copied from
# the example) and agent-browser installed (`npm i -g agent-browser`):
#
#   scripts/ui-e2e.sh [SCREENSHOT_DIR]
#
# Scenario, on talks/2026-12-my-talk.md in the `demo` namespace (reset to a
# seed text first, through normal version-checked writes):
#
#   1. sign in with the human token, open the file (UC1.2: the UI loads it
#      with its version);
#   2. type and wait for autosave: version + 1, author alice-ui (human);
#   3. the agent edits with `follia edit` while the UI is clean: the UI
#      shows the new text and version live, cursor kept;
#   4. type without letting autosave run while the agent edits (UC1.3):
#      the conflict view names the agent and shows both versions; resolve
#      with keep mine, then (new conflict) take theirs, then (new conflict)
#      a merge (refused while markers remain, then saved);
#   5. revert the merge from the history panel; a revert of an older
#      commit conflicts and says so;
#   6. the token is in sessionStorage, not localStorage.
#
# Environment: FOLLIA_URL (default ws://localhost:8787; the UI is opened on
# 127.0.0.1, its editor host, at the same port), AGENT_TOKEN, HUMAN_TOKEN
# (default: the example tokens). Prints PASS/FAIL per step; exits non-zero
# on the first failure. Screenshots go to SCREENSHOT_DIR (default: a
# temporary folder, printed at the end).

set -euo pipefail

# Headed by default: on this machine a headless Chrome quits on its own
# about 30 s after it starts (scripts/live-e2e.sh too).
export AGENT_BROWSER_HEADED="${AGENT_BROWSER_HEADED:-1}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export FOLLIA_URL="${FOLLIA_URL:-ws://localhost:8787}"
export FOLLIA_NS="demo"
AGENT_TOKEN="${AGENT_TOKEN:-dev-agent-token}"
HUMAN_TOKEN="${HUMAN_TOKEN:-dev-human-token}"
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
export AGENT_BROWSER_SESSION="follia-ui-e2e-$$"
cleanup() {
  agent-browser close >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

agent() { FOLLIA_TOKEN="$AGENT_TOKEN" FOLLIA_SESSION="$WORK/agent.json" "$FOLLIA" "$@"; }
browser() { agent-browser "$@" >/dev/null; }
# js EXPRESSION: evaluates in the page and prints the JSON result.
js() { agent-browser eval "$1"; }
pass() { echo "PASS $1"; }
fail() {
  echo "FAIL $1" >&2
  agent-browser screenshot "$SHOTS/failure.png" >/dev/null 2>&1 || true
  exit 1
}
# wait_for JS_CONDITION LABEL: polls the page until the condition is true (20 s).
wait_for() {
  for _ in $(seq 1 100); do
    if [ "$(js "Boolean($1)" 2>/dev/null)" = "true" ]; then
      return 0
    fi
    sleep 0.2
  done
  fail "$2 (timed out waiting for: $1)"
}
server_content() { agent read "$FILE" --raw 2>/dev/null; }
server_version() { agent read "$FILE" 2>/dev/null | sed -n 's/.*"version": \([0-9]*\).*/\1/p' | head -1; }
ui_version() { js 'document.querySelector(".file-header .version")?.textContent' | tr -d '"v'; }
ui_text() { js 'document.querySelector("textarea.editor")?.value'; }
# type_in_editor TEXT: puts the caret at the end of the editor and types with real key events.
type_in_editor() {
  js '(() => { const t = document.querySelector("textarea.editor"); t.focus(); t.setSelectionRange(t.value.length, t.value.length); return true; })()' >/dev/null
  agent-browser keyboard type "$1" >/dev/null
}

# --- seed ------------------------------------------------------------------------

SEED='---
title: Files that agents and people share
speaker: Simone Civetta
date: 2026-12-03
---

An abstract about files.
Agents edit them.
People edit them too.
'
read_out="$(agent read "$FILE")"
if echo "$read_out" | grep -q '"not_found"'; then
  printf '%s' "$SEED" | agent write "$FILE" --create -m "Seed the talk" >/dev/null
else
  printf '%s' "$SEED" | agent write "$FILE" -m "Reset the talk for ui-e2e" >/dev/null
fi
pass "seeded $FILE at v$(server_version)"

# --- 1. sign in and open -----------------------------------------------------------

browser open "$UI_URL"
browser fill "#token" "$HUMAN_TOKEN"
browser fill "#namespace" "demo"
browser click "button[type=submit]"
wait_for 'document.querySelector(".connection")?.textContent === "Live"' "sign in"
identity="$(js 'document.querySelector(".identity").textContent')"
echo "$identity" | grep -q "alice-ui" || fail "the header shows the identity ($identity)"
echo "$identity" | grep -q "paths: \*\*" || fail "the header shows the scopes ($identity)"
pass "signed in: $identity"

js "document.querySelector('button[title^=\"$FILE \"]').click(); true" >/dev/null
wait_for 'document.querySelector(".file-header .status")?.textContent === "Saved"' "open the file"
base="$(server_version)"
[ "$(ui_version)" = "$base" ] || fail "the UI shows the server version (ui $(ui_version), server $base)"
[ "$(ui_text)" = "$(js "$(printf '%s' "$SEED" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')")" ] || fail "the UI shows the content"
agent-browser screenshot "$SHOTS/1-open.png" >/dev/null
pass "UC1.2: the UI loads $FILE at v$base"

# --- 2. autosave -------------------------------------------------------------------

type_in_editor "Humans fix the abstract in the UI."
wait_for 'document.querySelector(".file-header .status")?.textContent === "Unsaved changes"' "dirty after typing"
wait_for "document.querySelector('.file-header .status')?.textContent === 'Saved' && document.querySelector('.file-header .version')?.textContent === 'v$((base + 1))'" "autosave"
server_content | grep -q "Humans fix the abstract in the UI." || fail "the server has the UI's text"
agent log "$FILE" --limit 1 | grep -q '"author": "alice-ui"' || fail "the save is by alice-ui"
agent log "$FILE" --limit 1 | grep -q '"kind": "human"' || fail "the save is a human commit"
pass "UC1.2: autosave committed v$((base + 1)) as alice-ui (human) with base v$base"

# --- 3. live update while clean ------------------------------------------------------

# Caret on "People" (after the changed line) to check it is kept in place.
js '(() => { const t = document.querySelector("textarea.editor"); t.focus(); const i = t.value.indexOf("People"); t.setSelectionRange(i, i); return true; })()' >/dev/null
agent read "$FILE" >/dev/null
echo '{"old": "An abstract about files.", "new": "An abstract about files that agents and people share, without git."}' |
  agent edit "$FILE" -m "Agent: sharpen the abstract" >/dev/null
wait_for "document.querySelector('.file-header .version')?.textContent === 'v$((base + 2))'" "live update"
ui_text | grep -q "without git" || fail "the UI shows the agent's text"
caret_ok="$(js '(() => { const t = document.querySelector("textarea.editor"); return t.value.slice(t.selectionStart).startsWith("People"); })()')"
[ "$caret_ok" = "true" ] || fail "the caret stays on the same text"
[ "$(js 'document.querySelector(".file-header .status").textContent')" = '"Saved"' ] || fail "the UI is clean after the live update"
pass "live update: the agent's v$((base + 2)) appeared in place, caret kept"

# --- 4. conflicts ------------------------------------------------------------------

# make_conflict LABEL: the agent edits while the UI has unsaved text; the
# agent's edit lands before the UI's autosave (1.5 s idle).
make_conflict() {
  agent read "$FILE" >/dev/null
  type_in_editor " UI-$1."
  printf '{"old": "People edit them too.", "new": "People edit them too.\\nAgent note: %s."}' "$1" | agent edit "$FILE" -m "Agent: $1" >/dev/null
  wait_for 'document.querySelector("section.conflict") !== null' "conflict view ($1)"
  title="$(js 'document.querySelector("section.conflict h2").textContent')"
  echo "$title" | grep -q "claude-agent (agent) changed this file" || fail "the conflict names the agent ($title)"
  [ "$(js 'document.querySelectorAll(".side-by-side td.removed").length > 0 && document.querySelectorAll(".side-by-side td.added").length > 0')" = "true" ] ||
    fail "the side-by-side view marks the differing lines"
  [ "$(server_content | grep -c "UI-$1")" = "0" ] || fail "nothing was saved over the agent's commit"
}

make_conflict keep
agent-browser screenshot "$SHOTS/2-conflict.png" >/dev/null
pass "UC1.3: conflict view: $title, both versions side by side"
before="$(server_version)"
js '[...document.querySelectorAll("section.conflict button")].find((b) => b.textContent === "Keep mine").click(); true' >/dev/null
wait_for "document.querySelector('.file-header .status')?.textContent === 'Saved' && document.querySelector('.file-header .version')?.textContent === 'v$((before + 1))'" "keep mine saved"
server_content | grep -q "UI-keep" || fail "keep mine committed my text"
pass "keep mine: committed v$((before + 1)) on top of the agent's v$before"

make_conflict theirs
before="$(server_version)"
js '[...document.querySelectorAll("section.conflict button")].find((b) => b.textContent === "Take theirs").click(); true' >/dev/null
wait_for 'document.querySelector("section.conflict") === null' "take theirs closes the conflict"
[ "$(ui_text)" = "$(server_content | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')" ] || fail "take theirs loads the server text"
sleep 2
[ "$(server_version)" = "$before" ] || fail "take theirs commits nothing"
[ "$(ui_version)" = "$before" ] || fail "take theirs moves to v$before"
pass "take theirs: the UI shows the agent's v$before, nothing committed"

make_conflict merge
before="$(server_version)"
js '[...document.querySelectorAll("section.conflict button")].find((b) => b.textContent === "Edit a merge").click(); true' >/dev/null
wait_for 'document.querySelector("textarea.merge-editor")?.value.includes("<<<<<<< mine")' "merge draft with markers"
js '[...document.querySelectorAll("section.conflict button")].find((b) => b.textContent === "Save merge").click(); true' >/dev/null
wait_for 'document.querySelector("section.conflict .notice")?.textContent.includes("conflict markers")' "a merge with markers is refused"
agent-browser screenshot "$SHOTS/3-merge.png" >/dev/null
js '(() => { const m = document.querySelector("textarea.merge-editor"); m.value = m.value.split("\n").filter((l) => !/^(<<<<<<< mine|=======|>>>>>>> theirs)$/.test(l)).join("\n"); return true; })()' >/dev/null
merged="$(js 'document.querySelector("textarea.merge-editor").value')"
js '[...document.querySelectorAll("section.conflict button")].find((b) => b.textContent === "Save merge").click(); true' >/dev/null
wait_for "document.querySelector('.file-header .status')?.textContent === 'Saved' && document.querySelector('.file-header .version')?.textContent === 'v$((before + 1))'" "merge saved"
[ "$(server_content | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')" = "$merged" ] || fail "the server has the merge"
server_content | grep -q "UI-merge" || fail "the merge keeps my line"
server_content | grep -q "Agent note: merge." || fail "the merge keeps the agent's line"
pass "merge: refused with markers, then committed v$((before + 1)) with both changes"

# --- 5. history and revert -----------------------------------------------------------

merge_seq="$(agent log "$FILE" --limit 1 | sed -n 's/.*"seq": \([0-9]*\).*/\1/p' | head -1)"
wait_for "document.querySelector('.history-table td.seq')?.textContent === '#$merge_seq'" "history lists the merge"
rows="$(js 'document.querySelectorAll(".history-table tbody tr").length')"
agent-browser screenshot "$SHOTS/4-history.png" >/dev/null
# Revert asks for confirmation with window.confirm(), which blocks the page
# and agent-browser's CDP calls with it: answer yes in the page instead.
js 'window.confirm = () => true; true' >/dev/null
js 'document.querySelector(".history-table tbody tr button").click(); true' >/dev/null
wait_for "document.querySelector('.history-status')?.textContent.includes('Reverted #$merge_seq')" "revert reported"
wait_for "document.querySelector('.file-header .version')?.textContent === 'v$((before + 2))'" "the revert reaches the editor"
server_content | grep -q "UI-merge" && fail "the revert undid the merge"
ui_text | grep -q "UI-merge" && fail "the editor shows the reverted text"
pass "revert of #$merge_seq from the history panel ($rows commits listed): v$((before + 2)), editor reloaded"

# A revert of an older commit (the agent's 'Agent: keep' edit) conflicts: the file changed since.
old_seq="$(agent log "$FILE" --limit 20 | python3 -c 'import json,sys; print(next(c["seq"] for c in json.load(sys.stdin)["commits"] if c["message"] == "Agent: keep"))')"
js "[...document.querySelectorAll('.history-table tbody tr')].find((r) => r.querySelector('td.seq').textContent === '#$old_seq').querySelector('button').click(); true" >/dev/null
wait_for "document.querySelector('.history-status.error')?.textContent.includes('Revert of #$old_seq failed')" "a stale revert is refused"
status="$(js 'document.querySelector(".history-status").textContent')"
echo "$status" | grep -q "Changed by someone else" || fail "the revert conflict is explained ($status)"
pass "revert of #$old_seq conflicts and says so"

# --- 6. token storage ---------------------------------------------------------------

[ "$(js 'localStorage.length')" = "0" ] || fail "nothing in localStorage"
[ "$(js 'sessionStorage.getItem("follia.editor.session") !== null')" = "true" ] || fail "the session is in sessionStorage"
pass "the token is in sessionStorage only"

echo "All UI steps passed. Screenshots in $SHOTS"

#!/usr/bin/env bash
# End-to-end checks of the `follia` CLI against a running worker.
#
# Usage, with `pnpm dev` running in worker/ and worker/.dev.vars copied from
# the example (dev-agent-token, dev-human-token, dev-reader-token,
# dev-admin-token):
#
#   scripts/cli-e2e.sh
#
# Environment: FOLLIA_URL (default ws://localhost:8787), FOLLIA_NS (default
# demo), AGENT_TOKEN, HUMAN_TOKEN, READER_TOKEN, ADMIN_TOKEN (default: the
# example tokens). Every run writes under its own `cli-e2e-<time>-<pid>/`
# folder and uses fresh session files for an agent and a human, so it can be
# rerun. The namespace is created first if needed (with the admin token).
# The CP8 scenarios issue and revoke their own tokens and leave no
# validation rules behind. The CP10 scenarios rebase edits and take short
# leases. The `watch` scenario follows commits live. The
# last scenario bumps the namespace's epoch (a simulated restore), with a
# `follia watch` open to see it stop. Prints one PASS/FAIL line per
# scenario; exits non-zero if any failed.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export FOLLIA_URL="${FOLLIA_URL:-ws://localhost:8787}"
export FOLLIA_NS="${FOLLIA_NS:-demo}"
AGENT_TOKEN="${AGENT_TOKEN:-dev-agent-token}"
HUMAN_TOKEN="${HUMAN_TOKEN:-dev-human-token}"
READER_TOKEN="${READER_TOKEN:-dev-reader-token}"
ADMIN_TOKEN="${ADMIN_TOKEN:-dev-admin-token}"

HTTP_URL="${FOLLIA_URL/#ws/http}"
HEALTH_URL="$HTTP_URL/health"
if ! curl -sf "$HEALTH_URL" >/dev/null; then
  echo "No server at $FOLLIA_URL: start it with \`pnpm dev\` in worker/." >&2
  exit 1
fi

cargo build --quiet --manifest-path "$ROOT/Cargo.toml" -p follia-cli
FOLLIA="$ROOT/target/debug/follia"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
RUN="cli-e2e-$(date +%s)-$$"
AGENT_SESSION="$WORK/sessions/agent.json"
HUMAN_SESSION="$WORK/sessions/human.json"
ADMIN_SESSION="$WORK/sessions/admin.json"
SCOPED_SESSION="$WORK/sessions/scoped.json"

# --- helpers -----------------------------------------------------------------

agent() { FOLLIA_TOKEN="$AGENT_TOKEN" FOLLIA_SESSION="$AGENT_SESSION" "$FOLLIA" "$@"; }
human() { FOLLIA_TOKEN="$HUMAN_TOKEN" FOLLIA_SESSION="$HUMAN_SESSION" "$FOLLIA" "$@"; }
reader() { FOLLIA_TOKEN="$READER_TOKEN" FOLLIA_SESSION="" "$FOLLIA" "$@"; }
stranger() { FOLLIA_TOKEN="not-a-token" FOLLIA_SESSION="" "$FOLLIA" "$@"; }
# A script: the agent's token, no session file.
script() { FOLLIA_TOKEN="$AGENT_TOKEN" FOLLIA_SESSION="" "$FOLLIA" "$@"; }
admin() { FOLLIA_TOKEN="$ADMIN_TOKEN" FOLLIA_SESSION="$ADMIN_SESSION" "$FOLLIA" "$@"; }
# An agent with a token issued by the CP8 scenario (SCOPED_TOKEN).
scoped() { FOLLIA_TOKEN="$SCOPED_TOKEN" FOLLIA_SESSION="$SCOPED_SESSION" "$FOLLIA" "$@"; }

# bump_epoch TOKEN: POST to the admin route; sets OUT (body) and CODE (HTTP status).
bump_epoch() {
  OUT="$(curl -s -o "$WORK/bump.json" -w '%{http_code}' -X POST \
    -H "Authorization: Bearer $1" "$HTTP_URL/v1/ns/$FOLLIA_NS/_admin/bump-epoch")"
  CODE="$OUT"
  OUT="$(cat "$WORK/bump.json")"
  ERR=""
}

# run CMD...: runs a command without stopping the script; sets OUT (stdout),
# ERR (stderr) and CODE (exit code). Stdin is passed through.
run() {
  set +e
  OUT="$("$@" 2>"$WORK/stderr")"
  CODE=$?
  set -e
  ERR="$(cat "$WORK/stderr")"
}

# jget JSON KEY...: the value at a path of keys and array indexes
# (`jget "$OUT" files 0 version`), raw for strings, `null` when missing.
# Uses jq when installed, python3 otherwise.
jget() {
  local json="$1"
  shift
  if command -v jq >/dev/null 2>&1; then
    jq -r 'getpath($ARGS.positional | map(tonumber? // .))' --args "$@" <<<"$json"
  else
    python3 -c '
import json, sys
value = json.loads(sys.argv[1])
for key in sys.argv[2:]:
    try:
        value = value[int(key)] if isinstance(value, list) else value[key]
    except (KeyError, IndexError, ValueError, TypeError):
        value = None
        break
print("null" if value is None else value if isinstance(value, str) else json.dumps(value))
' "$json" "$@"
  fi
}

FAILED=0
scenario() {
  CURRENT="$1"
  SCENARIO_OK=1
}
check() { # check LABEL ACTUAL EXPECTED
  if [[ "$2" != "$3" ]]; then
    echo "  $CURRENT: $1: expected [$3], got [$2]"
    echo "  stdout: $OUT"
    echo "  stderr: $ERR"
    SCENARIO_OK=0
  fi
}
check_contains() { # check_contains LABEL HAYSTACK NEEDLE
  if [[ "$2" != *"$3"* ]]; then
    echo "  $CURRENT: $1: [$3] not found"
    echo "  stdout: $OUT"
    echo "  stderr: $ERR"
    SCENARIO_OK=0
  fi
}
done_scenario() {
  if ((SCENARIO_OK)); then
    echo "PASS $CURRENT"
  else
    echo "FAIL $CURRENT"
    FAILED=1
  fi
}

# read_raw WHO ARGS...: `follia read --raw ARGS` into $WORK/raw.out and
# $WORK/raw.err; OUT is the stderr header.
read_raw() {
  set +e
  "$1" read --raw "${@:2}" >"$WORK/raw.out" 2>"$WORK/raw.err"
  CODE=$?
  set -e
  OUT="$(cat "$WORK/raw.err")"
  ERR=""
}

same_bytes() { # same_bytes FILE_A FILE_B → "same" or "different"
  if cmp -s "$1" "$2"; then echo same; else echo different; fi
}

echo "follia CLI end-to-end: $FOLLIA_URL, namespace $FOLLIA_NS, folder $RUN/"

# Namespaces must exist before use; creating one that exists is a no-op.
if ! admin namespace create >"$WORK/create.json"; then
  echo "Cannot create namespace $FOLLIA_NS:" >&2
  cat "$WORK/create.json" >&2
  exit 1
fi

# --- UC1.1: the agent creates, reads and edits a file -------------------------

scenario "UC1.1 agent creates, reads and edits a file; versions increment"
DRAFT="$RUN/talks/draft.md"
# Two trailing newlines, to check content passes through byte for byte.
printf -- '---\ntitle: Files for agents\n---\n\nFirst draft.\n\n' >"$WORK/draft.md"
run agent write --create "$DRAFT" -m "draft the talk" <"$WORK/draft.md"
check "create exit" "$CODE" 0
check "created version" "$(jget "$OUT" files 0 version)" 1
run agent read "$DRAFT"
check "read exit" "$CODE" 0
check "read version" "$(jget "$OUT" files 0 version)" 1
read_raw agent "$DRAFT"
check "raw exit" "$CODE" 0
check "raw content is byte-exact" "$(same_bytes "$WORK/raw.out" "$WORK/draft.md")" same
check "raw header version" "$(jget "$OUT" version)" 1
run agent edit "$DRAFT" --old "First draft." --new "Second draft."
check "edit exit" "$CODE" 0
check "edited version" "$(jget "$OUT" files 0 version)" 2
check "session saw v2" "$(jget "$(cat "$AGENT_SESSION")" seen "$DRAFT")" 2
done_scenario

# --- UC1.3: both read v1, the human edits, the agent's stale edit exits 3 -----

scenario "UC1.3 stale agent edit exits 3 with a diff; retry after read succeeds"
TALK="$RUN/talks/my-talk.md"
cat >"$WORK/talk.md" <<'EOF'
---
title: Files for agents
---

An abstract about files.
Agents and humans edit them.
Nobody overwrites anybody.
EOF
run agent write --create "$TALK" <"$WORK/talk.md"
check "create exit" "$CODE" 0
run agent read "$TALK"
check "agent read v1" "$(jget "$OUT" files 0 version)" 1
run human read "$TALK"
check "human read v1" "$(jget "$OUT" files 0 version)" 1
run human edit "$TALK" --old "An abstract about files." --new "An abstract about shared, live files." -m "sharpen the abstract"
check "human edit exit" "$CODE" 0
check "human edit version" "$(jget "$OUT" files 0 version)" 2
run agent edit "$TALK" --old "Nobody overwrites anybody." --new "Nobody overwrites anybody, ever." -m "punchier ending"
check "stale agent edit exit" "$CODE" 3
check "conflict status" "$(jget "$OUT" status)" conflict
check "conflict current_version" "$(jget "$OUT" current_version)" 2
check_contains "conflict diff" "$(jget "$OUT" diff)" "+An abstract about shared, live files."
check_contains "conflict commits" "$(jget "$OUT" commits 0 message)" "sharpen the abstract"
check_contains "stderr hint" "$ERR" "follia read $TALK"
check "session still at v1" "$(jget "$(cat "$AGENT_SESSION")" seen "$TALK")" 1
run agent read "$TALK"
check "agent re-read v2" "$(jget "$OUT" files 0 version)" 2
run agent edit "$TALK" --old "Nobody overwrites anybody." --new "Nobody overwrites anybody, ever." -m "punchier ending"
check "retry exit" "$CODE" 0
check "retry version" "$(jget "$OUT" files 0 version)" 3
done_scenario

# --- Multi-line edit through stdin JSON ---------------------------------------

scenario "multi-line edit via stdin JSON with quotes, backticks and \$"
SCRIPT="$RUN/notes/shell.md"
cat >"$WORK/shell.md" <<'EOF'
# Shell notes

Run `echo "$HOME"` to see it.
Never 'quote' twice.
End.
EOF
run agent write --create "$SCRIPT" <"$WORK/shell.md"
check "create exit" "$CODE" 0
run agent edit "$SCRIPT" <<'EOF'
{"old": "Run `echo \"$HOME\"` to see it.\nNever 'quote' twice.\n",
 "new": "Run `printf '%s\\n' \"$HOME\"` instead.\nUse $(pwd) and ${USER}, \"always\".\n"}
EOF
check "edit exit" "$CODE" 0
check "edit version" "$(jget "$OUT" files 0 version)" 2
cat >"$WORK/shell-expected.md" <<'EOF'
# Shell notes

Run `printf '%s\n' "$HOME"` instead.
Use $(pwd) and ${USER}, "always".
End.
EOF
read_raw agent "$SCRIPT"
check "content after edit" "$(same_bytes "$WORK/raw.out" "$WORK/shell-expected.md")" same
done_scenario

# --- Regex with a wrong match count -------------------------------------------

scenario "regex with --expect-matches mismatch exits 4 and writes nothing"
run agent regex "$SCRIPT" --pattern '\$\w+' --replacement 'VAR' --expect-matches 5
check "regex exit" "$CODE" 4
check "status" "$(jget "$OUT" status)" match_count
check "found" "$(jget "$OUT" found)" 1
run agent read "$SCRIPT"
check "version unchanged" "$(jget "$OUT" files 0 version)" 2
run agent regex "$SCRIPT" --pattern '\$\{USER\}' --replacement '$${LOGNAME}' --expect-matches 1
check "matching regex exit" "$CODE" 0
check "matching regex version" "$(jget "$OUT" files 0 version)" 3
done_scenario

# --- A write with no known base version ---------------------------------------

scenario "write without having read exits 4 with a hint"
run agent write "$RUN/talks/unseen.md" <<<"hello"
check "exit" "$CODE" 4
check "status" "$(jget "$OUT" status)" invalid
check_contains "hint" "$ERR" "read the file first (or use --create / --expect)"
done_scenario

# --- Permissions ---------------------------------------------------------------

scenario "read-only token write exits 5; unknown token exits 5"
run reader write --create "$RUN/talks/reader.md" <<<"nope"
check "reader write exit" "$CODE" 5
check "reader write status" "$(jget "$OUT" status)" forbidden
run reader read "$TALK"
check "reader read exit" "$CODE" 0
run stranger read "$TALK"
check "unknown token exit" "$CODE" 5
check "unknown token status" "$(jget "$OUT" status)" forbidden
done_scenario

# --- UC2: a two-file commit relying on a stale read writes nothing ------------

scenario "UC2 commit of two files with a stale read in the session exits 3; nothing changes"
PRICES="$RUN/data/prices.json"
CATALOG="$RUN/data/catalog.json"
COFFEE="$RUN/data/coffee.md"
run agent commit <<EOF
{"ops": [
  {"op": "write", "path": "$PRICES", "content": "{\"tea\": 3}", "expect": "absent"},
  {"op": "write", "path": "$CATALOG", "content": "{\"tea\": \"Green tea\"}", "expect": "absent"}
], "message": "add tea"}
EOF
check "setup commit exit" "$CODE" 0
run agent read "$PRICES" "$CATALOG"
check "agent read both" "$(jget "$OUT" files 1 version)" 1
run human read "$CATALOG"
run human write "$CATALOG" -m "fix description" <<<'{"tea": "Green tea, organic"}'
check "human write exit" "$CODE" 0
run agent commit <<EOF
{"ops": [
  {"op": "write", "path": "$PRICES", "content": "{\"tea\": 3, \"coffee\": 4}"},
  {"op": "write", "path": "$COFFEE", "content": "Coffee, relying on the catalog.\n", "expect": "absent"}
], "message": "add coffee"}
EOF
check "stale commit exit" "$CODE" 3
check "conflict path" "$(jget "$OUT" path)" "$CATALOG"
check "conflict expected" "$(jget "$OUT" expected)" 1
check "conflict current_version" "$(jget "$OUT" current_version)" 2
check "read set cleared after the conflict" "$(jget "$(cat "$AGENT_SESSION")" read_set files)" "{}"
check "seen kept after the conflict" "$(jget "$(cat "$AGENT_SESSION")" seen "$CATALOG")" 1
run agent read "$PRICES" "$COFFEE" "$CATALOG"
check "prices unchanged" "$(jget "$OUT" files 0 version)" 1
check "coffee not created" "$(jget "$OUT" files 1 status)" not_found
done_scenario

# --- A listed folder is a precondition -----------------------------------------

scenario "list makes the folder a precondition; another session's new file breaks it"
run agent list "$RUN/talks"
check "list exit" "$CODE" 0
check "list prefix" "$(jget "$OUT" prefix)" "$RUN/talks/"
check "listed folder in read set" "$(jget "$(cat "$AGENT_SESSION")" read_set folders "$RUN/talks/" membership_seq)" "$(jget "$OUT" membership_seq)"
run human write --create "$RUN/talks/human-talk.md" <<<"A human's talk."
check "human create exit" "$CODE" 0
run agent edit "$TALK" --old "Agents and humans" --new "Agents and people"
check "edit after folder change exit" "$CODE" 3
check "conflict scope" "$(jget "$OUT" scope)" folder
check "conflict kind" "$(jget "$OUT" kind)" membership
check "conflict change" "$(jget "$OUT" changes 0 path)" "$RUN/talks/human-talk.md"
run agent list "$RUN/talks"
run agent edit "$TALK" --old "Agents and humans" --new "Agents and people"
check "edit after re-list exit" "$CODE" 0
check "read set cleared" "$(jget "$(cat "$AGENT_SESSION")" read_set folders)" "{}"
done_scenario

# --- mv, rm, recreate and patch ----------------------------------------------------

scenario "mv, rm, recreate after a tombstone, and patch"
MOVED="$RUN/archive/draft.md"
run agent mv "$DRAFT" "$MOVED"
check "mv exit" "$CODE" 0
check "source seen as absent" "$(jget "$(cat "$AGENT_SESSION")" seen "$DRAFT")" absent
check "destination seen" "$(jget "$(cat "$AGENT_SESSION")" seen "$MOVED")" 1
run agent rm "$MOVED"
check "rm exit" "$CODE" 0
check "deleted seen as absent" "$(jget "$(cat "$AGENT_SESSION")" seen "$MOVED")" absent
run agent write "$MOVED" <<<"Back again."
check "recreate exit" "$CODE" 0
check "recreate continues versions" "$(jget "$OUT" files 0 version)" 3
run agent read "$PRICES"
run agent patch "$PRICES" <<'EOF'
[{"op": "test", "path": "/tea", "value": 3}, {"op": "add", "path": "/coffee", "value": 4}]
EOF
check "patch exit" "$CODE" 0
check "patch version" "$(jget "$OUT" files 0 version)" 2
done_scenario

# --- Idempotency: a retried commit lands once ----------------------------------

scenario "same --idempotency-key and payload replays; a different payload exits 4"
KEYED="$RUN/data/keyed.md"
KEY="$RUN-keyed-write"
KEYED_COMMIT="{\"ops\": [{\"op\": \"write\", \"path\": \"$KEYED\", \"content\": \"keyed\\n\", \"expect\": \"absent\"}], \"message\": \"keyed write\"}"
run script list "$RUN"
HEAD_BEFORE="$(jget "$OUT" head_seq)"
run script commit --idempotency-key "$KEY" <<<"$KEYED_COMMIT"
check "first commit exit" "$CODE" 0
check "first commit seq" "$(jget "$OUT" seq)" "$((HEAD_BEFORE + 1))"
check "first commit not replayed" "$(jget "$OUT" replayed)" null
run script commit --idempotency-key "$KEY" <<<"$KEYED_COMMIT"
check "retry exit" "$CODE" 0
check "retry replayed" "$(jget "$OUT" replayed)" true
check "retry has the same seq" "$(jget "$OUT" seq)" "$((HEAD_BEFORE + 1))"
run script list "$RUN"
check "head_seq moved once" "$(jget "$OUT" head_seq)" "$((HEAD_BEFORE + 1))"
run script commit --idempotency-key "$KEY" <<<"${KEYED_COMMIT/keyed write/another message}"
check "different payload exit" "$CODE" 4
check "different payload status" "$(jget "$OUT" status)" invalid
check "different payload detail" "$(jget "$OUT" details 0)" idempotency_key_reused
done_scenario

# --- Snapshot, conditional and delta reads --------------------------------------

scenario "read --at-seq returns the old content and records nothing"
SNAP="$RUN/notes/snapshot.md"
run agent write --create "$SNAP" <<<"first version"
SNAP_SEQ="$(jget "$OUT" seq)"
run agent edit "$SNAP" --old "first version" --new "second version"
check "edit version" "$(jget "$OUT" files 0 version)" 2
run agent read --at-seq "$SNAP_SEQ" "$SNAP"
check "snapshot exit" "$CODE" 0
check "snapshot at_seq" "$(jget "$OUT" at_seq)" "$SNAP_SEQ"
check "snapshot version" "$(jget "$OUT" files 0 version)" 1
check "snapshot content" "$(jget "$OUT" files 0 content)" "first version"
check "session still at v2" "$(jget "$(cat "$AGENT_SESSION")" seen "$SNAP")" 2
check "snapshot not in the read set" "$(jget "$(cat "$AGENT_SESSION")" read_set files "$SNAP")" null
run agent read --at-seq 999999999 "$SNAP"
check "at_seq beyond head exit" "$CODE" 4
done_scenario

scenario "read --if-hash answers not_modified without content"
run agent read "$SNAP"
SNAP_HASH="$(jget "$OUT" files 0 content_hash)"
run agent read --if-hash "$SNAP_HASH" "$SNAP"
check "exit" "$CODE" 0
check "status" "$(jget "$OUT" files 0 status)" not_modified
check "version" "$(jget "$OUT" files 0 version)" 2
check "no content" "$(jget "$OUT" files 0 content)" null
run agent read --if-hash "0000" "$SNAP"
check "stale hash gives content" "$(jget "$OUT" files 0 content)" "second version"
done_scenario

scenario "read --since on a small edit to a large file returns a diff"
LARGE="$RUN/talks/large.md"
for i in $(seq 1 60); do echo "Line $i of a long talk about files and agents."; done >"$WORK/large.md"
run agent write --create "$LARGE" <"$WORK/large.md"
run human read "$LARGE"
run human edit "$LARGE" --old "Line 30 of a long talk" --new "Line thirty of a long talk"
check "human edit version" "$(jget "$OUT" files 0 version)" 2
run agent read --since 1 "$LARGE"
check "delta exit" "$CODE" 0
check "delta base_version" "$(jget "$OUT" files 0 base_version)" 1
check "delta version" "$(jget "$OUT" files 0 version)" 2
check "delta has no content" "$(jget "$OUT" files 0 content)" null
check_contains "delta diff" "$(jget "$OUT" files 0 diff)" "+Line thirty of a long talk"
check "session saw v2" "$(jget "$(cat "$AGENT_SESSION")" seen "$LARGE")" 2
read_raw agent --since 1 "$LARGE"
check "raw delta exit" "$CODE" 0
check "raw delta kind" "$(jget "$OUT" kind)" delta
check_contains "raw delta body" "$(cat "$WORK/raw.out")" "-Line 30 of a long talk"
run agent read --since 2 "$LARGE"
check "since current is not_modified" "$(jget "$OUT" files 0 status)" not_modified
done_scenario

# --- Audit and undo: log, blame, revert ------------------------------------------

scenario "commit, follia log, follia blame, follia revert <seq> restores the content"
AUDIT="$RUN/notes/audit.md"
run agent write --create "$AUDIT" -m "audit v1" <<<"first line"
check "create exit" "$CODE" 0
run agent edit "$AUDIT" --old "first line" --new "second line" -m "audit v2"
check "edit exit" "$CODE" 0
EDIT_SEQ="$(jget "$OUT" seq)"
run agent log "$AUDIT"
check "log exit" "$CODE" 0
check "log newest seq" "$(jget "$OUT" commits 0 seq)" "$EDIT_SEQ"
check "log newest message" "$(jget "$OUT" commits 0 message)" "audit v2"
check "log newest file version" "$(jget "$OUT" commits 0 files 0 version)" 2
check "log older message" "$(jget "$OUT" commits 1 message)" "audit v1"
check "log has two commits" "$(jget "$OUT" commits 2)" null
run agent log --prefix "$RUN/notes" --limit 1
check "log page exit" "$CODE" 0
check "log page next_before_seq" "$(jget "$OUT" next_before_seq)" "$EDIT_SEQ"
run agent blame --text "$AUDIT"
check "blame exit" "$CODE" 0
check_contains "blame text" "$OUT" "$EDIT_SEQ "
check_contains "blame text line" "$OUT" "| second line"
run agent revert "$EDIT_SEQ"
check "revert exit" "$CODE" 0
REVERT_SEQ="$(jget "$OUT" seq)"
check "revert version" "$(jget "$OUT" files 0 version)" 3
check "revert result reverts_seq" "$(jget "$OUT" reverts_seq)" "$EDIT_SEQ"
check "session saw the revert" "$(jget "$(cat "$AGENT_SESSION")" seen "$AUDIT")" 3
run agent read "$AUDIT"
check "content restored" "$(jget "$OUT" files 0 content)" "first line"
run agent log --limit 1
check "revert commit kind" "$(jget "$OUT" commits 0 kind)" agent
check "revert commit reverts_seq" "$(jget "$OUT" commits 0 reverts_seq)" "$EDIT_SEQ"
check "revert commit message" "$(jget "$OUT" commits 0 message)" "Revert #$EDIT_SEQ"
run agent revert 999999999
check "unknown seq exit" "$CODE" 4
check "unknown seq status" "$(jget "$OUT" status)" not_found
done_scenario

scenario "revert over a newer change exits 3 with a diff; a retried revert replays"
run human read "$AUDIT"
run human edit "$AUDIT" --old "first line" --new "human line" -m "human rewrite"
check "human edit exit" "$CODE" 0
HUMAN_SEQ="$(jget "$OUT" seq)"
run agent revert "$REVERT_SEQ"
check "stale revert exit" "$CODE" 3
check "conflict status" "$(jget "$OUT" status)" conflict
check "conflict expected" "$(jget "$OUT" expected)" 3
check "conflict current_version" "$(jget "$OUT" current_version)" 4
check_contains "conflict diff" "$(jget "$OUT" diff)" "+human line"
check_contains "conflict commits" "$(jget "$OUT" commits 0 message)" "human rewrite"
REVERT_KEY="$RUN-revert"
run script revert "$HUMAN_SEQ" --idempotency-key "$REVERT_KEY"
check "keyed revert exit" "$CODE" 0
KEYED_SEQ="$(jget "$OUT" seq)"
run script revert "$HUMAN_SEQ" --idempotency-key "$REVERT_KEY"
check "same key and payload replays" "$(jget "$OUT" replayed)" true
check "replayed seq" "$(jget "$OUT" seq)" "$KEYED_SEQ"
run script revert "$KEYED_SEQ" --idempotency-key "$REVERT_KEY"
check "same key, other seq exit" "$CODE" 4
check "same key, other seq detail" "$(jget "$OUT" details 0)" idempotency_key_reused
run agent read "$AUDIT"
check "content after the keyed revert" "$(jget "$OUT" files 0 content)" "first line"
done_scenario

# --- CP8: validation rules, scoped tokens, revocation ---------------------------

scenario "CP8 schema on data/prices.json: a bad commit exits 4 with the schema errors"
CP8_PRICES="$RUN/cp8/data/prices.json"
SCHEMA=".follia/schemas/$RUN-prices.schema.json"
RULES=".follia/rules.json"
printf '%s' '{"type":"object","required":["items"],"properties":{"items":{"type":"array","items":{"type":"object","required":["sku","price"],"properties":{"sku":{"type":"string"},"price":{"type":"number","minimum":0}}}}}}' >"$WORK/schema.json"
printf '{"rules":[{"paths":["%s"],"schema":"%s"}]}' "$CP8_PRICES" "$SCHEMA" >"$WORK/rules.json"
run agent write --create "$SCHEMA" <"$WORK/schema.json"
check "agent writes under .follia/ exit" "$CODE" 5
run admin write --create "$SCHEMA" -m "prices schema" <"$WORK/schema.json"
check "admin schema exit" "$CODE" 0
# Rules may exist from an earlier run: read first, so the write is based on
# the current version (or creates the file).
run admin read "$RULES"
run admin write "$RULES" -m "validate prices" <"$WORK/rules.json"
check "admin rules exit" "$CODE" 0
printf '%s' '{"items":[{"sku":"TEA","price":3}]}' >"$WORK/good-prices.json"
run agent write --create "$CP8_PRICES" <"$WORK/good-prices.json"
check "valid prices exit" "$CODE" 0
printf '%s' '{"items":[{"sku":"TEA","price":"three"}]}' >"$WORK/bad-prices.json"
run agent read "$CP8_PRICES"
run agent write "$CP8_PRICES" <"$WORK/bad-prices.json"
check "invalid prices exit" "$CODE" 4
check "invalid status" "$(jget "$OUT" status)" invalid
check "error file" "$(jget "$OUT" errors 0 path)" "$CP8_PRICES"
check "error instance path" "$(jget "$OUT" errors 0 instance_path)" "/items/0/price"
run agent read "$CP8_PRICES"
check "content unchanged" "$(jget "$OUT" files 0 content)" '{"items":[{"sku":"TEA","price":3}]}'
# Leave no rules behind: other scripts use this namespace.
run admin read "$RULES" "$SCHEMA"
run admin rm "$RULES" -m "drop the e2e rules"
check "remove rules exit" "$CODE" 0
run admin rm "$SCHEMA" -m "drop the e2e schema"
check "remove schema exit" "$CODE" 0
done_scenario

scenario "CP8 tokens: admin-only; a scoped agent token exits 5 outside its globs and on .follia/; revoked is refused"
run agent token create --name "$RUN-x" --kind agent --expires-in 1h
check "non-admin token create exit" "$CODE" 5
run agent namespace create
check "non-admin namespace create exit" "$CODE" 5
run admin namespace create
check "namespace create again exit" "$CODE" 0
check "namespace already existed" "$(jget "$OUT" created)" false
# The secret goes to a file, never to the terminal.
set +e
admin token create --name "$RUN-scoped" --kind agent --path "$RUN/scoped/**" --expires-in 1h >"$WORK/issued.json" 2>"$WORK/stderr"
CODE=$?
set -e
OUT="(issued token, not shown)"
ERR="$(cat "$WORK/stderr")"
check "admin token create exit" "$CODE" 0
SCOPED_TOKEN="$(jget "$(cat "$WORK/issued.json")" token)"
SCOPED_ID="$(jget "$(cat "$WORK/issued.json")" id)"
check "token kind" "$(jget "$(cat "$WORK/issued.json")" kind)" agent
check "token paths" "$(jget "$(cat "$WORK/issued.json")" paths 0)" "$RUN/scoped/**"
run scoped write --create "$RUN/scoped/a.md" -m "inside the globs" <<<"scoped"
check "write inside exit" "$CODE" 0
run scoped write --create "$RUN/outside.md" <<<"nope"
check "write outside exit" "$CODE" 5
check "write outside status" "$(jget "$OUT" status)" forbidden
run scoped read "$TALK"
check "read outside exit" "$CODE" 5
run scoped write --create ".follia/$RUN.md" <<<"nope"
check "write .follia/ exit" "$CODE" 5
run scoped list "$RUN"
check "list exit" "$CODE" 0
check "list shows only the globs" "$(jget "$OUT" entries 0 path)" "$RUN/scoped/a.md"
check "list has one entry" "$(jget "$OUT" entries 1)" null
run scoped log "$RUN/scoped/a.md"
check "log author" "$(jget "$OUT" commits 0 author)" "$RUN-scoped"
run admin token list
LISTED="$OUT"
OUT="(token list, not shown)"
check "token list exit" "$CODE" 0
check_contains "token listed" "$LISTED" "\"$SCOPED_ID\""
check "token list has no secret" "$([[ "$LISTED" == *"$SCOPED_TOKEN"* ]] && echo shown || echo hidden)" hidden
run admin token revoke "$SCOPED_ID"
check "revoke exit" "$CODE" 0
check "revoked id" "$(jget "$OUT" id)" "$SCOPED_ID"
run scoped read "$RUN/scoped/a.md"
check "revoked token exit" "$CODE" 5
check "revoked token status" "$(jget "$OUT" status)" forbidden
done_scenario

# --- CP10: explicit rebase and leases ------------------------------------------

scenario "CP10 edit --rebase: over the agent's own commit it applies and marks the file unseen; over a human's it exits 3"
REBASED="$RUN/talks/rebase.md"
printf 'title\nintro\nbody\n' >"$WORK/rebase.md"
run agent write --create "$REBASED" <"$WORK/rebase.md"
check "create exit" "$CODE" 0
check "session saw v1" "$(jget "$(cat "$AGENT_SESSION")" seen "$REBASED")" 1
# Another process with the same agent token (no session) changes the file.
run script edit "$REBASED" --expect 1 --old "intro" --new "Intro"
check "same-identity edit exit" "$CODE" 0
OWN_SEQ="$(jget "$OUT" seq)"
run agent edit "$REBASED" --old "body" --new "Body"
check "strict edit exits 3" "$CODE" 3
run agent edit "$REBASED" --rebase --old "body" --new "Body"
check "rebased edit exit" "$CODE" 0
check "rebased version" "$(jget "$OUT" files 0 version)" 3
check "rebased from" "$(jget "$OUT" rebased 0 from_version)" 1
check "rebased to" "$(jget "$OUT" rebased 0 to_version)" 2
check "rebased over" "$(jget "$OUT" rebased 0 over 0)" "$OWN_SEQ"
check "file unseen after rebase" "$(jget "$(cat "$AGENT_SESSION")" seen "$REBASED")" null
run agent edit "$REBASED" --old "Body" --new "Body."
check "next write needs a read (exit 4)" "$CODE" 4
run agent read "$REBASED"
check "content after rebase" "$(jget "$OUT" files 0 content)" "$(printf 'title\nIntro\nBody')"
check "read version" "$(jget "$OUT" files 0 version)" 3
run human read "$REBASED"
run human edit "$REBASED" --old "title" --new "Title" -m "human fixes the title"
check "human edit exit" "$CODE" 0
run agent edit "$REBASED" --rebase --old "Body" --new "Body!"
check "rebase over a human exits 3" "$CODE" 3
check "conflict status" "$(jget "$OUT" status)" conflict
check_contains "rebase refused" "$(jget "$OUT" rebase_refused)" "another identity"
check_contains "conflict diff" "$(jget "$OUT" diff)" "+Title"
done_scenario

scenario "CP10 leases: a lease shows in read and leases, others are told who holds it, then it expires"
LEASED="$RUN/talks/leased.md"
run agent lease "$LEASED" --ttl 2
check "lease exit" "$CODE" 0
check "granted" "$(jget "$OUT" granted)" true
check "holder" "$(jget "$OUT" holder)" claude-agent
run human lease "$LEASED"
check "taken lease exit" "$CODE" 0
check "not granted" "$(jget "$OUT" granted)" false
check "held by" "$(jget "$OUT" holder)" claude-agent
run reader leases "$RUN/talks"
check "leases exit" "$CODE" 0
check "listed lease" "$(jget "$OUT" leases 0 path)" "$LEASED"
run human read "$LEASED"
check "read shows the lease" "$(jget "$OUT" files 0 lease holder)" claude-agent
run human release "$LEASED"
check "release by another exits 5" "$CODE" 5
sleep 3
run reader leases "$RUN/talks"
check "expired lease is gone" "$(jget "$OUT" leases 0)" null
run human lease "$LEASED" --ttl 60
check "free again" "$(jget "$OUT" granted)" true
run human release "$LEASED"
check "release exit" "$CODE" 0
check "released" "$(jget "$OUT" released)" true
done_scenario

# --- Change stream: follia watch ------------------------------------------------

# wait_for_line FILE PATTERN: waits up to 10 s for a line matching PATTERN.
wait_for_line() {
  for _ in $(seq 1 100); do
    if grep -qE "$2" "$1" 2>/dev/null; then
      return 0
    fi
    sleep 0.1
  done
  return 1
}

scenario "watch prints one JSON line per commit under its prefix; resync exits 3; a refused token exits 5"
run reader list "$RUN"
WATCH_FROM="$(jget "$OUT" head_seq)"
FOLLIA_TOKEN="$READER_TOKEN" FOLLIA_SESSION="" "$FOLLIA" watch "$RUN/watch" --since "$WATCH_FROM" \
  >"$WORK/watch.out" 2>"$WORK/watch.err" &
WATCH_PID=$!
disown "$WATCH_PID" # stopped with `kill` below; no job notice
run script write "$RUN/watch/a.md" --create <<<"a"
WATCH_A="$(jget "$OUT" seq)"
run script write "$RUN/elsewhere.md" --create <<<"not watched"
run script write "$RUN/watch/b.md" --create <<<"b"
WATCH_B="$(jget "$OUT" seq)"
wait_for_line "$WORK/watch.out" "\"seq\":$WATCH_B[,}]" || true
kill "$WATCH_PID" 2>/dev/null || true
OUT="$(cat "$WORK/watch.out")"
ERR="$(cat "$WORK/watch.err")"
check "one line per watched commit" "$(wc -l <"$WORK/watch.out" | tr -d ' ')" 2
check "first seq" "$(jget "$(sed -n 1p "$WORK/watch.out")" seq)" "$WATCH_A"
check "first op" "$(jget "$(sed -n 1p "$WORK/watch.out")" op)" change
check "first file" "$(jget "$(sed -n 1p "$WORK/watch.out")" files 0 path)" "$RUN/watch/a.md"
check "second seq" "$(jget "$(sed -n 2p "$WORK/watch.out")" seq)" "$WATCH_B"
run reader watch "$RUN/watch" --since 999999999
check "resync exit" "$CODE" 3
check "resync op" "$(jget "$OUT" op)" resync
check "resync reason" "$(jget "$OUT" reason)" ahead_of_head
check_contains "resync hint" "$ERR" "read again"
run stranger watch
check "refused token exit" "$CODE" 5
check "refused token status" "$(jget "$OUT" status)" forbidden
done_scenario

# --- Epochs: a restore resets every session -------------------------------------

scenario "bump-epoch is admin only; afterwards the CLI exits 3 with epoch_changed and resets the session"
bump_epoch "$HUMAN_TOKEN"
check "non-admin bump status" "$CODE" 403
check "non-admin bump body" "$(jget "$OUT" status)" forbidden
EPOCH_BEFORE="$(jget "$(cat "$AGENT_SESSION")" epoch)"
# A watch open during the restore stops with exit 3 and an epoch_changed line.
FOLLIA_TOKEN="$READER_TOKEN" FOLLIA_SESSION="" "$FOLLIA" watch >"$WORK/epoch-watch.out" 2>"$WORK/epoch-watch.err" &
EPOCH_WATCH_PID=$!
wait_for_line "$WORK/epoch-watch.err" "watching" || true
bump_epoch "$ADMIN_TOKEN"
check "admin bump status" "$CODE" 200
NEW_EPOCH="$(jget "$OUT" epoch)"
check "epoch moved by one" "$NEW_EPOCH" "$((EPOCH_BEFORE + 1))"
# Give it 10 s to stop on its own; a watch that hangs is a failure, not a stuck run.
for _ in $(seq 1 100); do
  kill -0 "$EPOCH_WATCH_PID" 2>/dev/null || break
  sleep 0.1
done
kill "$EPOCH_WATCH_PID" 2>/dev/null || true
set +e
wait "$EPOCH_WATCH_PID"
WATCH_CODE=$?
set -e
check "watch exit on epoch change" "$WATCH_CODE" 3
check "watch epoch_changed line" "$(jget "$(cat "$WORK/epoch-watch.out")" op)" epoch_changed
check "watch new epoch" "$(jget "$(cat "$WORK/epoch-watch.out")" epoch)" "$NEW_EPOCH"
run agent read "$TALK"
check "read after bump exit" "$CODE" 3
check "status" "$(jget "$OUT" status)" epoch_changed
check "epoch" "$(jget "$OUT" epoch)" "$NEW_EPOCH"
check_contains "hint" "$ERR" "namespace was restored; read again"
SESSION_JSON="$(cat "$AGENT_SESSION")"
check "session epoch" "$(jget "$SESSION_JSON" epoch)" "$NEW_EPOCH"
check "session seen reset" "$(jget "$SESSION_JSON" seen)" "{}"
check "session read set reset" "$(jget "$SESSION_JSON" read_set files)" "{}"
check "session namespace kept" "$(jget "$SESSION_JSON" namespace)" "$FOLLIA_NS"
run agent edit "$TALK" --old "Agents and people" --new "Agents and humans"
check "write without re-reading exits 4" "$CODE" 4
run agent read "$TALK"
check "read again exit" "$CODE" 0
run agent edit "$TALK" --old "Agents and people" --new "Agents and humans"
check "edit after re-read exit" "$CODE" 0
done_scenario

if ((FAILED)); then
  echo "Some scenarios FAILED."
  exit 1
fi
echo "All scenarios passed."

#!/usr/bin/env bash
# Start a local Worker for the two director briefings.
set -euo pipefail
cd "$(dirname "$0")/../worker"
port="${BRIEFING_PORT:-8796}"
base="http://127.0.0.1:$port"
if curl -s --max-time 1 "$base" >/dev/null; then
  echo "Port $port is in use. Choose another with BRIEFING_PORT." >&2
  exit 1
fi
pnpm build:wasm
FOLLIA_BRIEFING=1 pnpm build:ui
# Use only the public example credentials, in isolated local demo storage.
node_modules/.bin/wrangler dev --local --env dev --env-file .dev.vars.example --ip 127.0.0.1 --port "$port" --persist-to .wrangler/briefings &
worker_pid=$!
trap 'kill "$worker_pid" 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM
for ((i=0; i<100; i++)); do
  kill -0 "$worker_pid" || { echo "Worker exited before startup." >&2; exit 1; }
  if curl -fsS "$base/health" >/dev/null 2>&1; then break; fi
  sleep 0.2
done
curl -fsS -X POST -H "Authorization: Bearer dev-admin-token" "$base/v1/ns/demo/_admin/create" >/dev/null
echo "Budget guardrail  $base/ui/briefing/budget"
echo "Pricing release   $base/ui/briefing/pricing"
wait "$worker_pid"

#!/usr/bin/env bash
# Builds follia-wasm for the Worker and writes the wasm-bindgen output to
# worker/src/wasm/pkg/ (generated, gitignored).
#
# Needs: rustup target wasm32-unknown-unknown, and the wasm-bindgen CLI at the
# exact version pinned in crates/follia-wasm/Cargo.toml.
# wasm-opt is not used (not installed); see README "Local development".
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out_dir="$root/worker/src/wasm/pkg"

cargo build \
  --manifest-path "$root/Cargo.toml" \
  --target wasm32-unknown-unknown \
  --release \
  -p follia-wasm

# --experimental-reset-state-function adds `__wbg_reset_state()`, which
# worker/src/core.ts calls to re-instantiate the module after a trap.
wasm-bindgen \
  --target web \
  --experimental-reset-state-function \
  --out-dir "$out_dir" \
  "$root/target/wasm32-unknown-unknown/release/follia_wasm.wasm"

wasm_file="$out_dir/follia_wasm_bg.wasm"
raw_bytes=$(wc -c < "$wasm_file" | tr -d ' ')
gzip_bytes=$(gzip -9c "$wasm_file" | wc -c | tr -d ' ')
echo "follia_wasm_bg.wasm: ${raw_bytes} bytes raw, ${gzip_bytes} bytes gzip"

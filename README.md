# Follia

A versioned file store for agents and humans. See [docs/SPEC.md](docs/SPEC.md) and [docs/PLAN.md](docs/PLAN.md).

## Local development

Requirements: Rust with the `wasm32-unknown-unknown` target, the `wasm-bindgen` CLI at exactly the version pinned in `crates/follia-wasm/Cargo.toml` (0.2.127), Node.js 22.12+ and pnpm. No Cloudflare account is needed; everything runs locally.

```sh
cargo test --workspace          # Rust core and WASM wrapper

cd worker
pnpm install
pnpm dev                        # builds the WASM, then `wrangler dev --env dev` on localhost:8787
pnpm test                       # vitest in workerd, with real Durable Object SQLite
pnpm typecheck                  # needs the WASM built once (pnpm build:wasm)
pnpm check:bundle               # `wrangler deploy --dry-run`: reports the bundle size
```

```sh
curl -s localhost:8787/health
curl -s localhost:8787/v1/ns/demo/_info
```

`scripts/build-wasm.sh` compiles `crates/follia-wasm` and writes the wasm-bindgen output to `worker/src/wasm/pkg/` (generated, not committed). `wasm-opt` is not part of the build yet. After changing `wrangler.jsonc`, run `pnpm types` to regenerate `worker-configuration.d.ts`.

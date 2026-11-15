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

### Dev tokens

Clients authenticate with Phase 0 dev tokens from the `FOLLIA_DEV_TOKENS` secret. For `pnpm dev`, create `worker/.dev.vars` (gitignored) from the example, which defines three tokens for the `demo` namespace: an agent writer (`dev-agent-token`), a human writer (`dev-human-token`) and a read-only reader (`dev-reader-token`):

```sh
cp worker/.dev.vars.example worker/.dev.vars
```

The tests use their own tokens, set in `worker/vitest.config.ts`.

### WebSocket protocol

`GET /v1/ns/:ns/ws` upgrades to a WebSocket. Send the token as `Authorization: Bearer <token>`, or, from browsers and Node's built-in `WebSocket`, as the subprotocol list `follia.v1, follia.token.<token>`. Requests are JSON text frames `{"id": 1, "op": "read" | "list" | "batch" | "commit", ...}`; replies are `{"id": 1, "result": ...}` or `{"id": 1, "error": {"status": "conflict", ...}}`. `{"op":"ping"}` is answered with `{"op":"pong"}`.

### Demo

With `pnpm dev` running in `worker/`, in another terminal:

```sh
AGENT_TOKEN=dev-agent-token HUMAN_TOKEN=dev-human-token node scripts/ws-demo.mjs
```

It shows a human edit winning over a stale agent edit (the agent gets a conflict with a diff and the human's commit), then a two-file commit with a stale read precondition writing nothing. `FOLLIA_URL` (default `ws://localhost:8787`) and `FOLLIA_NS` (default `demo`) override the target. Each run writes under its own `demo-<timestamp>/` folder.

`scripts/build-wasm.sh` compiles `crates/follia-wasm` and writes the wasm-bindgen output to `worker/src/wasm/pkg/` (generated, not committed). `wasm-opt` is not part of the build yet. After changing `wrangler.jsonc`, run `pnpm types` to regenerate `worker-configuration.d.ts`.

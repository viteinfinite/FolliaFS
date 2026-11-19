# Follia

A versioned file store for agents and humans. See [docs/SPEC.md](docs/SPEC.md) and [docs/PLAN.md](docs/PLAN.md).

## Local development

Requirements: Rust with the `wasm32-unknown-unknown` target, the `wasm-bindgen` CLI at exactly the version pinned in `crates/follia-wasm/Cargo.toml` (0.2.127), Node.js 22.12+ and pnpm. No Cloudflare account is needed; everything runs locally.

```sh
cargo test --workspace          # Rust core and WASM wrapper

(cd packages/editor-ui && pnpm install)   # the editing UI, served by the Worker

cd worker
pnpm install
pnpm dev                        # builds the WASM and the UI, then `wrangler dev --env dev` on localhost:8787
pnpm test                       # vitest in workerd, with real Durable Object SQLite
pnpm typecheck                  # needs the WASM built once (pnpm build:wasm)
pnpm check:bundle               # `wrangler deploy --dry-run`: reports the bundle size
```

```sh
curl -s localhost:8787/health
curl -s -X POST -H "Authorization: Bearer dev-admin-token" localhost:8787/v1/ns/demo/_admin/create
curl -s localhost:8787/v1/ns/demo/_info
```

A namespace must be created before use (`POST /v1/ns/:ns/_admin/create` with a static admin token, or `follia namespace create`): `201 {"namespace", "created": true, "epoch"}` the first time, `200` with `"created": false` afterwards. Until then it stores nothing and answers 404 for `_info`, the socket and its site. `scripts/seed-deck.sh` and `scripts/cli-e2e.sh` create `demo` if needed.

### Tokens

**Static tokens** come from the `FOLLIA_DEV_TOKENS` secret: the bootstrap and break-glass path, the only tokens that can create a namespace or call `_admin` routes. They cover every path of their namespaces and never expire. For `pnpm dev`, create `worker/.dev.vars` (gitignored) from the example, which defines four tokens for the `demo` namespace: an agent writer (`dev-agent-token`), a human writer (`dev-human-token`), a read-only reader (`dev-reader-token`) and an admin (`dev-admin-token`):

```sh
cp worker/.dev.vars.example worker/.dev.vars
```

**Issued tokens** are created by an admin of a namespace and live in that namespace's database (only their SHA-256 is stored). Each has a name (the identity recorded on its commits), a kind (`agent`, `human`, or `backend`, which commits as `system`), read or write access, path globs (`*` within a segment, `**` across segments; default `**`), an admin flag and an expiry (1 minute to 1 year). A token's globs limit every op: naming a path outside them (read, blame, log of a path, a commit's ops or read set, revert) is `forbidden`; `list` and `log` leave other paths out, and a listed folder's `membership_seq`/`content_seq` count only visible paths, which is also how the token's folder preconditions are checked. Writes under `.follia/` need an admin. An expired token is refused at the upgrade (401) and on its socket's next request; revoking a token closes its sockets. A refused socket receives `{"op": "forbidden", "message"}` and is closed with code 4003.

The TypeScript client also offers the optional `follia.auth-close` subprotocol. On an authentication refusal the Worker closes that socket with code 4003 before sending a hello. This lets browsers report a terminal credential error and release queued requests during reconnect. Other clients continue to receive HTTP 401 or 403 at the handshake.

The tests use their own tokens, set in `worker/vitest.config.ts`.

### WebSocket protocol

`GET /v1/ns/:ns/ws` upgrades to a WebSocket. Send the token as `Authorization: Bearer <token>`, or, from browsers and Node's built-in `WebSocket`, as the subprotocol list `follia.v1, follia.token.<token>`. Requests are JSON text frames `{"id": 1, "op": "read" | "list" | "batch" | "commit" | "log" | "blame" | "revert" | "subscribe" | "unsubscribe" | "lease" | "release" | "leases" | "token_create" | "token_list" | "token_revoke", ...}`; replies are `{"id": 1, "result": ...}` or `{"id": 1, "error": {"status": "conflict", ...}}`. `{"op":"ping"}` is answered with `{"op":"pong"}` by the runtime, without waking the Durable Object (send it every 30 s or so to keep idle connections open through proxies).

- The first frame on a socket is `{"op": "hello", "epoch": N, "head_seq": M}`. Results of `read`, `list` and `commit` carry the `epoch`; `read` and `list` also carry the `head_seq` they were read at.
- `commit` needs an `idempotency_key` (1 to 128 printable ASCII characters). Resending the same commit with the same key within 24 hours returns the first result with `"replayed": true`; the same key with a different payload is `invalid` (`details: ["idempotency_key_reused"]`). Failed commits are not remembered.
- `read` takes `paths` as strings or `{"path", "if_hash"?, "since_version"?}`, and an optional `at_seq`. `if_hash` answers `{"status": "not_modified", "version", "content_hash"}` when the content is unchanged; `since_version` answers `{"version", "content_hash", "base_version", "diff"}` when the diff is under 40% of the file (and `not_modified` at the same version); `at_seq` reads every file as of that commit, or fails with `snapshot_expired` below the history floor or from another epoch.
- `log {path? | prefix?, before_seq?, limit?}` lists commits newest first (`seq, author, kind, message, created_at, reverts_seq` and the `files` each changed: `path, version, deleted`; at most 100 per commit, then `files_truncated`), filtered to commits touching the path or prefix. Default limit 50, at most 500; pass `next_before_seq` back as `before_seq` for the next page (null on the last page). Commits below `history_floor_seq` (in the result) are not listed.
- `blame {path, at_seq?}` returns each line of the live file (or the file at `at_seq`) with the `seq`, `author` and `created_at` of the commit that introduced it. History starts at the file's latest creation and walks at most 200 versions (16 MiB), back to the version live at the history floor; when it stops earlier, older lines are attributed to the oldest version walked and `truncated` is true.
- `revert {seq, paths?, message?, idempotency_key}` is a commit (the caller's `kind`, default message `Revert #<seq>`, `reverts_seq: <seq>` in the result and in `log`) that puts each path commit `seq` changed (or only `paths`) back as it was just before `seq`, deleting paths `seq` created. Each path must still be at the version `seq` produced (for a path `seq` deleted: still that same tombstone, not a newer one), else a normal `conflict` with a diff (for a deleted path: `diff` null, and the commits since its tombstone). Idempotency, permissions and limits are those of `commit`. An unknown `seq` is `not_found` (`{"status", "message", "seq"}`); a `seq` whose previous state is below the history floor is `snapshot_expired`; `paths` the commit did not touch are `invalid` (listed in `details`).
- **Change stream.** `subscribe {prefix, since_seq?, epoch?}` (prefix normalized like `list`; `""` is the whole namespace; read-only tokens may subscribe) replies `{subscription_id, prefix, epoch, head_seq, backlog}`. With `since_seq`, the reply is followed by `backlog` change frames, one per commit in `(since_seq, head_seq]` that touched the prefix, oldest first; then live frames follow for every later commit, never out of order, never twice, with no gap. One commit gives one frame per socket, `{"op": "change", "subscriptions": [ids], seq, epoch, author, kind, message, created_at, reverts_seq, "files": [{path, version, deleted, content_hash}]}`, listing only the files under a matching subscription's prefix and inside the token's globs (no frame when none is left; at most 500 files, then `files_truncated`). Frames carry no content: read what you need (`if_hash` and `since_version` keep it cheap). When the backlog cannot be served, `{"op": "resync", subscription_id, reason, epoch, head_seq}` follows the reply instead (`reason`: `epoch_changed` when `epoch` is not the current one, `below_history_floor`, `ahead_of_head`, or `backlog_too_large` past 1000 commits); the subscription stays live from `head_seq`, so re-read and carry on. At most 32 subscriptions per socket. `unsubscribe {subscription_id}` stops one (`not_found` for an id this socket does not hold). Subscriptions live in SQLite (they survive hibernation) and go with their socket: closed, refused (expired or revoked token), or closed by an epoch change. To resume after a reconnect, subscribe again with the last seq you processed and the epoch you saw.
- **Explicit rebase.** An `edit` op may set `"rebase": true`. When its `expect` is stale only because of commits made by the caller's own identity (none by a human, none deleting the file, at most 100, the expected version still at or above the history floor) and `old` still matches exactly once, the edit is applied to the current content and the result lists `"rebased": [{path, from_version, to_version, over: [seqs]}]`. Otherwise it is the normal conflict, with `rebase_refused` saying why. Other ops, `reads` and `folders` stay strict; validation runs on the rebased content. Clients treat a rebased file as not seen by the model.
- **Leases** (advisory, never block a commit). `lease {path, ttl_seconds?, bind_to_connection?}` (default 300 s, at most 3600; needs write access to the path) takes or renews a lease held by the caller's identity: `{granted: true, path, holder, expires_at, bound}`; when someone else holds it, `{granted: false, path, holder, expires_at}`, which is not an error. With `bind_to_connection: true` it also ends when the socket closes. `release {path}` (its holder or an admin) answers `{path, released}`; `leases {prefix}` lists the live leases the token's globs cover. A current `read` adds `lease: {holder, expires_at}` to leased files. Subscribers whose prefix (and globs) cover the path get `{"op": "lease", subscriptions, path, holder, expires_at}` and `{"op": "lease_released", subscriptions, path}` (released, expired or gone with its socket). Leases expire on the alarm and are cleared by an epoch change.
- **History.** Commits older than 30 days fall below `history_floor_seq`, where history is pruned (the state at the floor stays readable); while the database is over its budget (2 GB) the floor moves further, but never past commits younger than 1 hour. When the budget still cannot be met, commits that store new content are `too_large` ("the namespace history budget is full"); deletes, reverts and writes of content already stored still work. `_info` reports `history_floor_seq`, `database_size`, `history_budget_bytes` and `history_budget_full`. Pruning runs in small batches on the namespace's alarm. The settings are `meta` keys (`history_retention_ms`, `history_budget_bytes`, `history_min_floor_age_ms`, `history_prune_interval_ms`); there is no op to change them yet.
- Any request may carry the `epoch` it was made in; from an old epoch it fails with `{"status": "epoch_changed", "epoch": <current>}`.
- `regex_replace` may pass `"expect": "any"` to replace in whatever version is current; refused (`invalid`) for agent tokens. Every other op needs a version or `"absent"`.
- Token ops, for admins of the namespace: `token_create {name, kind, access?, paths?, admin?, expires_in}` returns the token with its secret (`"token": "fol_…"`), the only time it is shown; `token_list {}` lists tokens without secrets, with a `status` (`active`, `expired`, `revoked`); `token_revoke {token_id}` revokes one. An admin token covers every path with write access; a token issued by an issued token cannot outlive it; a name is never reused in a namespace (revoked and expired tokens included) and never equals a static token's identity.
- **Validation.** `.follia/rules.json` (`{"rules": [{"paths": ["data/prices.json", "data/*.json"], "schema": ".follia/schemas/prices.schema.json"}]}`) attaches JSON Schemas (under `.follia/`, any draft, no remote `$ref`) to paths. Every file a commit creates or changes that matches a rule must be JSON valid against each matching schema, checked on the result of the commit; otherwise the commit is `invalid` with `errors: [{path, schema, instance_path, message}]` (at most 20). Files a commit does not touch are not checked again. A commit changing `.follia/` must leave the rules usable: the rules parse and every schema exists and compiles.

**Epochs.** A control-plane Durable Object (`ControlDO`) holds each namespace's authoritative epoch. When it changes (a point-in-time restore), the namespace adopts it, forgets its idempotency keys, subscriptions and leases, sends `{"op": "epoch_changed", "epoch": N}` to every socket and closes it with code 4001. To simulate a restore locally:

```sh
curl -s -X POST -H "Authorization: Bearer dev-admin-token" localhost:8787/v1/ns/demo/_admin/bump-epoch
```

### Stakeholder demos

With the local development dependencies installed, run this from the repo root and leave it running:

```sh
./scripts/live-briefings.sh
```

- [Budget guardrail](http://127.0.0.1:8796/ui/briefing/budget) creates a budget as the agent. Enter a director’s cap, save it as the human, then submit the agent’s stale version to see the conflict.
- [Pricing release](http://127.0.0.1:8796/ui/briefing/pricing) lets you publish a price across two files in one commit, revert it, and inspect both restored values.

Each run creates a unique folder in the local demo namespace. Expand **Inspect Worker responses** for file paths, versions, and commit history. The launcher binds to loopback, uses the example dev tokens, and stores demo state in `worker/.wrangler/briefings`. Ctrl+C stops the Worker. Set `BRIEFING_PORT` to change the port.

### Demo

With `pnpm dev` running in `worker/`, in another terminal:

```sh
AGENT_TOKEN=dev-agent-token HUMAN_TOKEN=dev-human-token node scripts/ws-demo.mjs
```

It shows a human edit winning over a stale agent edit (the agent gets a conflict with a diff and the human's commit), then a two-file commit with a stale read precondition writing nothing. `FOLLIA_URL` (default `ws://localhost:8787`) and `FOLLIA_NS` (default `demo`) override the target. Each run writes under its own `demo-<timestamp>/` folder.

`examples/backend.mjs` is UC5, a Node backend on the TS client (`packages/client-ts`): it reads `data/prices.json` with its version, then prints every change under `data/` live and re-reads the changed files:

```sh
(cd packages/client-ts && pnpm install && pnpm build)
FOLLIA_TOKEN=dev-reader-token node examples/backend.mjs
```

`scripts/watch-e2e.sh` checks the change stream across a server restart: it starts its own server (port 8799, state in a temporary directory, so a `pnpm dev` on 8787 is left alone), runs `follia watch data/` and `examples/backend.mjs`, commits with the CLI, restarts the server and commits again before the watchers reconnect, and checks that both printed every commit seq exactly once, in order. It stops every process it started.

```sh
scripts/watch-e2e.sh
```

`scripts/build-wasm.sh` compiles `crates/follia-wasm` and writes the wasm-bindgen output to `worker/src/wasm/pkg/` (generated, not committed). `wasm-opt` is not part of the build yet. After changing `wrangler.jsonc`, run `pnpm types` to regenerate `worker-configuration.d.ts`.

## Website

Every namespace is also a public, read-only website (no token), served from its Durable Object behind the Workers Cache (spec "Web serving"). With `pnpm dev` running, seed the demo deck from `examples/deck/` and open it:

```sh
scripts/seed-deck.sh
open http://demo.localhost:8787/deck/              # host mode: <ns>.<SITE_DOMAIN>
open http://localhost:8787/site/demo/deck/         # path mode, for browsers that don't resolve *.localhost (Safari)
```

- **Routing.** A request to `<ns>.<SITE_DOMAIN>` (`SITE_DOMAIN` is a `vars` entry in `worker/wrangler.jsonc`, `localhost` in development) is a site request for every path; other hosts keep the API routes, plus `/site/<ns>/...` (path mode). Directories serve `index.html` (`/deck` redirects to `/deck/`), a missing file serves `404.html` with status 404 when it exists, and `.follia/` is never served.
- **Pages** are served at their normal URL with `Cache-Control: public, max-age=3, stale-while-revalidate=10` and an `ETag` (epoch, head seq, content hash, rewriter version); `If-None-Match` gets a 304. A commit is visible within about 3 s.
- **Snapshot links.** In HTML, asset URLs (`src`, `srcset`, stylesheet/preload/icon `link[href]`, `poster`, `object[data]`, SVG `href`) are rewritten to `/_s/<epoch>-<seq>/<path>`, where `seq` is the commit that last changed that asset, so unchanged assets keep their URL. Snapshot URLs are cached for a year (`immutable`); from another epoch or past the head they are `404 no-store`, below the history floor `410 no-store`. Each page gets `<meta name="follia-seq" content="<epoch>-<seq>">` and an import map sending root-absolute module imports to its snapshot. Root-absolute `url()` and `@import` in CSS point into the stylesheet's snapshot. Links (`a[href]`), forms and canonical links are never rewritten, so root-absolute links leave the site in path mode.
- **`follia.fetch()`.** Include `<script src="/_follia/follia.js"></script>`, then `follia.fetch("/data/prices.json")` reads the file at the page's commit (and reloads the page on 410).

**Gate demo** (Phase 0): two CLI agent sessions and a scripted UI writer (`scripts/gate-ui-writer.mjs`) add lines to `deck/index.html` and keys to `data/prices.json` at the same time, retrying on conflicts; the script then checks that no update was lost. Run it after seeding, with the deck open in a browser:

```sh
scripts/gate-demo.sh          # ROUNDS=8 for a longer run
```

## Editing UI

With `pnpm dev` running, open **http://127.0.0.1:8787/ui/** (the editor has its own host, see below), paste a token (`dev-human-token`) and pick the namespace. The header shows the token's identity and scopes (from `GET /v1/ns/:ns/_whoami`).

- **Files**: the tree lists what the token can read; "New file" creates an empty file (`expect: "absent"`), "Delete" asks first.
- **Autosave** (plain mode): after 1.5 s without typing, and at least every 5 s while typing, the editor commits the whole text with `expect` = the version it is based on (never `"any"`), with an idempotency key; a save whose reply was lost is resent with the same key before anything newer. The header shows the path, the version and "Saved" / "Unsaved changes" / "Saving…".
- **Live**: another writer's commit reloads the file in place when there are no unsaved changes (the cursor stays where it was). With unsaved changes, the **conflict view** opens at once: "claude-agent (agent) changed this file", their version and yours side by side with the differing lines marked, and *Keep mine* (commit your text on their version), *Take theirs*, or *Edit a merge* (both versions between conflict markers; saved on their version). If the file moves again, the save conflicts again: nothing is overwritten unseen.
- **History**: the file's `log`, and *Revert* of one commit's change to this file (the `revert` op, refused while you have unsaved changes); a conflict or error is shown under the history.
- **Errors**: schema errors (one line each), `forbidden`, `too_large`; a lease held by someone else is a warning. Read-only tokens get a read-only editor.

**Hosts.** The UI is served only under `/ui/` on `EDITOR_HOST` (`vars` in `worker/wrangler.jsonc`: `127.0.0.1` in development), never on a site host, and path-mode sites (`/site/<ns>/`) are refused on that host, so no agent-written page shares the editor's origin (and its token). Sites stay on `localhost` and `*.localhost`. In production, set `EDITOR_HOST` to a host of its own, outside `SITE_DOMAIN`. The UI keeps the token in `sessionStorage` (this tab only), renders file content as text only, and is served with a strict CSP (no inline script, connections to its own origin only), `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `nosniff`.

The UI is plain TypeScript in `packages/editor-ui` (`src/logic/` holds the pure parts: autosave state machine, line diff, conflict decisions), bundled with esbuild into `dist/ui/`, which the Worker serves as static assets. `pnpm build`, `pnpm typecheck`, `pnpm test` (vitest) there; `worker`'s `pnpm dev` and `pnpm test` build it first. `scripts/ui-e2e.sh` drives it in a real browser (agent-browser) against `pnpm dev` while the agent edits with the CLI: open, autosave, live update, the three conflict resolutions, revert.

## TS client

`packages/client-ts` (`@follia/client`) is for Node backends (22+) and browsers: ESM, no runtime dependencies, the global `WebSocket`, the token sent as the `follia.token.<token>` subprotocol.

```js
import { connect, ConflictError } from "@follia/client";

const client = await connect({ url: "ws://localhost:8787", namespace: "demo", token });
const { files, head_seq } = await client.read(["data/prices.json"]);
await client.commit({ ops: [{ op: "write", path: "data/prices.json", content, expect: files[0].version }] });
const subscription = await client.subscribe("data/", {
  sinceSeq: head_seq,                                 // miss nothing after the read
  onChange: (change) => console.log(change.seq, change.files),
  onResync: (resync) => reloadEverything(),          // changes could not be replayed
});
```

`read`, `list`, `batch`, `log`, `commit`, `revert`, `subscribe`, `lease`, `release`, `leases` and `request(op, args)` for anything else. `subscribe` takes an optional `onLease` for the `lease` / `lease_released` frames under its prefix (not replayed after a reconnect: call `leases(prefix)`). A commit result's `rebased` lists edits sent with `rebase: true` that were applied over the caller's own commits. Requests are pipelined. Server errors are typed (`ConflictError`, `InvalidError`, `ForbiddenError`, `NotFoundError`, `EpochChangedError`, …) and carry the server's body in `error.body`; a lost connection is a `TransportError`. `commit` and `revert` generate an idempotency key when there is none and, after a transport failure, resend once with the same key; both accept the `epoch` their base versions were read in (a restore since then fails them with `epoch_changed`). `onConnectionChange(connected)` reports lost connections and reconnects. The client reconnects on its own with backoff (250 ms doubling to 5 s, with jitter); requests made meanwhile wait, and every subscription is sent again from the last seq it delivered, so no change is missed or repeated. After an epoch change (`epoch_changed` closes the socket) the subscriptions come back with their old epoch and get `onResync`. A refused token stops the client and calls `onClose`. Develop it with `pnpm install`, `pnpm typecheck`, `pnpm test` (vitest against a fake server) and `pnpm build` (to `dist/`).

## CLI

`follia` reads, lists and commits against a namespace. It is built for shell agents (Claude Code, Codex) as much as for people: every command prints one JSON document on stdout, multi-line text goes on stdin, and a conflict exits with code 3 and a diff.

```sh
cargo install --path crates/follia-cli   # installs `follia`
```

| Variable | Flag | Meaning |
| --- | --- | --- |
| `FOLLIA_URL` | `--url` | Server, `ws://` or `wss://` (default `ws://localhost:8787`) |
| `FOLLIA_TOKEN` | (none) | Token, required; read only from the environment, never printed |
| `FOLLIA_NS` | `--ns` | Namespace, required |
| `FOLLIA_SESSION` | `--session` | Session state file; give each agent session its own |

Commands: `namespace create` (static admin token; exits 0 when it exists), `token create --name N --kind agent|human|backend [--read-only] [--path GLOB ...] [--admin] [--expires-in 30d]` (prints the token with its secret, once), `token list`, `token revoke ID` (admin tokens; others exit 5), `read <path>...` (`--raw` for one file: content on stdout, `{path, version, content_hash, kind}` on stderr; `--at-seq N` for a snapshot; for one path, `--if-hash H` for `not_modified` when unchanged and `--since V` for a diff from version V), `list [prefix]`, `write <path>` (content on stdin, byte for byte; `--create` to create), `edit <path>` (`--old`/`--new`, or `{"old", "new"}` on stdin; `--rebase` to apply it over your own token's commits since the version you saw, see below), `regex <path>` (`--pattern`/`--replacement`/`--expect-matches`, or the same as JSON on stdin; `--any-version` for `expect: "any"`, refused for agents), `patch <path>` (JSON Patch on stdin), `mv <from> <to>` (`--overwrite`), `mv-dir <from> <to>`, `rm <path>`, and `commit` (`{"ops", "reads"?, "folders"?, "message"?}` on stdin; `--idempotency-key K` to make a scripted commit safe to rerun). Write commands take `-m` for the message, `--expect <N|absent>` to override the base version, and `--no-read-set`.

Change stream: `watch [PREFIX] [--since SEQ]` prints one compact JSON line per commit under the prefix (the server's `change` frame) and flushes it, until stopped. It reconnects on its own with backoff (250 ms to 5 s) and subscribes again from the last seq it printed, so a server restart or a network drop costs no line and repeats none. It stops when it can no longer promise that: a `resync` line exits 3 (read again, then watch from its `head_seq`), as does `{"op": "epoch_changed", "epoch"}` when the namespace is restored; a refused token prints the error and exits 5. `watch` uses no session file and has no timeout.

Leases: `lease PATH [--ttl SECS]` (default 300, at most 3600) takes or renews an advisory lease and prints `{granted, path, holder, expires_at}`; held by someone else it prints `"granted": false` with their name and still exits 0. `release PATH` (holder or admin; exits 5 otherwise) and `leases [PREFIX]`. `read` shows a `lease` on leased files. Leases never block commits.

Rebase: `edit --rebase` sends the edit with `rebase: true`. If the file changed since the version you saw only through commits of your own token, the edit lands on the current content, the result lists them under `rebased`, and the file is removed from the session's `seen`: you have not seen its new content, so the next write to it exits 4 until you read it. Over anyone else's commit (or a human's) it exits 3 with the diff and `rebase_refused`.

Audit and undo: `log [PATH] [--prefix P] [--before SEQ] [--limit N]` (newest first; page with `--before <next_before_seq>`), `blame PATH [--at-seq N] [--text]` (JSON, or `seq author | line` per line with `--text`), and `revert SEQ [--path P ...] [-m M] [--idempotency-key K]`. `log` and `blame` record nothing in the session. `revert` is sent like a commit (one resend with the same key if the connection drops) and exits like one: 3 when a path changed after `SEQ` (with the diff), 4 for an unknown `SEQ` (`not_found`), history below the floor (`snapshot_expired`) or a `--path` the commit did not touch. A successful revert records the new versions as seen; it does not attach or clear the read set.

Working copies (UC4): `clone NS[/FOLDER] DIR` copies a namespace, or one folder of it, into a new or empty folder to edit in any editor; `.follia-clone/` in it records, per file, the server version it is based on and its hash. Inside the clone (or with `--dir DIR`): `status` lists local changes (no network); `push [-m M]` commits every change (modified, added, deleted) in one commit based on the recorded versions, and if any of those files changed on the server it commits nothing and exits 3, listing them with who changed them; `pull` updates the files you did not change and never overwrites one you did: when the server changed it too, it saves the server's copy under `.follia-clone/theirs/` and exits 3; merge, then `resolve PATH...` and push. `.follia-clone/ignore` lists local files never pushed (editor swap files, `.DS_Store`, `.git/`; untracked files only). Files must be UTF-8 text: push exits 4 on anything else until it is ignored. These commands use the clone's server and namespace (FOLLIA_NS is not needed) and no session file. After a restore, push exits 3 and `pull` resyncs, keeping your edits.

**Session file.** With `FOLLIA_SESSION` set, the CLI records the version of every file you `read` (`seen`) and every folder you `list`, and keeps them as the read set of your next commit. A write is based on the version you last saw: `--expect`, else `--create` (absent), else `seen`. The CLI never fetches a version on your behalf, so a write to a file you have not read exits 4. Each commit attaches the read set (`reads` for files, `folders` with `membership_seq`), so it fails if anything you relied on changed. A successful commit records the new versions and clears the read set; a conflict clears the read set and keeps `seen`; any other failure changes nothing. A diff (`--since`) or `not_modified` answer counts as seen at the returned version; a snapshot read (`--at-seq`) records nothing. The session also records the namespace's epoch: when the namespace was restored, the next command exits 3 with `{"status": "epoch_changed", "epoch": N}` and the session's versions are reset, so read again. If the connection drops during a commit, the CLI reconnects once and resends it with the same idempotency key. Without `FOLLIA_SESSION`, writes need `--expect` or `--create`.

**Exit codes.** 0 ok; 1 transport, protocol, internal or session-file error; 2 usage; 3 conflict or `epoch_changed`; 4 rejected as written (`invalid`, schema errors included, `match_count`, `too_large`, `not_found`, a namespace that does not exist, `snapshot_expired`, or no known base version); 5 forbidden (unknown, expired or revoked token, a path outside the token's globs, `.follia/` without admin).

An agent's session, with `pnpm dev` running:

```sh
export FOLLIA_TOKEN=dev-agent-token FOLLIA_NS=demo FOLLIA_SESSION=~/.follia/sessions/agent-1.json

follia read talks/my-talk.md          # records v1 as seen
follia edit talks/my-talk.md <<'EOF'
{"old": "An abstract about files.\nAgents edit them.\n",
 "new": "An abstract about `shared` files.\nAgents and \"humans\" edit them, $safely.\n"}
EOF
echo $?                               # 0, or 3 with a diff if someone changed the file since v1
```

On exit 3, run `follia read` again, look at the diff on stdout, and redo the edit. `scripts/cli-e2e.sh` runs the main scenarios (create and edit, a stale edit, multi-line edits, match counts, permissions, a stale read set, a listed folder, idempotent retries, snapshot, conditional and delta reads, log, blame and revert, tokens and schemas, `edit --rebase` and leases, `watch`, clone/push/pull/resolve, and an epoch bump) against `pnpm dev`.

## MCP server

`follia mcp` serves the CLI's commands as MCP tools over stdio, for hosts that launch local processes but give the model no shell (Claude Desktop, Claude Code, Cursor). It is a subcommand of the same binary, so `cargo install --path crates/follia-cli` installs it. It reads `FOLLIA_URL`, `FOLLIA_TOKEN` and `FOLLIA_NS` (or `--ns`) like the CLI; give it its own token (an agent token per host is best: every commit is attributed to it).

Register it with Claude Code (`-s user` for every project, `-s project` to share it through `.mcp.json`, without the token):

```sh
claude mcp add follia -e FOLLIA_URL=ws://localhost:8787 -e FOLLIA_TOKEN=<token> -e FOLLIA_NS=demo \
  -- "$(command -v follia)" mcp
claude mcp list                       # follia: ... ✔ Connected
```

Claude Desktop: add it to `claude_desktop_config.json` (Settings → Developer → Edit Config) and restart the app. Use the absolute path of the binary; Desktop does not use your shell's `PATH`.

```json
{
  "mcpServers": {
    "follia": {
      "command": "/Users/me/.cargo/bin/follia",
      "args": ["mcp", "--ns", "demo"],
      "env": { "FOLLIA_URL": "ws://localhost:8787", "FOLLIA_TOKEN": "<token>" }
    }
  }
}
```

Tools: `read` (paths; `since_version` for a diff, `at_seq` for history), `list`, `write` (`create: true` for a new file), `edit` (`old`/`new`, `rebase`), `regex_replace`, `patch` (JSON Patch), `commit` (several ops, all or nothing), `mv`, `rm`, `log`, `blame`, `revert`, `lease`, `release`, `leases`. `read`, `list`, `log`, `blame` and `leases` are marked read-only; `rm` and `revert` destructive.

How it behaves:

- **Same rules as a CLI session.** The server keeps one session in memory for its whole life (versions seen, read set, folders listed). A change is always based on the version the model last read through it, so a file must be read before it is changed; there is no `expect` argument. The read set goes with the next commit; a commit or a conflict clears it; a file whose edit was rebased or merged into a live session must be read again. The session is not written to disk (`FOLLIA_SESSION` is ignored): a restarted server starts with nothing seen. Claude Desktop runs one server for all its chats, so a file read in one chat counts as read in the next; every change is still checked against what other writers did since.
- **Results.** Successes give a short text (path, version, seq) and the server's JSON as `structuredContent`; `read` gives each file's content between marker lines. Failures are tool results with `isError: true`: a conflict carries the diff, who changed the file and their kind (human or agent), and tells the model to read again and adapt, or ask the user, never to repeat the change. `invalid` (schema errors included), `match_count`, `too_large`, `not_found` and `forbidden` carry the server's message; a lost connection says the change may or may not have landed.
- **Notifications.** Over its connection the server follows the namespace's change stream. At the next tool call, the result starts with one line for files the model read that others changed since: `Changed since you read: talks/x.md (v12 by alice-ui). Read them again before changing them.`
- **Connection.** One WebSocket for the session, opened on first use and reopened when it drops; a request whose connection dropped is sent once more (commits with the same idempotency key, so never twice). After a restore (`epoch_changed`) the session forgets every version and the model is told to read again. Leases are bound to the connection: they also end when the server stops.
- stdout carries only protocol messages; connection events go to stderr. Neither ever shows the token or file contents.

`node scripts/mcp-e2e.mjs` runs `follia mcp` as a host would against `pnpm dev`: UC1.1, UC1.3 against a human's `follia edit` (conflict with the diff, then re-read and retry), a write without a read, multi-file commits, `log` and `blame`, and `forbidden` for read-only and scoped tokens.

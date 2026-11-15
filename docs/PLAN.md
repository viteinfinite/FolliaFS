# Follia — Checkpoint Plan

Source: [SPEC.md](SPEC.md). Built with the checkpoint-driven flow: each checkpoint is implemented by a fresh subagent, reviewed and deployed by the main thread, then approved by the user before the next starts.

Checkpoints follow the spec's roadmap phases. Each one ships to `dev` on its own.

## Layout (target)

```
FolliaFS/
  Cargo.toml                 # Rust workspace
  crates/
    follia-core/             # pure functions: paths, hashing, edits, regex, JSON Patch, diff, preconditions, schema
    follia-wasm/             # wasm-bindgen wrapper around follia-core for the Durable Object
    follia-client/           # protocol types + WebSocket client (native)
    follia-cli/              # `follia` binary
  worker/                    # Cloudflare Worker, NamespaceDO, ControlDO (TypeScript), wrangler config, vitest-pool-workers tests
  packages/
    client-ts/               # TS client (read, commit, subscribe)
    editor-ui/               # editing UI
  docs/
```

Environments: `dev` (wrangler env, `follia-dev` Worker) for every checkpoint; `staging` when PITR, tiered cache and purges need the real platform.

## Phase 0 — Demo

Gate (spec): two agents through the CLI and a scripted UI writer update the same files with no lost update, on video in under two minutes.

### CP1 — Rust core, pure functions
Workspace + `follia-core`: path normalization (relative, no `..`, no control chars, length cap, prefixes end in `/`, `.follia/` reserved flag), SHA-256 content hash, `str_replace` (must match once), `regex_replace` (`regex` crate, caps on pattern size, compiled size, match count; `expect_matches`), JSON Patch incl. `test`, unified diff (3 lines context), precondition evaluator (file `expect` version/`absent`, folder `membership_seq`/`content_seq`) over an in-memory state, structured errors (`conflict`, `invalid`, `not_found`, `forbidden`, `too_large`, `match_count`). No I/O.
· **Check:** `cargo test -p follia-core`; named tests mapped to contract points 2–4 and 6.

### CP2 — Worker + Durable Object skeleton on dev
`git init`; `worker/` with wrangler config; SQLite-backed `NamespaceDO` with schema for `files`, `blobs`, `commits`, `file_versions`, `idempotency`, `meta`; `follia-wasm` (wasm-pack, `wasm-opt`, trimmed regex Unicode tables) loaded lazily in the DO and recreated after a trap; `wrangler check startup`. Worker routes `/v1/ns/:ns/...` to the DO by name over RPC. `GET /health`, `GET /v1/ns/:ns/_info` (schema version, epoch, core version from WASM).
· **Check:** `curl …/v1/ns/demo/_info` on dev returns JSON with the WASM core version.
· **External:** Cloudflare account + `wrangler login`; `rustup target add wasm32-unknown-unknown`.

### CP3 — Commit, read, list over WebSocket
The core primitive. Commit in `transactionSync`: `write`, `edit`, `regex_replace`, `patch`, `delete`, `move` (directory move expands per file), strict `expect`, file read-set + folder preconditions, tombstones, per-path monotonic versions, row-minimal writes, blob dedup + compression above 1 KB, limits (4 MB file, 8 MB / 500 ops per commit, SQL batching), conflict response with diff + intervening commits. `read`, `list`, `batch`. In-memory LRU of hot files. JSON over hibernating WebSocket with request ids. Phase-0 auth: static dev tokens from a Worker secret (token → identity, kind, namespace, read/write); every commit records the identity.
· **Check:** vitest-pool-workers suite (real DO + SQLite) covering UC1.3 and UC2 atomicity; `scripts/ws-demo.mjs` against dev shows a commit, then a stale commit failing with a diff.

### CP4 — Rust client crate + CLI `follia`
`follia-client` (pipelined WS) and `follia-cli`: `read`, `list`, `write`, `edit`, `regex`, `patch`, `mv`, `rm`, `commit` (ops JSON on stdin). JSON on stdout, content on stdin, exit codes 0/3/4/5. Per-agent-session state file (`FOLLIA_SESSION`) records read/list versions and attaches them as `expect`/`reads`/`folders` (contract 5). Config via `FOLLIA_URL`, `FOLLIA_TOKEN`, `FOLLIA_NS`.
· **Check:** UC1.1 and UC1.3 by hand against dev: two sessions read v1, one edits, the other exits 3 with a diff.

### CP5 — Idempotency, epochs, snapshot reads
`idempotency` (epoch, token, key; payload hash; 24 h; failed commits re-evaluated). `ControlDO` holding each namespace's authoritative epoch; namespace checks on wake, on mismatch clears leases/sessions/idempotency, clients get `epoch_changed`. Admin route to bump an epoch (simulated restore). `read` with `at_seq` (`snapshot_expired` for old epoch), `if_hash` → `not_modified`, `since_version` → diff under 40 %. Minimal alarm scheduler (idempotency expiry), armed only with work.
· **Check:** CLI retry with the same key → same result; different payload → refused; bump epoch → CLI gets `epoch_changed`.

### CP6 — Snapshot web serving
Public site per namespace on workers.dev (path or host → namespace), HTML with `max-age=3`, SWR, ETag (epoch+seq+hash+rewriter version); `HTMLRewriter` per the rewriter contract (attrs, srcset candidates, import map, `follia-seq` meta, skip external/`data:`/`blob:`/`#`/`a[href]`/forms/canonical); CSS `url()`/`@import` rewrite; `/_s/<epoch>-<seq>/<path>` immutable, 404/410 `no-store` rules; content types by extension, `index.html`, `404.html`; Workers Cache keys excluding Worker version; tiny `follia.fetch()` helper.
· **Check:** UC3: regex-edit `deck/index.html` via CLI, page updates within ~3 s; view source shows `/_s/` asset URLs; unchanged assets keep their URL.
· **Then:** record the Phase 0 gate demo (two CLI agents + a scripted writer, no lost update).

## Phase 1 — Five users

### CP7 — Audit and undo
`log`, `blame`, `revert` (new commit, normal preconditions); CLI commands.
· **Check:** commit, `follia log`, `follia revert <seq>`; revert over a newer change conflicts.

### CP8 — Real tokens and validation
Per-writer tokens stored in each `NamespaceDO`'s SQLite (tokens are scoped to one namespace: tenancy stays local, no global hot spot on every upgrade, revocation closes sockets locally): path globs, read/write, kind, expiry, revocable; admin role. Static tokens stay as the bootstrap/break-glass path. Namespaces must be created before use. `.follia/` admin-only. JSON Schema rules under `.follia/` (`jsonschema` crate in WASM), run after ops; `invalid` with errors. `regex_replace` with `expect: "any"` only for non-agent callers. CLI `follia token create|list|revoke`, `follia namespace create`.
· **Check:** schema on `data/prices.json` → bad commit exits 4; agent token touching `.follia/` or outside its globs exits 5; revoked token is refused.

### CP9 — Change stream + TS client
`subscribe(prefix, since_seq)` on hibernating sockets, subscriptions in SQLite, attachment holds a connection id, auto-response heartbeats, one frame per commit, `resync`. `packages/client-ts`: read, list, commit, subscribe, reconnect with `since_seq`. CLI `follia watch`.
· **Check:** `node examples/backend.mjs` (UC5) prints changes live while committing via CLI; drop and restore network → resumes without gaps.

### CP10 — Leases, explicit rebase, history pruning
`lease(path, ttl)` with alarm expiry; `rebase: true` on `edit` (same token identity only, never over human/live-session commits, lists rebased commits, CLI marks file unseen). `history_floor_seq`, 30 days, 2 GB budget, 1 h min floor age, blob GC by reference, `too_large` when budget cannot be met; all on the single multiplexed alarm.
· **Check:** same-agent rebase succeeds, human-intervening rebase conflicts; lease appears then expires; tests with shrunk retention/budget.

### CP11 — `follia clone` / `pull` / `push`
Working copy with recorded versions and hashes; `push` commits changes with bases, server always wins; `pull` updates clean files, reports dirty ones.
· **Check:** UC4: clone, edit in VS Code, push; conflicting CLI edit first → push reports it.

### CP12 — Editing UI, plain mode
Static app served by the Worker: file tree, editor, version-checked autosave, subscription to the open file, side-by-side conflict view ("the agent changed this abstract"), log + revert.
· **Check:** UC1.2 and UC1.3 in the browser against dev while an agent edits via CLI.

### CP13 — Harness client
Harness tools replacing `view`/`str_replace`/`create`: model-seen version tracking, persistent socket, connection-bound leases, coalesced notifications at next tool call; Python `follia` module for code mode.
· **Check:** scripted harness run on UC1.1 and UC1.3.

## Phase 2 — Live humans

### CP14 — Live co-editing, session lifecycle
`yrs` in WASM: handoff on second editor (server seeds), `ydoc_sessions`/`ydoc_updates` persisted on receipt, 15 s save alarm with compaction + attribution, back-to-one teardown, stale `session_id` reload. Schema-less files only.
· **Check:** two windows co-edit `talks/…md`; versions appear ~every 15 s in `follia log`.

### CP15 — Live co-editing, outside writes + live pages
Save-before-outside-write; agent `edit` as Yjs update when anchor matches once; outside writes as Yjs updates from a minimal UTF-16 diff; delete/move/revert end the session in the same transaction. Optional live-page reload socket.
· **Check:** with two windows open, `follia edit` lands in both without conflict; `follia write` conflicts with a diff; site page reloads on commit.

## Phase 3 — Scale-out (not planned in detail)
R2 snapshots by content hash, MCP wrapper, git export, nightly backups to non-Cloudflare storage, staging tests for PITR / tiered cache / purges, placement hint + jurisdiction at creation (could move earlier if needed).

## Decisions

- **Deploy target (for now): local only.** "Deploy to dev" means `wrangler dev` (miniflare) on this machine; no Cloudflare account yet. Each checkpoint is committed to a local `dev` branch. Platform-only behaviour (Workers Cache, purges, PITR, location hints) is noted as unverified until a real account exists.
- Phase 0 auth: static dev tokens from `.dev.vars`; real scoped tokens in CP8. Static tokens remain after CP8 as the bootstrap and break-glass path (namespace creation, `_admin` routes).

## Design notes added during the build

- `files` gains a `created_seq` column (seq at which the path last became live) so `membership_seq` can be computed separately from `content_seq` by a range scan.
- Every change bumps the per-path version, including delete (the tombstone gets v+1; a recreate gets v+2).
- A path may be touched by at most one op per commit.
- CLI read set: reads and listed folders since the last commit are attached to the next commit; cleared after a successful commit and after a conflict (decided after CP4).
- Commits require an `idempotency_key`; the payload hash is computed in Rust over the parsed commit.
- Web serving (CP6) lives in `worker/src/site/`: the Worker routes, rewrites and caches; the Durable Object answers three read-only RPCs (`siteFile` with a list of candidate paths so index files, the `/dir` → `/dir/` redirect and `404.html` cost one call; `siteAssetSeqs` batched per page, read from history at the page's head seq; `siteSnapshot`). An uncached page costs two Durable Object calls.
- Sites: host mode `<ns>.<SITE_DOMAIN>` (`SITE_DOMAIN` in wrangler `vars`), path mode `/site/<ns>/…` for development. Every generated URL is prefixed with the site base (`""` or `/site/<ns>`); `_s/` and `_follia/` at the root of a site are reserved for the Worker and shadow namespace files with those names.
- The import map maps `"/"` to the page's snapshot and also maps `<base>/_s/` and `<base>/_follia/` to themselves: import-map prefixes match resolved URLs, so without them a relative import inside a snapshot module would be remapped twice. In path mode `<base>/` maps to the snapshot too.
- `iframe[src]` is not rewritten (a framed page should stay live, and snapshot HTML is served as stored). Snapshot HTML is served raw.
- CSS at its normal URL is rewritten at the head seq, so its ETag uses the head seq (not the file seq). A stylesheet or module served from `/_s/<epoch>-<seq>/` loads its own references from that same snapshot: an asset changed after the stylesheet last changed is not picked up until the stylesheet changes (inherent to per-asset snapshot URLs; revisit if it bites).
- Below the history floor, a snapshot is still served when the file provably did not change between its seq and the floor (so an asset unchanged for longer than the history window keeps working at the URL pages link to); otherwise `410`.
- Workers Cache keys: `https://cache.follia.internal/<ns>/<host|path>/<page|_s>/<path>?r=<rewriter version>`; only 200 responses are stored; the base mode is part of the key because rewritten bytes differ. 404s (including `404.html`) are not cached.
- Audit ops (CP7) live in `worker/src/ops/{log,blame,revert}.ts`; schema v3 adds `file_versions_by_commit (commit_seq)` so `log` and `revert` find a commit's files without scanning history, and a nullable `commits.reverts_seq`.
- `revert` builds its ops (`write` with the content before `seq`, or `delete`) inside the commit transaction, after the idempotency lookup, and runs them through the same `runCommit` as `commit` (core evaluation, permissions, limits, collision rule, conflict enrichment). Its idempotency payload hash is computed in Rust over the request (`seq`, `paths` as a sorted set, resolved message) wrapped in a `revert` key, so a revert and a commit never share a hash. The read set of the reverting session is not attached.
- Revert preconditions: every path must be at the version `seq` produced. Live versions go through each op's `expect`. For paths `seq` deleted the op says `absent` (the core cannot expect a tombstone by version), and revert first checks, in the same transaction, that the `files` row is still at that tombstone's version; otherwise a file conflict with `expected` = the tombstone version, enriched like any commit conflict (`diff` null, `content` = current content or null, commits since that version). A path absent both before and after `seq` gets no op; a revert with no op at all is `invalid`.
- Revert commits keep the caller's `kind` (agent/human/system) like any commit, and record the undone seq in `commits.reverts_seq` (NULL otherwise); it is returned in the revert result and in `log` entries.
- Revert of `seq` needs the state at `seq - 1`, so `seq - 1 < history_floor_seq` is `snapshot_expired` (consistent with `read at_seq`); an unknown `seq` is `not_found` with `{message, seq}` instead of the core's `{path}`. A commit that changed more than 500 paths is `too_large` unless limited with `paths`.
- `log` excludes commits below the floor and pages with `next_before_seq` (null when the page is not full). Files per commit are capped at 100 (`files_truncated`). A prefix filter scans `file_versions` under the prefix; fine at Phase 1 sizes, revisit if large folders make it slow.
- `blame` attribution is `follia-core::blame_lines` (Myers line diff via `similar`, moved/copied lines count as new, like `git blame` without `-M`). The walk stops at a tombstone (recreated files start fresh), after 200 versions or 16 MiB of content, or at the version live at the history floor; then `truncated: true`. Authors are looked up per distinct seq; `author`/`created_at` are null if a commit row is gone.

- Tokens (CP8) live in `worker/src/tokens/` and each namespace's `tokens` table (schema v4). Secrets are `fol_` + base64url(32 random bytes), shown once by `token_create`; only their SHA-256 is stored. The Worker resolves static tokens itself (constant-time compare over all of them); for any other token it forwards only the hash in an internal header (`X-Follia-Token-Hash`, set on a fresh request, so client copies never reach the object) and the namespace resolves it with one index lookup. `_admin` routes accept static admin tokens only.
- Token kinds are `agent`, `human` and `backend`; a backend token commits with kind `system`. An admin token must cover `**` with write access. A token issued by an issued token cannot outlive it. A token's name is its identity: the commit author and the idempotency scope. So a name is never reused in a namespace, even after its token is revoked or expired (otherwise a new token would replay the old one's stored commits for 24 h), and never equals the identity of any static token in `FOLLIA_DEV_TOKENS`, whatever its namespaces. Unique names were chosen over scoping idempotency by token id: one rule covers attribution and idempotency, and the `idempotency` table stays as it is. `token_revoke` takes `token_id`, not `id`, because `id` is every request's own id.
- Sockets: `connections` gains `paths`, `token_id`, `expires_at`; the attachment carries `conn_id`, `token_id`, `expires_at`. Every frame checks expiry from the attachment and revocation through a join on `tokens`; revoking closes the token's sockets after the reply is sent. A refused socket gets `{"op":"forbidden","message"}` and close code 4003 (epoch changes keep 4001); reconnecting fails with 401.
- Path globs (`crates/follia-core/src/glob.rs`): `**` a whole segment, `*` within a segment, literal otherwise; matching is a linear DP. Enforced in the core for commits (every touched path, move_dir expansions included, and every `reads` path) and in `worker/src/path-scope.ts` for read/list/batch/log/blame/revert. Folder sequences, in `list` and in folder preconditions, are computed over the paths the token can see, so a folder precondition never fails (or leaks) because of invisible paths. A move_dir over invisible files is `forbidden` without naming them; a path collision with an invisible path reports `existing: ""`; a revert naming or touching an outside path is `forbidden` before anything else is checked.
- Namespace creation: `POST /v1/ns/:ns/_admin/create` (static admin; 201, then 200 with `created: false`). An HTTP route, not a socket op, because a socket can only open on an existing namespace. A never-created object writes nothing (no schema, no meta, no control-plane epoch) and answers 404 (`_info`, socket, site, bump-epoch). A database that already has a schema counts as created, so pre-CP8 local namespaces keep working and are migrated to v4 in place. The CLI's `namespace create` calls it with `ureq` (rustls with ring, default features off, on tokio's blocking pool; 4 crates added to Cargo.lock, against about 60 for `reqwest`).
- Validation (`crates/follia-core/src/validation.rs`) runs inside `evaluate_commit` on the planned changes: every upserted file matching a rule must parse and validate against each matching schema (errors capped at 20, messages at 300 bytes, `errors: [{path, schema, instance_path, message}]` on an `invalid`); a commit touching `.follia/` must leave the rules parseable with every schema present and compiling. Schemas must live under `.follia/`; the state loader loads all of `.follia/` when the rules file is live or the commit touches it. Schema `pattern`s use the linear-time `regex` engine. No compiled-schema cache yet (schemas compile per commit).
- `jsonschema` (default features off) grows the WASM from 1.25 MB to 2.92 MB (441 KB → 903 KB gzip) and the Worker bundle from 1292.70 KiB / 457.50 KiB gzip to 2979.10 KiB / 936.83 KiB gzip. It also enables the `regex` crate's default features (full Unicode tables), so `regex_replace` now accepts `\p{...}` classes. `boon` would be about 0.9 MB smaller but needs a `getrandom` `wasm_js` cfg flag in the build; revisit if cold starts suffer.

- Change stream (CP9) lives in `worker/src/subscriptions/` (`registry.ts`: the `subscriptions` table of schema v5, keyed by `(conn_id, id)`, behind an in-memory index loaded on first use after a (re)start and kept in step afterwards; `ops.ts`: `subscribe`/`unsubscribe`; `frames.ts`; `publish.ts`). Subscription ids are random UUIDs, valid on their connection only. Rows are deleted with their connection (close, error, refusal on expiry or revocation) and by `onEpochChanged`; loading the index first deletes rows whose connection row is gone. The attachment is unchanged (`conn_id`, `token_id`, `expires_at`).
- Ordering: `commit` and `revert` record their seq in the message context (not a replayed retry); after the reply, still in the same synchronous turn, the namespace sends the change frames to every subscribed socket. `subscribe` builds its backlog and records the subscription in one synchronous turn and its frames go right after its reply, so backlog and live frames cannot overlap or leave a gap, pipelined commits included. Frames are built from `commits` + `file_versions` (one query each per commit) and filtered per socket by the union of its matching prefixes, then its token's globs (one WASM call per socket unless the token covers `**`); no frame when nothing is left.
- `subscribe` replies `{subscription_id, prefix, epoch, head_seq, backlog}`: `backlog` (the number of change frames that follow) lets a client know when it has caught up to `head_seq`, so its resume point moves to the head even when no commit matched, and a later reconnect asks for less. Resync rules: `epoch` given and different (checked before anything else; the generic per-request epoch check skips `subscribe` so an old epoch is a resync, not an error), `since_seq > head`, `since_seq < history_floor_seq`, or more than 1000 commits touching the prefix (counted before glob filtering: erring towards a resync only costs a re-read). Without `since_seq` there is no backlog. A resync is a frame after the reply; the subscription stays live from the head. Max 32 subscriptions per socket; frames list at most 500 files (`files_truncated`).
- A subscribed socket whose token expired while it only listens is refused (`forbidden` frame, 4003) when the next commit is published, instead of being told about it: expiry used to be checked only on incoming frames.
- `read` results carry `head_seq`, so a reader can subscribe with `since_seq` = the seq it read at and miss nothing.
- `follia watch` (`crates/follia-cli/src/commands/watch.rs`): no session, no command timeout; resumes from the last printed seq, or the subscription's head once its backlog is printed, with the epoch of its first subscription; backoff 250 ms doubling to 5 s; resync and `epoch_changed` print the frame and exit 3, a refused token exits 5. `follia-client` routes `change`/`resync` frames to per-subscription unbounded channels; the route is registered by the reader task when the subscribe reply arrives, before the next frame is read.
- TS client (`packages/client-ts`, `@follia/client`, private): ESM, compiled with `tsc`, no runtime dependencies, global `WebSocket`, token in the `follia.token.<t>` subprotocol. Node 22's WebSocket reports a failed handshake with `error` only (no `close`, `readyState` stays `CONNECTING`), so the connection treats `error` like `close` and gives up on a `hello` after 10 s. Same resume rules as the CLI; after `epoch_changed` the client reconnects and resubscribes with the old epoch, and the server's resync reaches `onResync`. A refused token is reported only through the `forbidden` frame of a live socket: a handshake refused with 401 is indistinguishable from a down server in browsers and Node, so the client keeps retrying it with backoff.
- `scripts/watch-e2e.sh` runs its own `wrangler dev` (port 8799, `--persist-to` a temporary directory) so it can kill and restart it without touching a developer's `pnpm dev` or its state.

- Leases (CP10) live in `worker/src/leases/` and the `leases` table of schema v6 (`path` PK, `holder`, `expires_at`, `conn_id` for `bind_to_connection`). Holder = caller identity; renewing replaces the ttl and the binding. A live lease held by another identity answers `granted: false` (not an error). Taking one needs write access (globs, `.follia/` admin-only); `release` is holder or admin (`forbidden` otherwise, `released: false` when nothing is live); `leases` and the `lease` field on current `read` results (snapshots show none) are glob-filtered. Expired rows count as absent everywhere and are deleted by the alarm task (due at the earliest `expires_at`, so the alarm is armed only while leases exist), which also drops leases bound to connections that no longer exist. Bound leases go with their socket in `forget` (close, error, refusal). Lease frames (`lease`, `lease_released`, with the matching subscription ids, like change frames) go to sockets whose subscriptions and globs cover the path, after the reply or after the alarm's transaction (`AlarmEffects`); they are not replayed by `subscribe`'s backlog. Epoch changes clear the table without frames (every socket is closed anyway). The Rust client ignores lease frames (`follia watch` prints commits only); the CLI never binds (its connection is per command).
- Explicit rebase (contract point 7) is `crates/follia-core/src/rebase.rs`, called from `evaluate_commit` when an `edit` with `rebase: true` fails its `expect`. The state loader adds, per such edit whose row is live and newer than `expect`, the seq of the expected version (null when pruned) and up to 101 intervening `file_versions` rows joined with `commits` (author/kind null when the commit row is gone). The core requires: expected seq present and ≥ the floor; versions contiguous from `expect + 1` to the current one; at most 100; every author equal to the caller identity; no `human` kind, no tombstone, no `live_session` (always false until CP14 sets it for Yjs saves); `old` matching exactly once in the current content. Otherwise the original conflict gains `rebase_refused` (a reason string). `rebase` is serialized only when true, so payload hashes of existing commits are unchanged. Rebased edits are listed in `CommitPlan.rebased` and the commit result (`{path, from_version, to_version, over}`, `to_version` = the current version the edit was applied to; the new version is in `files`); the CLI removes those paths from `seen`. `CliError::Rejected` now boxes its `FolliaError` (the extra field pushed it over clippy's large-error limit).
- History pruning (CP10) lives in `worker/src/history/` and runs as one task on the multiplexed alarm. Settings are optional `meta` keys with the spec's defaults (`history_retention_ms` 30 d, `history_budget_bytes` 2 GiB, `history_min_floor_age_ms` 1 h, `history_prune_interval_ms` 1 h); there is no admin op to change them yet (tests set the keys directly). Commit times are made non-decreasing in seq (`max(now, head's created_at)`), so "newest commit older than T" is one indexed scan from the floor. Target floor = that commit for the retention; while `databaseSize` > budget, at most 100 more commits per run, capped at the minimum floor age (which also caps a retention shorter than itself); never backwards.
- Below the floor F, one batch (≤ 1000 rows, in the alarm's transaction, idempotent) deletes: `file_versions` rows below F superseded by a newer row at or below F (the newest one per path is the state at F and stays); tombstones (`files` rows with `deleted = 1` and `commit_seq < F`) with their remaining history; `commits` rows below F that no `file_versions` row references (the commits of kept versions stay, so `log`/`blame`/conflicts can still name their authors); then blobs. Every hash whose history row is deleted goes into `blob_gc_candidates`; GC checks up to 500 candidates per batch against `files` (tombstones keep the previous hash) and `file_versions` with one scan of each (no `content_hash` index, to keep the commit path row-minimal) and deletes the blobs nothing references. `history_pruned_floor_seq` records how far pruning finished.
- Removing a tombstone must not reuse versions or lower folder sequences (a stale `expect: N`, or a listing older than the delete, must still fail). `pruned_folders` keeps per folder prefix ("" included) `max_seq` (highest commit seq of a removed tombstone anywhere under it) and `max_child_version` (highest version of one directly in it). A path without a row starts at `max_child_version + 1` of its parent folder (so new files in that folder may start above 1), and `membership_seq`/`content_seq` (in `list`, folder preconditions and `move_dir`) are at least `max_seq`. The mark is the same for every caller, so a scoped token may learn that something under a prefix was deleted before the floor (never which path): the price of not letting a stale listing pass.
- The pruning task is due now while a batch is left or the budget mark is stale; else when the first commit above the floor turns older than the retention, but no sooner than `history_prune_interval_ms` after the floor last moved; while over budget, when it turns older than the minimum floor age. A namespace with nothing above its floor has no pruning alarm; any namespace with commits keeps one ~30 days out.
- Budget: the alarm sets `history_budget_full` when the database is still over budget with nothing left to prune and no commit above the floor older than the minimum floor age. While set and still over budget (re-checked per commit), a commit whose plan upserts a content hash not in `blobs` is `too_large` ("the namespace history budget is full ..."); deletes, moves, reverts and writes of already stored content pass. The size is `ctx.storage.sql.databaseSize`, which shrinks after deletes in workerd (checked locally).

## Open questions

None open. (Decided after CP6: continue straight into Phase 1 without a re-plan.)

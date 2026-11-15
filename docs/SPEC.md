# Follia — Product Spec

Nov 15, 2026 · @Simone Civetta

## Summary

Follia is a file store where agents and people edit the same files safely, and every commit is live within seconds. Each namespace (a site, a project, a tenant) is a set of text and JSON files in one SQLite database, owned by a single writer. Every write states the version it was based on; a stale write fails with a diff instead of overwriting someone.

**Name.** Follia: Italian for "madness", and *La Follia* is the Baroque theme (Corelli, Vivaldi) endlessly varied over the same bass, fitting for files rewritten again and again. Also a nod to Earendil's Absurd. CLI: `follia`. A quick search found no obvious clash in developer tools; npm, crates.io and domain checks are still open.

**Problem.** Agents work best on files (code, HTML decks, JSON, Markdown), but files today live either in git (slow publish, merge conflicts, no live editing UI) or on a plain filesystem (no transactions, poor replication). Teams that want an agent and a human to edit the same live content end up standing up Postgres plus a CMS. Follia replaces that stack for small, read-heavy, agent-maintained content.

## Who it's for

First customer: small dev teams running agent-maintained marketing, docs or catalog sites who today use git plus preview deploys or a headless CMS.

- **Lead case:** an agent updates prices and catalog together; the site must never show a product without its price, and a teammate must be able to fix a description at the same time.
- **Evidence to collect before Phase 1:** interviews with 10 such teams, observed lost-update or half-published incidents, and what would make them switch.
- **Success metrics:** time from agent edit to live page; conflicts surfaced vs. lost updates (target: zero lost); weekly active namespaces; teams retained after 30 days.
- **Kill criterion:** if fewer than 3 of 5 Phase 1 teams are still using Follia after a month, stop or pivot.

## Goals and non-goals

Follia wins by making concurrent agent and human edits safe and instantly visible, not by being a general database.

**Goals**

- No silent overwrites: every write is checked against the version its author actually saw.
- Atomic multi-file commits, validated before they land.
- Agent-native editing: `str_replace`, regex replace, JSON Patch, whole-file write.
- Live by default: a commit is readable by backends and the website within seconds, with no build or deploy.
- Full audit and undo: who changed what, when, and one-call revert.
- Scale to zero: an idle namespace costs storage only.
- Humans are first-class: web UI editing, live co-editing, local clone in any editor.

**Non-goals (v1)**

- Queries across files (filter, join, aggregate). Use a database.
- Automatic merging of agent edits. Conflicts are surfaced, never guessed.
- Running agent-written code server-side.
- POSIX mounts for writers.
- Large binaries and media. They go to object storage, referenced by path.
- Git as the source of truth. Git is an optional export only.

## Use cases

The reference case is a meetup talk abstract that an agent and a person both edit, without git.

**UC1 — Talk abstract, agent and UI.** Each talk is one file, `talks/2026-12-my-talk.md` (frontmatter: title, speaker, date; body: abstract).

1. Agent only: "update the abstract for my next talk". The agent reads the file (version 5), edits, commits version 6. The site and the editing UI show it within seconds.
2. Human only: the UI loads the talk with its version, the user saves, the UI commits with base version 5.
3. Both at once: whoever commits second is rejected with a diff of the other's change. An agent never retries over a human edit; it re-reads and adapts, or asks. A human sees "the agent changed this abstract" with both versions side by side.
4. Two humans in the UI at the same time co-edit live (Yjs), like a shared document.

**UC2 — Agent-maintained site data.** A scheduled agent updates `data/prices.json` and `data/catalog.json` in one commit. The site never shows a product without its price.

**UC3 — Agent-edited HTML deck.** An agent rewrites slides in `deck/index.html` with surgical regex replacements; the deck URL always serves the latest committed version.

**UC4 — Human in an editor.** `follia clone` pulls a namespace to a folder; the user edits in VS Code; `follia push` commits with the recorded base versions.

**UC5 — Backend reads.** A Node backend reads files and their versions through the TS client, and subscribes to changes.

## Concepts and data model

A namespace is one SQLite database holding whole files, a commit log and 30 days of history; nothing else is a source of truth.

**Concepts**

- **Namespace** — an isolated set of files (a site, a project, a tenant). One single writer per namespace.
- **File** — UTF-8 text or JSON at a normalized path, stored whole. Binary and media live in object storage and are referenced.
- **Version** — a per-path monotonic integer. Never reset, even across delete and recreate.
- **Commit** — an atomic set of operations with an author, a kind (agent, human, system), a message and a namespace-wide sequence number.
- **Tombstone** — a deleted file keeps its row and version so stale writers still fail.

**Tables (per namespace)**

| Table | Columns | Purpose |
| --- | --- | --- |
| `files` | path PK, content_hash, version, deleted, commit_seq | Current state, including tombstones |
| `blobs` | hash PK, content (compressed above 1 KB), size; `WITHOUT ROWID` | Content stored once per distinct content |
| `commits` | epoch, seq PK, author, kind, message, created_at | Audit log |
| `file_versions` | (path, version) PK, commit_seq, content_hash; `WITHOUT ROWID` | History and snapshot lookups |
| `idempotency` | (epoch, token, key) PK, payload_hash, result, expires_at | Retried commits |
| `ydoc_sessions` | path PK, session_id, base_version, state | Live co-editing state |
| `ydoc_updates` | session_id, seq, update | Coalesced Yjs updates, compacted on save |
| `leases` | path, holder, expires_at | Advisory editing intent |
| `meta` | key, value | Local copy of the epoch, history floor, budget |

**Limits.** Files are stored whole up to 4 MB (the platform row limit is 8 MB); commits are capped at 8 MB of content. Content is deduplicated by hash and compressed above 1 KB, so unchanged files cost nothing per commit. History is kept for 30 days, pruned only below a namespace-wide `history_floor_seq`, with a per-namespace budget (default 2 GB) and a minimum floor age of 1 hour that outranks the budget; when the budget cannot be met, writes are refused with `too_large`. Pruning removes a blob only if no `files` or `file_versions` row still references it.

## Concurrency and correctness

A commit lands only if every file it read or wrote is still at the version its author saw; otherwise it fails whole and returns a diff.

**The contract**

1. **Single writer.** All commits for a namespace are serialized by one owner (a Durable Object in production). No client opens the database to write.
2. **Strict by default.** Every write op carries `expect` (a version, or `absent`). This includes `patch`, `move`, `delete` and `regex_replace`. A write without `expect` is refused, except `regex_replace` from a non-agent caller that explicitly opts out.
3. **Read-set preconditions.** A commit lists every file it relied on reading, with its version. For folders it listed, it gives either `membership_seq` (fails only if a file was added, deleted or moved under that prefix) or `content_seq` (fails on any change under it). Both are computed at check time from `files` by a range scan on the path key; tombstones keep their `commit_seq`, and a move tombstones its source. Prefixes always end in `/`.
4. **Create and delete.** `expect: absent` creates only if the path does not exist. Deletes leave tombstones; a recreate continues the version sequence. Tombstones are only removed below the history floor.
5. **Model-aware base versions.** The harness, and the CLI through its session state file, record the version the model last saw *in its context*. If the file moved since, the write fails even if the client could have refreshed.
6. **Conflict response.** `{status: conflict, path, expected, current, current_hash, diff, commits}`: a unified diff with 2–3 lines of context covering only changes since the expected version, or the full file when the expected version is below the history floor.
7. **Rebase is explicit, never silent.** A caller may set `rebase: true` on one `edit` op: if the anchor still matches exactly once and every intervening commit has the same token identity, the edit is reapplied and the response lists the commits rebased over. It never applies over a human or live-session commit. Other ops and reads in the commit stay strict, validation runs after the rebase, and the client marks the file as unseen by the model.
8. **Snapshot reads.** `read(paths, at_seq)` returns all files as of one commit. Below the history floor or from an old epoch it returns `snapshot_expired`, never current content.
9. **Validation.** JSON Schema rules run at commit; a failing commit is rejected with the validation errors. Rules live under `.follia/` and only admins can change them.
10. **Idempotency.** Every commit carries an `idempotency_key`, scoped to (epoch, token identity) and kept 24 hours with a payload hash and the result. Same key and payload returns the stored result; same key with a different payload is refused. Failed commits are re-evaluated, not replayed.
11. **Epochs.** The authoritative epoch lives outside the namespace (a control-plane object). On wake, the namespace compares it with its own; on mismatch (after a point-in-time restore, or a restore from a clone) it adopts the new epoch, ends all live sessions and leases, and clears idempotency keys. Clients from the old epoch get `epoch_changed` and resync.
12. **Renames and moves.** `move(from, to)` is one operation with preconditions on both paths; a directory move expands to per-file moves inside one commit. A move or delete on a file with a live session ends that session in the same transaction.
13. **Revert** is a new commit that restores earlier content, with normal preconditions on the current versions.

Isolation: commits are serializable with respect to their declared read set (files and folders). Reads outside a commit are snapshot-consistent when they use `at_seq`. Nothing spans namespaces.

## Operations and protocol

Every client speaks one protocol: JSON messages over a WebSocket (remote) or Unix socket (local), with request/response plus a change stream.

| Operation | Arguments | Notes |
| --- | --- | --- |
| `read` | paths, at_seq?, if_hash?, since_version? | Content, version, hash; `not_modified` when the hash matches; a diff when `since_version` is given and the diff is under 40% of the file |
| `list` | prefix | Paths, versions, sizes, plus the prefix's `membership_seq` and `content_seq` |
| `write` | path, content, expect | Whole-file write; `expect` = version or `absent` |
| `edit` | path, old, new, expect, rebase? | Exact `str_replace`; `old` must match once |
| `regex_replace` | path, pattern, replacement, expect, expect_matches? | Runs in the writer; linear-time regex only |
| `patch` | path, JSON Patch ops, expect | `test` ops add field-level checks |
| `move` / `delete` | path(s), expect | Tombstones on delete; ends live sessions |
| `commit` | ops[], reads{}, folders{}, message, idempotency_key | All or nothing; the core primitive |
| `batch` | reads or lists | Several reads in one round trip |
| `log` / `blame` / `revert` | path or commit seq | Audit and undo; revert is a new commit |
| `subscribe` | prefix, since_seq | Change stream; `resync` when since_seq is below the floor or the epoch changed |
| `lease` | path, ttl | Advisory; stored in SQLite, expired by alarm |

Every message carries a request id, so clients can pipeline many requests on one socket.

**Errors** are structured: `conflict` (with diff), `invalid` (schema errors), `not_found`, `forbidden`, `too_large`, `match_count` (regex matched a different number of times than expected).

**CLI exit codes:** 0 ok, 3 conflict, 4 invalid, 5 forbidden. Output is JSON on stdout. Multi-line text goes on stdin, never through shell quoting.

**Encoding.** JSON first; MessagePack only if profiling shows the need.

## Clients

The CLI is the v1 wedge, because it works in harnesses Follia does not control (Claude Code, Codex). The harness client is the best experience where Follia owns the harness. All clients sit on one Rust client crate and one protocol.

| Client | For | How it works |
| --- | --- | --- |
| Harness client | Agents in the user's own harness | Replaces built-in `view`/`str_replace`/`create`; tracks the version each file had when the model saw it; persistent socket; leases tied to the connection |
| CLI `follia` | Shell agents (Claude Code, Codex), humans, scripts | JSON in/out, stdin for content, exit code 3 on conflict; a per-agent-session state file records read and list versions and attaches them to each commit |
| TS client | Node backends and the editing UI | Read, commit, subscribe; no direct database access |
| `follia clone` / `pull` / `push` | Humans in any editor; backups | Working copy with recorded versions; push commits with them; the server always wins |
| MCP wrapper | Hosts without a shell | ~200 lines over the client crate; optional |
| Yjs bridge | Live co-editing in the UI | Built on `yrs` in the writer |

**Notifications to agents** are never pushed into the model's context. The harness shows them at the next tool call, only for files the model has read, coalesced into one line.

**Code mode.** Agent-written Python runs client-side, in the harness sandbox. Its file reads and writes go through a `follia` module so versions are tracked; the resulting commit follows the normal rules. It is never re-run automatically, because model-written code is not reliably deterministic (time, randomness, network, double application).

## Live co-editing (Yjs)

The server runs Yjs only while two or more editors are live on a file; a single editor uses plain versioned autosave, and a handoff carries its unsaved changes into the session. In v1, live co-editing is limited to files without a schema.

1. **One editor: plain mode.** The editor autosaves with normal version-checked writes every few seconds or on pause, and subscribes to changes on the file over a hibernating socket. An agent commit meanwhile shows the normal conflict view.
2. **Second editor: handoff.** The Durable Object picks the current version (say v7), seeds the Yjs document from it (the server alone ever seeds), and tells the first editor "session starting at v7". If the first editor's unsaved changes are based on v7, its browser sends them as Yjs updates computed from the diff; if they are based on an older version, it shows the conflict view first, then joins.
3. **Persistence.** Browsers debounce and send updates every ~250 ms. The Durable Object merges what arrives and writes it to `ydoc_updates` on receipt, so the output gate makes every acknowledged update durable before peers see it.
4. **Saving.** An alarm (armed only while the session has unsaved changes) saves the merged text as a new file version every 15 s and compacts the updates into one state row. The save is attributed to the tokens that sent updates in that window.
5. **Save before any outside write.** When an agent, the CLI or `regex_replace` targets a file with a live session, the Durable Object first saves the session as a new version, then runs the version check.
6. **Agent edits during a session.** An `edit` whose anchor matches exactly once in the live text is applied as a Yjs update, without failing on the humans' typing. Whole-file writes and edits whose anchor does not match fail with a diff, as usual.
7. **Outside writes reach live editors** as Yjs updates from a minimal character diff (UTF-16 offsets, normalized line endings), so open editors see them immediately.
8. **Back to one editor.** When only one editor remains, the session saves a final version and the Durable Object drops the Yjs state; the remaining editor returns to plain autosave. A browser that reconnects with an old `session_id` reloads from the plain text instead of merging.
9. **Delete, move or revert** of a file with a live session ends the session in the same transaction.

## Architecture

Production runs on Cloudflare: a Worker routes every request to the namespace's Durable Object, which is the only writer and the source of truth.

```mermaid
flowchart TD
    H["Agent harness<br/>Model-aware versions"] -->|commit, read, subscribe| W
    C["CLI and clones<br/>Shell agents, editors"] --> W
    U["Editing UI<br/>Saves via TS client"] --> W
    B["Browsers<br/>Read the website"] --> E["Edge cache<br/>ETag per version"]
    E -->|on miss| W["Worker: routing and auth<br/>Maps host or token to a namespace"]
    W --> DO
    subgraph DO["Durable Object per namespace: the single writer"]
        R["Rust core (WASM)<br/>Version checks, edits<br/>Regex, validation"]
        S["SQLite<br/>files, commits<br/>file_versions (30 days)"]
        CS["Change stream<br/>Hibernating sockets<br/>Notify subscribers"]
    end
```

Agents, the CLI and the editing UI hold persistent sockets to the Durable Object; browsers read through the edge cache and reach it only on a miss.

- **Commit path in TypeScript.** The Durable Object's commit runs in `transactionSync` (a synchronous callback, no `await` inside), written in TypeScript. Auth and lazy initialization finish before the transaction starts.
- **Rust as pure functions.** Version checks, `str_replace`, regex, JSON Patch, schema validation and diffing are pure Rust functions compiled to WASM, loaded only inside the Durable Object, and called from the commit path. The same crate builds natively for the CLI and client. The WASM instance is recreated after a trap.
- **Worker to Durable Object over RPC.** Typed RPC calls (one billed request per session); only read methods are marked retryable, never `commit`. Fetch is used only for the WebSocket upgrade.
- **Placement.** A location hint (from the creator's region) and an optional jurisdiction (`eu`, `us`) are set when a namespace is created; objects never move afterwards.
- **Epoch control plane.** A small control object holds each namespace's authoritative epoch (see the contract).
- **One alarm, multiplexed.** Each Durable Object has one alarm, used for the 15 s Yjs save, lease expiry, idempotency-key expiry, history pruning and coalesced purges; it is armed only when there is work.
- **State that survives hibernation.** Leases, subscriptions and Yjs updates are stored in SQLite; a WebSocket attachment holds only a connection id (attachments are capped at 16 KB). Clients reconnect and resubscribe with `since_seq`.
- **Limits enforced per commit:** at most 8 MB of content and 500 operations, processed file by file; statements batched under the 100 KB / 100-parameter SQL limits.
- **Storage.** The Durable Object's SQLite store, replicated by Cloudflare before acknowledging writes; 30-day point-in-time recovery restores the whole namespace and triggers an epoch change.
- **Local development.** `wrangler dev` (miniflare) runs the same Durable Object code locally. Point-in-time recovery, tiered caching and purges cannot be exercised locally, so they are tested in staging.
- **Backups.** A nightly `follia clone` of every namespace to storage outside Cloudflare.

## Web serving

V1 serves the website from the namespace's Durable Object behind Workers Cache with snapshot URLs: a page's HTML is fresh within a few seconds, and every asset it loads comes from the same commit.

- **Cache layer.** Workers Cache (tiered, in front of the Worker) is enabled explicitly. Snapshot cache keys exclude the Worker version, so deploys do not empty them. Cache hits still count as Worker requests.
- **Pages.** HTML is served at its normal URL with `max-age=3`, a small `stale-while-revalidate`, and an `ETag` = epoch + seq + content hash + rewriter version. The guarantee is "live within 3 s plus the stale window". Purges are not issued per commit, because tag purges are limited to 5 per minute; an alarm may coalesce purges at most every 15 s.
- **Snapshot links.** While serving HTML, the Worker rewrites asset links to `/_s/<epoch>-<seq>/<path>` with `HTMLRewriter`, where `seq` is the commit that last changed that asset. Unchanged assets keep their URL across commits, so the cache stays warm.
- **Rewriter contract.** Rewrites `src`, `srcset`/`imagesrcset` (per candidate), `link[href]` for stylesheets and preloads, `poster`, `object[data]`, SVG `href`. Never rewrites `a[href]`, `form[action]` or canonical links. Skips external, `data:`, `blob:` and `#` URLs. Injects an import map (`"/"` → `/_s/<epoch>-<seq>/`) before module scripts and a `<meta name="follia-seq">` tag. Root-absolute `url()` and `@import` are rewritten when serving CSS. Service workers are unsupported in v1.
- **Immutable snapshots.** `/_s/<epoch>-<seq>/<path>` is cached for a year (`immutable`). The Durable Object answers only if the epoch is current and `seq ≤ head`; otherwise `404 no-store`. Below the history floor it returns `410 no-store`, and the page reloads.
- **JavaScript fetches.** Code reads the `follia-seq` meta tag and fetches `/_s/<epoch>-<seq>/data/prices.json`, or uses a small `follia.fetch()` helper.
- **Content types** come from the extension; `index.html` serves directories; `404.html` is a normal file.
- **Live pages (optional).** Browsers open a hibernating WebSocket and receive `commit N changed X`, then reload.
- **Latency.** A Durable Object lives in one region (set by a location hint at creation), so uncached HTML is slower for distant visitors; snapshots are served from the edge.
- **Scale-out (later).** For heavy traffic or large media, snapshots are copied to R2 by content hash, with the same URLs.

## Security, permissions and tenancy

Every writer has its own scoped, expiring token, and all rules are enforced in the writer, never in clients.

- **Tenancy.** One Durable Object per namespace; no code path reads across namespaces.
- **Tokens.** Per writer (each agent session, UI, backend), scoped to a namespace and path globs, read or write, with expiry. Revocable; every commit records the token's identity.
- **Path rules.** Normalized, relative, no `..`, no control characters, length capped. Reserved prefix `.follia/` for schemas and config, writable by admins only, so an agent cannot loosen its own validation.
- **Regex safety.** Rust `regex` crate only (no backtracking), with caps on pattern size, compiled size and match count.
- **No server-side code execution** in v1.
- **Prompt injection.** File contents are data. The harness labels tool results as file content; the spec does not claim to prevent injection, only to keep every change attributable and revertible.
- **Size limits** per file, per commit and per namespace, enforced before writing.

## Limits and cost

A small project runs inside the $5/month Workers Paid plan; 100 busy namespaces cost roughly $6–10/month including page views.

**Platform limits (Cloudflare Durable Objects, SQLite-backed)** — [limits](https://developers.cloudflare.com/durable-objects/platform/limits)

| Limit | Value | Effect on Follia |
| --- | --- | --- |
| Storage per Durable Object | 10 GB | Namespace size cap, including history |
| Row / BLOB / string size | 8 MB | Files stored whole up to 4 MB |
| SQL statement / bound parameters | 100 KB / 100 | Large commits are batched |
| Requests per object | ~1,000/s soft | Writes and HTML revalidation per namespace; snapshots served from the edge |
| CPU per request | 30 s default, up to 5 min | Bounds regex and validation |
| Point-in-time recovery | 30 days, whole object | Namespace-level recovery; bumps the epoch |

**Prices (Workers Paid)** — [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing)

| Item | Included | Then |
| --- | --- | --- |
| Requests (incl. WebSocket messages at 20:1) | 1M/month | $0.15 per million |
| Duration | 400,000 GB-s/month | $12.50 per million GB-s |
| Rows read | 25B/month | $0.001 per million |
| Rows written | 50M/month | $1.00 per million |
| Stored data | 5 GB-month | $0.20 per GB-month |

**Estimate.** 100 namespaces at 1,000 commits a day, about 5 rows per commit: 15M rows written (included), about $0.30 in extra requests, storage likely included. HTML revalidation adds about one Durable Object request per page every few seconds while it is being viewed ($0.15 per million), and every cache hit still counts as a Worker request. Durable Object duration stays small with hibernating sockets but is not zero during live co-editing. Total about $6–10/month on top of nothing else.

## Performance

Durable Object storage bills by rows, not bytes, and the Durable Object is the one slow resource, so every optimization either avoids waking it or writes fewer rows.

| Technique | Gain | v1 |
| --- | --- | --- |
| Immutable `/_s/` snapshots behind Workers Cache, per-asset seq in the URL | Almost no asset read wakes the Durable Object; cache stays warm across commits | Yes |
| HTML: 3 s TTL + stale-while-revalidate + ETag, no per-commit purges | Avoids the 5/min purge limit; one Durable Object hit per page per few seconds | Yes |
| Conditional reads (`if_hash` → `not_modified`) | A repeat read costs ~30 bytes instead of the file; big token savings for agents | Yes |
| Delta reads (`since_version` → diff when under 40% of the file) | Agents re-sync after other writers at a fraction of the tokens | Yes |
| Compact conflict responses (unified diff, 2–3 lines of context) | Small conflict turns for models | Yes |
| Row-minimal commit: 1 commit row + per file 1 update, 1 history row, 1 blob insert-or-ignore; `WITHOUT ROWID`; no extra indexes | About half the rows written of a naive schema | Yes |
| Blobs deduplicated and compressed above 1 KB; full blobs, no delta chains | 3–5× less storage, no reconstruction cost | Yes |
| Coalesced Yjs persistence (client debounce, merge on receipt, compact on save, alarm only while dirty) | 10–100× fewer rows during live editing | Yes |
| Hibernating WebSockets, auto-response heartbeats, one frame per commit | Idle sockets free; incoming messages billed 20:1 | Yes |
| RPC from Worker to Durable Object; request ids and `batch` for pipelining | Fewer billed requests, fewer round trips | Yes |
| In-memory LRU of hot files in the Durable Object | Lower read latency while awake | Yes |
| Location hint at creation | Lower latency for the namespace's main users | Yes |
| Small WASM (`wasm-opt`, trimmed regex Unicode tables), checked with `wrangler check startup` | Faster cold starts | Yes |
| zstd/Brotli compression rule, 103 Early Hints, preload of snapshot assets | Faster page loads | Config toggles |
| Snapshots copied to R2 by content hash | Takes very hot sites off the Durable Object | Later |
| History as delta chains; MessagePack/CBOR; zstd dictionaries | Small gains for added complexity | Later or never |

There are no read replicas for Durable Objects; reads scale through the cache, and later through R2.

## Positioning and competition

Follia's edge is the agent-and-human editing loop (model-aware versions, conflicts as diffs, instant live content), not storage; every competitor below owns storage already.

| Alternative | What it covers | Where Follia differs |
| --- | --- | --- |
| Git + preview deploys | Atomic commits, history, review | No live editing UI, merge conflicts, ~30 s+ to publish |
| Supabase / Firestore | Validation, realtime, auth on JSON | Not files; agents can't use their file tools |
| [Supabase + Turso](https://supabase.com/blog/supabase-is-acquiring-turso) (acquired Oct 2026) | Cheap database per agent | Likely to ship agent databases; biggest threat |
| [Cloudflare Artifacts](https://blog.cloudflare.com/artifacts-git-for-agents-beta/) | Git repo per Durable Object | Git semantics, no per-file version checks or live serving |
| [TigerFS](https://github.com/timescale/tigerfs) | Postgres rows as files, history | Postgres only, no version checks or multi-file commits |
| [AgentFS](https://github.com/tursodatabase/agentfs) | SQLite filesystem per agent | No version checks, no transactions across files, appears stalled |

**Pitch:** "Your agent and your team edit the same files. Nobody overwrites anybody, every change is live in seconds, and every change can be undone."

## Risks and open questions

The largest risk is demand, not technology: users may prefer git plus previews, or a document database with an edit endpoint.

| Risk | Mitigation |
| --- | --- |
| Thin differentiator; Supabase/Turso or Cloudflare ships it | Win on agent UX and the 60-second path to a live site; test with 5 users first |
| Agents loop on conflicts between each other | Leases, capped retries, escalate to a human |
| Schema change rejects edits to old files | Grandfather existing files; migration commits |
| Vendor lock-in to Durable Objects | Rust core behind a storage interface; `clone` gives full exports |
| Yjs and version checks interact badly | Ship Yjs after v1; agents keep explicit versions |
| Cost of chatty agents | Batch commits; per-namespace quotas |

**Open questions**

- [ ] Name: Follia chosen. Reserve follia on npm, crates.io and PyPI, and check domains.
- [ ] Does Workers Cache collapse concurrent misses for the same key? Not documented; measure in staging.
- [ ] Does WebSocket permessage-deflate work reliably with location hints? One report says no; verify.
- [ ] History budget default (2 GB?) and what the owner sees when it is reached.
- [ ] Pricing model: per namespace, per seat, or usage pass-through.
- [x] Row size limit: 8 MB per the current limits page.
- [x] `transactionSync` from Rust: keep the commit path in TypeScript, Rust as pure functions.

## V1 scope and roadmap

V1 is the talk-abstract demo end to end: one Durable Object per namespace, version-checked commits, the CLI, the TS client, and the site served from the Durable Object.

1. **Phase 0 — Demo (2–3 weeks).** Durable Object writer with the full v1 contract (strict versions, read-set and folder preconditions, epochs, idempotency); `read`, `list`, `write`, `edit`, `regex_replace`, `patch`, `commit`; CLI; snapshot serving. Gate: two agents through the CLI and a scripted UI writer update the same files with no lost update, on video in under two minutes.
2. **Phase 1 — Five users (4–6 weeks).** TS client and a minimal editing UI with a conflict screen, tokens, `log`/`revert`, leases, `clone`/`pull`/`push`, harness client. Gate: 5 teams move content off a CMS or database and keep using it for a month.
3. **Phase 2 — Live humans.** Yjs co-editing as specified above, live page reloads.
4. **Phase 3 — Scale-out.** R2 snapshots for heavy namespaces, optional MCP wrapper, git export.

**Explicitly cut from v1:** server-side code re-runs, Turso as a second engine, FUSE mounts, queries across files.

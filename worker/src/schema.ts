// Per-namespace SQLite schema, versioned by `meta.schema_version`.
//
// Each migration runs in its own transaction together with the version bump,
// so a namespace is always at exactly one schema version. Append new
// migrations to the end of `MIGRATIONS`; never edit one that has shipped.

type Migration = (sql: SqlStorage) => void;

/** Version 1: the core tables (spec "Concepts and data model"). */
function createCoreTables(sql: SqlStorage): void {
  // Current state, tombstones included. `created_seq` is the seq at which the
  // path last became live (PLAN "Design notes"). The path primary key gives
  // ordered range scans for prefixes.
  sql.exec(`
    CREATE TABLE files (
      path TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL,
      version INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      commit_seq INTEGER NOT NULL,
      created_seq INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID
  `);

  // Content stored once per distinct content hash.
  sql.exec(`
    CREATE TABLE blobs (
      hash TEXT PRIMARY KEY,
      content BLOB NOT NULL,
      size INTEGER NOT NULL,
      compressed INTEGER NOT NULL DEFAULT 0
    ) STRICT, WITHOUT ROWID
  `);

  // Audit log; `seq` is the namespace-wide commit sequence.
  sql.exec(`
    CREATE TABLE commits (
      seq INTEGER PRIMARY KEY,
      epoch INTEGER NOT NULL,
      author TEXT NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT
  `);

  // History and snapshot lookups; `content_hash` is NULL for tombstones.
  sql.exec(`
    CREATE TABLE file_versions (
      path TEXT NOT NULL,
      version INTEGER NOT NULL,
      commit_seq INTEGER NOT NULL,
      content_hash TEXT,
      PRIMARY KEY (path, version)
    ) STRICT, WITHOUT ROWID
  `);

  // Results of retried commits.
  sql.exec(`
    CREATE TABLE idempotency (
      epoch INTEGER NOT NULL,
      token TEXT NOT NULL,
      key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      result TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (epoch, token, key)
    ) STRICT, WITHOUT ROWID
  `);

  sql.exec(`
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT, WITHOUT ROWID
  `);
  sql.exec(
    `INSERT INTO meta (key, value) VALUES
      ('epoch', '1'),
      ('history_floor_seq', '0'),
      ('history_budget_bytes', '2147483648')`,
  );
}

/**
 * Version 2: open WebSocket connections. A socket's attachment holds only its
 * `conn_id`; the caller it authenticated as lives here, so it survives
 * hibernation (spec "Architecture" → state that survives hibernation).
 */
function createConnections(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE connections (
      conn_id TEXT PRIMARY KEY,
      identity TEXT NOT NULL,
      kind TEXT NOT NULL,
      admin INTEGER NOT NULL,
      access TEXT NOT NULL,
      opened_at INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID
  `);
}

/**
 * Version 3: the audit ops (CP7).
 *
 * `file_versions` by commit: `log` lists the files each commit changed,
 * `revert` loads the files of one commit. The primary key columns (path,
 * version) are part of every index of a WITHOUT ROWID table, so these
 * lookups need no access to the table itself.
 *
 * `commits.reverts_seq`: the seq a revert commit undid, NULL for any other
 * commit. `kind` stays the caller's kind, so a revert by a human is still a
 * human commit.
 */
function addAuditSupport(sql: SqlStorage): void {
  sql.exec("CREATE INDEX file_versions_by_commit ON file_versions (commit_seq)");
  sql.exec("ALTER TABLE commits ADD COLUMN reverts_seq INTEGER");
}

/**
 * Version 4: issued tokens (CP8, src/tokens/).
 *
 * Tokens are scoped to one namespace, so they live in its own database:
 * revoking one closes its sockets right here, and no other object is on the
 * path of an upgrade. Only the SHA-256 of the secret is kept (`token_hash`,
 * looked up by its unique index). `paths` is a JSON array of normalized
 * globs. `revoked_at` is NULL while the token is valid.
 *
 * `connections` gains what each socket's token allows (`paths`) and the
 * token it came from (`token_id`, `expires_at`; NULL for static tokens), so
 * every request can be checked against expiry and revocation. Rows opened
 * before this version came from static tokens, which cover every path.
 */
function addTokens(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE tokens (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      access TEXT NOT NULL,
      paths TEXT NOT NULL,
      admin INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER
    ) STRICT
  `);
  sql.exec(`ALTER TABLE connections ADD COLUMN paths TEXT NOT NULL DEFAULT '["**"]'`);
  sql.exec("ALTER TABLE connections ADD COLUMN token_id TEXT");
  sql.exec("ALTER TABLE connections ADD COLUMN expires_at INTEGER");
}

/**
 * Version 5: change-stream subscriptions (CP9, src/subscriptions/).
 *
 * A socket's subscriptions live here, keyed by its connection, so they
 * survive hibernation: the attachment only holds the `conn_id` (spec
 * "Architecture" → state that survives hibernation). Rows go with their
 * connection (socket close or error, revocation, expiry, epoch change).
 * `prefix` is normalized ("" for the whole namespace).
 */
function addSubscriptions(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE subscriptions (
      conn_id TEXT NOT NULL,
      id TEXT NOT NULL,
      prefix TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (conn_id, id)
    ) STRICT, WITHOUT ROWID
  `);
}

/**
 * Version 6: leases and history pruning (CP10).
 *
 * `leases` (src/leases/): advisory editing intent, one row per leased path.
 * `conn_id` is set when the lease is bound to the socket that took it and
 * goes with it; NULL otherwise. Live leases are those with `expires_at` in
 * the future; the alarm deletes the others.
 *
 * `pruned_folders` (src/history/): what removed tombstones leave behind,
 * per folder prefix ("" for the root): the highest commit seq of a removed
 * tombstone anywhere under it (it still counts in folder sequences) and the
 * highest version of one directly in it (a new file there starts above it,
 * so versions are never reused). See crates/follia-core/src/pruned.rs.
 *
 * `blob_gc_candidates`: content hashes whose last history row may have been
 * pruned. Blob GC checks each one against `files` and `file_versions` and
 * deletes the blob only when nothing references it.
 *
 * The history settings (retention, budget, minimum floor age, prune
 * interval) are optional `meta` keys with defaults in code
 * (src/history/settings.ts); `history_budget_bytes` and
 * `history_floor_seq` already exist since version 1.
 */
function addLeasesAndPruning(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE leases (
      path TEXT PRIMARY KEY,
      holder TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      conn_id TEXT
    ) STRICT, WITHOUT ROWID
  `);
  sql.exec(`
    CREATE TABLE pruned_folders (
      prefix TEXT PRIMARY KEY,
      max_seq INTEGER NOT NULL,
      max_child_version INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID
  `);
  sql.exec(`
    CREATE TABLE blob_gc_candidates (
      hash TEXT PRIMARY KEY
    ) STRICT, WITHOUT ROWID
  `);
}

/**
 * Version 7: live co-editing sessions (CP14, src/live/).
 *
 * `ydoc_sessions`: one live session per file, while two or more editors
 * have it open. `state` is the session's Yjs document as last compacted
 * (seeded by the server from `base_version`, then replaced at each save);
 * `base_version` is the file version its last save produced (or the seed).
 * `dirty_since` is when the first update since the last save arrived (NULL
 * when everything is saved), `contributors` the identities that sent those
 * updates, in order (a JSON array).
 *
 * `ydoc_updates`: the updates received since the last compaction, written
 * on receipt so every acknowledged update is durable. Applied on top of
 * `state` in `seq` order. (`bytes` is the spec's `update` column; UPDATE
 * is an SQL keyword.)
 *
 * `live_editors`: which sockets have which file open for editing. Rows go
 * with their connection, like subscriptions.
 *
 * `commits.session_id` and `commits.co_authors`: a session save records
 * its session and, when several tokens contributed, the identities after
 * the first one (the author) as a JSON array. NULL for any other commit.
 */
function addLiveSessions(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE ydoc_sessions (
      path TEXT PRIMARY KEY,
      session_id TEXT NOT NULL UNIQUE,
      base_version INTEGER NOT NULL,
      state BLOB NOT NULL,
      dirty_since INTEGER,
      contributors TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID
  `);
  sql.exec(`
    CREATE TABLE ydoc_updates (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY (session_id, seq)
    ) STRICT, WITHOUT ROWID
  `);
  sql.exec(`
    CREATE TABLE live_editors (
      path TEXT NOT NULL,
      conn_id TEXT NOT NULL,
      identity TEXT NOT NULL,
      opened_at INTEGER NOT NULL,
      PRIMARY KEY (path, conn_id)
    ) STRICT, WITHOUT ROWID
  `);
  sql.exec("CREATE INDEX live_editors_by_conn ON live_editors (conn_id)");
  sql.exec("ALTER TABLE commits ADD COLUMN session_id TEXT");
  sql.exec("ALTER TABLE commits ADD COLUMN co_authors TEXT");
}

/** `MIGRATIONS[i]` upgrades a namespace from schema version `i` to `i + 1`. */
const MIGRATIONS: Migration[] = [
  createCoreTables,
  createConnections,
  addAuditSupport,
  addTokens,
  addSubscriptions,
  addLeasesAndPruning,
  addLiveSessions,
];

/** The schema version a fully migrated namespace is at. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * True when the namespace was created: its database has a schema. An object
 * that was never created has no tables at all, and nothing may write to it
 * until it is (src/namespace-do.ts). Namespaces from before creation existed
 * (CP6 created them on first use) have tables, so they count as created.
 */
export function hasSchema(sql: SqlStorage): boolean {
  return readSchemaVersion(sql) > 0;
}

/** Brings the namespace's schema up to `SCHEMA_VERSION`. Safe to call on every start. */
export function migrate(storage: DurableObjectStorage): void {
  const current = readSchemaVersion(storage.sql);
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `namespace schema version ${current} is newer than this code (${SCHEMA_VERSION})`,
    );
  }
  for (let version = current; version < SCHEMA_VERSION; version++) {
    storage.transactionSync(() => {
      MIGRATIONS[version](storage.sql);
      storage.sql.exec(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)",
        String(version + 1),
      );
    });
  }
}

/** The namespace's schema version, or 0 for a new, empty namespace. */
function readSchemaVersion(sql: SqlStorage): number {
  const metaTables = sql
    .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .toArray();
  if (metaTables.length === 0) {
    return 0;
  }
  const rows = sql
    .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
    .toArray();
  return rows.length === 0 ? 0 : Number(rows[0].value);
}

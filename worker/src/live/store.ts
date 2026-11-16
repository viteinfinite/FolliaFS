// The live co-editing tables (schema version 7): `live_editors`,
// `ydoc_sessions` and `ydoc_updates`. Plain row access, synchronous, so
// it runs inside the transactions of src/live/sessions.ts and ops.ts.

/** A file's live session, as stored (without its state bytes). */
export interface SessionRow {
  path: string;
  session_id: string;
  /** The file version the session's last save produced (or the seed). */
  base_version: number;
  /** When the first update since the last save arrived; null when all is saved. */
  dirty_since: number | null;
  /** Identities that sent updates since the last save, in order. */
  contributors: string[];
  created_at: number;
}

type SessionRecord = Omit<SessionRow, "contributors"> & { contributors: string };

const SESSION_COLUMNS = "path, session_id, base_version, dirty_since, contributors, created_at";

function toSession(record: SessionRecord): SessionRow {
  return { ...record, contributors: JSON.parse(record.contributors) as string[] };
}

// -- editors ------------------------------------------------------------------

/** Registers a socket as an editor of `path`; true when it was not one yet. */
export function addEditor(sql: SqlStorage, path: string, connId: string, identity: string, now: number): boolean {
  const before = sql.exec("SELECT 1 FROM live_editors WHERE path = ? AND conn_id = ?", path, connId).toArray();
  if (before.length > 0) {
    return false;
  }
  sql.exec(
    "INSERT INTO live_editors (path, conn_id, identity, opened_at) VALUES (?, ?, ?, ?)",
    path,
    connId,
    identity,
    now,
  );
  return true;
}

/** Unregisters a socket as an editor of `path`; true when it was one. */
export function removeEditor(sql: SqlStorage, path: string, connId: string): boolean {
  const removed = sql.exec("DELETE FROM live_editors WHERE path = ? AND conn_id = ? RETURNING path", path, connId);
  return removed.toArray().length > 0;
}

/** Unregisters a socket from every file; returns those files. */
export function removeConnection(sql: SqlStorage, connId: string): string[] {
  return sql
    .exec<{ path: string }>("DELETE FROM live_editors WHERE conn_id = ? RETURNING path", connId)
    .toArray()
    .map((row) => row.path);
}

/** The connections editing `path`, oldest first. */
export function editorsOf(sql: SqlStorage, path: string): string[] {
  return sql
    .exec<{ conn_id: string }>("SELECT conn_id FROM live_editors WHERE path = ? ORDER BY opened_at, conn_id", path)
    .toArray()
    .map((row) => row.conn_id);
}

export function isEditor(sql: SqlStorage, path: string, connId: string): boolean {
  return sql.exec("SELECT 1 FROM live_editors WHERE path = ? AND conn_id = ?", path, connId).toArray().length > 0;
}

/** How many files a connection has open. */
export function openCount(sql: SqlStorage, connId: string): number {
  return sql
    .exec<{ count: number }>("SELECT COUNT(*) AS count FROM live_editors WHERE conn_id = ?", connId)
    .one().count;
}

/**
 * Deletes the editors whose connection is not in `liveConnIds` (the object
 * restarted and those sockets are gone); returns the files they had open.
 */
export function removeEditorsExcept(sql: SqlStorage, liveConnIds: Set<string>): string[] {
  const rows = sql.exec<{ path: string; conn_id: string }>("SELECT path, conn_id FROM live_editors").toArray();
  const paths = new Set<string>();
  for (const row of rows) {
    if (!liveConnIds.has(row.conn_id)) {
      sql.exec("DELETE FROM live_editors WHERE path = ? AND conn_id = ?", row.path, row.conn_id);
      paths.add(row.path);
    }
  }
  return [...paths];
}

// -- sessions -----------------------------------------------------------------

export function sessionOf(sql: SqlStorage, path: string): SessionRow | undefined {
  const rows = sql.exec<SessionRecord>(`SELECT ${SESSION_COLUMNS} FROM ydoc_sessions WHERE path = ?`, path).toArray();
  return rows.length === 0 ? undefined : toSession(rows[0]);
}

/** Every session, in path order. */
export function allSessions(sql: SqlStorage): SessionRow[] {
  return sql.exec<SessionRecord>(`SELECT ${SESSION_COLUMNS} FROM ydoc_sessions ORDER BY path`).toArray().map(toSession);
}

/** The earliest `dirty_since` of any session; null when every session is saved. */
export function earliestDirty(sql: SqlStorage): number | null {
  return sql.exec<{ earliest: number | null }>("SELECT MIN(dirty_since) AS earliest FROM ydoc_sessions").one()
    .earliest;
}

export function insertSession(sql: SqlStorage, session: SessionRow, state: Uint8Array): void {
  sql.exec(
    `INSERT INTO ydoc_sessions (path, session_id, base_version, state, dirty_since, contributors, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    session.path,
    session.session_id,
    session.base_version,
    toArrayBuffer(state),
    session.dirty_since,
    JSON.stringify(session.contributors),
    session.created_at,
  );
}

/** The session's state as last compacted, and the updates received since, in order. */
export function storedDocument(sql: SqlStorage, sessionId: string): { state: Uint8Array; updates: Uint8Array[] } {
  const { state } = sql
    .exec<{ state: ArrayBuffer }>("SELECT state FROM ydoc_sessions WHERE session_id = ?", sessionId)
    .one();
  const updates = sql
    .exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM ydoc_updates WHERE session_id = ? ORDER BY seq", sessionId)
    .toArray()
    .map((row) => new Uint8Array(row.bytes));
  return { state: new Uint8Array(state), updates };
}

/**
 * Stores one update and marks the session unsaved: `dirty_since` keeps the
 * first unsaved update's time, `identity` joins the contributors. Returns
 * how many updates now wait for compaction.
 */
export function appendUpdate(sql: SqlStorage, session: SessionRow, update: Uint8Array, identity: string, now: number): number {
  const { next } = sql
    .exec<{ next: number }>("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM ydoc_updates WHERE session_id = ?", session.session_id)
    .one();
  sql.exec(
    "INSERT INTO ydoc_updates (session_id, seq, bytes) VALUES (?, ?, ?)",
    session.session_id,
    next,
    toArrayBuffer(update),
  );
  const contributors = session.contributors.includes(identity) ? session.contributors : [...session.contributors, identity];
  sql.exec(
    "UPDATE ydoc_sessions SET dirty_since = COALESCE(dirty_since, ?), contributors = ? WHERE session_id = ?",
    now,
    JSON.stringify(contributors),
    session.session_id,
  );
  return next;
}

/** Replaces the stored state with `state` and drops the updates it already holds. */
export function compact(sql: SqlStorage, sessionId: string, state: Uint8Array): void {
  sql.exec("UPDATE ydoc_sessions SET state = ? WHERE session_id = ?", toArrayBuffer(state), sessionId);
  sql.exec("DELETE FROM ydoc_updates WHERE session_id = ?", sessionId);
}

/** After a save: the session is clean at `version`, and nobody has contributed since. */
export function markSaved(sql: SqlStorage, sessionId: string, version: number): void {
  sql.exec(
    "UPDATE ydoc_sessions SET base_version = ?, dirty_since = NULL, contributors = '[]' WHERE session_id = ?",
    version,
    sessionId,
  );
}

export function deleteSession(sql: SqlStorage, sessionId: string): void {
  sql.exec("DELETE FROM ydoc_updates WHERE session_id = ?", sessionId);
  sql.exec("DELETE FROM ydoc_sessions WHERE session_id = ?", sessionId);
}

/** Deletes every session, update and editor. Runs in the transaction that adopts a new epoch. */
export function clearLive(sql: SqlStorage): void {
  sql.exec("DELETE FROM ydoc_updates");
  sql.exec("DELETE FROM ydoc_sessions");
  sql.exec("DELETE FROM live_editors");
}

/** The bytes of a view as an ArrayBuffer of exactly that length, as SQLite binds it. */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
}

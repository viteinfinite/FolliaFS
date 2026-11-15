// The `leases` table (spec "Concepts and data model"): advisory editing
// intent, one row per leased path. A lease is live while `expires_at` is in
// the future; rows past it are treated as absent and deleted by the alarm
// (src/leases/expiry.ts). `conn_id` is set for a lease bound to the socket
// that took it, which releases it when it closes.

/** A live lease, as clients see it. (Type aliases, so SQLite rows can be typed with them.) */
export type Lease = {
  path: string;
  holder: string;
  /** When the lease ends unless renewed (ms since the Unix epoch). */
  expires_at: number;
};

/** A lease row with the connection it is bound to. */
export type LeaseRow = Lease & {
  conn_id: string | null;
};

/** The live lease on a path, if any. */
export function liveLease(sql: SqlStorage, path: string, now: number): LeaseRow | undefined {
  const rows = sql
    .exec<LeaseRow>(
      "SELECT path, holder, expires_at, conn_id FROM leases WHERE path = ? AND expires_at > ?",
      path,
      now,
    )
    .toArray();
  return rows.length === 0 ? undefined : rows[0];
}

/** Takes or renews a lease, replacing any expired one. */
export function saveLease(sql: SqlStorage, lease: LeaseRow): void {
  sql.exec(
    "INSERT OR REPLACE INTO leases (path, holder, expires_at, conn_id) VALUES (?, ?, ?, ?)",
    lease.path,
    lease.holder,
    lease.expires_at,
    lease.conn_id,
  );
}

export function deleteLease(sql: SqlStorage, path: string): void {
  sql.exec("DELETE FROM leases WHERE path = ?", path);
}

/** Live leases under a prefix ("" for all), in path order, at most `limit`. */
export function liveLeasesUnder(sql: SqlStorage, prefix: string, now: number, limit: number): Lease[] {
  return sql
    .exec<Lease>(
      `SELECT path, holder, expires_at FROM leases
        WHERE path >= ? AND substr(path, 1, ?) = ? AND expires_at > ?
        ORDER BY path LIMIT ?`,
      prefix,
      prefix.length,
      prefix,
      now,
      limit,
    )
    .toArray();
}

/** When the next lease expires, or null when there is none. */
export function earliestLeaseExpiry(sql: SqlStorage): number | null {
  return sql.exec<{ expires_at: number | null }>("SELECT MIN(expires_at) AS expires_at FROM leases").one().expires_at;
}

/** Deletes the leases that expired at `now`; returns their paths. */
export function takeExpiredLeases(sql: SqlStorage, now: number): string[] {
  const paths = sql
    .exec<{ path: string }>("SELECT path FROM leases WHERE expires_at <= ? ORDER BY path", now)
    .toArray()
    .map((row) => row.path);
  sql.exec("DELETE FROM leases WHERE expires_at <= ?", now);
  return paths;
}

/**
 * Deletes the live leases bound to a connection that is going away;
 * returns their paths. Expired ones go too, silently.
 */
export function takeConnectionLeases(sql: SqlStorage, connId: string, now: number): string[] {
  const paths = sql
    .exec<{ path: string }>(
      "SELECT path FROM leases WHERE conn_id = ? AND expires_at > ? ORDER BY path",
      connId,
      now,
    )
    .toArray()
    .map((row) => row.path);
  sql.exec("DELETE FROM leases WHERE conn_id = ?", connId);
  return paths;
}

/**
 * Deletes leases bound to connections that no longer exist (an object that
 * stopped before its sockets' close handlers ran); returns the live ones'
 * paths.
 */
export function takeOrphanedLeases(sql: SqlStorage, now: number): string[] {
  const orphaned = "conn_id IS NOT NULL AND conn_id NOT IN (SELECT conn_id FROM connections)";
  const paths = sql
    .exec<{ path: string }>(`SELECT path FROM leases WHERE ${orphaned} AND expires_at > ? ORDER BY path`, now)
    .toArray()
    .map((row) => row.path);
  sql.exec(`DELETE FROM leases WHERE ${orphaned}`);
  return paths;
}

/** Deletes every lease (on an epoch change). */
export function clearLeases(sql: SqlStorage): void {
  sql.exec("DELETE FROM leases");
}

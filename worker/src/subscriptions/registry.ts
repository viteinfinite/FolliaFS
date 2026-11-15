// Who subscribed to what (spec "Operations and protocol" → `subscribe`).
//
// The `subscriptions` table is the source of truth, so subscriptions
// survive hibernation: a socket's attachment holds only its `conn_id`
// (spec "Architecture" → state that survives hibernation). An in-memory
// index sits in front of it so a commit does not query SQLite once per
// socket. The index is loaded lazily, the first time a subscribe or a
// commit needs it after the object (re)started, and kept in step with the
// table afterwards.
//
// Rows go with their connection: on socket close or error, revocation,
// expiry (see NamespaceDO.forget) and on an epoch change (src/epoch.ts).

/** One subscription of a connection. */
export interface Subscription {
  id: string;
  /** Normalized prefix; "" for the whole namespace. */
  prefix: string;
}

/** A connection's subscriptions, with the path globs of its token. */
export interface ConnectionSubscriptions {
  /** The token's globs: frames list only files they cover. */
  paths: string[];
  /** By subscription id, in creation order. */
  subscriptions: Map<string, Subscription>;
}

type Index = Map<string, ConnectionSubscriptions>;

export class SubscriptionRegistry {
  /** Null until loaded from SQLite; dropped again by `invalidate`. */
  private index: Index | null = null;

  constructor(private readonly sql: SqlStorage) {}

  /** The subscriptions of one connection, if it has any. */
  forConnection(connId: string): ConnectionSubscriptions | undefined {
    return this.loaded().get(connId);
  }

  /** How many subscriptions a connection has. */
  count(connId: string): number {
    return this.forConnection(connId)?.subscriptions.size ?? 0;
  }

  /** True when no connection has a subscription: a commit has nobody to tell. */
  isEmpty(): boolean {
    return this.loaded().size === 0;
  }

  /** Records a new subscription of a connection whose token covers `paths`. */
  add(connId: string, paths: string[], subscription: Subscription): void {
    this.sql.exec(
      "INSERT INTO subscriptions (conn_id, id, prefix, created_at) VALUES (?, ?, ?, ?)",
      connId,
      subscription.id,
      subscription.prefix,
      Date.now(),
    );
    const index = this.loaded();
    let entry = index.get(connId);
    if (entry === undefined) {
      entry = { paths, subscriptions: new Map() };
      index.set(connId, entry);
    }
    entry.subscriptions.set(subscription.id, subscription);
  }

  /** Removes one subscription; false when the connection has no such subscription. */
  remove(connId: string, id: string): boolean {
    const entry = this.forConnection(connId);
    if (entry === undefined || !entry.subscriptions.has(id)) {
      return false;
    }
    this.sql.exec("DELETE FROM subscriptions WHERE conn_id = ? AND id = ?", connId, id);
    entry.subscriptions.delete(id);
    if (entry.subscriptions.size === 0) {
      this.loaded().delete(connId);
    }
    return true;
  }

  /** Removes every subscription of a connection that is going away. */
  removeConnection(connId: string): void {
    this.sql.exec("DELETE FROM subscriptions WHERE conn_id = ?", connId);
    this.index?.delete(connId);
  }

  /**
   * Forgets the in-memory index; the next use reloads it from SQLite. Used
   * after the table was changed behind the registry's back (an epoch
   * change clears it in SQL).
   */
  invalidate(): void {
    this.index = null;
  }

  private loaded(): Index {
    if (this.index === null) {
      this.index = this.load();
    }
    return this.index;
  }

  /**
   * Reads every subscription with its connection's globs. Rows whose
   * connection is gone (an object that stopped between deleting the two)
   * are deleted first, so they never linger.
   */
  private load(): Index {
    this.sql.exec("DELETE FROM subscriptions WHERE conn_id NOT IN (SELECT conn_id FROM connections)");
    const rows = this.sql
      .exec<{ conn_id: string; id: string; prefix: string; paths: string }>(
        `SELECT s.conn_id, s.id, s.prefix, c.paths
           FROM subscriptions s JOIN connections c ON c.conn_id = s.conn_id
          ORDER BY s.conn_id, s.created_at, s.id`,
      )
      .toArray();
    const index: Index = new Map();
    for (const row of rows) {
      let entry = index.get(row.conn_id);
      if (entry === undefined) {
        entry = { paths: parsePaths(row.paths), subscriptions: new Map() };
        index.set(row.conn_id, entry);
      }
      entry.subscriptions.set(row.id, { id: row.id, prefix: row.prefix });
    }
    return index;
  }
}

/** Deletes every subscription. Runs in the transaction that adopts a new epoch. */
export function clearSubscriptions(sql: SqlStorage): void {
  sql.exec("DELETE FROM subscriptions");
}

function parsePaths(json: string): string[] {
  const paths: unknown = JSON.parse(json);
  if (!Array.isArray(paths) || !paths.every((glob) => typeof glob === "string")) {
    throw new Error("a connection has malformed paths");
  }
  return paths;
}

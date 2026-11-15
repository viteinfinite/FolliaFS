// The `connections` table: who each open WebSocket authenticated as. A
// socket's attachment holds only its `conn_id`, so the caller survives
// hibernation and eviction (spec "Architecture").

import type { Access, AuthenticatedCaller } from "./protocol";
import type { Kind } from "./types";

/** What a hibernatable socket carries across hibernation. */
export interface SocketAttachment {
  conn_id: string;
}

export function openConnection(sql: SqlStorage, caller: AuthenticatedCaller): string {
  const connId = crypto.randomUUID();
  sql.exec(
    "INSERT INTO connections (conn_id, identity, kind, admin, access, opened_at) VALUES (?, ?, ?, ?, ?, ?)",
    connId,
    caller.identity,
    caller.kind,
    caller.admin ? 1 : 0,
    caller.access,
    Date.now(),
  );
  return connId;
}

export function findConnection(sql: SqlStorage, connId: string): AuthenticatedCaller | undefined {
  const rows = sql
    .exec<{ identity: string; kind: string; admin: number; access: string }>(
      "SELECT identity, kind, admin, access FROM connections WHERE conn_id = ?",
      connId,
    )
    .toArray();
  if (rows.length === 0) {
    return undefined;
  }
  const row = rows[0];
  return {
    identity: row.identity,
    kind: parseKind(row.kind),
    admin: row.admin !== 0,
    access: parseAccess(row.access),
  };
}

export function closeConnection(sql: SqlStorage, connId: string): void {
  sql.exec("DELETE FROM connections WHERE conn_id = ?", connId);
}

export function parseKind(value: unknown): Kind {
  if (value === "agent" || value === "human" || value === "system") {
    return value;
  }
  throw new Error("unknown caller kind");
}

export function parseAccess(value: unknown): Access {
  if (value === "read" || value === "write") {
    return value;
  }
  throw new Error("unknown access level");
}

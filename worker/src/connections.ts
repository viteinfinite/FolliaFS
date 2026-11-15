// The `connections` table: who each open WebSocket authenticated as. The
// caller lives in SQLite so it survives hibernation and eviction (spec
// "Architecture"); a socket's attachment holds its `conn_id`, plus the
// token id and expiry so expiry can be checked on every request without a
// query, and revocation can find the token's sockets.

import { type Access, type AuthenticatedCaller, isObject } from "./protocol";
import type { Kind } from "./types";

/** What a hibernatable socket carries across hibernation. */
export interface SocketAttachment {
  conn_id: string;
  /** The issued token the socket was opened with; null for a static token. */
  token_id: string | null;
  /** When that token expires (ms since the Unix epoch); null for a static token. */
  expires_at: number | null;
}

export function openConnection(sql: SqlStorage, caller: AuthenticatedCaller): SocketAttachment {
  const connId = crypto.randomUUID();
  sql.exec(
    `INSERT INTO connections (conn_id, identity, kind, admin, access, opened_at, paths, token_id, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    connId,
    caller.identity,
    caller.kind,
    caller.admin ? 1 : 0,
    caller.access,
    Date.now(),
    JSON.stringify(caller.paths),
    caller.tokenId,
    caller.expiresAt,
  );
  return { conn_id: connId, token_id: caller.tokenId, expires_at: caller.expiresAt };
}

type ConnectionRow = {
  identity: string;
  kind: string;
  admin: number;
  access: string;
  paths: string;
  token_id: string | null;
  expires_at: number | null;
  revoked_at: number | null;
};

export type ConnectionLookup =
  | { status: "ok"; caller: AuthenticatedCaller }
  | { status: "unknown" }
  /** Its token was revoked since it opened. The revoke closes the socket too; this covers a frame already queued. */
  | { status: "revoked" };

/** The caller of an open connection. */
export function findConnection(sql: SqlStorage, connId: string): ConnectionLookup {
  const rows = sql
    .exec<ConnectionRow>(
      `SELECT c.identity, c.kind, c.admin, c.access, c.paths, c.token_id, c.expires_at, t.revoked_at
         FROM connections c LEFT JOIN tokens t ON t.id = c.token_id
        WHERE c.conn_id = ?`,
      connId,
    )
    .toArray();
  if (rows.length === 0) {
    return { status: "unknown" };
  }
  const row = rows[0];
  if (row.revoked_at !== null) {
    return { status: "revoked" };
  }
  const caller: AuthenticatedCaller = {
    identity: row.identity,
    kind: parseKind(row.kind),
    admin: row.admin !== 0,
    access: parseAccess(row.access),
    paths: parsePaths(row.paths),
    tokenId: row.token_id,
    expiresAt: row.expires_at,
  };
  return { status: "ok", caller };
}

export function closeConnection(sql: SqlStorage, connId: string): void {
  sql.exec("DELETE FROM connections WHERE conn_id = ?", connId);
}

/** A socket's attachment; undefined when it has none (or an unexpected shape). */
export function attachmentOf(ws: WebSocket): SocketAttachment | undefined {
  const attachment: unknown = ws.deserializeAttachment();
  if (!isObject(attachment) || typeof attachment.conn_id !== "string") {
    return undefined;
  }
  const tokenId = typeof attachment.token_id === "string" ? attachment.token_id : null;
  const expiresAt = typeof attachment.expires_at === "number" ? attachment.expires_at : null;
  return { conn_id: attachment.conn_id, token_id: tokenId, expires_at: expiresAt };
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

function parsePaths(json: string): string[] {
  const paths: unknown = JSON.parse(json);
  if (!Array.isArray(paths) || !paths.every((glob) => typeof glob === "string")) {
    throw new Error("a connection has malformed paths");
  }
  return paths;
}

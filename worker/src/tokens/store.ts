// The `tokens` table (schema v4): issued tokens of one namespace. Rows are
// never deleted, so the audit trail keeps every token a commit names;
// revoking sets `revoked_at`. Secrets are not stored, only their SHA-256.

import type { Access } from "../protocol";

/** Who a token is for. `backend` tokens commit with kind `system`. */
export type TokenKind = "agent" | "human" | "backend";

/** A token as listed: everything but its secret. */
export interface TokenRecord {
  id: string;
  /** The identity recorded on every commit made with the token. */
  name: string;
  kind: TokenKind;
  access: Access;
  /** Normalized path globs. */
  paths: string[];
  admin: boolean;
  /** The identity that created the token. */
  created_by: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
}

type TokenRow = Omit<TokenRecord, "paths" | "admin"> & { paths: string; admin: number };

const COLUMNS = "id, name, kind, access, paths, admin, created_by, created_at, expires_at, revoked_at";

export function insertToken(sql: SqlStorage, token: TokenRecord, tokenHash: string): void {
  sql.exec(
    `INSERT INTO tokens (${COLUMNS}, token_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    token.id,
    token.name,
    token.kind,
    token.access,
    JSON.stringify(token.paths),
    token.admin ? 1 : 0,
    token.created_by,
    token.created_at,
    token.expires_at,
    token.revoked_at,
    tokenHash,
  );
}

/** Every token, oldest first. */
export function listTokens(sql: SqlStorage): TokenRecord[] {
  return sql.exec<TokenRow>(`SELECT ${COLUMNS} FROM tokens ORDER BY created_at, id`).toArray().map(toRecord);
}

/** The token whose secret hashes to `tokenHash`, revoked and expired ones included. */
export function findTokenByHash(sql: SqlStorage, tokenHash: string): TokenRecord | undefined {
  const rows = sql.exec<TokenRow>(`SELECT ${COLUMNS} FROM tokens WHERE token_hash = ?`, tokenHash).toArray();
  return rows.length === 0 ? undefined : toRecord(rows[0]);
}

export function findTokenById(sql: SqlStorage, id: string): TokenRecord | undefined {
  const rows = sql.exec<TokenRow>(`SELECT ${COLUMNS} FROM tokens WHERE id = ?`, id).toArray();
  return rows.length === 0 ? undefined : toRecord(rows[0]);
}

/** True when a token named `name` was ever issued, revoked and expired ones included. */
export function hasTokenNamed(sql: SqlStorage, name: string): boolean {
  return sql.exec("SELECT 1 FROM tokens WHERE name = ? LIMIT 1", name).toArray().length > 0;
}

/** Marks a token revoked at `now`, unless it already is. */
export function markRevoked(sql: SqlStorage, id: string, now: number): void {
  sql.exec("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", now, id);
}

/** Whether a token can be used at `now`. */
export function tokenStatus(token: TokenRecord, now: number): "active" | "expired" | "revoked" {
  if (token.revoked_at !== null) {
    return "revoked";
  }
  return token.expires_at <= now ? "expired" : "active";
}

function toRecord(row: TokenRow): TokenRecord {
  const paths: unknown = JSON.parse(row.paths);
  if (!Array.isArray(paths) || !paths.every((glob) => typeof glob === "string")) {
    throw new Error("a stored token has malformed paths");
  }
  return { ...row, paths, admin: row.admin !== 0 };
}

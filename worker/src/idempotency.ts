// Idempotent commits (contract point 10). Every commit carries an
// `idempotency_key`. A successful commit's result is kept for 24 hours under
// (epoch, caller identity, key) with a hash of its payload, so a retried
// commit returns the stored result instead of committing twice. Failed
// commits are never stored: a retry is evaluated again.
//
// Everything here is synchronous so it can run inside the commit's
// `transactionSync`. Expired rows are deleted by the alarm (src/alarm.ts).

import { invalid, OpError } from "./protocol";

/** How long a commit's result can be replayed. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** 1 to 128 printable ASCII characters. */
const KEY_PATTERN = /^[\x20-\x7e]{1,128}$/;

/** Whose key it is: keys are scoped to an epoch and a caller identity. */
export interface IdempotencyScope {
  epoch: number;
  identity: string;
  key: string;
}

/** A stored commit: the hash of its payload and its result as JSON. */
export interface StoredCommit {
  payload_hash: string;
  result: string;
}

/** Checks the `idempotency_key` of a commit or revert request. */
export function parseIdempotencyKey(value: unknown): string {
  if (value === undefined) {
    throw invalid("needs `idempotency_key`: a unique string per commit or revert, reused only to retry it");
  }
  if (typeof value !== "string" || !KEY_PATTERN.test(value)) {
    throw invalid("`idempotency_key` must be 1 to 128 printable ASCII characters");
  }
  return value;
}

/** The error for a key reused with a different payload. */
export function keyReused(): OpError {
  return new OpError({
    status: "invalid",
    message: "idempotency_key was already used with a different payload",
    details: ["idempotency_key_reused"],
  });
}

/** The unexpired commit stored under a key, if any. */
export function findStoredCommit(sql: SqlStorage, scope: IdempotencyScope, now: number): StoredCommit | undefined {
  const rows = sql
    .exec<{ payload_hash: string; result: string }>(
      `SELECT payload_hash, result FROM idempotency
        WHERE epoch = ? AND token = ? AND key = ? AND expires_at > ?`,
      scope.epoch,
      scope.identity,
      scope.key,
      now,
    )
    .toArray();
  return rows.length === 0 ? undefined : rows[0];
}

/**
 * Stores a successful commit's result. Replaces an expired row with the same
 * key that the alarm has not deleted yet.
 */
export function storeCommit(
  sql: SqlStorage,
  scope: IdempotencyScope,
  payloadHash: string,
  result: unknown,
  now: number,
): void {
  sql.exec(
    `INSERT OR REPLACE INTO idempotency (epoch, token, key, payload_hash, result, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    scope.epoch,
    scope.identity,
    scope.key,
    payloadHash,
    JSON.stringify(result),
    now + IDEMPOTENCY_TTL_MS,
  );
}

/** When the next stored commit expires, or null when none is stored. */
export function earliestExpiry(sql: SqlStorage): number | null {
  return sql
    .exec<{ expires_at: number | null }>("SELECT MIN(expires_at) AS expires_at FROM idempotency")
    .one().expires_at;
}

/** Deletes every stored commit that has expired at `now`. */
export function deleteExpired(sql: SqlStorage, now: number): void {
  sql.exec("DELETE FROM idempotency WHERE expires_at <= ?", now);
}

/** Deletes every stored commit (on an epoch change). */
export function clearIdempotency(sql: SqlStorage): void {
  sql.exec("DELETE FROM idempotency");
}

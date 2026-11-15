// Turning a presented issued token into a caller, inside the namespace that
// issued it. The Worker hashes the presented token and forwards only the
// hash (src/auth.ts); the lookup is by the hash's unique index. The secret
// has 256 bits of entropy, so timing of an index lookup on its hash tells
// an attacker nothing useful (no constant-time compare is needed here).

import type { AuthenticatedCaller } from "../protocol";
import type { Kind } from "../types";
import { findTokenByHash, type TokenKind, type TokenRecord, tokenStatus } from "./store";

export type Resolution =
  | { ok: true; caller: AuthenticatedCaller }
  | { ok: false; reason: "unknown" | "expired" | "revoked" };

/** The caller of a token, or why the token cannot be used at `now`. */
export function resolveIssuedToken(sql: SqlStorage, tokenHash: string, now: number): Resolution {
  const token = findTokenByHash(sql, tokenHash);
  if (token === undefined) {
    return { ok: false, reason: "unknown" };
  }
  const status = tokenStatus(token, now);
  if (status !== "active") {
    return { ok: false, reason: status };
  }
  return { ok: true, caller: callerOf(token) };
}

export function callerOf(token: TokenRecord): AuthenticatedCaller {
  return {
    identity: token.name,
    kind: commitKind(token.kind),
    admin: token.admin,
    access: token.access,
    paths: token.paths,
    tokenId: token.id,
    expiresAt: token.expires_at,
  };
}

/**
 * The commit kind of a token kind (spec "Concepts": commits are by an
 * agent, a human or the system). A backend writes as `system`; only
 * `agent` matters for the regex opt-out (contract point 2).
 */
function commitKind(kind: TokenKind): Kind {
  return kind === "backend" ? "system" : kind;
}

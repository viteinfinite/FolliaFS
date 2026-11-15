// Token operations on the namespace socket (spec "Security, permissions and
// tenancy"), for admins of the namespace only:
//
// - `token_create { name, kind, access?, paths?, admin?, expires_in }`: the
//   new token with its secret, the only time the secret is ever returned;
// - `token_list {}`: every token without its secret;
// - `token_revoke { token_id }`: revokes a token; the namespace then closes
//   the sockets opened with it (src/namespace-do.ts). The argument is not
//   called `id`: that is every request's own id.
//
// Rules on what an admin may issue:
// - `expires_in` is required, from 1 minute to 1 year;
// - a token issued by an issued token never outlives its creator;
// - an admin token covers the whole namespace with write access (it can
//   issue tokens for any path, so narrower globs would be misleading);
// - a name is the writer's identity: the author of its commits and the
//   scope of its idempotency keys. So a name is never reused, not even
//   after its token was revoked or expired (a new token would replay the
//   old one's stored commits for 24 h), and never equals a static token's
//   identity, in any namespace.

import { contentHash, normalizeGlob } from "../core";
import { type Access, ALL_PATHS, type AuthenticatedCaller, forbidden, invalid, OpError } from "../protocol";
import { newSecret, newTokenId } from "./secret";
import {
  findTokenById,
  hasTokenNamed,
  insertToken,
  listTokens,
  markRevoked,
  type TokenKind,
  type TokenRecord,
  tokenStatus,
} from "./store";

export const MIN_EXPIRES_IN_SECONDS = 60;
export const MAX_EXPIRES_IN_SECONDS = 365 * 24 * 60 * 60;
export const MAX_TOKEN_PATHS = 32;

/** Letters, digits and `._@:-`, starting with a letter or digit, at most 64 characters. */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,63}$/;

/** A new token: its record and, once, its secret. */
export type CreatedToken = TokenRecord & { token: string };

/** A token as listed, with whether it can still be used. */
export type ListedToken = TokenRecord & { status: "active" | "expired" | "revoked" };

export function tokenCreate(
  sql: SqlStorage,
  caller: AuthenticatedCaller,
  args: Record<string, unknown>,
  now: number,
  staticIdentities: ReadonlySet<string>,
): CreatedToken {
  requireAdmin(caller);
  const request = parseCreateArgs(args);
  const expiresAt = now + request.expiresIn * 1000;
  if (caller.expiresAt !== null && expiresAt > caller.expiresAt) {
    throw invalid("a token cannot outlive the token that creates it; shorten `expires_in`");
  }
  if (staticIdentities.has(request.name)) {
    throw invalid(`${request.name} is the identity of a static token; pick another name`);
  }
  if (hasTokenNamed(sql, request.name)) {
    throw invalid(`a token named ${request.name} was already issued in this namespace; names are never reused`);
  }

  const secret = newSecret();
  const record: TokenRecord = {
    id: newTokenId(),
    name: request.name,
    kind: request.kind,
    access: request.access,
    paths: request.paths,
    admin: request.admin,
    created_by: caller.identity,
    created_at: now,
    expires_at: expiresAt,
    revoked_at: null,
  };
  insertToken(sql, record, contentHash(secret));
  return { ...record, token: secret };
}

export function tokenList(sql: SqlStorage, caller: AuthenticatedCaller, now: number): { tokens: ListedToken[] } {
  requireAdmin(caller);
  return { tokens: listTokens(sql).map((token) => ({ ...token, status: tokenStatus(token, now) })) };
}

/**
 * Revokes a token. Revoking a revoked token is not an error and keeps the
 * first `revoked_at`. The caller closes the token's sockets once the reply
 * has been sent (a token may revoke itself).
 */
export function tokenRevoke(
  sql: SqlStorage,
  caller: AuthenticatedCaller,
  args: Record<string, unknown>,
  now: number,
): { id: string; revoked_at: number } {
  requireAdmin(caller);
  if (typeof args.token_id !== "string") {
    throw invalid("token_revoke needs `token_id`: the id of the token (see token_list)");
  }
  const id = args.token_id;
  if (findTokenById(sql, id) === undefined) {
    throw new OpError({ status: "not_found", message: `there is no token ${id}`, token_id: id });
  }
  markRevoked(sql, id, now);
  const revoked = findTokenById(sql, id);
  if (revoked === undefined || revoked.revoked_at === null) {
    throw new Error("a revoked token has no revoked_at");
  }
  return { id, revoked_at: revoked.revoked_at };
}

function requireAdmin(caller: AuthenticatedCaller): void {
  if (!caller.admin) {
    throw forbidden("managing tokens needs an admin token for this namespace");
  }
}

interface CreateRequest {
  name: string;
  kind: TokenKind;
  access: Access;
  paths: string[];
  admin: boolean;
  expiresIn: number;
}

function parseCreateArgs(args: Record<string, unknown>): CreateRequest {
  const { name, kind, access = "write", paths = ALL_PATHS, admin = false, expires_in: expiresIn } = args;
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    throw invalid("`name` must be 1 to 64 letters, digits or ._@:- characters, starting with a letter or digit");
  }
  if (kind !== "agent" && kind !== "human" && kind !== "backend") {
    throw invalid('`kind` must be "agent", "human" or "backend"');
  }
  if (access !== "read" && access !== "write") {
    throw invalid('`access` must be "read" or "write"');
  }
  if (typeof admin !== "boolean") {
    throw invalid("`admin` must be a boolean");
  }
  const globs = parseGlobs(paths);
  if (admin && (access !== "write" || !globs.includes("**"))) {
    throw invalid('an admin token covers the whole namespace: use access "write" and paths ["**"]');
  }
  if (
    typeof expiresIn !== "number" ||
    !Number.isSafeInteger(expiresIn) ||
    expiresIn < MIN_EXPIRES_IN_SECONDS ||
    expiresIn > MAX_EXPIRES_IN_SECONDS
  ) {
    throw invalid(
      `\`expires_in\` is required: seconds from ${MIN_EXPIRES_IN_SECONDS} to ${MAX_EXPIRES_IN_SECONDS} (one year)`,
    );
  }
  return { name, kind, access, paths: globs, admin, expiresIn };
}

/** A non-empty list of path globs, normalized and deduplicated. */
function parseGlobs(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TOKEN_PATHS) {
    throw invalid(`\`paths\` must be a non-empty array of at most ${MAX_TOKEN_PATHS} path globs`);
  }
  const globs = new Set<string>();
  for (const glob of raw) {
    if (typeof glob !== "string") {
      throw invalid("each item of `paths` must be a string");
    }
    const normalized = normalizeGlob(glob);
    if ("err" in normalized) {
      throw new OpError(normalized.err);
    }
    globs.add(normalized.ok);
  }
  return [...globs];
}

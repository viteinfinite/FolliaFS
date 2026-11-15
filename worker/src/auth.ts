// Authentication in the Worker. Two kinds of token:
//
// - Static tokens from the `FOLLIA_DEV_TOKENS` secret: the bootstrap and
//   break-glass path (the only way to create a namespace or reach the
//   `_admin` routes). The Worker resolves them itself. FOLLIA_DEV_TOKENS is
//   a JSON object mapping each token to its grant:
//     { "<token>": { "identity": "alice-ui", "kind": "human", "admin": false,
//                    "access": "write", "namespaces": ["demo"] } }
//   A static token covers every path of its namespaces and never expires.
// - Issued tokens (src/tokens/), stored in the namespace that issued them.
//   The Worker cannot see them: when no static token matches, it hashes the
//   presented token and hands only the hash to the namespace, which
//   resolves it (and checks expiry and revocation).
//
// A token is read from `Authorization: Bearer <token>` or, for clients that
// cannot set headers (browsers, Node's WebSocket), from the subprotocol list
// `Sec-WebSocket-Protocol: follia.v1, follia.token.<token>`. Token values and
// their hashes are never logged or echoed.

import { parseAccess, parseKind } from "./connections";
import { ALL_PATHS, type AuthenticatedCaller, isObject } from "./protocol";
import { hashToken } from "./tokens/secret";

/** The subprotocol a client speaks; the only one a 101 response selects. */
export const PROTOCOL = "follia.v1";
const TOKEN_PROTOCOL_PREFIX = "follia.token.";

/** Internal header carrying the caller from the Worker to the Durable Object. */
export const CALLER_HEADER = "X-Follia-Caller";

/** Internal header carrying the namespace name from the Worker to the Durable Object. */
export const NAMESPACE_HEADER = "X-Follia-Namespace";

/**
 * Internal header carrying the SHA-256 (hex) of a presented token that is
 * not a static one, for the namespace to resolve. Never the token itself.
 */
export const TOKEN_HASH_HEADER = "X-Follia-Token-Hash";

interface TokenGrant {
  caller: AuthenticatedCaller;
  namespaces: string[];
}

/** Who presented the token, as far as the Worker can tell. */
export type Credential =
  /** `namespaces`: every namespace the static token is valid for. */
  | { type: "static"; caller: AuthenticatedCaller; namespaces: string[] }
  /** Not a static token: the namespace resolves the hash. */
  | { type: "issued"; tokenHash: string };

export type AuthOutcome = { ok: true; credential: Credential } | { ok: false; response: Response };

/**
 * Authenticates a request for `namespace`: a static token valid for it, or
 * the hash of another token for the namespace to resolve. Fails without a
 * token, or with a static token for another namespace.
 */
export async function authenticate(headers: Headers, env: Env, namespace: string): Promise<AuthOutcome> {
  let grants: Map<string, TokenGrant>;
  try {
    grants = parseGrants(env.FOLLIA_DEV_TOKENS);
  } catch {
    return { ok: false, response: errorResponse(500, "internal", "authentication is misconfigured") };
  }

  const token = presentedToken(headers);
  if (token === null || token === "") {
    return { ok: false, response: unauthorized() };
  }
  const grant = await findGrant(grants, token);
  if (grant === undefined) {
    return { ok: true, credential: { type: "issued", tokenHash: await hashToken(token) } };
  }
  if (!grant.namespaces.includes(namespace)) {
    return { ok: false, response: errorResponse(403, "forbidden", "this token is not valid for this namespace") };
  }
  return { ok: true, credential: { type: "static", caller: grant.caller, namespaces: grant.namespaces } };
}

/**
 * The static admin calling an operator route (`/v1/ns/:ns/_admin/...`), or
 * the error response. Issued tokens are never accepted there, even admin
 * ones: those routes act on the namespace as a whole (create it, restore
 * it), which is the operator's job, not a namespace admin's.
 */
export async function authenticateStaticAdmin(
  headers: Headers,
  env: Env,
  namespace: string,
): Promise<{ ok: true; caller: AuthenticatedCaller } | { ok: false; response: Response }> {
  const auth = await authenticate(headers, env, namespace);
  if (!auth.ok) {
    return auth;
  }
  if (auth.credential.type !== "static" || !auth.credential.caller.admin) {
    return { ok: false, response: errorResponse(403, "forbidden", "this route needs a static admin token") };
  }
  return { ok: true, caller: auth.credential.caller };
}

/** The response for a missing, unknown, expired or revoked token. */
export function unauthorized(): Response {
  return errorResponse(401, "forbidden", "a valid token is required");
}

/** The subprotocols a client offered, in order. */
export function offeredProtocols(headers: Headers): string[] {
  const header = headers.get("Sec-WebSocket-Protocol");
  if (header === null) {
    return [];
  }
  return header
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol !== "");
}

function presentedToken(headers: Headers): string | null {
  const authorization = headers.get("Authorization");
  if (authorization !== null && authorization.startsWith("Bearer ")) {
    return authorization.slice("Bearer ".length).trim();
  }
  const fromProtocol = offeredProtocols(headers).find((protocol) => protocol.startsWith(TOKEN_PROTOCOL_PREFIX));
  return fromProtocol === undefined ? null : fromProtocol.slice(TOKEN_PROTOCOL_PREFIX.length);
}

/**
 * Finds the grant for a token in constant time with respect to the token
 * values: both sides are hashed to equal-length digests, and every
 * configured token is compared, with no early exit.
 */
async function findGrant(grants: Map<string, TokenGrant>, token: string): Promise<TokenGrant | undefined> {
  const presented = await sha256(token);
  let found: TokenGrant | undefined;
  for (const [configured, grant] of grants) {
    if (crypto.subtle.timingSafeEqual(presented, await sha256(configured))) {
      found = grant;
    }
  }
  return found;
}

async function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

/**
 * The identities of every static token, whatever their namespaces. Issued
 * tokens may not take one of these names (src/tokens/ops.ts). Throws when
 * FOLLIA_DEV_TOKENS is malformed.
 */
export function staticIdentities(env: Env): Set<string> {
  const identities = new Set<string>();
  for (const grant of parseGrants(env.FOLLIA_DEV_TOKENS).values()) {
    identities.add(grant.caller.identity);
  }
  return identities;
}

/** Parses FOLLIA_DEV_TOKENS. Throws on any malformed entry; the message never quotes the secret. */
function parseGrants(secret: string | undefined): Map<string, TokenGrant> {
  if (secret === undefined) {
    throw new Error("FOLLIA_DEV_TOKENS is not set");
  }
  const parsed: unknown = JSON.parse(secret);
  if (!isObject(parsed)) {
    throw new Error("FOLLIA_DEV_TOKENS must be a JSON object");
  }
  const grants = new Map<string, TokenGrant>();
  for (const [token, entry] of Object.entries(parsed)) {
    if (token === "" || !isObject(entry)) {
      throw new Error("malformed token entry");
    }
    const { identity, kind, admin, access, namespaces } = entry;
    if (typeof identity !== "string" || identity === "" || typeof admin !== "boolean") {
      throw new Error("malformed token entry");
    }
    if (!Array.isArray(namespaces) || !namespaces.every((name) => typeof name === "string")) {
      throw new Error("malformed token entry");
    }
    grants.set(token, {
      caller: {
        identity,
        kind: parseKind(kind),
        admin,
        access: parseAccess(access),
        paths: ALL_PATHS,
        tokenId: null,
        expiresAt: null,
      },
      namespaces,
    });
  }
  return grants;
}

export function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ status: code, message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

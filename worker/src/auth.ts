// Phase 0 authentication: static dev tokens from the `FOLLIA_DEV_TOKENS`
// secret (PLAN "Decisions"; real scoped tokens come in CP8).
//
// FOLLIA_DEV_TOKENS is a JSON object mapping each token to its grant:
//   { "<token>": { "identity": "alice-ui", "kind": "human", "admin": false,
//                  "access": "write", "namespaces": ["demo"] } }
//
// A token is read from `Authorization: Bearer <token>` or, for clients that
// cannot set headers (browsers, Node's WebSocket), from the subprotocol list
// `Sec-WebSocket-Protocol: follia.v1, follia.token.<token>`. Token values are
// never logged or echoed.

import { parseAccess, parseKind } from "./connections";
import { type AuthenticatedCaller, isObject } from "./protocol";

/** The subprotocol a client speaks; the only one a 101 response selects. */
export const PROTOCOL = "follia.v1";
const TOKEN_PROTOCOL_PREFIX = "follia.token.";

/** Internal header carrying the caller from the Worker to the Durable Object. */
export const CALLER_HEADER = "X-Follia-Caller";

/** Internal header carrying the namespace name from the Worker to the Durable Object. */
export const NAMESPACE_HEADER = "X-Follia-Namespace";

interface TokenGrant {
  caller: AuthenticatedCaller;
  namespaces: string[];
}

export type AuthOutcome = { ok: true; caller: AuthenticatedCaller } | { ok: false; response: Response };

/** Resolves the caller of a request for `namespace`, or the error response to send. */
export async function authenticate(headers: Headers, env: Env, namespace: string): Promise<AuthOutcome> {
  let grants: Map<string, TokenGrant>;
  try {
    grants = parseGrants(env.FOLLIA_DEV_TOKENS);
  } catch {
    return { ok: false, response: errorResponse(500, "internal", "authentication is misconfigured") };
  }

  const token = presentedToken(headers);
  const grant = token === null ? undefined : await findGrant(grants, token);
  if (grant === undefined) {
    return { ok: false, response: errorResponse(401, "forbidden", "a valid token is required") };
  }
  if (!grant.namespaces.includes(namespace)) {
    return { ok: false, response: errorResponse(403, "forbidden", "this token is not valid for this namespace") };
  }
  return { ok: true, caller: grant.caller };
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
      caller: { identity, kind: parseKind(kind), admin, access: parseAccess(access) },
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

// `GET /v1/ns/:ns/_whoami`: who a token is in a namespace, and what it may
// do. The editing UI calls it at login to show the identity and the scopes
// and to tell a bad token (401), a token for another namespace (403) and a
// namespace that does not exist (404) apart, which a refused WebSocket
// handshake cannot do in a browser.
//
// The token comes from `Authorization: Bearer`, like the admin routes. It
// is resolved like a socket's: a static token by the Worker, an issued one
// by the namespace from the hash computed here. No client header is passed
// on. No CORS headers are sent, so another origin cannot read the answer.

import { authenticate, errorResponse, unauthorized } from "./auth";
import type { AuthenticatedCaller } from "./protocol";

/** What `_whoami` answers. */
export interface WhoamiResult {
  namespace: string;
  identity: string;
  /** The commit kind: agent, human or system. */
  kind: string;
  admin: boolean;
  access: "read" | "write";
  /** The path globs the token covers (`["**"]` for every path). */
  paths: string[];
  /** Ms since the Unix epoch; null when the token never expires. */
  expires_at: number | null;
  token: "static" | "issued";
  /** For a static token only: every namespace it is valid for. */
  namespaces?: string[];
}

type NamespaceStub = DurableObjectStub<import("./namespace-do").NamespaceDO>;

export async function whoami(request: Request, env: Env, namespace: string, stub: NamespaceStub): Promise<Response> {
  const auth = await authenticate(request.headers, env, namespace);
  if (!auth.ok) {
    return auth.response;
  }
  if (!(await stub.exists())) {
    return errorResponse(404, "not_found", `namespace ${namespace} does not exist; an admin creates it first`);
  }
  if (auth.credential.type === "static") {
    const result = describe(namespace, auth.credential.caller, "static");
    return json({ ...result, namespaces: auth.credential.namespaces });
  }
  const caller = await stub.resolveToken(auth.credential.tokenHash);
  return caller === null ? unauthorized() : json(describe(namespace, caller, "issued"));
}

function describe(namespace: string, caller: AuthenticatedCaller, token: "static" | "issued"): WhoamiResult {
  return {
    namespace,
    identity: caller.identity,
    kind: caller.kind,
    admin: caller.admin,
    access: caller.access,
    paths: caller.paths,
    expires_at: caller.expiresAt,
    token,
  };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

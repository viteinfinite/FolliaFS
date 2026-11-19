// Worker entry point: authenticates requests and routes them to the
// namespace Durable Objects.

import {
  authenticate,
  authenticateStaticAdmin,
  CALLER_HEADER,
  errorResponse,
  NAMESPACE_HEADER,
  offeredProtocols,
  PROTOCOL,
  TOKEN_HASH_HEADER,
} from "./auth";
import { controlPlane } from "./control-do";
import { isEditorHost, isEditorRoute, refusePathModeSite, serveEditor } from "./editor/serve";
import { isNamespaceName } from "./namespace-name";
import { serveSite } from "./site/serve";
import { siteTarget } from "./site/route";
import { whoami } from "./whoami";

export { ControlDO } from "./control-do";
export { NamespaceDO } from "./namespace-do";

const INFO_ROUTE = /^\/v1\/ns\/([^/]+)\/_info$/;
const WHOAMI_ROUTE = /^\/v1\/ns\/([^/]+)\/_whoami$/;
const SOCKET_ROUTE = /^\/v1\/ns\/([^/]+)\/ws$/;
const BUMP_EPOCH_ROUTE = /^\/v1\/ns\/([^/]+)\/_admin\/bump-epoch$/;
const CREATE_ROUTE = /^\/v1\/ns\/([^/]+)\/_admin\/create$/;

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    // Public, read-only sites: `<ns>.<SITE_DOMAIN>` for every path, or
    // `/site/<ns>/...` on this host (src/site/route.ts), except on the
    // editor host, which no site may share (src/editor/serve.ts).
    const site = siteTarget(url, env.SITE_DOMAIN);
    if (site !== undefined) {
      if (site.base !== "" && isEditorHost(url, env)) {
        return refusePathModeSite();
      }
      return serveSite(request, env, ctx, site);
    }

    // The editing UI, on the editor host only.
    if (isEditorRoute(url, env)) {
      return serveEditor(request, env, url);
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true });
    }

    const infoMatch = INFO_ROUTE.exec(url.pathname);
    if (request.method === "GET" && infoMatch !== null) {
      return namespaceInfo(env, infoMatch[1]);
    }

    const whoamiMatch = WHOAMI_ROUTE.exec(url.pathname);
    if (request.method === "GET" && whoamiMatch !== null) {
      const namespace = whoamiMatch[1];
      return isNamespaceName(namespace) ? whoami(request, env, namespace, namespaceStub(env, namespace)) : invalidNamespace();
    }

    const socketMatch = SOCKET_ROUTE.exec(url.pathname);
    if (request.method === "GET" && socketMatch !== null) {
      return openSocket(request, env, socketMatch[1]);
    }

    const bumpMatch = BUMP_EPOCH_ROUTE.exec(url.pathname);
    if (request.method === "POST" && bumpMatch !== null) {
      return bumpEpoch(request, env, bumpMatch[1]);
    }

    const createMatch = CREATE_ROUTE.exec(url.pathname);
    if (request.method === "POST" && createMatch !== null) {
      return createNamespace(request, env, createMatch[1]);
    }

    return json({ status: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;

async function namespaceInfo(env: Env, namespace: string): Promise<Response> {
  if (!isNamespaceName(namespace)) {
    return invalidNamespace();
  }
  const info = await namespaceStub(env, namespace).info(namespace);
  return info === null ? namespaceNotFound(namespace) : json(info);
}

/**
 * `GET /v1/ns/:ns/ws`: authenticates the caller, then hands the upgrade to
 * the namespace's Durable Object. The Durable Object receives a fresh
 * request carrying only the upgrade and either the static caller resolved
 * here or the hash of an issued token for it to resolve, so no client
 * header can claim an identity. It answers 404 when the namespace was
 * never created, and 401 for an unknown, expired or revoked issued token.
 */
async function openSocket(request: Request, env: Env, namespace: string): Promise<Response> {
  if (!isNamespaceName(namespace)) {
    return invalidNamespace();
  }
  const incoming = request.headers;
  if (incoming.get("Upgrade")?.toLowerCase() !== "websocket") {
    return errorResponse(426, "invalid", "this route needs a WebSocket upgrade");
  }
  const protocols = offeredProtocols(incoming);
  if (protocols.length > 0 && !protocols.includes(PROTOCOL)) {
    return errorResponse(400, "invalid", `offered subprotocols must include ${PROTOCOL}`);
  }

  const auth = await authenticate(incoming, env, namespace);
  if (!auth.ok) {
    return socketAuthResponse(auth.response, protocols);
  }

  // A fresh set of headers: the internal ones are only ever set here.
  const headers = new Headers({ Upgrade: "websocket", [NAMESPACE_HEADER]: namespace });
  if (auth.credential.type === "static") {
    headers.set(CALLER_HEADER, JSON.stringify(auth.credential.caller));
  } else {
    headers.set(TOKEN_HASH_HEADER, auth.credential.tokenHash);
  }
  if (protocols.length > 0) {
    headers.set("Sec-WebSocket-Protocol", PROTOCOL);
  }
  const response = await namespaceStub(env, namespace).fetch(new Request("https://namespace.internal/ws", { headers }));
  return socketAuthResponse(response, protocols);
}

// Browsers hide HTTP handshake failures. Opted-in clients can distinguish a
// credential refusal from a network outage by its application close code.
// This socket is closed here and never attached to a namespace.
function socketAuthResponse(response: Response, protocols: string[]): Response {
  if ((response.status !== 401 && response.status !== 403) || !protocols.includes("follia.auth-close")) {
    return response;
  }
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(4003, "token refused");
  return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": PROTOCOL } });
}

/**
 * `POST /v1/ns/:ns/_admin/bump-epoch`: moves a namespace to a new epoch, as
 * a point-in-time restore would (contract point 11), so clients can be
 * tested against it. Needs a static admin token for the namespace. The
 * namespace adopts the new epoch before the response is sent.
 */
async function bumpEpoch(request: Request, env: Env, namespace: string): Promise<Response> {
  if (!isNamespaceName(namespace)) {
    return invalidNamespace();
  }
  const auth = await authenticateStaticAdmin(request.headers, env, namespace);
  if (!auth.ok) {
    return auth.response;
  }
  const stub = namespaceStub(env, namespace);
  // Checked first so the control plane never records an epoch for a
  // namespace that does not exist.
  if ((await stub.info(namespace)) === null) {
    return namespaceNotFound(namespace);
  }
  const epoch = await controlPlane(env).bumpEpoch(namespace);
  await stub.checkEpoch(namespace);
  return json({ namespace, epoch });
}

/**
 * `POST /v1/ns/:ns/_admin/create`: creates a namespace (201), or reports
 * that it exists (200), so scripts can call it on every run. Needs a static
 * admin token for the namespace: a namespace holds its own issued tokens,
 * so none can exist before it does. An HTTP route rather than a socket op
 * because a socket can only be opened to a namespace that exists.
 */
async function createNamespace(request: Request, env: Env, namespace: string): Promise<Response> {
  if (!isNamespaceName(namespace)) {
    return invalidNamespace();
  }
  const auth = await authenticateStaticAdmin(request.headers, env, namespace);
  if (!auth.ok) {
    return auth.response;
  }
  const result = await namespaceStub(env, namespace).create(namespace);
  return json({ namespace, ...result }, result.created ? 201 : 200);
}

function namespaceStub(env: Env, namespace: string) {
  return env.NAMESPACE.get(env.NAMESPACE.idFromName(namespace));
}

function namespaceNotFound(namespace: string): Response {
  return errorResponse(404, "not_found", `namespace ${namespace} does not exist; an admin creates it first`);
}

function invalidNamespace(): Response {
  return json(
    {
      status: "invalid",
      message: "namespace must be 1 to 63 characters of lowercase a-z, 0-9 and -",
      details: [],
    },
    400,
  );
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

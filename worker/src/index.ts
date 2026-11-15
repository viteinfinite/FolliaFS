// Worker entry point: authenticates requests and routes them to the
// namespace Durable Objects.

import { authenticate, CALLER_HEADER, errorResponse, NAMESPACE_HEADER, offeredProtocols, PROTOCOL } from "./auth";
import { controlPlane } from "./control-do";
import { isNamespaceName } from "./namespace-name";
import { serveSite } from "./site/serve";
import { siteTarget } from "./site/route";

export { ControlDO } from "./control-do";
export { NamespaceDO } from "./namespace-do";

const INFO_ROUTE = /^\/v1\/ns\/([^/]+)\/_info$/;
const SOCKET_ROUTE = /^\/v1\/ns\/([^/]+)\/ws$/;
const BUMP_EPOCH_ROUTE = /^\/v1\/ns\/([^/]+)\/_admin\/bump-epoch$/;

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    // Public, read-only sites: `<ns>.<SITE_DOMAIN>` for every path, or
    // `/site/<ns>/...` on this host (src/site/route.ts).
    const site = siteTarget(url, env.SITE_DOMAIN);
    if (site !== undefined) {
      return serveSite(request, env, ctx, site);
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true });
    }

    const infoMatch = INFO_ROUTE.exec(url.pathname);
    if (request.method === "GET" && infoMatch !== null) {
      return namespaceInfo(env, infoMatch[1]);
    }

    const socketMatch = SOCKET_ROUTE.exec(url.pathname);
    if (request.method === "GET" && socketMatch !== null) {
      return openSocket(request, env, socketMatch[1]);
    }

    const bumpMatch = BUMP_EPOCH_ROUTE.exec(url.pathname);
    if (request.method === "POST" && bumpMatch !== null) {
      return bumpEpoch(request, env, bumpMatch[1]);
    }

    return json({ status: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;

async function namespaceInfo(env: Env, namespace: string): Promise<Response> {
  if (!isNamespaceName(namespace)) {
    return invalidNamespace();
  }
  const stub = env.NAMESPACE.get(env.NAMESPACE.idFromName(namespace));
  return json(await stub.info(namespace));
}

/**
 * `GET /v1/ns/:ns/ws`: authenticates the caller, then hands the upgrade to
 * the namespace's Durable Object. The Durable Object receives a fresh
 * request carrying only the upgrade and the caller resolved here, so no
 * client header can claim an identity.
 */
async function openSocket(request: Request, env: Env, namespace: string): Promise<Response> {
  if (!isNamespaceName(namespace)) {
    return invalidNamespace();
  }
  // The caller header is only ever set by this Worker.
  const incoming = new Headers(request.headers);
  incoming.delete(CALLER_HEADER);

  if (incoming.get("Upgrade")?.toLowerCase() !== "websocket") {
    return errorResponse(426, "invalid", "this route needs a WebSocket upgrade");
  }
  const protocols = offeredProtocols(incoming);
  if (protocols.length > 0 && !protocols.includes(PROTOCOL)) {
    return errorResponse(400, "invalid", `offered subprotocols must include ${PROTOCOL}`);
  }

  const auth = await authenticate(incoming, env, namespace);
  if (!auth.ok) {
    return auth.response;
  }

  const headers = new Headers({
    Upgrade: "websocket",
    [CALLER_HEADER]: JSON.stringify(auth.caller),
    [NAMESPACE_HEADER]: namespace,
  });
  if (protocols.length > 0) {
    headers.set("Sec-WebSocket-Protocol", PROTOCOL);
  }
  const stub = env.NAMESPACE.get(env.NAMESPACE.idFromName(namespace));
  return stub.fetch(new Request("https://namespace.internal/ws", { headers }));
}

/**
 * `POST /v1/ns/:ns/_admin/bump-epoch`: moves a namespace to a new epoch, as
 * a point-in-time restore would (contract point 11), so clients can be
 * tested against it. Needs an admin token for the namespace. The namespace
 * adopts the new epoch before the response is sent.
 */
async function bumpEpoch(request: Request, env: Env, namespace: string): Promise<Response> {
  if (!isNamespaceName(namespace)) {
    return invalidNamespace();
  }
  const auth = await authenticate(request.headers, env, namespace);
  if (!auth.ok) {
    return auth.response;
  }
  if (!auth.caller.admin) {
    return errorResponse(403, "forbidden", "bumping an epoch needs an admin token");
  }
  const epoch = await controlPlane(env).bumpEpoch(namespace);
  const stub = env.NAMESPACE.get(env.NAMESPACE.idFromName(namespace));
  await stub.checkEpoch(namespace);
  return json({ namespace, epoch });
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

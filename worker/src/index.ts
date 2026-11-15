// Worker entry point: routes requests to the namespace Durable Objects.

export { NamespaceDO } from "./namespace-do";

/** Namespace names: lowercase letters, digits and `-`, 1 to 63 characters. */
const NAMESPACE_NAME = /^[a-z0-9-]{1,63}$/;

const INFO_ROUTE = /^\/v1\/ns\/([^/]+)\/_info$/;

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true });
    }

    const infoMatch = INFO_ROUTE.exec(url.pathname);
    if (request.method === "GET" && infoMatch !== null) {
      return namespaceInfo(env, infoMatch[1]);
    }

    return json({ status: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;

async function namespaceInfo(env: Env, namespace: string): Promise<Response> {
  if (!NAMESPACE_NAME.test(namespace)) {
    return json(
      {
        status: "invalid",
        message: "namespace must be 1 to 63 characters of lowercase a-z, 0-9 and -",
        details: [],
      },
      400,
    );
  }
  const stub = env.NAMESPACE.get(env.NAMESPACE.idFromName(namespace));
  return json(await stub.info(namespace));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

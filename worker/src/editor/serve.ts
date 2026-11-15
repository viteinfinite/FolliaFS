// The editing UI (CP12): static files built by packages/editor-ui and served
// from the Worker's assets, under /ui/ on EDITOR_HOST only.
//
// Sites hold arbitrary HTML and JavaScript written by agents. The UI holds
// a token in its origin's sessionStorage, so no site may share that origin:
//
// - the UI is served only when the request's host is EDITOR_HOST (never on
//   another host, and never at all when EDITOR_HOST is empty);
// - a site host (`<ns>.<SITE_DOMAIN>`) is routed to its site before this
//   module is consulted, so EDITOR_HOST set to a site host serves no UI;
// - path-mode sites (`/site/<ns>/...`) are refused on EDITOR_HOST (see
//   `refusePathModeSite`).
//
// Every UI response carries a strict Content-Security-Policy (no inline
// script, connections to this origin only), cannot be framed, sends no
// referrer and must not be sniffed.

/** Where the UI lives on EDITOR_HOST. */
export const EDITOR_PATH = "/ui/";

/** True when the request is for the editor host. */
export function isEditorHost(url: URL, env: Env): boolean {
  const host = env.EDITOR_HOST.trim().toLowerCase();
  return host !== "" && url.hostname === host;
}

/** True for the paths this module answers: `/ui`, `/ui/...`, and `/` on the editor host. */
export function isEditorRoute(url: URL, env: Env): boolean {
  if (url.pathname === "/ui" || url.pathname.startsWith(EDITOR_PATH)) {
    return true;
  }
  return url.pathname === "/" && isEditorHost(url, env);
}

/** Serves the UI's files, or explains where the UI is. */
export async function serveEditor(request: Request, env: Env, url: URL): Promise<Response> {
  if (!isEditorHost(url, env)) {
    const where =
      env.EDITOR_HOST.trim() === ""
        ? "The editing UI is disabled: EDITOR_HOST is not set."
        : `The editing UI is served only on its own host, at ${url.protocol}//${env.EDITOR_HOST}${url.port === "" ? "" : `:${url.port}`}${EDITOR_PATH}`;
    return plainText(404, where);
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return withSecurityHeaders(plainText(405, "method not allowed"), url);
  }
  if (url.pathname === "/" || url.pathname === "/ui") {
    return withSecurityHeaders(redirect(EDITOR_PATH), url);
  }
  const asset = await env.ASSETS.fetch(request);
  return withSecurityHeaders(asset, url);
}

/** The answer to a path-mode site request on the editor host. */
export function refusePathModeSite(): Response {
  return plainText(404, "Sites are not served on the editor host: open them at <namespace>.<SITE_DOMAIN> or on another host.");
}

/**
 * The UI's Content-Security-Policy. Scripts, styles and images come from
 * this origin's files only (no inline code); the page connects only to
 * this origin: `fetch` for `_whoami`, the WebSocket for everything else.
 */
export function contentSecurityPolicy(url: URL): string {
  const socketScheme = url.protocol === "https:" ? "wss:" : "ws:";
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    `connect-src 'self' ${socketScheme}//${url.host}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Copies a response with the UI's security headers. */
export function withSecurityHeaders(response: Response, url: URL): Response {
  const secured = new Response(response.body, response);
  const headers = secured.headers;
  headers.set("Content-Security-Policy", contentSecurityPolicy(url));
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  // Small files that change with each deploy: always revalidated (ETag).
  headers.set("Cache-Control", "no-cache");
  return secured;
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location } });
}

function plainText(status: number, text: string): Response {
  return new Response(`${text}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" },
  });
}

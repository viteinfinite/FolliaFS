// The editing UI's serving (src/editor/serve.ts) and `_whoami`
// (src/whoami.ts). EDITOR_HOST is 127.0.0.1 (wrangler.jsonc); SITE_DOMAIN is
// localhost. The UI's files come from packages/editor-ui/dist (built by
// `pnpm test` before vitest runs).

import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  ADMIN_TOKEN,
  BASE_URL,
  connect,
  ensureNamespace,
  HUMAN_TOKEN,
  issueToken,
  OTHER_TOKEN,
  put,
  READER_TOKEN,
} from "./helpers";

const EDITOR = "https://127.0.0.1";

function get(url: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(url, { redirect: "manual", ...init });
}

function expectSecurityHeaders(response: Response, socketOrigin: string): void {
  const csp = response.headers.get("Content-Security-Policy") ?? "";
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("style-src 'self'");
  expect(csp).toContain(`connect-src 'self' ${socketOrigin}`);
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).not.toContain("unsafe-eval");
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
}

describe("the editing UI on the editor host", () => {
  it("serves the page with a strict CSP and no inline script", async () => {
    const response = await get(`${EDITOR}/ui/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/html");
    expectSecurityHeaders(response, "wss://127.0.0.1");
    const html = await response.text();
    expect(html).toContain('<script type="module" src="app.js"></script>');
    // Every script is a file: no inline code for the CSP to allow.
    expect(html.match(/<script[^>]*>[^<]+<\/script>/)).toBeNull();
  });

  it("serves the script and the stylesheet with the same headers", async () => {
    const script = await get(`${EDITOR}/ui/app.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("Content-Type")).toContain("javascript");
    expectSecurityHeaders(script, "wss://127.0.0.1");
    expect((await script.text()).length).toBeGreaterThan(1000);

    const style = await get(`${EDITOR}/ui/app.css`);
    expect(style.status).toBe(200);
    expect(style.headers.get("Content-Type")).toContain("text/css");
    expectSecurityHeaders(style, "wss://127.0.0.1");
  });

  it("allows WebSockets to its own origin only (ws: over http)", async () => {
    const response = await get("http://127.0.0.1:8787/ui/");
    expectSecurityHeaders(response, "ws://127.0.0.1:8787");
    await response.arrayBuffer();
  });

  it("redirects / and /ui to /ui/, and refuses other methods", async () => {
    for (const path of ["/", "/ui"]) {
      const response = await get(`${EDITOR}${path}`);
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/ui/");
    }
    const post = await get(`${EDITOR}/ui/`, { method: "POST", body: "x" });
    expect(post.status).toBe(405);
    await post.arrayBuffer();
  });

  it("answers 404 for a file the UI does not have", async () => {
    const response = await get(`${EDITOR}/ui/missing.js`);
    expect(response.status).toBe(404);
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    await response.arrayBuffer();
  });

  it("still serves the API", async () => {
    const response = await get(`${EDITOR}/health`);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("refuses path-mode sites, which would share its origin", async () => {
    await put("ui-1", { "index.html": "<p>site page</p>" });
    const onEditorHost = await get(`${EDITOR}/site/ui-1/`);
    expect(onEditorHost.status).toBe(404);
    expect(await onEditorHost.text()).not.toContain("site page");
    // Other hosts keep path mode.
    const elsewhere = await get(`${BASE_URL}/site/ui-1/`);
    expect(elsewhere.status).toBe(200);
    expect(await elsewhere.text()).toContain("site page");
  });
});

describe("the editing UI elsewhere", () => {
  it("is not served on the API's other hosts", async () => {
    for (const url of [`${BASE_URL}/ui/`, "http://localhost:8787/ui/", `${BASE_URL}/ui/app.js`]) {
      const response = await get(url);
      expect(response.status, url).toBe(404);
      expect(response.headers.get("Content-Type")).toContain("text/plain");
      expect(await response.text()).toContain("served only on its own host");
    }
  });

  it("is never served on a site host: the site's own files answer there", async () => {
    await put("ui-2", { "ui/index.html": "<p>the site's ui folder</p>" });
    const response = await get("https://ui-2.localhost/ui/");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toBeNull();
    const body = await response.text();
    expect(body).toContain("the site's ui folder");
    expect(body).not.toContain("app.js");

    const script = await get("https://ui-2.localhost/ui/app.js");
    expect(script.status).toBe(404);
    expect(await script.text()).not.toContain("follia.token");
  });
});

describe("_whoami", () => {
  function whoami(namespace: string, token?: string, extra: Record<string, string> = {}): Promise<Response> {
    const headers: Record<string, string> = { ...extra };
    if (token !== undefined) {
      headers.Authorization = `Bearer ${token}`;
    }
    return get(`${EDITOR}/v1/ns/${namespace}/_whoami`, { headers });
  }

  it("describes a static token: identity, kind, access, paths and its namespaces", async () => {
    await ensureNamespace("demo");
    const response = await whoami("demo", HUMAN_TOKEN);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      namespace: "demo",
      identity: "test-human",
      kind: "human",
      admin: false,
      access: "write",
      paths: ["**"],
      expires_at: null,
      token: "static",
    });
    expect(body.namespaces).toContain("demo");

    const reader = (await (await whoami("demo", READER_TOKEN)).json()) as Record<string, unknown>;
    expect(reader).toMatchObject({ identity: "test-reader", access: "read" });
  });

  it("describes an issued token with its path globs and expiry", async () => {
    const issued = await issueToken("ui-3", { name: "ui-talks-editor", kind: "human", paths: ["talks/**"] });
    const response = await whoami("ui-3", issued.token);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      namespace: "ui-3",
      identity: "ui-talks-editor",
      kind: "human",
      access: "write",
      paths: ["talks/**"],
      token: "issued",
    });
    expect(typeof body.expires_at).toBe("number");
    expect(body.namespaces).toBeUndefined();
  });

  it("refuses a revoked token", async () => {
    const issued = await issueToken("ui-4", { name: "ui-revoked", kind: "agent" });
    const admin = await connect("ui-4", ADMIN_TOKEN);
    await admin.ok("token_revoke", { token_id: issued.id });
    admin.close();
    expect((await whoami("ui-4", issued.token)).status).toBe(401);
  });

  it("tells a missing or unknown token, another namespace's token and a missing namespace apart", async () => {
    await ensureNamespace("demo");
    expect((await whoami("demo")).status).toBe(401);
    expect((await whoami("demo", "fol_not-a-real-token")).status).toBe(401);
    expect((await whoami("demo", OTHER_TOKEN)).status).toBe(403);
    expect((await whoami("ui-6", HUMAN_TOKEN)).status).toBe(404);
    expect((await whoami("Not_A_Name", HUMAN_TOKEN)).status).toBe(400);
  });

  it("ignores client-supplied internal headers", async () => {
    const issued = await issueToken("ui-5", { name: "ui-real", kind: "agent" });
    const hash = await sha256Hex(issued.token);
    const spoofed = await whoami("ui-5", "fol_wrong", {
      "X-Follia-Token-Hash": hash,
      "X-Follia-Caller": JSON.stringify({ identity: "mallory", kind: "human", admin: true, access: "write" }),
    });
    expect(spoofed.status).toBe(401);
    const withoutToken = await whoami("ui-5", undefined, { "X-Follia-Token-Hash": hash });
    expect(withoutToken.status).toBe(401);
    // A static token is still itself.
    const human = await whoami("ui-5", HUMAN_TOKEN, { "X-Follia-Caller": '{"identity":"mallory","admin":true}' });
    expect(await human.json()).toMatchObject({ identity: "test-human", admin: false });
  });
});

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

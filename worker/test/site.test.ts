import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { CommitResult } from "../src/ops/commit";
import { rewriteCss } from "../src/site/css";
import { parseSrcset } from "../src/site/html";
import { cacheKey } from "../src/site/http";
import { REWRITER_VERSION } from "../src/site/urls";
import { ADMIN_TOKEN, connect, stubFor } from "./helpers";

// Every test uses its own `site-N` namespace (vitest.config.ts), served at
// `https://site-N.localhost` (SITE_DOMAIN is `localhost`).

const IMMUTABLE = "public, max-age=31536000, immutable";
const SHORT = "public, max-age=3, stale-while-revalidate=10";

/** Writes files in one commit: creates them, or overwrites them at their current version. */
async function put(namespace: string, files: Record<string, string>, token?: string): Promise<CommitResult> {
  const client = await connect(namespace, token);
  const paths = Object.keys(files);
  const current = (await client.read(...paths)).files;
  const ops = current.map((file) => ({
    op: "write",
    path: file.path,
    content: files[file.path],
    expect: "content" in file ? file.version : "absent",
  }));
  const result = await client.commit({ ops });
  client.close();
  return result;
}

/** GET (or another method) on a site in host mode. */
function site(namespace: string, path: string, init?: RequestInit): Promise<Response> {
  return SELF.fetch(`https://${namespace}.localhost${path}`, { redirect: "manual", ...init });
}

/** GET on a site in path mode, on the API host. */
function pathSite(namespace: string, path: string, init?: RequestInit): Promise<Response> {
  return SELF.fetch(`https://follia.test/site/${namespace}${path}`, { redirect: "manual", ...init });
}

/** Drops a cached page, so the next request sees the latest commit instead of waiting 3 s. */
async function forgetPage(namespace: string, path: string, base = ""): Promise<void> {
  await caches.default.delete(cacheKey(namespace, base, "page", path));
}

const PAGE = `<!doctype html>
<html>
<head>
  <title>Deck</title>
  <link rel="stylesheet" href="style.css?v=1#x">
  <link rel="icon" href="/logo.svg">
  <link rel="canonical" href="/deck/">
  <link rel="preload" as="image" href="logo.svg" imagesrcset="logo.svg 1x, /big.svg 2x">
  <script type="module" src="app.js"></script>
</head>
<body>
  <a href="style.css">a link</a>
  <form action="app.js"></form>
  <img src="logo.svg" srcset="logo.svg 1x, ../big.svg 2x, https://cdn.example/x.svg 3x">
  <img src="missing.svg">
  <img src="data:image/svg+xml,abc">
  <img src="//cdn.example/x.svg">
  <img src="blob:https://x/y">
  <video poster="logo.svg" src="#frag"></video>
  <object data="logo.svg"></object>
  <svg><use href="logo.svg#icon"></use><image xlink:href="/big.svg"></image><use href="#local"></use></svg>
  <iframe src="logo.svg"></iframe>
  <script src="/_follia/follia.js"></script>
</body>
</html>
`;

const DECK_FILES = {
  "deck/index.html": PAGE,
  "deck/style.css": "body { background: url(/big.svg); }\n.logo { background: url(logo.svg); }\n",
  "deck/app.js": 'import "/lib.js";\n',
  "deck/logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
  "big.svg": "<svg xmlns='http://www.w3.org/2000/svg' width='2'/>",
};

/** The value of one attribute in the first tag that contains `marker`. */
function attributeNear(html: string, marker: string, attribute: string): string | undefined {
  const tag = html.split("<").find((part) => part.includes(marker));
  const match = tag === undefined ? null : new RegExp(`${attribute}="([^"]*)"`).exec(tag);
  return match?.[1];
}

describe("site routing", () => {
  it("serves a namespace in host mode and in path mode, with base-prefixed URLs", async () => {
    const ns = "site-1";
    const commit = await put(ns, { "index.html": '<html><head></head><body><img src="a.svg"></body></html>', "a.svg": "<svg/>" });
    const seq = commit.seq;

    const host = await site(ns, "/");
    expect(host.status).toBe(200);
    expect(await host.text()).toContain(`<img src="/_s/1-${seq}/a.svg">`);

    const path = await pathSite(ns, "/");
    expect(path.status).toBe(200);
    const body = await path.text();
    expect(body).toContain(`<img src="/site/${ns}/_s/1-${seq}/a.svg">`);
    expect(body).toContain(`"/":"/site/${ns}/_s/1-${seq}/"`);

    const bare = await pathSite(ns, "");
    expect(bare.status).toBe(301);
    expect(bare.headers.get("Location")).toBe(`/site/${ns}/`);

    const snapshot = await pathSite(ns, `/_s/1-${seq}/a.svg`);
    expect(snapshot.status).toBe(200);
    expect(await snapshot.text()).toBe("<svg/>");
  });

  it("answers 404 for invalid namespaces, and leaves the API host alone", async () => {
    for (const url of ["https://bad_ns.localhost/", "https://a.b.localhost/", "https://follia.test/site/Bad/"]) {
      const response = await SELF.fetch(url);
      expect(response.status, url).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
    const api = await SELF.fetch("https://follia.test/health");
    expect(await api.json()).toEqual({ ok: true });
  });

  it("never serves .follia/, invalid paths, or non-GET methods", async () => {
    const ns = "site-2";
    const commit = await put(ns, { ".follia/schema.json": "{}", "404.html": "custom 404" }, ADMIN_TOKEN);
    for (const path of ["/.follia/schema.json", "/%2efollia/schema.json", "/.follia/", "/.follia", `/_s/1-${commit.seq}/.follia/schema.json`]) {
      const response = await site(ns, path);
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).not.toContain("{}");
    }
    for (const path of ["/a//b.html", "/%ZZ", "/_s/x-1/a.html", "/_s/1-1/", "/_follia/other.js"]) {
      expect((await site(ns, path)).status, path).toBe(404);
    }
    const post = await site(ns, "/404.html", { method: "POST", body: "x" });
    expect(post.status).toBe(405);
    expect(post.headers.get("Allow")).toBe("GET, HEAD");
  });
});

describe("pages", () => {
  it("serves index.html for directories, redirects /dir to /dir/, and serves 404.html", async () => {
    const ns = "site-3";
    await put(ns, { "deck/index.html": "<p>deck</p>", "notes.md": "# notes", "404.html": "<p>lost</p>" });

    const deck = await site(ns, "/deck/");
    expect(deck.status).toBe(200);
    expect(await deck.text()).toContain("<p>deck</p>");
    expect((await site(ns, "/deck/index.html")).status).toBe(200);

    const redirect = await site(ns, "/deck?x=1");
    expect(redirect.status).toBe(301);
    expect(redirect.headers.get("Location")).toBe("/deck/?x=1");
    expect(redirect.headers.get("X-Content-Type-Options")).toBe("nosniff");

    for (const path of ["/missing", "/", "/deck/missing.html"]) {
      const missing = await site(ns, path);
      expect(missing.status, path).toBe(404);
      expect(await missing.text(), path).toContain("<p>lost</p>");
      expect(missing.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    }
    expect((await site(ns, "/404.html")).status).toBe(200);
  });

  it("is a plain 404 without a 404.html", async () => {
    const ns = "site-4";
    await put(ns, { "only.txt": "x" });
    const response = await site(ns, "/nothing");
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe("Not Found\n");
  });

  it("sets short caching and an ETag, and answers If-None-Match with 304", async () => {
    const ns = "site-5";
    const commit = await put(ns, { "index.html": "<html><head></head></html>", "data.json": '{"a":1}' });
    const [html, json] = commit.files;

    const page = await site(ns, "/");
    expect(page.headers.get("Cache-Control")).toBe(SHORT);
    const tag = page.headers.get("ETag");
    expect(tag).toBe(`"1-${commit.seq}-${String(html.content_hash).slice(0, 16)}-r${REWRITER_VERSION}"`);

    const again = await site(ns, "/", { headers: { "If-None-Match": `"other", ${tag}` } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(again.headers.get("ETag")).toBe(tag);

    const data = await site(ns, "/data.json");
    expect(data.headers.get("Cache-Control")).toBe(SHORT);
    expect(data.headers.get("ETag")).toBe(`"1-${commit.seq}-${String(json.content_hash).slice(0, 16)}"`);
    expect((await site(ns, "/data.json", { headers: { "If-None-Match": `W/${data.headers.get("ETag")}` } })).status).toBe(304);

    const head = await site(ns, "/data.json", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});

describe("HTML rewriter", () => {
  it("rewrites asset attributes to snapshot URLs and leaves the rest alone", async () => {
    const ns = "site-6";
    const commit = await put(ns, DECK_FILES);
    const s = `/_s/1-${commit.seq}`;
    const html = await (await site(ns, "/deck/")).text();

    // Rewritten, resolved against /deck/, query and fragment kept.
    expect(attributeNear(html, 'rel="stylesheet"', "href")).toBe(`${s}/deck/style.css?v=1#x`);
    // Root-absolute, but there is no /logo.svg (only deck/logo.svg): unchanged.
    expect(attributeNear(html, 'rel="icon"', "href")).toBe("/logo.svg");
    expect(attributeNear(html, 'rel="preload"', "href")).toBe(`${s}/deck/logo.svg`);
    expect(attributeNear(html, 'rel="preload"', "imagesrcset")).toBe(`${s}/deck/logo.svg 1x, ${s}/big.svg 2x`);
    expect(attributeNear(html, 'type="module"', "src")).toBe(`${s}/deck/app.js`);
    expect(attributeNear(html, "cdn.example/x.svg 3x", "srcset")).toBe(
      `${s}/deck/logo.svg 1x, ${s}/big.svg 2x, https://cdn.example/x.svg 3x`,
    );
    expect(attributeNear(html, "poster=", "poster")).toBe(`${s}/deck/logo.svg`);
    expect(attributeNear(html, "poster=", "src")).toBe("#frag");
    expect(attributeNear(html, "object", "data")).toBe(`${s}/deck/logo.svg`);
    expect(attributeNear(html, "use href=\"/", "href")).toBe(`${s}/deck/logo.svg#icon`);
    expect(attributeNear(html, "image ", "xlink:href")).toBe(`${s}/big.svg`);
    expect(html).toContain('<use href="#local">');

    // Untouched: navigation, forms, canonical, iframes, missing and external assets.
    expect(html).toContain('<a href="style.css">');
    expect(html).toContain('<form action="app.js">');
    expect(html).toContain('<link rel="canonical" href="/deck/">');
    expect(html).toContain('<iframe src="logo.svg">');
    expect(html).toContain('<img src="missing.svg">');
    expect(html).toContain('<img src="data:image/svg+xml,abc">');
    expect(html).toContain('<img src="//cdn.example/x.svg">');
    expect(html).toContain('<img src="blob:https://x/y">');
    expect(html).toContain('<script src="/_follia/follia.js">');

    // Injected at the start of <head>: the seq meta tag, then the import map.
    expect(html).toContain(
      `<head><meta name="follia-seq" content="1-${commit.seq}"><script type="importmap">` +
        `{"imports":{"/":"${s}/","/_s/":"/_s/","/_follia/":"/_follia/"}}</script>`,
    );
  });

  it("leaves a page's own import map alone, and injects without a <head>", async () => {
    const ns = "site-7";
    const commit = await put(ns, {
      "own.html": '<html><head><script type="importmap">{"imports":{}}</script></head></html>',
      "bare.html": "<p>no head</p>",
    });
    const own = await (await site(ns, "/own.html")).text();
    expect(own).toContain(`<meta name="follia-seq" content="1-${commit.seq}">`);
    expect(own.match(/type="importmap"/g)).toHaveLength(1);

    const bare = await (await site(ns, "/bare.html")).text();
    expect(bare.startsWith(`<meta name="follia-seq" content="1-${commit.seq}"><script type="importmap">`)).toBe(true);
  });

  it("keeps an unchanged asset's URL when another file changes", async () => {
    const ns = "site-8";
    const first = await put(ns, {
      "index.html": '<html><head><link rel="stylesheet" href="a.css"></head><body><img src="b.svg"></body></html>',
      "a.css": "p {}",
      "b.svg": "<svg/>",
    });
    const before = await (await site(ns, "/")).text();
    expect(before).toContain(`href="/_s/1-${first.seq}/a.css"`);

    const second = await put(ns, { "b.svg": "<svg id='2'/>" });
    // Within its 3 s TTL, the page comes from the Workers Cache.
    expect(await (await site(ns, "/")).text()).toBe(before);
    await forgetPage(ns, "/");
    const after = await (await site(ns, "/")).text();
    expect(after).toContain(`href="/_s/1-${first.seq}/a.css"`);
    expect(after).toContain(`src="/_s/1-${second.seq}/b.svg"`);
    expect(after).toContain(`content="1-${second.seq}"`);

    // The old snapshot URL still serves the old content.
    expect(await (await site(ns, `/_s/1-${first.seq}/b.svg`)).text()).toBe("<svg/>");
  });
});

describe("CSS", () => {
  it("rewrites root-absolute url() and @import into the stylesheet's snapshot", () => {
    const css = [
      '@import "/theme.css";',
      "@import url('/print.css') print;",
      "a { background: url(/img/a.svg?x#y); }",
      'b { background: url( "/b c.svg" ); }',
      "c { background: url(rel.svg); }",
      "d { background: url(//cdn.example/x.svg), url(data:image/svg+xml,abc), url(https://x/y.svg); }",
      "e { background: url(/_follia/follia.js); }",
    ].join("\n");
    expect(rewriteCss(css, { base: "", epoch: 2, seq: 7 })).toBe(
      [
        '@import "/_s/2-7/theme.css";',
        '@import url("/_s/2-7/print.css") print;',
        'a { background: url("/_s/2-7/img/a.svg?x#y"); }',
        'b { background: url("/_s/2-7/b%20c.svg"); }',
        "c { background: url(rel.svg); }",
        "d { background: url(//cdn.example/x.svg), url(data:image/svg+xml,abc), url(https://x/y.svg); }",
        'e { background: url("/_follia/follia.js"); }',
      ].join("\n"),
    );
    expect(rewriteCss("a { b: url(/x.svg) }", { base: "/site/demo", epoch: 1, seq: 3 })).toBe(
      'a { b: url("/site/demo/_s/1-3/x.svg") }',
    );
  });

  it("serves CSS rewritten at the head (normal URL) or at its snapshot seq", async () => {
    const ns = "site-9";
    const first = await put(ns, { "style.css": "a { background: url(/a.svg); }", "a.svg": "<svg/>" });
    const second = await put(ns, { "a.svg": "<svg id='2'/>" });

    const normal = await site(ns, "/style.css");
    expect(await normal.text()).toBe(`a { background: url("/_s/1-${second.seq}/a.svg"); }`);
    expect(normal.headers.get("Content-Type")).toBe("text/css; charset=utf-8");

    const snapshot = await site(ns, `/_s/1-${first.seq}/style.css`);
    expect(await snapshot.text()).toBe(`a { background: url("/_s/1-${first.seq}/a.svg"); }`);
  });
});

describe("snapshot URLs", () => {
  it("are immutable, and 404 no-store from another epoch, past the head, or for missing files", async () => {
    const ns = "site-10";
    const commit = await put(ns, { "a.json": "[1]" });
    const seq = commit.seq;

    const ok = await site(ns, `/_s/1-${seq}/a.json`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe(IMMUTABLE);
    expect(ok.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(ok.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await ok.text()).toBe("[1]");

    for (const path of [`/_s/2-${seq}/a.json`, `/_s/1-${seq + 1}/a.json`, `/_s/1-${seq}/b.json`, `/_s/1-0/a.json`]) {
      const response = await site(ns, path);
      expect(response.status, path).toBe(404);
      expect(response.headers.get("Cache-Control"), path).toBe("no-store");
    }
  });

  it("are 410 no-store below the history floor, unless the file is unchanged since", async () => {
    const ns = "site-11";
    const first = await put(ns, { "changing.json": "1", "stable.json": "s" });
    await put(ns, { "changing.json": "2" });
    const third = await put(ns, { "other.json": "o" });
    await runInDurableObject(stubFor(ns), (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'history_floor_seq'", String(third.seq));
    });

    const gone = await site(ns, `/_s/1-${first.seq}/changing.json`);
    expect(gone.status).toBe(410);
    expect(gone.headers.get("Cache-Control")).toBe("no-store");

    const stable = await site(ns, `/_s/1-${first.seq}/stable.json`);
    expect(stable.status).toBe(200);
    expect(await stable.text()).toBe("s");
  });
});

describe("content types and the helper", () => {
  it("picks the content type from the extension, with nosniff everywhere", async () => {
    const ns = "site-12";
    const files: Record<string, string> = {
      "a.js": "",
      "a.mjs": "",
      "a.svg": "",
      "a.md": "",
      "a.csv": "",
      "a.xml": "",
      "a.webmanifest": "",
      "a.map": "",
      "README": "",
      "a.unknown": "",
    };
    await put(ns, files);
    const expected: Record<string, string> = {
      "a.js": "text/javascript; charset=utf-8",
      "a.mjs": "text/javascript; charset=utf-8",
      "a.svg": "image/svg+xml; charset=utf-8",
      "a.md": "text/markdown; charset=utf-8",
      "a.csv": "text/csv; charset=utf-8",
      "a.xml": "application/xml; charset=utf-8",
      "a.webmanifest": "application/manifest+json; charset=utf-8",
      "a.map": "application/json; charset=utf-8",
      "README": "text/plain; charset=utf-8",
      "a.unknown": "text/plain; charset=utf-8",
    };
    for (const [path, type] of Object.entries(expected)) {
      const response = await site(ns, `/${path}`);
      expect(response.headers.get("Content-Type"), path).toBe(type);
      expect(response.headers.get("X-Content-Type-Options"), path).toBe("nosniff");
      expect(response.headers.get("Set-Cookie"), path).toBeNull();
    }

    const helper = await site(ns, "/_follia/follia.js");
    expect(helper.status).toBe(200);
    expect(helper.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(await helper.text()).toContain("window.follia");
  });

  it("splits srcset candidates like the HTML parser", () => {
    expect(parseSrcset("a.png 1x, b,c.png 2x,d.png, e.png (x, y) 3x")).toEqual([
      { url: "a.png", descriptor: "1x" },
      { url: "b,c.png", descriptor: "2x" },
      { url: "d.png", descriptor: "" },
      { url: "e.png", descriptor: "(x, y) 3x" },
    ]);
  });
});

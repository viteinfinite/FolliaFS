// Serving a namespace as a website (spec "Web serving").
//
// Three kinds of URL, all GET/HEAD only and public:
// - `<base>/_s/<epoch>-<seq>/<path>`: the file as of commit `seq`, cached for
//   a year (`immutable`); `404 no-store` from another epoch or past the head,
//   `410 no-store` below the history floor.
// - `<base>/_follia/follia.js`: the `follia.fetch()` helper;
//   `<base>/_follia/live.js` and its socket `<base>/_follia/live`: live
//   pages, which reload on commits (src/site/live.ts).
// - anything else: the current file, with a 3 s cache and an ETag. HTML is
//   rewritten so its assets load from snapshot URLs; CSS root-absolute URLs
//   point into the head snapshot. Directories serve `index.html`; missing
//   files serve `404.html` with status 404 when it exists.
//
// Responses with status 200 are stored in the Workers Cache under keys that
// exclude the Worker version (src/site/http.ts). Nothing here writes to the
// namespace: the Durable Object calls are read-only lookups, and a namespace
// that was never created answers 404 without being created.

import { NAMESPACE_HEADER } from "../auth";
import type { NamespaceDO } from "../namespace-do";
import { contentTypeFor, isCss, isHtml } from "./content-types";
import { rewriteCss } from "./css";
import { FOLLIA_JS } from "./follia-js";
import { LIVE_JS } from "./live-js";
import { rewriteHtml, scanHtml } from "./html";
import {
  cacheKey,
  etag,
  HELPER_CACHE,
  IMMUTABLE_CACHE,
  matchesIfNoneMatch,
  notModified,
  plainStatus,
  redirect,
  SHORT_CACHE,
  siteCache,
  siteHeaders,
} from "./http";
import { SITE_LIVE_ROUTE } from "./live";
import { type CurrentSiteFile, isReservedPath, type SiteFile } from "./queries";
import type { SiteTarget } from "./route";
import { decodePath, encodePath, HELPER_SEGMENT, SNAPSHOT_SEGMENT } from "./urls";

/** The page served (with status 404) when a path is missing. */
const NOT_FOUND_PAGE = "404.html";

/** `/_s/<epoch>-<seq>/<path>`, with the path still percent-encoded. */
const SNAPSHOT_ROUTE = /^\/_s\/(\d{1,15})-(\d{1,15})\/(.+)$/;

/** One site request, resolved to its namespace. */
interface Site {
  namespace: string;
  base: string;
  stub: DurableObjectStub<NamespaceDO>;
  ctx: ExecutionContext;
}

export async function serveSite(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  target: SiteTarget,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    const response = plainStatus(405, "Method Not Allowed");
    response.headers.set("Allow", "GET, HEAD");
    return response;
  }
  if (target.namespace === undefined) {
    return withoutBodyForHead(request, plainStatus(404, "Not Found"));
  }
  const site: Site = {
    namespace: target.namespace,
    base: target.base,
    stub: env.NAMESPACE.get(env.NAMESPACE.idFromName(target.namespace)),
    ctx,
  };
  const response = await route(request, site, target.path);
  return withoutBodyForHead(request, response);
}

async function route(request: Request, site: Site, path: string): Promise<Response> {
  if (path === "") {
    return redirect(`${site.base}/`);
  }
  const firstSegment = path.split("/", 2)[1];
  if (firstSegment === SNAPSHOT_SEGMENT) {
    return serveSnapshot(request, site, path);
  }
  if (firstSegment === HELPER_SEGMENT) {
    return serveHelper(request, site, path);
  }
  return servePage(request, site, path);
}

// -- normal URLs ------------------------------------------------------------

/** What a normal URL asks for, once decoded and normalized. */
interface PageRequest {
  /** Files to try, in order, before `404.html`. */
  candidates: string[];
  /** The file a request without a trailing slash would redirect to (`deck/index.html` for `/deck`). */
  redirectFrom?: { index: string; location: string };
}

/**
 * `/` → `index.html`; `/deck/` → `deck/index.html`; `/deck` → `deck`, or a
 * redirect to `/deck/` when only `deck/index.html` exists. Undefined for a
 * path that does not normalize or is reserved.
 */
function pageRequest(site: Site, encodedPath: string, search: string): PageRequest | undefined {
  const inner = encodedPath.slice(1);
  if (inner === "") {
    return { candidates: ["index.html"] };
  }
  const isDirectory = inner.endsWith("/");
  const path = decodePath(isDirectory ? inner.slice(0, -1) : inner);
  if (path === undefined || isReservedPath(path)) {
    return undefined;
  }
  const index = `${path}/index.html`;
  if (isDirectory) {
    return { candidates: [index] };
  }
  return {
    candidates: [path, index],
    redirectFrom: { index, location: `${site.base}/${encodePath(path)}/${search}` },
  };
}

async function servePage(request: Request, site: Site, encodedPath: string): Promise<Response> {
  const url = new URL(request.url);
  const page = pageRequest(site, encodedPath, url.search);
  if (page === undefined) {
    return plainStatus(404, "Not Found");
  }
  const key = cacheKey(site.namespace, site.base, "page", encodedPath);
  const cached = await siteCache().match(key);
  if (cached !== undefined) {
    return conditional(request, cached);
  }

  const current = await site.stub.siteFile(site.namespace, [...page.candidates, NOT_FOUND_PAGE]);
  if (current === null) {
    // The namespace was never created.
    return plainStatus(404, "Not Found");
  }
  const file = current.file;
  if (file === undefined) {
    return plainStatus(404, "Not Found");
  }
  if (page.redirectFrom !== undefined && file.path === page.redirectFrom.index) {
    return redirect(page.redirectFrom.location);
  }
  const found = page.candidates.includes(file.path);
  const response = await currentFileResponse(site, current, file, encodedPath, found ? 200 : 404);
  if (response.status === 200) {
    site.ctx.waitUntil(siteCache().put(key, response.clone()));
  }
  return conditional(request, response);
}

/** The response for the current content of a file (or of `404.html`, with status 404). */
async function currentFileResponse(
  site: Site,
  current: CurrentSiteFile,
  file: SiteFile,
  documentPath: string,
  status: number,
): Promise<Response> {
  const headers = siteHeaders(contentTypeFor(file.path), SHORT_CACHE);
  const { epoch, head_seq: headSeq } = current;
  let body = file.content;
  let tag: string;

  if (isHtml(file.path)) {
    body = await renderPage(site, current, file, documentPath);
    tag = etag({ epoch, seq: headSeq, contentHash: file.content_hash, rewritten: true });
  } else if (isCss(file.path)) {
    // Root-absolute URLs point into the head snapshot, so the bytes depend on the head.
    body = rewriteCss(file.content, { base: site.base, epoch, seq: headSeq });
    tag = etag({ epoch, seq: headSeq, contentHash: file.content_hash, rewritten: true });
  } else {
    tag = etag({ epoch, seq: file.seq, contentHash: file.content_hash, rewritten: false });
  }
  if (status === 200) {
    headers.set("ETag", tag);
  }
  return new Response(body, { status, headers });
}

/** Rewrites a page's asset links to snapshot URLs (src/site/html.ts). */
async function renderPage(site: Site, current: CurrentSiteFile, file: SiteFile, documentPath: string): Promise<string> {
  const scan = await scanHtml(file.content, documentPath);
  let assetSeqs: Record<string, number> = {};
  if (scan.assetPaths.length > 0) {
    const lookup = await site.stub.siteAssetSeqs(site.namespace, current.epoch, current.head_seq, scan.assetPaths);
    // "gone" means the epoch changed between the two calls (a restore): the
    // page is then served with its links as written rather than failing.
    if (lookup.status === "ok") {
      assetSeqs = lookup.seqs;
    }
  }
  return rewriteHtml(file.content, {
    documentPath,
    base: site.base,
    epoch: current.epoch,
    headSeq: current.head_seq,
    assetSeqs,
    scan,
  });
}

// -- snapshots --------------------------------------------------------------

async function serveSnapshot(request: Request, site: Site, encodedPath: string): Promise<Response> {
  const match = SNAPSHOT_ROUTE.exec(encodedPath);
  const path = match === null ? undefined : decodePath(match[3]);
  if (match === null || path === undefined || isReservedPath(path)) {
    return plainStatus(404, "Not Found");
  }
  const epoch = Number(match[1]);
  const seq = Number(match[2]);

  const key = cacheKey(site.namespace, site.base, "_s", `/${epoch}-${seq}/${encodePath(path)}`);
  const cached = await siteCache().match(key);
  if (cached !== undefined) {
    return conditional(request, cached);
  }

  const snapshot = await site.stub.siteSnapshot(site.namespace, epoch, seq, path);
  if (snapshot.status === "expired") {
    return plainStatus(410, "Gone: this snapshot is below the history floor; reload the page");
  }
  if (snapshot.status !== "ok") {
    return plainStatus(404, "Not Found");
  }
  const css = isCss(path);
  const body = css ? rewriteCss(snapshot.content, { base: site.base, epoch, seq }) : snapshot.content;
  const headers = siteHeaders(contentTypeFor(path), IMMUTABLE_CACHE);
  headers.set("ETag", etag({ epoch, seq, contentHash: snapshot.content_hash, rewritten: css }));
  const response = new Response(body, { status: 200, headers });
  site.ctx.waitUntil(siteCache().put(key, response.clone()));
  return conditional(request, response);
}

// -- helpers ----------------------------------------------------------------

/** `<base>/_follia/...`: the helper scripts and the live-page socket. */
function serveHelper(request: Request, site: Site, path: string): Promise<Response> | Response {
  switch (path) {
    case `/${HELPER_SEGMENT}/follia.js`:
      return helperScript(FOLLIA_JS);
    case `/${HELPER_SEGMENT}/live.js`:
      return helperScript(LIVE_JS);
    case `/${HELPER_SEGMENT}/live`:
      return openLiveSocket(request, site);
    default:
      return plainStatus(404, "Not Found");
  }
}

function helperScript(source: string): Response {
  return new Response(source, { headers: siteHeaders("text/javascript; charset=utf-8", HELPER_CACHE) });
}

/**
 * Hands a live page's WebSocket upgrade to the namespace. Public: no token
 * is read. The Durable Object gets a fresh request with only the upgrade
 * and the namespace name, so nothing the client sent reaches it.
 */
function openLiveSocket(request: Request, site: Site): Promise<Response> | Response {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return plainStatus(426, "Upgrade Required: this URL is a WebSocket");
  }
  const headers = new Headers({ Upgrade: "websocket", [NAMESPACE_HEADER]: site.namespace });
  return site.stub.fetch(new Request(`https://namespace.internal${SITE_LIVE_ROUTE}`, { headers }));
}

/** A 304 when the client's `If-None-Match` matches the response's ETag. */
function conditional(request: Request, response: Response): Response {
  if (response.status === 200 && matchesIfNoneMatch(request, response.headers.get("ETag"))) {
    return notModified(response);
  }
  return response;
}

function withoutBodyForHead(request: Request, response: Response): Response {
  if (request.method !== "HEAD" || response.body === null) {
    return response;
  }
  return new Response(null, { status: response.status, headers: response.headers });
}

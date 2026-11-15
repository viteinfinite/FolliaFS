// HTTP details of site responses: cache headers, ETags, conditional
// requests, and Workers Cache keys (spec "Web serving" → cache layer, pages,
// immutable snapshots).

import { REWRITER_VERSION } from "./urls";

/** Pages and other files at their normal URL: live within 3 s plus the stale window. */
export const SHORT_CACHE = "public, max-age=3, stale-while-revalidate=10";
/** `/_s/<epoch>-<seq>/...`: the content of a snapshot never changes. */
export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
/** The `follia.js` helper changes only with a Worker deploy. */
export const HELPER_CACHE = "public, max-age=300";
export const NO_STORE = "no-store";

/**
 * Synthetic origin of Workers Cache keys. Keys never include the Worker
 * version, so a deploy does not empty the cache; they include the rewriter
 * version instead, which is what decides the bytes of a rewritten response.
 */
const CACHE_ORIGIN = "https://cache.follia.internal";

/** Short form of a content hash for ETags (64 bits of SHA-256). */
function shortHash(hash: string): string {
  return hash.slice(0, 16);
}

/** A strong ETag from its parts, e.g. `"1-42-9f86d081884c7d65-r1"`. */
export function etag(parts: { epoch: number; seq: number; contentHash: string; rewritten: boolean }): string {
  const rewriter = parts.rewritten ? `-r${REWRITER_VERSION}` : "";
  return `"${parts.epoch}-${parts.seq}-${shortHash(parts.contentHash)}${rewriter}"`;
}

/** True when `If-None-Match` lists this ETag (weak comparison, as for GET) or is `*`. */
export function matchesIfNoneMatch(request: Request, tag: string | null): boolean {
  const header = request.headers.get("If-None-Match");
  if (header === null || tag === null) {
    return false;
  }
  const wanted = stripWeak(tag);
  return header.split(",").some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === "*" || stripWeak(trimmed) === wanted;
  });
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

/** The 304 for a response whose ETag the client already has. */
export function notModified(response: Response): Response {
  const headers = new Headers();
  for (const name of ["ETag", "Cache-Control", "Content-Type", "X-Content-Type-Options"]) {
    const value = response.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  return new Response(null, { status: 304, headers });
}

/** Base headers of every site response. */
export function siteHeaders(contentType: string, cacheControl: string): Headers {
  return new Headers({
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  });
}

/** A plain-text error or 404, never cached. */
export function plainStatus(status: number, text: string): Response {
  return new Response(`${text}\n`, { status, headers: siteHeaders("text/plain; charset=utf-8", NO_STORE) });
}

/** A permanent redirect within the site. */
export function redirect(location: string): Response {
  const headers = siteHeaders("text/plain; charset=utf-8", SHORT_CACHE);
  headers.set("Location", location);
  return new Response(null, { status: 301, headers });
}

/**
 * The cache key of a site response. `base` is part of the key because the
 * rewritten bytes differ between host mode and path mode.
 * `kind` is "page" for normal URLs and "_s" for snapshots.
 */
export function cacheKey(namespace: string, base: string, kind: "page" | "_s", encodedPath: string): Request {
  const mode = base === "" ? "host" : "path";
  return new Request(`${CACHE_ORIGIN}/${namespace}/${mode}/${kind}${encodedPath}?r=${REWRITER_VERSION}`);
}

/** The Workers Cache (`caches.default`). */
export function siteCache(): Cache {
  return caches.default;
}

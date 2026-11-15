// URLs the site Worker reads in pages and stylesheets, and the snapshot URLs
// it writes (spec "Web serving" → snapshot links, rewriter contract).
//
// Every URL the Worker generates starts with the "site base": "" in host
// mode (`demo.example.com/deck/`), `/site/<ns>` in path mode
// (`localhost:8787/site/demo/deck/`).

import { normalizePath } from "../core";

/**
 * Version of the HTML and CSS rewriting rules. It is part of every ETag and
 * cache key whose content the rewriter produced, so bump it whenever the
 * rewritten output changes for the same input.
 */
export const REWRITER_VERSION = 1;

/** Paths the Worker answers itself, never looked up as namespace files. */
export const SNAPSHOT_SEGMENT = "_s";
export const HELPER_SEGMENT = "_follia";

/** A same-site URL that points at a namespace path. */
export interface SitePath {
  /** Normalized namespace path, e.g. `deck/style.css`. */
  path: string;
  /** Query and fragment of the original URL, kept as is (`?v=2#top`). */
  suffix: string;
}

/** Any URL with a scheme (`https:`, `data:`, `blob:`, `mailto:`, `javascript:` ...). */
const HAS_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** A placeholder origin for resolving relative URLs; never sent anywhere. */
const RESOLVE_ORIGIN = "https://site.invalid";

/**
 * Resolves a URL found in a document against the document's site path
 * (`/deck/`, `/deck/index.html`), or returns undefined when the URL is not a
 * same-site file URL and must be left alone: external (`https:`, `//host`),
 * `data:`, `blob:`, fragment-only (`#top`), query-only, a directory, or a
 * path that does not normalize.
 */
export function resolveSitePath(value: string, documentPath: string): SitePath | undefined {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("?")) {
    return undefined;
  }
  if (trimmed.startsWith("//") || HAS_SCHEME.test(trimmed)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(trimmed, RESOLVE_ORIGIN + documentPath);
  } catch {
    return undefined;
  }
  if (url.origin !== RESOLVE_ORIGIN || url.pathname.endsWith("/")) {
    return undefined;
  }
  const path = decodePath(url.pathname.slice(1));
  if (path === undefined) {
    return undefined;
  }
  return { path, suffix: url.search + url.hash };
}

/** Percent-decodes then normalizes a URL path (without its leading "/"); undefined when invalid. */
export function decodePath(encoded: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
  const result = normalizePath(decoded);
  return "ok" in result ? result.ok : undefined;
}

/** True for paths the Worker serves itself (`_s/...`, `_follia/...`). */
export function isWorkerPath(path: string): boolean {
  const first = path.split("/", 1)[0];
  return first === SNAPSHOT_SEGMENT || first === HELPER_SEGMENT;
}

/** Encodes a normalized path for use in a URL, segment by segment. */
export function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** `<base>/_s/<epoch>-<seq>/` */
export function snapshotRoot(base: string, epoch: number, seq: number): string {
  return `${base}/${SNAPSHOT_SEGMENT}/${epoch}-${seq}/`;
}

/** `<base>/_s/<epoch>-<seq>/<path><suffix>` */
export function snapshotUrl(base: string, epoch: number, seq: number, target: SitePath): string {
  return snapshotRoot(base, epoch, seq) + encodePath(target.path) + target.suffix;
}

/** `<base>/<path><suffix>`, for Worker paths: only differs from the input in path mode. */
export function basedUrl(base: string, target: SitePath): string {
  return `${base}/${encodePath(target.path)}${target.suffix}`;
}

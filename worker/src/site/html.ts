// HTML rewriting with HTMLRewriter (spec "Web serving" → rewriter contract).
//
// A page is rewritten in two passes over its text:
//   1. `scanHtml` collects every same-site asset path the page references,
//      and whether it has a `<head>` and its own import map;
//   2. the caller asks the Durable Object, in one batched call, for the seq
//      that last changed each of those paths at the page's head seq;
//   3. `rewriteHtml` rewrites each asset URL to `/_s/<epoch>-<assetSeq>/…`
//      and injects the `follia-seq` meta tag and the import map.
// Two passes keep an uncached page at two Durable Object calls (the page,
// then the asset seqs) instead of one call per asset.
//
// Rewritten: `src`, `srcset` and `imagesrcset` (per candidate), `link[href]`
// for stylesheets, preloads, modulepreloads and icons, `poster`,
// `object[data]`, and SVG `href` / `xlink:href` on `use` and `image`.
// Never rewritten: `a[href]`, `form[action]`, `link[rel=canonical]` and other
// navigation links, and `iframe[src]` (a page, not an asset: snapshot HTML
// is served unrewritten, so a framed page should stay at its live URL).
// Skipped values: external, `data:`, `blob:`, `#…`, any other scheme, and
// paths that are not live at the page's seq (left exactly as written).

import { basedUrl, HELPER_SEGMENT, isWorkerPath, resolveSitePath, SNAPSHOT_SEGMENT, snapshotRoot, snapshotUrl } from "./urls";

/** An attribute holding one URL, or a `srcset`-style candidate list. */
interface UrlAttribute {
  name: string;
  kind: "url" | "srcset";
}

/** `link` relations whose `href` is a subresource of the page. */
const ASSET_LINK_RELS = new Set(["stylesheet", "preload", "modulepreload", "icon", "apple-touch-icon"]);

/** The URL attributes of an element that the rewriter handles. */
function urlAttributesOf(element: Element): UrlAttribute[] {
  switch (element.tagName) {
    case "img":
    case "source":
      return [
        { name: "src", kind: "url" },
        { name: "srcset", kind: "srcset" },
      ];
    case "script":
    case "audio":
    case "track":
    case "embed":
      return [{ name: "src", kind: "url" }];
    case "video":
      return [
        { name: "src", kind: "url" },
        { name: "poster", kind: "url" },
      ];
    case "input":
      return element.getAttribute("type")?.trim().toLowerCase() === "image" ? [{ name: "src", kind: "url" }] : [];
    case "link":
      return linkAttributes(element);
    case "object":
      return [{ name: "data", kind: "url" }];
    case "use":
    case "image":
      return [
        { name: "href", kind: "url" },
        { name: "xlink:href", kind: "url" },
      ];
    default:
      return [];
  }
}

function linkAttributes(element: Element): UrlAttribute[] {
  const rels = (element.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
  if (!rels.some((rel) => ASSET_LINK_RELS.has(rel))) {
    return [];
  }
  return [
    { name: "href", kind: "url" },
    { name: "imagesrcset", kind: "srcset" },
  ];
}

/** One `srcset` candidate: a URL and its optional descriptor (`2x`, `640w`). */
interface SrcsetCandidate {
  url: string;
  descriptor: string;
}

/**
 * Splits a `srcset` value into candidates, following the shape of the HTML
 * parsing rules: a URL runs to the next whitespace (a trailing comma ends
 * the candidate), then a descriptor runs to the next comma outside
 * parentheses. URLs may contain commas (`a,b.png 1x`).
 */
export function parseSrcset(value: string): SrcsetCandidate[] {
  const candidates: SrcsetCandidate[] = [];
  let position = 0;
  while (position < value.length) {
    while (position < value.length && /[\s,]/.test(value[position])) {
      position++;
    }
    if (position >= value.length) {
      break;
    }
    let urlEnd = position;
    while (urlEnd < value.length && !/\s/.test(value[urlEnd])) {
      urlEnd++;
    }
    const url = value.slice(position, urlEnd);
    position = urlEnd;
    if (url.endsWith(",")) {
      candidates.push({ url: url.replace(/,+$/, ""), descriptor: "" });
      continue;
    }
    let depth = 0;
    let descriptorEnd = position;
    while (descriptorEnd < value.length && (value[descriptorEnd] !== "," || depth > 0)) {
      if (value[descriptorEnd] === "(") {
        depth++;
      } else if (value[descriptorEnd] === ")") {
        depth = Math.max(0, depth - 1);
      }
      descriptorEnd++;
    }
    candidates.push({ url, descriptor: value.slice(position, descriptorEnd).trim() });
    position = descriptorEnd + 1;
  }
  return candidates;
}

function serializeSrcset(candidates: SrcsetCandidate[]): string {
  return candidates
    .map((candidate) => (candidate.descriptor === "" ? candidate.url : `${candidate.url} ${candidate.descriptor}`))
    .join(", ");
}

/** The URLs one attribute value holds. */
function urlsIn(value: string, kind: UrlAttribute["kind"]): string[] {
  return kind === "url" ? [value] : parseSrcset(value).map((candidate) => candidate.url);
}

/** Applies `rewrite` to each URL of an attribute value; undefined when nothing changed. */
function rewriteValue(
  value: string,
  kind: UrlAttribute["kind"],
  rewrite: (url: string) => string | undefined,
): string | undefined {
  if (kind === "url") {
    return rewrite(value);
  }
  const candidates = parseSrcset(value);
  let changed = false;
  for (const candidate of candidates) {
    const rewritten = rewrite(candidate.url);
    if (rewritten !== undefined) {
      candidate.url = rewritten;
      changed = true;
    }
  }
  return changed ? serializeSrcset(candidates) : undefined;
}

// -- pass 1 -----------------------------------------------------------------

/** What the first pass learns about a page. */
export interface HtmlScan {
  /** Same-site namespace paths referenced by rewritable attributes. */
  assetPaths: string[];
  hasHead: boolean;
  /** The page has its own `<script type="importmap">`: Follia's is not injected. */
  hasImportMap: boolean;
}

export async function scanHtml(html: string, documentPath: string): Promise<HtmlScan> {
  const assetPaths = new Set<string>();
  const scan = { hasHead: false, hasImportMap: false };
  const rewriter = new HTMLRewriter()
    .on("head", {
      element() {
        scan.hasHead = true;
      },
    })
    .on("script", {
      element(element) {
        if (element.getAttribute("type")?.trim().toLowerCase() === "importmap") {
          scan.hasImportMap = true;
        }
      },
    })
    .on("*", {
      element(element) {
        for (const attribute of urlAttributesOf(element)) {
          const value = element.getAttribute(attribute.name);
          if (value === null) {
            continue;
          }
          for (const url of urlsIn(value, attribute.kind)) {
            const target = resolveSitePath(url, documentPath);
            if (target !== undefined && !isWorkerPath(target.path)) {
              assetPaths.add(target.path);
            }
          }
        }
      },
    });
  await rewriter.transform(new Response(html)).arrayBuffer();
  return { assetPaths: [...assetPaths], ...scan };
}

// -- pass 2 -----------------------------------------------------------------

export interface PageContext {
  /** The page's site path, as requested (`/deck/`), to resolve relative URLs. */
  documentPath: string;
  base: string;
  epoch: number;
  headSeq: number;
  /** Seq that last changed each live asset path at `headSeq`. */
  assetSeqs: Record<string, number>;
  scan: HtmlScan;
}

export async function rewriteHtml(html: string, page: PageContext): Promise<string> {
  const rewriteUrl = (url: string) => rewriteAssetUrl(url, page);
  const injection = injectedMarkup(page);
  let injected = false;
  const inject = (element: Element, where: "prepend" | "before") => {
    if (injected) {
      return;
    }
    injected = true;
    if (where === "prepend") {
      element.prepend(injection, { html: true });
    } else {
      element.before(injection, { html: true });
    }
  };

  const rewriter = new HTMLRewriter();
  if (page.scan.hasHead) {
    rewriter.on("head", { element: (element) => inject(element, "prepend") });
  }
  rewriter.on("*", {
    element(element) {
      // Without a <head>, the markup goes before the first element.
      if (!page.scan.hasHead) {
        inject(element, "before");
      }
      for (const attribute of urlAttributesOf(element)) {
        const value = element.getAttribute(attribute.name);
        if (value === null) {
          continue;
        }
        const rewritten = rewriteValue(value, attribute.kind, rewriteUrl);
        if (rewritten !== undefined) {
          element.setAttribute(attribute.name, rewritten);
        }
      }
    },
  });
  return rewriter.transform(new Response(html)).text();
}

/** The new URL for one attribute URL, or undefined to leave it as written. */
function rewriteAssetUrl(url: string, page: PageContext): string | undefined {
  const target = resolveSitePath(url, page.documentPath);
  if (target === undefined) {
    return undefined;
  }
  if (isWorkerPath(target.path)) {
    // `/_follia/follia.js` and existing snapshot URLs: only the base changes.
    return page.base === "" ? undefined : basedUrl(page.base, target);
  }
  const assetSeq = page.assetSeqs[target.path];
  if (assetSeq === undefined) {
    return undefined;
  }
  return snapshotUrl(page.base, page.epoch, assetSeq, target);
}

/** The `follia-seq` meta tag, then the import map unless the page has its own. */
function injectedMarkup(page: PageContext): string {
  const meta = `<meta name="follia-seq" content="${page.epoch}-${page.headSeq}">`;
  if (page.scan.hasImportMap) {
    return meta;
  }
  const json = JSON.stringify({ imports: importMap(page) }).replaceAll("<", "\\u003c");
  return `${meta}<script type="importmap">${json}</script>`;
}

/**
 * Root-absolute module specifiers (`import "/lib/x.js"`) load from the
 * page's snapshot. Import map prefixes match resolved URLs, so the longer
 * `<base>/_s/` and `<base>/_follia/` entries map those URLs to themselves:
 * without them, a relative import inside `/_s/1-4/app.js` would be mapped
 * a second time. In path mode, URLs resolved under `<base>/` (relative
 * imports in inline modules) map into the snapshot too.
 */
function importMap(page: PageContext): Record<string, string> {
  const root = snapshotRoot(page.base, page.epoch, page.headSeq);
  const imports: Record<string, string> = { "/": root };
  if (page.base !== "") {
    imports[`${page.base}/`] = root;
  }
  imports[`${page.base}/${SNAPSHOT_SEGMENT}/`] = `${page.base}/${SNAPSHOT_SEGMENT}/`;
  imports[`${page.base}/${HELPER_SEGMENT}/`] = `${page.base}/${HELPER_SEGMENT}/`;
  return imports;
}

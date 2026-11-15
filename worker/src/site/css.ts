// CSS rewriting (spec "Web serving" → rewriter contract): root-absolute
// `url(/…)` and `@import "/…"` point into the stylesheet's own snapshot, so
// a stylesheet and what it loads come from one commit.
//
// Relative URLs are left alone: served from `/_s/<epoch>-<seq>/style.css`,
// `url(img/a.svg)` already resolves inside the same snapshot. Plain string
// scanning, not a CSS parser: a `url(/…)` inside a comment is rewritten too,
// which is harmless.

import { basedUrl, isWorkerPath, resolveSitePath, snapshotUrl } from "./urls";

/** `url(...)` with a double-quoted, single-quoted or unquoted value. */
const URL_FUNCTION = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^"'()\s]*))\s*\)/gi;

/** `@import "..."` or `@import '...'` (the `@import url(...)` form is a URL function). */
const IMPORT_STRING = /@import\s+(?:"([^"]*)"|'([^']*)')/gi;

/** Where the root-absolute URLs of one stylesheet point. */
export interface CssTarget {
  base: string;
  epoch: number;
  /** The snapshot the stylesheet belongs to. */
  seq: number;
}

export function rewriteCss(css: string, target: CssTarget): string {
  const withUrls = css.replace(URL_FUNCTION, (match: string, double?: string, single?: string, bare?: string) => {
    const value = double ?? single ?? bare ?? "";
    const rewritten = rewriteRootAbsolute(value, target);
    return rewritten === undefined ? match : `url("${rewritten}")`;
  });
  return withUrls.replace(IMPORT_STRING, (match: string, double?: string, single?: string) => {
    const value = double ?? single ?? "";
    const rewritten = rewriteRootAbsolute(value, target);
    return rewritten === undefined ? match : `@import "${rewritten}"`;
  });
}

/** The snapshot URL for a root-absolute same-site URL, or undefined to leave it unchanged. */
function rewriteRootAbsolute(value: string, target: CssTarget): string | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return undefined;
  }
  const sitePath = resolveSitePath(trimmed, "/");
  if (sitePath === undefined) {
    return undefined;
  }
  if (isWorkerPath(sitePath.path)) {
    return basedUrl(target.base, sitePath);
  }
  return snapshotUrl(target.base, target.epoch, target.seq, sitePath);
}

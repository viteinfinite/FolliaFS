// Content types for site responses, from the file extension (spec "Web
// serving"). Files are UTF-8 text only (spec "Concepts and data model"), so
// every type carries `charset=utf-8` and binary formats (PNG, fonts, ...)
// are not listed: they live in object storage, not in a namespace.

const DEFAULT_TYPE = "text/plain; charset=utf-8";

const TYPES_BY_EXTENSION: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  svg: "image/svg+xml; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
};

/** The extension of the last path segment, lowercased; "" when there is none. */
function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function contentTypeFor(path: string): string {
  return TYPES_BY_EXTENSION[extensionOf(path)] ?? DEFAULT_TYPE;
}

export function isHtml(path: string): boolean {
  const extension = extensionOf(path);
  return extension === "html" || extension === "htm";
}

export function isCss(path: string): boolean {
  return extensionOf(path) === "css";
}

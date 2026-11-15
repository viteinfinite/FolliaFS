// Which requests are site requests, and for which namespace (spec "Web
// serving"). Sites are public and read-only: no token, no write path.
//
// - Host mode (primary): every path on `<ns>.<SITE_DOMAIN>` (for example
//   `demo.localhost:8787` in development). Site base "".
// - Path mode (development convenience, for browsers that do not resolve
//   `*.localhost`): `/site/<ns>/...` on any other host. Site base
//   `/site/<ns>`. The Worker prefixes the base onto every URL it generates,
//   but root-absolute navigation links (`<a href="/x">`) are never rewritten
//   (rewriter contract), so they leave the site in path mode.

import { isNamespaceName } from "../namespace-name";

export interface SiteTarget {
  /** Undefined when the host or path names an invalid namespace: always 404. */
  namespace: string | undefined;
  /** "" in host mode, `/site/<ns>` in path mode. */
  base: string;
  /**
   * The path inside the site, still percent-encoded as requested: "/" for
   * the root, "" for the bare `/site/<ns>` (redirected to `/site/<ns>/`).
   */
  path: string;
}

const PATH_MODE = /^\/site\/([^/]*)(\/.*)?$/;

/** The site a request is for, or undefined when it goes to the API routes. */
export function siteTarget(url: URL, siteDomain: string): SiteTarget | undefined {
  const suffix = `.${siteDomain}`;
  if (siteDomain !== "" && url.hostname.endsWith(suffix)) {
    const label = url.hostname.slice(0, -suffix.length);
    return { namespace: isNamespaceName(label) ? label : undefined, base: "", path: url.pathname };
  }

  const match = PATH_MODE.exec(url.pathname);
  if (match === null) {
    return undefined;
  }
  const name = match[1];
  const valid = isNamespaceName(name);
  return {
    namespace: valid ? name : undefined,
    base: valid ? `/site/${name}` : "",
    path: match[2] ?? "",
  };
}

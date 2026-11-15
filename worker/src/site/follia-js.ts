// The `follia.fetch()` helper (spec "Web serving" → JavaScript fetches),
// served at `<base>/_follia/follia.js`. Pages opt in with a classic script:
//
//   <script src="/_follia/follia.js"></script>
//
// It reads the `follia-seq` meta tag the Worker injects into every page and
// exposes:
//   - `follia.seq`: "<epoch>-<seq>" of the page, or null outside a Follia page;
//   - `follia.url(path)`: the snapshot URL of a root-absolute path at that seq;
//   - `follia.fetch(path, init)`: fetches that URL; on 410 (the snapshot fell
//     below the history floor) it reloads the page, which gets a fresh seq.
// The site base is taken from the script's own URL, so the same file works
// in host mode and in path mode.

export const FOLLIA_JS = `(function () {
  "use strict";
  var SUFFIX = "/_follia/follia.js";
  var script = document.currentScript;
  var scriptPath = script ? new URL(script.src, location.href).pathname : SUFFIX;
  var base = scriptPath.slice(0, scriptPath.length - SUFFIX.length);
  var meta = document.querySelector('meta[name="follia-seq"]');
  var seq = meta ? meta.getAttribute("content") : null;

  // Only root-absolute paths ("/data/prices.json") have a snapshot URL.
  function url(path) {
    if (seq === null || typeof path !== "string" || path.charAt(0) !== "/" || path.charAt(1) === "/") {
      return path;
    }
    return base + "/_s/" + seq + path;
  }

  function folliaFetch(path, init) {
    return fetch(url(path), init).then(function (response) {
      if (response.status === 410) {
        location.reload();
      }
      return response;
    });
  }

  window.follia = { seq: seq, url: url, fetch: folliaFetch };
})();
`;

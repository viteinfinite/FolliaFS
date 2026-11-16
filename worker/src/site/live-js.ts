// The live-page script (spec "Web serving" → live pages), served at
// `<base>/_follia/live.js`. A page opts in with a classic script:
//
//   <script src="/_follia/live.js"></script>
//   <script src="/_follia/live.js" data-watch="data/prices.json"></script>
//   <script src="/_follia/live.js" data-watch="*"></script>
//
// It watches the page itself, every asset the page loads from a snapshot
// URL (`/_s/<epoch>-<seq>/<path>`), and the extra paths in `data-watch`
// ("*" for any commit), over a public WebSocket to `<base>/_follia/live`
// (src/site/live.ts). When one of them changes it reloads, but only once
// the page URL serves the new commit: pages are cached for a few seconds
// (src/site/http.ts), so it first polls the page's ETag (which carries the
// head seq it was rendered at) with HEAD requests, then reloads, so the
// reload gets the new snapshot. Reloads are spread over half a second so
// many open pages do not arrive at once. The socket reconnects with
// backoff; a page from another epoch reloads.

export const LIVE_JS = `(function () {
  "use strict";
  var SUFFIX = "/_follia/live.js";
  var script = document.currentScript;
  if (!script || !("WebSocket" in window)) {
    return;
  }
  var scriptPath = new URL(script.src, location.href).pathname;
  var base = scriptPath.slice(0, scriptPath.length - SUFFIX.length);
  var meta = document.querySelector('meta[name="follia-seq"]');
  var position = meta ? /^(\\d+)-(\\d+)$/.exec(meta.getAttribute("content") || "") : null;
  if (!position) {
    return;
  }
  var epoch = Number(position[1]);
  var seq = Number(position[2]);
  var MAX_WATCHED = 64;
  var reloading = false;
  var retryMs = 1000;

  function decode(path) {
    try {
      return decodeURIComponent(path);
    } catch (error) {
      return null;
    }
  }

  // The files the server may serve for this URL (the same candidates it tries).
  function pagePaths() {
    var path = location.pathname.slice(base.length).replace(/^\\//, "");
    var decoded = decode(path);
    if (decoded === null) {
      return [];
    }
    if (decoded === "" || decoded.charAt(decoded.length - 1) === "/") {
      return [decoded + "index.html"];
    }
    return [decoded, decoded + "/index.html"];
  }

  function assetPaths() {
    var found = [];
    var pattern = /\\/_s\\/\\d+-\\d+\\/([^?#\\s,"']+)/g;
    var elements = document.querySelectorAll("[src], [href], [srcset], [imagesrcset], [poster], [data]");
    for (var i = 0; i < elements.length; i++) {
      var element = elements[i];
      var names = ["src", "href", "srcset", "imagesrcset", "poster", "data"];
      for (var j = 0; j < names.length; j++) {
        var value = element.getAttribute(names[j]);
        var match;
        while (value && (match = pattern.exec(value)) !== null) {
          var path = decode(match[1]);
          if (path !== null) {
            found.push(path);
          }
        }
      }
    }
    return found;
  }

  function watchFrame() {
    var extra = (script.getAttribute("data-watch") || "").split(/\\s+/).filter(Boolean);
    var all = extra.indexOf("*") >= 0;
    var paths = pagePaths().concat(assetPaths(), extra.filter(function (path) { return path !== "*"; }));
    var unique = paths.filter(function (path, index) { return paths.indexOf(path) === index; });
    return JSON.stringify({ op: "watch", epoch: epoch, seq: seq, paths: unique.slice(0, MAX_WATCHED), all: all });
  }

  // The head seq the page URL is rendered at, from its ETag ("<epoch>-<seq>-<hash>-r<n>").
  function servedSeq() {
    return fetch(location.href, { method: "HEAD", cache: "no-store" }).then(function (response) {
      var tag = /^(?:W\\/)?"(\\d+)-(\\d+)-/.exec(response.headers.get("ETag") || "");
      return tag && Number(tag[1]) === epoch ? Number(tag[2]) : Infinity;
    });
  }

  function reloadWhenServed(target, tries) {
    servedSeq().then(function (served) {
      if (served >= target || tries <= 0) {
        location.reload();
      } else {
        setTimeout(function () { reloadWhenServed(target, tries - 1); }, 1000);
      }
    }, function () {
      location.reload();
    });
  }

  function reload(target) {
    if (reloading) {
      return;
    }
    reloading = true;
    setTimeout(function () { reloadWhenServed(target, 15); }, Math.random() * 500);
  }

  function connect() {
    var scheme = location.protocol === "https:" ? "wss:" : "ws:";
    var socket = new WebSocket(scheme + "//" + location.host + base + "/_follia/live");
    var heartbeat;
    socket.onopen = function () {
      retryMs = 1000;
      socket.send(watchFrame());
      heartbeat = setInterval(function () { socket.send('{"op":"ping"}'); }, 50000);
    };
    socket.onmessage = function (event) {
      var frame;
      try {
        frame = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      if (frame.op === "changed" && typeof frame.seq === "number") {
        reload(frame.epoch === epoch ? frame.seq : 0);
      } else if (frame.op === "epoch_changed") {
        reload(0);
      }
    };
    socket.onclose = function () {
      clearInterval(heartbeat);
      if (!reloading) {
        setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 30000);
      }
    };
  }

  connect();
})();
`;

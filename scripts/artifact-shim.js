/* Fetch shim for the static Claude artifact copy of the dashboard.
 * Inlined into index.html by scripts/export-artifact.js, ahead of every page
 * script. It answers fetch("/api/...") from the JSON files exported beside the
 * page; actions that need a live server answer 501 in the server's own
 * read-only-host shape, so the page explains them instead of failing. */
(function () {
  "use strict";
  var M = __MANIFEST__;
  var realFetch = window.fetch.bind(window);
  var READ_ONLY_REASON =
    "This is the read-only Claude artifact copy of the dashboard. Live sweeps, AI probes, " +
    "webhooks, digests and sign-in need the server, which no longer runs on a public host. " +
    "The data here is rebuilt from GitHub after each daily sweep.";

  function reply(status, obj) {
    return new Response(JSON.stringify(obj), { status: status, headers: { "Content-Type": "application/json" } });
  }
  // A response whose json() hands back an already-parsed object: /api/data is
  // ~45 MB, so it is not stringified again only to be parsed by the page.
  function replyObject(obj) {
    return {
      ok: true, status: 200, statusText: "OK",
      headers: new Headers({ "Content-Type": "application/json" }),
      json: function () { return Promise.resolve(obj); },
      text: function () { return Promise.resolve(JSON.stringify(obj)); },
      clone: function () { return replyObject(obj); },
    };
  }
  function file(path) {
    return realFetch(path).then(function (r) {
      if (!r.ok) throw new Error(path + " answered " + r.status);
      return r.json();
    });
  }

  var dataPromise = null;
  function loadData() {
    if (!dataPromise) {
      dataPromise = Promise.all([file("api/data-core.json")].concat(M.parts.map(function (p) { return file(p.file); })))
        .then(function (all) {
          var d = all[0];
          M.parts.forEach(function (p, i) {
            var b = d.brands && d.brands[p.brand];
            if (b) b.mentions = (b.mentions || []).concat(all[i + 1]);
          });
          return d;
        })
        .catch(function (e) { dataPromise = null; throw e; });
    }
    return dataPromise;
  }

  function nearestWindow(days) {
    var n = parseInt(days, 10) || 7, best = M.windows[0];
    M.windows.forEach(function (w) { if (Math.abs(w - n) < Math.abs(best - n)) best = w; });
    return best;
  }

  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
    var a = document.createElement("a");
    a.href = url;
    var path = url.charAt(0) === "/" ? url.split("?")[0] : a.pathname;
    if (path.indexOf("/api/") !== 0) return realFetch(input, init);
    var query = url.indexOf("?") >= 0 ? url.slice(url.indexOf("?") + 1) : "";
    var q = new URLSearchParams(query);

    if (method !== "GET") {
      return Promise.resolve(reply(501, {
        ok: false, error: "not_available_in_this_deployment", mode: "claude-artifact",
        reason: READ_ONLY_REASON,
        where_to_run: "Run it locally with `npm start` in the GitHub repository.",
      }));
    }
    if (path === "/api/data") {
      return loadData().then(replyObject, function (e) { return reply(500, { error: String(e.message || e) }); });
    }
    if (path === "/api/me") return Promise.resolve(reply(200, { authenticated: true, email: "Read-only artifact copy" }));
    if (path === "/api/webhook") return Promise.resolve(reply(200, { configured: false, enabled: false, reason: READ_ONLY_REASON }));

    var key = path;
    if (path === "/api/opportunities" || path === "/api/recommendations/live") key = path + "?days=" + nearestWindow(q.get("days"));
    else if (path === "/api/ai/citations") {
      key = path + "?brand=" + (q.get("brand") || "document360");
      if (!M.routes[key]) key = path + "?brand=document360";
    }
    var route = M.routes[key];
    if (!route) return Promise.resolve(reply(404, { ok: false, error: "not_exported", reason: path + " is not part of the artifact copy." }));
    return realFetch(route.file).then(function (r) {
      return r.text().then(function (t) {
        return new Response(t, { status: route.status || r.status, headers: { "Content-Type": "application/json" } });
      });
    });
  };

  // Sign-out has nothing to sign out of here.
  var st = document.createElement("style");
  st.textContent = "#logoutBtn{display:none!important}";
  (document.head || document.documentElement).appendChild(st);
})();

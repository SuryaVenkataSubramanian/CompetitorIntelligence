/**
 * Document360 — Competitive Intelligence
 * Zero-dependency static + API server. Run: `npm start`
 *
 * AUTHENTICATED. Four allow-listed accounts (see collectors/lib/auth.js);
 * provision with `npm run auth:init`.
 *
 * Public:      /login, /css/*, /js/login.js, /assets/*, POST /api/login
 * Gated:       everything else, including all data endpoints
 *
 * The gate is DENY-BY-DEFAULT: any path not explicitly public requires a valid
 * session. Adding a new endpoint therefore inherits protection rather than
 * needing to remember to add it.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { load } = require("./collectors/lib/env");
const auth = require("./collectors/lib/auth");
const webhook = require("./collectors/lib/webhook");
const aiProbe = require("./collectors/lib/ai-probe");
const aiHistory = require("./collectors/lib/ai-history");
const aiCitations = require("./collectors/lib/ai-citations");
const mailer = require("./collectors/lib/mailer");
const deployment = require("./collectors/lib/deployment");

load();

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "public");
const DATA = path.join(__dirname, "data");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const COOKIE = "d360_session";

// Serialises prompt probes. SearXNG's upstream engines rate-limit per client, so
// two concurrent probes reliably turn both into failed measurements.
let probeInFlight = false;
// Guards the competitor refresh the same way: two discovery sweeps would race on
// the shared keyword cursor file.
let refreshInFlight = false;
// And the directory audit, which shares the seen-products state file.
let dirAuditInFlight = false;
/* And the live mention sweep. Two concurrent sweeps would double every
 * rate-limited source's request rate — DuckDuckGo tolerates about 8 requests in
 * 2 minutes, so a second concurrent sweep does not halve the time, it turns
 * both into empty results. */
let mentionSweepInFlight = false;

/* ------------------------------------------------------------------ helpers */

function send(res, code, type, body, extraHeaders = {}) {
  res.writeHead(code, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    // Set here rather than in vercel.json: that file must use the
    // filesystem-overriding "routes" field to keep the auth gate in front of
    // public/, and Vercel rejects "routes" combined with "headers". Setting
    // them in the handler also applies them identically when self-hosted.
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
    ...extraHeaders,
  });
  res.end(body);
}

function json(res, code, obj, extraHeaders = {}) {
  send(res, code, MIME[".json"], JSON.stringify(obj), extraHeaders);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function clientIp(req) {
  // Behind no proxy here, so socket address is authoritative. X-Forwarded-For is
  // deliberately NOT trusted: it is attacker-controlled and would let someone
  // sidestep the per-IP login lockout by rotating the header.
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let data = "";
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size > limit) { reject(new Error("body too large")); req.destroy(); return; }
      data += c;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function readData(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA, file), "utf8"));
  } catch (e) {
    return fallback;
  }
}

/** Collector-side store files (health, capabilities) rather than built data. */
function readStore(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "collectors", "store", file), "utf8"));
  } catch (e) {
    return fallback;
  }
}

/* --------------------------------------------------------------- payloads */

/**
 * The competitor list, from both discovery routes.
 *
 * Keyword discovery and the review-directory audit write separate files because
 * they are separate collectors. They are not separate MARKETS, so the dashboard
 * reads one merged list — a product found on G2 whose homepage assesses as a
 * direct competitor is a direct competitor, whichever collector happened to see
 * it first. See lib/competitor-merge.js for the promotion bar.
 */
function mergedCompetitors() {
  const raw = readData("competitors.json", { status: "not_scanned", competitors: [] });
  const dirs = readData("directory-listings.json", { products: [] });
  try {
    const merged = require("./collectors/lib/competitor-merge").merge(raw, dirs);
    return Object.assign({}, raw, merged);
  } catch (e) {
    // A merge failure must not take the whole section down; the keyword-
    // discovered list on its own is still correct, just narrower.
    return Object.assign({}, raw, { merge_error: String(e.message || e) });
  }
}

function buildData() {
  const meta = readData("meta.json", null);
  if (!meta) {
    return {
      error: "no_data",
      message:
        "data/ has not been built yet. Run: npm run collect, then node collectors/build.js",
    };
  }
  return {
    meta,
    brands: readData("brands.json", {}),
    ai: readData("ai.json", { status: "not_measured" }),
    recommendations: readData("recommendations.json", { recommendations: [] }),
    competitors: mergedCompetitors(),
    daily: readData("daily-latest.json", null),
  };
}

/* ------------------------------------------------------------------ routing */

// Paths reachable without a session. Everything else is denied by default.
const PUBLIC_PATHS = new Set(["/login", "/login.html", "/api/login", "/favicon.ico"]);
const PUBLIC_PREFIXES = ["/css/", "/assets/"];
const PUBLIC_FILES = new Set(["/js/login.js"]);

function isPublic(url) {
  if (PUBLIC_PATHS.has(url)) return true;
  if (PUBLIC_FILES.has(url)) return true;
  return PUBLIC_PREFIXES.some(p => url.startsWith(p));
}

/**
 * The whole app as one request handler.
 *
 * Exported so a serverless host can mount it directly (see api/index.js)
 * without a second copy of the routing, the auth gate or the payload builders.
 */
async function handleRequest(req, res) {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
  const cookies = parseCookies(req.headers.cookie);
  const session = auth.sessionFor(cookies[COOKIE]);

  /* ---------------------------------------------------------------- auth */

  if (url === "/api/login" && req.method === "POST") {
    let body = {};
    try { body = JSON.parse(await readBody(req) || "{}"); } catch (e) { /* invalid json */ }
    const r = auth.login(body.email, body.password, clientIp(req));
    if (!r.ok) {
      // A deliberate small delay: it blunts rapid online guessing without
      // affecting a legitimate login.
      await new Promise(x => setTimeout(x, 350));
      return json(res, 401, { ok: false, error: r.error });
    }
    return json(res, 200, { ok: true, email: r.email }, {
      // HttpOnly so script cannot read it; SameSite=Strict so it is not sent
      // cross-site; Path=/ so it covers the whole app.
      "Set-Cookie": `${COOKIE}=${r.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(r.expires_in_ms / 1000)}`,
    });
  }

  if (url === "/api/logout" && req.method === "POST") {
    const out = cookies[COOKIE] ? auth.logout(cookies[COOKIE]) : { revoked_server_side: false };
    // Reported so the UI never claims a server-side revocation that a
    // stateless deployment cannot perform.
    return json(res, 200, { ok: true, revoked_server_side: !!out.revoked_server_side }, {
      "Set-Cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    });
  }

  if (url === "/api/me") {
    if (!session) return json(res, 401, { authenticated: false });

    const derivedAuth = require("./collectors/lib/derived-auth");
    /* The caller's OWN password, and only their own.
     *
     * Deliberately not all four. Passwords here are derived from
     * SESSION_SECRET, so an endpoint returning every account would turn one
     * hijacked session into disclosure of every credential on the deployment —
     * a real amplification, even though the four accounts see identical data.
     * Self-service recovery needs only your own; distributing the initial set
     * is `npm run auth:passwords`, run once by whoever owns the deployment.
     */
    /* Which credential model is actually in force for THIS caller.
     *
     * A stored hash wins wherever one exists, so the mode is a property of the
     * account rather than of the deployment. It matters here because a stored
     * password cannot be displayed at all: scrypt is one-way by design, and
     * that is the point of storing a hash. Saying so is more useful than
     * returning null with no explanation. */
    const stored = auth.hasStoredHash(session.email);
    const mode = stored ? "stored" : (derivedAuth.available() ? "derived" : "none");

    let ownPassword = null;
    if (mode === "derived") {
      try { ownPassword = derivedAuth.derivePassword(session.email); } catch (e) { ownPassword = null; }
    }

    return json(res, 200, {
      authenticated: true,
      email: session.email,
      credential_mode: mode,
      // Shown so a local/host secret mismatch is visible rather than inferred
      // from a login that mysteriously fails.
      secret_fingerprint: derivedAuth.available() ? derivedAuth.secretFingerprint() : null,
      own_password: ownPassword,
      own_password_note:
        mode === "derived"
          ? "Derived from SESSION_SECRET. Rotating that secret changes it and signs everyone out."
          : mode === "stored"
            ? "Generated by `npm run auth:init` and stored only as a scrypt hash, so it cannot be displayed — scrypt is one-way, which is the point of hashing it. A lost password means the deployment owner re-provisions, which changes all four."
            : "This deployment has no credentials configured.",
    });
  }

  /* -------------------------------------------------------------- the gate */

  if (!isPublic(url) && !session) {
    if (url.startsWith("/api/")) {
      return json(res, 401, { error: "unauthenticated", message: "Sign in to access this data." });
    }
    // Browser navigation → the login page.
    return send(res, 302, "text/plain", "Redirecting to sign in", { Location: "/login" });
  }

  // An authenticated user hitting /login goes to the dashboard.
  if ((url === "/login" || url === "/login.html") && session) {
    return send(res, 302, "text/plain", "Already signed in", { Location: "/" });
  }

  /* ------------------------------------------------------------- webhooks */

  if (url === "/api/webhook") {
    if (req.method === "GET") return json(res, 200, webhook.publicConfig());
    if (req.method === "POST") {
      let body = {};
      try { body = JSON.parse(await readBody(req) || "{}"); } catch (e) { /* invalid json */ }
      const r = await webhook.configure(body);
      return json(res, r.ok ? 200 : 400, r);
    }
    return json(res, 405, { error: "method not allowed" });
  }

  if (url === "/api/webhook/test" && req.method === "POST") {
    const r = await webhook.testPing();
    return json(res, r.ok ? 200 : 400, r);
  }

  /* ------------------------------------------------------------------ data */

  if (url === "/api/data") {
    try { return json(res, 200, buildData()); }
    catch (e) { return json(res, 500, { error: String(e) }); }
  }
  /* Which build of the data this deployment is serving — a few bytes, so an
   * open dashboard can poll it after a sweep and reload the moment a newer
   * build (the runner's commit -> redeploy, or the daily browser sweep's
   * publish) goes live, instead of re-downloading /api/data every 30 s. */
  if (url === "/api/version") {
    const meta = readData("meta.json", null) || {};
    const daily = readData("daily-latest.json", null) || {};
    return json(res, 200, {
      built_at: meta.built_at || null,
      store_updated_at: meta.store_updated_at || null,
      daily_generated_at: daily.generated_at || null,
    });
  }
  if (url === "/api/audit") {
    return json(res, 200, readData("audit.json", { excluded_unverified: [] }));
  }
  if (url === "/api/competitors") {
    return json(res, 200, mergedCompetitors());
  }

  /** Review-directory listings: new products across 7 directories × 6 categories. */
  if (url === "/api/directories") {
    return json(res, 200, readData("directory-listings.json", {
      status: "not_audited",
      reason: "No directory audit has run yet. Run: npm run directories",
      products: [],
    }));
  }

  /**
   * Run a directory audit on demand. Spawned as a child process so a long
   * sweep cannot block the server, and so it shares the exact code path the
   * CLI and the daily job use.
   */
  if (url === "/api/directories/refresh" && req.method === "POST") {
    // A serverless host has no filesystem or child processes; say so rather
    // than failing in a way that reads as missing data.
    {
      const no = deployment.refuseIfUnavailable("spawn_collectors");
      if (no) return json(res, no.status, no.body);
    }
    if (dirAuditInFlight) {
      return json(res, 429, {
        ok: false,
        error: "A directory audit is already running. They are serialised because they share the seen-products state file.",
      });
    }
    let body = {};
    try { body = JSON.parse(await readBody(req) || "{}"); } catch (e) { /* invalid json */ }

    dirAuditInFlight = true;
    const { spawn } = require("child_process");
    const args = [path.join(__dirname, "collectors", "directory-audit.js")];
    if (body.directory) args.push(`--dir=${String(body.directory).replace(/[^a-z]/g, "")}`);
    if (body.category) args.push(`--cat=${String(body.category).replace(/[^a-z_]/g, "")}`);
    if (body.resolve !== false) args.push("--resolve");

    const started = new Date().toISOString();
    const child = spawn(process.execPath, args, { cwd: __dirname });
    let out = "";
    child.stdout.on("data", d => { out += d.toString(); });
    child.stderr.on("data", d => { out += d.toString(); });

    const finished = await new Promise(resolve => {
      // A full 7×6 sweep is ~126 searches; bound the HTTP wait but let the
      // child finish and land its result in the store either way.
      const timer = setTimeout(() => resolve({ timedOut: true, code: null }), 12 * 60 * 1000);
      child.on("close", code => { clearTimeout(timer); resolve({ timedOut: false, code }); });
      child.on("error", e => { clearTimeout(timer); resolve({ timedOut: false, code: -1, error: e.message }); });
    });
    dirAuditInFlight = false;

    const data = readData("directory-listings.json", { products: [] });
    return json(res, finished.timedOut ? 202 : 200, {
      ok: !finished.timedOut && finished.code === 0,
      started_at: started,
      finished_at: new Date().toISOString(),
      timed_out: finished.timedOut,
      exit_code: finished.code,
      totals: data.totals || null,
      per_category: data.per_category || null,
      log: out.split("\n").filter(Boolean).slice(-40),
    });
  }

  /* ------------------------------------------------------------ AI visibility */

  /**
   * Run a custom buyer prompt against every AI surface that can genuinely be
   * measured, and record the result in history.
   *
   * Deliberately slow: it performs a live SERP query rather than returning a
   * cached guess. The requirement is explicit that accuracy outranks speed.
   */
  if (url === "/api/ai/probe" && req.method === "POST") {
    let body = {};
    try { body = JSON.parse(await readBody(req) || "{}"); } catch (e) { /* invalid json */ }
    const prompt = String(body.prompt || "").trim();
    if (!prompt) return json(res, 400, { ok: false, error: "prompt is required" });
    if (prompt.length > 500) return json(res, 400, { ok: false, error: "prompt must be 500 characters or fewer" });

    // One probe at a time. Concurrent SERP queries from the same instance get
    // the upstream engines rate-limited, which would turn real measurements into
    // "measurement_failed" for everyone.
    if (probeInFlight) {
      return json(res, 429, {
        ok: false,
        error: "A prompt probe is already running. Concurrent SERP queries trigger upstream rate limits, so probes are serialised — retry in a moment.",
      });
    }
    probeInFlight = true;
    try {
      // Surfaces are validated against the known set: an unknown id would
      // otherwise be silently dropped and the reader would think it was checked.
      const requested = Array.isArray(body.surfaces) ? body.surfaces : null;
      const surfaces = requested
        ? requested.filter(s => aiProbe.PROVIDERS[s])
        : null;
      if (requested && !surfaces.length) {
        return json(res, 400, {
          ok: false,
          error: `No valid surface requested. Valid: ${aiProbe.PROVIDER_ORDER.join(", ")}`,
        });
      }

      const r = await aiProbe.probe(prompt, {
        brandId: body.brand_id || "document360",
        days: Number(body.days) || 365,
        surfaces,
        cheap: body.cheap === true,
        useCache: body.refresh !== true,
        log: m => console.log("  [ai-probe] " + m),
      });
      if (!r.ok) return json(res, 400, r);
      const entry = aiHistory.record(r);
      return json(res, 200, { ok: true, entry_id: entry.id, ...r });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    } finally {
      probeInFlight = false;
    }
  }

  if (url === "/api/ai/history") {
    const h = aiHistory.readHistory();
    return json(res, 200, {
      updated_at: h.updated_at || null,
      count: h.entries.length,
      // Trim the payload: the browser needs the summary rows, and asks for a
      // single entry when the user opens it.
      entries: h.entries.slice(0, 200).map(e => ({
        id: e.id,
        prompt: e.prompt,
        brand_id: e.brand_id,
        probed_at: e.probed_at,
        providers: Object.fromEntries(Object.entries(e.providers).map(([k, v]) => [k, {
          status: v.status,
          reason: v.reason || null,
          label: v.label || null,
          result_count: v.result_count ?? null,
          confidence: v.confidence ?? null,
          brands: v.brands || null,
          citations: v.citations || null,
          open_search: v.open_search || null,
          how_to_enable: v.how_to_enable || null,
          method: v.method || null,
        }])),
      })),
    });
  }

  if (url === "/api/ai/metrics") {
    const q = new URLSearchParams((req.url || "").split("?")[1] || "");
    const since = q.get("since") || null;
    return json(res, 200, {
      computed_at: new Date().toISOString(),
      window_since: since,
      brands: aiHistory.allMetrics({ since }),
      availability: aiProbe.providerAvailability(),
      note:
        "Every rate is computed over MEASURED checks only. Surfaces that could not be queried are " +
        "excluded from the denominator and reported separately as coverage — counting them as " +
        "'not visible' would understate visibility by however many surfaces are unreachable.",
    });
  }

  if (url === "/api/ai/citations") {
    const q = new URLSearchParams((req.url || "").split("?")[1] || "");
    const brandId = q.get("brand") || "document360";
    const since = q.get("since") || null;
    return json(res, 200, {
      brand_id: brandId,
      computed_at: new Date().toISOString(),
      prompts: aiCitations.analyse(brandId, { since }),
      domain_authority: aiCitations.domainAuthority(brandId, { since }).slice(0, 40),
      gaps: aiHistory.gaps(brandId, { since }),
    });
  }

  /**
   * First-party AI referral traffic (Windsor.ai → GA4).
   *
   * Free to query and cached for an hour, so this is also the layer that keeps
   * working when the DataForSEO balance is exhausted.
   */
  if (url === "/api/ai/referrals") {
    try {
      const windsor = require("./collectors/lib/windsor");
      if (!windsor.configured()) {
        return json(res, 200, { ok: false, ...windsor.credentialStatus() });
      }
      const q = new URLSearchParams((req.url || "").split("?")[1] || "");
      const r = await windsor.aiReferrals({
        datePreset: q.get("range") === "30" ? "last_30d" : "last_90d",
        log: m => console.log("  [windsor]" + m),
      });
      return json(res, 200, r);
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    }
  }

  if (url === "/api/ai/assets") {
    return json(res, 200, readData("rank-assets.json", {
      status: "not_generated",
      recommendations: [],
      reason:
        "No ranking assets have been generated yet. Probe some buyer prompts in AI Visibility, then run " +
        "`npm run assets:build` and have Claude Code fill the queue, then `npm run assets:apply`.",
    }));
  }

  /* --------------------------------------------------- live mention refresh */

  /**
   * Sweep every live source for the chosen brand and channels, right now.
   *
   * This is the Mentions tab's Refresh button. It runs IN-PROCESS rather than
   * spawning a collector, for two reasons that matter:
   *
   *   - A serverless host has no child processes, so a spawning endpoint would
   *     answer 501 on the deployment the team actually uses. In-process, the
   *     sweep runs and the records come back even where nothing can be written.
   *   - The window is computed from Date.now() inside the call, so "the last 7
   *     days" means to this minute rather than to the last cron tick.
   */
  if (url === "/api/mentions/refresh" && req.method === "POST") {
    if (mentionSweepInFlight) {
      return json(res, 429, {
        ok: false,
        error: "A live sweep is already running. They are serialised because the free sources rate-limit per client — two at once produces two empty results rather than one fast one.",
      });
    }
    let body = {};
    try { body = JSON.parse(await readBody(req) || "{}"); } catch (e) { /* invalid json */ }

    const days = Math.min(90, Math.max(1, parseInt(body.days, 10) || 7));
    const brands = Array.isArray(body.brands) ? body.brands.filter(b => /^[a-z0-9_]+$/.test(b)) : null;
    const channels = Array.isArray(body.channels) ? body.channels.filter(c => /^[a-z0-9_]+$/.test(c)) : null;

    mentionSweepInFlight = true;
    const lines = [];
    const log = m => { lines.push(String(m)); console.log("  [refresh]" + m); };
    try {
      const live = require("./collectors/lib/live-refresh");
      // Was the store already ahead of the served build BEFORE this sweep (an
      // earlier sweep saved records but its rebuild failed)? Judged by the
      // store file's mtime against built_at — cheap, and unlike updated_at it
      // is not bumped by this sweep's own write. Writable hosts only.
      let storeAheadBefore = false;
      if (deployment.capabilities().persistent_writes) {
        try {
          const st = require("./collectors/lib/store");
          const meta = readData("meta.json", null) || {};
          const mt = fs.statSync(st.readPathFor(st.MENTIONS)).mtimeMs;
          storeAheadBefore = !!(meta.built_at && mt > Date.parse(meta.built_at));
        } catch (e) { /* unknown: leave the build alone */ }
      }
      // force:true — a person is watching this request. The metered routes
      // pace themselves for the 2-hourly cron, and a human pressing Refresh
      // must not be told to come back in nineteen hours.
      const r = await live.refresh({ brands, channels, days, force: true, log });

      // Rebuild so the whole dashboard — matrix, counts, briefs — reflects the
      // new records. Skipped where it cannot run; the records still come back.
      //
      // Also rebuild when nothing was ADDED but the store has changed since the
      // served build — e.g. records saved by an earlier sweep whose rebuild
      // failed come back as "updated", and would otherwise never be built in.
      let rebuilt = null;
      if ((r.persisted && r.added_to_store > 0) || storeAheadBefore) {
        rebuilt = await live.rebuild({ log });
      }

      /* WHEN THE HOST CANNOT SAVE, ESCALATE RATHER THAN SHRUG.
       *
       * On Vercel the sweep collects real mentions and then cannot keep them.
       * Reporting that honestly was right, but it left the user with nothing:
       * "13 found, 0 new, they will not be here on the next page load."
       *
       * The collection runner HAS a filesystem and already commits data/ back
       * to the repo, which redeploys this app. So a read-only host asks it to
       * do the run properly. The records in this response are still live and
       * real; the dispatch is what makes them durable. */
      let dispatched = null;
      if (!r.persisted && r.records_verified > 0) {
        try {
          const gh = require("./collectors/lib/github-dispatch");
          dispatched = await gh.trigger({ days, log });
        } catch (e) {
          dispatched = { ok: false, reason: String(e.message || e) };
        }
      }

      const payload = Object.assign({ ok: true, dispatched }, r);
      // The full record set is large, and the browser re-reads /api/data after
      // a successful rebuild, so only a preview travels here.
      delete payload.records;
      /* WHERE NOTHING COULD BE SAVED, SHOW IT ANYWAY. On a read-only host the
       * verified records used to be counted and then discarded, so pressing
       * Refresh changed nothing on screen. They now travel in the same wire
       * shape the build emits (one shared implementation, lib/wire.js), and the
       * open dashboard merges them in, marked as not yet saved, until the
       * runner's commit redeploys and they arrive for real. Verified only:
       * the same gate as every other path.
       *
       * Also sent whenever this request did not produce a new build — records
       * saved but the rebuild failed or was skipped, or records already saved by
       * an earlier sweep whose rebuild failed (they count as "updated", not
       * "added") — otherwise they sit in the store, invisible, while the page
       * reports a successful sweep. The client drops any the served build has. A mapping failure here must
       * never turn a successful sweep into a 500, so it degrades to "no overlay". */
      const rebuildLanded = !!(rebuilt && rebuilt.ok && !rebuilt.skipped);
      if (!rebuildLanded) {
        try {
          const { isVerified, recordKey } = require("./collectors/lib/record");
          const { toWire } = require("./collectors/lib/wire");
          const nowMs = Date.now();
          // Where the records were saved, show the STORED record — the store
          // merges a re-found record over what it already knew (first_seen, a
          // date only an earlier fetch proved, Claude's sentiment). The fresh
          // pipeline record would misdate it and show the wrong sentiment.
          let stored = null;
          if (r.persisted) {
            try {
              stored = new Map(require("./collectors/lib/store").loadMentions().records.map(x => [recordKey(x), x]));
            } catch (e) { stored = null; }
          }
          payload.live_mentions = (r.records || []).map(x => (stored && stored.get(recordKey(x))) || x)
            .filter(isVerified).slice(0, 400).map(x => {
            const w = toWire(Object.assign({ first_seen: new Date(nowMs).toISOString() }, x), nowMs);
            w.live_unsaved = true;
            // The store's identity is brand + canonical URL; the client matches on it.
            w.canonical_url = x.canonical_url || null;
            return w;
          });
        } catch (e) {
          log("live overlay skipped: " + String(e.message || e));
          payload.live_mentions = [];
        }
      }
      payload.preview = (r.records || []).slice(0, 12).map(x => ({
        brand_id: x.brand_id, channel: x.channel, url: x.url, title: x.title,
        published_at: x.published_at, author: x.author, source_adapter: x.source_adapter,
      }));
      payload.rebuilt = rebuilt
        ? { ok: rebuilt.ok, skipped: !!rebuilt.skipped, reason: rebuilt.reason || null }
        : null;
      payload.log = lines.slice(-60);
      return json(res, 200, payload);
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e), log: lines.slice(-30) });
    } finally {
      mentionSweepInFlight = false;
    }
  }

  /* --------------------------------------------------------- opportunities */

  /**
   * Competitors — Negative Mentions — Opportunities.
   *
   * Computed at request time from the built payload rather than stored, so it
   * always reflects the current data and the caller's chosen window without
   * needing a rebuild. The window bounds only OUR mentions — a competitor
   * complaint from three weeks ago is still an opening.
   */
  if (url === "/api/opportunities") {
    try {
      const q = new URLSearchParams((req.url || "").split("?")[1] || "");
      const days = Math.min(365, Math.max(1, parseInt(q.get("days"), 10) || 7));
      const meta = readData("meta.json", null);
      if (!meta) return json(res, 200, { status: "no_data", message: "data/ has not been built yet." });
      const brands = readData("brands.json", {});
      const opps = require("./collectors/lib/opportunities");
      return json(res, 200, opps.build(brands, meta.brand_order, { days }));
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  /* -------------------------------------------------- live recommendations */

  /**
   * Recommendations for a window, computed now.
   *
   * The stored recommendations are a Claude pass over the whole store: strategic
   * and static, because regenerating them needs a person to run a queue. These
   * are this week's response list, derived from the same grounded signals the
   * Mentions tab already shows — so the Refresh button has something real to
   * refresh rather than re-reading a file.
   */
  if (url === "/api/recommendations/live") {
    try {
      const q = new URLSearchParams((req.url || "").split("?")[1] || "");
      const days = Math.min(365, Math.max(1, parseInt(q.get("days"), 10) || 7));
      const meta = readData("meta.json", null);
      if (!meta) return json(res, 200, { status: "no_data", recommendations: [] });
      const brands = readData("brands.json", {});
      const live = require("./collectors/lib/recommend-live");
      return json(res, 200, live.build(brands, meta.brand_order, { days }));
    } catch (e) {
      return json(res, 500, { error: String(e.message || e), recommendations: [] });
    }
  }

  /* ------------------------------------------------- competitor live refresh */

  /**
   * Run a live discovery sweep. Spawned as a child process so a long sweep
   * cannot block the HTTP server, and so it shares exactly the code path the
   * CLI and the daily job use — one collector, not three.
   */
  if (url === "/api/competitors/refresh" && req.method === "POST") {
    // A serverless host has no filesystem or child processes; say so rather
    // than failing in a way that reads as missing data.
    {
      const no = deployment.refuseIfUnavailable("spawn_collectors");
      if (no) return json(res, no.status, no.body);
    }
    if (refreshInFlight) {
      return json(res, 429, {
        ok: false,
        error: "A discovery sweep is already running. They are serialised because they share the keyword cursor.",
      });
    }
    let body = {};
    try { body = JSON.parse(await readBody(req) || "{}"); } catch (e) { /* invalid json */ }
    /* The batch size is the COLLECTOR's decision, not the caller's.
     *
     * It used to come from a dropdown in the UI, defaulting to 16. SerpAPI's
     * free plan allows 250 searches a month and each keyword costs one, so a
     * daily 16-keyword sweep exhausts the quota in a fortnight and then finds
     * nothing, silently. discover-competitors.js now sizes the batch from
     * whatever budget the resolved provider actually has left, so the number is
     * only forwarded when a caller explicitly asked for one. */
    const keywords = body.keywords != null
      ? Math.min(40, Math.max(4, parseInt(body.keywords, 10) || 16))
      : null;
    const recent = body.recent !== false; // default to recent-launch bias

    refreshInFlight = true;
    const { spawn } = require("child_process");
    const started = new Date().toISOString();
    const args = [path.join(__dirname, "collectors", "discover-competitors.js")];
    if (keywords != null) args.push(`--keywords=${keywords}`);
    if (recent) args.push("--recent");

    const child = spawn(process.execPath, args, { cwd: __dirname });
    let out = "";
    child.stdout.on("data", d => { out += d.toString(); });
    child.stderr.on("data", d => { out += d.toString(); });

    const finished = await new Promise(resolve => {
      // Bound the wait so the HTTP request cannot hang indefinitely; the sweep
      // itself keeps running and its result lands in the store either way.
      const timer = setTimeout(() => resolve({ timedOut: true, code: null }), 8 * 60 * 1000);
      child.on("close", code => { clearTimeout(timer); resolve({ timedOut: false, code }); });
      child.on("error", e => { clearTimeout(timer); resolve({ timedOut: false, code: -1, error: e.message }); });
    });
    refreshInFlight = false;

    // Mirror the collector's store output into data/ so /api/competitors serves it.
    let copied = false;
    try {
      const src = path.join(__dirname, "collectors", "store", "competitors.json");
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(DATA, "competitors.json"));
        copied = true;
      }
    } catch (e) { /* reported below */ }

    const data = readData("competitors.json", { competitors: [] });
    return json(res, finished.timedOut ? 202 : 200, {
      ok: !finished.timedOut && finished.code === 0,
      started_at: started,
      finished_at: new Date().toISOString(),
      timed_out: finished.timedOut,
      exit_code: finished.code,
      published: copied,
      keywords_requested: keywords,
      recent_mode: recent,
      new_this_run: data.new_this_run ?? null,
      total: (data.competitors || []).length,
      by_classification: data.by_classification || null,
      rejected: (data.rejected_this_run || []).length,
      // The collector's own log, so a failed sweep is diagnosable from the UI.
      log: out.split("\n").filter(Boolean).slice(-40),
    });
  }

  /* ------------------------------------------------------------------ health */

  /**
   * Live API health. Reads the stored result from `npm run api:health` and
   * refreshes the DataForSEO balance, because the balance is the one field that
   * goes stale in a way that changes what the UI should offer.
   */
  if (url === "/api/health") {
    const stored = readStore("api-health.json", { checked_at: null, sources: [], summary: {} });

    let live = null;
    try {
      const dfsLib = require("./collectors/lib/dataforseo");
      if (dfsLib.configured()) {
        const b = await dfsLib.balance();
        if (b.ok) {
          const perProbe = dfsLib.estimateProbeCost({}).total;
          const minBal = Number(process.env.DATAFORSEO_MIN_BALANCE || 0.05);
          live = {
            balance: b.balance,
            per_probe_cost: perProbe,
            probes_remaining: Math.floor(Math.max(0, b.balance - minBal) / perProbe),
            spend: dfsLib.readSpend(),
            min_balance: minBal,
          };
        }
      }
    } catch (e) { /* stored values stand */ }

    // Merge the live balance into the stored DataForSEO row so the UI reads one
    // shape regardless of when the health check last ran.
    const sources = (stored.sources || []).map(s =>
      s.name === "DataForSEO" && live
        ? {
          ...s, ...live,
          state: live.balance < live.min_balance ? "BROKEN"
            : live.probes_remaining < 5 ? "DEGRADED" : "WORKING",
          detail: `balance $${Number(live.balance).toFixed(4)}; ~${live.probes_remaining} full 6-surface probe(s) left at $${live.per_probe_cost.toFixed(4)} each`,
          balance_checked_at: new Date().toISOString(),
        }
        : s);

    return json(res, 200, { ...stored, sources, live_balance: !!live });
  }

  /* ------------------------------------------------------------------ digest */

  /**
   * Run one digest pass on demand. `discover:false` skips the (slow) sweep and
   * re-diffs the last stored scan, which is what makes the button usable
   * interactively rather than a five-minute wait.
   */
  if (url === "/api/digest/run" && req.method === "POST") {
    // A serverless host has no filesystem or child processes; say so rather
    // than failing in a way that reads as missing data.
    {
      const no = deployment.refuseIfUnavailable("spawn_collectors");
      if (no) return json(res, no.status, no.body);
    }
    let body = {};
    try { body = JSON.parse(await readBody(req) || "{}"); } catch (e) { /* invalid json */ }
    try {
      const digest = require("./collectors/daily-digest");
      const r = await digest.run({
        discover: body.discover === true,
        keywords: Math.min(40, Math.max(4, parseInt(body.keywords, 10) || 16)),
        log: m => console.log("  [digest]" + m),
      });
      return json(res, r.ok ? 200 : 400, r);
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    }
  }

  if (url === "/api/digest") {
    const latest = readData("digest-latest.json", null);
    return json(res, 200, {
      latest,
      email: mailer.status(),
      // Bright Data was removed: /status answered 200 but the scraper trigger
      // every adapter depended on failed with "Customer is not active".
      // Reported here so a reader of an old digest payload is not left
      // wondering where the field went.
      brightdata: { configured: false, removed: true, reason: "account not active; adapters removed 2026-09-18" },
    });
  }
  if (url === "/api/status") {
    const meta = readData("meta.json", null);
    const audit = readData("audit.json", null);
    return json(res, 200, {
      built_at: meta ? meta.built_at : null,
      integrity: meta ? meta.integrity : null,
      caveats: meta ? meta.caveats : null,
      data_quality: meta ? meta.data_quality : null,
      collector_run: audit ? audit.collector_run : null,
      auth: auth.status(),
      webhook: webhook.publicConfig(),
      // How a read-only deployment gets durable data. Surfaced so the UI can
      // say what Refresh will actually do BEFORE it is pressed.
      collection_runner: (() => {
        try { return require("./collectors/lib/github-dispatch").status(); }
        catch (e) { return { available: false, reason: String(e.message || e) }; }
      })(),
    });
  }

  /* ---------------------------------------------------------------- static */

  let rel = url === "/" ? "/index.html" : url === "/login" ? "/login.html" : url;
  rel = path.normalize(rel).replace(/^(\.\.[\\/])+/, "");
  const filePath = path.join(PUBLIC, rel);
  if (!filePath.startsWith(PUBLIC)) {
    return send(res, 403, "text/plain", "Forbidden");
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) return send(res, 404, "text/plain", "Not found: " + rel);
    send(res, 200, MIME[path.extname(filePath)] || "application/octet-stream", buf);
  });
}

/* --------------------------------------------------------------- bootstrap */

// Exported first, so a serverless host can require this file for the handler
// alone without starting a listener.
module.exports = handleRequest;
module.exports.handleRequest = handleRequest;

/* Only listen when run directly (`npm start`). Under Vercel this file is
 * imported by api/index.js, where binding a port would be wrong. */
if (require.main === module) {
  const server = http.createServer(handleRequest);

  // Drop expired sessions periodically so the map cannot grow without bound.
  setInterval(() => auth.sweep(), 10 * 60 * 1000).unref();

  server.listen(PORT, () => {
    const meta = readData("meta.json", null);
    const a = auth.status();
    const w = webhook.publicConfig();
    const caps = deployment.capabilities();
    console.log("");
    console.log("  Document360 — Competitive Intelligence");
    console.log("  > http://localhost:" + PORT);
    console.log(`  > mode: ${caps.mode}`);
    console.log(`  > sessions: ${a.session_mode}`);
    console.log(`  > auth: ${a.configured}/${a.allowed} accounts provisioned` +
      (a.configured === 0 ? "  — run: npm run auth:init" : ""));
    console.log(`  > webhook: ${w.enabled ? "enabled -> " + w.url : "not configured"}`);
    if (meta && meta.integrity) {
      const i = meta.integrity;
      console.log(
        `  > ${i.verified_records} verified records · ${i.with_exact_date} dated · ` +
          `${i.sentiment_classified} classified · ${i.links_verified_working} live links`
      );
      if (i.sentiment_unclassified) {
        console.log(`  ! ${i.sentiment_unclassified} record(s) unclassified — run /refresh-intel in Claude Code`);
      }
    } else {
      console.log("  ! data/ not built yet — see README");
    }
    console.log("");
  });
}

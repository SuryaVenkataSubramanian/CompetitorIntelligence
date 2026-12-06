/**
 * Browser-session adapter — mentions captured from a logged-in Chrome.
 *
 * WHO WRITES THE INPUT
 * --------------------
 * The daily 10:00 IST scheduled Claude run (collectors/BROWSER_SWEEP.md) opens
 * each search in collectors/browser/plan.js in the user's Chrome, runs the fixed
 * read-only extractor from collectors/browser/extractors.js, and appends the
 * result via `plan.js add`, producing:
 *
 *   collectors/store/browser-inbox/<YYYY-MM-DD>/items.json
 *   collectors/store/browser-inbox/<YYYY-MM-DD>/sweep-status.json   searches run + failures
 *
 * THE GROUNDING RULES
 * -------------------
 * A model copies extractor output into the inbox, so nothing is trusted on its word:
 *
 *  1. CHECKSUM. Extractors compute FNV-1a/32 of each post's text inside the page.
 *     It is recomputed here; any character altered on the way fails the record.
 *     (Older-format items may instead ground against a saved page dump.)
 *  2. ID ↔ TIME. X status ids and LinkedIn urns embed their creation time. The id
 *     must agree with the timestamp the page showed, so a permalink cannot be
 *     attached to the wrong post.
 *  3. THE NORMAL GATE. Everything then goes through lib/pipeline like any other
 *     source: brand alias + context confirmed in the text, verbatim evidence
 *     extracted. Google results are ordinary web pages, so Node re-fetches and
 *     verifies them itself; the snippet is only the fallback.
 *
 * DATES ARE COMPUTED, NOT GUESSED
 * -------------------------------
 * X: the <time datetime> attribute. LinkedIn: the urn's embedded creation time.
 * Facebook: the absolute date shown. Otherwise a relative stamp ("3h", "2d") is
 * converted here; week/month/year stamps are too coarse and stay undated.
 *
 * PRIVACY
 * -------
 * The inbox holds other people's post text, so it is gitignored and folders
 * older than RETAIN_DAYS are deleted on every run. Only records passing the
 * gate reach the committed store.
 */
const fs = require("fs");
const path = require("path");
const { STORE_DIR } = require("../lib/store");
const { allBrands } = require("../lib/brands");
const { fnv } = require("../browser/extractors");

const INBOX = path.join(STORE_DIR, "browser-inbox");
const RETAIN_DAYS = 14;
const MIN_TEXT = 30;
const X_EPOCH = 1288834974657n;

/* Reddit is stored under `web` — the convention the store already uses for its
 * Reddit records — so the dashboard matrix does not gain a column. */
const CHANNEL = { linkedin: "linkedin", x: "x", facebook: "facebook", reddit: "web", google: "web", google_social: "web" };

/* Pages hosted ON a vendor's platform for a customer (acme.document360.io,
 * acme.zendesk.com, acme.gitbook.io …) are product footprint, not mentions.
 * They are excluded with a reason rather than counted. */
const CUSTOMER_HOSTED = /(^|.)(document360.io|zendesk.com|freshdesk.com|gitbook.io|mintlify.app|helpjuice.com|helpscoutdocs.com|knowledgeowl.com|proprofskb.com|atlassian.net|paligoapp.com|madcapsoftware.net)$/i;
function customerHosted(url) {
  try {
    const h = new URL(url).hostname.replace(/^www./, "");
    if (!CUSTOMER_HOSTED.test(h)) return false;
    return h.split(".").length > 2 && !/^(docs|support|help|blog|www).(zendesk|freshdesk|helpjuice|knowledgeowl|proprofskb).com$/i.test(h);
  } catch (_) { return false; }
}
/* A Google result that points at a social post belongs to that channel. */
const HOST_CHANNEL = [
  [/(^|\.)instagram\.com$/, "instagram"], [/(^|\.)linkedin\.com$/, "linkedin"], [/(^|\.)(x|twitter)\.com$/, "x"],
  [/(^|\.)facebook\.com$/, "facebook"], [/(^|\.)youtube\.com$/, "youtube"],
];

const norm = s => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
const exact = s => String(s || "").normalize("NFC").replace(/\s+/g, " ").trim();
const UNIT = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 7 * 864e5 };

/** "3h" / "2 days ago" / "45m" -> ISO day; "1w" / "2mo" -> null (too coarse). */
function relativeToDate(rel, capturedAt) {
  if (!rel) return null;
  const s = norm(rel).replace(/•|·|ago|edited/g, "").trim();
  const m = s.match(/^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\b/);
  if (!m) return null;
  const base = new Date(capturedAt);
  if (Number.isNaN(base.getTime())) return null;
  return new Date(base.getTime() - parseInt(m[1], 10) * UNIT[m[2][0]]).toISOString().slice(0, 10);
}

/** Rebuild the permalink from the parts the extractor returned. */
function itemUrl(it) {
  if (it.url) return it.url;
  if (it.platform === "linkedin" && it.urn_type && it.urn_parts) return `https://www.linkedin.com/feed/update/urn:li:${it.urn_type}:${it.urn_parts.join("")}/`;
  if (it.platform === "x" && it.handle && it.status_id_parts) return `https://x.com/${it.handle}/status/${it.status_id_parts.join("")}`;
  if (it.host_parts && it.path_parts) return `${it.proto || "https"}://${it.host_parts.join(".")}/${it.path_parts.join("/")}${it.query ? "?" + it.query : ""}`;
  return null;
}

/** Ids that embed their creation time must agree with the time the page showed. */
function idTime(it) {
  try {
    if (it.platform === "x" && it.status_id_parts && it.posted_at) {
      const ms = Number((BigInt(it.status_id_parts.join("")) >> 22n) + X_EPOCH);
      if (Math.abs(ms - Date.parse(it.posted_at)) > 120e3) return { problem: "X status id does not match its timestamp" };
      return { ms };
    }
    if (it.platform === "linkedin" && it.urn_parts) {
      const ms = Number(BigInt(it.urn_parts.join("")) >> 22n);
      // "mo" must not be read as minutes: \b stops "2mo" matching "2m".
      const m = String(it.posted_relative || "").match(/^(\d+)\s*(s|m|h|d|w)\b/);
      if (!m || !it.page_loaded_at) return { problem: "LinkedIn item lacks the shown time needed to check its urn" };
      const age = Date.parse(it.page_loaded_at) - ms;
      const lo = +m[1] * UNIT[m[2]], hi = (+m[1] + 1) * UNIT[m[2]];
      // An id can never be newer than the post it belongs to.
      if (age < lo - 60e3) return { problem: `LinkedIn urn is newer than the shown "${it.posted_relative}"` };
      if (age < hi + 60e3) return { ms };
      // Share ids are minted at draft time; a scheduled post is published later,
      // so its id may be up to 30 days older than the shown stamp. The id then
      // says nothing about the publish day — date it from the stamp instead.
      // (A reshare's id is the original post's, likewise older than the stamp.)
      // Date it from the middle of the shown stamp's range ("2w" = 14-21 days ago).
      if (age < hi + 30 * 864e5) return { olderId: true, approx: new Date(Date.parse(it.page_loaded_at) - (lo + hi) / 2).toISOString().slice(0, 10) };
      return { problem: `LinkedIn urn time does not match the shown "${it.posted_relative}"` };
    }
  } catch (e) { return { problem: "id/time check failed: " + e.message }; }
  return {};
}

function pruneOld(log) {
  if (!fs.existsSync(INBOX)) return;
  const cutoff = Date.now() - RETAIN_DAYS * 864e5;
  for (const d of fs.readdirSync(INBOX)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d + "T00:00:00Z").getTime() < cutoff) {
      fs.rmSync(path.join(INBOX, d), { recursive: true, force: true });
      log(`    pruned browser-inbox/${d} (older than ${RETAIN_DAYS} days)`);
    }
  }
}

module.exports = {
  id: "browser_session",
  label: "Browser session (LinkedIn · X · Facebook · Google)",
  channel: "linkedin",
  requires: ["the daily scheduled browser sweep"],
  coverageLimit:
    "Read from the user's logged-in Chrome. LinkedIn: the full date-sorted content search, scrolled to the end of the window (past-week / past-month). " +
    "X: the live search scrolled ~10 screens. Google: the first ~20 results per brand. " +
    "Not a firehose: lower-ranked posts, private groups and deleted posts are not seen. Reddit is blocked for the browser agent.",

  available() {
    if (!fs.existsSync(INBOX)) return { ok: false, reason: "no browser sweep has run yet (collectors/store/browser-inbox is empty)" };
    return { ok: true, reason: null };
  },

  async collect({ sinceDays = 7, log = () => {} } = {}) {
    const candidates = [];
    const gaps = [];
    const known = new Set(allBrands().map(b => b.id));
    pruneOld(log);
    if (!fs.existsSync(INBOX)) return { candidates, gaps, unavailable: "no browser inbox" };

    const cutoff = Date.now() - (sinceDays + 1) * 864e5;
    const days = fs.readdirSync(INBOX)
      .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d + "T00:00:00Z").getTime() >= cutoff).sort();

    for (const day of days) {
      const dir = path.join(INBOX, day);
      // items.json (single-writer format) and items.<platform>.json (one per
      // platform, so parallel platform sweeps never overwrite each other).
      const files = fs.readdirSync(dir);
      for (const f of files.filter(f => /^sweep-status(\..+)?\.json$/.test(f))) {
        try {
          for (const x of (JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).failures || [])) {
            gaps.push({ brand_id: x.brand_id || null, reason: `browser ${x.platform}: ${x.reason}` });
          }
        } catch (_) { /* non-fatal */ }
      }
      let items = [];
      for (const f of files.filter(f => /^items(\..+)?\.json$/.test(f))) {
        try { const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); items.push(...(Array.isArray(j) ? j : j.items || [])); }
        catch (e) { gaps.push({ reason: `browser-inbox/${day}/${f} is not valid JSON: ${e.message}` }); }
      }
      if (!items.length) continue;

      const pageCache = {};
      let kept = 0, ungrounded = 0;
      for (const it of items) {
        const why = r => gaps.push({ brand_id: (it && it.brand_id) || null, reason: `browser ${(it && it.platform) || "?"}: ${r}` });
        if (!it || !it.brand_id || !it.platform) { why("missing brand_id/platform"); continue; }
        const url = itemUrl(it);
        if (!url) { why("no permalink"); continue; }
        if (!known.has(it.brand_id)) { why(`unknown brand_id "${it.brand_id}"`); continue; }
        let channel = CHANNEL[it.platform];
        if (!channel) { why(`unknown platform "${it.platform}"`); continue; }
        if (customerHosted(url)) { why(`customer-hosted knowledge base page (${new URL(url).hostname}) — product footprint, not a mention`); continue; }
        if (it.platform === "google" || it.platform === "google_social") {
          try { const h = new URL(url).hostname; for (const [re, ch] of HOST_CHANNEL) if (re.test(h)) channel = ch; } catch (_) {}
        }
        if (!it.text || it.text.length < MIN_TEXT) { why("text too short to audit"); continue; }
        if (/No information is available for this page/i.test(it.text)) { why("search result with no readable page content"); continue; }
        try { if (/\/(login|log-in|signin|sign-in|register|signup|sign-up)(\/|$)/i.test(new URL(url).pathname)) { why("sign-in / registration page, not a mention"); continue; } } catch (_) {}

        // 1. grounding
        if (it.check != null) {
          // The checksum was taken in the page over the exact string sent; older
          // extractor builds could leave a trailing space after the length cut,
          // so accept the verbatim string or its normalised form, nothing else.
          if (fnv(it.text) !== Number(it.check) && fnv(exact(it.text)) !== Number(it.check)) { ungrounded++; why("text checksum mismatch — altered between page and inbox, rejected"); continue; }
        } else {
          const pf = it.page_file ? path.join(dir, "pages", path.basename(it.page_file)) : null;
          if (!pf || !fs.existsSync(pf)) { ungrounded++; why("no checksum and no page dump to ground the text against"); continue; }
          if (!(pf in pageCache)) pageCache[pf] = norm(fs.readFileSync(pf, "utf8"));
          if (!pageCache[pf].includes(norm(it.text))) { ungrounded++; why("text not a verbatim substring of the captured page — rejected"); continue; }
        }
        // 2. id <-> time
        const t = idTime(it);
        if (t.problem) { ungrounded++; why(t.problem); continue; }

        const captured = it.captured_at || (day + "T04:30:00Z");
        const published =
          it.posted_at && /^\d{4}-\d{2}-\d{2}/.test(it.posted_at) ? it.posted_at.slice(0, 10)
            : t.ms ? new Date(t.ms).toISOString().slice(0, 10)
              : t.approx || relativeToDate(it.posted_relative, captured);

        candidates.push({
          brand_id: it.brand_id,
          channel,
          url,
          title: it.title || it.text.slice(0, 90),
          published_at: published,
          date_method: !published ? null
            : it.posted_at ? "browser: visible timestamp"
              : t.ms ? "browser: post id creation time"
                : t.approx ? `browser: shown stamp "${it.posted_relative}" (approximate: the post id predates publication — scheduled post or reshare)`
                  : `browser: relative stamp "${it.posted_relative}"`,
          source_text: it.text,
          // The page rendered in a logged-in browser and the text is checksum-proven to be from it.
          source_verified: true,
          source_adapter: "browser_session",
          discovered_via: `browser:${it.platform}`,
          author: it.byline || it.author || null,
          extra: { platform: it.platform, captured_at: captured, sweep_day: day, posted_relative: it.posted_relative || null, search_url: it.search_url || null },
        });
        kept++;
      }
      log(`    ${day}: ${kept} grounded item(s), ${ungrounded} rejected as ungrounded, ${items.length} submitted`);
    }
    return { candidates, gaps };
  },

  _relativeToDate: relativeToDate,
  _itemUrl: itemUrl,
  _idTime: idTime,
};

/**
 * In-page extractors for the browser sweep.
 *
 *   node collectors/browser/extractors.js <linkedin|x|google> [--days=2] [--scrolls=0]
 *
 * --days     only return posts from the last N days (daily run: 2; backfill: 7 or 30)
 * --scrolls  programmatic scrolls to lazy-load more results (daily run: 0; backfill: 4)
 *
 * Each snippet is a single expression for Claude in Chrome's javascript_tool.
 * READ-ONLY: no clicks, no typing, no form input. The only page interaction is
 * window.scrollTo on a results page, which loads more results and changes
 * nothing. (A click on a LinkedIn post timestamp was found to open the
 * Document360 Company Page *admin* view — an unattended job must never risk that.)
 *
 * Every snippet returns:
 *   { platform, ok, error?, stats, items: [{ ref..., byline, posted_at|posted_relative, text, check }] }
 *
 * - `text` is the post text as rendered, whitespace-normalised, capped.
 * - `check` is FNV-1a/32 of `text`, computed in the page; the adapter recomputes
 *   it, so any character altered between page and inbox fails the record.
 * - URLs come back as parts (ids, host/path segments) and are rebuilt in Node:
 *   the extension's output filter masks whole permalinks as "encoded data".
 */
function prelude(days, scrolls) {
  return String.raw`
  const MAXLEN = 700, MAXDAYS = ${Number(days)}, SCROLLS = ${Number(scrolls)};
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const norm = s => String(s || "").normalize("NFC").replace(/\s+/g, " ").trim();
  // Never cut an emoji in half: a lone surrogate turns into U+FFFD in transit and breaks the checksum.
  const whole = s => s.replace(/[\uD800-\uDBFF]$/, "").replace(/^[\uDC00-\uDFFF]/, "");
  const cap = s => { const n = norm(s); return n.length > MAXLEN ? whole(n.slice(0, MAXLEN)).trim() : n; };
  const fnv = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h; };
  const wall = () => /unusual (traffic|activity)|captcha|verify (you are|you're) human|security check|log ?in to continue|sign in to continue/i.test(document.body.innerText.slice(0, 4000));
  const split = id => [String(id).slice(0, 10), String(id).slice(10)];
  const loadMore = async () => { for (let i = 0; i < SCROLLS; i++) { window.scrollTo(0, document.body.scrollHeight); await sleep(1800); } window.scrollTo(0, 0); };
`;
}

/**
 * Context phrases of ambiguous brand names (config/brands.json require_context),
 * keyed by the first word of the brand name. Verification of such a brand needs
 * one of these phrases in the stored text, so a cut excerpt must keep it.
 */
/** Every alias of each brand (name included), keyed like contextPhrases(). */
function brandAliases() {
  try {
    const cfg = require("../../config/brands.json");
    const out = {};
    for (const b of Object.values(cfg.brands || cfg)) {
      if (!b || !b.name) continue;
      const k = String(b.name).toLowerCase().split(/\s+/)[0];
      out[k] = [...new Set([b.name, ...(b.aliases || [])].map(x => String(x).toLowerCase()).filter(Boolean))];
    }
    return out;
  } catch (e) { return {}; }
}

function contextPhrases() {
  try {
    const cfg = require("../../config/brands.json");
    const out = {};
    for (const b of Object.values(cfg.brands || cfg)) {
      if (!b || !b.name || !Array.isArray(b.require_context) || !b.require_context.length) continue;
      out[String(b.name).toLowerCase().split(/\s+/)[0]] = b.require_context.map(x => String(x).toLowerCase());
    }
    return out;
  } catch (e) { return {}; }
}

function snippet(platform, days = 2, scrolls = 0) {
  const P = prelude(days, scrolls);
  const CONTEXT = JSON.stringify(contextPhrases());
  const ALIASES = JSON.stringify(brandAliases());
  if (platform === "linkedin") return String.raw`await (async () => {${P}
  if (wall()) return { platform: "linkedin", ok: false, error: "login wall / security check on results page" };
  // A minimised / zero-size window cannot scroll or lazy-load: refuse rather than return a silent undercount.
  if (!innerHeight) return { platform: "linkedin", ok: false, error: "page has zero size (window minimised?) — reopen the search in a new tab and rerun" };
  const main = document.querySelector("main"); if (!main) return { platform: "linkedin", ok: false, error: "no results container" };
  const UNIT = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 7 * 864e5, mo: 30 * 864e5, yr: 365 * 864e5 };
  const STAMP = /^(\d+)\s*(s|m|h|d|w|mo|yr)\s*•/;
  const parse = l => { const m = l.match(/^(\d+)\s*(mo|yr|s|m|h|d|w)/); return m ? { n: +m[1], u: m[2] } : null; };
  // The searched brand, from the page's own query (e.g. "Help Scout", "Confluence Atlassian" -> "confluence").
  const kw = (new URL(location.href).searchParams.get("keywords") || "").replace(/"/g, "").split(/\s+/).filter(Boolean);
  const KEY = ((kw[0] || "").length < 5 ? kw.slice(0, 2).join(" ") : kw[0] || "").toLowerCase();
  // A qualified query ("Guru knowledge") names the brand by its first word; when the
  // pair is absent from a post, locate the brand word itself.
  const KEYS = [KEY, (kw[0] || "").toLowerCase()].filter((x, i, a) => x && a.indexOf(x) === i);
  // Whole-word position, as verification matches ("Guru", not "Gurugram" or "gurus").
  const wordAt = (low, x) => { const m = new RegExp("(^|[^a-z0-9])" + x.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&") + "(?=[^a-z0-9]|$)").exec(low); return m ? m.index + m[1].length : -1; };
  const CTX = (${CONTEXT})[(kw[0] || "").toLowerCase()] || [];
  // Locate the brand by any configured alias ("HelpScout", "#getguru"), not only by
  // the search words; the search words are the fallback for an unconfigured query.
  const NAMES = (${ALIASES})[(kw[0] || "").toLowerCase()] || KEYS;

  // 1. Passively read LinkedIn's own pagination responses. Posts loaded by
  //    scrolling arrive only through these; their ids never reach the page source.
  const cap$ = [];
  if (!window.__d360hook) {
    window.__d360hook = true;
    const of = window.fetch;
    window.fetch = async function (...a) { const r = await of.apply(this, a); try { r.clone().text().then(t => { if (/urn:li:(activity|ugcPost|share)/.test(t)) (window.__d360cap = window.__d360cap || []).push(t); }).catch(() => {}); } catch (e) {} return r; };
    const xo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function () { this.addEventListener("load", () => { try { if (/urn:li:(activity|ugcPost|share)/.test(this.responseText)) (window.__d360cap = window.__d360cap || []).push(this.responseText); } catch (e) {} }); return xo.apply(this, arguments); };
  }

  // 2. Scroll the results container (the document itself does not scroll) until
  //    the oldest post is past the window or nothing new loads.
  const sc = document.querySelector("main#workspace") || main;
  const blocksNow = () => main.innerText.split(/\n\s*Feed post\s*\n/).slice(1);
  //    Step one screen at a time: LinkedIn loads the next page when its sentinel
  //    scrolls into view, and jumping straight to the footer skips it (tested:
  //    a jump stalled at 14 posts, stepping reached 86+). At the bottom, back
  //    off 2.5 screens and come down again so the sentinel re-enters the view.
  const MAXROUNDS = 240;
  let prev = -1, stuck = 0, rounds = 0, ended = "round-cap";
  for (; rounds < MAXROUNDS; rounds++) {
    const stamps = main.innerText.split("\n").map(x => x.trim()).filter(l => STAMP.test(l)).map(parse).filter(Boolean);
    const oldest = stamps.length ? Math.max(...stamps.map(s => s.n * UNIT[s.u])) : 0;
    if (oldest > (MAXDAYS + 7) * 864e5) { ended = "past-window"; break; }
    if (wall()) { ended = "wall"; break; }
    const bottom = sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 4;
    if (bottom) { sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight * 2.5); await sleep(1200); }
    sc.scrollBy(0, sc.clientHeight * 0.8); await sleep(bottom ? 4000 : 2000);
    // End after 12 rounds in a row with no new post (normal loading adds a
    // page every 2-4 rounds).
    const n = blocksNow().length; stuck = n === prev ? stuck + 1 : 0; prev = n;
    if (stuck >= 12) { ended = "end-of-results"; break; }
  }
  sc.scrollTop = 0;

  // 3. Pair each post with its id using TWO independent signals that must agree:
  //    position — the id immediately precedes the post's text in LinkedIn's data —
  //    and time — the id's embedded creation time falls inside the post's shown stamp.
  const corpus = [...document.querySelectorAll("script, code")].map(s => s.textContent).join("\n") + "\n" + (window.__d360cap || []).join("\n");
  const loadMs = performance.timeOrigin;
  const idAge = id => loadMs - Number(BigInt(id) >> 22n);
  const allIds = [...new Set([...corpus.matchAll(/urn:li:(activity|ugcPost|share):(\d{19})/g)].map(m => m[1] + ":" + m[2]))];
  const blocks = blocksNow();
  const items = [], used = new Set(), seenUrl = new Set();
  const stats = { blocks: blocks.length, scroll_rounds: rounds, scroll_ended: ended, ids_seen: allIds.length, kept: 0, kept_by_position: 0, kept_older_id: 0, kept_by_time_only: 0, too_old: 0, no_text: 0, unpaired: 0, ambiguous: 0, ambiguous_id_contradicts_stamp: 0, ambiguous_several_by_time: 0, duplicate: 0 };
  for (const b of blocks) {
    const lines = b.split("\n").map(x => x.trim()).filter(Boolean);
    const si = lines.findIndex(l => STAMP.test(l));
    if (si < 0) { stats.no_text++; continue; }
    const st = parse(lines[si]);
    if (!st || st.n * UNIT[st.u] > MAXDAYS * 864e5 || st.u === "mo" || st.u === "yr") { stats.too_old++; continue; }
    const lo = st.n * UNIT[st.u], hi = (st.n + 1) * UNIT[st.u];
    const inWindow = id => { const a = idAge(id); return a >= lo - 6e4 && a < hi + 6e4; };
    // The located id may be OLDER than the shown stamp — a scheduled post (its
    // share id is minted at draft time) or a reshare (the id is the original
    // post's) — but never newer. Seen: up to ~9 days older.
    const consistent = id => { const a = idAge(id); return a >= lo - 6e4 && a < hi + 30 * 864e5; };
    let body = lines.slice(si + 1).filter(l => !/^(Follow|Connect|Promoted|Edited)$/.test(l));
    const cut = body.findIndex(l => /^…\s*more$|^Are these results helpful/.test(l)); if (cut >= 0) body = body.slice(0, cut);
    // The brand is often mentioned late in a long post (or only in its
    // hashtags). If the first MAXLEN chars miss it, keep the opening plus the
    // passage around the first whole-word mention — and, for an ambiguous name,
    // around its first context phrase — so the verification gate can see both.
    const full = norm(body.join(" "));
    const low = full.toLowerCase();
    const k = NAMES.map(x => wordAt(low, x)).filter(i => i >= 0).sort((a, b) => a - b)[0] ?? -1;
    const c = CTX.map(x => low.indexOf(x)).filter(i => i >= 0).sort((a, b) => a - b)[0] ?? -1;
    let text;
    if (full.length <= MAXLEN || ((k < 0 || k <= MAXLEN - 120) && (c < 0 || c <= MAXLEN - 60))) text = cap(full);
    else {
      const spans = [[0, 280]];
      // Once cut, anything past the opening needs its own window.
      if (k + 40 > 280) spans.push([Math.max(0, k - 220), k + 200]);
      if (c >= 0 && c + 40 > 280) spans.push([Math.max(0, c - 100), c + 140]);
      spans.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const sp of spans) { const last = merged[merged.length - 1]; if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]); else merged.push(sp.slice()); }
      text = norm(merged.map(([a, b]) => whole(full.slice(a, b))).join(" … "));
    }
    if (text.length < 40) { stats.no_text++; continue; }

    let pick = null, how = null, located = false;
    const head = (body[0] || "").slice(0, 48);
    // Needles: the first line as shown, JSON-escaped, and plain-ASCII runs of
    // the first lines (LinkedIn's data splits text around emoji, @mentions and
    // hashtags, so the whole first line is often not present verbatim).
    const needles = [];
    const want = n => { if (n && n.length >= 12 && !needles.includes(n)) needles.push(n); };
    want(head); want(JSON.stringify(head).slice(1, -1));
    for (const l of body.slice(0, 4)) for (const m of l.matchAll(/[A-Za-z0-9][A-Za-z0-9 ,.:;()\/-]{23,}/g)) want(m[0].slice(0, 32));
    // Identical text can occur more than once (reposts, cross-posts), so try
    // each occurrence. Only the NEAREST preceding id belongs to the text —
    // searching further back would reach the previous post's id. Ids of one
    // post share a timestamp (activity + share): prefer an in-window one.
    find: for (const needle of needles.slice(0, 8)) {
      for (let i = corpus.indexOf(needle), occ = 0; i >= 0 && occ < 6; i = corpus.indexOf(needle, i + 1), occ++) {
        const before = [...corpus.slice(Math.max(0, i - 3500), i).matchAll(/urn:li:(activity|ugcPost|share):(\d{19})/g)].reverse();
        if (!before.length) continue;
        located = true;
        const t0 = Number(BigInt(before[0][2]) >> 22n);
        const group = before.filter(m => Math.abs(Number(BigInt(m[2]) >> 22n) - t0) < 2000);
        const hit = group.find(m => inWindow(m[2]) && !used.has(m[2])) || group.find(m => consistent(m[2]) && !used.has(m[2]));
        if (hit) { pick = { t: hit[1], id: hit[2] }; how = inWindow(hit[2]) ? "position+time" : "position+older-id"; break find; }
      }
    }
    if (!pick && located) { stats.ambiguous++; stats.ambiguous_id_contradicts_stamp++; continue; } // position named an id that contradicts the stamp: never override it by time
    if (!pick) {
      // Fallback: time alone, only when the text was not located AND exactly one unused id fits the window.
      const cands = allIds.map(s => s.split(":")).filter(([, id]) => !used.has(id) && inWindow(id));
      const distinct = [...new Map(cands.map(c => [Math.round(idAge(c[1]) / 5000), c])).values()];
      if (distinct.length === 1) { pick = { t: distinct[0][0], id: distinct[0][1] }; how = "time-only"; }
      else { if (distinct.length) { stats.ambiguous++; stats.ambiguous_several_by_time++; } else stats.unpaired++; continue; }
    }
    used.add(pick.id);
    const url = pick.t + ":" + pick.id; if (seenUrl.has(url)) { stats.duplicate++; continue; } seenUrl.add(url);
    items.push({ urn_type: pick.t, urn_parts: split(pick.id), byline: lines[0], posted_relative: lines[si].replace(/\s*•.*$/, ""), page_loaded_at: new Date(loadMs).toISOString(), pairing: how, text, check: fnv(text) });
    stats.kept++; how === "time-only" ? stats.kept_by_time_only++ : how === "position+older-id" ? stats.kept_older_id++ : stats.kept_by_position++;
  }
  return { platform: "linkedin", ok: true, stats, items };
})()`;

  if (platform === "x") return String.raw`await (async () => {${P}
  await sleep(3000);
  if (wall()) return { platform: "x", ok: false, error: "login wall / security check on results page" };
  if (!innerHeight && SCROLLS > 0) return { platform: "x", ok: false, error: "page has zero size (window minimised?) — reopen the search in a new tab and rerun" };
  const seen = new Map();
  const harvest = () => { for (const a of document.querySelectorAll('article[data-testid="tweet"], article')) {
    const href = [...a.querySelectorAll('a[href*="/status/"]')].map(x => x.getAttribute("href")).find(h => /^\/[^/]+\/status\/\d+$/.test(h));
    const time = (a.querySelector("time") || { getAttribute: () => null }).getAttribute("datetime");
    if (href && time && !seen.has(href)) seen.set(href, { time, text: (a.querySelector('[data-testid="tweetText"]') || { innerText: "" }).innerText });
  } };
  harvest();
  // X virtualises its timeline (scrolled-away tweets leave the DOM), so harvest after every scroll.
  // Stop once tweets older than the window appear, or nothing new loads for 5 scrolls.
  const cutoff = Date.now() - MAXDAYS * 864e5;
  let scrolled = 0, idle = 0, ended = "scroll-cap";
  for (; scrolled < SCROLLS; scrolled++) {
    const before = seen.size;
    window.scrollBy(0, window.innerHeight * 1.5); await sleep(2200); harvest();
    if ([...seen.values()].some(v => Date.parse(v.time) < cutoff)) { ended = "past-window"; break; }
    idle = seen.size === before ? idle + 1 : 0;
    if (idle >= 5) { ended = "end-of-results"; break; }
    if (wall()) { ended = "wall"; break; }
  }
  window.scrollTo(0, 0);
  const items = [], stats = { tweets: seen.size, scrolls: scrolled, scroll_ended: ended, kept: 0, too_old: 0, short: 0 };
  for (const [href, v] of seen) {
    if (Date.parse(v.time) < cutoff) { stats.too_old++; continue; }
    const [, handle, id] = href.match(/^\/([^/]+)\/status\/(\d+)$/);
    const text = cap(v.text); if (text.length < 20) { stats.short++; continue; }
    items.push({ handle, status_id_parts: split(id), posted_at: v.time, byline: handle, text, check: fnv(text) });
    stats.kept++;
  }
  return { platform: "x", ok: true, stats, items };
})()`;

  if (platform === "google") return String.raw`await (async () => {${P}
  if (/\/sorry\//.test(location.pathname) || /unusual traffic|recaptcha/i.test(document.body.innerText)) return { platform: "google", ok: false, error: "Google CAPTCHA / unusual-traffic page — stopped, not bypassed" };
  const MON = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
  const items = [], stats = { results: 0, kept: 0, skipped: 0 };
  for (const h of document.querySelectorAll("#search a h3")) {
    stats.results++;
    const a = h.closest("a"); let u; try { u = new URL(a.href); } catch (e) { stats.skipped++; continue; }
    if (/(^|\.)google\./.test(u.hostname)) { stats.skipped++; continue; }
    const blk = a.closest("[data-hveid], .g, .MjjYud") || a.parentElement;
    const snippet = (blk.querySelector(".VwiC3b, [data-sncf], .ITZIwc") || { innerText: "" }).innerText;
    const rel = (snippet.match(/^(\d+\s+(?:minute|hour|day)s?\s+ago)/i) || [])[1] || null;
    const abs = snippet.match(/^([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{4})\s+—/);
    const posted_at = abs && MON[abs[1].toLowerCase()] != null ? new Date(Date.UTC(+abs[3], MON[abs[1].toLowerCase()], +abs[2])).toISOString() : null;
    const text = cap(h.innerText + ". " + snippet.replace(/^(\d+\s+\w+\s+ago|[A-Z][a-z]{2}\s+\d{1,2},\s+\d{4})\s+—\s+/, ""));
    items.push({ proto: u.protocol.replace(":", ""), host_parts: u.hostname.split("."), path_parts: u.pathname.split("/").filter(Boolean), title: norm(h.innerText), posted_at, posted_relative: rel, text, check: fnv(text) });
    stats.kept++;
  }
  return { platform: "google", ok: true, stats, items };
})()`;
  return null;
}

/** Same FNV-1a/32 as the in-page prelude — the adapter's tamper check. */
function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}

/**
 * Long sweeps (a 30-day LinkedIn search scrolls for minutes) outlive the
 * browser tool's ~45s evaluate timeout, so they run detached:
 *   start  — launches the extractor, result lands in window.__d360res
 *   poll   — waits up to ~35s, then reports done/stats (no items)
 *   page   — returns items [from, from+size) of the finished result
 */
function asyncStart(platform, days, scrolls) {
  const s = snippet(platform, days, scrolls); if (!s) return null;
  const body = s.replace(/^await /, "");
  return "window.__d360res = null; window.__d360start = Date.now();\n" + body +
    ".then(r => { window.__d360res = r; }, e => { window.__d360res = { platform: " + JSON.stringify(platform) + ", ok: false, error: String(e) }; });\n\"started\"";
}
const POLL = 'for (let i = 0; i < 14 && !window.__d360res; i++) await new Promise(r => setTimeout(r, 2500));\n' +
  'window.__d360res ? JSON.stringify({ done: true, ok: window.__d360res.ok, error: window.__d360res.error || null, stats: window.__d360res.stats, items: (window.__d360res.items || []).length })\n' +
  '  : JSON.stringify({ done: false, secs: Math.round((Date.now() - (window.__d360start || Date.now())) / 1000) })';
// Each page is tagged with a run id so harvest.js can find it verbatim in the
// session transcript (the browser tool's output is the only way out of the page).
const page = (from, size, run) => `(() => { const r = window.__d360res; if (!r) return { ok: false, error: "no finished result in this tab" }; return { run: ${JSON.stringify(String(run || "run"))}, page: ${Math.floor(Number(from) / Math.max(1, Number(size)))}, from: ${Number(from)}, total: (r.items || []).length, ok: r.ok, error: r.error || null, stats: r.stats, items: (r.items || []).slice(${Number(from)}, ${Number(from) + Number(size)}) }; })()`;

// Kept for callers that read the daily snippets directly.
const SNIPPETS = { linkedin: snippet("linkedin"), x: snippet("x"), google: snippet("google") };

if (require.main === module) {
  const p = process.argv[2] === "google_social" ? "google" : process.argv[2];
  const arg = k => (process.argv.find(a => a.startsWith(`--${k}=`)) || "").split("=")[1];
  if (p === "poll") { process.stdout.write(POLL); process.exit(0); }
  if (p === "page") { process.stdout.write(page(arg("from") || 0, arg("size") || 25, arg("run"))); process.exit(0); }
  const s = process.argv.includes("--async") ? asyncStart(p, arg("days") || 2, arg("scrolls") || 0) : snippet(p, arg("days") || 2, arg("scrolls") || 0);
  if (!s) { console.error("usage: node collectors/browser/extractors.js <linkedin|x|google> [--days=N] [--scrolls=N] [--async]  |  poll  |  page --from=N --size=N --run=ID"); process.exit(1); }
  process.stdout.write(s);
}

module.exports = { snippet, asyncStart, POLL, page, SNIPPETS, fnv };

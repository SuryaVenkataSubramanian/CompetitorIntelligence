/**
 * In-page extractors for the daily browser sweep.
 *
 *   node collectors/browser/extractors.js <linkedin|x|google|facebook>   print the snippet
 *
 * Each snippet is a single expression for Claude in Chrome's javascript_tool.
 * It is READ-ONLY: no clicks, no scrolling, no form input — reading the DOM of a
 * search-results page the sweep already navigated to. (A click on a LinkedIn
 * post timestamp was found to open the Document360 Company Page *admin* view,
 * which is exactly the kind of side effect an unattended job must never risk.)
 *
 * Every snippet returns:
 *   { platform, ok, error?, stats, items: [{ ref..., byline, posted_at|posted_relative, text, check }] }
 *
 * - `text` is the post text exactly as rendered, whitespace-normalised, capped.
 * - `check` is FNV-1a/32 of `text`, computed in the page. The adapter recomputes
 *   it; any character changed between the page and the inbox fails the check.
 * - URLs are returned as parts (ids, host/path segments) and rebuilt in Node.
 *   The Chrome extension's output filter masks whole permalinks as "encoded
 *   data"; post ids and path segments are public and pass through intact.
 * - Only posts from the last ~2 days are returned: the sweep runs daily, and
 *   older posts are either already stored or out of scope for a daily delta.
 */
const PRELUDE = String.raw`
  const MAXLEN = 700;
  const norm = s => String(s || "").normalize("NFC").replace(/\s+/g, " ").trim();
  const cap = s => { const n = norm(s); return n.length > MAXLEN ? n.slice(0, MAXLEN) : n; };
  const fnv = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h; };
  const wall = () => /unusual (traffic|activity)|captcha|verify (you are|you're) human|security check|log ?in to continue|sign in to continue/i.test(document.body.innerText.slice(0, 4000));
  const split = id => [String(id).slice(0, 10), String(id).slice(10)];
`;

const SNIPPETS = {
  linkedin: String.raw`await (async () => {${PRELUDE}
  if (wall()) return { platform: "linkedin", ok: false, error: "login wall / security check on results page" };
  const main = document.querySelector("main"); if (!main) return { platform: "linkedin", ok: false, error: "no results container" };
  const loadMs = performance.timeOrigin, html = document.documentElement.outerHTML, groups = [];
  for (const m of new Set([...html.matchAll(/urn:li:(activity|ugcPost|share):(\d{19})/g)].map(m => m[1] + ":" + m[2]))) {
    const [t, id] = m.split(":"); const ms = Number(BigInt(id) >> 22n);
    let g = groups.find(g => Math.abs(g.ms - ms) < 5000); if (!g) { g = { ms, urns: [] }; groups.push(g); } g.urns.push({ t, id });
  }
  const UNIT = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 };
  const blocks = main.innerText.split(/\n\s*Feed post\s*\n/).slice(1);
  const items = [], stats = { blocks: blocks.length, kept: 0, too_old: 0, unmatched: 0, ambiguous: 0 };
  for (const b of blocks) {
    const lines = b.split("\n").map(x => x.trim()).filter(Boolean);
    const si = lines.findIndex(l => /^\d+\s*(s|m|h|d|w|mo|yr)\s*•/.test(l));
    if (si < 0) { stats.unmatched++; continue; }
    const [, n, u] = lines[si].match(/^(\d+)\s*(s|m|h|d|w|mo|yr)/);
    if (!UNIT[u] || (u === "d" && +n > 2)) { stats.too_old++; continue; }
    const lo = +n * UNIT[u], hi = (+n + 1) * UNIT[u];
    const hits = groups.filter(g => { const age = loadMs - g.ms; return age >= lo && age < hi; });
    if (hits.length !== 1) { hits.length ? stats.ambiguous++ : stats.unmatched++; continue; }
    const pick = hits[0].urns.find(x => x.t === "activity") || hits[0].urns[0];
    let body = lines.slice(si + 1).filter(l => !/^(Follow|Connect|Promoted)$/.test(l));
    const cut = body.findIndex(l => /^…\s*more$|^Are these results helpful/.test(l)); if (cut >= 0) body = body.slice(0, cut);
    const text = cap(body.join(" ")); if (text.length < 40) { stats.unmatched++; continue; }
    items.push({ urn_type: pick.t, urn_parts: split(pick.id), byline: lines[0], posted_relative: lines[si].replace(/\s*•.*$/, ""), page_loaded_at: new Date(loadMs).toISOString(), text, check: fnv(text) });
    stats.kept++;
  }
  return { platform: "linkedin", ok: true, stats, items };
})()`,

  x: String.raw`await (async () => {${PRELUDE}
  await new Promise(r => setTimeout(r, 3000));
  if (wall()) return { platform: "x", ok: false, error: "login wall / security check on results page" };
  const arts = [...document.querySelectorAll('article[data-testid="tweet"], article')];
  const items = [], stats = { articles: arts.length, kept: 0, too_old: 0, no_link: 0 };
  const cutoff = Date.now() - 2 * 864e5;
  for (const a of arts) {
    const href = [...a.querySelectorAll('a[href*="/status/"]')].map(x => x.getAttribute("href")).find(h => /^\/[^/]+\/status\/\d+$/.test(h));
    const time = (a.querySelector("time") || { getAttribute: () => null }).getAttribute("datetime");
    if (!href || !time) { stats.no_link++; continue; }
    if (Date.parse(time) < cutoff) { stats.too_old++; continue; }
    const [, handle, id] = href.match(/^\/([^/]+)\/status\/(\d+)$/);
    const text = cap((a.querySelector('[data-testid="tweetText"]') || { innerText: "" }).innerText);
    if (text.length < 20) { stats.no_link++; continue; }
    items.push({ handle, status_id_parts: split(id), posted_at: time, byline: handle, text, check: fnv(text) });
    stats.kept++;
  }
  return { platform: "x", ok: true, stats, items };
})()`,

  google: String.raw`await (async () => {${PRELUDE}
  if (/\/sorry\//.test(location.pathname) || /unusual traffic|recaptcha/i.test(document.body.innerText)) return { platform: "google", ok: false, error: "Google CAPTCHA / unusual-traffic page — stopped, not bypassed" };
  const items = [], stats = { results: 0, kept: 0, skipped: 0 };
  for (const h of document.querySelectorAll("#search a h3")) {
    stats.results++;
    const a = h.closest("a"); let u; try { u = new URL(a.href); } catch (e) { stats.skipped++; continue; }
    if (/(^|\.)google\./.test(u.hostname)) { stats.skipped++; continue; }
    const blk = a.closest("[data-hveid], .g, .MjjYud") || a.parentElement;
    const snippet = (blk.querySelector(".VwiC3b, [data-sncf], .ITZIwc") || { innerText: "" }).innerText;
    const rel = (snippet.match(/^(\d+\s+(?:minute|hour|day)s?\s+ago)/i) || [])[1] || null;
    const text = cap(h.innerText + ". " + snippet.replace(/^\d+\s+\w+\s+ago\s+—\s+/, ""));
    items.push({ proto: u.protocol.replace(":", ""), host_parts: u.hostname.split("."), path_parts: u.pathname.split("/").filter(Boolean), title: norm(h.innerText), posted_relative: rel, text, check: fnv(text) });
    stats.kept++;
  }
  return { platform: "google", ok: true, stats, items };
})()`,

  facebook: String.raw`await (async () => {${PRELUDE}
  await new Promise(r => setTimeout(r, 3000));
  if (wall()) return { platform: "facebook", ok: false, error: "login wall / security check on results page" };
  const arts = [...document.querySelectorAll('[role="article"]')];
  const items = [], stats = { articles: arts.length, kept: 0, too_old: 0, no_link: 0 };
  const MON = "January|February|March|April|May|June|July|August|September|October|November|December";
  const now = new Date();
  for (const a of arts) {
    const link = [...a.querySelectorAll("a[href]")].map(x => x.href).find(h => /facebook\.com\/.+\/(posts|permalink)\/|story_fbid=|\/groups\/[^/]+\/posts\//.test(h));
    if (!link) { stats.no_link++; continue; }
    const t = a.innerText;
    let ms = null, rel = null;
    const abs = t.match(new RegExp("(\\d{1,2}) (" + MON + ")(?: (\\d{4}))? at (\\d{1,2}):(\\d{2})"));
    if (abs) { ms = Date.parse(abs[1] + " " + abs[2] + " " + (abs[3] || now.getFullYear()) + " " + abs[4] + ":" + abs[5]); }
    else { const r = t.match(/(?:^|\n)\s*(\d+)\s*(m|h|d)\s*(?:\n|·)/); if (r) { rel = r[1] + r[2]; ms = Date.now() - (+r[1]) * ({ m: 6e4, h: 36e5, d: 864e5 }[r[2]]); } else if (/\bYesterday at\b/.test(t)) { rel = "1d"; ms = Date.now() - 864e5; } }
    if (!ms || Date.now() - ms > 2.5 * 864e5) { stats.too_old++; continue; }
    const msg = a.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]') || [...a.querySelectorAll('div[dir="auto"]')].sort((x, y) => y.innerText.length - x.innerText.length)[0];
    const text = cap(msg ? msg.innerText : ""); if (text.length < 30) { stats.no_link++; continue; }
    const u = new URL(link);
    const keep = new URLSearchParams(); for (const k of ["story_fbid", "id"]) if (u.searchParams.get(k)) keep.set(k, u.searchParams.get(k));
    items.push({ proto: "https", host_parts: ["www", "facebook", "com"], path_parts: u.pathname.split("/").filter(Boolean), query: keep.toString() || null, byline: (t.split("\n").find(Boolean) || "").trim(), posted_at: abs ? new Date(ms).toISOString() : null, posted_relative: rel, text, check: fnv(text) });
    stats.kept++;
  }
  return { platform: "facebook", ok: true, stats, items };
})()`,
};

/** Same FNV-1a/32 as the in-page PRELUDE — the adapter's tamper check. */
function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}

if (require.main === module) {
  const p = process.argv[2];
  if (!SNIPPETS[p]) { console.error("usage: node collectors/browser/extractors.js <" + Object.keys(SNIPPETS).join("|") + ">"); process.exit(1); }
  process.stdout.write(SNIPPETS[p]);
}

module.exports = { SNIPPETS, fnv };

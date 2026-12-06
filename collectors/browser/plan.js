#!/usr/bin/env node
/**
 * The browser-sweep plan, and the inbox writer the sweep feeds.
 *
 *   node collectors/browser/plan.js [--days=2] [--platform=x] [--start=10]
 *        (--start: Google result offset, for result pages 2+)
 *        print [{brand_id, brand, platform, url, days}]
 *   node collectors/browser/plan.js add <brand> <platform> [--days=2] < result.json
 *   node collectors/browser/plan.js add <brand> <platform> [--days=2] page0.json page1.json ...
 *        append one extractor result (or the pages of one detached result,
 *        see extractors.js page) to collectors/store/browser-inbox/<today>/items.<platform>.json
 *   node collectors/browser/plan.js fail <brand> <platform> <reason...>
 *        record that a search could not be read (CAPTCHA, login wall, timeout)
 *   node collectors/browser/plan.js summary
 *        per-platform counts and failures for today
 *
 * --days sets the lookback window used in each search URL (and by the
 * extractor): 2 for the daily run, 7 or 30 for a backfill.
 *
 * One file per platform, so parallel platform sweeps never overwrite each
 * other's writes (`add` is a read-modify-write).
 *
 * Queries for ambiguous names are scoped to the product so the one results
 * page we read is not spent on "a confluence of factors" or "SEO guru". The
 * verification gate still applies require_context afterwards.
 *
 * Facebook's own post search was tested and dropped: its "recent posts" results
 * mostly did not contain the brand, post text is truncated behind "See more",
 * and the extension masks its permalinks. Facebook and Instagram are covered by
 * google_social instead.
 */
const fs = require("fs");
const path = require("path");
const { allBrands } = require("../lib/brands");
const { STORE_DIR } = require("../lib/store");

const PLATFORMS = ["linkedin", "x", "google", "google_social"];
const QUERY = {
  document360: "Document360",
  confluence: "Confluence Atlassian",
  guru: "getguru",
  zendesk: "Zendesk knowledge base",
  freshdesk: "Freshdesk knowledge base",
  helpscout: "Help Scout",
  proprofs: "ProProfs Knowledge Base",
  madcapflare: "MadCap Flare",
};

// LinkedIn search finds no posts for the domain token "getguru" (people write "Guru"),
// so LinkedIn gets its own query; config/brands.json require_context then drops
// the many non-knowledge-management uses of the word.
const LINKEDIN_QUERY = { guru: "Guru knowledge" };

const IST = 5.5 * 3600e3;
const today = new Date(Date.now() + IST).toISOString().slice(0, 10);
const DIR = path.join(STORE_DIR, "browser-inbox", today);
const arg = (k, d) => { const a = process.argv.find(x => x.startsWith(`--${k}=`)); return a ? a.split("=").slice(1).join("=") : d; };

function quoted(b) {
  const q = QUERY[b.id] || b.name;
  if (q === b.name) return `"${b.name}"`;
  if (q.startsWith(b.name + " ")) return `"${b.name}"` + q.slice(b.name.length);
  return q; // e.g. getguru — a single distinctive token
}

function url(platform, b, days) {
  const e = encodeURIComponent;
  const q = QUERY[b.id] || b.name;
  if (platform === "linkedin") {
    const lq = LINKEDIN_QUERY[b.id] || q;
    const dp = days <= 1 ? "past-24h" : days <= 7 ? "past-week" : "past-month";
    return `https://www.linkedin.com/search/results/content/?keywords=${e(lq)}&datePosted=${e(`"${dp}"`)}&sortBy=%22date_posted%22`;
  }
  if (platform === "x") {
    const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
    return `https://x.com/search?q=${e(quoted(b) + " since:" + since)}&src=typed_query&f=live`;
  }
  const qdr = days <= 1 ? "d" : days <= 7 ? "w" : "m";
  const st = START > 0 ? `&start=${START}` : "";
  if (platform === "google") return `https://www.google.com/search?q=${e(quoted(b))}&tbs=qdr:${qdr}&num=20${st}`;
  if (platform === "google_social") return `https://www.google.com/search?q=${e(quoted(b) + " (site:facebook.com OR site:instagram.com)")}&tbs=qdr:${days <= 7 ? "w" : "m"}&num=20${st}`;
}

function plan(days, only) {
  const out = [];
  for (const b of allBrands()) for (const p of PLATFORMS) {
    if (only && p !== only) continue;
    out.push({ brand_id: b.id, brand: b.name, platform: p, days, url: url(p, b, days) });
  }
  return out;
}

const load = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return d; } };
const statusFile = p => path.join(DIR, `sweep-status.${p}.json`);
function recordStatus(platform, fn) {
  fs.mkdirSync(DIR, { recursive: true });
  const st = load(statusFile(platform), { failures: [], searches: [] });
  fn(st);
  fs.writeFileSync(statusFile(platform), JSON.stringify(st, null, 2));
}

const [cmd, brand, platform, ...rest] = process.argv.slice(2).filter(a => !a.startsWith("--"));
const days = Math.max(1, parseInt(arg("days", "2"), 10) || 2);
const START = Math.max(0, parseInt(arg("start", "0"), 10) || 0);

if (!cmd || cmd === "plan") {
  console.log(JSON.stringify(plan(days, arg("platform", null)), null, 1));
} else if (cmd === "add") {
  let r;
  try {
    const parts = (rest.length ? rest.map(f => fs.readFileSync(f, "utf8")) : [fs.readFileSync(0, "utf8")]).map(t => { const v = JSON.parse(t); return typeof v === "string" ? JSON.parse(v) : v; });
    r = { ...parts[0], ok: parts.every(x => x.ok), error: (parts.find(x => !x.ok) || {}).error, items: parts.flatMap(x => x.items || []) };
  } catch (e) { console.error("input is not the extractor's JSON result: " + e.message); process.exit(1); }
  const keyOf = it => it.urn_parts ? it.urn_parts.join("") : it.status_id_parts ? it.status_id_parts.join("") : JSON.stringify([it.host_parts, it.path_parts]);
  const uniq = new Map(); for (const it of r.items) uniq.set(keyOf(it), it); r.items = [...uniq.values()];
  if (!r.ok) {
    recordStatus(platform, st => st.failures.push({ brand_id: brand, platform, reason: r.error || "extractor returned ok:false", at: new Date().toISOString() }));
    console.log(`recorded failure: ${brand}/${platform}: ${r.error}`);
    process.exit(0);
  }
  fs.mkdirSync(DIR, { recursive: true });
  const itemsFile = path.join(DIR, `items.${platform}.json`);
  const items = load(itemsFile, []);
  const b = allBrands().find(x => x.id === brand);
  const searchUrl = b ? url(platform, b, days) : null;
  let added = 0;
  for (const it of r.items || []) { items.push({ ...it, brand_id: brand, platform, window_days: days, captured_at: new Date().toISOString(), search_url: searchUrl }); added++; }
  fs.writeFileSync(itemsFile, JSON.stringify(items, null, 1));
  recordStatus(platform, st => st.searches.push({ brand_id: brand, platform, days, items: added, stats: r.stats || null, at: new Date().toISOString() }));
  console.log(`${brand}/${platform}: +${added} item(s)  (${platform} file now ${items.length})`);
} else if (cmd === "fail") {
  recordStatus(platform, st => st.failures.push({ brand_id: brand, platform, reason: rest.join(" ") || "unspecified", at: new Date().toISOString() }));
  console.log(`recorded failure: ${brand}/${platform}`);
} else if (cmd === "summary") {
  const by = {}, failures = [];
  const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter(f => /^sweep-status(\..+)?\.json$/.test(f)) : [];
  for (const f of files) {
    const st = load(path.join(DIR, f), { failures: [], searches: [] });
    for (const s of st.searches) { const k = s.platform; by[k] = by[k] || { searches: 0, items: 0 }; by[k].searches++; by[k].items += s.items; }
    failures.push(...st.failures);
  }
  console.log(JSON.stringify({ date: today, by_platform: by, failures }, null, 1));
}

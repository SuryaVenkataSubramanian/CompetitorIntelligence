#!/usr/bin/env node
/**
 * Today's browser-sweep plan, and the inbox writer the sweep feeds.
 *
 *   node collectors/browser/plan.js                      print [{brand_id, platform, url}]
 *   node collectors/browser/plan.js add <brand> <search> < result.json     (search = linkedin | x | google | google_social)
 *        append one extractor result to collectors/store/browser-inbox/<today>/items.json
 *   node collectors/browser/plan.js fail <brand> <platform> <reason...>
 *        record that a search could not be read (CAPTCHA, login wall, timeout)
 *   node collectors/browser/plan.js summary              per-platform counts for today
 *
 * Queries for ambiguous names are scoped to the product so the first results
 * page is not spent on "a confluence of factors" or "SEO guru". The
 * verification gate still applies require_context afterwards; this only
 * improves what the one page we read contains.
 */
const fs = require("fs");
const path = require("path");
const { allBrands } = require("../lib/brands");
const { STORE_DIR } = require("../lib/store");

/* Facebook's own post search was tested and dropped: its "recent posts" results
 * mostly did not contain the brand, post text is truncated behind "See more",
 * and the extension masks its permalinks. Facebook and Instagram are covered by
 * google_social instead, which returns properly linked posts. */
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

const IST = 5.5 * 3600e3;
const today = new Date(Date.now() + IST).toISOString().slice(0, 10);
const DIR = path.join(STORE_DIR, "browser-inbox", today);

function url(platform, q, quoted) {
  const e = encodeURIComponent;
  if (platform === "linkedin") return `https://www.linkedin.com/search/results/content/?keywords=${e(q)}&sortBy=%22date_posted%22`;
  if (platform === "x") return `https://x.com/search?q=${e(quoted)}&src=typed_query&f=live`;
  if (platform === "google") return `https://www.google.com/search?q=${e(quoted)}&tbs=qdr:d&num=20`;
  if (platform === "google_social") return `https://www.google.com/search?q=${e(quoted + " (site:facebook.com OR site:instagram.com)")}&tbs=qdr:w&num=20`;
}

function plan() {
  const out = [];
  for (const b of allBrands()) {
    const q = QUERY[b.id] || b.name;
    // Quote the brand part only; a quoted "Zendesk knowledge base" would demand the exact phrase.
    const quoted = QUERY[b.id] && QUERY[b.id] !== b.name && !QUERY[b.id].startsWith(b.name + " ") ? q : `"${b.name}"` + (q.startsWith(b.name + " ") ? q.slice(b.name.length) : "");
    for (const p of PLATFORMS) out.push({ brand_id: b.id, brand: b.name, platform: p, url: url(p, q, quoted) });
  }
  return out;
}

function load(file, dflt) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return dflt; } }
function readStdin() { try { return fs.readFileSync(0, "utf8"); } catch (_) { return ""; } }

const [cmd, brand, platform, ...rest] = process.argv.slice(2);
if (!cmd || cmd === "plan") {
  console.log(JSON.stringify(plan(), null, 1));
} else if (cmd === "add") {
  fs.mkdirSync(DIR, { recursive: true });
  let r; try { r = JSON.parse(readStdin()); } catch (e) { console.error("stdin is not the extractor's JSON result: " + e.message); process.exit(1); }
  const itemsFile = path.join(DIR, "items.json");
  const items = load(itemsFile, []);
  const searchUrl = (plan().find(x => x.brand_id === brand && x.platform === platform) || {}).url || null;
  if (!r.ok) {
    const st = load(path.join(DIR, "sweep-status.json"), { failures: [], searches: [] });
    st.failures.push({ brand_id: brand, platform, reason: r.error || "extractor returned ok:false", at: new Date().toISOString() });
    fs.writeFileSync(path.join(DIR, "sweep-status.json"), JSON.stringify(st, null, 2));
    console.log(`recorded failure: ${brand}/${platform}: ${r.error}`);
    process.exit(0);
  }
  let added = 0;
  for (const it of r.items || []) { items.push({ ...it, brand_id: brand, platform, captured_at: new Date().toISOString(), search_url: searchUrl }); added++; }
  fs.writeFileSync(itemsFile, JSON.stringify(items, null, 1));
  const st = load(path.join(DIR, "sweep-status.json"), { failures: [], searches: [] });
  st.searches.push({ brand_id: brand, platform, items: added, stats: r.stats || null, at: new Date().toISOString() });
  fs.writeFileSync(path.join(DIR, "sweep-status.json"), JSON.stringify(st, null, 2));
  console.log(`${brand}/${platform}: +${added} item(s)  (inbox now ${items.length})`);
} else if (cmd === "fail") {
  fs.mkdirSync(DIR, { recursive: true });
  const st = load(path.join(DIR, "sweep-status.json"), { failures: [], searches: [] });
  st.failures.push({ brand_id: brand, platform, reason: rest.join(" ") || "unspecified", at: new Date().toISOString() });
  fs.writeFileSync(path.join(DIR, "sweep-status.json"), JSON.stringify(st, null, 2));
  console.log(`recorded failure: ${brand}/${platform}`);
} else if (cmd === "summary") {
  const st = load(path.join(DIR, "sweep-status.json"), { failures: [], searches: [] });
  const by = {};
  for (const s of st.searches) { by[s.platform] = by[s.platform] || { searches: 0, items: 0 }; by[s.platform].searches++; by[s.platform].items += s.items; }
  console.log(JSON.stringify({ date: today, by_platform: by, failures: st.failures }, null, 1));
}

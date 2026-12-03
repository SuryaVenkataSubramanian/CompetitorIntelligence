#!/usr/bin/env node
/**
 * Daily mention analysis — the "what happened yesterday, and is it unusual"
 * view, correlated against the last 7 and last 30 days.
 *
 *   node collectors/daily-analysis.js            analyse for today (IST)
 *   node collectors/daily-analysis.js --date=2026-12-03
 *
 * Writes:
 *   data/daily-latest.json         served to the dashboard via /api/data
 *   data/daily/<date>.json         history, one file per day
 *   data/daily/<date>.md           the human-readable report
 *
 * RULES
 * -----
 * - Only isVerified() records count — the same gate as every other figure.
 * - A record's day is its publication date when that is known exactly, else the
 *   day OUR collector first saw it. Every count says which basis it used
 *   (`published` vs `discovered`), because "posted yesterday" and "we found it
 *   yesterday" are different facts.
 * - Days are IST calendar days (the business runs in IST; the sweep runs 10:00 IST).
 * - The headline day is YESTERDAY: at 10:00 IST today is only ten hours old,
 *   so it is reported separately as "today so far", never compared as a full day.
 * - Sentiment counts include only classified records; unclassified is its own number.
 */
const fs = require("fs");
const path = require("path");
const { loadMentions, readJson, STORE_DIR } = require("./lib/store");
const { isVerified } = require("./lib/record");
const { allBrands, brandOrder } = require("./lib/brands");

const ROOT = path.join(__dirname, "..");
const DATA = path.join(ROOT, "data");
const IST_MS = 5.5 * 3600e3;

const arg = (k, d) => { const a = process.argv.find(x => x.startsWith(`--${k}=`)); return a ? a.split("=")[1] : d; };
const istDay = ms => new Date(ms + IST_MS).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);

function platformOf(r) {
  const p = r.extra && r.extra.platform;
  if (p) return p === "google" ? "google" : p;
  if (/reddit\.com/i.test(r.url || "")) return "reddit";
  if (["linkedin", "x", "facebook", "youtube", "instagram"].includes(r.channel)) return r.channel;
  if (r.channel === "blog") return "blog";
  if (r.channel === "event") return "event";
  return "web";
}

function dayOf(r) {
  if (r.published_at && r.date_confidence === "exact") {
    return { day: String(r.published_at).slice(0, 10), basis: "published" };
  }
  if (r.first_seen) return { day: istDay(new Date(r.first_seen).getTime()), basis: "discovered" };
  return { day: null, basis: "undated" };
}

const blank = () => ({ total: 0, published: 0, discovered: 0, positive: 0, neutral: 0, negative: 0, unclassified: 0, platforms: {} });
function add(b, r, basis) {
  b.total++; b[basis]++;
  if (["positive", "neutral", "negative"].includes(r.sentiment)) b[r.sentiment]++; else b.unclassified++;
  const p = platformOf(r); b.platforms[p] = (b.platforms[p] || 0) + 1;
}

function analyse(today) {
  const yesterday = addDays(today, -1);
  const w7 = [addDays(today, -7), yesterday];      // 7 complete days ending yesterday
  const p7 = [addDays(today, -14), addDays(today, -8)];
  const w30 = [addDays(today, -30), yesterday];
  const inR = (d, [a, b]) => d && d >= a && d <= b;

  const store = loadMentions();
  const verified = store.records.filter(isVerified);
  const brands = allBrands();
  const order = (typeof brandOrder === "function" ? brandOrder() : brands.map(b => b.id));

  const out = {};
  for (const id of order) out[id] = { today_so_far: blank(), yesterday: blank(), last7: blank(), prior7: blank(), last30: blank(), new_items: [] };

  const newCutoff = Date.now() - 26 * 3600e3; // what the last daily run added
  for (const r of verified) {
    const b = out[r.brand_id]; if (!b) continue;
    const { day, basis } = dayOf(r);
    if (!day) continue;
    if (day === today) add(b.today_so_far, r, basis);
    if (day === yesterday) add(b.yesterday, r, basis);
    if (inR(day, w7)) add(b.last7, r, basis);
    if (inR(day, p7)) add(b.prior7, r, basis);
    if (inR(day, w30)) add(b.last30, r, basis);
    if (r.first_seen && new Date(r.first_seen).getTime() >= newCutoff) {
      b.new_items.push({ title: r.title || null, url: r.url, platform: platformOf(r), day, basis, sentiment: r.sentiment || "unclassified", author: r.author || null });
    }
  }

  const tot7 = order.reduce((s, id) => s + out[id].last7.total, 0);
  const tot30 = order.reduce((s, id) => s + out[id].last30.total, 0);
  const brandsOut = order.map(id => {
    const o = out[id];
    const avg7 = +(o.last7.total / 7).toFixed(2);
    const avg30 = +(o.last30.total / 30).toFixed(2);
    const y = o.yesterday.total;
    const signal =
      y >= 3 && y >= 2 * Math.max(avg30, 0.5) ? "spike"
        : o.last30.total >= 10 && y === 0 && avg30 >= 1 ? "quiet"
          : "normal";
    const wow = o.prior7.total ? Math.round((o.last7.total - o.prior7.total) / o.prior7.total * 100) : null;
    const classified7 = o.last7.positive + o.last7.neutral + o.last7.negative;
    o.new_items.sort((a, b) => String(b.day).localeCompare(String(a.day)));
    return {
      id, name: (brands.find(b => b.id === id) || {}).name || id,
      yesterday: o.yesterday, today_so_far: o.today_so_far, last7: o.last7, prior7_total: o.prior7.total, last30: o.last30,
      avg_per_day_7: avg7, avg_per_day_30: avg30,
      yesterday_vs_avg30: avg30 ? +(y / avg30).toFixed(2) : null,
      week_over_week_pct: wow,
      share_of_voice_7: tot7 ? +(o.last7.total / tot7 * 100).toFixed(1) : 0,
      share_of_voice_30: tot30 ? +(o.last30.total / tot30 * 100).toFixed(1) : 0,
      net_sentiment_7: classified7 ? Math.round((o.last7.positive - o.last7.negative) / classified7 * 100) : null,
      signal,
      new_items: o.new_items.slice(0, 25),
      new_items_count: o.new_items.length,
    };
  });

  const runs = readJson(path.join(STORE_DIR, "daily-runs.json"), { runs: [] });
  const lastRun = (runs.runs || []).slice(-1)[0] || null;

  return {
    generated_at: new Date().toISOString(),
    timezone: "Asia/Kolkata",
    date: today,
    windows: { yesterday, today_so_far: today, last7: w7, prior7: p7, last30: w30 },
    basis_note: "Day = exact publication date when known, otherwise the day our collector first saw it. Each count splits published vs discovered.",
    totals: { last7: tot7, last30: tot30 },
    brands: brandsOut,
    run: lastRun,
  };
}

function markdown(a) {
  const L = [];
  L.push(`# Daily mention analysis — ${a.date} (IST)`, "");
  if (a.run) {
    const failed = (a.run.steps || []).filter(s => !s.ok && !s.skipped);
    L.push(failed.length ? `**Run status: ${failed.length} step(s) FAILED** — ${failed.map(s => s.name).join(", ")}` : "**Run status: all steps succeeded**", "");
  }
  L.push(`Complete day analysed: **${a.windows.yesterday}**. 7-day window ${a.windows.last7.join(" → ")}, 30-day ${a.windows.last30.join(" → ")}.`, "");
  L.push("| Brand | Yesterday | Today so far | 7d | 30d | avg/day 7d | avg/day 30d | WoW | SoV 7d | Net sent. 7d | Signal |");
  L.push("|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|---|");
  for (const b of a.brands) {
    L.push(`| ${b.name} | ${b.yesterday.total} | ${b.today_so_far.total} | ${b.last7.total} | ${b.last30.total} | ${b.avg_per_day_7} | ${b.avg_per_day_30} | ${b.week_over_week_pct == null ? "–" : b.week_over_week_pct + "%"} | ${b.share_of_voice_7}% | ${b.net_sentiment_7 == null ? "–" : b.net_sentiment_7} | ${b.signal} |`);
  }
  L.push("");
  const spikes = a.brands.filter(b => b.signal === "spike");
  if (spikes.length) {
    L.push("## Spikes", "");
    for (const b of spikes) L.push(`- **${b.name}**: ${b.yesterday.total} mentions yesterday vs ${b.avg_per_day_30}/day 30-day average (${b.yesterday_vs_avg30}×). Platforms: ${Object.entries(b.yesterday.platforms).map(([k, v]) => `${k} ${v}`).join(", ")}`);
    L.push("");
  }
  L.push("## New mentions found in this run", "");
  for (const b of a.brands.filter(x => x.new_items_count)) {
    L.push(`### ${b.name} (${b.new_items_count})`, "");
    for (const it of b.new_items.slice(0, 10)) L.push(`- [${it.platform}] ${it.title ? it.title.replace(/\|/g, "/") : it.url} — ${it.day} (${it.basis}), ${it.sentiment} — ${it.url}`);
    L.push("");
  }
  if (!a.brands.some(x => x.new_items_count)) L.push("_No new verified mentions were added by this run._", "");
  L.push("---", a.basis_note);
  return L.join("\n");
}

if (require.main === module) {
  const today = arg("date", istDay(Date.now()));
  const a = analyse(today);
  fs.mkdirSync(path.join(DATA, "daily"), { recursive: true });
  fs.writeFileSync(path.join(DATA, "daily-latest.json"), JSON.stringify(a, null, 2));
  fs.writeFileSync(path.join(DATA, "daily", `${today}.json`), JSON.stringify(a, null, 2));
  fs.writeFileSync(path.join(DATA, "daily", `${today}.md`), markdown(a));
  console.log(`  ✓ data/daily-latest.json, data/daily/${today}.{json,md}`);
  for (const b of a.brands) console.log(`    ${b.name.padEnd(24)} yday ${String(b.yesterday.total).padStart(3)}  7d ${String(b.last7.total).padStart(4)}  30d ${String(b.last30.total).padStart(4)}  ${b.signal}`);
}

module.exports = { analyse, markdown };

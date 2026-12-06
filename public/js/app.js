/* ==========================================================================
   Document360 — Competitive Intelligence

   Rendering rules this file obeys, because they are what make the dashboard
   usable for a business decision:

   1. A number is only shown if it was computed from verified records. Where a
      figure is a floor rather than a total, the caveat is rendered next to it —
      not buried in a footnote.
   2. Date ranges filter on verified publication dates only. Records with no
      provable date are surfaced as a separate "undated" count, never folded
      into the current range.
   3. Sentiment has FOUR states: positive, negative, neutral, unclassified.
      Unclassified is never displayed as neutral and never counted in a
      sentiment percentage.
   4. A channel with no credential renders as "not connected" with the exact
      blocker — never as zero, because zero implies "we looked and found none".
   5. Every mention exposes its evidence excerpt, its link health, and how its
      date and sentiment were derived.
   ========================================================================== */

let DATA = null;

/* ---------------------------------------------------------------- helpers */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const store = {
  g: k => { try { return localStorage.getItem(k); } catch (e) { return null; } },
  s: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
};
const pct = (n, d) => (d ? Math.round((n / d) * 100) : null);
const fmtDate = s => {
  if (!s) return "no date";
  const d = new Date(s + "T00:00:00Z");
  return isNaN(d) ? s : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
};
const fmtDateTime = s => {
  if (!s) return "—";
  const d = new Date(s);
  return isNaN(d) ? s : d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
};

const CHANNEL_ICONS = {
  linkedin: '<path d="M4.98 3.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5zM3 9h4v12H3zM10 9h3.8v1.7c.5-1 1.8-2 3.7-2 2.7 0 4.5 1.7 4.5 5.3V21h-4v-6.2c0-1.6-.6-2.6-2-2.6-1.2 0-1.9.8-2.2 1.6-.1.3-.1.7-.1 1V21h-4z"/>',
  blog: '<path d="M4 11a9 9 0 0 1 9 9M4 4a16 16 0 0 1 16 16"/><circle cx="5" cy="19" r="1.5" fill="currentColor" stroke="none"/>',
  web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18 15 15 0 0 1 0-18z"/>',
  video: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9l5 3-5 3z" fill="currentColor" stroke="none"/>',
  x: '<path d="M4 4l16 16M20 4L4 20"/>',
  event: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18M8 15h3"/>',
};
function chIcon(id, size = 15) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${id === "linkedin" ? "currentColor" : "none"}" stroke="${id === "linkedin" ? "none" : "currentColor"}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${CHANNEL_ICONS[id] || CHANNEL_ICONS.web}</svg>`;
}
const chLabel = id => (DATA.meta.channels.find(c => c.id === id) || { label: id }).label;
const brandName = id => (DATA.brands[id] || { name: id }).name;
const favLetter = d => (d || "?").replace(/^www\./, "").charAt(0).toUpperCase();

/* ------------------------------------------------------------------ state */
/**
 * Tabs, deliberately few. The old "Overview" tab stacked KPI tiles, a
 * share-of-voice bar chart, a sentiment donut, a channel grid, a caveat banner, an
 * integrity strip and a latest-mentions list on one screen — which is what made
 * the dashboard feel complicated. Mentions is now the landing page and carries the
 * one summary that matters (the brand x channel matrix); everything else moved
 * behind a tab or was dropped.
 */
const TABS = [
  { id: "mentions", label: "Mentions" },
  { id: "daily", label: "Daily" },
  { id: "competitors", label: "New Competitors" },
  // Placed straight after New Competitors because it answers the question that
  // tab raises: now that we know who they are, where are they losing?
  { id: "opportunities", label: "Competitors — Negative Mentions — Opportunities" },
  { id: "ai", label: "AI Visibility" },
  { id: "recommendations", label: "Recommendations" },
  { id: "sources", label: "Data quality" },
  { id: "settings", label: "Settings" },
];
const RANGE_LABELS = { 7: "Last 7 days", 30: "Last 30 days", 90: "Last 90 days", 365: "Last 365 days", all: "All dated + undated" };

let STATE = {
  view: "mentions",
  brand: "document360",
  range: 90,
  channels: [],
  sentiments: [],
  page: 1,
  sort: "recent",
  includeDiscovered: true,   // ranges use published-else-discovered by default
  recType: "all",
  recOwner: "all",
  /* Recommendations come from two engines and the reader must be able to tell
   * which they are looking at.
   *   stored  a Claude pass over the whole evidence store - strategic, and
   *           static, because regenerating it needs a person to run a queue.
   *   live    computed now from the mention store for a window, so a Refresh
   *           button has something real to refresh. */
  recMode: "stored",
  recDays: 7,
};
const brand = () => DATA.brands[STATE.brand];

/* ------------------------------------------------------- filtering (real) */

/**
 * Range test on the EFFECTIVE date (published where proven, else the date our
 * collector first saw it). Filtering on publication date alone hid a third of the
 * dataset, because most search-discovered pages expose no machine-readable date.
 * Each row still shows which basis it used.
 */
function inRange(m) {
  const d = m.effective_days_ago;
  if (d == null) return true; // no axis at all — never silently dropped
  if (STATE.range === "all") return true;
  if (!STATE.includeDiscovered && m.date_basis === "discovered") {
    // User asked for publication dates only.
    return m.days_ago != null && m.days_ago <= STATE.range;
  }
  return d <= STATE.range;
}

/**
 * `excludeChannelFilter` exists because of a real bug: the channel-count cards
 * were computed from the same filtered set they control, so selecting "Videos"
 * made every other channel read 0 — and a 0 with a caveat note rendered as
 * "not connected". A channel's own count must never depend on the channel filter.
 */
function filtered(brandId, { excludeChannelFilter = false } = {}) {
  const b = DATA.brands[brandId || STATE.brand];
  if (!b) return [];
  let ms = (b.mentions || []).filter(inRange);
  if (STATE.channels.length && !excludeChannelFilter) {
    ms = ms.filter(m => STATE.channels.includes(m.channel));
  }
  if (STATE.sentiments.length) {
    ms = ms.filter(m => STATE.sentiments.includes(m.sentiment || "unclassified"));
  }
  ms.sort((a, c) => {
    const av = a.effective_days_ago, cv = c.effective_days_ago;
    if (av == null && cv == null) return 0;
    if (av == null) return 1;
    if (cv == null) return -1;
    return STATE.sort === "oldest" ? cv - av : av - cv;
  });
  return ms;
}

/** Counts across all 7 brands for the current range/filters — share of voice. */
function allBrandCounts() {
  return DATA.meta.brand_order.map(id => ({
    id,
    name: brandName(id),
    value: filtered(id).length,
    hi: id === STATE.brand,
  }));
}

/* ----------------------------------------------------------------- charts */
function hbars(rows, { fmt = x => x, note = null } = {}) {
  const max = Math.max(1, ...rows.map(r => r.value));
  if (!rows.length) return emptyMini("Nothing to chart in this range");
  return `<div class="bars">${rows.map(r => `<div class="bar-row">
    <span class="nm ${r.hi ? "hi" : ""}" title="${esc(r.label || r.name)}">${esc(r.label || r.name)}</span>
    <span class="track"><span class="fill ${r.hi ? "" : "mut"}" style="width:${((r.value / max) * 100).toFixed(1)}%"></span></span>
    <span class="n tnum">${fmt(r.value)}</span></div>`).join("")}</div>
    ${note ? `<p class="chart-note">${esc(note)}</p>` : ""}`;
}

function donut(segs, centerVal, centerLab) {
  const tot = segs.reduce((a, s) => a + s.v, 0);
  if (!tot) return emptyMini("No classified records in range");
  let acc = 0;
  const stops = segs.filter(s => s.v > 0).map(s => {
    const from = (acc / tot) * 360, to = ((acc + s.v) / tot) * 360;
    acc += s.v;
    return `${s.c} ${from}deg ${to}deg`;
  });
  return `<div class="donut-wrap">
    <div class="donut" style="background:conic-gradient(${stops.join(",")})"><div class="cen"><b>${centerVal}</b><span>${esc(centerLab)}</span></div></div>
    <div class="dleg">${segs.map(s => `<span><i style="background:${s.c}"></i>${esc(s.l)}<b>${s.v}</b></span>`).join("")}</div>
  </div>`;
}

/**
 * A banner naming how old a panel's data is.
 *
 * The mention pipeline runs on a cron; nothing else does. Without this the
 * dashboard showed AI-visibility numbers measured 42 days ago next to mentions
 * collected an hour ago, with nothing to distinguish them — and a reader who
 * cannot tell fresh from stale is right to distrust both.
 *
 * Silent under a week: a panel refreshed on a weekly cadence is not stale, and
 * a banner on every panel all the time is a banner nobody reads.
 */
function stalenessBanner(panelKey, howToRefresh) {
  const panels = (DATA.meta.data_freshness && DATA.meta.data_freshness.panels) || {};
  const p = panels[panelKey];
  if (!p || p.age_days == null || p.age_days < 7) return "";

  const severe = p.age_days >= 21;
  return `<div class="cav ${severe ? "warn" : "info"}" style="margin-bottom:14px">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>
    <span><b>This panel is ${p.age_days} days old.</b> Measured ${esc(fmtDate(String(p.as_of).slice(0, 10)))}${
      severe ? " — old enough that it describes a different week than the Mentions tab does." : "."
    } It is real data that was collected then, not an estimate of now.${
      howToRefresh ? " To refresh: " + esc(howToRefresh) : ""
    }</span>
  </div>`;
}

function emptyMini(msg) {
  return `<div class="empty mini"><p>${esc(msg)}</p></div>`;
}

/**
 * Notes attached to a channel. Having a note does NOT mean the channel is
 * disconnected — Blogs and Web both carry coverage notes and work perfectly well.
 * Conflating the two rendered working channels as "not connected".
 */
function channelNotes(channelId) {
  const cav = (DATA.meta.caveats && DATA.meta.caveats.by_channel) || {};
  const dormant = (DATA.meta.caveats && DATA.meta.caveats.dormant) || [];
  const notes = cav[channelId] || [];
  /* Map a channel to the adapter whose dormancy explains it.
   *
   * This used to name `linkedin` and `x_twikit` — two credential-driven
   * adapters that have since been deleted, because neither ever collected.
   * A stale mapping here is not harmless: it is how a channel served by a
   * perfectly healthy route gets a "not connected" note attached to it. */
  const CHANNEL_ADAPTER = {
    linkedin: "linkedin_serpapi",
    x: "x_twitterapi",
    blog: "blogfeed",
    web: "searxng",
  };
  const rel = dormant.find(d => d.adapter === CHANNEL_ADAPTER[channelId]);
  if (!notes.length && !rel) return null;
  return { notes, dormant: rel };
}

/**
 * Is this channel genuinely unable to produce data at all?
 * Judged on whether the channel has ANY records across the whole dataset — not on
 * the current filter. A channel with 85 records total is connected, even if the
 * active range happens to contain none of them.
 */
function channelConnected(channelId) {
  for (const id of DATA.meta.brand_order) {
    const b = DATA.brands[id];
    if ((b.stats.by_channel || {})[channelId] > 0) return true;
  }
  return false;
}

function channelStatusChip(channelId, count) {
  if (count > 0) return "";
  if (!channelConnected(channelId)) return `<span class="chip nc">no source connected</span>`;

  /* Connected, and nothing in the current filter. Say WHEN it was last asked,
   * because "we looked on Thursday and found nothing" and "nobody has looked
   * since Thursday" are different facts that render as the same zero — and
   * that ambiguity is exactly what makes a reader distrust the number. */
  const fr = (DATA.meta.data_freshness || {});
  const swept = fr.last_live_sweep || fr.last_successful_sync || null;
  const when = swept ? ` · last swept ${fmtDateTime(swept)}` : "";
  return `<span class="chip zero" title="This channel has a working source and returned nothing for the selected range${when}. It is a measured zero, not an unqueried one.">none in range</span>`;
}

/* -------------------------------------------------------------- caveat UI */
function caveatBanner() {
  const c = DATA.meta.caveats || {};
  const items = [];
  (c.global || []).forEach(t => items.push({ sev: "warn", text: t }));
  const rangeNotes = (c.by_range && c.by_range[STATE.range]) || [];
  rangeNotes.forEach(t => items.push({ sev: "info", text: t }));
  if (!items.length) return "";
  return `<div class="caveats">${items.map(i => `<div class="cav ${i.sev}">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>
    <span>${esc(i.text)}</span></div>`).join("")}</div>`;
}

function integrityStrip() {
  const i = DATA.meta.integrity;
  const unclass = i.sentiment_unclassified;
  return `<div class="istrip">
    <span><b>${i.verified_records}</b> verified records</span>
    <span><b>${i.with_exact_date}</b> with a proven date</span>
    <span class="${i.without_date ? "amber" : ""}"><b>${i.without_date}</b> undated <em>(excluded from ranges)</em></span>
    <span class="${i.links_broken ? "amber" : ""}"><b>${i.links_verified_working}</b>/${i.verified_records} links verified live</span>
    <span class="${unclass ? "amber" : ""}"><b>${i.sentiment_classified}</b> sentiment-classified${unclass ? ` <em>(${unclass} pending)</em>` : ""}</span>
    <button class="linky" data-goto="sources">How this is verified →</button>
  </div>`;
}

/* --------------------------------------------------------- view: overview */
function viewOverview() {
  const b = brand();
  const ms = filtered();
  // Channel counts come from the set WITHOUT the channel filter, so selecting one
  // channel cannot zero the others (which previously rendered them "not connected").
  const msNoChan = filtered(null, { excludeChannelFilter: true });
  const chCounts = DATA.meta.channels.map(c => ({
    id: c.id,
    label: c.label,
    value: msNoChan.filter(m => m.channel === c.id).length,
    total: (b.stats.by_channel || {})[c.id] || 0,
  }));
  const sent = { positive: 0, negative: 0, neutral: 0, unclassified: 0 };
  ms.forEach(m => sent[m.sentiment || "unclassified"]++);
  const classified = sent.positive + sent.negative + sent.neutral;
  const share = allBrandCounts().sort((a, c) => c.value - a.value);
  const shareTotal = share.reduce((a, s) => a + s.value, 0);
  const myShare = pct(ms.length, shareTotal);
  const aiSum = DATA.ai && DATA.ai.claude && DATA.ai.claude.summary ? DATA.ai.claude.summary[STATE.brand] : null;

  return `
  <h1 class="vh">${esc(b.name)} — competitive snapshot</h1>
  <p class="vsub">Every figure below is computed only from records whose source page was fetched, whose brand mention was confirmed in that page's text, and which carry an auditable excerpt. ${esc(RANGE_LABELS[STATE.range])}.</p>
  ${integrityStrip()}
  ${caveatBanner()}

  <div class="kpis">
    <div class="card kpi">
      <div class="l">Verified mentions</div>
      <div class="v tnum">${ms.length}</div>
      <div class="d">${esc(RANGE_LABELS[STATE.range])}${b.stats.undated ? ` · ${b.stats.undated} undated excluded` : ""}</div>
    </div>
    <div class="card kpi">
      <div class="l">Share of voice</div>
      <div class="v tnum">${myShare == null ? "—" : myShare + "%"}</div>
      <div class="d">of ${shareTotal} mentions across all 7 tracked products</div>
    </div>
    <div class="card kpi">
      <div class="l">Sentiment</div>
      ${classified
        ? `<div class="v tnum"><span style="color:var(--pos)">${sent.positive}</span><small style="color:var(--ink-3)"> / </small><span style="color:var(--neg)">${sent.negative}</span></div>
           <div class="d">${pct(sent.positive, classified)}% positive of ${classified} classified${sent.unclassified ? ` · ${sent.unclassified} unclassified` : ""}</div>`
        : `<div class="v" style="font-size:20px;color:var(--ink-3)">unclassified</div>
           <div class="d">${sent.unclassified} record(s) awaiting Claude classification</div>`}
    </div>
    <div class="card kpi">
      <div class="l">Share of Claude answers</div>
      ${aiSum && aiSum.share_pct != null
        ? `<div class="v tnum" style="color:var(--brand)">${aiSum.share_pct}%</div>
           <div class="d">named in ${aiSum.present_in}/${aiSum.prompts_measured} buyer prompts${aiSum.median_position ? ` · median rank ${aiSum.median_position}` : ""}</div>`
        : `<div class="v" style="font-size:20px;color:var(--ink-3)">not measured</div>
           <div class="d">run <code>/refresh-intel</code> to measure</div>`}
    </div>
  </div>

  <div class="grid2">
    <div class="card panel">
      <div class="panel-h"><h2>Share of voice — all 7 products</h2><span class="hint">${esc(RANGE_LABELS[STATE.range])}</span></div>
      ${hbars(share.map(s => ({ label: s.name, value: s.value, hi: s.hi })), {
        note: "Verified mentions per product in this range. Confluence and Guru counts apply name-disambiguation, so generic uses of those words are excluded.",
      })}
    </div>
    <div class="card panel">
      <div class="panel-h"><h2>Sentiment mix</h2><span class="hint">${classified} classified</span></div>
      ${donut(
        [
          { l: "Positive", v: sent.positive, c: "var(--pos)" },
          { l: "Neutral", v: sent.neutral, c: "var(--neu)" },
          { l: "Negative", v: sent.negative, c: "var(--neg)" },
        ],
        classified ? pct(sent.positive, classified) + "%" : "—",
        "positive"
      )}
      ${sent.unclassified ? `<p class="chart-note">${sent.unclassified} record(s) are unclassified and excluded from this chart — "unknown" is not the same as "neutral".</p>` : ""}
    </div>
  </div>

  <div class="card panel" style="margin-top:14px">
    <div class="panel-h"><h2>Channel coverage</h2><span class="hint">the six tracked channels</span></div>
    <div class="chgrid">
      ${chCounts.map(c => {
        const connected = channelConnected(c.id);
        return `<button class="chcard ${STATE.channels.includes(c.id) ? "on" : ""} ${connected ? "" : "dead"}" data-chan="${c.id}"
          title="${connected ? `${c.value} in range · ${c.total} tracked all-time` : "no source connected for this channel"}">
          <span class="chico">${chIcon(c.id, 17)}</span>
          <span class="chlab">${esc(c.label)}</span>
          <span class="chval tnum">${connected ? c.value : "—"}</span>
          ${c.total > c.value ? `<span class="chall">${c.total} all-time</span>` : ""}
          ${channelStatusChip(c.id, c.value)}
        </button>`;
      }).join("")}
    </div>
    ${renderChannelNotes(chCounts)}
  </div>

  <div class="card panel" style="margin-top:14px">
    <div class="panel-h"><h2>Latest verified mentions</h2><button class="pill" data-goto="mentions">View all →</button></div>
    <div class="mentions">${ms.slice(0, 5).map(miniMention).join("") || emptyMini("No verified mentions in this range.")}</div>
  </div>`;
}

function renderChannelNotes(chCounts) {
  const out = [];
  for (const c of chCounts) {
    const nc = channelNotes(c.id);
    if (!nc) continue;

    // A channel that is producing data is NOT blocked. Previously an absent
    // LinkedIn cookie was rendered as "Blocked by: LINKEDIN_LI_AT not set" while
    // the channel was in fact returning records via SearXNG — alarming and wrong.
    // When data is flowing, the missing credential is optional enrichment
    // (engagement metrics), so it is presented that way.
    const hasData = c.total > 0;
    const blockers = nc.dormant ? nc.dormant.blockers : [];
    const how = nc.dormant ? nc.dormant.how_to_enable : null;

    out.push(`<div class="chnote ${hasData ? "" : "blocked"}">
      <b>${chIcon(c.id, 13)} ${esc(c.label)}
        ${hasData ? `<span class="chip ok">collecting</span>` : `<span class="chip bad">no data</span>`}</b>
      ${nc.notes.map(n => `<span>${esc(n)}</span>`).join("")}
      ${blockers.length
        ? hasData
          ? `<span class="how"><b>Optional enrichment not connected:</b> ${blockers.map(esc).join(" · ")}
             — this channel is already collecting without it; adding it would add engagement metrics only.</span>`
          : `<span class="blk"><b>Blocked:</b> ${blockers.map(esc).join(" · ")}</span>`
        : ""}
      ${how ? `<span class="how">${hasData ? "If you want the extra metrics" : "To enable"}: ${esc(how)}</span>` : ""}
    </div>`);
  }
  return out.length ? `<div class="chnotes">${out.join("")}</div>` : "";
}

function miniMention(m) {
  return `<div class="minim">
    <span class="m-fav sm">${favLetter(m.domain)}</span>
    <div class="minim-b">
      <a href="${esc(m.url)}" target="_blank" rel="noopener noreferrer">${esc(m.title || m.url)}</a>
      <div class="m-meta">
        <b>${esc(m.domain || "—")}</b><span class="sep">·</span>${chIcon(m.channel, 12)} ${esc(chLabel(m.channel))}
        <span class="sep">·</span>${dateCell(m)}
        <span class="sep">·</span>${sentBadge(m)}
        ${m.link_ok ? "" : '<span class="sep">·</span><span class="badge warn dot">link unreachable</span>'}
      </div>
    </div>
  </div>`;
}

/**
 * One date cell, always stating which axis produced it. A proven publication date
 * and a "we first saw this" date are different claims, so they must not render
 * identically — a reader has to be able to tell them apart at a glance.
 */
function dateCell(m) {
  if (m.date_basis === "published") {
    return `<span title="Publication date, proven from the page (${esc(m.date_method || "unknown")})">${fmtDate(m.date)}</span>`;
  }
  if (m.date_basis === "discovered") {
    return `<span class="disc" title="This page exposes no machine-readable publication date. Shown is when our collector first recorded the mention.">first seen ${fmtDate(m.first_seen)}</span>`;
  }
  return '<em class="undated" title="No date of any kind available">no date</em>';
}

/**
 * Verification grade. Three states that must stay visually distinct, because a
 * fact we fetched and a label a provider asserted are different evidence:
 *   verified  - we fetched the URL and confirmed the brand in its text
 *   provider  - an API asserted it; we did not independently re-fetch
 *   unverified
 */
function verifChip(m) {
  if (m.live_unsaved) {
    return '<span class="chip live" title="Found and verified by the sweep you just ran. It is shown now; the collection runner is saving it, and it becomes a regular row after the redeploy.">live · saving</span>' + verifChipBase(m);
  }
  return verifChipBase(m);
}
function verifChipBase(m) {
  const s = m.verification_status;
  if (s === "verified") {
    return '<span class="chip ok" title="We fetched this URL and confirmed the brand appears in the page text.">verified</span>';
  }
  if (s === "provider") {
    return `<span class="chip prov" title="Asserted by ${esc(m.api_source || "the API")}; the URL was not independently re-fetched by us.">provider-reported</span>`;
  }
  return '<span class="chip warn" title="Not independently verified.">unverified</span>';
}

function sentBadge(m) {
  if (!m.sentiment) return '<span class="badge unc dot">unclassified</span>';
  const cls = m.sentiment === "positive" ? "pos" : m.sentiment === "negative" ? "neg" : "neu";
  return `<span class="badge ${cls} dot">${esc(m.sentiment)}</span>`;
}

/* --------------------------------------------------------- view: mentions */
const PER_PAGE = 10;

/**
 * THE main view: who is being mentioned, where, and what was said.
 *
 * One matrix (all brands x all channels), one row of filters, one list. No KPI
 * tiles, no donut, no bar chart — the matrix already answers "who leads where",
 * and the list answers "what was actually said".
 */
/* ------------------------------------------------ keeping the view current
 *
 * "I pressed Refresh and nothing changed" had three causes, all fixed here:
 *
 *  1. On the hosted (read-only) deployment the sweep's verified records were
 *     counted and thrown away. They now come back in the build's own wire shape
 *     (server: lib/wire.js) and are merged into DATA, marked "live · saving",
 *     so the matrix, feed and per-view counts — computed client-side from
 *     DATA.brands[*].mentions — include them immediately. The same happens on a
 *     writable host whenever the sweep could not produce a new build.
 *  2. The page never re-read /api/data unless a LOCAL save added records, so a
 *     newer build already deployed (the runner's commit, or the daily browser
 *     sweep's publish) stayed invisible until a manual reload. Every sweep now
 *     checks /api/version and reloads when the served build is newer.
 *  3. After a read-only sweep asks the runner to save, nothing watched for the
 *     redeploy. The page now polls /api/version until the live rows arrive for
 *     real — and the same check runs whenever the tab or window regains focus.
 *
 * Reloads never interrupt the user: background ones wait while a sweep or
 * another long action runs or a text field has focus, they never stack, and
 * every reload keeps the scroll position, form state and per-tab choices.
 */
let LIVE = [];          // wire records shown before the served build contains them
const NOTES = new Map(); // scope -> {text, kind, keys} — one per selection, survives re-renders
let SWEEPING = false;   // a sweep request (and its follow-up reload) is in flight
let RELOADING = null;   // the in-flight /api/data reload, shared by every caller
const WATCH = { timer: null, until: 0, reloaded: false, deferred: false, scopes: new Map() };   // scopes: selection -> keys it waits for

/** Same canonical form the store keys on. KEEP IDENTICAL to
 *  collectors/lib/verify.js canonicalUrl (a test asserts they agree). */
function canonUrl(u) {
  try {
    const url = new URL(u);
    url.hash = "";
    const strip = [/^utm_/i, /^fbclid$/i, /^gclid$/i, /^ref$/i, /^source$/i, /^mc_cid$/i, /^mc_eid$/i, /^igshid$/i, /^si$/i];
    for (const k of [...url.searchParams.keys()]) if (strip.some(re => re.test(k))) url.searchParams.delete(k);
    return url.toString().replace(/\/$/, "");
  } catch (e) { return String(u || ""); }
}
/** Store identity: one record per brand per canonical URL (record.js recordKey). */
const mentionKey = m => `${m.brand}::${m.canonical_url || canonUrl(m.url)}`;

/** Merge unsaved live records into DATA; drop any the served build now has. */
function mergeLive() {
  if (!DATA || !DATA.brands || !LIVE.length) return 0;
  const served = new Set();
  for (const id in DATA.brands) for (const m of DATA.brands[id].mentions || []) if (!m.live_unsaved) served.add(mentionKey(m));
  LIVE = LIVE.filter(m => !served.has(mentionKey(m)));
  for (const m of LIVE) {
    const b = DATA.brands[m.brand];
    if (!b) continue;
    b.mentions = b.mentions || [];
    const k = mentionKey(m);
    if (!b.mentions.some(x => mentionKey(x) === k)) b.mentions.unshift(m);
  }
  return liveShownCount();
}

/** Live rows actually on screen (a row for a brand the build lacks is not). */
function liveShownCount(keys) {
  if (!DATA || !DATA.brands) return 0;
  return LIVE.filter(m => DATA.brands[m.brand] && (!keys || keys.has(mentionKey(m)))).length;
}

/** The current brand/range/channel selection — a sweep's note belongs to one. */
const sweepScope = () => `${STATE.brand}|${STATE.range}|${(STATE.channels || []).join(",")}`;

/**
 * Record a note for one selection (with the live rows it is about, if any), and
 * write it into the bar only if that selection is the one on screen.
 */
function setLiveNote(text, kind, scope, keys, waiting) {
  const sc = scope || sweepScope();
  if (text) NOTES.set(sc, { text, kind: kind || "", keys: keys && keys.size ? keys : null, waiting: !!waiting });
  else NOTES.delete(sc);
  if (sc !== sweepScope()) return;
  const msg = $("#mentionRefreshMsg");
  if (msg) { msg.textContent = text || ""; msg.className = "login-msg " + (kind || ""); }
}

/** True while a background reload would interrupt something the user is doing. */
function userBusy() {
  if (SWEEPING) return true;
  const a = document.activeElement;
  // Typing in progress. Field values are preserved across a reload, but a
  // re-render would still drop the caret mid-word.
  if (a && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && !/^(checkbox|radio|button|submit|range|color|file)$/i.test(a.type)))) return true;
  // A paid AI probe's answers live only in the DOM; a re-render would wipe them.
  if (STATE.view === "ai" && document.querySelector("#aiProbeResult > *")) return true;
  // Another long action (opportunity scan, directory audit, AI measurement…) disables
  // its button and relabels it "…ing…" while it runs. Pagination buttons are disabled
  // too, but never relabelled, so the label is what marks work in progress.
  return [...document.querySelectorAll(".view button[disabled]")].some(b => /(…|\.\.\.)\s*$/.test(b.textContent || ""));
}

/**
 * Re-render the open view without losing the user's place: scroll position and
 * every form control's state (typed text, ticked boxes, chosen options) come
 * back as they were. render() alone rebuilds the view from its template.
 */
function rerender() {
  const fields = () => [...document.querySelectorAll(".view input, .view textarea, .view select")];
  const sig = el => [el.tagName, el.type || "", el.id || "", el.name || "", Object.keys(el.dataset || {}).join(",")].join("|");
  const y = window.scrollY;
  const before = fields().map(el => ({ sig: sig(el), value: el.value, checked: el.checked }));
  render();
  const after = fields();
  if (after.length === before.length) {
    after.forEach((el, i) => {
      const s = before[i];
      if (s.sig !== sig(el)) return;
      if (el.type === "checkbox" || el.type === "radio") el.checked = s.checked;
      else if (el.type !== "file") el.value = s.value;
    });
  }
  window.scrollTo(0, y);
}

/**
 * Re-read the whole dashboard (counts are build-time; never patch them piecemeal).
 * The single place a new build lands, so it also tells the notes and the watch.
 * Concurrent callers share one download: /api/data is large.
 */
function reloadData(opts) {
  // A background download in flight may decline to apply (user busy); a foreground
  // caller then needs its own attempt, so it only reuses a result that landed.
  if (RELOADING) return RELOADING.then(ok => (ok || (opts && opts.background)) ? ok : reloadData(opts));
  RELOADING = (async () => {
    const d = await (await fetch("/api/data", { cache: "no-store" })).json();
    if (!d || d.error || !d.meta) return false;
    // The user may have started typing during a long download.
    if (opts && opts.background && userBusy()) { WATCH.deferred = true; return false; }
    const prev = DATA && DATA.meta ? DATA.meta.built_at : null;
    DATA = d;
    // Side payloads computed from the old build. The open tab keeps its own (a
    // refetch would reset its window and scroll) but is marked stale, so it is
    // recomputed on the next visit; any other tab's is dropped now.
    if (window.__d360_opps) {
      window.__d360_opps_days = window.__d360_opps.window_days || window.__d360_opps_days;
      if (STATE.view === "opportunities") window.__d360_opps_stale = window.__d360_opps;
      else window.__d360_opps = null;
    }
    if (STATE.view !== "competitors") window.__d360_dirs_loaded = false;
    mergeLive();
    rerender();
    renderFoot();
    onNewBuild(prev !== DATA.meta.built_at);
    return true;
  })().catch(() => false).finally(() => { RELOADING = null; });
  return RELOADING;
}

/** Reload only if this deployment now serves a newer build than the one on screen. */
async function reloadIfNewer(opts) {
  try {
    const r = await fetch("/api/version", { cache: "no-store" });
    if (!r.ok) return false;              // signed out / error page: next check retries
    const v = await r.json();
    if (v && v.built_at && DATA && DATA.meta && v.built_at !== DATA.meta.built_at) {
      if (opts && opts.background && userBusy()) { WATCH.deferred = true; return false; }   // retried on the next tick / focus
      return await reloadData(opts);
    }
  } catch (e) { /* offline, or not JSON — the next check retries */ }
  return false;
}

/**
 * Called after every reload of DATA, whoever triggered it; `changed` = a
 * different build landed. Any note about live rows whose rows have now all
 * arrived is replaced by a success note, and a watch waiting for them ends.
 */
function onNewBuild(changed) {
  if (!changed) return;
  if (WATCH.timer) WATCH.reloaded = true;
  for (const [scope, n] of [...NOTES]) {
    if (!n.keys) continue;
    const left = liveShownCount(n.keys);
    if (!left) {
      setLiveNote(`Latest data loaded — built ${fmtDateTime(DATA.meta.built_at)}. Everything from your sweep is now in the dashboard.`, "ok", scope);
    } else if (n.waiting) {
      // It promised a redeploy; one landed without these rows. Say so.
      setLiveNote(notInBuild(left), "warn", scope, n.keys);
    }
  }
  // End the watch once nothing it waits for (any watched selection) is pending.
  if (WATCH.timer && liveShownCount(watchedKeys()) === 0) {
    stopWatch();
    // A watched sweep that added nothing has no note keys; say the build landed.
    for (const [scope, keys] of WATCH.scopes) {
      if (!keys.size) setLiveNote(`Latest data loaded — built ${fmtDateTime(DATA.meta.built_at)}.`, "ok", scope);
    }
    WATCH.scopes.clear();
  }
  // Rows still pending: an unrelated build (scheduled run, daily publish)
  // landed first. Keep watching for the one that carries them.
}

const notInBuild = n => `A newer build loaded, but ${n} live mention(s) from your sweep were not in it (the runner re-collects on its own and may not have found them again). They stay on screen until you reload the page; the next scheduled run will retry.`;

/** Union of the keys every watched selection is waiting for. */
function watchedKeys() {
  const all = new Set();
  for (const keys of WATCH.scopes.values()) for (const k of keys) all.add(k);
  return all;
}

function stopWatch() { if (WATCH.timer) clearInterval(WATCH.timer); WATCH.timer = null; }

/**
 * After asking the runner to save, watch for its redeploy (up to 20 minutes
 * from the latest request). One timer serves every selection that is waiting,
 * so a second sweep never silently cancels the first one's watch.
 */
function watchForNewBuild(scope, keys) {
  stopWatch();
  WATCH.until = Date.now() + 20 * 60e3;
  WATCH.reloaded = false;
  WATCH.deferred = false;
  WATCH.scopes.set(scope || sweepScope(), keys || new Set());
  WATCH.timer = setInterval(async () => {
    if (Date.now() > WATCH.until) {
      const reloaded = WATCH.reloaded, deferred = WATCH.deferred;
      stopWatch();
      for (const [sc, ks] of WATCH.scopes) {
        const pending = liveShownCount(ks);
        if (!pending) continue;   // nothing left to bring in — no news is accurate news
        // Keyed (and marked waiting), so a later reload corrects or replaces it.
        if (reloaded) setLiveNote(notInBuild(pending), "warn", sc, ks);
        else setLiveNote(deferred
          ? `A newer build is ready but was not loaded while you were busy on this page. It loads the next time this tab is focused; ${pending} live mention(s) stay on screen until then.`
          : `The runner has not redeployed yet. ${pending} live mention(s) stay on screen, and the saved data will load by itself the next time this tab is focused.`,
          "warn", sc, ks, true);
      }
      WATCH.scopes.clear();
      return;
    }
    await reloadIfNewer({ background: true });
  }, 30e3);
}

/**
 * Live refresh for the Mentions feed.
 *
 * Shown for every range, but WORDED for the one selected, because the two cases
 * are genuinely different jobs: on "Last 7 days" the sweep re-queries every
 * source for the window ending at this minute, which is the thing the stored
 * data cannot give you. On a 365-day view the same sweep still runs, it just
 * adds proportionally less.
 *
 * The button names the channels it will actually cover, because LinkedIn costs
 * a metered SerpAPI query and the rest do not — a reader should know what a
 * click spends before they spend it. It also says how fresh the data on screen
 * is, and that the deep LinkedIn / X / Google sweep from the logged-in browser
 * runs on its own daily schedule — this button cannot reach that browser.
 */
function liveRefreshBar() {
  const chans = STATE.channels.length ? STATE.channels : null;
  const scope = chans ? chans.map(chLabel).join(", ") : "every channel";
  const meter = (!chans || chans.includes("linkedin"))
    ? " LinkedIn uses one metered SerpAPI query; every other source is keyless."
    : " All sources for this selection are keyless.";
  const daily = DATA.daily || null;
  const dailyAt = daily && (daily.generated_at || daily.run_at) || null;
  const liveCount = liveShownCount();
  // A note describes one sweep; under another brand or range it would mislead.
  const note = NOTES.get(sweepScope()) || null;

  return `
  <div class="card panel refresher live-refresh" id="mentionRefresh">
    <div class="refresh-row">
      <div class="refresh-txt">
        <b>Live sweep — ${esc(brandName(STATE.brand))}, ${esc(RANGE_LABELS[STATE.range])}</b>
        <span>Queries Google News, Hacker News, DuckDuckGo, YouTube, GitHub, Stack Overflow, Reddit,
        Mastodon, GDELT, vendor status pages and alternatives aggregators for ${esc(scope)}, right now.
        The window ends at this minute, not at the last scheduled run.${meter}</span>
        <span class="refresh-fresh">Showing data built <b>${fmtDateTime(DATA.meta.built_at)}</b>.
        Deep LinkedIn · X · Google sweep (logged-in browser, daily 10:00 IST) last published
        <b>${dailyAt ? fmtDateTime(dailyAt) : "—"}</b>.${liveCount ? ` <b>${liveCount}</b> live mention(s) from your sweeps are shown and still being saved.` : ""}</span>
      </div>
      <button class="login-btn refresh-go" id="mentionRefreshBtn"${SWEEPING ? " disabled" : ""}>${SWEEPING ? "Sweeping…" : "Refresh"}</button>
    </div>
    <div class="login-msg ${note ? esc(note.kind) : ""}" id="mentionRefreshMsg" style="margin-top:10px">${note ? esc(note.text) : ""}</div>
    <pre class="refresh-log" id="mentionRefreshLog" hidden></pre>
  </div>`;
}

/**
 * Run the sweep, then make sure the screen shows the newest data there is:
 * the newest deployed build, plus the sweep's own verified records wherever
 * they could not be built in yet (read-only host, or a rebuild that did not
 * land), until a build that contains them arrives.
 */
async function runMentionRefresh() {
  const btn = $("#mentionRefreshBtn");
  if (!btn || SWEEPING) return;
  const scope = sweepScope();
  const say = (t, k, keys) => setLiveNote(t, k, scope, keys);

  const days = STATE.range === "all" ? 365 : STATE.range;
  SWEEPING = true;
  btn.disabled = true;
  btn.textContent = "Sweeping…";
  say(`Querying every live source for ${brandName(STATE.brand)} over the last ${days} day(s). Free sources are rate-limited, so this takes a minute or two — it is a real sweep, not a cache read.`);
  const lb0 = $("#mentionRefreshLog");
  if (lb0) lb0.hidden = true;

  let j = null;
  try {
    const r = await fetch("/api/mentions/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        days,
        brands: [STATE.brand],
        channels: STATE.channels.length ? STATE.channels : null,
      }),
    });
    j = await r.json();

    if (!j.ok) { say(j.error || "The sweep failed. The log is below.", "err"); return; }

    const parts = [
      `${j.candidates_found} candidate(s) found`,
      `${j.records_verified} passed verification`,
    ];
    if (j.persisted) parts.push(`${j.added_to_store} new`);
    if (j.rejected) parts.push(`${j.rejected} rejected`);
    // A gap is not a failure, but it IS the difference between "none exist"
    // and "we could not look", so it is always reported.
    const gapNote = (j.gaps || []).length
      ? ` ${j.gaps.length} source(s) could not be queried this run — see the log.`
      : "";
    const built = !!(j.persisted && j.rebuilt && j.rebuilt.ok && !j.rebuilt.skipped);

    // This sweep's live records first, so the reload below keeps them on screen.
    // `mine`: every live row this sweep returned; `fresh`: those not already shown.
    const mine = new Set(), fresh = new Set();
    if (Array.isArray(j.live_mentions) && j.live_mentions.length) {
      const known = new Set(LIVE.map(mentionKey));
      for (const m of j.live_mentions) {
        const k = mentionKey(m);
        mine.add(k);
        if (!known.has(k)) { LIVE.push(m); known.add(k); fresh.add(k); }
      }
    }

    // Whatever happened, show the newest build this deployment serves.
    const reloaded = built ? await reloadData() : await reloadIfNewer();
    if (!reloaded) { mergeLive(); rerender(); }
    // Counted after deduping against the build that is now on screen.
    const added = liveShownCount(fresh);     // new to the screen with this sweep
    const pending = liveShownCount(mine);    // this sweep's rows still waiting to be built in
    const earlier = pending - added;
    const freshNote = reloaded ? ` Loaded the newest build (${fmtDateTime(DATA.meta.built_at)}).` : "";
    const keys = pending ? mine : null;

    if (j.persisted && pending) {
      const why = j.rebuilt && j.rebuilt.reason ? ` (${j.rebuilt.reason})` : "";
      const lead = j.added_to_store > 0
        ? `They are saved, but the dashboard rebuild did not complete${why}`
        : `They were saved by an earlier sweep but are not in the dashboard build yet${why}`;
      say(`${parts.join(", ")} in ${j.duration_seconds}s. ${lead}, so ${pending} are shown marked "live · saving" until the next build.${freshNote}${gapNote}`, "warn", keys);
    } else if (!j.persisted) {
      /* A read-only host cannot save, so the server asks the collection runner
       * to do the run properly. Say which of those happened — "not stored" on
       * its own leaves the reader with no next step. */
      const d = j.dispatched;
      const shown = (added ? ` ${added} new mention(s) are shown now, marked "live · saving".` : " Nothing new beyond what is already shown.")
        + (earlier > 0 ? ` ${earlier} found again from an earlier sweep are still being saved.` : "");
      if (d && d.ok) {
        say(`${parts.join(", ")}.${shown} The runner is ${pending ? "saving them" : "re-collecting"}; this page loads its redeploy by itself when it is live (usually a few minutes).${freshNote}${gapNote}`, "ok", keys);
        watchForNewBuild(scope, mine);
      } else if (d && d.reason) {
        say(`${parts.join(", ")}.${shown} Could not start a runner collection (${d.reason})${pending ? ", so they are not saved yet — the 2-hourly runner will pick them up" : ""}.${freshNote}${gapNote}`, "warn", keys);
      } else {
        say(`${parts.join(", ")}.${shown}${freshNote}${gapNote}`, added ? "ok" : "warn", keys);
      }
    } else if (j.added_to_store > 0) {
      say(`${parts.join(", ")} in ${j.duration_seconds}s.${freshNote}${gapNote}`, "ok");
    } else {
      say(`${parts.join(", ")} in ${j.duration_seconds}s — nothing newer than what is already stored.${freshNote}${gapNote}`, "ok");
    }
  } catch (e) {
    say("Request failed: " + e.message, "err");
  } finally {
    // Cleared only here: until the follow-up reload finishes, a re-render must
    // keep the button disabled and background reloads must wait.
    SWEEPING = false;
    const b = $("#mentionRefreshBtn");
    if (b) { b.disabled = false; b.textContent = "Refresh"; }
    // Looked up afresh: reloads above re-render the bar.
    const lb = $("#mentionRefreshLog");
    if (lb && j && (j.log || []).length && scope === sweepScope()) { lb.textContent = j.log.join("\n"); lb.hidden = false; }
  }
}

function viewMentions() {
  const b = brand();
  const order = DATA.meta.brand_order;
  const groups = DATA.meta.channel_groups || [];
  const chans = DATA.meta.channels;

  // Counts per brand per channel for the active range, independent of the
  // channel/sentiment filters so selecting one never zeroes the rest.
  const matrix = {};
  const rowTotal = {};
  for (const id of order) {
    const ms = (DATA.brands[id].mentions || []).filter(inRange);
    matrix[id] = {};
    for (const c of chans) matrix[id][c.id] = ms.filter(m => m.channel === c.id).length;
    rowTotal[id] = ms.length;
  }
  const colTotal = {};
  for (const c of chans) colTotal[c.id] = order.reduce((a, id) => a + matrix[id][c.id], 0);
  const grand = order.reduce((a, id) => a + rowTotal[id], 0);
  const maxRow = Math.max(1, ...order.map(id => rowTotal[id]));

  // Filter counts for the selected brand only.
  const mine = (b.mentions || []).filter(inRange);
  const sCounts = { positive: 0, negative: 0, neutral: 0, unclassified: 0 };
  mine.forEach(m => sCounts[m.sentiment || "unclassified"]++);

  return `
  <div class="mv-head">
    <h1 class="vh">Mentions across all channels</h1>
    <p class="vsub">${grand} verified mentions of ${order.length} products · ${esc(RANGE_LABELS[STATE.range])} · every row links to its source</p>
  </div>

  <div class="card matrix-card">
    <div class="tbl-scroll"><table class="matrix">
      <thead>
        <tr>
          <th class="mx-brand"></th>
          ${groups.map(g => `<th class="mx-group" colspan="${g.channels.length}">${esc(g.label)}</th>`).join("")}
          <th class="mx-tot">Total</th>
        </tr>
        <tr>
          <th class="mx-brand">Product</th>
          ${groups.map(g => g.channels.map(cid => {
            const c = chans.find(x => x.id === cid);
            return `<th class="mx-ch" title="${esc(c.label)}">${chIcon(cid, 14)}<span>${esc(c.label)}</span></th>`;
          }).join("")).join("")}
          <th class="mx-tot"></th>
        </tr>
      </thead>
      <tbody>
        ${order.map(id => {
          const isMe = id === STATE.brand;
          return `<tr class="${isMe ? "me" : ""}" data-brandrow="${id}" title="Click to view ${esc(brandName(id))}">
            <td class="mx-brand"><b>${esc(brandName(id))}</b>${DATA.brands[id].primary ? ' <span class="badge brand xs">you</span>' : ""}</td>
            ${groups.map(g => g.channels.map(cid => {
              const n = matrix[id][cid];
              return `<td class="mx-n ${n === 0 ? "z" : ""}">${n || "·"}</td>`;
            }).join("")).join("")}
            <td class="mx-tot">
              <span class="mx-bar"><i style="width:${(rowTotal[id] / maxRow * 100).toFixed(0)}%"></i></span>
              <b>${rowTotal[id]}</b>
            </td>
          </tr>`;
        }).join("")}
      </tbody>
      <tfoot><tr>
        <td class="mx-brand">All products</td>
        ${groups.map(g => g.channels.map(cid => `<td class="mx-n">${colTotal[cid] || "·"}</td>`).join("")).join("")}
        <td class="mx-tot"><b>${grand}</b></td>
      </tr></tfoot>
    </table></div>
  </div>

  <div class="mv-filters">
    <div class="fgroup">
      <span class="flab">Channel</span>
      ${chans.map(c => {
        const n = matrix[STATE.brand][c.id];
        const on = STATE.channels.includes(c.id);
        return `<button class="fchip ${on ? "on" : ""} ${n === 0 ? "empty" : ""}" data-chan="${c.id}">
          ${chIcon(c.id, 13)} ${esc(c.label)} <span class="fn">${n}</span></button>`;
      }).join("")}
    </div>
    <div class="fgroup">
      <span class="flab">Sentiment</span>
      ${[["positive", "Positive"], ["neutral", "Neutral"], ["negative", "Negative"], ["unclassified", "Unclassified"]].map(([id, lab]) => {
        const on = STATE.sentiments.includes(id);
        return `<button class="fchip s-${id} ${on ? "on" : ""} ${sCounts[id] === 0 ? "empty" : ""}" data-sent-btn="${id}">
          ${lab} <span class="fn">${sCounts[id]}</span></button>`;
      }).join("")}
      ${STATE.channels.length || STATE.sentiments.length ? `<button class="fchip clear" id="clearFilters">Clear</button>` : ""}
    </div>
  </div>

  ${liveRefreshBar()}

  <div class="feed-top">
    <div class="feed-count" id="feedCount"></div>
    <select class="control sortsel" id="sortSel">
      <option value="recent"${STATE.sort === "recent" ? " selected" : ""}>Newest first</option>
      <option value="oldest"${STATE.sort === "oldest" ? " selected" : ""}>Oldest first</option>
    </select>
  </div>
  <div class="mentions" id="mentionList"></div>
  <div class="pager" id="pager"></div>`;
}

/**
 * Mention card — delegated to public/js/premium.js.
 *
 * The markup lives there so the presentation layer (platform marks, brand
 * highlighting, relative time) can evolve without touching the state, filter and
 * routing logic in this file. Helpers are passed in explicitly rather than being
 * reached for globally, so there is no hidden load-order coupling.
 */
function mentionCard(m) {
  return window.D360Premium.mentionCard(m, {
    esc,
    brandName,
    fmtDate,
    verifChip,
    aliasesFor: id => (DATA.meta.brand_aliases && DATA.meta.brand_aliases[id]) || [brandName(id)],
  });
}

function renderMentionList() {
  const list = $("#mentionList");
  if (!list) return;
  const all = filtered();
  const pages = Math.max(1, Math.ceil(all.length / PER_PAGE));
  if (STATE.page > pages) STATE.page = 1;
  const slice = all.slice((STATE.page - 1) * PER_PAGE, STATE.page * PER_PAGE);
  const active = STATE.channels.length || STATE.sentiments.length;

  $("#feedCount").innerHTML = `<b>${all.length}</b> verified mention${all.length !== 1 ? "s" : ""}${active ? " (filtered)" : ""}`;
  list.innerHTML = slice.length
    ? slice.map(mentionCard).join("")
    : `<div class="empty"><p>No verified mentions match these filters.</p>
       <p class="sub">This is a real zero for the sources that are connected — it is not a placeholder. Check <button class="linky" data-goto="sources">Sources &amp; Integrity</button> to see which channels are unavailable.</p></div>`;

  const pg = $("#pager");
  if (pages > 1) {
    let html = `<button ${STATE.page === 1 ? "disabled" : ""} data-pg="${STATE.page - 1}">‹</button>`;
    for (let i = 1; i <= pages; i++) {
      if (i === 1 || i === pages || Math.abs(i - STATE.page) <= 1) {
        html += `<button aria-current="${i === STATE.page}" data-pg="${i}">${i}</button>`;
      } else if (Math.abs(i - STATE.page) === 2) {
        html += `<span class="ell">…</span>`;
      }
    }
    html += `<button ${STATE.page === pages ? "disabled" : ""} data-pg="${STATE.page + 1}">›</button>`;
    pg.innerHTML = html;
  } else pg.innerHTML = "";
}

/* --------------------------------------------------------------- view: AI */
/**
 * The custom prompt search, per-surface results, over-time metrics, citation
 * analysis and probe history. These are ADDITIVE panels rendered above the
 * original measurement tables, which are unchanged below.
 */
function aiCustomPanels() {
  const A = window.D360AI;
  if (!A) return "";
  const ctx = { DATA, STATE, esc };
  const metrics = (window.__d360_ai_metrics && (window.__d360_ai_metrics.brands || []).find(b => b.brand_id === STATE.brand)) || null;
  const avail = (window.__d360_ai_metrics && window.__d360_ai_metrics.availability) || {};
  return [
    A.promptSearchPanel(ctx),
    A.metricsPanel(metrics, avail),
    // The outcome layer sits directly under the appearance metrics, because the
    // two only mean something read together.
    A.referralPanel(window.__d360_referrals, STATE.brand, brandName(STATE.brand)),
    A.citationPanel(window.__d360_citations, STATE.brand, brandName(STATE.brand)),
    A.historyPanel(window.__d360_ai_history, STATE.brand),
  ].join("");
}

function viewAI() {
  // Rendered inside the view below via aiCustomPanels(); see stalenessBanner.
  const ai = DATA.ai || {};
  if (!ai.claude || ai.claude.status !== "measured") {
    // The prompt search still works with no batch measurement — it is a live,
    // independent measurement path, so it must not be gated behind one.
    return `<h1 class="vh">AI Answer Visibility</h1>
    ${stalenessBanner("ai_visibility", "node collectors/claude/ai-visibility.js build")}
    ${aiCustomPanels()}
    <div class="empty big">
      <h3>The batch measurement has not been run</h3>
      <p>${esc(ai.reason || "No batch AI-visibility measurement has been run.")}</p>
      <p class="sub">Nothing is estimated here. The prompt search above works independently and measures live. For the full 10-prompt batch across all 7 products, run <code>/refresh-intel</code> in Claude Code, or <code>node collectors/claude/ai-visibility.js build</code>.</p>
    </div>`;
  }

  const results = ai.claude.results || [];
  const summary = ai.claude.summary || {};
  const web = ai.web || { status: "not_connected" };
  const others = ai.other_models || {};
  const order = DATA.meta.brand_order;

  // The web column has FOUR possible states and they mean different things:
  //   measured            - fully measured
  //   partially_measured  - some prompts blocked; shares computed over the rest
  //   measurement_failed  - nothing measured. NOT the same as "absent everywhere".
  //   not_connected       - no SERP provider at all
  const webMeasured = web.status === "measured" || web.status === "partially_measured";

  return `
  <h1 class="vh">AI Answer Visibility — all 7 tracked products</h1>

  ${aiCustomPanels()}

  <h2 class="vh2">Batch measurement</h2>
  <p class="vsub">A fixed set of ${results.length} buyer-intent prompts, answered by Claude from its own knowledge, with every brand it claimed to name verified against its verbatim answer text. Brand claims not present in the answer were discarded${ai.audit && ai.audit.brands_dropped_not_in_answer ? ` (${ai.audit.brands_dropped_not_in_answer} dropped)` : ""}.</p>

  <div class="note">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>
    <div>This batch is a <b>separate, older measurement</b> from the prompt search above, kept because it
    covers all 7 products on identical prompts. It measures Claude's <b>native</b> answers with no web
    search${webMeasured ? `, alongside real ranked SERP results` : ""} — deliberately different from the
    prompt search, which asks each surface live <b>with</b> web search. Use the panels above for current
    visibility; use this table to compare products on one fixed prompt set.</div>
  </div>

  <div class="card panel" style="margin-bottom:14px">
    <div class="panel-h"><h2>Share of AI answers by product</h2><span class="hint">${results.length} prompts · Claude native</span></div>
    <div class="tbl-scroll"><table class="ptable wide">
      <thead><tr><th>Product</th><th>Named in</th><th>Share</th><th>Median rank</th><th>Best rank</th><th>Sentiment in answers</th></tr></thead>
      <tbody>${order.map(id => {
        const s = summary[id] || {};
        const sc = s.sentiment_counts || {};
        const isMe = id === STATE.brand;
        return `<tr class="${isMe ? "me" : ""}">
          <td><b>${esc(brandName(id))}</b>${DATA.brands[id] && DATA.brands[id].primary ? ' <span class="badge brand xs">you</span>' : ""}</td>
          <td class="tnum">${s.present_in ?? 0}/${s.prompts_measured ?? results.length}</td>
          <td><span class="sharebar"><i style="width:${s.share_pct || 0}%"></i></span><span class="tnum">${s.share_pct ?? 0}%</span></td>
          <td class="tnum">${s.median_position ?? "—"}</td>
          <td class="tnum">${s.best_position ?? "—"}</td>
          <td>${["positive", "neutral", "negative"].filter(k => sc[k]).map(k => `<span class="badge ${k === "positive" ? "pos" : k === "negative" ? "neg" : "neu"} dot">${sc[k]} ${k}</span>`).join(" ") || '<span class="muted">—</span>'}</td>
        </tr>`;
      }).join("")}</tbody>
    </table></div>
  </div>

  <div class="card panel" style="margin-bottom:14px">
    <div class="panel-h"><h2>Where ${esc(brandName(STATE.brand))} ranks, prompt by prompt</h2><span class="livechip">Claude · measured</span></div>
    <div class="tbl-scroll"><table class="ptable">
      <thead><tr><th>Buyer prompt</th><th>Rank</th><th>Named as</th><th>Sentiment</th><th>Total products named</th></tr></thead>
      <tbody>${results.map(r => {
        const t = r.tracked && r.tracked[STATE.brand];
        const s = r.tracked_sentiment && r.tracked_sentiment[STATE.brand];
        return `<tr>
          <td class="q">${esc(r.prompt)}</td>
          <td class="${t ? "pos-pill" + (t.position === 1 ? " rank1" : "") : ""}">${t && t.position ? "#" + t.position : '<span class="absent">absent</span>'}</td>
          <td>${t ? `<code>${esc(t.as_written)}</code>` : '<span class="muted">—</span>'}</td>
          <td>${s ? `<span class="badge ${s === "positive" ? "pos" : s === "negative" ? "neg" : "neu"} dot">${esc(s)}</span>` : '<span class="muted">—</span>'}</td>
          <td class="tnum">${r.total_brands_named}</td>
        </tr>`;
      }).join("")}</tbody>
    </table></div>
    <p class="chart-note">"absent" is a measured result, not missing data — it means Claude did not name ${esc(brandName(STATE.brand))} when answering that prompt.</p>
  </div>`;
}

/* The "Key sources AI cites" panel was removed on request. Its job — naming the
 * domains that decide AI answers and showing which ones omit us — is done
 * better by the Citation analysis panel above, which is built from live
 * per-prompt probes rather than the batch SERP snapshot. */

/* ---------------------------------------------------- view: recommendations */
/**
 * Which engine produced what is on screen, and the control to switch.
 *
 * The two sets are NOT merged. A Claude pass over 1,539 records and a phrase
 * match over the last week are different strengths of evidence, and interleaving
 * them would leave the reader unable to tell which they were acting on. So they
 * are separate modes, with the trade-off stated on the toggle.
 */
function recModeBar(R) {
  const live = STATE.recMode === "live";
  return `
  <div class="card panel refresher" style="margin-bottom:14px">
    <div class="refresh-row">
      <div class="refresh-txt">
        <b>${live ? `Last ${STATE.recDays} days - computed now` : "Strategic - Claude over the whole evidence store"}</b>
        <span>${live
          ? "Analyses every mention in the window and groups it by what was actually said: three complaints about the same thing are one piece of work, not three. Each card is triggered by a phrase found in a sentence naming the product, so it can be checked by reading its quote."
          : "A full Claude pass over the whole store, run deliberately rather than on a timer. Deeper than the live pass, and static between runs - switch to the window view for this week's response list."}</span>
      </div>
      <label class="refresh-kw">
        source
        <select class="control" id="recModeSel">
          <option value="stored"${live ? "" : " selected"}>Strategic (stored)</option>
          <option value="live"${live ? " selected" : ""}>Last N days (live)</option>
        </select>
      </label>
      ${live ? `
      <label class="refresh-kw">
        window
        <select class="control" id="recDaysSel">
          ${[7, 14, 30, 90].map(n => `<option value="${n}"${n === STATE.recDays ? " selected" : ""}>last ${n} days</option>`).join("")}
        </select>
      </label>` : ""}
      <button class="login-btn refresh-go" id="recRefreshBtn">Refresh</button>
    </div>
    <div class="login-msg" id="recMsg" style="margin-top:10px"></div>
  </div>`;
}

/**
 * Refresh recommendations.
 *
 * In live mode this re-computes from the CURRENT store, which is instant. It
 * deliberately does NOT sweep the web first: a sweep takes minutes and belongs
 * behind the Mentions tab's button, where the user is told that is what they
 * are starting. A button that silently costs two minutes is one people stop
 * pressing.
 */
async function refreshRecs() {
  const msg = $("#recMsg");
  const btn = $("#recRefreshBtn");
  const say = (t, k) => { if (msg) { msg.textContent = t; msg.className = "login-msg " + (k || ""); } };
  if (btn) { btn.disabled = true; btn.textContent = "Working..."; }

  try {
    if (STATE.recMode === "live") {
      say(`Analysing every mention from the last ${STATE.recDays} days...`);
      const r = await fetch("/api/recommendations/live?days=" + STATE.recDays);
      const j = await r.json();
      window.__d360_liveRecs = j;
      const n = (j.recommendations || []).length;
      say(`${n} recommendation${n === 1 ? "" : "s"} from ${j.audit ? j.audit.mentions_considered : "?"} Document360 mention(s) in the window.`, "ok");
    } else {
      say("Re-reading the stored strategic set...");
      await reloadData();
      say("Re-read from the evidence store.", "ok");
    }
    render();
  } catch (e) {
    say("Request failed: " + e.message, "err");
  } finally {
    const b = $("#recRefreshBtn");
    if (b) { b.disabled = false; b.textContent = "Refresh"; }
  }
}

function viewRecs() {
  const R = STATE.recMode === "live"
    ? (window.__d360_liveRecs || { recommendations: [], method: "Loading..." })
    : (DATA.recommendations || {});
  const recs = R.recommendations || [];
  if (!recs.length) {
    return `<h1 class="vh">Recommendations</h1>
    ${recModeBar(R)}
    <div class="empty big">
      <h3>${STATE.recMode === "live" ? "Nothing to recommend for this window" : "Not generated yet"}</h3>
      <p>${esc(R.reason || (STATE.recMode === "live"
        ? `No mention in the last ${STATE.recDays} days carried a classifiable signal to act on. That is a real result for the connected sources, not a placeholder - widen the window, or run a live sweep from the Mentions tab.`
        : "No recommendations have been generated."))}</p>
      <p class="sub">Recommendations are only produced from the verified evidence store, and each must cite records that resolve against it.</p>
    </div>`;
  }

  const owners = [...new Set(recs.map(r => r.owner))].sort();
  const shown = recs.filter(r =>
    (STATE.recType === "all" || r.type === STATE.recType) &&
    (STATE.recOwner === "all" || r.owner === STATE.recOwner)
  );
  const byType = t => recs.filter(r => r.type === t).length;
  // A filter pill for a type with no rows is a dead control, so only the types
  // actually present are offered.
  const presentTypes = [...new Set(recs.map(r => r.type))];

  return `
  <h1 class="vh">Recommendations</h1>
  ${STATE.recMode === "live" ? "" : stalenessBanner("recommendations", "switch the source selector below to “Last N days (live)”, which computes from the current mention store")}
  <p class="vsub">Every recommendation cites verified records from the evidence store. ${R.audit ? `${R.audit.accepted} accepted, ${R.audit.rejected} rejected for citing evidence that could not be resolved.` : ""}</p>
  ${recModeBar(R)}
  <div class="note">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>
    <div>${esc(R.method || "")}</div>
  </div>
  <div class="rec-filters">
    <button class="pill" data-rectype="all" aria-pressed="${STATE.recType === "all"}">All <span class="pc">${recs.length}</span></button>
    ${[["capitalize_competitor", "Capitalize"], ["accelerate_llm", "Accelerate in AI"], ["defend_position", "Defend"]]
      .filter(([id]) => presentTypes.includes(id))
      .map(([id, label]) => `<button class="pill" data-rectype="${id}" aria-pressed="${STATE.recType === id}">${label} <span class="pc">${byType(id)}</span></button>`)
      .join("")}
    <span class="vdiv"></span>
    <select class="control" id="recOwnerSel"><option value="all"${STATE.recOwner === "all" ? " selected" : ""}>All owners</option>${owners.map(o => `<option value="${esc(o)}"${STATE.recOwner === o ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>
  </div>
  <div class="feed-count" style="margin-bottom:12px"><b>${shown.length}</b> recommendation${shown.length !== 1 ? "s" : ""}</div>
  <div class="recs">${shown.map(recCard).join("") || emptyMini("No recommendations for this filter.")}</div>`;
}

function recCard(r) {
  const typeLabel = { capitalize_competitor: "Capitalize", accelerate_llm: "Accelerate in AI", defend_position: "Defend" }[r.type] || r.type;
  const typeTag = { capitalize_competitor: "type-cap", accelerate_llm: "type-llm", defend_position: "type-def" }[r.type] || "";
  return `<article class="card rec">
    <div class="rec-top">
      <span class="tag chan">${esc(r.owner)}</span>
      <span class="tag ${typeTag}">${typeLabel}</span>
      <span class="tag pri-${esc(r.priority)}">${esc(r.priority)} priority</span>
      ${r.competitor ? `<span class="comp">vs ${esc(r.competitor)}</span>` : ""}
    </div>
    <h3>${esc(r.title)}</h3>
    <p class="detail">${esc(r.detail)}</p>
    ${r.reasoning ? `<p class="reasoning"><b>Why:</b> ${esc(r.reasoning)}</p>` : ""}

    ${r.asset ? `
      <div class="op-play">
        <div class="op-play-h">Solution asset <em>- proposed; this does not exist until someone builds it</em></div>
        <div class="op-asset">
          <span class="pm-tag">${esc(r.asset.kind)}</span>
          <b>${esc(r.asset.title)}</b>
          ${r.asset.proof_needed ? `<span class="op-proof">Needs first: ${esc(r.asset.proof_needed)}</span>` : ""}
        </div>
      </div>` : ""}

    ${r.trigger_phrase ? `<p class="op-basis">Triggered by the phrase &ldquo;<b>${esc(r.trigger_phrase)}</b>&rdquo; appearing in a sentence that names the product.</p>` : ""}

    <div class="ev-list">
      <div class="ev-h">Grounded in ${r.evidence.length} verified record${r.evidence.length !== 1 ? "s" : ""}</div>
      ${r.evidence.map(e => `<div class="ev-item">
        <a href="${esc(e.url)}" target="_blank" rel="noopener noreferrer">${esc(e.title || e.domain)}</a>
        <span class="ev-meta">${esc(e.brand)} · ${esc(chLabel(e.channel))} · ${e.date ? fmtDate(e.date) : "no date"}${e.sentiment ? ` · ${esc(e.sentiment)}` : ""}${e.link_verified ? "" : " · link dead"}</span>
        <blockquote>${esc(e.excerpt)}</blockquote>
      </div>`).join("")}
    </div>
  </article>`;
}

/* ---------------------------------------------------------- view: sources */
function viewSources() {
  const i = DATA.meta.integrity;
  const dq = DATA.meta.data_quality || null;
  const fr = DATA.meta.data_freshness || {};
  const c = DATA.meta.caveats || {};
  const dw = DATA.meta.data_window || {};
  const t = DATA.meta.totals || {};

  return `
  <h1 class="vh">Sources &amp; Integrity</h1>
  <p class="vsub">What was measured, how, and what is missing. ${esc(i.rule)}</p>
  ${liveShownCount() ? `<p class="vsub"><span class="chip live">live · saving</span> ${liveShownCount()} mention(s) from your live sweeps are shown in the other views but are not yet in the build-time totals on this page.</p>` : ""}

  ${dq ? `<div class="istrip">
    <span><b>Last updated</b> ${fmtDateTime(DATA.meta.last_updated)}</span>
    <span>newest mention <b>${fr.newest_published ? fmtDate(fr.newest_published) : "—"}</b>${fr.newest_published_age_days != null ? ` <em>(${fr.newest_published_age_days}d old)</em>` : ""}</span>
    <span>last sync <b>${dq.last_successful_sync ? fmtDateTime(dq.last_successful_sync) : "never"}</b>${dq.last_sync_window_days ? ` <em>(${dq.last_sync_window_days}d window)</em>` : ""}</span>
  </div>` : ""}

  <div class="kpis">
    <div class="card kpi"><div class="l">Records retrieved</div><div class="v tnum">${dq ? dq.records_retrieved : i.verified_records}</div><div class="d">${dq ? dq.duplicates_removed : 0} duplicates removed</div></div>
    <div class="card kpi"><div class="l">Verified</div><div class="v tnum">${dq ? dq.records_verified : i.verified_records}</div><div class="d">fetched + brand confirmed in page text</div></div>
    <div class="card kpi"><div class="l">Provider-reported</div><div class="v tnum">${dq ? dq.records_provider_only : 0}</div><div class="d">API-asserted, URL not re-fetched</div></div>
    <div class="card kpi"><div class="l">Sentiment classified</div><div class="v tnum">${i.sentiment_classified}</div><div class="d">${i.sentiment_unclassified} pending · never counted as neutral</div></div>
  </div>

  ${dq ? `<div class="grid2" style="margin-top:14px">
    <div class="card panel">
      <div class="panel-h"><h2>Data quality counters</h2><span class="hint">every number is a real counter from this build</span></div>
      <table class="ptable"><tbody>
        ${[
          ["Records retrieved", dq.records_retrieved, null],
          ["Verified (fetched + confirmed)", dq.records_verified, null],
          ["Provider-reported only", dq.records_provider_only, "asserted by an API; not independently re-fetched"],
          ["AI-classified (sentiment)", dq.records_ai_classified, "model judgement, grounded in a quoted excerpt"],
          ["Unclassified", dq.records_unclassified, "excluded from every sentiment figure"],
          ["Duplicates removed", dq.duplicates_removed, Object.entries(dq.duplicates_by_reason || {}).map(([k, v]) => `${v} ${k}`).join(" · ")],
          ["Cross-source corroborated", dq.cross_source_corroborated, "same item confirmed by more than one API"],
          ["Low-relevance records", dq.low_relevance_records, "provider relevance below 0.4"],
          ["Uncertain classifications", dq.uncertain_classifications, "product-resolution confidence below 0.7"],
          ["Missing URLs", dq.missing_urls, null],
          ["Links verified working", dq.links_verified_working, null],
          ["Links broken", dq.links_broken, null],
          ["Rejected this run", dq.rejected_this_run, "see the excluded-records table below"],
        ].map(([lab, val, note]) => `<tr><td>${esc(lab)}${note ? `<br><span class="muted" style="font-size:11px">${esc(note)}</span>` : ""}</td><td class="tnum" style="text-align:right;vertical-align:top">${val}</td></tr>`).join("")}
      </tbody></table>
    </div>
    <div class="card panel">
      <div class="panel-h"><h2>Sources &amp; credentials</h2></div>
      <table class="ptable"><tbody>
        ${Object.entries(dq.by_api_source || {}).sort((a, b) => b[1] - a[1]).map(([k, v]) =>
          `<tr><td><code>${esc(k)}</code></td><td class="tnum" style="text-align:right">${v}</td></tr>`).join("")}
      </tbody></table>
      <div class="ev-h" style="margin-top:14px">API credentials loaded</div>
      <div class="capgrid">
        ${(dq.credentials || []).map(c =>
          `<span class="cap ${c.present ? "yes" : "no"}" title="${c.present ? "loaded from .env (server-side only)" : "not set"}">${c.present ? "✓" : "✕"} ${esc(c.name)}${c.present ? ` ${esc(c.hint)}` : ""}</span>`).join("")}
      </div>
      <p class="chart-note">Keys are read server-side from <code>.env</code> and never sent to the browser — only the redacted hint above is exposed.</p>
      ${(dq.api_errors || []).length ? `<div class="ev-h" style="margin-top:14px">API errors this run (${dq.api_errors.length})</div>
        <div class="dormlist">${dq.api_errors.slice(0, 8).map(e =>
          `<div class="dorm"><b>${esc(e.adapter)}</b><span class="blk">${esc(e.error)}</span></div>`).join("")}</div>` : ""}
    </div>
  </div>` : ""}

  ${c.serp_provider ? `<div class="card panel">
    <div class="panel-h">
      <h2>Web search provider</h2>
      <span class="chip ${c.serp_provider.degraded ? "warn" : "ok"}">${esc(c.serp_provider.id)}</span>
    </div>
    <p class="provline"><b>${esc(c.serp_provider.label)}</b></p>
    <p class="chart-note">${esc(c.serp_provider.note || "")}</p>
    ${c.serp_provider.capabilities ? `<div class="capgrid">
      ${[["site: operator", c.serp_provider.capabilities.site_operator],
         ["qualifier terms", c.serp_provider.capabilities.qualifier_terms],
         ["date filter", c.serp_provider.capabilities.date_filter]]
        .map(([k, v]) => `<span class="cap ${v ? "yes" : "no"}">${v ? "✓" : "✕"} ${esc(k)}</span>`).join("")}
      <span class="cap yes">serves: ${(c.serp_provider.capabilities.serves_channels || []).map(x => esc(chLabel(x))).join(", ")}</span>
      ${(c.serp_provider.capabilities.cannot_serve_channels || []).length
        ? `<span class="cap no">cannot serve: ${c.serp_provider.capabilities.cannot_serve_channels.map(x => esc(chLabel(x))).join(", ")}</span>` : ""}
    </div>` : ""}
  </div>` : ""}

  <div class="card panel" style="margin-top:14px">
    <div class="panel-h"><h2>How a record earns its place</h2></div>
    <ol class="gate">
      <li><b>Fetch</b> — the URL is requested and the HTTP status, byte count and SHA-256 of the body are recorded.</li>
      <li><b>Confirm</b> — a brand alias must literally appear in the fetched text. For <b>Confluence</b> and <b>Guru</b>, whose names are ordinary English words, corroborating product context is also required and phrases like "a confluence of" or "SEO guru" are rejected outright.</li>
      <li><b>Evidence</b> — a verbatim excerpt containing the brand name is extracted, scored to prefer prose over navigation, and stored.</li>
      <li><b>Date</b> — parsed from JSON-LD, meta tags, <code>&lt;time&gt;</code>, or an authoritative feed. If none exists the record is marked undated and never enters a date range.</li>
      <li><b>Sentiment</b> — Claude classifies from the excerpt alone, with no URL or domain shown, and must return a quote that is a contiguous substring of it. A quote that is not literally present causes the classification to be discarded.</li>
    </ol>
  </div>

  <div class="grid2" style="margin-top:14px">
    <div class="card panel">
      <div class="panel-h"><h2>Date coverage</h2></div>
      <table class="ptable"><tbody>
        <tr><td>Earliest dated mention</td><td class="tnum">${dw.earliest_dated_mention ? fmtDate(dw.earliest_dated_mention) : "—"}</td></tr>
        <tr><td>Latest dated mention</td><td class="tnum">${dw.latest_dated_mention ? fmtDate(dw.latest_dated_mention) : "—"}</td></tr>
        ${DATA.meta.ranges.map(d => `<tr><td>Records within ${d} days</td><td class="tnum">${(t.ranges && t.ranges[d] && t.ranges[d].total) ?? 0}</td></tr>`).join("")}
        <tr><td>Undated (in no range)</td><td class="tnum">${t.undated ?? 0}</td></tr>
      </tbody></table>
      <p class="chart-note">${esc(dw.note || "")}</p>
    </div>
    <div class="card panel">
      <div class="panel-h"><h2>Unavailable sources</h2></div>
      ${(c.dormant || []).length ? `<div class="dormlist">${c.dormant.map(d => `<div class="dorm">
        <b>${esc(d.label)}</b>
        ${(d.blockers || []).map(x => `<span class="blk">${esc(x)}</span>`).join("")}
        ${d.how_to_enable ? `<span class="how"><b>Enable:</b> ${esc(d.how_to_enable)}</span>` : ""}
        ${d.fallback_in_use ? `<span class="how"><b>Fallback:</b> ${esc(d.fallback_in_use)}</span>` : ""}
      </div>`).join("")}</div>` : emptyMini("All configured sources ran.")}
    </div>
  </div>

  <div class="card panel" style="margin-top:14px">
    <div class="panel-h"><h2>Known coverage limits</h2><span class="hint">these bound what the numbers can mean</span></div>
    ${Object.keys(c.by_channel || {}).length || (c.global || []).length || Object.keys(c.by_range || {}).length
      ? `<ul class="cavlist">
          ${(c.global || []).map(x => `<li><b>All channels</b> ${esc(x)}</li>`).join("")}
          ${Object.entries(c.by_channel || {}).map(([ch, arr]) => arr.map(x => `<li><b>${esc(chLabel(ch))}</b> ${esc(x)}</li>`).join("")).join("")}
          ${Object.entries(c.by_range || {}).map(([d, arr]) => arr.map(x => `<li><b>${esc(d)}-day range</b> ${esc(x)}</li>`).join("")).join("")}
        </ul>`
      : emptyMini("No coverage limits recorded.")}
  </div>

  <div class="card panel" style="margin-top:14px">
    <div class="panel-h"><h2>Per-product source wiring</h2></div>
    <div class="tbl-scroll"><table class="ptable wide">
      <thead><tr><th>Product</th><th>Blog feed</th><th>YouTube channel</th><th>LinkedIn</th><th>X</th><th>Name disambiguation</th></tr></thead>
      <tbody>${DATA.meta.brand_order.map(id => {
        const b = DATA.brands[id];
        const cs = b.channel_sources || {};
        return `<tr>
          <td><b>${esc(b.name)}</b></td>
          <td>${cs.blog && cs.blog.endpoint ? '<span class="chip ok">RSS</span>' : `<span class="chip bad" title="${esc((cs.blog && cs.blog.note) || "")}">none</span>`}</td>
          <td>${cs.video && cs.video.endpoint ? '<span class="chip ok">channel RSS</span>' : `<span class="chip bad" title="${esc((cs.video && cs.video.note) || "")}">none</span>`}</td>
          <td><span class="chip nc">gated</span></td>
          <td><span class="chip nc">gated</span></td>
          <td>${b.ambiguous ? `<span class="chip warn" title="${esc(b.ambiguity_note || "")}">applied</span>` : '<span class="muted">not needed</span>'}</td>
        </tr>`;
      }).join("")}</tbody>
    </table></div>
  </div>

  <div class="card panel" style="margin-top:14px">
    <div class="panel-h"><h2>Excluded records</h2><button class="pill" id="loadAudit">Load audit →</button></div>
    <div id="auditBox"><p class="chart-note">${i.unverified_excluded} record(s) were collected but failed the gate, plus the legacy re-verification rejections. Load to inspect each with its reason.</p></div>
  </div>`;
}

/* ---------------------------------------------------------- provenance modal */
function showProvenance(url) {
  const m = (brand().mentions || []).find(x => x.url === url);
  if (!m) return;
  $("#modalCard").innerHTML = `
    <button class="close" data-mclose>×</button>
    <h2>Provenance</h2>
    <p class="genby">Every field below was recorded at collection time. Nothing here is inferred.</p>
    <table class="prov">
      <tr><td>Product</td><td><b>${esc(brandName(m.brand))}</b></td></tr>
      <tr><td>Channel</td><td>${esc(chLabel(m.channel))}</td></tr>
      <tr><td>URL</td><td><a href="${esc(m.url)}" target="_blank" rel="noopener">${esc(m.url)}</a></td></tr>
      <tr><td>HTTP status</td><td>${m.http_status ?? "—"} ${m.link_ok ? '<span class="chip ok">live</span>' : '<span class="chip bad">unreachable</span>'}</td></tr>
      <tr><td>Verified via</td><td>${esc(m.verified_via || "—")}</td></tr>
      <tr><td>Collected by</td><td><code>${esc(m.source)}</code></td></tr>
      <tr><td>Fetched at</td><td>${fmtDateTime(m.fetched_at)}</td></tr>
      <tr><td>Publication date</td><td>${m.date ? `${fmtDate(m.date)} <span class="muted">(${esc(m.date_method)})</span>` : '<em>none provable — excluded from date ranges</em>'}</td></tr>
      <tr><td>Matched alias</td><td><code>${esc(m.matched_alias || "—")}</code>${m.match_context ? ` <span class="muted">context: ${esc(m.match_context)}</span>` : ""}</td></tr>
      <tr><td>Sentiment</td><td>${m.sentiment ? `${esc(m.sentiment)} <span class="muted">(${esc(m.sentiment_method || "")})</span>` : "<em>unclassified</em>"}</td></tr>
    </table>
    <h4>Evidence excerpt</h4>
    <blockquote class="evidence">${esc(m.evidence)}</blockquote>
    ${m.sentiment_quote ? `<h4>Quote the sentiment was judged from</h4><blockquote class="evidence">${esc(m.sentiment_quote)}</blockquote>` : ""}`;
  $("#modal").classList.add("open");
}

async function loadAudit() {
  const box = $("#auditBox");
  box.innerHTML = '<p class="chart-note">Loading…</p>';
  try {
    const a = await (await fetch("/api/audit")).json();
    const ex = a.excluded_unverified || [];
    const lg = a.legacy_reverification;
    box.innerHTML = `
      ${lg ? `<p class="chart-note"><b>Legacy snapshot re-verification:</b> ${lg.passed} of ${lg.submitted} old mentions passed the gate; ${lg.rejected} were rejected. ${esc(lg.note || "")}</p>` : ""}
      <div class="tbl-scroll" style="max-height:340px"><table class="ptable">
        <thead><tr><th>Product</th><th>URL</th><th>Why excluded</th></tr></thead>
        <tbody>${[...ex.map(r => ({ b: r.brand, u: r.url, why: r.reason })),
          ...((lg && lg.rejections) || []).map(r => ({ b: r.brand_id, u: r.url, why: r.reason }))]
          .slice(0, 200)
          .map(r => `<tr><td>${esc(brandName(r.b) || r.b || "—")}</td><td class="urlcell"><a href="${esc(r.u)}" target="_blank" rel="noopener">${esc((r.u || "").slice(0, 70))}</a></td><td>${esc(r.why)}</td></tr>`).join("") ||
          '<tr><td colspan="3">Nothing excluded.</td></tr>'}
        </tbody></table></div>`;
  } catch (e) {
    box.innerHTML = '<p class="chart-note">Could not load /api/audit.</p>';
  }
}

/* ---------------------------------------------------------------- render */
function render() {
  // An Opportunities payload kept from an older build (it was on screen when the
  // build changed) is recomputed once the user leaves the tab — unless the tab
  // already loaded a fresh one itself (window change, its own Refresh).
  if (window.__d360_opps_stale) {
    if (window.__d360_opps !== window.__d360_opps_stale) window.__d360_opps_stale = null;
    else if (STATE.view !== "opportunities") {
      window.__d360_opps_days = (window.__d360_opps && window.__d360_opps.window_days) || window.__d360_opps_days;
      window.__d360_opps = null; window.__d360_opps_stale = null;
    }
  }
  $("#tabs").innerHTML = TABS.map(t => {
    const cnt = {
      mentions: filtered().length,
      recommendations: (DATA.recommendations && (DATA.recommendations.recommendations || []).length) || null,
      competitors: (DATA.competitors && (DATA.competitors.competitors || []).length) || null,
      opportunities: (window.__d360_opps && window.__d360_opps.totals
        && window.__d360_opps.totals.competitor_negatives) || null,
    }[t.id];
    return `<button class="tab" data-tab="${t.id}" aria-selected="${STATE.view === t.id}">${t.label}${cnt != null ? `<span class="cnt tnum">${cnt}</span>` : ""}</button>`;
  }).join("");

  const viewCtx = () => ({ esc, DATA, fmtDate, fmtDateTime, render });
  const map = {
    mentions: viewMentions,
    daily: () => window.D360Daily.view(viewCtx()),
    competitors: () => window.D360Views.viewCompetitors(viewCtx()),
    opportunities: () => window.D360Opportunities.view(viewCtx()),
    ai: viewAI,
    recommendations: viewRecs,
    sources: viewSources,
    settings: () => window.D360Views.viewSettings(viewCtx()),
  };

  // NOTE: the `active` class is required — styles.css sets `.view{display:none}`
  // and only `.view.active` is visible. Omitting it renders the whole view into
  // the DOM and then hides it, which looks exactly like "no data".
  let body;
  try {
    body = (map[STATE.view] || viewOverview)();
  } catch (err) {
    // Never leave a blank page. A view that throws must say so, because a silent
    // blank screen is indistinguishable from an empty dataset.
    console.error("view render failed:", err);
    body = `<div class="empty big">
      <h3>This view failed to render</h3>
      <p>The data loaded (${DATA.meta.integrity.verified_records} verified records), but building the
      <b>${esc(STATE.view)}</b> view threw an error. This is a bug in the dashboard, not missing data.</p>
      <p class="sub"><code>${esc(String(err && err.message || err))}</code></p>
      <p class="sub">Full stack is in the browser console.</p>
    </div>`;
  }
  $("#views").innerHTML = `<section class="view active">${body}</section>`;

  if (STATE.view === "mentions") {
    try { renderMentionList(); } catch (err) { console.error("mention list failed:", err); }
  }
  if (STATE.view === "settings") {
    try { window.D360Views.bindSettings(viewCtx()); } catch (err) { console.error("settings bind failed:", err); }
    if (!window.__d360_digest_loaded) {
      window.__d360_digest_loaded = true;
      window.D360Views.loadDigest()
        .then(() => { if (STATE.view === "settings") render(); })
        .catch(() => {});
    }
  }
  if (STATE.view === "ai") {
    // Bind after the HTML is in the DOM, and re-render once the side payloads
    // (metrics, history, citations) arrive so the panels fill in rather than
    // blocking the first paint on three extra requests.
    try { window.D360AI.bindAI({ DATA, STATE, esc }); } catch (err) { console.error("ai bind failed:", err); }
    if (!window.__d360_ai_loaded) {
      window.__d360_ai_loaded = true;
      Promise.all([window.D360AI.loadAiSide(), window.D360AI.loadCitations(STATE.brand)])
        .then(() => { if (STATE.view === "ai") render(); })
        .catch(() => {});
    }
  }
  if (STATE.view === "opportunities") {
    try { window.D360Opportunities.bind(viewCtx()); } catch (err) { console.error("opportunities bind failed:", err); }
    if (!window.__d360_opps) {
      // Fetched on first visit rather than at boot: it is a second pass over
      // the whole brands payload, and most sessions never open this tab.
      window.D360Opportunities.load(window.__d360_opps_days || 7)
        .then(() => { if (STATE.view === "opportunities") render(); })
        .catch(err => console.error("opportunities load failed:", err));
    }
  }
  if (STATE.view === "competitors") {
    try { window.D360Views.bindCompetitors(viewCtx()); } catch (err) { console.error("competitors bind failed:", err); }
    if (!window.__d360_dirs_loaded) {
      window.__d360_dirs_loaded = true;
      window.D360Directories.load()
        .then(() => { if (STATE.view === "competitors") render(); })
        .catch(() => {});
    }
  }
  $("#brandLabel").textContent = brand().name;
  $("#dateLabel").textContent = RANGE_LABELS[STATE.range];
  window.scrollTo({ top: 0 });
}
function go(v) { STATE.view = v; STATE.page = 1; render(); }

/* ---------------------------------------------------------------- events */
document.addEventListener("click", e => {
  const t = e.target;
  const tab = t.closest("[data-tab]"); if (tab) return go(tab.dataset.tab);
  const goto = t.closest("[data-goto]"); if (goto) return go(goto.dataset.goto);
  const pg = t.closest("[data-pg]");
  if (pg) { STATE.page = +pg.dataset.pg; renderMentionList(); $("#pager").scrollIntoView({ block: "nearest" }); return; }
  const brow = t.closest("[data-brandrow]");
  if (brow) { STATE.brand = brow.dataset.brandrow; STATE.page = 1; window.__d360_ai_loaded = false; return render(); }
  const sbtn = t.closest("[data-sent-btn]");
  if (sbtn) {
    const v = sbtn.dataset.sentBtn;
    STATE.sentiments = STATE.sentiments.includes(v) ? STATE.sentiments.filter(x => x !== v) : [...STATE.sentiments, v];
    STATE.page = 1; return render();
  }
  const fchip = t.closest(".fchip[data-chan]");
  if (fchip) {
    const id = fchip.dataset.chan;
    STATE.channels = STATE.channels.includes(id) ? STATE.channels.filter(x => x !== id) : [...STATE.channels, id];
    STATE.page = 1; return render();
  }
  const ch = t.closest(".chcard[data-chan]");
  if (ch) {
    const id = ch.dataset.chan;
    STATE.channels = STATE.channels.includes(id) ? STATE.channels.filter(x => x !== id) : [...STATE.channels, id];
    STATE.page = 1; return render();
  }
  if (t.closest("#clearFilters")) { STATE.channels = []; STATE.sentiments = []; STATE.page = 1; return render(); }
  if (t.closest("#mentionRefreshBtn")) return runMentionRefresh();
  if (t.closest("#recRefreshBtn")) return refreshRecs();
  // The unclassified caveat is a filter, not just a note: a reader told that
  // 1,385 records are excluded from the sentiment figures should be one click
  // away from reading them, rather than hunting for the chip.
  const su = t.closest("[data-show-unclassified]");
  if (su) { STATE.view = "mentions"; STATE.sentiments = ["unclassified"]; STATE.page = 1; return render(); }
  const rt = t.closest("[data-rectype]"); if (rt) { STATE.recType = rt.dataset.rectype; return render(); }
  const prov = t.closest("[data-prov]"); if (prov) return showProvenance(prov.dataset.prov);
  if (t.closest("[data-mclose]") || t.id === "modal") { $("#modal").classList.remove("open"); return; }
  if (t.closest("#loadAudit")) return loadAudit();
  const bb = t.closest("#brandBtn"); if (bb) return openBrandMenu(bb);
  const db = t.closest("#dateBtn"); if (db) return openDateMenu(db);
  if (!t.closest(".menu") && !t.closest("#brandBtn") && !t.closest("#dateBtn")) closeMenus();
});

document.addEventListener("change", e => {
  const t = e.target;
  if (t.dataset && t.dataset.chan != null && t.type === "checkbox") {
    const v = t.dataset.chan;
    STATE.channels = t.checked ? [...STATE.channels, v] : STATE.channels.filter(x => x !== v);
    STATE.page = 1; renderMentionList(); return;
  }
  if (t.dataset && t.dataset.sent != null) {
    const v = t.dataset.sent;
    STATE.sentiments = t.checked ? [...STATE.sentiments, v] : STATE.sentiments.filter(x => x !== v);
    STATE.page = 1; renderMentionList(); return;
  }
  if (t.id === "discoveredToggle") { STATE.includeDiscovered = t.checked; STATE.page = 1; return render(); }
  if (t.id === "sortSel") { STATE.sort = t.value; return renderMentionList(); }
  if (t.id === "recOwnerSel") { STATE.recOwner = t.value; return render(); }
  if (t.id === "recModeSel") {
    STATE.recMode = t.value;
    STATE.recType = "all";
    // Switching into live mode with nothing loaded would render an empty state
    // that reads as "no recommendations" rather than "not fetched yet".
    if (STATE.recMode === "live" && !window.__d360_liveRecs) return refreshRecs();
    return render();
  }
  if (t.id === "recDaysSel") { STATE.recDays = parseInt(t.value, 10) || 7; return refreshRecs(); }
});

let openMenu = null;
function closeMenus() { if (openMenu) { openMenu.remove(); openMenu = null; } }
function placeMenu(btn, m) {
  document.body.appendChild(m);
  const r = btn.getBoundingClientRect();
  m.style.top = r.bottom + 6 + "px";
  m.style.right = window.innerWidth - r.right + "px";
  openMenu = m;
}
function openBrandMenu(btn) {
  closeMenus();
  const m = document.createElement("div");
  m.className = "menu";
  m.innerHTML = DATA.meta.brand_order.map(id => {
    const b = DATA.brands[id];
    const n = filtered(id).length;
    return `<button data-brand="${id}" aria-selected="${STATE.brand === id}">${esc(b.name)}
      ${b.primary ? '<span class="badge brand xs">you</span>' : ""}
      <span class="mcount tnum">${n}</span></button>`;
  }).join("");
  m.querySelectorAll("[data-brand]").forEach(b => b.onclick = () => {
    STATE.brand = b.dataset.brand; STATE.channels = []; STATE.sentiments = []; STATE.page = 1;
    // Citation analysis and the metrics row are per-brand, so they must be
    // re-fetched rather than showing the previous brand's numbers.
    window.__d360_ai_loaded = false;
    closeMenus(); render();
  });
  placeMenu(btn, m);
}
function openDateMenu(btn) {
  closeMenus();
  const m = document.createElement("div");
  m.className = "menu";
  const t = DATA.meta.totals || {};
  m.innerHTML = [...DATA.meta.ranges, "all"].map(d => {
    const n = d === "all" ? t.total : (t.ranges && t.ranges[d] ? t.ranges[d].total : 0);
    return `<button data-range="${d}" aria-selected="${String(STATE.range) === String(d)}">${RANGE_LABELS[d]}<span class="mcount tnum">${n}</span></button>`;
  }).join("") + `<div class="mdiv"></div><p class="menunote">Counts are all 7 products combined, dated records only. ${t.undated || 0} undated record(s) sit outside every range.${liveShownCount() ? ` ${liveShownCount()} live mention(s) from your sweeps are shown in the views but not yet in these counts.` : ""}</p>`;
  m.querySelectorAll("[data-range]").forEach(b => b.onclick = () => {
    STATE.range = b.dataset.range === "all" ? "all" : +b.dataset.range;
    STATE.page = 1; closeMenus(); render();
  });
  placeMenu(btn, m);
}

/* theme */
function applyTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  store.s("d360ci_theme", t);
  $("#themeIcon").innerHTML = t === "dark"
    ? '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'
    : '<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/>';
}
$("#themeBtn").onclick = () => {
  const cur = document.documentElement.getAttribute("data-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  applyTheme(cur === "dark" ? "light" : "dark");
};
window.addEventListener("resize", closeMenus);

/* boot */
/** The page footer: build time and record counts of the data on screen. */
function renderFoot() {
  if (!DATA || !DATA.meta || !$("#foot")) return;
  const i = DATA.meta.integrity;
  $("#foot").innerHTML = `<b>Document360 Competitive Intelligence</b> — self-owned monitoring across ${DATA.meta.brand_order.length} products and ${DATA.meta.channels.length} channels. No third-party monitoring connector.
    Built ${fmtDateTime(DATA.meta.built_at)} from ${i.verified_records} verified records.
    Every mention links to its exact source and carries the excerpt its sentiment was judged from.
    ${i.sentiment_unclassified
      ? `<b>${i.sentiment_unclassified} record(s) remain unclassified</b> and are excluded from all sentiment figures —
         <button class="linky" data-show-unclassified="1">read them under the Unclassified filter</button>.
         They are shown, never hidden, and never counted as neutral.`
      : ""}
    ${i.sentiment_classified_by_lexicon
      ? `Of ${i.sentiment_classified} classified, ${i.sentiment_classified_by_claude} were read by Claude against a
         grounded quote and ${i.sentiment_classified_by_lexicon} by phrase match anchored to a sentence naming the
         brand — two different strengths of evidence, counted separately.`
      : ""}`;
}

async function boot() {
  applyTheme(store.g("d360ci_theme") || "light");
  try {
    DATA = await (await fetch("/api/data", { cache: "no-store" })).json();
  } catch (e) {
    $("#views").innerHTML = '<div class="empty big"><h3>Could not reach the data API</h3><p>Start the server with <code>npm start</code>.</p></div>';
    return;
  }
  if (DATA.error) {
    $("#views").innerHTML = `<div class="empty big"><h3>No data built yet</h3><p>${esc(DATA.message)}</p></div>`;
    return;
  }
  try { await window.D360Views.loadWebhook(); } catch (e) { /* settings will show unconfigured */ }
  renderFoot();
  render();
  // A tab left open shows yesterday's build forever unless something asks.
  // Check whenever it comes back into view; reload only if the build changed.
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reloadIfNewer({ background: true }); });
  window.addEventListener("focus", () => reloadIfNewer({ background: true }));
}
boot();

/* ==========================================================================
   Daily — the 10:00 IST run's analysis

   One table that answers "what happened yesterday, and is it unusual?" for every
   tracked product, correlated against the last 7 and last 30 days, then the
   run's own health and the new mentions it added.

   Reads DATA.daily (data/daily-latest.json, written by collectors/daily-analysis.js).
   Every figure is a count of verified records; nothing here is estimated. A run
   step that failed is shown at the top, never hidden behind the numbers.
   ========================================================================== */
(function () {
  const PLATFORM = { linkedin: "LinkedIn", x: "X", facebook: "Facebook", instagram: "Instagram", youtube: "YouTube", reddit: "Reddit", google: "Google", blog: "Blog", web: "Web", event: "Event" };
  const SIGNAL = { spike: "▲ spike", quiet: "▽ quiet", normal: "normal" };

  function view({ esc, DATA, fmtDateTime }) {
    const d = DATA.daily;
    if (!d) {
      return `<div class="empty big"><h3>No daily analysis yet</h3>
        <p>The daily run writes this at about 10:00 IST. Until the first run completes, use the Mentions tab.</p></div>`;
    }
    const run = d.run;
    const failed = run ? (run.steps || []).filter(s => !s.ok && !s.skipped) : [];
    const n = v => (v == null ? "–" : v);
    const pct = v => (v == null ? "–" : (v > 0 ? "+" : "") + v + "%");
    const plats = p => Object.entries(p || {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(PLATFORM[k] || k)} ${v}`).join(" · ") || "–";

    const health = run
      ? (failed.length
        ? `<div class="note" style="border-left:3px solid var(--neg,#c0392b)"><b>Daily run ${esc(run.date)}: ${failed.length} step(s) failed.</b>
            <ul>${failed.map(s => `<li><b>${esc(s.name)}</b> — ${esc(String(s.detail || "").split("\n").slice(-1)[0])}</li>`).join("")}</ul>
            Figures below are built from whatever did succeed.</div>`
        : `<div class="note">Daily run ${esc(run.date)} completed — ${(run.steps || []).length} steps OK${run.finished_at ? ", finished " + esc(fmtDateTime ? fmtDateTime(run.finished_at) : run.finished_at) : ""}.</div>`)
      : `<div class="note">No run record attached to this analysis.</div>`;

    const rows = d.brands.map(b => `<tr>
      <td><b>${esc(b.name)}</b></td>
      <td class="tnum">${b.yesterday.total}</td>
      <td class="tnum">${b.today_so_far.total}</td>
      <td class="tnum">${b.last7.total}</td>
      <td class="tnum">${b.last30.total}</td>
      <td class="tnum">${b.avg_per_day_7}</td>
      <td class="tnum">${b.avg_per_day_30}</td>
      <td class="tnum">${pct(b.week_over_week_pct)}</td>
      <td class="tnum">${b.share_of_voice_7}%</td>
      <td class="tnum">${n(b.net_sentiment_7)}</td>
      <td>${b.signal === "normal" ? `<span class="sub">normal</span>` : `<span class="badge">${SIGNAL[b.signal]}</span>`}</td>
    </tr>`).join("");

    const spikes = d.brands.filter(b => b.signal === "spike");
    const newOnes = d.brands.filter(b => b.new_items_count);

    return `
      <div class="panel-h"><h2 class="vh2">Daily mentions — ${esc(d.date)} (IST)</h2></div>
      <p class="vsub">Complete day analysed: <b>${esc(d.windows.yesterday)}</b>. Last 7 days ${esc(d.windows.last7.join(" → "))};
        last 30 days ${esc(d.windows.last30.join(" → "))}. ${esc(d.basis_note)}</p>
      ${health}
      <div class="card"><div class="tbl-scroll"><table class="ptable">
        <thead><tr><th>Product</th><th>Yesterday</th><th>Today so far</th><th>7 days</th><th>30 days</th>
          <th>avg/day 7d</th><th>avg/day 30d</th><th>Week on week</th><th>Share of voice 7d</th><th>Net sentiment 7d</th><th>Signal</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
        <p class="chart-note">Spike = yesterday ≥ 3 and ≥ 2× the 30-day daily average. Net sentiment = (positive − negative) ÷ classified, last 7 days; "–" when nothing was classified.</p>
      </div>
      ${spikes.length ? `<div class="card"><h3>Spikes</h3><ul>${spikes.map(b => `<li><b>${esc(b.name)}</b>: ${b.yesterday.total} yesterday vs ${b.avg_per_day_30}/day 30-day average (${n(b.yesterday_vs_avg30)}×) — ${plats(b.yesterday.platforms)}</li>`).join("")}</ul></div>` : ""}
      <div class="card"><h3>By platform — last 7 days</h3><div class="tbl-scroll"><table class="ptable">
        <thead><tr><th>Product</th><th>Platforms (7d)</th><th>Platforms (30d)</th></tr></thead>
        <tbody>${d.brands.filter(b => b.last30.total).map(b => `<tr><td>${esc(b.name)}</td><td>${plats(b.last7.platforms)}</td><td>${plats(b.last30.platforms)}</td></tr>`).join("")}</tbody>
      </table></div></div>
      <div class="card"><h3>New mentions found by this run</h3>
        ${newOnes.length ? newOnes.map(b => `<h4>${esc(b.name)} <span class="sub">(${b.new_items_count})</span></h4><ul>${b.new_items.slice(0, 10).map(it =>
          `<li><span class="chip">${esc(PLATFORM[it.platform] || it.platform)}</span> <a href="${esc(it.url)}" target="_blank" rel="noopener">${esc(it.title || it.url)}</a>
            <span class="sub">— ${esc(it.day)} (${esc(it.basis)}), ${esc(it.sentiment)}</span></li>`).join("")}</ul>`).join("")
        : `<p class="sub">No new verified mentions were added by this run.</p>`}
      </div>`;
  }

  window.D360Daily = { view };
})();

/**
 * Store record -> the wire record the dashboard renders.
 *
 * Shared by collectors/build.js (which writes data/*.json) and the live-refresh
 * route (which, on a read-only host, returns freshly verified records already
 * in wire form so the open dashboard can show them before the runner has
 * committed and redeployed). One implementation, so a live row and a built row
 * can never disagree about dates, sentiment or provenance.
 */
const { normaliseChannel, verificationStatus } = require("./record");
const signals = require("./signals");

/**
 * Whole days between a stored date and now.
 *
 * ACCEPTS BOTH SHAPES, AND THAT IS THE POINT. This used to unconditionally
 * append "T00:00:00Z", which is correct for the "YYYY-MM-DD" that lib/verify's
 * toIsoDate() produces and catastrophic for a full ISO timestamp: appending it
 * to "2026-09-17T18:11:07.000Z" yields an unparseable string, `new Date` gives
 * Invalid Date, the arithmetic gives NaN — and `JSON.stringify(NaN)` writes
 * `null`.
 *
 * So the record silently became UNDATED. Not an error, not a warning: a real,
 * exactly-dated Reddit comment landed in the store dated, and came out of the
 * build indistinguishable from a page with no date at all. 99 records at the
 * point this was caught, all of them excluded from every range bucket.
 *
 * A date helper that only accepts one of the two formats this codebase produces
 * is a trap for every adapter written after it, so the fix belongs here rather
 * than in the adapter that happened to step on it.
 */
function daysAgo(iso, now) {
  if (!iso) return null;
  const raw = String(iso);
  // A bare date needs the time appended to be read as UTC rather than local.
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + "T00:00:00Z" : raw);
  if (Number.isNaN(d.getTime())) return null;
  return Math.floor((now - d.getTime()) / 864e5);
}

/**
 * Grounded enrichment, applied at build time rather than stored.
 *
 * Sentiment, the three-bullet brief and the priority band are all DERIVED from
 * the evidence excerpt that is already in the store. Deriving them here rather
 * than writing them back means a change to the lexicon takes effect on the next
 * build instead of requiring a re-classification pass over 1,521 records, and it
 * keeps the store as what it is meant to be: fetched bytes and nothing else.
 *
 * PRECEDENCE, AND WHY IT MATTERS: a stored Claude classification always wins. It
 * was verified against a grounded quote by a stronger reader than a regex, and
 * silently overwriting 106 verified judgements with lexicon output would be a
 * downgrade disguised as an improvement. The lexicon only fills the gap where
 * there is no judgement at all, and says so via `sentiment_grade`.
 */

function enrich(r) {
  const text = r.evidence || "";
  const alias = r.matched_alias || null;

  /* A stored judgement is authoritative for the VERDICT. The lexicon still runs
   * alongside it, for a reason found while building the opportunities view:
   * Claude-classified records carry a sentiment and a rationale but no theme
   * and, for some, no quote — so a negative Mintlify record rendered as a card
   * with "null" where the complaint should be. The lexicon supplies the theme
   * and the quote in that case, and never touches the verdict. */
  const existing = r.sentiment || null;
  const lex = signals.classifySentiment(text, { alias });

  const sentiment = existing || (lex ? lex.sentiment : null);
  const grade = existing ? (r.sentiment_method ? "claude" : "stored") : (lex ? "lexicon" : null);

  /* Themes are only meaningful when they agree with the verdict. A record
   * Claude called negative, where the only lexicon hit is praise, gets no
   * theme rather than a contradictory one. */
  const lexAgrees = !!lex && (!existing || lex.sentiment === existing);

  const brief = signals.summarise(text, { alias, max: 3 });
  const intent = signals.intentSignals(text);
  const prio = signals.priority(
    r,
    lexAgrees ? Object.assign({}, lex, { sentiment })
      : (existing ? { sentiment: existing, negative_hits: [], themes: [] } : null)
  );

  return {
    sentiment,
    sentiment_grade: grade,
    sentiment_quote: r.sentiment_quote || (lexAgrees && lex.trigger ? lex.trigger.quote : null),
    sentiment_phrase: lexAgrees && lex.trigger ? lex.trigger.phrase : null,
    sentiment_confidence: existing ? null : (lex ? lex.confidence : null),
    themes: lexAgrees ? lex.themes : [],
    negative_hits: lexAgrees ? lex.negative_hits : [],
    positive_hits: lexAgrees ? lex.positive_hits : [],
    brief,
    intent_signals: intent,
    priority: prio.band,
    priority_score: prio.score,
    priority_factors: prio.factors,
    // Only for a NEGATIVE mention of a product that is not ours: what we can do
    // about it. Explicitly a recommendation, never presented as an observation.
    /* A play needs a theme to answer, so it needs a lexicon hit that agrees with
     * the verdict. A negative record with no identifiable complaint gets no
     * suggested response — better an empty slot than a generic one. */
    play: (sentiment === "negative" && lexAgrees && r.brand_id !== "document360")
      ? signals.play(Object.assign({}, r, { source_text: text }), Object.assign({}, lex, { sentiment }), brandNameOf(r.brand_id))
      : null,
  };
}

/**
 * Recover a LinkedIn author from the page's own text.
 *
 * The SERP-time extractor gets the name from the result title or the URL
 * handle, and both legitimately fail: a title like "#nuclei #grasshopper3d" has
 * no name in it, and a handle like `saravanamv` is a single token that could be
 * anything — guessing a person's name from it would be inventing one.
 *
 * But LinkedIn's own page markup says it plainly: "View profile for Saravana
 * Kumar". That is the source naming the author, not us inferring it, so it is
 * fair to read. Recovering it here rather than in the collector means it also
 * fixes records already in the store, without a re-fetch.
 *
 * Returns null when the text does not say. A digest row reading "unknown" is
 * correct; one reading a made-up name is not.
 */
function linkedinAuthorFromEvidence(text) {
  const t = String(text || "").replace(/\s+/g, " ");

  /* The name class deliberately excludes "." — including it made the match run
   * straight through a sentence boundary: LinkedIn renders the profile card as
   * "View profile for Saravana Kumar - Saravana Kumar." and the greedy class
   * swallowed both, yielding "Saravana Kumar. Saravana Kumar". A person's name
   * is letters, apostrophes and hyphens; a full stop ends it. */
  const NAME = "\\p{Lu}[\\p{L}'\u2019-]+(?:\\s+\\p{Lu}[\\p{L}'\u2019-]+){0,3}";

  let m = new RegExp("View profile for (" + NAME + ")", "u").exec(t);
  if (m) return m[1].trim();

  m = new RegExp("(" + NAME + ")(?:'|\u2019)s Post\\b", "u").exec(t);
  if (m) return m[1].trim();

  return null;
}

function brandNameOf(id) {
  try { return require("./brands").brand(id).name; } catch (e) { return id; }
}

function toWire(r, nowMs = Date.now()) {
  const e = enrich(r);
  const firstSeen = (r.first_seen || r.fetched_at || null);
  const firstSeenDay = firstSeen ? String(firstSeen).slice(0, 10) : null;
  const effective = r.published_at || firstSeenDay;
  return {
    brand: r.brand_id,
    channel: normaliseChannel(r.channel),
    url: r.url,
    domain: r.domain,
    title: r.title,
    date: r.published_at || null,
    date_confidence: r.date_confidence,
    date_method: r.date_method || null,
    days_ago: r.published_at ? daysAgo(r.published_at, nowMs) : null,

    first_seen: firstSeenDay,
    effective_date: effective,
    date_basis: r.published_at ? "published" : (firstSeenDay ? "discovered" : "none"),
    effective_days_ago: effective ? Math.max(0, daysAgo(effective, nowMs)) : null,

    // API-provider + classification fields, surfaced so the UI can show which
    // system produced each value rather than presenting them all as equivalent.
    // A LinkedIn record with no author is recoverable from the page text, which
    // names the poster even when the URL handle and the SERP title do not.
    author: r.author || (normaliseChannel(r.channel) === "linkedin"
      ? linkedinAuthorFromEvidence(r.evidence)
      : null),
    author_source: r.author
      ? "collector"
      : (normaliseChannel(r.channel) === "linkedin" && linkedinAuthorFromEvidence(r.evidence)
        ? "recovered from the page's own profile markup"
        : null),

    api_source: r.api_source || r.source_adapter,
    verification_status: verificationStatus(r),
    relevance_score: r.relevance_score ?? null,
    relevance_comment: r.relevance_comment || null,
    confidence_score: r.confidence_score ?? null,
    mention_type: r.mention_type || null,
    mention_type_basis: r.mention_type_basis || null,
    buying_intent: !!r.buying_intent,
    buying_intent_basis: r.buying_intent_basis || null,
    comparison_products: r.comparison_products || [],
    is_event: !!r.is_event,
    is_sponsorship: !!r.is_sponsorship,
    event_basis: r.event_basis || null,
    engagement: r.engagement || null,
    provider_tags: r.provider_tags || [],
    also_seen_in: r.also_seen_in || [],
    sentiment: e.sentiment,
    sentiment_method: r.sentiment_method || (e.sentiment_grade === "lexicon"
      ? "phrase lexicon, anchored to a sentence naming the brand"
      : null),
    sentiment_grade: e.sentiment_grade,
    sentiment_quote: e.sentiment_quote,
    sentiment_phrase: e.sentiment_phrase,
    sentiment_confidence: e.sentiment_confidence,
    sentiment_rationale: r.sentiment_rationale || null,
    themes: e.themes,
    negative_hits: e.negative_hits,
    positive_hits: e.positive_hits,

    // The three-bullet brief. Every bullet is a verbatim sentence from the
    // evidence above — selected, trimmed, never rewritten.
    brief: e.brief,
    intent_signals: e.intent_signals,
    priority: e.priority,
    priority_score: e.priority_score,
    priority_factors: e.priority_factors,
    play: e.play,

    evidence: r.evidence,
    evidence_source: r.evidence_source,
    source: r.source_adapter,
    link_ok: !!r.url_verified,
    http_status: r.http_status,
    verified_via: r.verification_method,
    matched_alias: r.matched_alias,
    match_context: r.match_context_term || null,
    fetched_at: r.fetched_at,
    extra: r.extra || {},
  };
}

module.exports = { daysAgo, enrich, linkedinAuthorFromEvidence, brandNameOf, toWire };

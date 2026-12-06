# Daily browser sweep — 10:00 IST runbook

Run by the Claude desktop app's scheduled task **`d360-daily-mention-sweep`** on the
always-on laptop. It adds what `.github/workflows/refresh.yml` cannot reach — posts
visible only to a logged-in browser — then classifies, analyses and publishes.

```
prepare ─▶ browser sweep (Claude in Chrome) ─▶ ingest ─▶ sentiment (Claude) ─▶ publish ─▶ report
 git sync     56 read-only searches            verify      grounded quotes        build, analyse,
                                                gate                                commit, push → artifact (npm run artifact:export)
```

The 2-hourly GitHub Action keeps running the API collectors (blogs, YouTube, HN,
X API, LinkedIn public pages, Apify/Reddit…) for all products in
`config/brands.json`. This run does not replace it.

## Hard rules for the sweep

1. **Read-only.** Navigate and run the extractor snippets. Never click, type, react,
   follow, message, or open a menu. (A click on a LinkedIn post timestamp once
   opened the Document360 Company Page *admin* view.) The extractor scrolls the
   results list itself; nothing else may touch the page.
2. **One tab, in front.** Use one tab in the MCP group for every search, one search
   at a time; never touch the user's tabs. Chrome throttles timers in background
   tabs, which stalls the extractor's scrolling — so no parallel tabs.
3. **Stop, don't bypass.** A CAPTCHA, "unusual activity", login wall or security
   check means: record the failure, skip that platform for the rest of the run,
   carry on with the others. Never solve or work around it. Never sign in.
4. **Never transcribe by hand.** Results leave the page only as the browser tool's
   output; `harvest.js` reads them back verbatim from the session transcript. Each
   item carries an in-page checksum that ingest re-verifies; an altered item is rejected.
5. Reddit is blocked for the browser agent — it is covered by the Action.

## Steps

```bash
cd C:/Users/SuryaVenkatasubraman/Documents/document360-competitive-intel
node collectors/daily-run.js prepare          # git pull --ff-only, open today's run record
node collectors/browser/plan.js               # today's 56 searches: [{brand_id, platform, url}]
node collectors/browser/extractors.js linkedin   # print each snippet once (x, google too)
```

For each plan entry, in order (one tab, one search at a time):

1. `navigate` to the entry's `url`.
2. Start the extractor — paste the output of
   `node collectors/browser/extractors.js <platform> --days=<N> --scrolls=<S> --async`
   into `javascript_tool` (returns `"started"`; the run is detached because a deep
   LinkedIn scroll outlives the tool's 45 s limit).
3. Poll with `node collectors/browser/extractors.js poll` until `done: true`.
4. Page the result out: `node collectors/browser/extractors.js page --from=0,25,50… --size=25 --run=<RUN>`
   (RUN = `<platform>-<brand>-<HHMMSS>`, unique per search).
5. `node collectors/browser/harvest.js <RUN> <scratch>/<RUN>.json` — reassembles the
   pages verbatim from the transcript and refuses if any page is missing.
6. `node collectors/browser/plan.js add <brand_id> <platform> --days=<N> <scratch>/<RUN>.json`

| platform | --scrolls | what the extractor does | pacing |
|---|---|---|---|
| `linkedin` | (ignored) | steps down the date-sorted results one screen at a time until the window ends (LinkedIn loads a page when its sentinel scrolls into view; jumping to the footer skips it). Pairs each post with its id by position in LinkedIn's own data, cross-checked against the id's embedded time | ≥ 20 s between searches |
| `x` | 40 | live search with `since:`, harvests after every scroll (X drops scrolled-away tweets), stops at the window edge | ≥ 10 s |
| `google` / `google_social` | 0 | one results page (`--start=10` for page 2) | ≥ 30 s; stop at the first CAPTCHA |

Daily runs use `--days=2`; a backfill uses `--days=30`.

If navigation itself fails or is blocked: `node collectors/browser/plan.js fail <brand_id> <platform> <reason>`.

Then:

```bash
node collectors/daily-run.js ingest           # browser items -> verification gate -> store; queues new items
```

**Sentiment.** Read `collectors/store/pending-classification.json`. For each item,
write `{"answers":[{"id","sentiment","quote","rationale"}]}` to
`collectors/store/claude-answers.json` — `quote` copied character-for-character from
that item's evidence (checked mechanically). Thin evidence → `neutral`. Skip if the
queue is empty.

```bash
node collectors/daily-run.js publish          # apply sentiment, build, daily-analysis, deploy-check, commit, push
node collectors/browser/plan.js summary       # sweep coverage + failures
node collectors/daily-run.js status           # DAILY_RUN_SUMMARY line
```

## Outputs

- `data/daily-latest.json` → the dashboard's **Daily** tab
- `data/daily/<date>.md` → the day's report (yesterday, today-so-far, 7d, 30d, spikes, new mentions)
- `collectors/store/daily-runs.json` → every step's ok/failed with reason
- `collectors/store/browser-inbox/<date>/` → raw captures (gitignored, deleted after 14 days)

## When something fails

Every step is recorded, and the Daily tab shows failed steps at the top. Common causes:

| Symptom | Likely cause | Fix |
|---|---|---|
| `git_sync` failed | local edits to tracked data, or offline | `git status`; restore data files |
| a platform has a "login wall" failure | Chrome session expired | sign back in to that site in Chrome |
| a platform has a CAPTCHA failure | rate-limited | nothing — next day usually clears; reduce brands if it repeats |
| `git_push` failed 3× | refresh.yml kept moving `main` | re-run `node collectors/daily-run.js publish` |
| LinkedIn `kept: 0` with many `ambiguous` | post text not found in LinkedIn's data, or its id contradicts the shown time | expected; precision over recall |
| LinkedIn `scroll_ended: round-cap` | the brand had more posts than 240 scroll steps load | counts for that brand are a floor |
| `harvest.js`: page missing | a page result was truncated | re-fetch that offset with `--size=12`, same RUN |
| an extractor returns 0 on every brand | the site changed its markup | update `collectors/browser/extractors.js` |

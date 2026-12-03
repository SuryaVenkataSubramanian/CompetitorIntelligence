# Daily browser sweep — 10:00 IST runbook

Run by the Claude desktop app's scheduled task **`d360-daily-mention-sweep`** on the
always-on laptop. It adds what `.github/workflows/refresh.yml` cannot reach — posts
visible only to a logged-in browser — then classifies, analyses and publishes.

```
prepare ─▶ browser sweep (Claude in Chrome) ─▶ ingest ─▶ sentiment (Claude) ─▶ publish ─▶ report
 git sync     56 read-only searches            verify      grounded quotes        build, analyse,
                                                gate                                commit, push → Vercel
```

The 2-hourly GitHub Action keeps running the API collectors (blogs, YouTube, HN,
X API, LinkedIn public pages, Apify/Reddit…) for all products in
`config/brands.json`. This run does not replace it.

## Hard rules for the sweep

1. **Read-only.** Navigate and run the extractor. Never click, scroll, type, react,
   follow, message, or open a menu. (A click on a LinkedIn post timestamp once
   opened the Document360 Company Page *admin* view.)
2. **Own tab only.** Create a new tab in the MCP group; never touch the user's tabs.
   Close it at the end.
3. **Stop, don't bypass.** A CAPTCHA, "unusual activity", login wall or security
   check means: record the failure, skip that platform for the rest of the run,
   carry on with the others. Never solve or work around it. Never sign in.
4. **Never transcribe by hand.** Pass the extractor's JSON to `plan.js add` exactly
   as returned. Its checksum is re-verified; an altered item is rejected.
5. Reddit is blocked for the browser agent — it is covered by the Action.

## Steps

```bash
cd C:/Users/SuryaVenkatasubraman/Documents/document360-competitive-intel
node collectors/daily-run.js prepare          # git pull --ff-only, open today's run record
node collectors/browser/plan.js               # today's 56 searches: [{brand_id, platform, url}]
node collectors/browser/extractors.js linkedin   # print each snippet once (x, google too)
```

For each plan entry, in order:

| platform | wait after navigate | extractor | pacing |
|---|---|---|---|
| `linkedin` | 5 s | `linkedin` | ≥ 8 s between LinkedIn searches |
| `x` | 3 s | `x` | — |
| `google` | 2 s | `google` | ≥ 4 s between Google searches |
| `google_social` | 2 s | `google` | (same as google) |

then append the result verbatim:

```bash
node collectors/browser/plan.js add <brand_id> <platform> <<'EOF'
<the extractor's JSON result, unchanged>
EOF
```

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
| LinkedIn `kept: 0` with many `ambiguous` | many posts in the same hour | expected; precision over recall |
| an extractor returns 0 on every brand | the site changed its markup | update `collectors/browser/extractors.js` |

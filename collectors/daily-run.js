#!/usr/bin/env node
/**
 * Daily 10:00 IST run — the Node half. The Claude half (browser sweep and
 * sentiment judgement) is driven by the scheduled task; see
 * collectors/BROWSER_SWEEP.md for the full sequence.
 *
 *   node collectors/daily-run.js prepare   sync with GitHub, open today's run, create the inbox dir
 *   node collectors/daily-run.js ingest    verify browser-inbox items into the store, queue new items for sentiment
 *   node collectors/daily-run.js publish   apply sentiment, build, analyse, commit, push (retries on races)
 *   node collectors/daily-run.js status    print today's run record
 *   node collectors/daily-run.js fail <step> <reason>   record a failure from the Claude half
 *
 * WHY PUBLISH RE-INGESTS ON A PUSH RACE
 * -------------------------------------
 * .github/workflows/refresh.yml commits to the same files every two hours.
 * collectors/store/mentions.json cannot be text-merged, so on a rejected push
 * this resets data/ and the store to origin/main and re-runs ingest. That is
 * cheap and loses nothing: the browser inbox is gitignored and untouched by
 * git, the store upsert is idempotent, and Claude's sentiment answers persist
 * in collectors/store/claude-answers.json and are re-applied by id.
 *
 * Every step is recorded in collectors/store/daily-runs.json with ok/failed and
 * a tail of its output. A failed step never hides: the run summary, the
 * dashboard's Daily view and the daily report all show it.
 */
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const STORE = path.join(ROOT, "collectors", "store");
const RUNS = path.join(STORE, "daily-runs.json");
const INBOX = path.join(STORE, "browser-inbox");
const IST_MS = 5.5 * 3600e3;
const today = new Date(Date.now() + IST_MS).toISOString().slice(0, 10);
// coverage.json is deliberately absent: it belongs to refresh.yml (see ingest()).
const PUBLISH_PATHS = ["data/", "collectors/store/mentions.json", "collectors/store/browser-coverage.json", "collectors/store/runs.json", "collectors/store/daily-runs.json", "collectors/store/classification-audit.json"];

function loadRuns() { try { return JSON.parse(fs.readFileSync(RUNS, "utf8")); } catch (_) { return { runs: [] }; } }
function saveRun(run) {
  const all = loadRuns();
  all.runs = (all.runs || []).filter(r => r.date !== run.date);
  all.runs.push(run);
  all.runs = all.runs.slice(-90);
  fs.writeFileSync(RUNS, JSON.stringify(all, null, 2));
}
function currentRun() {
  return loadRuns().runs.find(r => r.date === today) || { date: today, started_at: new Date().toISOString(), steps: [] };
}
function record(run, name, ok, detail, extra = {}) {
  run.steps = run.steps.filter(s => s.name !== name);
  run.steps.push({ name, ok, at: new Date().toISOString(), detail: String(detail || "").slice(-1500), ...extra });
  run.status = run.steps.some(s => !s.ok && !s.skipped) ? "failed" : "ok";
  run.updated_at = new Date().toISOString();
  saveRun(run);
  console.log(`  [${ok ? " ok " : "FAIL"}] ${name}${ok ? "" : " — " + String(detail).slice(-300)}`);
  return ok;
}
function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", timeout: opts.timeout || 30 * 60e3, shell: false });
  const out = (r.stdout || "") + (r.stderr || "") + (r.error ? String(r.error) : "");
  return { ok: r.status === 0, code: r.status, out };
}
const node = (script, args = [], o) => sh(process.execPath, [path.join(ROOT, script), ...args], o);
const git = (...args) => sh("git", args);

/* ------------------------------------------------------------------ steps */

function prepare() {
  const run = currentRun();
  const dirty = git("status", "--porcelain", "--", ...PUBLISH_PATHS);
  if (dirty.out.trim()) {
    // Leftovers from an aborted run would make the pull fail; they are rebuildable.
    git("checkout", "--", ...PUBLISH_PATHS.filter(p => p !== "collectors/store/daily-runs.json"));
  }
  const pull = git("pull", "--ff-only");
  record(run, "git_sync", pull.ok, pull.ok ? pull.out.trim().split("\n").slice(-1)[0] : pull.out);
  // Yesterday's sentiment answers were applied yesterday; drop them so publish
  // only ever applies answers written by today's run.
  const ans = path.join(STORE, "claude-answers.json");
  if (fs.existsSync(ans) && Date.now() - fs.statSync(ans).mtimeMs > 20 * 3600e3) fs.rmSync(ans);
  fs.mkdirSync(path.join(INBOX, today, "pages"), { recursive: true });
  record(run, "inbox_ready", true, `collectors/store/browser-inbox/${today}/`);
  return pull.ok;
}

function ingest(run) {
  // collect.js overwrites store/coverage.json with only the adapters it ran. That
  // file is refresh.yml's full-source coverage report, which the dashboard shows,
  // so keep it and file the browser run's report separately.
  const COV = path.join(STORE, "coverage.json");
  const before = fs.existsSync(COV) ? fs.readFileSync(COV) : null;
  const c = node("collectors/collect.js", ["--days=7", "--only=browser_session"]);
  if (fs.existsSync(COV)) fs.copyFileSync(COV, path.join(STORE, "browser-coverage.json"));
  if (before) fs.writeFileSync(COV, before);
  const inbox = path.join(INBOX, today, "items.json");
  let submitted = 0;
  try { const j = JSON.parse(fs.readFileSync(inbox, "utf8")); submitted = (Array.isArray(j) ? j : j.items || []).length; } catch (_) {}
  const m = c.out.match(/(\d+) grounded item\(s\), (\d+) rejected as ungrounded/g);
  record(run, "ingest_browser", c.ok, c.out.split("\n").filter(l => /grounded|verified|candidates|rejected|error|pruned/i.test(l)).slice(-12).join("\n") || c.out,
    { submitted, summary: m ? m.slice(-1)[0] : null });
  const q = node("collectors/claude/queue.js", ["build", "--since-days=2"]);
  const n = (q.out.match(/Queued (\d+)/) || [])[1];
  record(run, "queue_sentiment", q.ok, q.ok ? `${n || 0} new record(s) queued in collectors/store/pending-classification.json` : q.out, { queued: Number(n || 0) });
  return c.ok;
}

/**
 * Secret scan of exactly what this commit would publish.
 *
 * Same secret list as collectors/deploy-check.js (.env values of 12+ chars, plus
 * the DataForSEO password), but scoped to the STAGED files and reading every one
 * in full. Two reasons it is not deploy-check itself:
 *  - deploy-check scans every tracked file, and main already carries one finding
 *    (TWITTERAPI_IO_USER_ID in collectors/store/provider-capabilities.json) that
 *    this run did not create; it would block every daily publish forever.
 *  - deploy-check skips files over 40 MB, and data/brands.json is larger than that.
 */
function stagedSecretScan() {
  const envPath = path.join(ROOT, ".env");
  const secrets = [];
  if (fs.existsSync(envPath)) {
    for (const l of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = l.match(/^([A-Z0-9_]+)=(.+)$/);
      if (!m) continue;
      const val = m[2].trim().replace(/^["']|["']$/g, "");
      if (val.length < 12 || /^https?:\/\/localhost/.test(val) || m[1] === "DIGEST_TO") continue;
      secrets.push({ key: m[1], val });
      if (m[1] === "DATAFORSEO_B64") {
        try { const pw = Buffer.from(val, "base64").toString("utf8").split(":")[1]; if (pw && pw.length > 6) secrets.push({ key: m[1] + ":password", val: pw }); } catch (_) {}
      }
    }
  }
  const files = git("diff", "--cached", "--name-only").out.split("\n").map(s => s.trim()).filter(Boolean);
  const leaks = [];
  for (const f of files) {
    let txt; try { txt = fs.readFileSync(path.join(ROOT, f), "utf8"); } catch (_) { continue; }
    for (const s of secrets) if (txt.includes(s.val)) leaks.push(`${s.key} in ${f}`);
  }
  return leaks;
}

function buildAll(run) {
  if (fs.existsSync(path.join(STORE, "claude-answers.json"))) {
    const a = node("collectors/claude/queue.js", ["apply"]);
    record(run, "apply_sentiment", a.ok, a.out.trim().split("\n").filter(Boolean).slice(-4).join(" | "));
  } else {
    record(run, "apply_sentiment", true, "no answers file — nothing to apply", { skipped: true });
  }
  const b = node("collectors/build.js");
  if (!record(run, "build_data", b.ok, b.ok ? "data/ rebuilt" : b.out)) return false;
  const d = node("collectors/daily-analysis.js");
  return record(run, "daily_analysis", d.ok, d.out.trim().split("\n").slice(0, 1).join(""));
}

function publish() {
  const run = currentRun();
  if (!buildAll(run)) return finish(run);

  for (let attempt = 1; attempt <= 3; attempt++) {
    record(run, "final_status_marker", true, `push attempt ${attempt}`, { skipped: true });
    git("add", "--", ...PUBLISH_PATHS);
    const staged = git("diff", "--cached", "--quiet");
    if (staged.ok) { record(run, "git_push", true, "nothing changed — no commit needed"); return finish(run); }
    const leaks = stagedSecretScan();
    if (!record(run, "secret_scan", !leaks.length, leaks.length ? "refusing to commit: " + leaks.join("; ") : "no .env value in any staged file")) {
      git("reset", "-q", "--", ...PUBLISH_PATHS);
      return finish(run);
    }
    const recs = (() => { try { return JSON.parse(fs.readFileSync(path.join(STORE, "mentions.json"), "utf8")).records.length; } catch (_) { return "?"; } })();
    const cm = git("commit", "-m", `data: daily browser sweep ${today} (${recs} records)`, "-m", "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>");
    if (!cm.ok) { record(run, "git_commit", false, cm.out); return finish(run); }
    const push = git("push");
    if (push.ok) { record(run, "git_push", true, `pushed on attempt ${attempt} — republish the artifact with npm run artifact:export`); return finish(run); }

    // Race with refresh.yml: rebase our single commit onto theirs is not possible
    // for mentions.json, so take theirs and re-ingest ours on top.
    git("reset", "--soft", "HEAD~1");
    git("reset", "-q", "--", ...PUBLISH_PATHS);
    git("checkout", "--", ...PUBLISH_PATHS.filter(p => p !== "collectors/store/daily-runs.json"));
    const pull = git("pull", "--ff-only");
    if (!pull.ok) { record(run, "git_push", false, "push rejected and re-sync failed: " + pull.out); return finish(run); }
    ingest(run);
    if (!buildAll(run)) return finish(run);
  }
  record(run, "git_push", false, "push rejected 3 times (refresh.yml kept moving main)");
  return finish(run);
}

function finish(run) {
  run.steps = run.steps.filter(s => s.name !== "final_status_marker");
  run.finished_at = new Date().toISOString();
  run.status = run.steps.some(s => !s.ok && !s.skipped) ? "failed" : "ok";
  saveRun(run);
  printSummary(run);
  process.exitCode = run.status === "ok" ? 0 : 1;
}

function printSummary(run) {
  const failed = run.steps.filter(s => !s.ok && !s.skipped);
  console.log("\nDAILY_RUN_SUMMARY " + JSON.stringify({
    date: run.date, status: run.status,
    failed: failed.map(s => ({ step: s.name, reason: s.detail.split("\n").slice(-1)[0].slice(0, 200) })),
    steps: run.steps.map(s => `${s.name}:${s.ok ? (s.skipped ? "skipped" : "ok") : "FAILED"}`),
  }));
}

/* -------------------------------------------------------------------- cli */

const cmd = process.argv[2];
if (cmd === "prepare") { process.exitCode = prepare() ? 0 : 1; printSummary(currentRun()); }
else if (cmd === "ingest") { const r = currentRun(); process.exitCode = ingest(r) ? 0 : 1; printSummary(currentRun()); }
else if (cmd === "publish") publish();
else if (cmd === "status") printSummary(currentRun());
else if (cmd === "scan") { const l = stagedSecretScan(); console.log(l.length ? "LEAKS: " + l.join("; ") : "staged files clean"); process.exitCode = l.length ? 1 : 0; }
else if (cmd === "fail") { record(currentRun(), process.argv[3] || "claude_step", false, process.argv.slice(4).join(" ") || "reported by the scheduled task"); printSummary(currentRun()); }
else console.log("usage: node collectors/daily-run.js prepare | ingest | publish | status | fail <step> <reason>");

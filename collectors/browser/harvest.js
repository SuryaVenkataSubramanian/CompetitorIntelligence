#!/usr/bin/env node
/**
 * Recover a browser-sweep result VERBATIM from the Claude session transcript.
 *
 *   node collectors/browser/harvest.js <run-id> <out.json> [--root=<dir>] [--hours=6]
 *
 * The extractor runs inside the user's browser. Scripted downloads are blocked
 * and the page cannot reach localhost, so the only way a result leaves the page
 * is as the browser tool's output — which Claude Code records in the session
 * transcript (*.jsonl, subagents included). Retyping that output would risk
 * altering it (and fail the in-page checksum), so this reads it back from the
 * transcript instead.
 *
 * The sweep returns a result in pages (extractors.js page --run=<id>); each page
 * carries the run id, its offset and the total. This collects every page of the
 * run, checks none is missing, and writes one {ok, stats, items} result for
 * `plan.js add <brand> <platform> <out.json>`.
 */
const fs = require("fs");
const path = require("path");
const os = require("os");

const [runId, out] = process.argv.slice(2).filter(a => !a.startsWith("--"));
const arg = (k, d) => { const a = process.argv.find(x => x.startsWith(`--${k}=`)); return a ? a.split("=").slice(1).join("=") : d; };
if (!runId || !out) { console.error("usage: node collectors/browser/harvest.js <run-id> <out.json> [--root=dir] [--hours=6]"); process.exit(1); }
// Main sessions write ~/.claude/projects/**.jsonl; background subagents may write
// <tmp>/claude/**/tasks/*.output (same JSONL format). Search both by default.
const roots = arg("root", null) ? [arg("root")] : [path.join(os.homedir(), ".claude", "projects"), path.join(os.tmpdir(), "claude")];
const since = Date.now() - Number(arg("hours", 6)) * 3600e3;

function* jsonl(dir) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* jsonl(p);
    else if (e.name.endsWith(".jsonl") || e.name.endsWith(".output")) { try { if (fs.statSync(p).mtimeMs >= since) yield p; } catch (_) {} }
  }
}

const pages = new Map();
for (const file of roots.flatMap(r => [...jsonl(r)])) {
  let text; try { text = fs.readFileSync(file, "utf8"); } catch (_) { continue; }
  if (!text.includes(runId)) continue;
  for (const line of text.split("\n")) {
    if (!line.includes(runId)) continue;
    let j; try { j = JSON.parse(line); } catch (_) { continue; }
    const content = (j.message && j.message.content) || (j.toolUseResult && [j.toolUseResult]) || [];
    for (const c of Array.isArray(content) ? content : []) {
      if (c.type !== "tool_result") continue;
      const parts = Array.isArray(c.content) ? c.content : [{ type: "text", text: String(c.content || "") }];
      for (const p of parts) {
        if (p.type !== "text" || !p.text.includes(runId)) continue;
        const body = p.text.split(/\n\nTab Context:/)[0].trim();
        if (!body.startsWith("{")) continue;
        let r; try { r = JSON.parse(body); } catch (_) { continue; }
        if (r.run !== runId || typeof r.from !== "number") continue;
        pages.set(r.from, r);
      }
    }
  }
}

if (!pages.size) { console.error(`no pages for run "${runId}" in transcripts under ${roots.join(" or ")} (last ${arg("hours", 6)}h)`); process.exit(1); }
const sorted = [...pages.values()].sort((a, b) => a.from - b.from);
const total = sorted[0].total;
const items = [];
for (const pg of sorted) { if (pg.from !== items.length) { console.error(`run "${runId}": page at offset ${items.length} is missing (next found: ${pg.from})`); process.exit(1); } items.push(...pg.items); }
if (items.length !== total) { console.error(`run "${runId}": have ${items.length} of ${total} items — fetch the remaining page(s)`); process.exit(1); }
fs.writeFileSync(out, JSON.stringify({ ok: sorted[0].ok, error: sorted[0].error, stats: sorted[0].stats, items }));
console.log(`${runId}: ${items.length} item(s) from ${sorted.length} page(s) -> ${out}`);

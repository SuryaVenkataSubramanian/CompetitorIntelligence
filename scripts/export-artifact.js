#!/usr/bin/env node
/**
 * Export the dashboard as a static Claude artifact.
 *
 *   node scripts/export-artifact.js [outDir]     (default: artifact-dist/, git-ignored)
 *
 * The Vercel deployment was retired on 2026-12-06. The dashboard now lives as a
 * private Claude artifact (https://claude.ai/artifact/C1H3NSj1VLmoAbcfPad7MH),
 * published from the folder this script writes:
 *
 *   index.html          public/index.html with every stylesheet and script
 *                       inlined, plus a fetch shim (below)
 *   api/*.json          the answer of every GET endpoint the page reads, made by
 *                       calling server.js's own handler, so the numbers are the
 *                       ones the server would have served
 *   api/mentions-*.json the mention records, split by brand into parts of at
 *                       most ~8 MB (an artifact file may be 16 MB at most)
 *
 * The shim answers the page's fetch("/api/...") calls from those files and
 * rebuilds /api/data from the core file plus the mention parts. Anything that
 * needs a live server (Refresh sweeps, AI probes, webhooks, digests, directory
 * and competitor sweeps, sign-out) answers 501 with the same body shape the
 * server uses on a read-only host, so the page explains it instead of failing.
 *
 * Data stays current by re-running this after the daily sweep publishes, and
 * publishing the folder to the same artifact URL (see the daily task).
 */
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.resolve(process.argv[2] || path.join(ROOT, "artifact-dist"));
const PART_BYTES = 8 * 1024 * 1024;
const WINDOWS = [7, 14, 30, 90];

// The export runs as a signed-in reader. Patch before server.js is loaded:
// server.js calls auth.sessionFor() through the module object at request time.
const auth = require(path.join(ROOT, "collectors/lib/auth"));
auth.sessionFor = () => ({ email: "artifact-export@local" });
const handleRequest = require(path.join(ROOT, "server.js"));

function call(url, timeoutMs = 90000) {
  return new Promise(resolve => {
    const req = { url, method: "GET", headers: {}, socket: { remoteAddress: "127.0.0.1" }, on() {} };
    let status = 0, body = "";
    const res = {
      writeHead(code) { status = code; return res; },
      setHeader() {}, getHeader() {}, write(c) { body += c; },
      end(c) { if (c) body += c; clearTimeout(t); resolve({ status, body }); },
    };
    const t = setTimeout(() => resolve({ status: 504, body: JSON.stringify({ ok: false, error: "export timed out" }) }), timeoutMs);
    Promise.resolve(handleRequest(req, res)).catch(e => { clearTimeout(t); resolve({ status: 500, body: JSON.stringify({ ok: false, error: String(e.message || e) }) }); });
  });
}

const files = {};   // published path -> contents
const routes = {};  // "/api/x?query" -> { file, status }
function put(route, file, status, body) {
  files["api/" + file] = body;
  routes[route] = { file: "api/" + file, status };
}

async function main() {
  // /api/data: everything but the mention arrays goes in one core file.
  const data = await call("/api/data");
  if (data.status !== 200) throw new Error("/api/data answered " + data.status + ": " + data.body.slice(0, 200));
  const d = JSON.parse(data.body);
  if (d.error) throw new Error("/api/data: " + (d.message || d.error));
  const parts = [];
  for (const [id, b] of Object.entries(d.brands || {})) {
    const ms = b.mentions || [];
    b.mentions = [];
    let chunk = [], size = 2;
    const flush = () => {
      const file = `mentions-${id}-${parts.filter(p => p.brand === id).length}.json`;
      files["api/" + file] = JSON.stringify(chunk);
      parts.push({ brand: id, file: "api/" + file, count: chunk.length });
      chunk = []; size = 2;
    };
    for (const m of ms) {
      const s = JSON.stringify(m).length + 1;
      if (chunk.length && size + s > PART_BYTES) flush();
      chunk.push(m); size += s;
    }
    if (chunk.length) flush();
  }
  files["api/data-core.json"] = JSON.stringify(d);

  const gets = [
    ["/api/version", "version.json"],
    ["/api/audit", "audit.json"],
    ["/api/competitors", "competitors.json"],
    ["/api/directories", "directories.json"],
    ["/api/ai/history", "ai-history.json"],
    ["/api/ai/metrics", "ai-metrics.json"],
    ["/api/ai/assets", "ai-assets.json"],
    ["/api/ai/referrals", "ai-referrals.json"],
    ["/api/health", "health.json"],
    ["/api/digest", "digest.json"],
  ];
  for (const id of Object.keys(d.brands || {})) gets.push([`/api/ai/citations?brand=${id}`, `ai-citations-${id}.json`]);
  for (const n of WINDOWS) {
    gets.push([`/api/opportunities?days=${n}`, `opportunities-${n}.json`]);
    gets.push([`/api/recommendations/live?days=${n}`, `recommendations-live-${n}.json`]);
  }
  for (const [route, file] of gets) {
    const r = await call(route);
    put(route, file, r.status, r.body);
    console.log(`  ${String(r.status).padEnd(4)} ${route}`);
  }

  // Strip what a read-only copy must not carry: the digest's mail settings.
  try {
    const dg = JSON.parse(files["api/digest.json"]);
    dg.email = { configured: false, reason: "Email digests run on the scheduled runner, not in the artifact copy." };
    files["api/digest.json"] = JSON.stringify(dg);
  } catch (_) { /* leave as served */ }

  const manifest = {
    exported_at: new Date().toISOString(),
    built_at: d.meta && d.meta.built_at,
    parts,
    routes,
    windows: WINDOWS,
  };

  // index.html with stylesheets and scripts inlined, so the page is one file.
  const pub = p => fs.readFileSync(path.join(ROOT, "public", p.replace(/^\//, "")), "utf8");
  let html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  html = html.replace(/<link rel="icon" href="\/assets\/logo\.svg"\s*\/?>/,
    () => `<link rel="icon" href="data:image/svg+xml;base64,${Buffer.from(pub("/assets/logo.svg")).toString("base64")}" />`);
  html = html.replace(/<link rel="stylesheet" href="(\/css\/[^"]+)"\s*\/?>/g, (_, href) => `<style>/* ${href} */\n${pub(href)}\n</style>`);
  html = html.replace(/<script src="(\/js\/[^"]+)"><\/script>/g, (_, src) =>
    `<script>/* ${src} */\n${pub(src).replace(/<\/script/gi, "<\\/script")}\n</script>`);
  html = html.replace(/(\/assets\/logo\.svg)/g, () => `data:image/svg+xml;base64,${Buffer.from(pub("/assets/logo.svg")).toString("base64")}`);
  const shim = fs.readFileSync(path.join(__dirname, "artifact-shim.js"), "utf8")
    .replace("__MANIFEST__", () => JSON.stringify(manifest));
  // The shim must run before any page script calls fetch.
  const firstScript = html.indexOf("<script");
  if (firstScript < 0) throw new Error("no <script> in public/index.html");
  html = html.slice(0, firstScript) + `<script>/* artifact fetch shim */\n${shim}\n</script>\n` + html.slice(firstScript);
  if (/(href|src)="\/(?!\/)/.test(html)) throw new Error("index.html still has a site-root link: " + html.match(/(href|src)="\/(?!\/)[^"]*"/)[0]);
  files["index.html"] = html;

  // Never publish a credential: the same .env scan the daily publish runs.
  const secrets = [];
  const envPath = path.join(ROOT, ".env");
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
  const leaks = [];
  for (const [f, txt] of Object.entries(files)) for (const s of secrets) if (txt.includes(s.val)) leaks.push(`${s.key} in ${f}`);
  if (leaks.length) throw new Error("refusing to export, credential found: " + leaks.join("; "));

  // Some scraped text carries U+FFFD (bytes the source page mis-encoded). The
  // artifact service refuses files containing it; the character carries no
  // meaning, so it is dropped.
  for (const f of Object.keys(files)) files[f] = files[f].replace(/�/g, "");

  const big = Object.entries(files).filter(([, t]) => Buffer.byteLength(t) > 15.5 * 1024 * 1024).map(([f]) => f);
  if (big.length) throw new Error("file over the 16 MB artifact limit: " + big.join(", "));

  fs.rmSync(OUT, { recursive: true, force: true });
  for (const [f, txt] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(OUT, f)), { recursive: true });
    fs.writeFileSync(path.join(OUT, f), txt);
  }
  const total = Object.values(files).reduce((n, t) => n + Buffer.byteLength(t), 0);
  console.log(`Exported ${Object.keys(files).length} files (${(total / 1e6).toFixed(1)} MB) to ${OUT}`);
  console.log(`  ${parts.length} mention parts, ${parts.reduce((n, p) => n + p.count, 0)} records; ${secrets.length} .env values checked, none present`);
  process.exit(0);
}

main().catch(e => { console.error("export failed:", e.message || e); process.exit(1); });

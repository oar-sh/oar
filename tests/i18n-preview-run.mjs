// The i18n preview capture (tests/i18n-preview-capture.spec.mjs), once per locale,
// then one contact sheet per locale and an index over all of them:
//   node tests/i18n-preview-run.mjs                  en de es fr ja zh-CN zh-TW
//   node tests/i18n-preview-run.mjs de ja            those locales
//   node tests/i18n-preview-run.mjs --out <dir> …    under <dir> (default test-results/i18n-preview)
// Other arguments go to Playwright. Layout under <dir>:
//   index.html, index.json                  every locale, its sheets and the screens that did not open
//   <locale>/<viewport>/<NN>-<screen>.png   one screenshot per screen
//   <locale>/shots.json                     the screens, in sheet order
//   <locale>/sheet.html, sheet-<viewport>.png   the contact sheet
// Exits non-zero when a run failed or a screen did not open.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { chromium } from "@playwright/test";

import { repoRoot } from "./relay-server-harness.mjs";

const ALL = ["en", "de", "es", "fr", "ja", "zh-CN", "zh-TW"];
const args = process.argv.slice(2);
const locales = [];
const extra = [];
let out = path.join(repoRoot, "test-results", "i18n-preview");
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--out") out = path.resolve(args[++i]);
  else if (/^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(args[i]) && !extra.length) locales.push(args[i]);
  else extra.push(args[i]);
}
if (!locales.length) locales.push(...ALL);

const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function sheetHtml(locale, shots, viewport) {
  const cells = shots.filter((s) => !viewport || s.viewport === viewport).map((s) => `<figure class="${s.opened ? "" : "failed"}">
<img src="${escapeHtml(s.file)}" alt="${escapeHtml(s.title)}">
<figcaption>${escapeHtml(s.title)} · ${escapeHtml(s.viewport)}${s.opened ? "" : ` · did not open: ${escapeHtml(s.error || "")}`}</figcaption>
</figure>`).join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>OAR preview: ${escapeHtml(locale)}</title><style>
body{font:14px system-ui,sans-serif;margin:16px;background:#f4f4f4}h1{font-size:18px}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(${viewport === "desktop" ? 480 : 220}px,1fr))}
figure{margin:0;background:#fff;padding:6px;border:1px solid #ddd}figure.failed{border-color:#c00}
img{width:100%;display:block;border:1px solid #eee}figcaption{margin-top:4px;font-size:12px}
</style></head><body><h1>OAR preview: ${escapeHtml(locale)}${viewport ? ` · ${escapeHtml(viewport)}` : ""}</h1><div class="grid">
${cells}
</div></body></html>\n`;
}

const started = Date.now();
const index = [];
let failed = 0;
for (const locale of locales) {
  const dir = path.join(out, locale);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n== i18n preview: ${locale} → ${dir}`);
  const t0 = Date.now();
  const run = spawnSync(process.execPath, [path.join(repoRoot, "tests", "run-e2e.mjs"), "tests/i18n-preview-capture.spec.mjs", "--reporter=line", ...extra], {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, OAR_PREVIEW_LOCALE: locale, OAR_PREVIEW_OUT: dir },
  });
  let shots = [];
  try {
    shots = JSON.parse(fs.readFileSync(path.join(dir, "shots.json"), "utf8")).shots;
  } catch {}
  const missed = shots.filter((s) => !s.opened).map((s) => ({ screen: s.screen, viewport: s.viewport, error: s.error || "" }));
  if (run.status !== 0 || !shots.length || missed.length) failed += 1;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "sheet.html"), sheetHtml(locale, shots));
  const viewports = [...new Set(shots.map((s) => s.viewport))];
  for (const viewport of viewports) fs.writeFileSync(path.join(dir, `sheet-${viewport}.html`), sheetHtml(locale, shots, viewport));
  index.push({ locale, seconds: Math.round((Date.now() - t0) / 1000), status: run.status, shots: shots.length, missed, sheets: viewports.map((v) => `${locale}/sheet-${v}.png`) });
}

// The contact sheets as pictures: each sheet page, drawn whole.
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  for (const entry of index) {
    for (const sheet of entry.sheets) {
      const html = path.join(out, sheet.replace(/\.png$/, ".html"));
      await page.goto(`file://${html}`);
      await page.waitForLoadState("load");
      await page.screenshot({ path: path.join(out, sheet), fullPage: true });
    }
  }
} finally {
  await browser.close();
}

fs.writeFileSync(path.join(out, "index.json"), `${JSON.stringify({ seconds: Math.round((Date.now() - started) / 1000), locales: index }, null, 2)}\n`);
fs.writeFileSync(path.join(out, "index.html"), `<!doctype html><html><head><meta charset="utf-8"><title>OAR preview</title></head><body style="font:14px system-ui,sans-serif">
<h1 style="font-size:18px">OAR preview</h1><ul>
${index.map((e) => `<li><a href="${escapeHtml(e.locale)}/sheet.html">${escapeHtml(e.locale)}</a>: ${e.shots} shots${e.sheets.map((s) => ` · <a href="${escapeHtml(s)}">${escapeHtml(path.basename(s, ".png"))}</a>`).join("")}${e.missed.length ? ` · did not open: ${e.missed.map((m) => escapeHtml(`${m.viewport}/${m.screen}`)).join(", ")}` : ""}</li>`).join("\n")}
</ul></body></html>\n`);
for (const e of index) console.log(`== ${e.locale}: ${e.shots} shots in ${e.seconds}s${e.missed.length ? `, did not open: ${e.missed.map((m) => `${m.viewport}/${m.screen}`).join(", ")}` : ""}`);
console.log(`== index: ${path.join(out, "index.html")}`);
process.exit(failed ? 1 : 0);

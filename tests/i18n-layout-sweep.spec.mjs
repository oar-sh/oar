import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { completeTurn, settleFakeWorkers, startConversation } from "./helpers/fake-worker.mjs";
import { waitForApp } from "./helpers/browser-signin.mjs";
import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { repoRoot, startRelayServer } from "./relay-server-harness.mjs";
import { PROJECT_REF_COLUMN } from "../server/migrations/0045-session-project-ref.mjs";
import { createRelayAskService } from "../server/services/relay-ask-service.mjs";
import { AREAS } from "../server/public/app/i18n/areas.mjs";
import { PSEUDO_LOCALE, parseTemplate, pseudoLocalize } from "../server/public/app/i18n-core.mjs";

// The i18n layout check: the key screens of the app at a phone and a desktop
// size, in one locale (OAR_LAYOUT_LOCALE, default the pseudo-locale en-XA,
// whose texts are about 35 % longer and wrapped in ⟦…⟧). Per screen it looks
// for
//   - horizontal overflow of the page,
//   - text cut off in its box (wider or taller than the box, no ellipsis),
//   - visible English: in en-XA any text outside ⟦…⟧; in a real locale a
//     text equal to the English of a key that locale translates otherwise,
// names the i18n area of every finding it can map to a key, saves a
// screenshot per screen and writes findings.json and findings.md under
// OAR_LAYOUT_OUT (default test-results/i18n-layout/<locale>). Each screen is
// one test that records its findings; the last test fails on any of them.
// Run it with tests/i18n-layout-run.mjs: without OAR_LAYOUT_LOCALE the full
// e2e run skips it, as it fails by design until every area is translated.

const LOCALE = String(process.env.OAR_LAYOUT_LOCALE || PSEUDO_LOCALE).trim();
const PSEUDO = LOCALE === PSEUDO_LOCALE;
const OUT = path.resolve(process.env.OAR_LAYOUT_OUT || path.join(repoRoot, "test-results", "i18n-layout", LOCALE));
const VIEWPORTS = [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 900 },
];
const owner = { kind: "person" };

// Seed data is Greek, so in en-XA it never reads as English left in the UI.
const SEED = {
  chat: "Δοκιμή συνομιλίας",
  reply: "Απάντηση με αρκετό κείμενο για δύο γραμμές στην οθόνη του τηλεφώνου, και λίγο ακόμα.",
  project: "Κήπος",
  milestone: "Παρτέρια",
  slice: "Χώμα",
  ask: "Ποιο φτυάρι;",
};

// Names and words that are data in any locale: product and provider names,
// model ids, units.
const DATA_WORDS = new Set(("OAR Claude Code API Copilot GitHub OpenAI Codex ChatGPT Gemini Google Grok xAI DeepSeek Cursor Qwen "
  + "Anthropic Telegram Slack Discord Teams Matrix MCP CLI SDK URL HTTP HTTPS PWA JSON YAML PDF PNG SVG MB KB GB TB ms gpt mini "
  + "Opus Sonnet Haiku Fable Chrome Edge Firefox Safari Windows macOS Linux WSL Node npm pnpm git Git Markdown ID IDs "
  // Formats, not texts: dates and times follow the browser locale (formatLocale).
  + "AM PM Jan Feb Mar Apr May Jun Jul Aug Sep Sept Oct Nov Dec Mon Tue Wed Thu Fri Sat Sun").split(/\s+/));

const catalog = loadEnglish();
const findings = [];

test.skip(!process.env.OAR_LAYOUT_LOCALE, "run it with tests/i18n-layout-run.mjs");
test.describe.configure({ retries: 0 });
test.use({ serviceWorkers: "block", locale: "en-US" });
test.setTimeout(120_000);

let relay = null;
let conversationId = "";
let pipelineId = "";
let runId = "";

test.beforeAll(async () => {
  test.setTimeout(240_000);
  relay = await startRelayServer({ token: randomUUID() });
  const api = apiOf(relay);
  await markCopilotReady(api);
  const opts = { baseUrl: () => relay.baseUrl, token: () => relay.token };
  const queued = await startConversation({ text: SEED.chat, title: SEED.chat }, opts);
  conversationId = queued.conversationId;
  await completeTurn(queued, { text: SEED.reply, model: "gpt-5.4-mini", mode: "agent" }, opts);
  const gated = await api("/api/pipelines", { method: "POST", body: { text: GATED_PIPELINE, state: "active" } });
  expect(gated.status, JSON.stringify(gated.payload)).toBe(200);
  pipelineId = gated.payload.pipelineId;
  const run = await api(`/api/pipelines/${encodeURIComponent(pipelineId)}/runs`, { method: "POST", body: { inputs: {} } });
  expect(run.status, JSON.stringify(run.payload)).toBe(200);
  runId = run.payload?.run?.id || run.payload?.runId || "";
  relay = await seeded(relay, (service, db, selfRelayId) => {
    service.createProject(owner, { key: "kipos", name: SEED.project, goal: SEED.project });
    service.addMilestone(owner, "kipos", { key: "beds", title: SEED.milestone });
    service.addSlice(owner, "kipos", { milestone: "beds", key: "soil", title: SEED.slice });
    service.updateProject(owner, "kipos", { state: "active" });
    const read = service.readProject("kipos", { historyLimit: 0 });
    const sliceId = read.milestones.flatMap((m) => m.slices).find((s) => s.key === "soil").id;
    const ref = { homeRelayId: selfRelayId, projectId: read.project.id, sliceId, setAt: new Date().toISOString() };
    db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(ref), conversationId);
    const agent = { kind: "agent", relayId: selfRelayId, conversationId, calledAs: conversationId, rights: [], lineage: [{ relayId: selfRelayId, conversationId }] };
    service.setSliceState(agent, "kipos", "soil", { state: "in_progress" });
    createRelayAskService({ db, logger: { log() {}, warn() {} } }).create({ conversationId, createdBy: conversationId, question: SEED.ask, options: ["Α", "Β"] });
  });
});

test.afterAll(async () => {
  await settleFakeWorkers().catch(() => {});
  await relay?.stop();
  relay = null;
  writeReport();
});

const GATED_PIPELINE = [
  "---", "pipeline: kipos-gate", "title: Πύλη", "version: 1", "segments:", "  approve:", "    type: owner_gate",
  "    options: [Ναι, Όχι]", "---", "", "## approve", "", "Συνέχεια;", "",
].join("\n");

const SETTINGS_TABS = ["general", "appearance", "providers", "tools", "mcp-servers", "relays", "security", "browser-link", "previews", "shares", "notifications", "bots"];
const PROVIDER_TABS = ["claude", "claude-api", "claude-cloud", "codex", "copilot", "cursor", "deepseek", "gemini", "grok", "openai", "qwen"];

// The screens: name → opens it on a page that shows the app; resolves once it is there.
const SCREENS = [
  ["start", async () => {}],
  ["chat", async (page) => openChat(page)],
  ["composer-settings", async (page) => {
    await openChat(page);
    await page.locator("#composer-settings-btn").click();
    await expect(page.locator("#composer-settings")).toBeVisible();
  }],
  ["chat-menu", async (page) => {
    await openChat(page);
    await expect(async () => {
      if (!(await page.locator("#chat-actions-menu").isVisible())) await page.locator("#chat-actions-menu-btn").click();
      await expect(page.locator("#chat-actions-menu")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  }],
  ["sidebar", async (page, vp) => {
    if (vp.name !== "phone") return;
    await expect(async () => {
      if (!(await page.locator("#sidebar.open").count())) await page.locator("#sidebar-toggle").click();
      await expect(page.locator("#sidebar.open")).toHaveCount(1, { timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  }],
  ["new-chat", async (page, vp) => {
    if (vp.name === "phone") await page.locator("#sidebar-toggle").click();
    await page.locator("#new-conv-btn").click();
    await page.waitForTimeout(800);
  }],
  ...SETTINGS_TABS.map((tab) => [`settings-${tab}`, async (page) => openSettings(page, tab)]),
  ...PROVIDER_TABS.map((provider) => [`settings-providers-${provider}`, async (page) => openSettings(page, "providers", provider)]),
  ["projects", async (page) => openView(page, ".projects-view", "toggleProjectsView")],
  ["project-page", async (page) => {
    const view = await openView(page, ".projects-view", "toggleProjectsView");
    await view.locator(".project-row", { hasText: SEED.milestone }).locator(".project-name").first().click();
    await expect(page.locator(".project-page")).toBeVisible();
  }],
  ["pipelines", async (page) => openView(page, ".pipelines-view", "togglePipelinesView")],
  ["pipeline-editor", async (page) => {
    const view = await openView(page, ".pipelines-view", "togglePipelinesView");
    await view.locator(`.pipeline-row[data-pipeline-id="${pipelineId}"] .pipeline-row-head .pipeline-key`).click();
    await expect(page.locator(".pipeline-editor .pipeline-key")).toHaveText("kipos-gate");
  }, ""],
  ["pipeline-run", async (page) => {
    await expect(page.locator(".pipeline-editor .pipeline-run-state").first()).toBeVisible({ timeout: 30_000 });
  }, () => `&pipeline=${encodeURIComponent(pipelineId)}&run=${encodeURIComponent(runId)}`],
  ["inbox", async (page) => {
    await openView(page, ".inbox-view", "toggleInboxView");
    await expect(page.locator(".inbox-view .inbox-item").first()).toBeVisible({ timeout: 30_000 });
  }],
  ["explorer", async (page) => {
    await page.waitForFunction(() => typeof window.openRepoBrowser === "function");
    await page.evaluate(() => window.openRepoBrowser());
    await expect(page.locator("#repo-browser-modal")).toHaveClass(/visible/);
    await page.waitForTimeout(800);
  }],
  ["usage", async (page) => {
    await page.evaluate(() => window.showUsage());
    await expect(page.locator("#summary-modal")).toHaveClass(/visible/);
    await page.waitForTimeout(1_000);
  }],
  ["about", async (page) => {
    await openChat(page);
    await expect(async () => {
      if (!(await page.locator("#chat-actions-menu").isVisible())) await page.locator("#chat-actions-menu-btn").click();
      await expect(page.locator("#chat-actions-menu")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    await page.locator("#chat-menu-about").click();
    await expect(page.locator('#summary-modal[data-kind="about"]')).toHaveClass(/visible/);
  }],
  ["status", async (page) => {
    await page.evaluate(() => window.toggleStatusView?.());
    await page.waitForTimeout(800);
  }],
];

for (const vp of VIEWPORTS) {
  test.describe(`${LOCALE} ${vp.name} ${vp.width}x${vp.height}`, () => {
    for (const [name, open, extra = ""] of SCREENS) {
      test(`${name}`, async ({ page }) => {
        const entry = { screen: name, viewport: vp.name, reached: false };
        findings.push(entry);
        try {
          await openApp(page, vp, typeof extra === "function" ? extra() : extra);
          await open(page, vp);
          entry.reached = true;
        } catch (error) {
          entry.error = String(error?.message || error).split("\n")[0].slice(0, 300);
        }
        await page.waitForTimeout(300);
        if (PSEUDO) await page.evaluate(breakPseudoPadding).catch(() => {});
        const shot = path.join(OUT, vp.name, `${name}.png`);
        fs.mkdirSync(path.dirname(shot), { recursive: true });
        await page.screenshot({ path: shot }).catch(() => {});
        entry.screenshot = path.relative(OUT, shot).replace(/\\/g, "/");
        // Findings only: a failed test would restart the worker and seed the relay again.
        if (entry.reached) Object.assign(entry, classify(await page.evaluate(scanPage, { pseudo: PSEUDO })));
      });
    }
  });
}

// One verdict over every screen, after the report is written.
test("every screen fits and shows no English left", async () => {
  writeReport();
  const problems = findings.flatMap((f) => [
    ...(f.reached ? [] : [`${f.viewport}/${f.screen}: not reached: ${f.error}`]),
    ...(f.pageOverflow ? [`${f.viewport}/${f.screen}: page ${f.pageOverflow}px too wide`] : []),
    ...(f.clipped || []).map((c) => `${f.viewport}/${f.screen}: cut off: ${c.where} "${c.text}"`),
    ...(f.english || []).filter((e) => e.status !== "todo").map((e) => `${f.viewport}/${f.screen}: English: ${e.where} "${e.text}"`),
  ]);
  expect(problems, `see ${path.join(OUT, "findings.md")}`).toEqual([]);
});

async function markCopilotReady(api) {
  const made = await api("/api/models/snapshot", { method: "POST", body: { source: "e2e-harness:copilot-ready", models: ["gpt-5.4-mini"] } });
  expect(made.status, JSON.stringify(made.payload)).toBe(200);
}

async function openApp(page, vp, extra = "") {
  await page.setViewportSize({ width: vp.width, height: vp.height });
  await page.addInitScript(([locale, conv]) => {
    try {
      localStorage.setItem("oar_locale", locale);
      localStorage.removeItem("copilot_last_conv");
      if (conv) localStorage.setItem("copilot_last_conv", conv);
    } catch {}
  }, [LOCALE, ""]);
  await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}${extra}`);
  await waitForApp(page);
  await expect(page.locator("#startup-loading")).toHaveCount(0);
}

async function openChat(page) {
  await page.evaluate((id) => window.openConversation(id), conversationId);
  await expect(page.locator("#messages .msg", { hasText: SEED.reply.slice(0, 20) }).first()).toBeVisible({ timeout: 20_000 });
}

async function openSettings(page, tab, provider) {
  await page.evaluate(([t, p]) => window.openSettingsModal(t, p), [tab, provider]);
  await expect(page.locator("#settings-modal")).toHaveClass(/visible/);
  await expect(page.locator(`#settings-panel-${tab}`)).toBeVisible();
  if (provider) await expect(page.locator(`#settings-provider-panel-${provider}`)).toBeVisible({ timeout: 5_000 });
  await page.waitForTimeout(500);
}

async function openView(page, selector, toggle) {
  const view = page.locator(selector);
  await expect(async () => {
    if (!(await view.isVisible())) await page.evaluate((fn) => window[fn](), toggle);
    await expect(view).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await page.waitForTimeout(500);
  return view;
}

// In the page: the pseudo-locale pads with one run of "~", a word no real
// language has. Let it break like words do, or long help texts "spill" only
// because of the padding.
function breakPseudoPadding() {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (/~{9}/.test(node.nodeValue)) node.nodeValue = node.nodeValue.replace(/~{8}(?=~)/g, "$&\u200b");
  }
}

// In the page: what is visible and how it fits. Plain data back.
function scanPage({ pseudo }) {
  const vw = window.innerWidth;
  const out = { pageOverflow: Math.max(0, document.documentElement.scrollWidth - vw), offenders: [], clipped: [], texts: [] };
  const visible = (el) => el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ?? !!el.getClientRects().length;
  const where = (el) => {
    const parts = [];
    for (let node = el; node && node !== document.body && parts.length < 4; node = node.parentElement) {
      let part = node.tagName.toLowerCase();
      if (node.id) { parts.unshift(`${part}#${node.id}`); break; }
      const cls = [...node.classList].slice(0, 2).join(".");
      if (cls) part += `.${cls}`;
      parts.unshift(part);
    }
    return parts.join(" > ");
  };
  const ownText = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").replace(/\s+/g, " ").trim();
  const all = [...document.body.querySelectorAll("*")].filter((el) => !["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "svg", "path"].includes(el.tagName));
  for (const el of all) {
    if (!visible(el)) continue;
    const rect = el.getBoundingClientRect();
    if (out.pageOverflow && rect.right > vw + 1 && rect.width > 0 && ![...el.children].some((c) => visible(c) && c.getBoundingClientRect().right > vw + 1)) {
      if (out.offenders.length < 8) out.offenders.push({ where: where(el), right: Math.round(rect.right), text: el.textContent.trim().slice(0, 80) });
    }
    const text = ownText(el);
    if (text && rect.width > 0 && !el.closest("pre, code, textarea, [contenteditable]")) {
      const cs = getComputedStyle(el);
      const clamp = cs.webkitLineClamp && cs.webkitLineClamp !== "none";
      // SVG text has no box to be cut by: its client size is not its glyphs.
      const svgText = el instanceof SVGElement;
      const wide = !svgText && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0;
      const tall = !svgText && el.scrollHeight > el.clientHeight + 2 && el.clientHeight > 0 && /hidden|clip/.test(cs.overflowY) && !clamp;
      if (wide && cs.textOverflow !== "ellipsis" && !/auto|scroll/.test(cs.overflowX)) {
        out.clipped.push({ where: where(el), text: text.slice(0, 120), how: /hidden|clip/.test(cs.overflowX) ? "cut" : "spills", by: el.scrollWidth - el.clientWidth });
      } else if (tall) {
        out.clipped.push({ where: where(el), text: text.slice(0, 120), how: "cut-vertical", by: el.scrollHeight - el.clientHeight });
      }
      out.texts.push({ where: where(el), text, kind: "text" });
    }
    for (const attr of ["placeholder", "title", "aria-label"]) {
      const value = el.getAttribute(attr);
      if (value && value.trim() && (attr === "placeholder" || el.matches("button, a, [role=button], [role=tab], input, select, img"))) {
        out.texts.push({ where: where(el), text: value.trim(), kind: attr });
      }
    }
  }
  if (pseudo) out.texts = out.texts.filter((t) => /[A-Za-z]{2,}/.test(t.text.replace(/⟦[^⟧]*⟧/g, " ")));
  return out;
}

function loadEnglish() {
  const entries = [];
  const areaByKey = new Map(AREAS.map((area) => [area.key, area]));
  for (const area of AREAS) {
    const root = area.side === "server" ? path.join(repoRoot, "server", "i18n") : path.join(repoRoot, "server", "public", "app", "i18n");
    const file = path.join(root, area.key, "en.json");
    if (!fs.existsSync(file)) continue;
    for (const [key, english] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")))) {
      if (typeof english !== "string") continue;
      const owner = areaByKey.get(key.split(".")[0]) || area;
      entries.push({ key, english, area: owner.key, id: owner.id, status: owner.status, locales: (owner.translated || []).map((l) => l.toLowerCase()), letters: literalLetters(english), en: templateRegex(english), xa: templateRegex(pseudoLocalize(english)) });
    }
  }
  let translated = null;
  let local = [];
  if (!PSEUDO) {
    const file = path.join(repoRoot, "server", "public", "app", "i18n", "dist", `${LOCALE.toLowerCase()}.json`);
    translated = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    // The locale's own texts: one it shows is not English left, even where it
    // reads like English ("Check", "Usage", "{count} min"). Spaced as the page
    // scan spaces it: a no-break space reads as a plain one there.
    const texts = new Set(Object.values(translated).filter((text) => typeof text === "string").map((text) => text.replace(/\s+/g, " ")));
    local = [...texts].map((text) => ({ letters: literalLetters(text), re: templateRegex(text) })).filter((own) => own.re);
  }
  return { entries, translated, local };
}

// A placeholder of the English template took a word the locale's own text of
// that key has around its placeholders: "Message {provider}…" on "Message à GPT…".
function swallowsLocalWord(entry, text) {
  const own = catalog.translated?.[entry.key];
  if (typeof own !== "string") return false;
  const words = new Set(parseTemplate(own).filter((part) => !part.name).flatMap((part) => part.text.match(/\p{L}+/gu) || []));
  const captures = entry.en.exec(text)?.slice(1) || [];
  return captures.some((capture) => (capture.match(/\p{L}+/gu) || []).some((word) => words.has(word)));
}

function literalLetters(template) {
  const literal = parseTemplate(template).filter((part) => !part.name).map((part) => part.text).join("");
  return (literal.match(/\p{L}/gu) || []).length;
}

function templateRegex(template) {
  // A template of placeholders alone would match any text.
  if (literalLetters(template) < 2) return null;
  let source = "";
  for (const part of parseTemplate(template)) {
    source += part.name ? "(.+?)" : part.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  try { return new RegExp(`^${source}$`, "s"); } catch { return null; }
}

function matchesOf(text, field) {
  // A template counts only when its own words make up most of the text:
  // "{n} min" must not claim "Check Copilot for new models".
  const letters = (text.replace(/⟦[^⟧]*⟧/g, "").match(/\p{L}/gu) || []).length;
  const matches = catalog.entries.filter((entry) => entry[field]?.test(text) && (field === "xa" || entry.letters * 2 >= letters));
  // The most specific first: the longest template.
  return matches.sort((a, b) => b.english.length - a.english.length);
}

function keyOf(text, field) {
  return matchesOf(text, field)[0] || null;
}

function dataOnly(text) {
  const rest = text.replace(/⟦[^⟧]*⟧/g, " ")
    .replace(/https?:\/\/\S+|[\w.-]+@[\w.-]+|[A-Za-z]:[\\/]\S*|\/[\w./-]+/g, " ")
    .split(/[^A-Za-z]+/).filter((word) => word.length >= 2 && !DATA_WORDS.has(word));
  return rest.length === 0;
}

function classify(raw) {
  const clipped = raw.clipped.map((c) => {
    const hit = keyOf(c.text, PSEUDO ? "xa" : "en");
    return { ...c, key: hit?.key || "", area: hit?.area || "?" };
  });
  const english = [];
  const seen = new Set();
  for (const t of raw.texts) {
    if (seen.has(`${t.kind}|${t.text}`)) continue;
    seen.add(`${t.kind}|${t.text}`);
    if (PSEUDO) {
      if (dataOnly(t.text)) continue;
      const hit = keyOf(t.text, "en");
      english.push({ ...t, key: hit?.key || "", area: hit?.area || "?", status: hit?.status || "unknown" });
    } else {
      const matches = matchesOf(t.text, "en");
      const hit = matches[0];
      if (!hit) continue;
      // A text that several keys could have made ("Save", "{count} steps"
      // for "Max steps") may be any of them: it counts as English left only
      // when every one is in an area this locale translates and has a
      // translation other than its English ("Key" may stay "Key").
      const locale = LOCALE.toLowerCase();
      const translatedHere = (entry) => entry.locales.includes(locale) && catalog.translated?.[entry.key] && catalog.translated[entry.key] !== entry.english;
      if (!matches.every(translatedHere)) continue;
      // As with the English: the locale's text must make up most of it.
      const letters = (t.text.match(/\p{L}/gu) || []).length;
      if (catalog.local.some((own) => own.letters * 2 >= letters && own.re.test(t.text)) || swallowsLocalWord(hit, t.text)) continue;
      english.push({ ...t, key: hit.key, area: hit.area, status: hit.status });
    }
  }
  return { pageOverflow: raw.pageOverflow, offenders: raw.offenders, clipped, english };
}

function writeReport() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "findings.json"), JSON.stringify({ locale: LOCALE, at: new Date().toISOString(), screens: findings }, null, 2));
  const byArea = new Map();
  const add = (area, line) => {
    if (!byArea.has(area)) byArea.set(area, new Set());
    byArea.get(area).add(line);
  };
  for (const f of findings) {
    const at = `${f.viewport}/${f.screen}`;
    if (!f.reached) add("(not reached)", `${at}: ${f.error}`);
    if (f.pageOverflow) add("(layout)", `${at}: page ${f.pageOverflow}px wider than the screen; ${f.offenders.map((o) => `${o.where} → ${o.right}px`).join("; ")}`);
    for (const c of f.clipped || []) add(c.area, `${at}: ${c.how} by ${c.by}px: ${c.where} "${c.text}"${c.key ? ` [${c.key}]` : ""}`);
    for (const e of f.english || []) add(e.status === "todo" ? `${e.area} (todo)` : e.area, `${at}: English (${e.kind}) ${e.where} "${e.text.slice(0, 100)}"${e.key ? ` [${e.key}]` : ""}`);
  }
  const lines = [`# i18n layout findings: ${LOCALE}`, ""];
  for (const [area, items] of [...byArea].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`## ${area} (${items.size})`, "", ...[...items].map((item) => `- ${item}`), "");
  }
  fs.writeFileSync(path.join(OUT, "findings.md"), lines.join("\n"));
}

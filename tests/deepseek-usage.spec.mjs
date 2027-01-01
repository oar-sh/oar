import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

import { isDeepSeekPeakTime } from "../shared/deepseek-pricing.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { escapeRe, tEn } from "./i18n-en.mjs";

// The DeepSeek peak bar's texts, each from the catalog.
const WAIT_UNITS = { d: "providers.deepseek.waitDays", h: "providers.deepseek.waitHours", m: "providers.deepseek.waitMinutes" };
const wait = (text) => text.split(" ").map((part) => tEn(WAIT_UNITS[part.slice(-1)], { count: Number(part.slice(0, -1)) })).join(" ");
const offPeakIn = (text) => tEn("providers.deepseek.untilOffPeak", { wait: wait(text) });
const peakIn = (text) => tEn("providers.deepseek.untilPeak", { wait: wait(text) });
const peakNowAlt = (subtitle, list, last) => `${tEn("providers.deepseek.peakNowAlt", { subtitle })} ${tEn("providers.deepseek.peakHoursToday", { windows: tEn("providers.deepseek.listAnd", { list, last }) })}`;
const offPeakNowNoHoursAlt = (subtitle) => `${tEn("providers.deepseek.offPeakNowAlt", { subtitle })} ${tEn("providers.deepseek.noPeakHoursToday")}`;
// A catalog text up to one of its placeholders.
const textBefore = (key, params, name) => tEn(key, { ...params, [name]: "\u0000" }).split("\u0000")[0];

/**
 * The DeepSeek card in Check Usage, against a loopback fake of DeepSeek's
 * `GET /models` and `GET /user/balance`: the balance read with the saved key,
 * the spend a DeepSeek worker's per-turn report adds, the balance and budget
 * bars with the daily and cost-share charts, and what a refused balance read
 * shows. No request leaves the host.
 *
 * This spec boots its own relay: saving a DeepSeek key switches the provider
 * on for the whole relay, which the shared server's other specs must not see.
 */

const TEST_KEY = "sk-test-0000000000000000";
// A key of the fixture export (tests/fixtures/deepseek-usage-export), with
// its fingerprint sk-4e5f6…7a8b; invented, and built here so no key-shaped
// text is in the source.
const IMPORT_KEY = `sk-4e5f6${"x".repeat(23)}7a8b`;
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "deepseek-usage-export");

function startFakeDeepSeek() {
  const state = { balance: null, requests: [] };
  const server = http.createServer((req, res) => {
    state.requests.push({ url: req.url, authorization: req.headers.authorization || "" });
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (![`Bearer ${TEST_KEY}`, `Bearer ${IMPORT_KEY}`].includes(req.headers.authorization)) return send(401, { error: { message: "Authentication Fails" } });
    if (req.url === "/models") return send(200, { object: "list", data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }] });
    if (req.url === "/user/balance") {
      return send(200, state.balance);
    }
    return send(404, { error: { message: "not found" } });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ state, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

/**
 * For a screenshot of all of `locator`: the height caps (and scrolling) of
 * the windows around it lifted, on a screen tall enough to hold it, or to
 * hold `whole` (an element around it) when given. A window centred on the
 * screen moves down as the screen grows, so the screen grows until the
 * element's last line is on it, with a margin.
 */
async function liftHeightCaps(page, locator, viewport, whole = locator) {
  await locator.evaluate((node) => {
    for (let element = node.parentElement; element && element !== document.body; element = element.parentElement) {
      element.dataset.shotStyle = element.getAttribute("style") || "";
      Object.assign(element.style, { maxHeight: "none", height: "auto", overflow: "visible" });
    }
  });
  const margin = 16;
  let height = viewport.height;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const box = await whole.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });
    const short = Math.max(0, box.bottom + margin - height) + Math.max(0, margin - box.top);
    if (short <= 0 && attempt > 0) break;
    // Grown by twice what is missing: a centred window takes half of it.
    height = Math.max(height, Math.ceil(height + 2 * short));
    await page.setViewportSize({ width: viewport.width, height });
  }
}

/** A UTC calendar month: its first day, and the instant the next one starts. */
function utcMonthOf(date) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  const nextStart = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  return { start: start.toISOString().slice(0, 10), startMs: start.getTime(), nextStart: nextStart.toISOString() };
}

/** `day` (YYYY-MM-DD) moved by `count` days. */
function addDays(day, count) {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + count * 86_400_000).toISOString().slice(0, 10);
}

/**
 * A fixture export file with its days moved so its first day is `firstDay`:
 * the files are dated 2026-10-24 and 2026-10-25 (UTC+01:00), and a test
 * dated by them would hold only in their month.
 */
function exportFile(name, firstDay) {
  const text = fs.readFileSync(path.join(FIXTURES, name), "utf8");
  const shift = (Date.parse(`${firstDay}T00:00:00.000Z`) - Date.parse("2026-10-24T00:00:00.000Z")) / 86_400_000;
  const moved = text.replace(/\b(\d{4}-\d{2}-\d{2})(?=T\d{2}:\d{2})/g, (day) => addDays(day, shift));
  return { name, mimeType: "text/csv", buffer: Buffer.from(moved) };
}

async function restoreHeightCaps(page, locator, viewport) {
  await locator.evaluate((node) => {
    for (let element = node.parentElement; element && element !== document.body; element = element.parentElement) {
      element.setAttribute("style", element.dataset.shotStyle || "");
      delete element.dataset.shotStyle;
    }
  });
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
}

/**
 * Opens the app with the relay's token and waits until the page is signed
 * in: the app trades the URL's token for its cookie only after a first
 * status read without one, and its functions (showUsage, openSettingsModal)
 * exist before that. On a busy host "networkidle" can come in between, and
 * a window opened then reads 401.
 */
async function openApp(page, relay) {
  await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
  await page.waitForLoadState("networkidle");
  await expect.poll(() => page.evaluate(async () => (await fetch("/api/status", { headers: { "X-OAR-Session-Proof": localStorage.getItem("oar_session_proof") || "" } })).status), { timeout: 30_000 }).toBe(200);
}

// A relay with a fake DeepSeek holding a CNY balance, and a conversation
// bound to DeepSeek, as a New Chat on DeepSeek leaves it.
async function startDeepSeekRelay(conversationId) {
  const fake = await startFakeDeepSeek();
  fake.state.balance = {
    is_available: true,
    balance_infos: [{ currency: "CNY", total_balance: "110.00", granted_balance: "10.00", topped_up_balance: "100.00" }],
  };
  const relay = await startRelayServer({ token: randomUUID() });
  const db = new DatabaseSync(path.join(relay.dataDir, "oar.db"));
  try {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO conversations (id, title, archived, status, created_at, updated_at)
      VALUES (?, ?, 0, 'active', ?, ?)
    `).run(conversationId, "DeepSeek usage", now, now); // i18n-ignore: fixture data
    db.prepare(`
      INSERT INTO runtime_sessions (id, conversation_id, runtime_key, provider_type, provider_model, created_at, last_used_at)
      VALUES (?, ?, ?, 'deepseek', 'deepseek-flash', ?, ?)
    `).run(`rs-${conversationId}`, conversationId, `rs-${conversationId}`, now, now);
  } finally {
    db.close();
  }
  return { relay, fake };
}

test.describe("DeepSeek usage card", () => {
  let relay = null;
  let fake = null;
  const conversationId = `deepseek-usage-${Date.now()}`;

  const headers = () => ({ Authorization: `Bearer ${relay.token}` });

  test.beforeAll(async () => {
    ({ relay, fake } = await startDeepSeekRelay(conversationId));
  });

  test.afterAll(async () => {
    if (relay) await relay.stop();
    if (fake) await fake.close();
    relay = null;
    fake = null;
  });

  test("the card shows the balance and the spend of a reported turn", async ({ page, request }, testInfo) => {
    const saved = await request.post(`${relay.baseUrl}/api/settings/deepseek`, {
      headers: headers(),
      data: { apiKey: TEST_KEY, baseUrl: fake.url, monthlyBudget: 20 },
    });
    expect(saved.status()).toBe(200);
    const settings = await saved.json();
    expect(settings.enabled).toBe(true);
    expect(settings.monthlyBudget).toBe(20);

    // What the worker posts after a turn, the CLI session's running totals:
    // Wednesday 02:00 UTC is peak.
    const reported = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
      headers: headers(),
      data: {
        conversationId,
        claudeNativeSessionId: "native-1",
        at: "2026-10-21T02:00:00.000Z",
        totals: [{ model: "deepseek-flash", hitTokens: 1_000_000, missTokens: 1_000_000, outputTokens: 1_000_000 }],
      },
    });
    expect(reported.status()).toBe(200);
    // A second session an hour ago, so the daily chart has a recent day
    // whatever today's date; a thousand misses are under a fen and change
    // no rounded sum.
    const recent = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
      headers: headers(),
      data: {
        conversationId,
        claudeNativeSessionId: "native-2",
        at: new Date(Date.now() - 3_600_000).toISOString(),
        totals: [{ model: "deepseek-flash", missTokens: 1_000 }],
      },
    });
    expect(recent.status()).toBe(200);
    const wrong = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
      headers: headers(),
      data: { conversationId: "no-such-conversation", claudeNativeSessionId: "native-1", totals: [{ model: "deepseek-flash", missTokens: 1 }] },
    });
    expect(wrong.status()).toBe(404);

    // The token booking: the turn's tokens, cache writes apart.
    const tokens = await request.post(`${relay.baseUrl}/api/turn-token-usage`, {
      headers: headers(),
      data: {
        conversationId,
        turnId: "deepseek-turn-1",
        runId: "run-1",
        models: [{ model: "deepseek-flash", inputTokens: 1_000_000, outputTokens: 1_000_000, cacheWriteTokens: 0, cacheReadTokens: 1_000_000 }],
      },
    });
    expect(tokens.status()).toBe(200);

    const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=deepseek`, { headers: headers() })).json();
    expect(usage.live).toEqual(["deepseek"]);
    const card = usage.providers.find((entry) => entry.provider === "deepseek");
    expect(card.status).toBe("ok");
    // The tab's own tokens section (with the imported actuals) stays beside the new ones.
    const sectionIds = card.details.map((section) => section.id);
    expect(sectionIds).toEqual(expect.arrayContaining(["deepseek-tokens-by-model", "deepseek-token-usage", "deepseek-token-usage-by-model"]));
    expect(card.details.find((section) => section.id === "deepseek-token-usage").rows[2].value).toBe("in 1M · out 1M · cache w 0 · cache r 1M");
    // The card's own section keeps its id under its new title; the new one names models as the card does.
    expect(card.details.find((section) => section.id === "deepseek-tokens-by-model").label).toBe(tEn("planUsage.deepseek.tokensByModel.label"));
    expect(card.details.find((section) => section.id === "deepseek-token-usage-by-model").rows.map((row) => row.label)).toEqual(["DeepSeek Flash"]);
    const notes = Object.fromEntries(card.notes.map((note) => [note.id, note.text]));
    expect(notes["deepseek-balance-cny"]).toBe("Balance (CNY): ¥110.00 (topped up ¥100.00, granted ¥10.00)");
    // Peak flash: ¥0.04 + ¥2 + ¥8 per 1M.
    expect(notes["deepseek-spend"]).toBe("Estimated spend on this relay: ¥10.04 since 2026-10-21");
    expect(fake.state.requests.filter((entry) => entry.url === "/user/balance").length).toBe(1);
    // The first balance read is the reference: nothing spent against it yet.
    const meters = Object.fromEntries(card.meters.map((meter) => [meter.id, meter]));
    expect(meters["deepseek-balance-cny"]).toMatchObject({ unit: "cny", used: 0, allowance: 110, remaining: 110, utilization: 0, emphasis: "primary" });
    // The budget counts this UTC month only: the turn of 2026-10-21 only in
    // its own month, the hour-old one (under a fen) rounds to nothing. The
    // last test of this block books a turn of this month against it.
    const month = utcMonthOf(new Date());
    expect(meters["deepseek-monthly-budget"]).toMatchObject({ unit: "cny", allowance: 20, estimated: true, resetAt: month.nextStart });
    expect(meters["deepseek-monthly-budget"].used).toBe(month.start === "2026-10-01" ? 10.04 : 0);
    const charts = Object.fromEntries(card.charts.map((chart) => [chart.id, chart]));
    expect(charts["deepseek-daily-spend-30d"]).toMatchObject({ kind: "columns", unit: "cny", series: [{ key: "deepseek-flash", label: "DeepSeek Flash" }] });
    expect(charts["deepseek-daily-spend-30d"].items.length).toBe(30);
    expect(charts["deepseek-daily-spend-30d"].items.some((item) => item.values["deepseek-flash"] > 0)).toBe(true);
    // The daily chart comes in 7, 30 and 90 days for the picker; the split is all time.
    expect(charts["deepseek-daily-spend-30d"].windowDays).toBe(30);
    expect(charts["deepseek-daily-spend-90d"]).toMatchObject({ windowDays: 90 });
    expect(charts["deepseek-daily-spend-90d"].items.length).toBe(90);
    expect(charts["deepseek-spend-shares"].windowDays).toBeUndefined();
    expect(charts["deepseek-spend-shares"].note).toMatch(/^All time\./);
    // The history's first day (2026-10-21) is named while it is inside the 30 days.
    const chartStart = addDays(new Date().toISOString().slice(0, 10), -29);
    expect(charts["deepseek-daily-spend-30d"].note).toMatch("2026-10-21" > chartStart ? /^Daily history on this relay starts Oct 21; / : /^Estimated, by UTC day, from the turns of this relay\.$/);
    // 1M hits at the miss price would be ¥2.00; they cost ¥0.04.
    expect(charts["deepseek-spend-shares"]).toMatchObject({ kind: "bars", unit: "cny", summary: "Cache saved about ¥1.96" });
    expect(charts["deepseek-spend-shares"].series.map((entry) => entry.key)).toEqual(["hit", "miss", "output"]);

    await openApp(page, relay);
    await page.waitForFunction(() => typeof window.showUsage === "function");
    await page.evaluate(() => { window.showUsage(); });
    const tab = page.locator('[data-usage-tab="deepseek"]');
    await expect(tab).toHaveText("DeepSeek");
    await tab.click();
    const panel = page.locator('[data-usage-panel="deepseek"]');
    await expect(panel).toBeVisible();
    await expect(panel.locator('[data-note-id="deepseek-balance-cny"]')).toContainText("¥110.00");
    await expect(panel.locator('[data-note-id="deepseek-spend"]')).toContainText("¥10.04");
    await expect(panel.locator('a[href="https://platform.deepseek.com/usage"]')).toBeVisible();

    // The bars and charts render, with their text equivalents.
    const balanceBar = panel.locator('[data-meter-id="deepseek-balance-cny"]');
    await expect(balanceBar).toContainText("¥0.00 of ¥110.00 used · ¥110.00 left");
    await expect(panel.locator('[data-meter-id="deepseek-monthly-budget"]')).toContainText("of ¥20.00 used");
    const daily = panel.locator('[data-chart-id="deepseek-daily-spend-30d"]');
    await expect(daily).toBeVisible();
    await expect(daily).toHaveAttribute("aria-label", "Daily spend, last 30 days");
    expect(await daily.locator(".plan-usage-chart-col").count()).toBe(30);
    expect(await daily.locator(".plan-usage-chart-col:not(.plan-usage-chart-col-empty)").count()).toBeGreaterThan(0);
    expect(await daily.locator(".plan-usage-chart-seg").count()).toBeGreaterThan(0);
    await expect(daily.locator(".plan-usage-chart-table summary")).toHaveText(tEn("usage.chart.asTable"));
    const shares = panel.locator('[data-chart-id="deepseek-spend-shares"]');
    await expect(shares.locator(".plan-usage-chart-summary")).toHaveText("Cache saved about ¥1.96");
    expect(await shares.locator(".plan-usage-chart-legend li").count()).toBe(3);
    await expect(shares.locator(".plan-usage-chart-row").first()).toHaveAttribute("aria-label", /^DeepSeek Flash: ¥10\.04 \(Cache hit ¥0\.04 \(0%\), Cache miss ¥2\.00 \(20%\), Output ¥8\.00 \(80%\)\)$/);
    // The segments are painted in both themes, each with its own colours.
    const segmentColor = () => shares.locator(".plan-usage-chart-seg").first().evaluate((node) => getComputedStyle(node).backgroundColor);
    const dark = await segmentColor();
    expect(dark).not.toBe("rgba(0, 0, 0, 0)");
    await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "light"); });
    const light = await segmentColor();
    expect(light).not.toBe("rgba(0, 0, 0, 0)");
    expect(light).not.toBe(dark);
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });

    // The picker switches the daily chart; "Where the money goes" stays, all time.
    await expect(panel.locator('.plan-usage-chart-window input[value="30"]')).toBeChecked();
    await panel.locator(".plan-usage-chart-window label", { hasText: tEn("usage.chart.days_other", { count: 90 }) }).click();
    await expect(daily).toBeHidden();
    await expect(panel.locator('[data-chart-id="deepseek-daily-spend-90d"]')).toBeVisible();
    expect(await panel.locator('[data-chart-id="deepseek-daily-spend-90d"] .plan-usage-chart-col').count()).toBe(90);
    await expect(shares).toBeVisible();
    await expect(shares).not.toHaveAttribute("hidden", /.*/);
    await expect(shares).not.toHaveAttribute("data-window", /.*/);
    await panel.locator(".plan-usage-chart-window label", { hasText: tEn("usage.chart.days_other", { count: 30 }) }).click();
    // The Cost / Tokens switch: each chart's token twin, the spend and the
    // spend by model in tokens, the bars and the balance still in money, marked.
    await expect(panel.locator('.plan-usage-chart-unit input[value="cost"]')).toBeChecked();
    const spend = panel.locator('[data-note-id="deepseek-spend"] dd');
    const flashRow = panel.locator('[data-section-id="deepseek-spend-by-model"] tr', { hasText: "DeepSeek Flash" }).locator(".plan-usage-detail-value");
    const moneyMarks = panel.locator(".plan-usage-money-mark");
    const marked = [
      balanceBar.locator(".plan-usage-meter-label"),
      panel.locator('[data-meter-id="deepseek-monthly-budget"] .plan-usage-meter-label'),
      panel.locator('[data-note-id="deepseek-balance-cny"] dd'),
    ];
    // Cost mode: the money, and no mark anywhere.
    await expect(spend.locator('[data-figure-unit="cost"]')).toBeVisible();
    await expect(spend.locator('[data-figure-unit="cost"]')).toHaveText("¥10.04");
    await expect(spend.locator('[data-figure-unit="tokens"]')).toBeHidden();
    await expect(flashRow.locator('[data-figure-unit="cost"]')).toHaveText("¥10.04");
    await expect(flashRow.locator('[data-figure-unit="tokens"]')).toBeHidden();
    await expect(moneyMarks).toHaveCount(3);
    for (const mark of await moneyMarks.all()) await expect(mark).toBeHidden();
    // The figures as a reader sees them: the facts and the spend by model.
    const figuresText = async () => `${(await panel.locator(".plan-usage-facts").allInnerTexts()).join("\n")}\n${await panel.locator('[data-section-id="deepseek-spend-by-model"]').innerText()}`;
    const costText = await figuresText();
    expect(costText).toContain("¥10.04");
    expect(costText).not.toContain("3M tokens");
    await panel.locator(".plan-usage-chart-unit label", { hasText: tEn("usage.chart.unitTokens") }).click();
    // Cache hits, cache misses and output of both sessions together: 3,001,000.
    await expect(spend.locator('[data-figure-unit="tokens"]')).toBeVisible();
    await expect(spend.locator('[data-figure-unit="tokens"]')).toHaveText("3M tokens");
    await expect(spend.locator('[data-figure-unit="cost"]')).toBeHidden();
    await expect(panel.locator('[data-note-id="deepseek-spend"] .plan-usage-fact-hint')).toHaveText("since 2026-10-21");
    await expect(flashRow.locator('[data-figure-unit="tokens"]')).toBeVisible();
    await expect(flashRow.locator('[data-figure-unit="tokens"]')).toHaveText("cache hit 1.0M · cache miss 1.0M · output 1.0M");
    await expect(flashRow.locator('[data-figure-unit="cost"]')).toBeHidden();
    for (const figure of marked) {
      await expect(figure.locator(".plan-usage-money-mark")).toBeVisible();
      await expect(figure.locator(".plan-usage-money-mark")).toHaveText(tEn("usage.figure.money"));
    }
    await expect(marked[2]).toHaveText("¥110.00money");
    expect(await figuresText()).not.toContain("¥10.04");
    await expect(daily).toBeHidden();
    await expect(shares).toBeHidden();
    const dailyTokens = panel.locator('[data-chart-id="deepseek-daily-tokens-30d"]');
    await expect(dailyTokens).toBeVisible();
    expect(await dailyTokens.locator(".plan-usage-chart-col").count()).toBe(30);
    await expect(panel.locator('[data-chart-id="deepseek-token-shares"]')).toBeVisible();
    await expect(balanceBar).toContainText("¥0.00 of ¥110.00 used · ¥110.00 left");
    await expect(panel.locator('[data-meter-id="deepseek-monthly-budget"]')).toContainText("of ¥20.00 used");
    // Tokens mode on a desktop and at 375px: nothing wider than the card.
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    const viewportBefore = page.viewportSize();
    await page.addStyleTag({ content: "#chat-title-cwd { visibility: hidden !important; }" });
    await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "light"); });
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      const layout = await panel.evaluate((node) => {
        for (const details of node.querySelectorAll("details")) details.open = true;
        const box = node.getBoundingClientRect();
        const shown = [...node.querySelectorAll("[data-figure-unit]")].filter((element) => element.getClientRects().length > 0);
        return {
          overflow: Math.max(0, node.scrollWidth - node.clientWidth),
          outside: shown.filter((element) => element.getBoundingClientRect().left < box.left - 0.5 || element.getBoundingClientRect().right > box.right + 0.5).length,
          costShown: shown.filter((element) => element.dataset.figureUnit === "cost").length,
        };
      });
      expect(layout, `Tokens mode at ${width}px`).toEqual({ overflow: 0, outside: 0, costShown: 0 });
      await panel.evaluate((node) => node.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: path.join(shotDir, `usage-figures-deepseek-tokens-${width}-light.png`) });
    }
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
    await page.setViewportSize(viewportBefore);
    await panel.locator(".plan-usage-chart-unit label", { hasText: tEn("usage.chart.unitCost") }).click();
    await expect(daily).toBeVisible();
    await expect(dailyTokens).toBeHidden();
    await expect(daily).toBeVisible();
    // Back in Cost mode the card reads as it did before the switch.
    await expect(spend.locator('[data-figure-unit="cost"]')).toBeVisible();
    await expect(spend.locator('[data-figure-unit="tokens"]')).toBeHidden();
    await expect(flashRow.locator('[data-figure-unit="cost"]')).toBeVisible();
    for (const mark of await moneyMarks.all()) await expect(mark).toBeHidden();
    expect(await figuresText()).toBe(costText);

    // The card was read a moment ago and says so.
    const age = panel.locator("[data-usage-age]");
    await expect(age).toHaveText(/^read (just now|\d min ago)$/);
    await expect(panel).not.toHaveAttribute("data-stale", "");

    // Opened again: the kept card and its age are there before the relay
    // answers (every answer is held back here), and DeepSeek is not read
    // live: its card is under five minutes old.
    const usageCalls = [];
    await page.route(/\/api\/usage(\?.*)?$/, async (route) => {
      usageCalls.push(new URL(route.request().url()).searchParams);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });
    const readsDeepSeek = () => usageCalls.some((query) => String(query.get("providers") || "").split(",").includes("deepseek"));
    const balanceNote = panel.locator('[data-note-id="deepseek-balance-cny"]');
    const errorPage = page.locator("#summary-modal .summary-error");
    await page.evaluate(() => { window.closeSummaryModal(); });
    const reopened = page.evaluate(() => window.showUsage());
    await expect(balanceNote).toContainText("¥110.00", { timeout: 1000 });
    await expect(age).toHaveText(/^read (just now|\d min ago)$/, { timeout: 1000 });
    await reopened;
    expect(usageCalls.length).toBeGreaterThan(0);
    expect(usageCalls.every((query) => query.get("cached") === "1")).toBe(true);
    await tab.click();
    await expect(panel).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(readsDeepSeek()).toBe(false);
    await expect(balanceNote).toContainText("¥110.00");
    await expect(errorPage).toHaveCount(0);

    // Twice in a row: no error page.
    await Promise.all([page.evaluate(() => window.showUsage()), page.evaluate(() => window.showUsage())]);
    await expect(balanceNote).toContainText("¥110.00");
    await expect(errorPage).toHaveCount(0);

    // A reload keeps the cards: the balance is back before the relay answers.
    await openApp(page, relay);
    await page.waitForFunction(() => typeof window.showUsage === "function");
    usageCalls.length = 0;
    const afterReload = page.evaluate(() => window.showUsage());
    await expect(balanceNote).toContainText("¥110.00", { timeout: 1000 });
    await expect(age).toHaveText(/^read (just now|\d min ago)$/, { timeout: 1000 });
    await afterReload;
    await expect(errorPage).toHaveCount(0);
    expect(readsDeepSeek()).toBe(false);
  });

  test("the charts keep their layout on a phone in portrait and landscape and on a desktop, in both themes", async ({ page, request }, testInfo) => {
    // The key, the budget and a reported turn, as the test above leaves them
    // (saved again here for a retry on a fresh relay; the same totals once
    // more book nothing). The screenshots go to the test's output folder, or
    // to OAR_E2E_SCREENSHOT_DIR when set.
    const saved = await request.post(`${relay.baseUrl}/api/settings/deepseek`, {
      headers: headers(),
      data: { apiKey: TEST_KEY, baseUrl: fake.url, monthlyBudget: 20 },
    });
    expect(saved.status()).toBe(200);
    const reported = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
      headers: headers(),
      data: {
        conversationId,
        claudeNativeSessionId: "native-1",
        at: "2026-10-21T02:00:00.000Z",
        totals: [{ model: "deepseek-flash", hitTokens: 1_000_000, missTokens: 1_000_000, outputTokens: 1_000_000 }],
      },
    });
    expect(reported.status()).toBe(200);
    // A few web searches before DeepSeek charges for them: a "Search" row
    // in the spend by model, priced at nothing.
    const searched = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
      headers: headers(),
      data: {
        conversationId,
        claudeNativeSessionId: "native-3",
        at: "2026-10-21T02:00:00.000Z",
        totals: [],
        requests: [{ model: "deepseek-flash", searchRequests: 3, fetchRequests: 0 }],
      },
    });
    expect(searched.status()).toBe(200);
    // The hour-old session of the test above, so the daily chart (the last
    // 30 days) is there on a fresh relay too, whatever today's date.
    const recent = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
      headers: headers(),
      data: {
        conversationId,
        claudeNativeSessionId: "native-2",
        at: new Date(Date.now() - 3_600_000).toISOString(),
        totals: [{ model: "deepseek-flash", missTokens: 1_000 }],
      },
    });
    expect(recent.status()).toBe(200);
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    const viewports = [
      { name: "phone-small", width: 320, height: 640 },
      { name: "phone-412", width: 412, height: 915 },
      { name: "phone-portrait", width: 390, height: 844 },
      { name: "phone-landscape", width: 844, height: 390 },
      { name: "desktop", width: 1280, height: 900 },
    ];
    await page.setViewportSize({ width: viewports[0].width, height: viewports[0].height });
    await openApp(page, relay);
    await page.waitForFunction(() => typeof window.showUsage === "function");
    await page.evaluate(() => { window.showUsage(); });
    await page.locator('[data-usage-tab="deepseek"]').click();
    const panel = page.locator('[data-usage-panel="deepseek"]');
    await expect(panel.locator('[data-chart-id="deepseek-spend-shares"]')).toBeVisible();
    await page.waitForLoadState("networkidle");
    for (const viewport of viewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => {
          if (value === "light") document.documentElement.setAttribute("data-theme", "light");
          else document.documentElement.removeAttribute("data-theme");
        }, theme);
        // Each figure lays its parts out top to bottom across its whole
        // width; the plot alone is a grid (one column per day) or rows.
        for (const id of ["deepseek-daily-spend-30d", "deepseek-spend-shares"]) {
          const layout = await panel.locator(`[data-chart-id="${id}"]`).evaluate((figure) => {
            const box = figure.getBoundingClientRect();
            const parts = [...figure.children].filter((node) => getComputedStyle(node).display !== "none");
            return {
              display: getComputedStyle(figure).display,
              width: box.width,
              parts: parts.map((node) => {
                const rect = node.getBoundingClientRect();
                return { name: node.className || node.tagName, left: rect.left - box.left, width: rect.width, top: rect.top, bottom: rect.bottom };
              }),
            };
          });
          const label = `${viewport.name} ${theme} ${id}`;
          expect(layout.display, label).toBe("block");
          for (const part of layout.parts) {
            expect(part.left, `${label}: ${part.name}`).toBeLessThan(1);
            expect(part.width, `${label}: ${part.name}`).toBeGreaterThan(layout.width - 2);
          }
          for (let index = 1; index < layout.parts.length; index += 1) {
            expect(layout.parts[index].top, `${label}: ${layout.parts[index].name} under ${layout.parts[index - 1].name}`)
              .toBeGreaterThanOrEqual(layout.parts[index - 1].bottom - 1);
          }
        }
        const columnWidth = await panel.locator('[data-chart-id="deepseek-daily-spend-30d"] .plan-usage-chart-col').first().evaluate((node) => node.getBoundingClientRect().width);
        expect(columnWidth, `${viewport.name} ${theme}: a day's column`).toBeGreaterThan(3);
        // Every figure is on show (the balance and spend rows, both tables
        // open), and the card fits the screen's width.
        await expect(panel.locator('[data-note-id="deepseek-spend"] dd')).toBeVisible();
        await expect(panel.locator('[data-section-id="deepseek-tokens-by-model"] table')).toBeVisible();
        // A model's name in "Where the money goes" is shown whole, wrapped
        // if need be, never cut.
        const shares = panel.locator('[data-chart-id="deepseek-spend-shares"]');
        const label = await shares.locator(".plan-usage-chart-row-label").first().evaluate((node) => ({
          text: node.textContent,
          cut: node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1,
        }));
        expect(label, `${viewport.name} ${theme}: the model's name`).toEqual({ text: "DeepSeek Flash", cut: false });
        // The window keeps its title beside its buttons, at every width.
        const usageTitle = await page.locator("#summary-modal-title").evaluate((node) => ({ text: node.textContent.trim(), width: node.getBoundingClientRect().width }));
        expect(usageTitle.text, `${viewport.name} ${theme}`).toBe(tEn("app.usage.planTitle"));
        expect(usageTitle.width, `${viewport.name} ${theme}: the window's title`).toBeGreaterThan(60);
        // Each table row's dividing line is one straight line: both cells
        // end at the same height, the Search row's too.
        const spendTable = panel.locator('[data-section-id="deepseek-spend-by-model"]');
        await expect(spendTable.locator("td", { hasText: /^Search3 searches$/ })).toBeVisible();
        const steps = await spendTable.locator("tr").evaluateAll((rows) => rows.map((row) => {
          const bottoms = [...row.cells].map((cell) => cell.getBoundingClientRect().bottom);
          return Math.max(...bottoms) - Math.min(...bottoms);
        }));
        for (const step of steps) expect(step, `${viewport.name} ${theme}: a row's divider steps`).toBeLessThan(0.5);
        // Every cell of the tables is a table cell: a cell laid out as a flex
        // box does not stretch to its row in every browser, and its border
        // then steps against the next cell's.
        const cellDisplays = await panel.locator(".plan-usage-details td").evaluateAll((cells) => [...new Set(cells.map((cell) => getComputedStyle(cell).display))]);
        expect(cellDisplays, `${viewport.name} ${theme}: the tables' cells`).toEqual(["table-cell"]);
        const overflow = await panel.evaluate((node) => node.scrollWidth - node.clientWidth);
        expect(overflow, `${viewport.name} ${theme}: the card is wider than its box`).toBeLessThanOrEqual(0);
        const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(pageOverflow, `${viewport.name} ${theme}: the page scrolls sideways`).toBeLessThanOrEqual(0);
        // What the screen shows, then the whole card: the modal's height cap
        // lifted for the shot, on a screen as wide and tall enough to hold it.
        await page.screenshot({ path: path.join(shotDir, `deepseek-card-${viewport.name}-${theme}-screen.png`) });
        await liftHeightCaps(page, panel, viewport);
        await panel.screenshot({ path: path.join(shotDir, `deepseek-card-${viewport.name}-${theme}.png`) });
        // The chart alone, with a margin so no edge glyph is shaved off.
        const box = await shares.boundingBox();
        await page.screenshot({
          path: path.join(shotDir, `deepseek-shares-${viewport.name}-${theme}.png`),
          clip: { x: Math.max(0, box.x - 8), y: Math.max(0, box.y - 8), width: box.width + 16, height: box.height + 16 },
        });
        await restoreHeightCaps(page, panel, viewport);
        // At 90 days: the columns lose their gaps and keep 2.5px or more,
        // the card still fits, the split is unchanged.
        await panel.locator(".plan-usage-chart-window label", { hasText: tEn("usage.chart.days_other", { count: 90 }) }).click();
        const ninety = panel.locator('[data-chart-id="deepseek-daily-spend-90d"]');
        await expect(ninety).toBeVisible();
        const ninetyWidth = await ninety.locator(".plan-usage-chart-col").first().evaluate((node) => node.getBoundingClientRect().width);
        expect(ninetyWidth, `${viewport.name} ${theme}: a day's column at 90 days`).toBeGreaterThanOrEqual(2.5);
        expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth), `${viewport.name} ${theme} 90 days: the card is wider than its box`).toBeLessThanOrEqual(0);
        await expect(shares).toBeVisible();
        await ninety.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(shotDir, `deepseek-card-${viewport.name}-${theme}-90d-screen.png`) });
        await panel.locator(".plan-usage-chart-window label", { hasText: tEn("usage.chart.days_other", { count: 30 }) }).click();
      }
    }
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
  });

  test("the monthly budget and starting balance fields look like the tab's other inputs, and the bar measures from the starting balance", async ({ page, request }, testInfo) => {
    // A starting balance above what the relay has seen (¥110): the bar
    // measures what is left against it.
    const saved = await request.post(`${relay.baseUrl}/api/settings/deepseek`, {
      headers: headers(),
      data: { apiKey: TEST_KEY, baseUrl: fake.url, monthlyBudget: 20, startingBalance: 150 },
    });
    expect(saved.status()).toBe(200);
    expect((await saved.json()).startingBalance).toBe(150);
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    const viewports = [
      { name: "phone-small", width: 320, height: 640 },
      { name: "phone-portrait", width: 390, height: 844 },
      { name: "phone-landscape", width: 844, height: 390 },
      { name: "desktop", width: 1280, height: 900 },
    ];
    await page.setViewportSize({ width: viewports[0].width, height: viewports[0].height });
    await openApp(page, relay);
    await page.waitForFunction(() => typeof window.openSettingsModal === "function");
    await page.evaluate(() => window.openSettingsModal("providers", "deepseek"));
    const panel = page.locator("#settings-provider-panel-deepseek");
    const budget = page.locator("#deepseek-monthly-budget-input");
    await expect(budget).toHaveValue("20");
    const starting = page.locator("#deepseek-starting-balance-input");
    await expect(starting).toHaveValue("150");
    await expect(page.locator("#deepseek-starting-balance-status")).toBeHidden();
    const look = (selector) => page.locator(selector).evaluate((node) => {
      const style = getComputedStyle(node);
      return { background: style.backgroundColor, color: style.color, border: style.borderTopColor, radius: style.borderTopLeftRadius };
    });
    for (const viewport of viewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => {
          if (value === "light") document.documentElement.setAttribute("data-theme", "light");
          else document.documentElement.removeAttribute("data-theme");
        }, theme);
        const label = `${viewport.name} ${theme}`;
        const settingsTitle = await page.locator("#settings-modal-title").evaluate((node) => node.getBoundingClientRect().width);
        expect(settingsTitle, `${label}: the window's title`).toBeGreaterThan(40);
        expect(await look("#deepseek-monthly-budget-input"), label).toEqual(await look("#deepseek-api-key-input"));
        expect(await look("#deepseek-starting-balance-input"), label).toEqual(await look("#deepseek-api-key-input"));
        if (theme === "dark") expect((await look("#deepseek-monthly-budget-input")).background, label).not.toBe("rgb(255, 255, 255)");
        // Every field ends inside the panel, the long commit attribution
        // select too.
        const outside = await panel.evaluate((node) => {
          const right = node.getBoundingClientRect().right;
          return [...node.querySelectorAll("input, select")]
            .filter((field) => field.offsetParent !== null && field.getBoundingClientRect().right > right + 0.5)
            .map((field) => field.id);
        });
        expect(outside, `${label}: fields past the panel's edge`).toEqual([]);
        await starting.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(shotDir, `deepseek-budget-field-${viewport.name}-${theme}-screen.png`) });
        // The whole window, title to the last field, on every screen.
        const dialog = page.locator("#settings-modal .summary-dialog");
        await liftHeightCaps(page, panel, viewport, dialog);
        await dialog.screenshot({ path: path.join(shotDir, `deepseek-budget-field-${viewport.name}-${theme}.png`) });
        await restoreHeightCaps(page, panel, viewport);
      }
    }
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });

    // The balance bar measures from the starting balance.
    await page.keyboard.press("Escape");
    await page.evaluate(() => { window.showUsage(); });
    await page.locator('[data-usage-tab="deepseek"]').click();
    const balanceBar = page.locator('[data-usage-panel="deepseek"] [data-meter-id="deepseek-balance-cny"]');
    await expect(balanceBar).toContainText("¥40.00 of ¥150.00 used · ¥110.00 left");
    await expect(balanceBar).toContainText("Measured from ¥150.00, the starting balance set on the DeepSeek tab.");
    for (const viewport of viewports.filter((entry) => entry.name.startsWith("phone"))) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => {
          if (value === "light") document.documentElement.setAttribute("data-theme", "light");
          else document.documentElement.removeAttribute("data-theme");
        }, theme);
        await balanceBar.scrollIntoViewIfNeeded();
        await balanceBar.screenshot({ path: path.join(shotDir, `deepseek-starting-balance-bar-${viewport.name}-${theme}.png`) });
      }
    }
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
  });

  test("a starting balance a top-up replaced says so on the tab, and typed in again it applies again", async ({ page, request }, testInfo) => {
    const saved = await request.post(`${relay.baseUrl}/api/settings/deepseek`, {
      headers: headers(),
      data: { apiKey: TEST_KEY, baseUrl: fake.url, monthlyBudget: 20, startingBalance: 120 },
    });
    expect(saved.status()).toBe(200);
    const { startingBalanceSetAt } = await saved.json();
    // The relay saw the balance rise (a top-up, ¥110 after it) after the
    // starting balance was set, and had read the balance before the rise
    // after it was set too: the top-up replaces it.
    const roseAt = new Date(Date.parse(startingBalanceSetAt) + 1).toISOString();
    const db = new DatabaseSync(path.join(relay.dataDir, "oar.db"));
    try {
      db.prepare(`
        INSERT INTO deepseek_balance_reference (currency, reference_total, last_total, reference_at, updated_at, rose_at, last_read_at, rose_from_at)
        VALUES ('CNY', 110, 110, ?, ?, ?, ?, ?)
        ON CONFLICT(currency) DO UPDATE SET reference_total = 110, last_total = 110, reference_at = excluded.reference_at,
          rose_at = excluded.rose_at, last_read_at = excluded.last_read_at, rose_from_at = excluded.rose_from_at
      `).run(roseAt, roseAt, roseAt, roseAt, startingBalanceSetAt);
    } finally {
      db.close();
    }
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    const viewports = [
      { name: "phone-small", width: 320, height: 640 },
      { name: "phone-portrait", width: 390, height: 844 },
    ];
    // The field with its help and note, a margin around it.
    const shoot = async (name) => {
      for (const viewport of viewports) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        for (const theme of ["dark", "light"]) {
          await page.evaluate((value) => {
            if (value === "light") document.documentElement.setAttribute("data-theme", "light");
            else document.documentElement.removeAttribute("data-theme");
          }, theme);
          const field = page.locator('label[for="deepseek-starting-balance-input"]');
          await field.scrollIntoViewIfNeeded();
          const top = await field.boundingBox();
          const last = await page.locator("#deepseek-starting-balance-status").isVisible()
            ? await page.locator("#deepseek-starting-balance-status").boundingBox()
            : await page.locator("#deepseek-starting-balance-help").boundingBox();
          const panelBox = await page.locator("#settings-provider-panel-deepseek").boundingBox();
          await page.screenshot({
            path: path.join(shotDir, `deepseek-starting-balance-${name}-${viewport.name}-${theme}.png`),
            clip: {
              x: Math.max(0, panelBox.x - 8),
              y: Math.max(0, top.y - 8),
              width: Math.min(viewport.width - Math.max(0, panelBox.x - 8), panelBox.width + 16),
              height: last.y + last.height - top.y + 16,
            },
          });
        }
      }
      await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
    };

    await page.setViewportSize({ width: viewports[0].width, height: viewports[0].height });
    await openApp(page, relay);
    await page.waitForFunction(() => typeof window.openSettingsModal === "function");
    await page.evaluate(() => window.openSettingsModal("providers", "deepseek"));
    const starting = page.locator("#deepseek-starting-balance-input");
    const status = page.locator("#deepseek-starting-balance-status");
    await expect(starting).toHaveValue("120");
    await expect(status).toBeVisible();
    await expect(status).toHaveText(`No longer used: the balance rose on ${roseAt.slice(0, 10)} (a top-up), so the bar measures from the balance after it. Enter an amount again to measure from it.`);
    // It looks apart from the help text: the warning colour, in a box.
    for (const theme of ["dark", "light"]) {
      await page.evaluate((value) => {
        if (value === "light") document.documentElement.setAttribute("data-theme", "light");
        else document.documentElement.removeAttribute("data-theme");
      }, theme);
      const styleOf = (selector) => page.locator(selector).evaluate((node) => {
        const style = getComputedStyle(node);
        return { color: style.color, border: style.borderTopStyle, background: style.backgroundColor };
      });
      const note = await styleOf("#deepseek-starting-balance-status");
      const help = await styleOf("#deepseek-starting-balance-help");
      expect(note.color, theme).not.toBe(help.color);
      expect(note.border, theme).toBe("solid");
      expect(note.background, theme).not.toBe(help.background);
    }
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
    await shoot("replaced");

    // Saving the tab's other fields leaves it replaced: the Save went
    // through (its answer, then a reload, show the new budget) and the
    // starting balance kept its time.
    const savePosted = () => page.waitForResponse((response) => response.url().endsWith("/api/settings/deepseek") && response.request().method() === "POST");
    const reopen = async () => {
      await page.reload();
      await page.waitForLoadState("networkidle");
      await page.waitForFunction(() => typeof window.openSettingsModal === "function");
      await page.evaluate(() => window.openSettingsModal("providers", "deepseek"));
    };
    await page.locator("#deepseek-monthly-budget-input").fill("25");
    let posted = savePosted();
    await page.locator("#deepseek-save-btn").click();
    let answer = await (await posted).json();
    expect([answer.monthlyBudget, answer.startingBalanceSetAt]).toEqual([25, startingBalanceSetAt]);
    expect(answer.startingBalanceNote).toMatch(/^No longer used/);
    await reopen();
    await expect(page.locator("#deepseek-monthly-budget-input")).toHaveValue("25");
    await expect(starting).toHaveValue("120");
    await expect(status).toBeVisible();
    // The same amount typed in again and saved: it applies again, after a
    // reload too.
    await starting.fill("");
    await starting.fill("120");
    posted = savePosted();
    await page.locator("#deepseek-save-btn").click();
    answer = await (await posted).json();
    expect(answer.startingBalanceSetAt).not.toBe(startingBalanceSetAt);
    expect(answer.startingBalanceNote).toBe(null);
    await reopen();
    await expect(status).toBeHidden();
    await expect(starting).toHaveValue("120");
    await shoot("rearmed");

    await page.keyboard.press("Escape");
    await page.evaluate(() => { window.showUsage(); });
    await page.locator('[data-usage-tab="deepseek"]').click();
    const balanceBar = page.locator('[data-usage-panel="deepseek"] [data-meter-id="deepseek-balance-cny"]');
    await expect(balanceBar).toContainText("¥10.00 of ¥120.00 used · ¥110.00 left");
    await expect(balanceBar).toContainText("Measured from ¥120.00, the starting balance set on the DeepSeek tab.");
  });

  test("a top-up seen while the tab is open does not let a Save of another field bring the starting balance back", async ({ page, request }) => {
    const saved = await request.post(`${relay.baseUrl}/api/settings/deepseek`, {
      headers: headers(),
      data: { apiKey: TEST_KEY, baseUrl: fake.url, monthlyBudget: 20, startingBalance: 120 },
    });
    expect(saved.status()).toBe(200);
    const { startingBalanceSetAt } = await saved.json();
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page, relay);
    await page.waitForFunction(() => typeof window.openSettingsModal === "function");
    await page.evaluate(() => window.openSettingsModal("providers", "deepseek"));
    const status = page.locator("#deepseek-starting-balance-status");
    await expect(page.locator("#deepseek-starting-balance-input")).toHaveValue("120");
    await expect(status).toBeHidden();
    // With the tab open, the relay notes a top-up after the setting, from a
    // read after it (as a poll of the usage card would).
    const roseAt = new Date().toISOString();
    const db = new DatabaseSync(path.join(relay.dataDir, "oar.db"));
    try {
      db.prepare(`
        INSERT INTO deepseek_balance_reference (currency, reference_total, last_total, reference_at, updated_at, rose_at, last_read_at, rose_from_at)
        VALUES ('CNY', 110, 110, ?, ?, ?, ?, ?)
        ON CONFLICT(currency) DO UPDATE SET reference_total = 110, last_total = 110, reference_at = excluded.reference_at,
          rose_at = excluded.rose_at, last_read_at = excluded.last_read_at, rose_from_at = excluded.rose_from_at
      `).run(roseAt, roseAt, roseAt, roseAt, startingBalanceSetAt);
    } finally {
      db.close();
    }
    // The tab still says nothing; the budget alone is changed and saved.
    await expect(status).toBeHidden();
    await page.locator("#deepseek-monthly-budget-input").fill("25");
    const posted = page.waitForResponse((response) => response.url().endsWith("/api/settings/deepseek") && response.request().method() === "POST");
    await page.locator("#deepseek-save-btn").click();
    const response = await posted;
    expect(response.request().postDataJSON()).toMatchObject({ monthlyBudget: 25, startingBalance: 120, startingBalanceEdited: false });
    const answer = await response.json();
    expect(answer.startingBalanceSetAt).toBe(startingBalanceSetAt);
    expect(answer.startingBalanceNote).toMatch(/^No longer used: the balance rose on /);
    await expect(status).toBeVisible();
    // After a reload too: still replaced, the budget saved.
    await page.reload();
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => typeof window.openSettingsModal === "function");
    await page.evaluate(() => window.openSettingsModal("providers", "deepseek"));
    await expect(page.locator("#deepseek-monthly-budget-input")).toHaveValue("25");
    await expect(status).toBeVisible();
  });

  test("the budget currency picked on the tab is saved: USD after a reload", async ({ page, request }, testInfo) => {
    // A budget saved without a currency: the tab shows the balance's.
    const saved = await request.post(`${relay.baseUrl}/api/settings/deepseek`, {
      headers: headers(),
      data: { apiKey: TEST_KEY, baseUrl: fake.url, monthlyBudget: 20, monthlyBudgetCurrency: null },
    });
    expect(saved.status()).toBe(200);
    expect((await saved.json()).monthlyBudgetCurrency).toBe(null);
    const openTab = async () => {
      await openApp(page, relay);
      await page.waitForFunction(() => typeof window.openSettingsModal === "function");
      await page.evaluate(() => window.openSettingsModal("providers", "deepseek"));
      await expect(page.locator("#deepseek-monthly-budget-input")).toHaveValue("20");
    };
    const currency = page.locator("#deepseek-monthly-budget-currency-select");
    await page.setViewportSize({ width: 390, height: 844 });
    await openTab();
    await expect(currency).toHaveValue("");
    // Picked and saved in the browser, not through the API.
    await currency.selectOption("USD");
    const posted = page.waitForResponse((response) => response.url().endsWith("/api/settings/deepseek") && response.request().method() === "POST");
    await page.locator("#deepseek-save-btn").click();
    expect((await (await posted).json()).monthlyBudgetCurrency).toBe("USD");
    await page.reload();
    await openTab();
    await expect(currency).toHaveValue("USD");
    const stored = await (await request.get(`${relay.baseUrl}/api/settings/deepseek`, { headers: headers() })).json();
    expect(stored.monthlyBudgetCurrency).toBe("USD");

    // The budget fields with USD picked, a margin around them.
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    for (const viewport of [{ name: "phone-small", width: 320, height: 640 }, { name: "phone-portrait", width: 390, height: 844 }]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => {
          if (value === "light") document.documentElement.setAttribute("data-theme", "light");
          else document.documentElement.removeAttribute("data-theme");
        }, theme);
        const first = page.locator('label[for="deepseek-monthly-budget-input"]');
        await first.scrollIntoViewIfNeeded();
        const top = await first.boundingBox();
        const last = await currency.boundingBox();
        const panelBox = await page.locator("#settings-provider-panel-deepseek").boundingBox();
        await page.screenshot({
          path: path.join(shotDir, `deepseek-budget-currency-usd-${viewport.name}-${theme}.png`),
          clip: {
            x: Math.max(0, panelBox.x - 8),
            y: Math.max(0, top.y - 8),
            width: Math.min(viewport.width - Math.max(0, panelBox.x - 8), panelBox.width + 16),
            height: last.y + last.height - top.y + 16,
          },
        });
      }
    }
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
  });

  test("the peak bar shows the local day with a line at the current time, and the wait follows the clock", async ({ browser, request }, testInfo) => {
    // The key and a reported turn, as the tests above leave them (again here
    // for a retry on a fresh relay; the same totals once more book nothing).
    const saved = await request.post(`${relay.baseUrl}/api/settings/deepseek`, {
      headers: headers(),
      data: { apiKey: TEST_KEY, baseUrl: fake.url, monthlyBudget: 20 },
    });
    expect(saved.status()).toBe(200);
    const reported = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
      headers: headers(),
      data: {
        conversationId,
        claudeNativeSessionId: "native-1",
        at: "2026-10-21T02:00:00.000Z",
        totals: [{ model: "deepseek-flash", hitTokens: 1_000_000, missTokens: 1_000_000, outputTokens: 1_000_000 }],
      },
    });
    expect(reported.status()).toBe(200);

    // The relay says what holds at its own time, and its schedule reaches
    // nine days ahead.
    const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=deepseek`, { headers: headers() })).json();
    const card = usage.providers.find((entry) => entry.provider === "deepseek");
    expect(card.peak.period).toBe(isDeepSeekPeakTime(card.peak.at) ? "peak" : "off-peak");
    expect(Date.parse(card.peak.nextSwitchAt)).toBeGreaterThan(Date.parse(card.peak.at));
    expect(Date.parse(card.peak.schedule.to) - Date.parse(card.peak.at)).toBe(9 * 86_400_000);

    // The browser's clock is set to fixed instants inside that schedule: the
    // next Wednesday and the next Saturday by UTC, read in Tokyo (UTC+9, no
    // clock changes), whose Wednesday has the windows at 10:00–13:00 and
    // 15:00–19:00.
    const dayAfterToday = (weekday) => {
      const today = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
      const ahead = ((weekday - new Date(today).getUTCDay() + 7) % 7) || 7;
      return new Date(today + ahead * 86_400_000).toISOString().slice(0, 10);
    };
    const wednesday = dayAfterToday(3);
    const saturday = dayAfterToday(6);
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    const viewports = [
      { name: "desktop", width: 1280, height: 900 },
      { name: "phone", width: 375, height: 812 },
    ];
    const context = await browser.newContext({ timezoneId: "Asia/Tokyo", viewport: { width: viewports[0].width, height: viewports[0].height } });
    try {
      const page = await context.newPage();
      // Opening the modal and picking the tab each read the card live and
      // draw it again when the answer comes: wait until none is under way.
      const settled = async () => {
        await page.waitForLoadState("networkidle");
        await expect(page.locator("#summary-modal [data-updating]")).toHaveCount(0);
        await page.waitForLoadState("networkidle");
      };
      // Two seconds before 16:45 in Tokyo, inside the second window.
      await page.clock.setFixedTime(new Date(`${wednesday}T07:44:58.000Z`));
      await openApp(page, relay);
      await page.waitForFunction(() => typeof window.showUsage === "function");
      await page.evaluate(() => { window.showUsage(); });
      await page.locator('[data-usage-tab="deepseek"]').click();
      const panel = page.locator('[data-usage-panel="deepseek"]');
      const bar = panel.locator("[data-deepseek-peak-bar]");
      await expect(bar).toBeVisible();
      await settled();
      await expect(bar.locator("[data-peak-subtitle]")).toHaveText(offPeakIn("2h 16m"));
      await expect(bar).toHaveAttribute("data-peak-period", "peak");
      await expect(bar.locator(".plan-usage-peak-track")).toHaveAttribute("aria-label", peakNowAlt(offPeakIn("2h 16m"), "10:00–13:00", "15:00–19:00"));
      // The note that names the peak hours keeps its text.
      await expect(panel.locator('[data-note-id="deepseek-estimate"]')).toContainText("Peak is 10:00–13:00 and 15:00–19:00 in your time zone on weekdays (Monday to Friday by UTC).");
      // The bar is between the balance and the spend, each a list of its own
      // beside it, and above the charts: as the page draws them, top to bottom.
      const segmentOrder = () => panel.evaluate((node) => {
        const segments = [
          ["balance", node.querySelector('[data-note-id="deepseek-balance-cny"]')],
          ["peak", node.querySelector("[data-deepseek-peak-bar]")],
          ["spend", node.querySelector('[data-note-id="deepseek-spend"]')],
          // The chart of the window that shows (the other windows' are not drawn).
          ["charts", [...node.querySelectorAll(".plan-usage-chart")].find((chart) => chart.getClientRects().length)],
          ["spend by model", node.querySelector('[data-section-id="deepseek-spend-by-model"]')],
          ["estimate", node.querySelector('[data-note-id="deepseek-estimate"]')],
        ];
        const bar = segments[1][1];
        return {
          missing: segments.filter(([, element]) => !element).map(([name]) => name),
          byTop: segments.filter(([, element]) => element)
            .map(([name, element]) => [name, element.getBoundingClientRect().top])
            .sort((a, b) => a[1] - b[1])
            .map(([name]) => name),
          before: [...(bar?.previousElementSibling?.querySelectorAll("[data-note-id]") || [])].map((element) => element.getAttribute("data-note-id")),
          after: [...(bar?.nextElementSibling?.querySelectorAll("[data-note-id]") || [])].map((element) => element.getAttribute("data-note-id")),
        };
      });
      const newOrder = {
        missing: [],
        byTop: ["balance", "peak", "spend", "charts", "spend by model", "estimate"],
        before: ["deepseek-balance-cny"],
        after: ["deepseek-spend"],
      };
      // The card after a fresh read: Refresh reads DeepSeek live.
      const liveRead = page.waitForResponse((response) => /\/api\/usage\?/.test(response.url()) && new URL(response.url()).searchParams.get("providers") === "deepseek");
      await page.locator("#summary-modal-refresh").click();
      await liveRead;
      await settled();
      expect(await segmentOrder(), "after a fresh read").toEqual(newOrder);
      // The same card from the kept answer: opened again while every relay
      // answer is held back.
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      let answered = 0;
      const holdUsage = async (route) => {
        await held;
        answered += 1;
        await route.continue();
      };
      await page.route(/\/api\/usage(\?.*)?$/, holdUsage);
      await page.locator("#summary-modal .summary-close").click();
      await expect(bar).toBeHidden();
      const reopened = page.evaluate(() => window.showUsage());
      await page.locator('[data-usage-tab="deepseek"]').click();
      await expect(bar).toBeVisible();
      for (const viewport of viewports) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        expect(await segmentOrder(), `from the kept answer, ${viewport.name}`).toEqual(newOrder);
      }
      expect(answered).toBe(0);
      release();
      await reopened;
      await page.unroute(/\/api\/usage(\?.*)?$/, holdUsage);
      await settled();
      for (const viewport of [...viewports].reverse()) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        expect(await segmentOrder(), `after the relay answered, ${viewport.name}`).toEqual(newOrder);
      }

      // The minute tick: the clock passes 16:45 and the open modal follows,
      // with no new report.
      await page.clock.setFixedTime(new Date(`${wednesday}T07:45:00.000Z`));
      await expect(bar.locator("[data-peak-subtitle]")).toHaveText(offPeakIn("2h 15m"), { timeout: 15_000 });
      // 16:45 of 24 hours, measured on the track; the segments under it are
      // the two windows, at 10/24 and 15/24 of its width.
      const geometry = () => bar.evaluate((node) => {
        const track = node.querySelector(".plan-usage-peak-track").getBoundingClientRect();
        const marker = node.querySelector("[data-peak-marker]").getBoundingClientRect();
        const share = (x) => (x - track.left) / track.width;
        return {
          marker: share(marker.left + marker.width / 2),
          peaks: [...node.querySelectorAll('[data-peak="peak"]')].map((segment) => {
            const box = segment.getBoundingClientRect();
            return [share(box.left), share(box.right)];
          }),
          sideways: node.scrollWidth - node.clientWidth,
        };
      });
      const close = (value, expected) => expect(Math.abs(value - expected)).toBeLessThan(0.004);
      const atPeak = await geometry();
      close(atPeak.marker, 16.75 / 24);
      expect(atPeak.peaks.length).toBe(2);
      close(atPeak.peaks[0][0], 10 / 24);
      close(atPeak.peaks[0][1], 13 / 24);
      close(atPeak.peaks[1][0], 15 / 24);
      close(atPeak.peaks[1][1], 19 / 24);

      // The colours tell peak from off-peak in both themes, and the line is white in both.
      const colours = () => bar.evaluate((node) => ({
        peak: getComputedStyle(node.querySelector('[data-peak="peak"]')).backgroundColor,
        offPeak: getComputedStyle(node.querySelector('[data-peak="off-peak"]')).backgroundColor,
        marker: getComputedStyle(node.querySelector("[data-peak-marker]")).backgroundColor,
      }));
      const setTheme = (theme) => page.evaluate((value) => {
        if (value === "light") document.documentElement.setAttribute("data-theme", "light");
        else document.documentElement.removeAttribute("data-theme");
      }, theme);
      const dark = await colours();
      await setTheme("light");
      const light = await colours();
      await setTheme("dark");
      for (const seen of [dark, light]) {
        expect(seen.peak).not.toBe(seen.offPeak);
        expect(seen.peak).not.toBe("rgba(0, 0, 0, 0)");
        expect(seen.offPeak).not.toBe("rgba(0, 0, 0, 0)");
        expect(seen.marker).toBe("rgb(255, 255, 255)");
      }
      expect(light.peak).not.toBe(dark.peak);

      // Each state at its clock, opened anew: during peak, off-peak after the
      // day's last window (21:00 in Tokyo, 13 hours before Thursday 01:00
      // UTC), and on Saturday (21:00, with Monday 01:00 UTC 37 hours away).
      const states = [
        { name: "peak", at: `${wednesday}T07:45:00.000Z`, period: "peak", subtitle: offPeakIn("2h 15m"), marker: 16.75 / 24, peaks: 2 },
        { name: "off-peak", at: `${wednesday}T12:00:00.000Z`, period: "off-peak", subtitle: peakIn("13h"), marker: 21 / 24, peaks: 2 },
        { name: "weekend", at: `${saturday}T12:00:00.000Z`, period: "off-peak", subtitle: peakIn("1d 13h"), marker: 21 / 24, peaks: 0 },
      ];
      for (const state of states) {
        await page.clock.setFixedTime(new Date(state.at));
        await page.evaluate(() => { window.closeSummaryModal?.(); });
        await page.evaluate(() => { window.showUsage(); });
        await page.locator('[data-usage-tab="deepseek"]').click();
        await expect(bar.locator("[data-peak-subtitle]")).toHaveText(state.subtitle);
        await expect(bar).toHaveAttribute("data-peak-period", state.period);
        await settled();
        await expect(bar.locator("[data-peak-subtitle]")).toHaveText(state.subtitle);
        if (state.peaks === 0) {
          await expect(bar.locator(".plan-usage-peak-track")).toHaveAttribute("aria-label", offPeakNowNoHoursAlt(peakIn("1d 13h")));
        }
        for (const viewport of viewports) {
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          const seen = await geometry();
          close(seen.marker, state.marker);
          expect(seen.peaks.length, `${state.name} ${viewport.name}`).toBe(state.peaks);
          expect(seen.sideways, `${state.name} ${viewport.name}: the bar is wider than its box`).toBeLessThanOrEqual(0);
          expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth), `${state.name} ${viewport.name}: the card is wider than its box`).toBeLessThanOrEqual(0);
          for (const theme of ["dark", "light"]) {
            await setTheme(theme);
            await bar.scrollIntoViewIfNeeded();
            await page.screenshot({ path: path.join(shotDir, `deepseek-peak-bar-${state.name}-${viewport.name}-${theme}-screen.png`) });
            await liftHeightCaps(page, panel, viewport);
            await panel.screenshot({ path: path.join(shotDir, `deepseek-peak-bar-${state.name}-${viewport.name}-${theme}.png`) });
            await restoreHeightCaps(page, panel, viewport);
          }
          await setTheme("dark");
        }
        await page.setViewportSize({ width: viewports[0].width, height: viewports[0].height });
      }
    } finally {
      await context.close();
    }
  });

  test("a refused balance read shows the reason and never a key", async ({ request }) => {
    // The service keeps a good answer for a minute; another key is read
    // afresh, and the fake refuses it.
    const otherKey = "sk-test-1111111111111111";
    // Its own turn, so the test also holds on a retry's fresh relay (a CLI
    // session the first test did not report; the same totals once more book
    // nothing when both run).
    const reported = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
      headers: headers(),
      data: {
        conversationId,
        claudeNativeSessionId: "native-1",
        at: "2026-10-21T02:00:00.000Z",
        totals: [{ model: "deepseek-flash", hitTokens: 1_000_000, missTokens: 1_000_000, outputTokens: 1_000_000 }],
      },
    });
    expect(reported.status()).toBe(200);
    const saved = await request.post(`${relay.baseUrl}/api/settings/deepseek`, {
      headers: headers(),
      data: { apiKey: otherKey, monthlyBudget: 20 },
    });
    expect(saved.status()).toBe(200);
    const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=deepseek`, { headers: headers() })).json();
    const card = usage.providers.find((entry) => entry.provider === "deepseek");
    expect(card.status).toBe("partial");
    expect(card.message).toContain("The balance could not be read: DeepSeek balance check failed (401)");
    const text = JSON.stringify(card);
    expect(text).not.toContain(TEST_KEY);
    expect(text).not.toContain(otherKey);
    // The spend does not depend on the balance; without one it is in USD
    // (peak flash: $0.006 + $0.30 + $1.20 per 1M), and so is the budget bar.
    expect(card.notes.find((note) => note.id === "deepseek-spend").text).toContain("$1.51");
    expect(card.meters.find((meter) => meter.id === "deepseek-monthly-budget")).toMatchObject({ unit: "usd", allowance: 20 });
    // Another key has no earlier balance read: no balance bar.
    expect(card.meters.some((meter) => meter.id.startsWith("deepseek-balance-"))).toBe(false);
  });

  test("the monthly budget counts a turn of this UTC month and not one half an hour before it", async ({ request }) => {
    // Last in this block: its turns would change the sums of the tests above.
    // Dated by the clock, so it holds on the 1st of a month as on any other day.
    const saved = await request.post(`${relay.baseUrl}/api/settings/deepseek`, {
      headers: headers(),
      data: { apiKey: TEST_KEY, baseUrl: fake.url, monthlyBudget: 20, monthlyBudgetCurrency: "CNY" },
    });
    expect(saved.status()).toBe(200);
    const budgetMeter = async () => {
      const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=deepseek`, { headers: headers() })).json();
      return usage.providers.find((entry) => entry.provider === "deepseek").meters.find((meter) => meter.id === "deepseek-monthly-budget");
    };
    const before = await budgetMeter();
    const now = new Date();
    const month = utcMonthOf(now);
    // A million misses: ¥1 off-peak, ¥2 at peak; the month's turn at the
    // relay's clock, the other at 23:30 UTC on the last day of last month.
    const turns = [
      { session: "native-this-month", at: now.toISOString() },
      { session: "native-last-month", at: new Date(month.startMs - 30 * 60_000).toISOString() },
    ];
    for (const turn of turns) {
      const reported = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
        headers: headers(),
        data: { conversationId, claudeNativeSessionId: turn.session, at: turn.at, totals: [{ model: "deepseek-flash", missTokens: 1_000_000 }] },
      });
      expect(reported.status()).toBe(200);
    }
    const peak = isDeepSeekPeakTime(turns[0].at);
    const after = await budgetMeter();
    expect(after).toMatchObject({ unit: "cny", allowance: 20, estimated: true, resetAt: month.nextStart });
    // Both sums are rounded to the fen: within one of the turn's price.
    expect(Math.abs(after.used - before.used - (peak ? 2 : 1))).toBeLessThanOrEqual(0.011);
    expect(after.note).toContain(`since ${new Date(month.startMs).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })} (UTC)`);
  });

});

// A relay of its own: the import's turn and key would change the sums of the
// tests above.
test.describe("DeepSeek usage export import", () => {
  let relay = null;
  let fake = null;
  const conversationId = `deepseek-usage-import-${Date.now()}`;

  const headers = () => ({ Authorization: `Bearer ${relay.token}` });

  test.beforeAll(async () => {
    ({ relay, fake } = await startDeepSeekRelay(conversationId));
  });

  test.afterAll(async () => {
    if (relay) await relay.stop();
    if (fake) await fake.close();
    relay = null;
    fake = null;
  });

  test("the usage export imported in Settings shows on the card as actual figures, in both themes, on a desktop and a phone", async ({ page, request }, testInfo) => {
    // The key the export belongs to, a turn the day before the export (the
    // first day of the daily history is never replaced: its earlier turns
    // may be in the totals only), then a turn on the export's day, so the
    // card has an estimate for the export to replace. The export's two days
    // are the day before yesterday and yesterday (UTC+01:00, both over by
    // now; the saved key has rows on the first only, other keys cover the
    // second), so the test holds on any date; on the 1st of a month both
    // are in the month before, and this month's budget is all estimate.
    const today = new Date().toISOString().slice(0, 10);
    const exportDay = addDays(today, -2);
    const month = utcMonthOf(new Date());
    const exportInMonth = addDays(exportDay, 1) >= month.start;
    const amountFile = exportFile("amount.csv", exportDay);
    const costFile = exportFile("cost.csv", exportDay);
    const saved = await request.post(`${relay.baseUrl}/api/settings/deepseek`, {
      headers: headers(),
      data: { apiKey: IMPORT_KEY, baseUrl: fake.url, monthlyBudget: 20 },
    });
    expect(saved.status()).toBe(200);
    const earlier = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
      headers: headers(),
      data: {
        conversationId,
        claudeNativeSessionId: "native-history",
        at: `${addDays(exportDay, -1)}T09:00:00.000Z`,
        totals: [{ model: "deepseek-flash", missTokens: 100_000, outputTokens: 10_000 }],
      },
    });
    expect(earlier.status()).toBe(200);
    const reported = await request.post(`${relay.baseUrl}/api/deepseek-plan-usage`, {
      headers: headers(),
      data: {
        conversationId,
        claudeNativeSessionId: "native-import",
        at: `${exportDay}T09:00:00.000Z`,
        totals: [{ model: "deepseek-flash", missTokens: 1_000_000, outputTokens: 1_000_000 }],
      },
    });
    expect(reported.status()).toBe(200);
    // Another relay's agent may not import.
    const remote = await request.post(`${relay.baseUrl}/api/deepseek-usage-import`, {
      headers: { ...headers(), "x-oar-remote-origin": "relay-fixture-b", "x-oar-remote-hops": "1" },
      data: { amount: "a", cost: "b" },
    });
    expect(remote.status()).toBe(403);

    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    const setTheme = (theme) => page.evaluate((value) => {
      if (value === "light") document.documentElement.setAttribute("data-theme", "light");
      else document.documentElement.removeAttribute("data-theme");
    }, theme);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => typeof window.openSettingsModal === "function");
    await page.evaluate(() => window.openSettingsModal("providers", "deepseek"));
    const control = page.locator("#deepseek-usage-import");
    await control.scrollIntoViewIfNeeded();
    await expect(control).toBeVisible();
    const status = page.locator("#deepseek-usage-import-status");

    // One file only: refused before anything is sent.
    await page.locator("#deepseek-usage-amount-input").setInputFiles(amountFile);
    await page.locator("#deepseek-usage-import-btn").click();
    await expect(status).toHaveText(tEn("providers.deepseek.importChooseFiles"));
    await expect(status).toHaveAttribute("data-state", "error");
    // Swapped files: the relay's reason, inline.
    await page.locator("#deepseek-usage-amount-input").setInputFiles(costFile);
    await page.locator("#deepseek-usage-cost-input").setInputFiles(amountFile);
    await page.locator("#deepseek-usage-import-btn").click();
    await expect(status).toContainText("The amount file is not a DeepSeek usage export");
    await expect(status).toHaveAttribute("data-state", "error");
    // A cost file of another range: the files do not match, nothing is stored.
    const costText = costFile.buffer.toString("utf8");
    const otherCost = costText.replace(/,0\.50868424\d*,/, ",0.6,");
    expect(otherCost).not.toBe(costText);
    await page.locator("#deepseek-usage-amount-input").setInputFiles(amountFile);
    await page.locator("#deepseek-usage-cost-input").setInputFiles({ ...costFile, buffer: Buffer.from(otherCost) });
    await page.locator("#deepseek-usage-import-btn").click();
    await expect(status).toContainText("The files do not match for deepseek-flash");
    await expect(status).toHaveAttribute("data-state", "error");
    await control.screenshot({ path: path.join(shotDir, "deepseek-import-settings-error-desktop-dark.png") });
    // The right files.
    await page.locator("#deepseek-usage-amount-input").setInputFiles(amountFile);
    await page.locator("#deepseek-usage-cost-input").setInputFiles(costFile);
    await page.locator("#deepseek-usage-import-btn").click();
    await expect(status).toContainText(new RegExp(`^${escapeRe(textBefore("providers.deepseek.importedSpanModels", { count: 7 }, "span")).replace("7", "\\d+")}${exportDay}`));
    await expect(status).toContainText(textBefore("providers.deepseek.importUsedInCurrency", { currency: "CNY" }, "through").trimEnd());
    await expect(status).toHaveAttribute("data-state", "active");
    for (const viewport of [{ name: "desktop", width: 1280, height: 900 }, { name: "phone", width: 390, height: 844 }]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["dark", "light"]) {
        await setTheme(theme);
        await control.scrollIntoViewIfNeeded();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, `${viewport.name} ${theme}: the page scrolls sideways`).toBeLessThanOrEqual(0);
        const statusColor = await status.evaluate((node) => getComputedStyle(node).color);
        expect(statusColor).not.toBe(await control.evaluate((node) => getComputedStyle(node).backgroundColor));
        await control.screenshot({ path: path.join(shotDir, `deepseek-import-settings-${viewport.name}-${theme}.png`) });
      }
    }
    await setTheme("dark");
    await page.setViewportSize({ width: 1280, height: 900 });

    const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=deepseek`, { headers: headers() })).json();
    const card = usage.providers.find((entry) => entry.provider === "deepseek");
    const notes = Object.fromEntries(card.notes.map((note) => [note.id, note.text]));
    expect(notes["deepseek-actual"]).toMatch(new RegExp(`^Actual figures from the DeepSeek export on the days it covers \\(the last through ${addDays(exportDay, 1)} 00:00 UTC\\+01:00\\), estimated on the others\\. On export days the export's cost includes the web searches\\.`));
    expect(notes["deepseek-spend"]).toMatch(/^Spend, actual and estimated: ¥/);
    expect(card.charts.find((chart) => chart.id === "deepseek-daily-spend-30d").note).toMatch(/^Actual from the DeepSeek export on the days it covers, by its days; estimated on the others/);
    // The budget bar of a month with export days is not flagged "estimated";
    // on the 1st the export is all last month's, and this month's bar is.
    const budget = card.meters.find((meter) => meter.id === "deepseek-monthly-budget");
    expect(budget.estimated).toBe(!exportInMonth);
    expect(budget.resetAt).toBe(month.nextStart);
    expect(budget.note).toMatch(exportInMonth ? /actual on the days of the DeepSeek export/ : /^This relay's estimated spend since /);
    const byModel = card.details.find((section) => section.id === "deepseek-spend-by-model");
    expect(byModel.rows.map((row) => row.label)).toEqual(expect.arrayContaining(["DeepSeek Flash", "DeepSeek V4 Pro"]));

    await page.keyboard.press("Escape");
    await page.evaluate(() => { window.closeSettingsModal?.(); window.showUsage(); });
    await page.locator('[data-usage-tab="deepseek"]').click();
    const panel = page.locator('[data-usage-panel="deepseek"]');
    await expect(panel.locator('[data-note-id="deepseek-actual"]')).toContainText("Actual figures from the DeepSeek export on the days it covers");
    await expect(panel.locator('[data-meter-id="deepseek-monthly-budget"] .plan-usage-flag:not(.plan-usage-money-mark)')).toHaveCount(exportInMonth ? 0 : 1);
    await expect(panel.locator('[data-note-id="deepseek-spend"]')).toContainText(tEn("planUsage.deepseek.spend.labelActual"));
    for (const viewport of [{ name: "desktop", width: 1280, height: 900 }, { name: "phone", width: 390, height: 844 }]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["dark", "light"]) {
        await setTheme(theme);
        const overflow = await panel.evaluate((node) => node.scrollWidth - node.clientWidth);
        expect(overflow, `${viewport.name} ${theme}: the card is wider than its box`).toBeLessThanOrEqual(0);
        await page.screenshot({ path: path.join(shotDir, `deepseek-import-card-${viewport.name}-${theme}-screen.png`) });
        // The whole card: the modal's height cap lifted for the shot.
        await panel.evaluate((node) => {
          for (let element = node.parentElement; element && element !== document.body; element = element.parentElement) {
            element.dataset.shotStyle = element.getAttribute("style") || "";
            Object.assign(element.style, { maxHeight: "none", height: "auto", overflow: "visible" });
          }
        });
        const height = await panel.evaluate((node) => node.getBoundingClientRect().bottom);
        await page.setViewportSize({ width: viewport.width, height: Math.max(viewport.height, Math.ceil(height) + 40) });
        await panel.screenshot({ path: path.join(shotDir, `deepseek-import-card-${viewport.name}-${theme}.png`) });
        await panel.evaluate((node) => {
          for (let element = node.parentElement; element && element !== document.body; element = element.parentElement) {
            element.setAttribute("style", element.dataset.shotStyle || "");
            delete element.dataset.shotStyle;
          }
        });
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
      }
    }
    await setTheme("dark");
  });
});

import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

// The Gemini (Google AI plan) usage card on an isolated relay: no meter, the
// note that quota left is not reported over ACP, and "Check quota now",
// which posts once per click and on nothing else (card reads, tab switches
// and Refresh run no quota check). The test relay starts no CLI, so the
// check's answer is the relay's own refusal, shown as the quota error row
// with the reason in the "Why:" line under it; no agy ever runs here (the relay side with a fake agy is covered by
// server/gemini-plan/agy-usage-check.test.mjs).
//
// The charts: two turns booked through POST /api/turn-token-usage on a chat
// of the plan, one model with a Gemini API price and one without; the tab
// charts OAR's estimate at API prices like the Claude subscription tab, with
// the token twin behind the Cost / Tokens switch. Counts are made up; no
// turn runs.

const CHECK_PATH = "/api/gemini-plan/usage/check";

test.describe("Gemini plan usage card", () => {
  let relay = null;
  const headers = () => ({ Authorization: `Bearer ${relay.token}` });

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
  });

  test.afterAll(async () => {
    if (relay) await relay.stop();
    relay = null;
  });

  test("the card has no meter and the note; Check quota now posts once per click and shows the answer row", async ({ page, request }) => {
    const saved = await request.post(`${relay.baseUrl}/api/settings/gemini-plan`, { headers: headers(), data: { enabled: true } });
    expect(saved.ok()).toBeTruthy();

    const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=gemini-plan`, { headers: headers() })).json();
    const card = usage.providers.find((entry) => entry.provider === "gemini-plan");
    expect(card).toBeTruthy();
    expect(card.meters).toEqual([]);
    expect(card.notes.map((note) => note.text)).toContain(tEn("planUsage.geminiPlan.quotaNote"));
    expect(card.actions).toEqual([expect.objectContaining({ id: "gemini-plan-quota-check", label: tEn("planUsage.geminiPlan.quotaCheck.label") })]);

    const checks = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === CHECK_PATH) checks.push(req.url());
    });

    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await expect.poll(() => page.evaluate(async () => (await fetch("/api/status", { headers: { "X-OAR-Session-Proof": localStorage.getItem("oar_session_proof") || "" } })).status), { timeout: 30_000 }).toBe(200);
    await page.waitForFunction(() => typeof window.showUsage === "function");
    await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (/^oar\.usage\.(report|relay)\./.test(key)) localStorage.removeItem(key); });
    await page.evaluate(() => window.showUsage());
    await expect(page.locator("#summary-modal")).toHaveClass(/visible/);

    const tab = page.locator('[data-usage-tab="gemini-plan"]');
    await expect(tab).toHaveText(tEn("usage.tab.geminiPlan"));
    await tab.click();
    const panel = page.locator('[data-usage-panel="gemini-plan"]');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText(tEn("planUsage.geminiPlan.quotaNote"));
    await expect(panel.locator("[data-meter-id]")).toHaveCount(0);
    const button = panel.locator('[data-usage-action="gemini-plan-quota-check"]');
    await expect(button).toHaveText(tEn("usage.action.checkQuota"));
    await expect(button).toHaveAttribute("title", /sends Google telemetry/);

    // Opening the card, switching tabs and Refresh check nothing.
    const otherTab = page.locator("[data-usage-tab]").filter({ hasNotText: tEn("usage.tab.geminiPlan") }).first();
    await otherTab.click();
    await tab.click();
    await page.locator("#summary-modal-refresh").click();
    await expect(page.locator("#summary-modal-subtitle")).not.toContainText("updating");
    await page.waitForTimeout(300);
    expect(checks).toHaveLength(0);

    // One click: one check; the card shows its answer (here the test relay's
    // refusal: it starts no CLI) with its time.
    await panel.locator('[data-usage-action="gemini-plan-quota-check"]').click();
    await expect.poll(() => checks.length).toBe(1);
    const errorRow = page.locator('[data-usage-panel="gemini-plan"] [data-note-id="gemini-plan-quota-error"]');
    await expect(errorRow).toBeVisible();
    await expect(errorRow).toContainText(tEn("planUsage.geminiPlan.quota.checkLabel"));
    await expect(errorRow).toContainText("failed");
    // The row is the fact (label, value, time); its title says that the check
    // failed and when. The reason is said once, in the "Why:" line of the card.
    await expect(errorRow).toHaveAttribute("title", /^The quota check at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC failed\.$/);
    const reasonRow = page.locator('[data-usage-panel="gemini-plan"] [data-note-id="gemini-plan-quota-error-reason"]');
    await expect(reasonRow).toBeVisible();
    await expect(reasonRow).toHaveText("Why: the relay runs with CLI spawns off");
    await expect(page.locator('[data-usage-panel="gemini-plan"]').getByText("CLI spawns off")).toHaveCount(1);
    await page.waitForTimeout(300);
    expect(checks).toHaveLength(1);

    // Reading the card again keeps the answer and checks nothing.
    await page.locator("#summary-modal-refresh").click();
    await expect(page.locator("#summary-modal-subtitle")).not.toContainText("updating");
    await expect(errorRow).toBeVisible();
    await expect(reasonRow).toHaveText("Why: the relay runs with CLI spawns off");
    expect(checks).toHaveLength(1);

    // A second click: a second check.
    await page.locator('[data-usage-panel="gemini-plan"] [data-usage-action="gemini-plan-quota-check"]').click();
    await expect.poll(() => checks.length).toBe(2);
  });

  test("the charts: the estimate at API prices, unconfirmed, the model without a price named; Tokens mode as on the Claude tab", async ({ page, request }) => {
    const saved = await request.post(`${relay.baseUrl}/api/settings/gemini-plan`, { headers: headers(), data: { enabled: true } });
    expect(saved.ok()).toBeTruthy();
    const chat = `gemini-plan-cost-${Date.now()}`;
    const now = new Date().toISOString();
    const db = new DatabaseSync(path.join(relay.dataDir, "oar.db"));
    try {
      db.prepare("INSERT INTO conversations (id, title, archived, status, created_at, updated_at) VALUES (?, ?, 0, 'active', ?, ?)").run(chat, "Plan chat", now, now);
      db.prepare(`INSERT INTO runtime_sessions (id, conversation_id, runtime_key, provider_type, provider_model, created_at, last_used_at)
        VALUES (?, ?, ?, 'gemini-plan', 'gemini-4-neon-high', ?, ?)`).run(`rs-${chat}`, chat, `rs-${chat}`, now, now);
    } finally {
      db.close();
    }
    const answer = await request.post(`${relay.baseUrl}/api/turn-token-usage`, {
      headers: headers(),
      data: {
        conversationId: chat,
        turnId: `turn-${Date.now()}`,
        runId: "run-1",
        models: [
          { model: "gemini-4-neon-high", inputTokens: 200_000, outputTokens: 20_000, reasoningTokens: 10_000 },
          { model: "gemini-9-ultra-high", inputTokens: 1_200, outputTokens: 34 },
        ],
      },
    });
    expect(answer.status(), JSON.stringify(await answer.json())).toBe(200);
    expect(await answer.json()).toMatchObject({ provider: "gemini-plan", billing: "" });

    // The payload: money charts with the estimate's label and note.
    const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=gemini-plan`, { headers: headers() })).json();
    const card = usage.providers.find((entry) => entry.provider === "gemini-plan");
    const charts = Object.fromEntries(card.charts.map((chart) => [chart.id, chart]));
    const daily = charts["gemini-plan-daily-spend-30d"];
    expect(daily).toMatchObject({ kind: "columns", unit: "usd", label: "Daily use at API prices (estimate, unconfirmed), last 30 days" });
    // 200k input at $3 and 30k output and thoughts at $15 per million.
    expect(Object.values(daily.items.at(-1).values).reduce((sum, value) => sum + value, 0)).toBeCloseTo(1.05, 9);
    expect(daily.note).toMatch(new RegExp("^OAR's estimate, unconfirmed, of each turn at Gemini API prices; the plan is billed flat, this is not charged\\. "
      + "Counting since [A-Z][a-z]{2} \\d{1,2}\\. 1\\.2k tokens without a price are not in the chart\\. Without a price: gemini-9-ultra-high \\(1\\.2k tokens\\)\\.$"));
    expect(charts["gemini-plan-spend-shares-30d"]).toMatchObject({
      unit: "usd",
      label: "Where it would go at API prices (estimate, unconfirmed), last 30 days",
      note: "1 model without a cost is not in the chart. Without a price: gemini-9-ultra-high (1.2k tokens).",
    });
    expect(daily.tokens).toMatchObject({ unit: "tokens", label: "Daily tokens, last 30 days" });

    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => typeof window.showUsage === "function");
    await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (/^oar\.usage\./.test(key)) localStorage.removeItem(key); });
    await page.evaluate(() => window.showUsage());
    await page.locator('[data-usage-tab="gemini-plan"]').click();
    const panel = page.locator('[data-usage-panel="gemini-plan"]');
    const shownLabels = panel.locator(".plan-usage-chart:not([hidden]) .plan-usage-chart-label");
    const unitRadio = (unit) => panel.locator(`.plan-usage-chart-unit input[value="${unit}"]`).first();
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim();
    const shot = async (name) => {
      if (!shotDir) return;
      await panel.evaluate((node) => node.querySelector(".plan-usage-chart:not([hidden])")?.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: path.join(shotDir, name) });
    };
    const setTheme = (theme) => page.evaluate((value) => {
      if (value === "light") document.documentElement.setAttribute("data-theme", "light");
      else document.documentElement.removeAttribute("data-theme");
    }, theme);

    await expect(unitRadio("cost")).toBeChecked();
    await expect(shownLabels).toHaveText([
      "Daily use at API prices (estimate, unconfirmed), last 30 days",
      "Where it would go at API prices (estimate, unconfirmed), last 30 days",
    ]);
    await expect(panel.locator(".plan-usage-chart:not([hidden]) .plan-usage-meter-note").first()).toHaveText(daily.note);
    await expect(panel.locator(".plan-usage-chart:not([hidden])").filter({ hasText: "Without a price: gemini-9-ultra-high (1.2k tokens)." })).toHaveCount(2);
    for (const theme of ["dark", "light"]) {
      await setTheme(theme);
      await shot(`gemini-plan-estimate-1280-${theme}.png`);
    }

    // Tokens mode: the twin, as on the Claude tab; Cost mode back as before.
    await panel.locator(".plan-usage-chart-unit label", { hasText: tEn("usage.chart.unitTokens") }).first().click();
    await expect(unitRadio("tokens")).toBeChecked();
    await expect(shownLabels).toHaveText(["Daily tokens, last 30 days", "Where the tokens go, last 30 days"]);
    await setTheme("dark");
    await shot("gemini-plan-tokens-1280-dark.png");
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(shownLabels).toHaveText(["Daily tokens, last 30 days", "Where the tokens go, last 30 days"]);
    await panel.locator(".plan-usage-chart-unit label", { hasText: tEn("usage.chart.unitCost") }).first().click();
    await expect(shownLabels.first()).toHaveText("Daily use at API prices (estimate, unconfirmed), last 30 days");
    expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    for (const theme of ["dark", "light"]) {
      await setTheme(theme);
      await shot(`gemini-plan-estimate-375-${theme}.png`);
    }
  });

  test("phone: the button fits the card without overflow", async ({ page, request }) => {
    const saved = await request.post(`${relay.baseUrl}/api/settings/gemini-plan`, { headers: headers(), data: { enabled: true } });
    expect(saved.ok()).toBeTruthy();
    await page.setViewportSize({ width: 360, height: 760 });
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => typeof window.showUsage === "function");
    await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (/^oar\.usage\.(report|relay)\./.test(key)) localStorage.removeItem(key); });
    await page.evaluate(() => window.showUsage());
    await page.locator('[data-usage-tab="gemini-plan"]').click();
    const panel = page.locator('[data-usage-panel="gemini-plan"]');
    const button = panel.locator('[data-usage-action="gemini-plan-quota-check"]');
    await expect(button).toBeVisible();
    const fits = await panel.evaluate((card) => {
      const box = card.getBoundingClientRect();
      const btn = card.querySelector("[data-usage-action]").getBoundingClientRect();
      return btn.left >= box.left - 1 && btn.right <= box.right + 1 && card.scrollWidth <= card.clientWidth + 1;
    });
    expect(fits).toBe(true);
  });
});

import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { startRelayServer } from "./relay-server-harness.mjs";

// The Gemini (Google AI plan) usage card on an isolated relay: no meter, the
// note that quota left is not reported over ACP, and "Check quota now",
// which posts once per click and on nothing else (card reads, tab switches
// and Refresh run no quota check). The test relay starts no CLI, so the
// check's answer is the relay's own refusal, shown as the quota error row;
// no agy ever runs here (the relay side with a fake agy is covered by
// server/gemini-plan/agy-usage-check.test.mjs).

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
    expect(card.notes.map((note) => note.text)).toContain("Quota left is not reported over ACP; Plus has a weekly limit.");
    expect(card.actions).toEqual([expect.objectContaining({ id: "gemini-plan-quota-check", label: "Check quota now" })]);

    const checks = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === CHECK_PATH) checks.push(req.url());
    });

    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await expect.poll(() => page.evaluate(async () => (await fetch("/api/status", { headers: { "X-OAR-Session-Proof": localStorage.getItem("oar_session_proof") || "" } })).status), { timeout: 30_000 }).toBe(200);
    await page.waitForFunction(() => typeof window.showUsage === "function");
    await page.evaluate(() => sessionStorage.removeItem("oar.usage.lastReport.v1"));
    await page.evaluate(() => window.showUsage());
    await expect(page.locator("#summary-modal")).toHaveClass(/visible/);

    const tab = page.locator('[data-usage-tab="gemini-plan"]');
    await expect(tab).toHaveText("Gemini plan");
    await tab.click();
    const panel = page.locator('[data-usage-panel="gemini-plan"]');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("Quota left is not reported over ACP; Plus has a weekly limit.");
    await expect(panel.locator("[data-meter-id]")).toHaveCount(0);
    const button = panel.locator('[data-usage-action="gemini-plan-quota-check"]');
    await expect(button).toHaveText("Check quota now");
    await expect(button).toHaveAttribute("title", /sends Google telemetry/);

    // Opening the card, switching tabs and Refresh check nothing.
    const otherTab = page.locator("[data-usage-tab]").filter({ hasNotText: "Gemini plan" }).first();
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
    await expect(errorRow).toContainText("Quota check");
    await expect(errorRow).toContainText("failed");
    await expect(errorRow).toHaveAttribute("title", /CLI spawns off/);
    await page.waitForTimeout(300);
    expect(checks).toHaveLength(1);

    // Reading the card again keeps the answer and checks nothing.
    await page.locator("#summary-modal-refresh").click();
    await expect(page.locator("#summary-modal-subtitle")).not.toContainText("updating");
    await expect(errorRow).toBeVisible();
    expect(checks).toHaveLength(1);

    // A second click: a second check.
    await page.locator('[data-usage-panel="gemini-plan"] [data-usage-action="gemini-plan-quota-check"]').click();
    await expect.poll(() => checks.length).toBe(2);
  });

  test("phone: the button fits the card without overflow", async ({ page, request }) => {
    const saved = await request.post(`${relay.baseUrl}/api/settings/gemini-plan`, { headers: headers(), data: { enabled: true } });
    expect(saved.ok()).toBeTruthy();
    await page.setViewportSize({ width: 360, height: 760 });
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => typeof window.showUsage === "function");
    await page.evaluate(() => sessionStorage.removeItem("oar.usage.lastReport.v1"));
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

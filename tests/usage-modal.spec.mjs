import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { relayToken } from "./e2e-env.mjs";
import { waitForApp } from "./helpers/browser-signin.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { completeTurn, settleFakeWorkers, startConversation } from "./helpers/fake-worker.mjs";
import { buildClaudePlanCard, claudePlanUsageFromResult, normalizeClaudePlanUsage } from "../server/services/plan-usage-claude.mjs";
import { buildClaudeCloudPlanCard } from "../server/services/plan-usage-claude-cloud.mjs";
import { buildGeminiPlanCard } from "../server/services/plan-usage-gemini-plan.mjs";
import { buildGrokPlanCard } from "../server/services/plan-usage-grok.mjs";
import { buildModelBridgePlanCards } from "../server/services/plan-usage-model-bridge.mjs";
import { tEn } from "./i18n-en.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

/**
 * Check Usage opens on the cards it kept (localStorage, per relay) and reads
 * only the open tab's provider live, and only when its card is older than
 * five minutes.
 *
 * The relay's /api/usage is intercepted in the page and played by a small
 * stand-in: it remembers when each provider was last read, answers a call
 * with `cached=1` and no provider from that memory alone, and counts a named
 * provider as read live. So the spec sees what the page asked for, in order.
 */

const COPILOT_CARD = {
  provider: "github",
  label: "GitHub Copilot",
  status: "ok",
  source: "live",
  planName: "Sample plan",
  capturedAt: "2031-01-01T10:00:00.000Z",
  meters: [{ id: "premium", label: "Premium requests", used: 300, limit: 1500, unit: "requests", utilization: 20 }], // i18n-ignore: fixture meter label, data
  details: [],
  notes: [],
  links: [],
};
const CLAUDE_CARD = {
  provider: "claude",
  label: "Claude",
  status: "ok",
  source: "live",
  capturedAt: "2031-01-01T10:00:00.000Z",
  meters: [{ id: "five_hour", label: "5-hour window", utilization: 42, resetAt: "2031-01-01T15:00:00.000Z" }],
  details: [],
  notes: [],
  links: [],
};

// Drop what an earlier open kept in this page's storage.
const forgetKeptUsage = (page) => page.evaluate(() => {
  for (const key of Object.keys(localStorage)) if (/^oar\.usage\.(report|relay)\./.test(key)) localStorage.removeItem(key);
});

/**
 * The stand-in relay of the two Check Usage tests below, on `page`: what the
 * page asked for ("cached" for no provider, else the providers named), when
 * it last read each provider and on which call. `delayMs` holds each answer
 * back, `failLive` makes a live read answer 500.
 */
async function routeUsageStandIn(page) {
  const relay = { asked: [], readAt: { github: null, claude: null }, readNo: { github: 0, claude: 0 }, delayMs: 0, failLive: false };
  await page.route(/\/api\/usage(\?.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    const named = String(url.searchParams.get("providers") || "").split(",").filter(Boolean);
    const cacheOnly = url.searchParams.get("cached") === "1";
    const live = named.length ? named : (cacheOnly ? [] : ["github", "claude"]);
    relay.asked.push(live.length ? live.join(",") : "cached");
    if (relay.delayMs) await new Promise((resolve) => setTimeout(resolve, relay.delayMs));
    if (relay.failLive && live.length) {
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Provider did not answer" }) });
      return;
    }
    for (const id of live) {
      if (!(id in relay.readAt)) continue;
      relay.readAt[id] = new Date().toISOString();
      relay.readNo[id] = relay.asked.length;
    }
    const providers = [
      relay.readAt.github
        ? { ...COPILOT_CARD, meters: [{ ...COPILOT_CARD.meters[0], used: 1000 + relay.readNo.github }] }
        : { ...COPILOT_CARD, status: "error", message: tEn("planUsage.copilot.notReadYet"), meters: [] },
      relay.readAt.claude
        ? { ...CLAUDE_CARD, planName: `Live ${relay.readNo.claude}` }
        : { ...CLAUDE_CARD, status: "unavailable", meters: [] },
    ];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), providers, live, relayId: "relay-a", fetchedAt: { ...relay.readAt } }),
    });
  });
  return relay;
}

/**
 * A chat made as the web client makes one (bound to its session and its
 * provider from the start), the page signed in with nothing kept, and the
 * page's steps the tests share. Each page start costs seconds on a loaded
 * machine, so a test holds no more than two of them.
 */
async function openUsageChat(page, stamp) {
  const token = relayToken();
  const started = await startConversation({ text: `usage-cache-seed-${stamp}` });
  const conversationId = String(started.conversationId || "").trim();
  expect(conversationId).toBeTruthy();
  const responded = await completeTurn(started, { text: "usage cache reply", model: "gpt-5.4-mini", mode: "agent" });
  expect(responded.ok).toBeTruthy();
  // The page is ready when its start is over (<html data-app-start="done">),
  // not when the network is idle: the start's polls can keep it busy for
  // seconds on a loaded machine.
  const openPage = async () => {
    await waitForApp(page);
    await page.waitForFunction(() => typeof window.openConversation === "function" && typeof window.showUsage === "function");
    await page.evaluate(async (id) => { await window.openConversation(id); }, conversationId);
  };
  // Closing the modal takes its history entry out with a step back. A reload
  // sent before that step has landed races it and can be aborted.
  const closeUsage = async () => {
    await page.evaluate(() => window.closeSummaryModal());
    await page.waitForFunction(() => !history.state?.oarOverlay);
  };
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await openPage();
  await forgetKeptUsage(page);
  return { conversationId, openPage, closeUsage };
}

const deleteChat = (request, conversationId) => (conversationId
  ? request.delete(`/api/conversation/${conversationId}`, { headers: { Authorization: `Bearer ${relayToken()}` } }).catch(() => {})
  : null);

test("Check Usage opens from the kept cards and reads the open tab live only when it is older than five minutes", async ({ page, request }) => {
  const relay = await routeUsageStandIn(page);
  const { asked } = relay;
  const copilotPanel = page.locator('[data-usage-panel="github"]');
  const claudePanel = page.locator('[data-usage-panel="claude"]');
  const errorPage = page.locator("#summary-modal .summary-error");
  let conversationId = "";

  try {
    const chat = await openUsageChat(page, Date.now());
    ({ conversationId } = chat);
    const { openPage, closeUsage } = chat;

    // First open, nothing kept: the relay's cache is asked (it holds
    // nothing), then the session's provider is read live, alone.
    await page.evaluate(() => window.showUsage());
    await expect(page.locator("#summary-modal")).toHaveClass(/visible/);
    await expect(copilotPanel).toBeVisible();
    expect(asked).toEqual(["cached", "github"]);
    await expect(copilotPanel).toContainText("1002");
    await expect(copilotPanel.locator("[data-usage-age]")).toHaveText("read just now");
    await expect(copilotPanel).not.toHaveAttribute("data-stale", "");
    await expect(page.locator("#summary-modal-subtitle")).not.toContainText("updating");
    // The card nobody read says so.
    await expect(claudePanel.locator("[data-usage-age]")).toHaveText(tEn("usage.age.notRead"));
    await closeUsage();

    // Second open: the kept card and its age are on screen before the relay
    // answers, and nothing is read live (the card is under five minutes old).
    relay.delayMs = 1500;
    const opened = page.evaluate(() => window.showUsage());
    await expect(copilotPanel).toBeVisible({ timeout: 1000 });
    await expect(copilotPanel).toContainText("1002", { timeout: 1000 });
    await expect(copilotPanel.locator("[data-usage-age]")).toHaveText("read just now", { timeout: 1000 });
    // The header button is free again at once.
    await expect(page.locator("#usage-btn")).toBeEnabled({ timeout: 1000 });
    await opened;
    expect(asked).toEqual(["cached", "github", "cached"]);
    await expect(page.locator("#summary-modal [data-updating]")).toHaveCount(0);
    await expect(copilotPanel).toContainText("1002");
    await expect(errorPage).toHaveCount(0);
    relay.delayMs = 0;

    // Opened twice in a row: no error page, still nothing read live.
    await Promise.all([page.evaluate(() => window.showUsage()), page.evaluate(() => window.showUsage())]);
    await expect(copilotPanel).toBeVisible();
    await expect(errorPage).toHaveCount(0);
    expect(asked.slice(3).every((entry) => entry === "cached")).toBe(true);
    await closeUsage();

    // A reload keeps the cards: shown before the relay answers, with their age.
    await page.reload();
    await openPage();
    const before = asked.length;
    relay.delayMs = 1500;
    const afterReload = page.evaluate(() => window.showUsage());
    await expect(copilotPanel).toContainText("1002", { timeout: 1000 });
    await expect(copilotPanel.locator("[data-usage-age]")).toHaveText(/^read (just now|1 min ago)$/, { timeout: 1000 });
    await afterReload;
    expect(asked.slice(before)).toEqual(["cached"]);
  } finally {
    await deleteChat(request, conversationId);
  }
});

test("Check Usage reads a card older than five minutes live, then a tab never read, Refresh, and a failed live read", async ({ page, request }) => {
  const relay = await routeUsageStandIn(page);
  const { asked } = relay;
  const copilotPanel = page.locator('[data-usage-panel="github"]');
  const claudePanel = page.locator('[data-usage-panel="claude"]');
  const errorPage = page.locator("#summary-modal .summary-error");
  let conversationId = "";

  try {
    const chat = await openUsageChat(page, Date.now());
    ({ conversationId } = chat);
    const { openPage, closeUsage } = chat;
    // A card kept by a first open.
    await page.evaluate(() => window.showUsage());
    expect(asked).toEqual(["cached", "github"]);
    await expect(copilotPanel).toContainText("1002");
    await closeUsage();

    // The same card ten minutes old, for the page and for the relay: shown
    // muted with its age, and the open tab (it alone) is read live.
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    relay.readAt.github = tenMinutesAgo;
    await page.evaluate((at) => {
      const key = Object.keys(localStorage).find((name) => name.startsWith("oar.usage.report."));
      const entry = JSON.parse(localStorage.getItem(key));
      entry.report.fetchedAt.github = at;
      localStorage.setItem(key, JSON.stringify(entry));
    }, tenMinutesAgo);
    await page.reload();
    await openPage();
    let before = asked.length;
    relay.delayMs = 1500;
    const staleOpen = page.evaluate(() => window.showUsage());
    await expect(copilotPanel).toContainText("1002", { timeout: 1000 });
    await expect(copilotPanel).toHaveAttribute("data-stale", "", { timeout: 1000 });
    await expect(copilotPanel.locator("[data-usage-age]")).toHaveText("read 10 min ago");
    await expect(copilotPanel).toHaveAttribute("data-updating", "", { timeout: 4000 });
    await staleOpen;
    expect(asked.slice(before)).toEqual(["cached", "github"]);
    await expect(copilotPanel).not.toHaveAttribute("data-updating", "");
    // A live read that failed leaves the card muted, with its note: named here.
    await expect(copilotPanel.locator("[data-usage-read-note]")).toHaveCount(0);
    await expect(copilotPanel).not.toHaveAttribute("data-stale", "");
    await expect(copilotPanel.locator("[data-usage-age]")).toHaveText("read just now");
    await expect(copilotPanel).toContainText(String(1000 + asked.length));
    relay.delayMs = 0;

    // The Claude card was never read: showing its tab reads it live.
    await page.locator('[data-usage-tab="claude"]').click();
    await expect(claudePanel).toBeVisible();
    await expect.poll(() => asked.at(-1)).toBe("claude");
    await expect(claudePanel).toContainText(`Live ${asked.length}`);
    await expect(claudePanel.locator("[data-usage-age]")).toHaveText("read just now");
    // Back and forth within five minutes: no new request.
    await page.locator('[data-usage-tab="github"]').click();
    await page.locator('[data-usage-tab="claude"]').click();
    before = asked.length;
    await page.waitForTimeout(300);
    expect(asked.length).toBe(before);

    // Refresh: the open tab only, although its card is fresh.
    await page.locator("#summary-modal-refresh").click();
    await expect.poll(() => asked.length).toBe(before + 1);
    expect(asked.at(-1)).toBe("claude");
    await expect(claudePanel).toContainText(`Live ${before + 1}`);
    await expect(claudePanel).toBeVisible();
    await expect(copilotPanel).toBeHidden();

    // A live read that fails: the card stays, with a note; no error page.
    relay.failLive = true;
    await page.locator("#summary-modal-refresh").click();
    await expect.poll(() => asked.length).toBe(before + 2);
    const note = claudePanel.locator("[data-usage-read-note]");
    await expect(note).toHaveText(/^live read failed \d\d:\d\d, showing data from just now · Refresh to retry$/);
    await expect(claudePanel).toContainText(`Live ${before + 1}`);
    await expect(errorPage).toHaveCount(0);
    await expect(copilotPanel.locator("[data-usage-read-note]")).toHaveCount(0);
    // Refresh retries, and a good answer takes the note away.
    relay.failLive = false;
    await page.locator("#summary-modal-refresh").click();
    await expect.poll(() => asked.length).toBe(before + 3);
    await expect(claudePanel).toContainText(`Live ${before + 3}`);
    await expect(note).toHaveCount(0);
  } finally {
    await deleteChat(request, conversationId);
  }
});

/**
 * The Claude API card: this month's estimated spend on the key, in the
 * relay's time zone, with the monthly cap as a bar; tokens without a price
 * read "estimate incomplete", never $0; at the cap a switch to the key and a
 * new Claude API chat are refused.
 *
 * Its own relay, in a zone far from UTC (UTC+14), so a UTC date would put
 * the turns on the wrong day: the key, the cap and the booked days are
 * written into its database, as the settings tab and the booking leave them,
 * and no request leaves the host (the key is never used: no turn runs).
 */
const CLAUDE_API_ZONE = "Pacific/Kiritimati";
// Invented; not shaped like a Console key.
const CLAUDE_API_TEST_KEY = "test-claude-api-key-0000000000";

function localDayIn(timeZone, at = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

function previousMonthDay(day) {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  return month === 1 ? `${year - 1}-12-15` : `${year}-${String(month - 1).padStart(2, "0")}-15`;
}

test.describe("Claude API usage card", () => {
  let relay = null;
  const subscriptionChat = `claude-api-usage-sub-${Date.now()}`;
  const keyChat = `claude-api-usage-key-${Date.now()}`;
  const headers = () => ({ Authorization: `Bearer ${relay.token}` });
  const withDb = (fn) => {
    const db = new DatabaseSync(path.join(relay.dataDir, "oar.db"));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const setCap = (value) => withDb((db) => {
    db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('claude_api_monthly_cap_usd', ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(String(value), new Date().toISOString());
  });

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID(), overrides: { TZ: CLAUDE_API_ZONE } });
    const today = localDayIn(CLAUDE_API_ZONE);
    const now = new Date().toISOString();
    withDb((db) => {
      const setting = db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
      setting.run("claude_api_key", CLAUDE_API_TEST_KEY, now);
      setting.run("claude_api_enabled", "true", now);
      setting.run("claude_api_monthly_cap_usd", "1", now);
      const day = db.prepare(`
        INSERT INTO claude_api_usage_totals (day, model, hit_tokens, miss_tokens, output_tokens, cost_usd, unknown_cost_tokens, turn_count, first_seen_at, last_seen_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `);
      day.run(today, "claude-sonnet-5-5", 900_000, 100_000, 20_000, 0.75, 0, now, now, now);
      day.run(today, "claude-new-model", 0, 400, 40, 0, 440, now, now, now);
      // Last month's spend is no part of this month's cap.
      day.run(previousMonthDay(today), "claude-sonnet-5-5", 0, 1_000_000, 0, 9, 0, now, now, now);
      const conversation = db.prepare(`INSERT INTO conversations (id, title, archived, status, created_at, updated_at) VALUES (?, ?, 0, 'active', ?, ?)`);
      const runtime = db.prepare(`
        INSERT INTO runtime_sessions (id, conversation_id, runtime_key, provider_type, provider_model, created_at, last_used_at)
        VALUES (?, ?, ?, ?, 'claude-sonnet-5-5', ?, ?)
      `);
      conversation.run(subscriptionChat, "Claude subscription chat", now, now);
      runtime.run(`rs-${subscriptionChat}`, subscriptionChat, `rs-${subscriptionChat}`, "claude", now, now);
      conversation.run(keyChat, "Claude API chat", now, now);
      runtime.run(`rs-${keyChat}`, keyChat, `rs-${keyChat}`, "claude-api", now, now);
    });
  });

  test.afterAll(async () => {
    if (relay) await relay.stop();
    relay = null;
  });

  test("the card shows today and this month in relay time, the cap bar, and what has no price", async ({ page, request }, testInfo) => {
    setCap(1);
    const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=claude-api`, { headers: headers() })).json();
    expect(usage.live).toEqual(["claude-api"]);
    const card = usage.providers.find((entry) => entry.provider === "claude-api");
    expect(card).toBeTruthy();
    expect(card.label).toBe("Claude API");
    const notes = Object.fromEntries(card.notes.map((note) => [note.id, note]));
    expect(notes["claude-api-spend-today"].value).toBe("$0.75 (estimate incomplete)");
    expect(notes["claude-api-spend-month"].value).toBe("$0.75 (estimate incomplete)");
    expect(notes["claude-api-spend-month"].text).toMatch(/440 tokens had no known price/);
    expect(notes["claude-api-estimate"].text).toContain(CLAUDE_API_ZONE);
    const meter = card.meters.find((entry) => entry.id === "claude-api-monthly-cap");
    expect(meter).toMatchObject({ unit: "usd", used: 0.75, allowance: 1, remaining: 0.25, estimated: true });
    // The cap starts over at the zone's own midnight on the 1st.
    expect(meter.resetAt).toMatch(/T10:00:00\.000Z$/);
    expect(card.links.map((link) => link.url)).toContain("https://platform.claude.com/settings/billing");
    expect(JSON.stringify(card)).not.toMatch(/\d+ turns?\b/);

    // Opened from a chat on the key, Check Usage lands on the Claude API tab.
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await expect.poll(() => page.evaluate(async () => (await fetch("/api/status", { headers: { "X-OAR-Session-Proof": localStorage.getItem("oar_session_proof") || "" } })).status), { timeout: 30_000 }).toBe(200);
    await page.waitForFunction(() => typeof window.openConversation === "function" && typeof window.showUsage === "function");
    await forgetKeptUsage(page);
    await page.evaluate(async (id) => { await window.openConversation(id); }, keyChat);
    await page.evaluate(() => window.showUsage());
    const panel = page.locator('[data-usage-panel="claude-api"]');
    await expect(panel).toBeVisible();
    await expect(page.locator('[data-usage-tab="claude-api"]')).toHaveText("Claude API");
    await expect(panel.locator('[data-meter-id="claude-api-monthly-cap"]')).toBeVisible();
    await expect(panel).toContainText("estimate incomplete");
    await expect(panel).toContainText(tEn("planUsage.claudeApi.noPriceKnown"));
    await expect(panel).not.toContainText("$9.");

    // For the rendered check: phone widths, both themes. The screenshots go
    // to the test's output folder, or to OAR_E2E_SCREENSHOT_DIR when set.
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    for (const viewport of [{ name: "phone-390", width: 390, height: 844 }, { name: "phone-320", width: 320, height: 640 }]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => {
          if (value === "light") document.documentElement.setAttribute("data-theme", "light");
          else document.documentElement.removeAttribute("data-theme");
        }, theme);
        const overflow = await panel.evaluate((node) => node.scrollWidth - node.clientWidth);
        expect(overflow, `${viewport.name} ${theme}: the card is wider than its box`).toBeLessThanOrEqual(0);
        await page.screenshot({ path: path.join(shotDir, `claude-api-card-${viewport.name}-${theme}.png`) });
      }
    }
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
  });

  test("at the cap: the card says so, a switch to the key and a new Claude API chat are refused", async ({ page, request }, testInfo) => {
    setCap(0.5);
    const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=claude-api`, { headers: headers() })).json();
    const card = usage.providers.find((entry) => entry.provider === "claude-api");
    expect(card.message).toMatch(/reached the cap: new Claude API turns, agents' new Claude API sessions and switches to the API key are refused/);
    expect(card.meters.find((entry) => entry.id === "claude-api-monthly-cap").utilization).toBe(100);

    const switched = await request.post(`${relay.baseUrl}/api/conversation/${subscriptionChat}/billing`, {
      headers: headers(),
      data: { to: "claude-api" },
    });
    expect(switched.status()).toBe(409);
    const switchBody = await switched.json();
    expect(switchBody.code).toBe("CLAUDE_API_CAP_REACHED");
    expect(switchBody.error).toMatch(/\$0\.75, has reached the monthly cap of \$0\.50/);

    // A new chat names its model: one Claude API offers here.
    const claudeApi = await (await request.get(`${relay.baseUrl}/api/settings/claude-api`, { headers: headers() })).json();
    const created = await request.post(`${relay.baseUrl}/api/conversation/bootstrap`, {
      headers: headers(),
      data: { providerType: "claude-api", model: claudeApi.models[0], title: "over the cap" },
    });
    expect(created.status()).toBe(409);
    expect((await created.json()).code).toBe("CLAUDE_API_CAP_REACHED");

    // The page shows the reached cap.
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await expect.poll(() => page.evaluate(async () => (await fetch("/api/status", { headers: { "X-OAR-Session-Proof": localStorage.getItem("oar_session_proof") || "" } })).status), { timeout: 30_000 }).toBe(200);
    await page.waitForFunction(() => typeof window.openConversation === "function" && typeof window.showUsage === "function");
    await forgetKeptUsage(page);
    await page.evaluate(async (id) => { await window.openConversation(id); }, keyChat);
    await page.evaluate(() => window.showUsage());
    const panel = page.locator('[data-usage-panel="claude-api"]');
    await expect(panel).toContainText("reached the cap");
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    for (const viewport of [{ name: "phone-390", width: 390, height: 844 }, { name: "phone-320", width: 320, height: 640 }]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => {
          if (value === "light") document.documentElement.setAttribute("data-theme", "light");
          else document.documentElement.removeAttribute("data-theme");
        }, theme);
        await page.screenshot({ path: path.join(shotDir, `claude-api-card-at-cap-${viewport.name}-${theme}.png`) });
      }
    }
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
  });

  // The token booking: the card's own tokens-by-model section is
  // replaced by the Tokens sections every tab gets, cache writes apart, and
  // the days copied at the upgrade say their input includes cache writes.
  // A chat on the user's own OpenAI key books under the Copilot tab, as a
  // group of its own. Counts are made up; no turn runs.
  test("the Tokens sections: periods and models with cache writes apart, the copied days' note, an own key's group", async ({ page, request }) => {
    const byokChat = `token-usage-byok-${Date.now()}`;
    const today = localDayIn(CLAUDE_API_ZONE);
    withDb((db) => {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO token_usage_days (day, provider, billing, model, source, input_tokens, output_tokens, cache_read_tokens, cost_usd, turn_count, first_seen_at, last_seen_at, updated_at)
        VALUES (?, 'claude-api', '', 'claude-sonnet-5-5', 'backfill', 100000, 20000, 900000, 0.75, 1, ?, ?, ?)
      `).run(previousMonthDay(today), now, now, now);
      db.prepare(`INSERT INTO conversations (id, title, archived, status, created_at, updated_at) VALUES (?, ?, 0, 'active', ?, ?)`).run(byokChat, "Own key chat", now, now);
      db.prepare(`
        INSERT INTO runtime_sessions (id, conversation_id, runtime_key, provider_type, provider_model, created_at, last_used_at)
        VALUES (?, ?, ?, 'openai', 'gpt-5.4-mini', ?, ?)
      `).run(`rs-${byokChat}`, byokChat, `rs-${byokChat}`, now, now);
    });
    const post = async (data) => {
      const answer = await request.post(`${relay.baseUrl}/api/turn-token-usage`, { headers: headers(), data });
      expect(answer.status(), JSON.stringify(await answer.json())).toBe(200);
      return answer.json();
    };
    const booked = await post({
      conversationId: keyChat,
      turnId: `turn-${Date.now()}`,
      runId: "run-1",
      models: [{ model: "claude-sonnet-5-5", inputTokens: 1_200, outputTokens: 300, cacheWriteTokens: 4_000, cacheReadTokens: 45_000, costUsd: 0.05, costSource: "claude-code" }],
    });
    expect(booked.provider).toBe("claude-api");
    const own = await post({
      conversationId: byokChat,
      turnId: `turn-byok-${Date.now()}`,
      runId: "run-1",
      models: [{ model: "gpt-5.4-mini", inputTokens: 800, outputTokens: 90, cacheReadTokens: 2_000 }],
    });
    expect(own).toMatchObject({ provider: "github", billing: "byok-openai" });

    const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=claude-api`, { headers: headers() })).json();
    const card = usage.providers.find((entry) => entry.provider === "claude-api");
    const ids = card.details.map((section) => section.id);
    expect(ids).not.toContain("claude-api-tokens-by-model");
    expect(ids).toEqual(expect.arrayContaining(["claude-api-token-usage", "claude-api-token-usage-by-model"]));
    const tokens = card.details.find((section) => section.id === "claude-api-token-usage");
    expect(tokens.rows.map((row) => row.label)).toEqual(["Today", "This month", "All time"]); // i18n-ignore: the relay's own usage rows
    expect(tokens.rows[0].value).toBe("in 1.2k · out 300 · cache w 4k · cache r 45k");
    expect(tokens.rows[2].value).toBe("in 101.2k · out 20.3k · cache w 4k · cache r 945k");
    expect(tokens.note).toMatch(/input includes cache writes\./);
    // Named as the tab's spend rows name it, not by the raw id.
    const byModel = card.details.find((section) => section.id === "claude-api-token-usage-by-model");
    expect(byModel.rows.map((row) => row.label)).toEqual(["Claude Sonnet 5.5"]);
    const copilot = usage.providers.find((entry) => entry.provider === "github");
    const byok = copilot.details.find((section) => section.id === "github-token-usage-byok-openai");
    expect(byok.label).toBe("Tokens — own OpenAI key");
    expect(byok.rows[0].value).toBe("in 800 · out 90 · cache w — · cache r 2k");
    expect(byok.note).toMatch(/OpenAI does not report cache writes\./);

    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await expect.poll(() => page.evaluate(async () => (await fetch("/api/status", { headers: { "X-OAR-Session-Proof": localStorage.getItem("oar_session_proof") || "" } })).status), { timeout: 30_000 }).toBe(200);
    await page.waitForFunction(() => typeof window.openConversation === "function" && typeof window.showUsage === "function");
    await forgetKeptUsage(page);
    await page.evaluate(async (id) => { await window.openConversation(id); }, keyChat);
    await page.evaluate(() => window.showUsage());
    const panel = page.locator('[data-usage-panel="claude-api"]');
    await expect(panel.locator('[data-section-id="claude-api-token-usage"]')).toBeVisible();
    await expect(panel.locator('[data-section-id="claude-api-token-usage"] summary')).toHaveText("Tokens");
    await expect(panel.locator('[data-section-id="claude-api-tokens-by-model"]')).toHaveCount(0);
  });

  // The Claude tab's Tokens sections open expanded, and a dated and an
  // undated id of one model are one row with the ids in its title. Counts
  // are made up; no turn runs. Frames for the rendered check: 1280 and 390
  // px, both themes, and the merged row's tooltip.
  test("the Claude tab's Tokens sections open expanded; ids with one name are one row, the ids in its tooltip", async ({ page, request }, testInfo) => {
    const answer = await request.post(`${relay.baseUrl}/api/turn-token-usage`, {
      headers: headers(),
      data: {
        conversationId: subscriptionChat,
        turnId: `turn-claude-${Date.now()}`,
        runId: "run-1",
        models: [
          { model: "claude-opus-5-5", inputTokens: 12_400, outputTokens: 3_100, cacheWriteTokens: 18_000, cacheReadTokens: 410_000 },
          { model: "claude-opus-5-5-20260601", inputTokens: 2_600, outputTokens: 900, cacheWriteTokens: 2_000, cacheReadTokens: 90_000 },
          { model: "claude-haiku-4-5", inputTokens: 800, outputTokens: 120, cacheWriteTokens: 0, cacheReadTokens: 6_000 },
        ],
      },
    });
    expect(answer.status(), JSON.stringify(await answer.json())).toBe(200);
    const usage = await (await request.get(`${relay.baseUrl}/api/usage?providers=claude`, { headers: headers() })).json();
    const card = usage.providers.find((entry) => entry.provider === "claude");
    const byModel = card.details.find((section) => section.id === "claude-token-usage-by-model");
    expect(byModel.open).toBe(true);
    expect(card.details.find((section) => section.id === "claude-token-usage").open).toBe(true);
    expect(byModel.rows.map((row) => [row.label, row.value, row.title || null])).toEqual([
      ["Claude Haiku 4.5", "in 800 · out 120 · cache w 0 · cache r 6k", null],
      ["Claude Opus 5.5", "in 15k · out 4k · cache w 20k · cache r 500k", "Model ids: claude-opus-5-5, claude-opus-5-5-20260601"],
    ]);

    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await expect.poll(() => page.evaluate(async () => (await fetch("/api/status", { headers: { "X-OAR-Session-Proof": localStorage.getItem("oar_session_proof") || "" } })).status), { timeout: 30_000 }).toBe(200);
    await page.waitForFunction(() => typeof window.openConversation === "function" && typeof window.showUsage === "function");
    await forgetKeptUsage(page);
    await page.evaluate(async (id) => { await window.openConversation(id); }, subscriptionChat);
    await page.evaluate(() => window.showUsage());
    const panel = page.locator('[data-usage-panel="claude"]');
    await expect(panel).toBeVisible();
    const tokens = panel.locator('[data-section-id="claude-token-usage"]');
    const models = panel.locator('[data-section-id="claude-token-usage-by-model"]');
    // Open without a click.
    await expect(tokens).toHaveAttribute("open", "");
    await expect(models).toHaveAttribute("open", "");
    await expect(tokens.locator("table")).toBeVisible();
    const merged = models.locator("tr", { hasText: "Claude Opus 5.5" });
    await expect(merged).toHaveAttribute("title", "Model ids: claude-opus-5-5, claude-opus-5-5-20260601");
    await expect(models.locator("tr")).toHaveCount(2);

    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    // The chat header names the test relay's working folder, a path of the
    // host running the suite: hidden in every frame (a mask would paint over
    // the modal too).
    await page.addStyleTag({ content: "#chat-title-cwd { visibility: hidden !important; }" });
    const shot = (name) => page.screenshot({ path: path.join(shotDir, name) });
    const setTheme = (theme) => page.evaluate((value) => {
      if (value === "light") document.documentElement.setAttribute("data-theme", "light");
      else document.documentElement.removeAttribute("data-theme");
    }, theme);
    for (const viewport of [{ name: "1280", width: 1280, height: 900 }, { name: "phone-390", width: 390, height: 844 }]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["dark", "light"]) {
        await setTheme(theme);
        const overflow = await panel.evaluate((node) => node.scrollWidth - node.clientWidth);
        expect(overflow, `${viewport.name} ${theme}: the card is wider than its box`).toBeLessThanOrEqual(0);
        await tokens.scrollIntoViewIfNeeded();
        await shot(`claude-tokens-${viewport.name}-${theme}.png`);
      }
    }

    // The tooltip: a headless screenshot never shows the browser's own, so
    // the frame draws a stand-in from the row's title where the pointer is.
    await page.setViewportSize({ width: 1280, height: 900 });
    await setTheme("dark");
    // Back from the phone width the sidebar (a drawer there) slides back in:
    // a frame taken during that shows it shifted and clipped. Wait until
    // nothing moves, and nothing is scrolled sideways.
    await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
    await page.evaluate(() => window.scrollTo(0, window.scrollY));
    expect(await page.locator("#sidebar").evaluate((node) => Math.round(node.getBoundingClientRect().left))).toBe(0);
    await merged.scrollIntoViewIfNeeded();
    await merged.hover();
    const box = await merged.locator("td").first().boundingBox();
    await page.evaluate(({ x, y, text }) => {
      const tip = document.createElement("div");
      tip.id = "e2e-tooltip-stand-in";
      tip.textContent = text;
      Object.assign(tip.style, {
        position: "fixed", left: `${x}px`, top: `${y}px`, zIndex: "2147483647", padding: "3px 7px",
        background: "#f7f7f7", color: "#111", border: "1px solid #767676", font: "12px system-ui, sans-serif",
        boxShadow: "1px 2px 4px rgba(0,0,0,.35)", whiteSpace: "nowrap", pointerEvents: "none",
      });
      document.body.appendChild(tip);
    }, { x: box.x + 24, y: box.y + box.height + 4, text: await merged.getAttribute("title") });
    await shot("claude-tokens-merged-row-tooltip-1280-dark.png");
    await page.evaluate(() => document.getElementById("e2e-tooltip-stand-in")?.remove());
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
  });
});

/**
 * The charts every tab but DeepSeek's gets from the token booking: a daily
 * chart and a split by model, each for 7, 30 and 90 relay-local days, and a
 * picker that shows one window on every tab, remembered in the browser.
 *
 * Its own relay (Europe/Berlin), with day rows written into its database as
 * the booking leaves them, spread over the 90 days: Claude (two models, one
 * dated id), the Claude API (a day copied at the upgrade), Copilot (five
 * models on the plan, and an own OpenAI key), Grok (only 8-30 days back, one
 * day without a cost), OpenAI images, and Cursor with rows 90 days back and
 * more only (no charts). The page's usage reads go to the relay with
 * `providers=cursor`, and the answer says every tab is fresh, so the page
 * does not ask again. Nothing leaves the host because the harness's HOME
 * holds no provider credentials. Counts and costs are made up; no turn runs.
 */
const CHARTS_ZONE = "Europe/Berlin";
const CHARTS_TEST_KEY = "test-claude-api-key-1111111111";
const shiftDay = (day, count) => new Date(Date.parse(`${day}T00:00:00.000Z`) + count * 86_400_000).toISOString().slice(0, 10);
const shortDay = (day) => new Date(`${day}T00:00:00.000Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const TABS_WITH_CHARTS = ["github", "claude", "claude-api", "grok", "openai"];

test.describe("Usage charts on every tab", () => {
  let relay = null;
  let today = "";
  const headers = () => ({ Authorization: `Bearer ${relay.token}` });
  const day = (back) => shiftDay(today, -back);

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID(), overrides: { TZ: CHARTS_ZONE } });
    today = localDayIn(CHARTS_ZONE);
    const now = new Date().toISOString();
    const db = new DatabaseSync(path.join(relay.dataDir, "oar.db"));
    try {
      const setting = db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
      setting.run("claude_api_key", CHARTS_TEST_KEY, now);
      setting.run("claude_api_enabled", "true", now);
      setting.run("claude_api_monthly_cap_usd", "10", now);
      setting.run("grok_enabled", "true", now);
      const insert = db.prepare(`
        INSERT INTO token_usage_days (day, provider, billing, model, source, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_usd, unknown_cost_tokens, turn_count, first_seen_at, last_seen_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)
      `);
      const row = (back, provider, billing, model, [input, output, cacheWrite, cacheRead], cost, source = "turns") => insert.run(
        day(back), provider, billing, model, source, input, output, cacheWrite, cacheRead, cost, now, now, now,
      );
      row(0, "claude", "", "claude-opus-5-5", [1000, 200, 3000, 40000], 0.42);
      row(3, "claude", "", "claude-haiku-4-5", [500, 50, 0, 2000], 0.01);
      row(12, "claude", "", "claude-opus-5-5-20260601", [2000, 400, 1000, 9000], 0.9);
      row(45, "claude", "", "claude-opus-5-5", [100, 10, 0, 0], 2);
      row(90, "claude", "", "claude-opus-5-5", [100, 10, 0, 0], 5);
      row(0, "claude-api", "", "claude-sonnet-5-5", [1200, 300, 4000, 45000], 0.05);
      row(20, "claude-api", "", "claude-sonnet-5-5", [100000, 20000, null, 900000], 0.75, "backfill");
      row(50, "claude-api", "", "claude-opus-5-5", [100, 10, 0, 0], 0.3);
      // The cap meter's own table holds today's turn too: chart and meter agree.
      db.prepare(`
        INSERT INTO claude_api_usage_totals (day, model, hit_tokens, miss_tokens, output_tokens, cost_usd, unknown_cost_tokens, turn_count, first_seen_at, last_seen_at, updated_at)
        VALUES (?, 'claude-sonnet-5-5', 45000, 5200, 300, 0.05, 0, 1, ?, ?, ?)
      `).run(today, now, now, now);
      for (const [model, tokens] of [
        ["gpt-5.5", [1000, 100, null, 5000]],
        ["gpt-5.4-mini", [500, 40, null, 1000]],
        ["claude-sonnet-5-5", [300, 30, null, 0]],
        ["gemini-3-pro", [200, 20, null, 0]],
        ["grok-code-fast", [100, 10, null, 0]],
      ]) row(1, "github", "", model, tokens, null);
      row(10, "github", "", "gpt-5.5", [2000, 200, null, 8000], null);
      row(40, "github", "", "claude-sonnet-5-5", [9000, 900, null, 0], null);
      row(2, "github", "byok-openai", "gpt-5.4-mini", [800, 90, null, 2000], null);
      row(25, "github", "byok-openai", "gpt-5.4-mini", [400, 40, null, 0], null);
      row(9, "grok", "", "grok-4.3", [900, 100, null, 3000], 0.2);
      row(20, "grok", "", "grok-4.3", [4000, 600, null, 0], null);
      row(0, "openai", "image", "gpt-image-2", [null, null, null, null], 0.04);
      row(35, "openai", "image", "gpt-image-2", [null, null, null, null], 0.17);
      row(90, "cursor", "", "composer-2", [100, 10, 0, 0], null);
      row(120, "cursor", "", "composer-2", [100, 10, 0, 0], null);
    } finally {
      db.close();
    }
  });

  test.afterAll(async () => {
    if (relay) await relay.stop();
    relay = null;
  });

  const readReport = async (request) => (await request.get(`${relay.baseUrl}/api/usage?providers=cursor`, { headers: headers() })).json();

  // The page's reads: answered by the relay (asked for Cursor, which is off),
  // said to be fresh for whatever the page asked; the harness's HOME holds
  // no provider credentials, so no read leaves the host.
  async function openModal(page, { reload = false, extraCards = [] } = {}) {
    await page.route(/\/api\/usage(\?.*)?$/, async (route) => {
      const url = new URL(route.request().url());
      const asked = String(url.searchParams.get("providers") || "all");
      url.searchParams.set("providers", "cursor");
      const response = await route.fetch({ url: url.toString() });
      const body = await response.json();
      // A made-up card is added; for a tab the relay has, its figures are.
      for (const extra of extraCards) {
        const card = body.providers.find((entry) => entry.provider === extra.provider);
        if (!card) body.providers.push(extra);
        else for (const part of ["meters", "notes", "details"]) card[part] = [...(card[part] || []), ...extra[part]];
      }
      const ids = body.providers.map((card) => card.provider);
      body.live = asked === "all" ? ids : asked.split(",");
      body.fetchedAt = Object.fromEntries(ids.map((id) => [id, new Date().toISOString()]));
      await route.fulfill({ response, json: body });
    });
    if (reload) await page.reload();
    else await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await expect.poll(() => page.evaluate(async () => (await fetch("/api/status", { headers: { "X-OAR-Session-Proof": localStorage.getItem("oar_session_proof") || "" } })).status), { timeout: 30_000 }).toBe(200);
    await page.waitForFunction(() => typeof window.showUsage === "function");
    await forgetKeptUsage(page);
    await page.evaluate(() => window.showUsage());
    await expect(page.locator("#summary-modal")).toHaveClass(/visible/);
  }
  const tabPanel = async (page, provider) => {
    await page.locator(`[data-usage-tab="${provider}"]`).click();
    const panel = page.locator(`[data-usage-panel="${provider}"]`);
    await expect(panel).toBeVisible();
    return panel;
  };
  // The daily chart on show in a panel (the first of its billing groups).
  const shownDaily = (panel) => panel.locator(".plan-usage-chart-kind-columns:not([hidden])").first();

  test("the report: per tab the charts of 7, 30 and 90 days, the same series in each, and their notes", async ({ request }) => {
    const report = await readReport(request);
    const cards = Object.fromEntries(report.providers.map((card) => [card.provider, card]));
    const expected = {
      claude: ["claude-daily-spend", "claude-spend-shares", "usd"],
      "claude-api": ["claude-api-daily-spend", "claude-api-spend-shares", "usd"],
      github: ["github-daily-tokens", "github-token-shares", "tokens"],
      grok: ["grok-daily-spend", "grok-spend-shares", "usd"],
      openai: ["openai-daily-spend-image", "openai-spend-shares-image", "usd"],
    };
    for (const [provider, [daily, split, unit]] of Object.entries(expected)) {
      const charts = Object.fromEntries(cards[provider].charts.map((chart) => [chart.id, chart]));
      // Grok has nothing in the last 7 days: no charts for them.
      const windows = provider === "grok" ? [30, 90] : [7, 30, 90];
      for (const days of windows) {
        expect(charts[`${daily}-${days}d`], `${provider} ${days}`).toMatchObject({ kind: "columns", unit, windowDays: days });
        expect(charts[`${daily}-${days}d`].items.length).toBe(days);
        expect(charts[`${split}-${days}d`], `${provider} ${days}`).toMatchObject({ kind: "share", unit, windowDays: days });
        expect(charts[`${daily}-${days}d`].series).toEqual(charts[`${daily}-${windows[0]}d`].series);
      }
      expect(Boolean(charts[`${daily}-7d`]), provider).toBe(provider !== "grok");
    }
    const claude = Object.fromEntries(cards.claude.charts.map((chart) => [chart.id, chart]));
    expect(claude["claude-daily-spend-30d"].label).toBe("Daily use at API prices, last 30 days");
    expect(claude["claude-daily-spend-30d"].note).toMatch(/^Claude Code's figure at API prices; the subscription is billed flat, this is not charged\./);
    // The dated and the undated Opus id are one series, by Claude's names.
    expect(claude["claude-daily-spend-90d"].series.map((entry) => entry.label)).toEqual(["Claude Opus 5.5", "Claude Haiku 4.5"]);
    const grok = Object.fromEntries(cards.grok.charts.map((chart) => [chart.id, chart]));
    expect(grok["grok-daily-spend-30d"].note).toBe(`The cost Grok's agent reports per turn. Counting since ${shortDay(day(20))}. 4.6k tokens without a price are not in the chart.`);
    // Five models on the plan: all of them, largest of the 90 days first.
    const github = Object.fromEntries(cards.github.charts.map((chart) => [chart.id, chart]));
    expect(github["github-daily-tokens-30d"].series.map((entry) => entry.label)).toEqual(["gpt-5.5", "claude-sonnet-5-5", "gpt-5.4-mini", "gemini-3-pro", "grok-code-fast"]);
    expect(github["github-daily-tokens-byok-openai-30d"].label).toBe("Daily tokens, last 30 days — own OpenAI key");
    // The split is one line cut into the same series, so in the same colours.
    expect(github["github-token-shares-30d"]).toMatchObject({ kind: "share", series: github["github-daily-tokens-30d"].series });
    // The Claude API: today's column is what the cap meter counts.
    const api = Object.fromEntries(cards["claude-api"].charts.map((chart) => [chart.id, chart]));
    const todayTotal = Object.values(api["claude-api-daily-spend-7d"].items.at(-1).values).reduce((sum, value) => sum + value, 0);
    expect(todayTotal).toBeCloseTo(0.05, 6);
    expect(cards["claude-api"].meters.find((meter) => meter.id === "claude-api-monthly-cap").used).toBeCloseTo(todayTotal, 6);
    // Cursor's rows are all 90 days back or more: no charts, its Tokens sections stay.
    expect(cards.cursor.charts).toEqual([]);
    expect(cards.cursor.details.map((section) => section.id)).toContain("cursor-token-usage");
    // DeepSeek is off: no card.
    expect(cards.deepseek).toBeUndefined();
  });

  test("the modal: the picker at 30 days, the 30-day charts shown, their columns, tables and splits", async ({ page }) => {
    await openModal(page);
    const seeded = { github: [1, 10], claude: [0, 3, 12], "claude-api": [0, 20], grok: [9], openai: [0] };
    for (const provider of TABS_WITH_CHARTS) {
      const panel = await tabPanel(page, provider);
      await expect(panel.locator('.plan-usage-chart-window input[value="30"]').first()).toBeChecked();
      for (const figure of await panel.locator(".plan-usage-chart").all()) {
        const windowDays = await figure.getAttribute("data-window");
        // A money chart's token twin waits for the Cost / Tokens switch.
        const unit = await figure.getAttribute("data-unit");
        if (windowDays === "30" && unit !== "tokens") await expect(figure, provider).toBeVisible();
        else await expect(figure, provider).toBeHidden();
      }
      const daily = shownDaily(panel);
      await expect(daily.locator(".plan-usage-chart-col")).toHaveCount(30);
      const filled = await daily.locator(".plan-usage-chart-col:not(.plan-usage-chart-col-empty)").evaluateAll((nodes) => nodes.map((node) => node.dataset.item));
      expect(filled, provider).toEqual(seeded[provider].map((back) => day(back)).sort());
      await expect(daily.locator(".plan-usage-chart-table tbody tr")).toHaveCount(seeded[provider].length);
    }
    const claude = await tabPanel(page, "claude");
    await expect(claude.locator(`.plan-usage-chart-col[data-item="${today}"]`).first()).toHaveAttribute("aria-label", `${shortDay(today)}: $0.42 (Claude Opus 5.5 $0.42 (100%))`);
    await expect(shownDaily(claude).locator(".plan-usage-chart-legend li")).toHaveCount(2);
    const claudeSplit = claude.locator('[data-chart-id="claude-spend-shares-30d"]');
    await expect(claudeSplit.locator(".plan-usage-chart-strip .plan-usage-chart-seg")).toHaveCount(2);
    await expect(claudeSplit.locator(".plan-usage-chart-share-value")).toHaveText(["$1.32", "$0.01"]);
    const github = await tabPanel(page, "github");
    await expect(github.locator(`.plan-usage-chart-col[data-item="${day(1)}"]`).first()).toHaveAttribute(
      "aria-label",
      `${shortDay(day(1))}: 8.3k tokens (gpt-5.5 6.1k tokens (73%), claude-sonnet-5-5 330 tokens (4%), gpt-5.4-mini 1.5k tokens (19%), gemini-3-pro 220 tokens (3%), grok-code-fast 110 tokens (1%))`,
    );
    // The legend gives each model's total in the window; the peak day and the total sit above the plot.
    await expect(shownDaily(github).locator(".plan-usage-chart-legend li")).toHaveText([/^gpt-5\.5\s*16\.3k tokens$/, /^claude-sonnet-5-5\s*330 tokens$/, /^gpt-5\.4-mini\s*1\.5k tokens$/, /^gemini-3-pro\s*220 tokens$/, /^grok-code-fast\s*110 tokens$/]);
    await expect(shownDaily(github).locator(".plan-usage-chart-scale")).toHaveText(new RegExp(`^Peak 10\\.2k tokens · ${shortDay(day(10))}\\s*Total 18\\.5k tokens$`));
    // Two pairs: the plan's, then the own key's.
    const shown = github.locator(".plan-usage-chart:not([hidden]) .plan-usage-chart-label");
    await expect(shown).toHaveText([
      "Daily tokens, last 30 days", "Where the tokens go, last 30 days",
      "Daily tokens, last 30 days — own OpenAI key", "Where the tokens go, last 30 days — own OpenAI key",
    ]);
  });

  test("the picker: by keyboard, on every tab, through a refresh, a reopen and a reload; an empty window says so", async ({ page }) => {
    await openModal(page);
    let claude = await tabPanel(page, "claude");
    const radio = (panel, days) => panel.locator(`.plan-usage-chart-window input[value="${days}"]`).first();
    await radio(claude, 30).focus();
    await page.keyboard.press("ArrowLeft");
    await expect(radio(claude, 7)).toBeChecked();
    await expect(radio(claude, 7)).toBeFocused();
    await expect(shownDaily(claude).locator(".plan-usage-chart-col")).toHaveCount(7);
    await expect(claude.locator('[data-chart-id="claude-spend-shares-7d"] .plan-usage-chart-share-value')).toHaveText(["$0.42", "$0.01"]);
    expect(await page.evaluate(() => localStorage.getItem("oar.usage.chartWindow.v1"))).toBe("7");
    // Another tab shows 7 days too; Grok has none and says so, picker kept.
    const github = await tabPanel(page, "github");
    await expect(radio(github, 7)).toBeChecked();
    await expect(shownDaily(github).locator(".plan-usage-chart-col")).toHaveCount(7);
    const grok = await tabPanel(page, "grok");
    await expect(grok.locator(".plan-usage-chart-empty:not([hidden])")).toHaveText("Nothing to chart in the last 7 days.");
    await expect(grok.locator(".plan-usage-chart:not([hidden])")).toHaveCount(0);
    await expect(radio(grok, 7)).toBeChecked();
    // Refresh re-renders the open card from a live read: still 7.
    claude = await tabPanel(page, "claude");
    const refreshed = page.waitForResponse(/\/api\/usage/);
    await page.locator("#summary-modal-refresh").click();
    await refreshed;
    await expect(page.locator("#summary-modal-subtitle")).not.toContainText("updating");
    await expect(radio(claude, 7)).toBeChecked();
    await expect(shownDaily(claude).locator(".plan-usage-chart-col")).toHaveCount(7);
    // Closed and opened again, then the page reloaded: still 7.
    await page.evaluate(() => window.closeSummaryModal());
    await page.evaluate(() => window.showUsage());
    claude = await tabPanel(page, "claude");
    await expect(radio(claude, 7)).toBeChecked();
    await page.unroute(/\/api\/usage(\?.*)?$/);
    await openModal(page, { reload: true });
    claude = await tabPanel(page, "claude");
    await expect(radio(claude, 7)).toBeChecked();
    await expect(shownDaily(claude).locator(".plan-usage-chart-col")).toHaveCount(7);
    // 90 days: 90 columns, Grok's charts back.
    await claude.locator(".plan-usage-chart-window label", { hasText: tEn("usage.chart.days_other", { count: 90 }) }).first().click();
    await expect(shownDaily(claude).locator(".plan-usage-chart-col")).toHaveCount(90);
    await expect(shownDaily(await tabPanel(page, "grok")).locator(".plan-usage-chart-col")).toHaveCount(90);
    // Back to the default, for whoever comes next in this browser.
    await (await tabPanel(page, "claude")).locator(".plan-usage-chart-window label", { hasText: tEn("usage.chart.days_other", { count: 30 }) }).first().click();
    expect(await page.evaluate(() => localStorage.getItem("oar.usage.chartWindow.v1"))).toBe("30");
  });

  test("the Cost / Tokens switch: on the money tabs only, each money chart's token twin, kept across tabs and a reload, the image tab's note", async ({ page }) => {
    await openModal(page);
    const unitRadio = (panel, unit) => panel.locator(`.plan-usage-chart-unit input[value="${unit}"]`).first();
    const shownLabels = (panel) => panel.locator(".plan-usage-chart:not([hidden]) .plan-usage-chart-label");
    let claude = await tabPanel(page, "claude");
    await expect(unitRadio(claude, "cost")).toBeChecked();
    await expect(shownLabels(claude)).toHaveText(["Daily use at API prices, last 30 days", "Where it would go at API prices, last 30 days"]);
    const costScale = await shownDaily(claude).locator(".plan-usage-chart-scale").innerText();
    // A tab whose charts are tokens already has no switch.
    await expect((await tabPanel(page, "github")).locator(".plan-usage-chart-unit")).toHaveCount(0);
    claude = await tabPanel(page, "claude");
    await claude.locator(".plan-usage-chart-unit label", { hasText: tEn("usage.chart.unitTokens") }).first().click();
    await expect(unitRadio(claude, "tokens")).toBeChecked();
    expect(await page.evaluate(() => localStorage.getItem("oar.usage.chartUnit.v1"))).toBe("tokens");
    expect(await page.evaluate(() => localStorage.getItem("oar.usage.chartWindow.v1")) || "30").toBe("30");
    await expect(shownLabels(claude)).toHaveText(["Daily tokens, last 30 days", "Where the tokens go, last 30 days"]);
    // The twin: the same days, the four kinds of tokens together, by model.
    const twin = shownDaily(claude);
    await expect(twin).toHaveAttribute("data-chart-id", "claude-daily-tokens-30d");
    await expect(twin.locator(".plan-usage-chart-col")).toHaveCount(30);
    const filled = await twin.locator(".plan-usage-chart-col:not(.plan-usage-chart-col-empty)").evaluateAll((nodes) => nodes.map((node) => node.dataset.item));
    expect(filled).toEqual([0, 3, 12].map((back) => day(back)).sort());
    await expect(twin.locator(`.plan-usage-chart-col[data-item="${today}"]`)).toHaveAttribute("aria-label", `${shortDay(today)}: 44.2k tokens (Claude Opus 5.5 44.2k tokens (100%))`);
    await expect(twin.locator(".plan-usage-chart-legend li")).toHaveText([/^Claude Opus 5\.5\s*56\.6k tokens$/, /^Claude Haiku 4\.5\s*2\.[56]k tokens$/]);
    // The window picker still works in Tokens mode, and leaves the switch alone.
    await claude.locator(".plan-usage-chart-window label", { hasText: tEn("usage.chart.days_other", { count: 7 }) }).first().click();
    await expect(shownDaily(claude)).toHaveAttribute("data-chart-id", "claude-daily-tokens-7d");
    await expect(unitRadio(claude, "tokens")).toBeChecked();
    await claude.locator(".plan-usage-chart-window label", { hasText: tEn("usage.chart.days_other", { count: 30 }) }).first().click();
    // Every money tab follows; the spend outside the charts is in tokens too,
    // the cap meter still in money, marked.
    const api = await tabPanel(page, "claude-api");
    await expect(unitRadio(api, "tokens")).toBeChecked();
    await expect(shownDaily(api)).toHaveAttribute("data-chart-id", "claude-api-daily-tokens-30d");
    await expect(api.locator('[data-meter-id="claude-api-monthly-cap"]')).toContainText("$0.05");
    await expect(api.locator('[data-meter-id="claude-api-monthly-cap"] .plan-usage-money-mark')).toBeVisible();
    await expect(api.locator('[data-note-id="claude-api-spend-today"] dd [data-figure-unit="tokens"]')).toHaveText("50.5k tokens");
    await expect(api.locator('[data-note-id="claude-api-spend-today"] dd [data-figure-unit="cost"]')).toBeHidden();
    const grok = await tabPanel(page, "grok");
    await expect(shownDaily(grok)).toHaveAttribute("data-chart-id", "grok-daily-tokens-30d");
    // Images have no token count: the charts stay in money, under a note.
    const images = await tabPanel(page, "openai");
    await expect(unitRadio(images, "tokens")).toBeChecked();
    await expect(images.locator(".plan-usage-chart-unit-note")).toBeVisible();
    await expect(images.locator(".plan-usage-chart-unit-note")).toHaveText(tEn("planUsage.tokenCharts.imageTokensNote"));
    await expect(shownDaily(images)).toHaveAttribute("data-chart-id", "openai-daily-spend-image-30d");
    // Through a reload: still Tokens.
    await page.unroute(/\/api\/usage(\?.*)?$/);
    await openModal(page, { reload: true });
    claude = await tabPanel(page, "claude");
    await expect(unitRadio(claude, "tokens")).toBeChecked();
    await expect(shownDaily(claude)).toHaveAttribute("data-chart-id", "claude-daily-tokens-30d");
    // By keyboard back to Cost: the money charts as they were, the note gone.
    await unitRadio(claude, "tokens").focus();
    await page.keyboard.press("ArrowLeft");
    await expect(unitRadio(claude, "cost")).toBeChecked();
    await expect(shownDaily(claude)).toHaveAttribute("data-chart-id", "claude-daily-spend-30d");
    expect(await shownDaily(claude).locator(".plan-usage-chart-scale").innerText()).toBe(costScale);
    await expect((await tabPanel(page, "openai")).locator(".plan-usage-chart-unit-note")).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem("oar.usage.chartUnit.v1"))).toBe("cost");
    const apiAgain = await tabPanel(page, "claude-api");
    await expect(apiAgain.locator('[data-note-id="claude-api-spend-today"] dd [data-figure-unit="cost"]')).toHaveText("$0.05");
    await expect(apiAgain.locator('[data-note-id="claude-api-spend-today"] dd [data-figure-unit="tokens"]')).toBeHidden();
    await expect(apiAgain.locator('[data-meter-id="claude-api-monthly-cap"] .plan-usage-money-mark')).toBeHidden();
  });

  // Cards of the money tabs this relay has no data for, from the relay's own
  // builders and made-up numbers.
  function moreMoneyCards() {
    const period = (costUsd, inputTokens) => ({ rows: 1, turnCount: 1, inputTokens, outputTokens: 200, cacheWriteTokens: null, cacheReadTokens: 3000, costUsd, unknownCostTokens: 0 });
    const group = (provider, todayPeriod, month) => ({
      provider, billing: "", periods: { today: period(...todayPeriod), month: period(...month), allTime: period(1, 1) },
      models: [], since: today.slice(0, 8) + "01", backfilled: { today: false, month: false, allTime: false }, days: [],
    });
    const groups = {
      "openai-api": group("openai-api", [0.25, 1000], [1.5, 40000]),
      "openai-codex": group("openai-codex", [0.5, 2000], [2, 500000]),
      gemini: group("gemini", [0.1, 800], [0.4, 9000]),
    };
    const bridge = buildModelBridgePlanCards({
      getModelBridgeSettings: () => ({ enabled: true, monthlyCapUsd: 10 }),
      readPeriods: ({ provider }) => (groups[provider] ? { today, groups: [groups[provider]] } : { groups: [] }),
    });
    const session = claudePlanUsageFromResult({
      modelUsage: {
        "claude-sonnet-5-5": { inputTokens: 5200, outputTokens: 800, cacheReadInputTokens: 40000, cacheCreationInputTokens: 1000, costUSD: 0.21 },
        "claude-haiku-4-5": { costUSD: 0.01 },
      },
      totalCostUsd: 0.22,
    }).session;
    const cloud = buildClaudeCloudPlanCard({
      account: {
        usage: {
          five_hour: { utilization: 7, resets_at: "2031-01-01T15:00:00Z", limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
          sample_credit: { utilization: 4, resets_at: "2031-02-01T08:00:00Z", limit_dollars: 80, used_dollars: 3.25, remaining_dollars: 76.75, locked_reason: null },
          extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null },
        },
        prepaid: null, offer: null, fetchedAt: new Date().toISOString(), error: null,
      },
      spend: { totalUsd: 1.23, conversationCount: 3, conversation: { costUsd: 0.18 } },
      usage: { session },
      capturedAt: new Date().toISOString(),
    });
    // The Claude tab: a session's cost and an extra-usage meter beside the relay's charts.
    const plan = normalizeClaudePlanUsage({
      rate_limits_available: true,
      rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 8000, used_credits: 250, utilization: null, currency: "USD" } },
    });
    const claude = buildClaudePlanCard({ usage: { ...plan, session } });
    const grok = buildGrokPlanCard({
      configured: true,
      usage: {
        model: "grok-4.5", inputTokens: 13972, outputTokens: 36, totalTokens: 14008, costUsd: 0.148864,
        modelUsage: [{ model: "grok-4.5-build", inputTokens: 13972, outputTokens: 36, totalTokens: 14008, costUsd: 0.148864 }],
      },
      cycleTotals: { costUsd: 5, inputTokens: 1000, outputTokens: 100, totalTokens: 1100, turnCount: 3 },
      allowances: { monthlyUsd: 30, resetDay: 1 },
    });
    return [...bridge, cloud, claude, grok, buildGeminiPlanCard({ enabled: true })].filter(Boolean);
  }

  // What a panel shows of its figures, with every table open.
  const figureState = (panel) => panel.evaluate((node) => {
    for (const details of node.querySelectorAll("details")) details.open = true;
    const shown = (element) => element.getClientRects().length > 0;
    const money = /[$¥]\s?\d/;
    const box = node.getBoundingClientRect();
    const all = (selector) => [...node.querySelectorAll(selector)];
    const marked = (element) => all(".plan-usage-money-mark").some((mark) => element.contains(mark) && shown(mark));
    const figures = all(".plan-usage-fact dd, .plan-usage-details td.plan-usage-detail-value").filter((cell) => !cell.closest(".plan-usage-chart") && shown(cell));
    return {
      costShown: all('[data-figure-unit="cost"]').filter((element) => !element.hidden).length,
      tokensHidden: all('[data-figure-unit="tokens"]').filter((element) => element.hidden).length,
      flipped: all('[data-figure-unit="tokens"]').filter((element) => shown(element) && !element.classList.contains("plan-usage-money-mark")).length,
      marks: all(".plan-usage-money-mark").filter(shown).length,
      moneyWithoutMark: [
        ...figures.filter((cell) => money.test(cell.innerText) && !marked(cell)).map((cell) => cell.innerText),
        ...all(".plan-usage-meter").filter((meter) => shown(meter) && money.test(meter.querySelector(".plan-usage-meter-meta")?.innerText || "") && !marked(meter)).map((meter) => meter.dataset.meterId),
      ],
      emptyTokens: all('[data-figure-unit="tokens"]').filter((element) => shown(element) && !element.innerText.trim()).length,
      overflow: node.scrollWidth - node.clientWidth,
      outside: all("[data-figure-unit]").filter(shown).filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.left < box.left - 0.5 || rect.right > box.right + 0.5;
      }).length,
      text: all(".plan-usage-fact, .plan-usage-details").filter((element) => !element.closest(".plan-usage-chart")).map((element) => element.innerText).join("\n"),
    };
  });

  test("Tokens mode outside the charts: every money tab on a desktop and at 375px, the spend in tokens, the caps, credits and vendor dollars in money with the mark, and Cost mode as before", async ({ page }, testInfo) => {
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    await openModal(page, { extraCards: moreMoneyCards() });
    await page.addStyleTag({ content: "#chat-title-cwd { visibility: hidden !important; }" });
    const setTheme = (theme) => page.evaluate((value) => {
      if (value === "light") document.documentElement.setAttribute("data-theme", "light");
      else document.documentElement.removeAttribute("data-theme");
    }, theme);
    const shot = async (panel, name) => {
      await panel.evaluate((node) => node.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: path.join(shotDir, name) });
    };
    // [tab, figures flipped, figures marked as money]
    const tabs = [
      ["claude", 3, 2],
      ["claude-cloud", 3, 5],
      ["claude-api", null, null],
      ["grok", 3, null],
      ["openai-api", 6, 1],
      ["gemini", null, null],
      ["openai", null, null],
      ["gemini-plan", 0, 0],
    ];
    await page.setViewportSize({ width: 1280, height: 900 });

    // Cost mode first: money everywhere, no mark, no token figure.
    const before = {};
    for (const [tab] of tabs) {
      const state = await figureState(await tabPanel(page, tab));
      expect({ tokensShown: state.flipped, marks: state.marks, overflow: Math.max(0, state.overflow) }, `cost ${tab}`).toEqual({ tokensShown: 0, marks: 0, overflow: 0 });
      before[tab] = state.text;
    }
    const api = await tabPanel(page, "claude-api");
    await setTheme("dark");
    await shot(api, "usage-figures-claude-api-cost-1280-dark.png");
    await api.locator(".plan-usage-chart-unit label", { hasText: tEn("usage.chart.unitTokens") }).first().click();

    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      for (const [tab, flipped, marks] of tabs) {
        const panel = await tabPanel(page, tab);
        const state = await figureState(panel);
        const label = `tokens ${width} ${tab}`;
        expect(state.costShown, `${label}: a figure still in money beside its tokens`).toBe(0);
        expect(state.tokensHidden, `${label}: a token figure or mark still hidden`).toBe(0);
        expect(state.moneyWithoutMark, `${label}: money without the mark`).toEqual([]);
        expect(state.emptyTokens, `${label}: an empty token figure`).toBe(0);
        expect(state.overflow, `${label}: the card is wider than its box`).toBeLessThanOrEqual(0);
        expect(state.outside, `${label}: a figure outside the card`).toBe(0);
        if (flipped !== null) expect(state.flipped, `${label}: figures in tokens`).toBe(flipped);
        if (marks !== null) expect(state.marks, `${label}: figures marked as money`).toBe(marks);
        if (tab !== "gemini-plan") expect(state.flipped + state.marks, `${label}: nothing flipped, nothing marked`).toBeGreaterThan(0);
      }
      // The flipped rows, by their text.
      const openai = await tabPanel(page, "openai-api");
      await expect(openai.locator('[data-note-id="openai-api-spend-today"] dd [data-figure-unit="tokens"]')).toHaveText("9.4k tokens");
      await expect(openai.locator('[data-note-id="openai-api-spend-month"] dd [data-figure-unit="tokens"]')).toHaveText("546.4k tokens");
      await expect(openai.locator('[data-meter-id="openai-api-monthly-cap"] .plan-usage-money-mark')).toBeVisible();
      await expect(openai.locator('[data-meter-id="openai-api-monthly-cap"]')).toContainText("$3.50");
      const gemini = await tabPanel(page, "gemini");
      await expect(gemini.locator('[data-note-id="gemini-spend-today"] dd [data-figure-unit="tokens"]')).toHaveText("4k tokens");
      const grokPanel = await tabPanel(page, "grok");
      await expect(grokPanel.locator('[data-section-id="grok-cycle"] tr', { hasText: "Cycle spend" }).locator('.plan-usage-detail-value [data-figure-unit="tokens"]')).toHaveText("1.1k tokens");
      await expect(grokPanel.locator('[data-meter-id="grok-monthly-spend"] .plan-usage-money-mark')).toBeVisible();
      const cloud = await tabPanel(page, "claude-cloud");
      await expect(cloud.locator('[data-section-id="claude-cloud-session"] tr', { hasText: tEn("planUsage.claudeCloud.session.costLabel") }).locator('.plan-usage-detail-value [data-figure-unit="tokens"]')).toHaveText("47k tokens");
      await expect(cloud.locator('[data-section-id="claude-cloud-spend"] tr', { hasText: tEn("planUsage.claudeCloud.spend.thisConversation") }).locator(".plan-usage-detail-value")).toHaveText("$0.18money");
      const claudeApi = await tabPanel(page, "claude-api");
      await expect(claudeApi.locator('[data-note-id="claude-api-spend-today"] dd [data-figure-unit="tokens"]')).toHaveText("50.5k tokens");
      await expect(claudeApi.locator('[data-meter-id="claude-api-monthly-cap"] .plan-usage-money-mark')).toHaveText(tEn("usage.figure.money"));
      if (width === 1280) {
        await shot(claudeApi, "usage-figures-claude-api-tokens-1280-dark.png");
        await setTheme("light");
        await shot(await tabPanel(page, "openai-api"), "usage-figures-openai-api-tokens-1280-light.png");
        await setTheme("dark");
      } else {
        await shot(claudeApi, "usage-figures-claude-api-tokens-375-dark.png");
      }
    }

    // Back to Cost: every tab reads as it did, the marks gone.
    await page.setViewportSize({ width: 1280, height: 900 });
    await (await tabPanel(page, "claude-api")).locator(".plan-usage-chart-unit label", { hasText: tEn("usage.chart.unitCost") }).first().click();
    for (const [tab] of tabs) {
      const state = await figureState(await tabPanel(page, tab));
      expect({ tokensShown: state.flipped, marks: state.marks }, `cost again ${tab}`).toEqual({ tokensShown: 0, marks: 0 });
      expect(state.text, `cost again ${tab}`).toBe(before[tab]);
    }
    expect(await page.evaluate(() => localStorage.getItem("oar.usage.chartUnit.v1"))).toBe("cost");
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
  });

  test("empty: a tab whose rows are all 90 days back or more has no picker and no chart, and keeps its Tokens sections", async ({ page }) => {
    await openModal(page);
    const cursor = await tabPanel(page, "cursor");
    await expect(cursor.locator(".plan-usage-chart-window")).toHaveCount(0);
    await expect(cursor.locator(".plan-usage-chart")).toHaveCount(0);
    await expect(cursor.locator('[data-section-id="cursor-token-usage"]')).toBeVisible();
  });

  test("layout: every tab with charts on a desktop and on phones, both themes, no overflow, the picker apart, 90 days at 320px", async ({ page }, testInfo) => {
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    await openModal(page);
    // The chat header names the relay's working folder, a path of the host running the suite.
    await page.addStyleTag({ content: "#chat-title-cwd { visibility: hidden !important; }" });
    const setTheme = (theme) => page.evaluate((value) => {
      if (value === "light") document.documentElement.setAttribute("data-theme", "light");
      else document.documentElement.removeAttribute("data-theme");
    }, theme);
    const pick = (panel, days) => panel.locator(".plan-usage-chart-window label", { hasText: `${days} days` }).first().click();
    const checkLayout = async (panel, label) => {
      const overflow = await panel.evaluate((node) => node.scrollWidth - node.clientWidth);
      expect(overflow, `${label}: the card is wider than its box`).toBeLessThanOrEqual(0);
      const picker = await panel.locator(".plan-usage-chart-window").first().evaluate((node) => {
        const boxes = [...node.querySelectorAll("label")].map((entry) => entry.getBoundingClientRect());
        const chart = node.closest(".plan-usage-charts").querySelector(".plan-usage-chart:not([hidden]), .plan-usage-chart-empty:not([hidden])");
        const card = node.closest(".plan-usage-card").getBoundingClientRect();
        return {
          overlaps: boxes.some((a, i) => boxes.some((b, j) => i < j && a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5)),
          inside: boxes.every((box) => box.left >= card.left - 0.5 && box.right <= card.right + 0.5),
          below: chart ? chart.getBoundingClientRect().top >= Math.max(...boxes.map((box) => box.bottom)) - 0.5 : true,
        };
      });
      expect(picker, `${label}: the picker`).toEqual({ overlaps: false, inside: true, below: true });
    };
    for (const viewport of [{ name: "1920", width: 1920, height: 1080 }, { name: "phone-390", width: 390, height: 844 }, { name: "phone-320", width: 320, height: 640 }]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["dark", "light"]) {
        await setTheme(theme);
        for (const provider of TABS_WITH_CHARTS) {
          const panel = await tabPanel(page, provider);
          await checkLayout(panel, `${viewport.name} ${theme} ${provider}`);
          await panel.locator(".plan-usage-chart-window").first().scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(shotDir, `usage-charts-${provider}-30d-${viewport.name}-${theme}.png`) });
        }
        // One tab at 7 and at 90 days; at 90 a day's column stays at least 2.5px wide.
        const claude = await tabPanel(page, "claude");
        for (const days of [7, 90]) {
          await pick(claude, days);
          await checkLayout(claude, `${viewport.name} ${theme} claude ${days}`);
          if (days === 90) {
            const width = await shownDaily(claude).locator(".plan-usage-chart-col").first().evaluate((node) => node.getBoundingClientRect().width);
            expect(width, `${viewport.name} ${theme}: a day's column at 90 days`).toBeGreaterThanOrEqual(2.5);
          }
          await page.screenshot({ path: path.join(shotDir, `usage-charts-claude-${days}d-${viewport.name}-${theme}.png`) });
        }
        await pick(claude, 30);
      }
    }
    // A column's tooltip, by focus, on the desktop.
    await page.setViewportSize({ width: 1920, height: 1080 });
    await setTheme("dark");
    const claude = await tabPanel(page, "claude");
    const column = claude.locator(`.plan-usage-chart:not([hidden]) .plan-usage-chart-col[data-item="${day(12)}"]`);
    await column.focus();
    await expect(column.locator(".plan-usage-chart-tip")).toBeVisible();
    await expect(column.locator(".plan-usage-chart-tip")).toHaveText(`${shortDay(day(12))}: $0.90 (Claude Opus 5.5 $0.90 (100%))`);
    await page.screenshot({ path: path.join(shotDir, "usage-charts-claude-tooltip-1920-dark.png") });
    await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
  });
});

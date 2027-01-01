import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { expect, test } from "@playwright/test";
import { tEn } from "./i18n-en.mjs";
import Database from "better-sqlite3";
import { codexHomeFor, codexPlanHome, ensureCodexPlanHome } from "../server/openai-codex/codex-paths.mjs";
import { composerControl } from "./composer-settings-helpers.mjs";
import { waitForLiveSocket } from "./helpers/browser-signin.mjs";
import { relayDataDir, relayDbPath, relayToken } from "./e2e-env.mjs";

// The composer's billing toggle of a Codex chat, in the browser: "ChatGPT
// plan | API key" shows only while both sides are ready, a press moves the
// chat to the other side, and the chat's billing word, lock note and list
// pill follow.
//
// Nothing of Codex runs: the test relay launches no worker and has no Codex
// engine installed. The key is a fake, the base URL a loopback server that
// only counts calls, and the sign-in a file with no token in it. Where a
// switch waits for the other side's worker to continue the thread, the spec
// says that worker's word itself.

const TEST_KEY = ["sk", "proj", "e2eFAKEFAKEFAKEFAKE0001"].join("-");
const MODEL = "gpt-6-astra";
const ROWS = ["openai_api_key", "openai_api_enabled", "openai_base_url", "openai_api_models", "codex_plan_enabled", "model_refresh_auto"];
const THREAD = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff00e2";
const DATED = ["sessions", "2026", "10", "25"];
const ROLLOUT = `rollout-2026-10-25T12-00-00-${THREAD}.jsonl`;
const ROLLOUT_BODY = '{"type":"session_meta"}\n{"type":"turn","text":"The lanterns are sorted."}\n';

function startFakeOpenAI() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, seen, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }));
  });
}

test.describe("Codex billing toggle", () => {
  const token = relayToken();
  const headers = { Authorization: `Bearer ${token}` };
  const planHome = () => codexPlanHome(relayDataDir());
  const authFile = () => path.join(planHome(), "auth.json");
  let fake = null;
  let previous = [];
  let hadAuthFile = false;
  let bootstrapResponse = null;
  const keyHomes = [];

  function signIn() {
    ensureCodexPlanHome(relayDataDir());
    // A sign-in file is all "signed in" reads; this one holds no token.
    fs.writeFileSync(authFile(), JSON.stringify({ note: "no token: a browser test's stand-in" }), { mode: 0o600 });
  }

  function signOut() {
    fs.rmSync(authFile(), { force: true });
  }

  test.beforeAll(async () => {
    fake = await startFakeOpenAI();
    hadAuthFile = fs.existsSync(authFile());
    const db = new Database(relayDbPath());
    try {
      // The rows as they were, put back afterwards: the shared relay keeps running.
      previous = db.prepare(`SELECT key, value, updated_at FROM app_settings WHERE key IN (${ROWS.map(() => "?").join(", ")})`).all(...ROWS);
      const now = new Date().toISOString();
      const upsert = db.prepare(`
        INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `);
      upsert.run("openai_api_key", TEST_KEY, now);
      upsert.run("openai_api_enabled", "true", now);
      upsert.run("openai_base_url", fake.baseUrl, now);
      // The relay's own check for new models (a minute after boot, then every
      // quarter hour) would ask the fake for /v1/models whenever its tick falls
      // inside this file; off here, so what the fake sees is the toggle's doing.
      upsert.run("model_refresh_auto", "false", now);
      db.prepare("DELETE FROM app_settings WHERE key IN ('openai_api_models', 'codex_plan_enabled')").run();
    } finally {
      db.close();
    }
  });

  test.afterAll(async () => {
    if (!hadAuthFile) signOut();
    fs.rmSync(path.join(planHome(), ...DATED, ROLLOUT), { force: true });
    for (const home of keyHomes) fs.rmSync(home, { recursive: true, force: true });
    const db = new Database(relayDbPath());
    try {
      db.prepare(`DELETE FROM app_settings WHERE key IN (${ROWS.map(() => "?").join(", ")})`).run(...ROWS);
      const insert = db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)");
      for (const row of previous) insert.run(row.key, row.value, row.updated_at);
    } finally {
      db.close();
    }
    await new Promise((resolve) => fake?.server.close(resolve));
  });

  test.beforeEach(async ({ page }) => {
    bootstrapResponse = null;
    await page.route("**/api/conversation/bootstrap", async (route) => {
      const response = await route.fetch();
      const text = await response.text();
      try { bootstrapResponse = JSON.parse(text); } catch { bootstrapResponse = null; }
      return route.fulfill({ response, body: text });
    });
    await page.addInitScript(() => {
      localStorage.removeItem("copilot_selected_reasoning_effort");
      localStorage.removeItem("copilot_new_chat_cwd");
    });
  });

  // The app's start is over and its socket up: a chat opened, or a click
  // made, after this is not undone by the start's own last steps.
  async function appReady(page) {
    await expect(page.locator("html")).toHaveAttribute("data-app-start", "done", { timeout: 30_000 });
    await waitForLiveSocket(page);
  }

  async function openApp(page) {
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await appReady(page);
    await expect(page.locator("#new-conv-btn")).toBeEnabled();
  }

  async function newCodexChat(page) {
    await page.locator("#new-conv-btn").click();
    await expect(page.locator("#new-conversation-model-modal")).toHaveClass(/visible/);
    await page.locator("#new-conversation-provider-select").selectOption("openai-codex");
    await page.locator("#new-conversation-model-select").selectOption(MODEL);
    await page.locator("#new-conversation-model-confirm").click();
    await expect.poll(() => bootstrapResponse !== null).toBe(true);
    expect(bootstrapResponse?.selectedProviderType).toBe("openai-codex");
    const conversationId = String(bootstrapResponse?.conversationId || "");
    await expect(page.locator(`.conv-item.active[onclick*="${conversationId}"]`)).toHaveCount(1);
    return conversationId;
  }

  async function openChat(page, conversationId) {
    await page.goto(`/?token=${encodeURIComponent(token)}#${conversationId}`);
    await appReady(page);
    const item = page.locator(`.conv-item[onclick*="${conversationId}"]`);
    await expect(item).toHaveCount(1);
    if (!(await page.locator(`.conv-item.active[onclick*="${conversationId}"]`).count())) await item.click();
    await expect(page.locator(`.conv-item.active[onclick*="${conversationId}"]`)).toHaveCount(1);
    return item;
  }

  async function billingOf(page, conversationId) {
    const answer = await page.request.get(`/api/conversation/${conversationId}`, { headers });
    expect(answer.ok()).toBeTruthy();
    return (await answer.json()).billing;
  }

  test("the toggle shows only while both sides are ready, switches both ways, and the chat's indicators follow", async ({ page }, testInfo) => {
    signOut();
    await openApp(page);
    const conversationId = await newCodexChat(page);
    keyHomes.push(codexHomeFor(relayDataDir(), conversationId));
    const toggle = page.locator("#claude-billing-toggle");
    const pill = page.locator('#composer-settings-label [data-field="billing"]');

    // Not signed in for the plan: one side only, so no toggle and no billing word.
    expect((await billingOf(page, conversationId)).ready).toEqual({ "codex-plan": false, "openai-codex": true });
    await composerControl(page, "#model-select");
    await expect(toggle).toBeHidden();
    await expect(pill).toHaveCount(0);

    // Signed in: both sides ready, the toggle shows on the key.
    signIn();
    expect((await billingOf(page, conversationId)).ready).toEqual({ "codex-plan": true, "openai-codex": true });
    const item = await openChat(page, conversationId);
    await composerControl(page, toggle);
    await expect(toggle).toBeVisible();
    await expect(toggle.locator(".claude-billing-option")).toHaveText([tEn("providers.codexBilling.plan"), tEn("providers.codexBilling.key")]);
    await expect(toggle.locator('[data-billing="openai-codex"]')).toHaveAttribute("aria-pressed", "true");
    await expect(toggle.locator('[data-billing="codex-plan"]')).toHaveAttribute("aria-pressed", "false");
    await expect(toggle.locator('[data-billing="codex-plan"]')).not.toHaveAttribute("aria-disabled", "true");
    await expect(toggle.locator(".claude-billing-status")).toHaveText(tEn("providers.codexBilling.keyHelp"));
    await expect(pill).toHaveText(tEn("composer.billing.api"));
    await expect(pill).toHaveAttribute("data-billing", "openai-codex");
    await expect(item.locator('.conv-provider-indicator[data-provider="openai-codex"]')).toHaveCount(1);
    await page.screenshot({ path: testInfo.outputPath("codex-billing-api-key.png") });

    // To the plan (the chat has no thread yet: nothing to carry over).
    await toggle.locator('[data-billing="codex-plan"]').click();
    await expect(toggle.locator('[data-billing="codex-plan"]')).toHaveAttribute("aria-pressed", "true");
    await expect(toggle).toHaveAttribute("data-billing", "codex-plan");
    await expect(toggle.locator(".claude-billing-status")).toContainText(tEn("providers.codexBilling.planHelp"));
    await expect(pill).toHaveText(tEn("composer.billing.plan"));
    await expect(pill).toHaveAttribute("data-billing", "codex-plan");
    await expect(page.locator("#model-lock-note")).toHaveAttribute("data-provider", "codex-plan");
    await expect(item.locator('.conv-provider-indicator[data-provider="codex-plan"]')).toHaveCount(1);
    await expect(item.locator('.conv-provider-indicator[data-provider="openai-codex"]')).toHaveCount(0);
    await expect(page.locator(".msg.assistant", { hasText: tEn("providers.codexBilling.plan") })).toHaveCount(1);
    expect((await billingOf(page, conversationId)).provider).toBe("codex-plan");
    await page.screenshot({ path: testInfo.outputPath("codex-billing-chatgpt-plan.png") });

    // The chat now has a thread on the plan side. Back to the key: the relay
    // copies the thread over and waits for the key side's worker to continue it.
    const stored = await page.request.post("/api/openai-codex-native-session", { headers, data: { conversationId, nativeSessionId: THREAD } });
    expect(stored.ok(), await stored.text()).toBeTruthy();
    fs.mkdirSync(path.join(planHome(), ...DATED), { recursive: true });
    fs.writeFileSync(path.join(planHome(), ...DATED, ROLLOUT), ROLLOUT_BODY, { mode: 0o600 });

    const switched = page.waitForResponse((response) => response.url().endsWith(`/api/conversation/${conversationId}/billing`)
      && response.request().method() === "POST");
    await toggle.locator('[data-billing="openai-codex"]').click();
    await expect(toggle.locator(".claude-billing-status")).toHaveText(tEn("providers.codexBilling.switching"));
    await expect(toggle.locator('[data-billing="openai-codex"]')).toHaveAttribute("aria-disabled", "true");
    // The worker's word, once the relay waits for it.
    await expect.poll(async () => {
      const word = await page.request.post("/api/openai-codex-native-session", {
        headers,
        data: { conversationId, nativeSessionId: THREAD, billingResume: "ok" },
      });
      return word.status();
    }, { timeout: 20_000 }).toBe(200);
    const answer = await switched;
    expect(answer.status(), await answer.text()).toBe(200);
    expect(await answer.text()).not.toContain(TEST_KEY);

    await expect(toggle.locator('[data-billing="openai-codex"]')).toHaveAttribute("aria-pressed", "true");
    await expect(toggle).toHaveAttribute("data-billing", "openai-codex");
    await expect(pill).toHaveText(tEn("composer.billing.api"));
    await expect(page.locator("#model-lock-note")).toHaveAttribute("data-provider", "openai-codex");
    await expect(item.locator('.conv-provider-indicator[data-provider="openai-codex"]')).toHaveCount(1);
    expect((await billingOf(page, conversationId)).provider).toBe("openai-codex");

    // The key side's home got the thread and nothing of the sign-in.
    const keyHome = codexHomeFor(relayDataDir(), conversationId);
    expect(fs.readFileSync(path.join(keyHome, ...DATED, ROLLOUT), "utf8")).toBe(ROLLOUT_BODY);
    expect(fs.existsSync(path.join(keyHome, "auth.json"))).toBe(false);
    expect(fs.existsSync(path.join(planHome(), ...DATED, ROLLOUT))).toBe(true);

    // Signed out again: on the next load the toggle is gone, the chat stays on the key.
    signOut();
    await openChat(page, conversationId);
    await composerControl(page, "#model-select");
    await expect(toggle).toBeHidden();
    await expect(pill).toHaveCount(0);
    expect((await billingOf(page, conversationId)).provider).toBe("openai-codex");

    // Nothing reached the fake OpenAI: no discovery, no worker.
    expect(fake.seen).toEqual([]);
  });

  test("a switch the other side cannot continue leaves the chat where it was, and says so", async ({ page }) => {
    signIn();
    await openApp(page);
    const conversationId = await newCodexChat(page);
    const keyHome = codexHomeFor(relayDataDir(), conversationId);
    keyHomes.push(keyHome);
    const thread = THREAD.replace(/e2$/, "e3");
    const rollout = `rollout-2026-10-25T12-30-00-${thread}.jsonl`;
    const stored = await page.request.post("/api/openai-codex-native-session", { headers, data: { conversationId, nativeSessionId: thread } });
    expect(stored.ok(), await stored.text()).toBeTruthy();
    fs.mkdirSync(path.join(keyHome, ...DATED), { recursive: true });
    fs.writeFileSync(path.join(keyHome, ...DATED, rollout), ROLLOUT_BODY, { mode: 0o600 });
    const planCopy = path.join(planHome(), ...DATED, rollout);

    const item = await openChat(page, conversationId);
    const toggle = await composerControl(page, "#claude-billing-toggle");
    await expect(toggle.locator('[data-billing="openai-codex"]')).toHaveAttribute("aria-pressed", "true");

    const switched = page.waitForResponse((response) => response.url().endsWith(`/api/conversation/${conversationId}/billing`)
      && response.request().method() === "POST");
    await toggle.locator('[data-billing="codex-plan"]').click();
    await expect.poll(async () => {
      const word = await page.request.post("/api/openai-codex-native-session", {
        headers,
        data: { conversationId, nativeSessionId: thread, billingResume: "failed", code: "resume" },
      });
      return word.status();
    }, { timeout: 20_000 }).toBe(200);
    const answer = await switched;
    expect(answer.status()).toBe(502);
    expect((await answer.json()).code).toBe("CODEX_BILLING_RESUME_FAILED");

    await expect(page.locator("body")).toContainText(tEn("providers.codexBilling.notSwitched", { error: "" }).trimEnd());
    await expect(toggle.locator('[data-billing="openai-codex"]')).toHaveAttribute("aria-pressed", "true");
    await expect(toggle).toHaveAttribute("data-billing", "openai-codex");
    await expect(item.locator('.conv-provider-indicator[data-provider="openai-codex"]')).toHaveCount(1);
    const billing = await (await page.request.get(`/api/conversation/${conversationId}`, { headers })).json();
    expect(billing.billing.provider).toBe("openai-codex");
    // The copy is taken back; the chat's own thread file is untouched.
    expect(fs.existsSync(planCopy)).toBe(false);
    expect(fs.readFileSync(path.join(keyHome, ...DATED, rollout), "utf8")).toBe(ROLLOUT_BODY);
  });
});

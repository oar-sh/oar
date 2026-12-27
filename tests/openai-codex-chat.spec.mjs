import http from "node:http";

import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { relayDbPath, relayToken } from "./e2e-env.mjs";

// A Codex chat (openai-codex) end to end in the browser: with an OpenAI key
// saved and OpenAI switched on, New Chat starts a Codex chat on an OpenAI
// model, the composer lists the openai-api catalog's models (never Copilot's)
// and keeps the chat's model, and the first message is accepted with that
// model. The shared test relay launches no worker, so the message stays
// queued: no Codex runs and no model is asked. The key is a fake and the
// base URL a loopback server that only counts calls.

const TEST_KEY = ["sk", "proj", "e2eFAKEFAKEFAKEFAKE0000"].join("-");
const MODEL = "gpt-6-astra";
const COPILOT_ONLY = ["claude-haiku-4.5", "claude-sonnet-4.6"];
const PROMPT = "List the harbour lanterns by colour.";
const ROWS = ["openai_api_key", "openai_api_enabled", "openai_base_url", "openai_api_models"];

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

test.describe("Codex chat", () => {
  const token = relayToken();
  let fake = null;
  let previous = [];
  let bootstrapResponse = null;

  test.beforeAll(async () => {
    fake = await startFakeOpenAI();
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
      db.prepare("DELETE FROM app_settings WHERE key = 'openai_api_models'").run();
    } finally {
      db.close();
    }
  });

  test.afterAll(async () => {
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

  test("New Chat starts a Codex chat whose composer keeps its model, and the first send is accepted", async ({ page }) => {
    const state = await page.request.get("/api/settings/openai-codex", { headers: { Authorization: `Bearer ${token}` } });
    expect(state.ok()).toBeTruthy();
    const codex = await state.json();
    expect(codex.enabled).toBe(true);
    expect(codex.models).toContain(MODEL);
    expect(JSON.stringify(codex)).not.toContain(TEST_KEY);

    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await page.waitForLoadState("networkidle");
    await expect(page.locator("#new-conv-btn")).toBeEnabled();
    await page.locator("#new-conv-btn").click();
    await expect(page.locator("#new-conversation-model-modal")).toHaveClass(/visible/);
    await page.locator("#new-conversation-provider-select").selectOption("openai-codex");
    await expect(page.locator("#new-conversation-provider-help")).toContainText("Codex");
    await page.locator("#new-conversation-model-select").selectOption(MODEL);
    await page.locator("#new-conversation-model-confirm").click();
    await expect.poll(() => bootstrapResponse !== null).toBe(true);
    expect(bootstrapResponse?.selectedProviderType).toBe("openai-codex");
    expect(bootstrapResponse?.selectedModel).toBe(MODEL);
    const conversationId = String(bootstrapResponse?.conversationId || "");
    await expect(page.locator(`.conv-item.active[onclick*="${conversationId}"]`)).toHaveCount(1);

    // The composer: the chat's own model, among the openai-api catalog's
    // models, and none that only Copilot serves.
    await expect(page.locator("#model-select")).toHaveValue(MODEL);
    const models = await page.locator("#model-select option").evaluateAll((options) => options.map((option) => option.value));
    expect(models.filter((model) => model !== "auto").sort()).toEqual([...codex.models].sort());
    for (const model of COPILOT_ONLY) expect(models).not.toContain(model);

    // The first message goes with that model and is accepted (no 400).
    await page.fill("#msg-input", PROMPT);
    await expect(page.locator("#send-btn")).toBeEnabled();
    const sent = page.waitForResponse((response) => response.url().endsWith("/api/message")
      && response.request().method() === "POST");
    await page.click("#send-btn");
    const send = await sent;
    expect(send.status(), await send.text()).toBe(200);
    expect(send.request().postDataJSON()?.model).toBe(MODEL);
    await expect(page.locator(".msg.user", { hasText: PROMPT })).toBeVisible();
    await expect(page.locator("#model-select")).toHaveValue(MODEL);
    // Nothing reached the fake OpenAI: no discovery, no worker.
    expect(fake.seen).toEqual([]);
  });
});

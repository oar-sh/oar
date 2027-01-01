import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { relayDbPath, relayToken } from "./e2e-env.mjs";
import { tEn } from "./i18n-en.mjs";
import { composerControl, selectComposerOption } from "./composer-settings-helpers.mjs";

// Golden regression for the reported bug: New Chat -> Cursor -> grok-4.5 ->
// reasoning "high" came back as a composer showing Opus 5 / low.
//
// The Cursor provider is seeded directly into the isolated test server's
// settings (no real API key is ever used — nothing calls Cursor, because the
// spec never sends a turn). The bootstrap POST runs against the real server, so
// provider resolution, preference persistence and the composer restore path are
// all covered end to end.
//
// The isolated server runs with COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN=1: it
// defers the worker launch and answers a valid bootstrap 200. A relay whose
// launch fails answers 409 *after* the conversation and its preferences are
// committed; the client must open that conversation all the same, so one test
// hands the page that answer in place of the relay's.

const CURSOR_SETTINGS = {
  cursor_api_key: "e2e-cursor-key",
  cursor_enabled: "true",
  cursor_model: "composer-2.5",
  cursor_models: JSON.stringify(["composer-2.5", "grok-4.5"]),
  cursor_model_efforts: JSON.stringify({
    "composer-2.5": ["none"],
    "grok-4.5": ["low", "medium", "high"],
  }),
  cursor_model_reasoning_off: JSON.stringify({
    "composer-2.5": true,
    "grok-4.5": false,
  }),
};

test.describe("New Chat model and reasoning survive into the composer", () => {
  const token = relayToken();
  const headers = { Authorization: `Bearer ${token}` };
  let db = null;
  let bootstrapResponse = null;
  let failWorkerLaunch = false;

  test.beforeAll(() => {
    db = new Database(relayDbPath());
    const now = new Date().toISOString();
    const upsert = db.prepare(`
      INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    for (const [key, value] of Object.entries(CURSOR_SETTINGS)) upsert.run(key, value, now);
  });

  test.afterAll(() => {
    if (!db) return;
    const remove = db.prepare(`DELETE FROM app_settings WHERE key = ?`);
    for (const key of Object.keys(CURSOR_SETTINGS)) remove.run(key);
    db.close();
    db = null;
  });

  test.beforeEach(async ({ page }) => {
    bootstrapResponse = null;
    failWorkerLaunch = false;
    await page.route("**/api/conversation/bootstrap", async (route) => {
      const response = await route.fetch();
      const text = await response.text();
      try {
        bootstrapResponse = JSON.parse(text);
      } catch {
        bootstrapResponse = null;
      }
      // The isolated server defers the worker launch, so a valid bootstrap
      // succeeds. The recovery branch of createNewConversation needs the
      // answer of a relay whose launch failed: the conversation committed,
      // 409 and `conversationCreated` behind it.
      if (failWorkerLaunch && response.status() === 200 && bootstrapResponse?.conversationId) {
        bootstrapResponse = { ...bootstrapResponse, ok: false, error: "spawn-failed", conversationCreated: true };
        return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify(bootstrapResponse) });
      }
      return route.fulfill({ response, body: text });
    });
    // The precondition from the bug report: the previous chat left a Claude
    // model and a low effort in storage.
    await page.addInitScript(() => {
      localStorage.setItem("copilot_selected_model", "claude-opus-5");
      localStorage.setItem("copilot_selected_reasoning_effort", "low");
      localStorage.removeItem("copilot_new_chat_cwd");
    });
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await page.waitForLoadState("networkidle");
  });

  // New Chat ignores clicks while a previous one is still opening its
  // conversation, and the button reports that by disabling itself. Waiting for
  // it to come back is what makes the click land.
  async function openNewChatModal(page) {
    await expect(page.locator("#new-conv-btn")).toBeEnabled();
    await page.locator("#new-conv-btn").click();
    await expect(page.locator("#new-conversation-model-modal")).toHaveClass(/visible/);
  }

  async function startConversation(page, { provider, model, reasoning = "" }) {
    bootstrapResponse = null;
    await openNewChatModal(page);
    await page.locator("#new-conversation-provider-select").selectOption(provider);
    await expect(page.locator("#new-conversation-model-select")).toHaveValue(/.+/);
    await page.locator("#new-conversation-model-select").selectOption(model);
    if (reasoning) await page.locator("#new-conversation-reasoning-select").selectOption(reasoning);
    await page.locator("#new-conversation-model-confirm").click();
    await expect.poll(() => bootstrapResponse !== null).toBe(true);
    const conversationId = String(bootstrapResponse?.conversationId || "");
    expect(conversationId).toBeTruthy();
    // The bootstrap response only means the row exists. Anything the composer
    // does (mode, model, effort) is bound to the *open* conversation, so wait
    // for the sidebar to mark it active before touching those controls.
    await expect(page.locator(`.conv-item.active[onclick*="${conversationId}"]`)).toHaveCount(1);
    return conversationId;
  }

  function startCursorGrokConversation(page) {
    return startConversation(page, { provider: "cursor", model: "grok-4.5", reasoning: "high" });
  }

  test("the composer shows the model and effort the modal asked for", async ({ page, request }) => {
    // Start from a Copilot chat so the composer's model options are scoped to a
    // different provider than the one the new chat uses: the clamp has to run
    // against the rebuilt Cursor options, not the ones left over here.
    await startConversation(page, { provider: "github", model: "auto" });
    await expect(page.locator("#model-select")).toHaveValue("auto");
    // Auto on an unlocked/Copilot chat keeps the historical placeholder.
    await expect(page.locator("#msg-input")).toHaveAttribute("placeholder", tEn("newChat.models.messagePlaceholder", { provider: "Copilot" }));

    const conversationId = await startCursorGrokConversation(page);
    expect(bootstrapResponse?.selectedModel).toBe("grok-4.5");
    expect(bootstrapResponse?.selectedProviderType).toBe("cursor");
    expect(bootstrapResponse?.preferredReasoningEffort).toBe("high");

    await expect(page.locator("#new-conversation-model-modal")).not.toHaveClass(/visible/);
    await expect(page.locator("#model-select")).toHaveValue("grok-4.5");
    await expect(page.locator("#reasoning-effort-select")).toHaveValue("high");
    // The placeholder follows the model family — grok-4.5 through the Cursor
    // runtime still reads Grok (docs/plans/dynamic-composer-placeholder.md).
    await expect(page.locator("#msg-input")).toHaveAttribute("placeholder", tEn("newChat.models.messagePlaceholder", { provider: "Grok" }));

    const stored = await request.get(`/api/conversation/${encodeURIComponent(conversationId)}`, { headers });
    expect(stored.ok()).toBeTruthy();
    const state = await stored.json();
    expect(state.preferredModel).toBe("grok-4.5");
    expect(state.preferredReasoningEffort).toBe("high");
  });

  test("a conversation whose worker cannot start is still opened", async ({ page }) => {
    // The 409 of a failed worker launch, with the conversation already
    // committed behind it.
    failWorkerLaunch = true;
    const conversationId = await startCursorGrokConversation(page);
    expect(bootstrapResponse?.ok).toBe(false);
    expect(bootstrapResponse?.conversationCreated).toBe(true);

    await expect(page.locator("#new-conversation-model-modal")).not.toHaveClass(/visible/);
    await expect(page.locator("#model-select")).toHaveValue("grok-4.5");
    await expect(page.locator("#reasoning-effort-select")).toHaveValue("high");
    expect(conversationId).toBeTruthy();
  });

  test("the selection survives a reload", async ({ page }) => {
    await startCursorGrokConversation(page);
    await expect(page.locator("#model-select")).toHaveValue("grok-4.5");

    await page.reload();
    await page.waitForLoadState("networkidle");

    await expect(page.locator("#model-select")).toHaveValue("grok-4.5");
    await expect(page.locator("#reasoning-effort-select")).toHaveValue("high");
  });

  test("a new chat keeps the relay mode the composer is in", async ({ page, request }) => {
    const firstConversationId = await startConversation(page, { provider: "github", model: "auto" });
    await selectComposerOption(page, "#mode-select", "plan");
    // The composer polls the conversation, so a GET that started before the
    // preference PATCH landed can still show the previous mode. Wait for the
    // server to have it before moving on.
    await expect.poll(async () => {
      const stored = await request.get(`/api/conversation/${encodeURIComponent(firstConversationId)}`, { headers });
      return (await stored.json()).preferredRelayMode;
    }).toBe("plan");
    await expect(page.locator("#mode-select")).toHaveValue("plan");

    // Bootstrap writes the new conversation's preferences, so a mode it does
    // not know about would come back as the default and reset the composer.
    const conversationId = await startCursorGrokConversation(page);
    await expect(page.locator("#mode-select")).toHaveValue("plan");

    const stored = await request.get(`/api/conversation/${encodeURIComponent(conversationId)}`, { headers });
    expect((await stored.json()).preferredRelayMode).toBe("plan");
  });

  test("an abandoned new chat does not change the open conversation", async ({ page }) => {
    await startConversation(page, { provider: "cursor", model: "grok-4.5", reasoning: "medium" });
    await expect(page.locator("#reasoning-effort-select")).toHaveValue("medium");

    await openNewChatModal(page);
    await page.locator("#new-conversation-provider-select").selectOption("cursor");
    await page.locator("#new-conversation-model-select").selectOption("grok-4.5");
    await page.locator("#new-conversation-reasoning-select").selectOption("high");
    await page.locator("#new-conversation-model-modal button:has-text('Cancel')").click();
    await expect(page.locator("#new-conversation-model-modal")).not.toHaveClass(/visible/);

    // The composer polls the open conversation, so a leaked effort surfaces
    // within a second rather than immediately.
    await page.waitForTimeout(1500);
    await expect(page.locator("#reasoning-effort-select")).toHaveValue("medium");
    expect(await page.evaluate(() => localStorage.getItem("copilot_selected_reasoning_effort"))).toBe("medium");
  });

  test("a model that cannot turn reasoning off labels none as the provider default", async ({ page }) => {
    await openNewChatModal(page);
    await page.locator("#new-conversation-provider-select").selectOption("cursor");
    await page.locator("#new-conversation-model-select").selectOption("grok-4.5");

    const reasoning = page.locator("#new-conversation-reasoning-select");
    // grok-4.5 has an effort parameter with no 'none' value, so 'none' means
    // "whatever the model does by default".
    await expect(reasoning.locator("option[value='none']")).toHaveText("default");
    await expect(reasoning.locator("option[value='high']")).toHaveText("high");
  });
});

// The Claude provider's Ultracode tier: derived from xhigh capability, shown
// with its display label, and never the silent default. The stored efforts
// mirror what SDK discovery persists (bare EffortLevel lists — 'none' and
// 'ultracode' are added by the settings/catalog layers).
const CLAUDE_SETTINGS = {
  claude_enabled: "true",
  claude_model: "claude-opus-5",
  claude_models: JSON.stringify(["claude-opus-5", "claude-haiku-4-5-20251001"]),
  claude_model_efforts: JSON.stringify({
    "claude-opus-5": ["low", "medium", "high", "xhigh", "max"],
    "claude-haiku-4-5-20251001": ["low", "medium", "high"],
  }),
};

test.describe("New Chat offers Ultracode only on xhigh-capable Claude models", () => {
  const token = relayToken();
  let db = null;

  test.beforeAll(() => {
    db = new Database(relayDbPath());
    const now = new Date().toISOString();
    const upsert = db.prepare(`
      INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    for (const [key, value] of Object.entries(CLAUDE_SETTINGS)) upsert.run(key, value, now);
  });

  test.afterAll(() => {
    if (!db) return;
    const remove = db.prepare(`DELETE FROM app_settings WHERE key = ?`);
    for (const key of Object.keys(CLAUDE_SETTINGS)) remove.run(key);
    db.close();
    db = null;
  });

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.removeItem("copilot_selected_model");
      localStorage.removeItem("copilot_selected_reasoning_effort");
      localStorage.removeItem("copilot_new_chat_cwd");
    });
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await page.waitForLoadState("networkidle");
  });

  test("the ladder ends in a labelled Ultracode option that is not preselected", async ({ page }) => {
    await expect(page.locator("#new-conv-btn")).toBeEnabled();
    await page.locator("#new-conv-btn").click();
    await expect(page.locator("#new-conversation-model-modal")).toHaveClass(/visible/);
    await page.locator("#new-conversation-provider-select").selectOption("claude");
    await page.locator("#new-conversation-model-select").selectOption("claude-opus-5");

    const reasoning = page.locator("#new-conversation-reasoning-select");
    const ultracode = reasoning.locator("option[value='ultracode']");
    await expect(ultracode).toHaveText(tEn("settingsPickers.effort.ultracode"));
    await expect(reasoning.locator("option").last()).toHaveAttribute("value", "ultracode");
    // The expensive top rung must never be the silent default.
    await expect(reasoning).toHaveValue("low");

    // A model without xhigh support gets no Ultracode rung.
    await page.locator("#new-conversation-model-select").selectOption("claude-haiku-4-5-20251001");
    await expect(reasoning.locator("option[value='high']")).toHaveCount(1);
    await expect(reasoning.locator("option[value='ultracode']")).toHaveCount(0);
    await expect(reasoning.locator("option[value='xhigh']")).toHaveCount(0);
  });
});

// Claude API: the Claude worker on a Console API key. Seeded straight into
// the settings (an invented key; nothing reaches Anthropic: the spec sends no
// turn, and the test relay's Anthropic URL is a dead loopback port). Before
// the key's own list is read, Claude API offers the Claude tab's models.
const CLAUDE_API_SETTINGS = {
  ...CLAUDE_SETTINGS,
  claude_api_key: "e2e-claude-api-key-0000000000",
  claude_api_enabled: "true",
};

test.describe("New Chat starts a Claude API chat, and its composer switches billing", () => {
  const token = relayToken();
  let db = null;
  let bootstrapResponse = null;

  test.beforeAll(() => {
    db = new Database(relayDbPath());
    const now = new Date().toISOString();
    const upsert = db.prepare(`
      INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    for (const [key, value] of Object.entries(CLAUDE_API_SETTINGS)) upsert.run(key, value, now);
  });

  test.afterAll(() => {
    if (!db) return;
    // Its chats would block a key removal through the route: the rows go directly.
    const remove = db.prepare(`DELETE FROM app_settings WHERE key = ?`);
    for (const key of Object.keys(CLAUDE_API_SETTINGS)) remove.run(key);
    db.close();
    db = null;
  });

  test.beforeEach(async ({ page }) => {
    bootstrapResponse = null;
    // The relay's answer to the bootstrap, as the page gets it.
    await page.route("**/api/conversation/bootstrap", async (route) => {
      const response = await route.fetch();
      const text = await response.text();
      try { bootstrapResponse = JSON.parse(text); } catch { bootstrapResponse = null; }
      return route.fulfill({ response, body: text });
    });
    await page.addInitScript(() => {
      localStorage.removeItem("copilot_selected_model");
      localStorage.removeItem("copilot_selected_reasoning_effort");
      localStorage.removeItem("copilot_new_chat_cwd");
    });
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await page.waitForLoadState("networkidle");
  });

  test("the entry, its models and efforts, the lock note, the billing word and the toggle", async ({ page }) => {
    await expect(page.locator("#new-conv-btn")).toBeEnabled();
    await page.locator("#new-conv-btn").click();
    await expect(page.locator("#new-conversation-model-modal")).toHaveClass(/visible/);
    const providers = await page.locator("#new-conversation-provider-select option").evaluateAll(
      (options) => options.map((option) => [option.value, option.textContent]),
    );
    expect(providers).toContainEqual(["claude-api", "Claude API"]);
    expect(providers).toContainEqual(["claude", "Claude SDK"]);
    await page.locator("#new-conversation-provider-select").selectOption("claude-api");
    await expect(page.locator("#new-conversation-provider-help")).toContainText("API key saved in Settings");
    const models = await page.locator("#new-conversation-model-select option").evaluateAll(
      (options) => options.map((option) => option.value),
    );
    expect(models).toEqual(expect.arrayContaining(["claude-opus-5", "claude-haiku-4-5-20251001"]));
    await page.locator("#new-conversation-model-select").selectOption("claude-opus-5");
    // The Claude provider's ladder, Ultracode included and never preselected.
    const reasoning = page.locator("#new-conversation-reasoning-select");
    await expect(reasoning.locator("option[value='ultracode']")).toHaveText(tEn("settingsPickers.effort.ultracode"));
    await expect(reasoning).not.toHaveValue("ultracode");
    await reasoning.selectOption("high");

    await page.locator("#new-conversation-model-confirm").click();
    await expect.poll(() => bootstrapResponse !== null).toBe(true);
    expect(bootstrapResponse?.selectedProviderType).toBe("claude-api");
    expect(bootstrapResponse?.selectedModel).toBe("claude-opus-5");
    const conversationId = String(bootstrapResponse?.conversationId || "");
    const item = page.locator(`.conv-item.active[onclick*="${conversationId}"]`);
    await expect(item).toHaveCount(1);
    await expect(item.locator('.conv-provider-indicator[data-provider="claude-api"]')).toHaveText("Claude API");

    await expect(page.locator("#model-lock-note")).toHaveText(`🔒 ${tEn("sidebar.provider.locked", { provider: "Claude API" })}`);
    await expect(page.locator("#model-lock-note")).toHaveAttribute("data-provider", "claude-api");
    await expect(page.locator("#msg-input")).toHaveAttribute("placeholder", tEn("newChat.models.messagePlaceholder", { provider: "Claude" }));
    await expect(page.locator("#model-select")).toHaveValue("claude-opus-5");
    await expect(page.locator("#reasoning-effort-select")).toHaveValue("high");

    // The billing word at the end of the composer's label, in the key's colour.
    const pill = page.locator('#composer-settings-label [data-field="billing"]');
    await expect(pill).toHaveText(tEn("composer.billing.api"));
    await expect(pill).toHaveAttribute("data-billing", "claude-api");
    await expect(page.locator("#composer-settings-label")).toContainText("🔒");

    // The billing toggle (in the ⚙ panel): on the key, the subscription one press away.
    const toggle = await composerControl(page, "#claude-billing-toggle");
    await expect(toggle).toBeVisible();
    await expect(toggle.locator('[data-billing="claude-api"]')).toHaveAttribute("aria-pressed", "true");
    await expect(toggle.locator('[data-billing="claude"]')).toHaveAttribute("aria-pressed", "false");
    await expect(toggle.locator('[data-billing="claude"]')).not.toHaveAttribute("aria-disabled", "true");

    // To the subscription: the chat, its note, its billing word and its toggle follow.
    await toggle.locator('[data-billing="claude"]').click();
    await expect(toggle.locator('[data-billing="claude"]')).toHaveAttribute("aria-pressed", "true");
    await expect(pill).toHaveText(tEn("composer.billing.code"));
    await expect(page.locator("#model-lock-note")).toHaveText(`🔒 ${tEn("sidebar.provider.locked", { provider: "Claude SDK" })}`);
    await expect(page.locator("#model-lock-note")).toHaveAttribute("data-provider", "claude");
    await expect(item.locator('.conv-provider-indicator[data-provider="claude"]')).toHaveText("Claude");
    await expect(page.locator(".msg.assistant", { hasText: "runs on the Claude subscription from the next turn" })).toHaveCount(1);

    // And back to the key: the first turn there costs more, and the toggle says so.
    await toggle.locator('[data-billing="claude-api"]').click();
    await expect(toggle.locator('[data-billing="claude-api"]')).toHaveAttribute("aria-pressed", "true");
    await expect(toggle.locator(".claude-billing-status")).toContainText("no prompt cache and costs more");
    await expect(page.locator("#model-lock-note")).toHaveText(`🔒 ${tEn("sidebar.provider.locked", { provider: "Claude API" })}`);
  });

  test("a Claude chat on the subscription offers the key only while Claude API is on", async ({ page, request }) => {
    const headers = { Authorization: `Bearer ${token}` };
    await expect(page.locator("#new-conv-btn")).toBeEnabled();
    await page.locator("#new-conv-btn").click();
    await page.locator("#new-conversation-provider-select").selectOption("claude");
    await page.locator("#new-conversation-model-select").selectOption("claude-opus-5");
    await page.locator("#new-conversation-model-confirm").click();
    await expect.poll(() => bootstrapResponse !== null).toBe(true);
    expect(bootstrapResponse?.selectedProviderType).toBe("claude");
    const pill = page.locator('#composer-settings-label [data-field="billing"]');
    await expect(pill).toHaveText(tEn("composer.billing.code"));
    await expect(pill).toHaveAttribute("title", tEn("composer.billing.codeTitle"));
    // A tight label stacks the model over "effort · mode · Code"; a wide one keeps one line.
    const lineTops = () => page.evaluate(() => {
      const top = (selector) => document.querySelector(`#composer-settings-label ${selector}`).getBoundingClientRect().top;
      return { model: top(".composer-settings-line-model"), rest: top(".composer-settings-line-rest") };
    });
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 360, height: 800 });
    await expect.poll(async () => { const tops = await lineTops(); return tops.rest - tops.model; }).toBeGreaterThan(6);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect.poll(async () => { const tops = await lineTops(); return Math.abs(tops.rest - tops.model); }).toBeLessThan(2);
    if (viewport) await page.setViewportSize(viewport);
    // A tap on the word opens the ⚙ panel at the Billing field.
    await pill.click();
    await expect(page.locator("#composer-settings")).toBeVisible();
    await expect(page.locator('#claude-billing-toggle [data-billing="claude"]')).toBeFocused();
    const toggle = await composerControl(page, "#claude-billing-toggle");
    await expect(toggle).toBeVisible();
    await expect(toggle.locator('[data-billing="claude"]')).toHaveAttribute("aria-pressed", "true");

    // Claude API switched off (the tab's switch, from another page): the
    // settings event takes the toggle away.
    try {
      expect((await request.post("/api/settings/claude-api", { headers, data: { enabled: false } })).ok()).toBe(true);
      await expect(toggle).toBeHidden();
      await expect(pill).toHaveCount(0);
    } finally {
      // On again; its model discovery goes to the harness's dead loopback port.
      await request.post("/api/settings/claude-api", { headers, data: { enabled: true } });
    }
    await expect(toggle).toBeVisible();
    await expect(pill).toBeVisible();
  });
});

import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { createApiClient } from "../shared/worker-runtime/api-client.mjs";
import { runDirectImageTurn, shouldUseDirectImageApi } from "../shared/worker-runtime/direct-image-turn.mjs";
import { estimateQwenImageCost } from "../shared/qwen-image-prices.mjs";
import { QWEN_IMAGE_MODERATION_NOTE } from "../server/services/image-provider-qwen.mjs";
import { closeComposerSettings, selectComposerOption } from "./composer-settings-helpers.mjs";
import { FAKE_QWEN_COLOURS, FAKE_QWEN_KEY, FAKE_QWEN_MODEL, FAKE_QWEN_WORKSPACE, startFakeQwenImages } from "./fake-qwen-images.mjs";
import { qwenFakeOverrides } from "./qwen-fake-preload.mjs";
import { sleep, startRelayServer } from "./relay-server-harness.mjs";
import { createFakeWorker, settleFakeWorkers } from "./helpers/fake-worker.mjs";
import { tEn } from "./i18n-en.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

/**
 * Qwen Image sessions end to end (docs/plans/qwen-image.md, QWEN-8): the
 * key and workspace in Settings → Providers → Qwen Image on a relay where
 * nothing else is on (it is not "setup required"), a Qwen chat from New
 * Chat, a 1K generation, a second turn that edits the first result
 * (`consistent_edit`), an edit with a transparent background (`force_rgba`,
 * consistent edit off, and the reply says so), a rate limit the relay tries
 * once more, a moderation refusal, and the daily cap reached.
 *
 * Model Studio is a fake on a loopback port (tests/fake-qwen-images.mjs):
 * the async task API (create, poll PENDING → RUNNING → SUCCEEDED, the result
 * download). The relay is pointed at it by tests/qwen-fake-preload.mjs, the
 * only writer of the relay's test hook. Nothing leaves the machine.
 *
 * The relay is its own (one relay and one fake for the file, the steps in
 * order), with Copilot off. It runs no worker: the spec takes each image
 * turn off the queue as the chat's worker (helpers/fake-worker.mjs) and runs
 * it with the workers' own image path (shared/worker-runtime/direct-image-turn.mjs),
 * which hands it to the relay's execute route; the relay creates the task,
 * polls it every 3 s, downloads the image and books it. No turn reaches a
 * model.
 */

// --- Selectors (one place to adjust) ------------------------------------
const SEL = Object.freeze({
  // Settings → Providers → Qwen Image
  qwenPanel: "#settings-provider-panel-qwen",
  qwenKey: "#qwen-image-key-input",
  qwenWorkspace: "#qwen-image-workspace-input",
  qwenRegion: "#qwen-image-region-select",
  qwenScope: "#qwen-image-scope-select",
  qwenFrankfurtNote: "#qwen-image-frankfurt-note",
  qwenSave: "#qwen-image-save-btn",
  qwenTest: "#qwen-image-test-btn",
  qwenToggle: "#qwen-image-enabled-toggle",
  qwenStatus: "#qwen-image-settings-status",
  // The empty screen and New Chat in their setup state.
  emptyHeading: ".empty-state h3",
  newChatButton: "#new-conv-btn",
  newChatModal: "#new-conversation-model-modal",
  newChatSetupNote: "#new-conversation-setup-note",
  newChatProvider: "#new-conversation-provider-select",
  newChatModel: "#new-conversation-model-select",
  newChatConfirm: "#new-conversation-model-confirm",
  // The composer (the ⚙ panel holds the selects)
  composerModel: "#model-select",
  quality: "#reasoning-effort-select",
  size: "#context-tier-select",
  format: "#image-format-select",
  background: "#image-background-select",
  promptExtend: "#image-prompt-extend-select",
  editTarget: "#image-edit-target",
  messageInput: "#msg-input",
  send: "#send-btn",
  spendBanner: "#openai-image-spend-banner",
  // The reply's image (the live bubble is a `.msg.assistant` too).
  replyMessage: ".msg.assistant:not(#thinking-indicator)",
  replyImage: ".msg-attachment-image img",
});

const SIZE_1K = "1024x1024";
// The adapter polls every 3 s and the fake ends a task at its second poll.
const TURN_TIMEOUT_MS = 60_000;
// International scope (D2's default): $0.012 per 1K output, $0.008 per input image.
const GENERATE_1K_USD = estimateQwenImageCost({ count: 1, inputImages: 0, size: SIZE_1K, scope: "international" }).costUsd;
const EDIT_1K_USD = estimateQwenImageCost({ count: 1, inputImages: 1, size: SIZE_1K, scope: "international" }).costUsd;

test.describe("Qwen Image sessions", () => {
  test.describe.configure({ mode: "serial", timeout: 150_000 });

  let fake = null;
  let relay = null;
  const onRelay = { baseUrl: () => relay.baseUrl, token: () => relay.token };
  // The Qwen chat the steps share.
  let conversationId = "";
  // What the steps have booked so far.
  let bookedUsd = 0;
  // The relay mode the composer sends with (the API send uses the same).
  let composerRelayMode = "";

  async function api(route, { method = "GET", body } = {}) {
    const response = await fetch(`${relay.baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${relay.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, payload };
  }

  /** Today's Qwen spend (GET /api/image-usage, its `qwen` part). */
  const qwenUsage = async () => {
    const answer = await api("/api/image-usage");
    expect(answer.status, JSON.stringify(answer.payload)).toBe(200);
    return answer.payload?.qwen || null;
  };

  const chatWorker = () => createFakeWorker({ ...onRelay, sessionId: conversationId, conversationId });

  /** The chat's next queued image row, taken and run as its session worker runs it. */
  async function takeImageTurn({ timeoutMs = TURN_TIMEOUT_MS } = {}) {
    const worker = chatWorker();
    const client = createApiClient({ serverUrl: relay.baseUrl, token: relay.token, getHeaders: () => worker.headers });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const message = (await worker.poll()).payload?.message || null;
      if (message) {
        if (!shouldUseDirectImageApi(message)) {
          throw new Error(`Not an image turn: provider ${message.providerType}, model ${message.providerModel || message.model}`);
        }
        try {
          const result = await runDirectImageTurn({ api: client, message, requestOptions: { longCall: true } });
          return { message, result };
        } finally {
          worker.release(message.id);
        }
      }
      await sleep(150);
    }
    throw new Error("No image turn was handed out");
  }

  const isPath = (response, pathname, method) => new URL(response.url()).pathname === pathname && response.request().method() === method;

  async function loadApp(page) {
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => typeof window.openSettingsModal === "function" && typeof window.openConversation === "function");
  }

  /** A fresh page on the shared Qwen chat. */
  async function openQwenChat(page) {
    await loadApp(page);
    await page.evaluate((id) => window.openConversation(id), conversationId);
    await expect(page.locator(`.conv-item.active[onclick*="${conversationId}"]`)).toHaveCount(1);
    await expect(page.locator(SEL.composerModel)).toHaveValue(FAKE_QWEN_MODEL);
  }

  /** Clicks Send on what the composer holds: the POST, its body and its answer. */
  async function sendFromComposer(page) {
    const posted = page.waitForResponse((response) => isPath(response, "/api/message", "POST"));
    await expect(page.locator(SEL.send)).toBeEnabled();
    await page.locator(SEL.send).click();
    const response = await posted;
    return { status: response.status(), body: response.request().postDataJSON(), result: await response.json().catch(() => null) };
  }

  const replies = (page) => page.locator(SEL.replyMessage).filter({ has: page.locator(SEL.replyImage) });

  /** The newest reply image's natural size, once it has loaded. */
  const lastReplySize = (page) => replies(page).last().locator(SEL.replyImage).evaluate((img) => (img.complete && img.naturalWidth ? `${img.naturalWidth}x${img.naturalHeight}` : ""));

  /** The newest reply image's colour at its centre (the fake paints a generation and an edit apart). */
  const lastReplyColour = (page) => replies(page).last().locator(SEL.replyImage).evaluate((img) => {
    if (!img.complete || !img.naturalWidth) return null;
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d");
    context.drawImage(img, img.naturalWidth / 2, img.naturalHeight / 2, 1, 1, 0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
  });

  test.beforeAll(async () => {
    fake = await startFakeQwenImages();
    // Copilot off and nothing else set up: Qwen Image is the only provider.
    relay = await startRelayServer({ token: randomUUID(), copilot: false, overrides: qwenFakeOverrides(fake.baseUrl) });
  });

  test.afterAll(async () => {
    if (relay) await relay.stop();
    relay = null;
    if (fake) await fake.close();
    fake = null;
  });

  test("Settings takes the key and the workspace; with Qwen Image on, the relay is no longer \"setup required\"", async ({ page }) => {
    await loadApp(page);
    // Nothing is on yet: the empty screen and New Chat point to Settings.
    await expect(page.locator(SEL.emptyHeading)).toHaveText(tEn("sidebar.empty.setupHeading"));

    const loaded = page.waitForResponse((response) => isPath(response, "/api/settings/qwen", "GET"));
    await page.evaluate(() => window.openSettingsModal("providers", "qwen"));
    await loaded;
    await expect(page.locator(SEL.qwenPanel)).toBeVisible();
    // D2: Singapore and International by default; the Frankfurt sentence.
    await expect(page.locator(SEL.qwenRegion)).toHaveValue("ap-southeast-1");
    await expect(page.locator(SEL.qwenScope)).toHaveValue("international");
    await expect(page.locator(SEL.qwenFrankfurtNote)).toHaveText(tEn("common.qwenFrankfurtGlobal"));
    await expect(page.locator(SEL.qwenToggle)).toBeDisabled();

    await page.locator(SEL.qwenKey).fill(FAKE_QWEN_KEY);
    await page.locator(SEL.qwenWorkspace).fill(FAKE_QWEN_WORKSPACE);
    const saved = page.waitForResponse((response) => isPath(response, "/api/settings/qwen", "POST"));
    await page.locator(SEL.qwenSave).click();
    const savedBody = await (await saved).json();
    expect(savedBody.ok, JSON.stringify(savedBody)).toBe(true);
    expect(savedBody).toEqual(expect.objectContaining({ configured: true, keyStatus: "configured", workspaceId: FAKE_QWEN_WORKSPACE }));
    expect(JSON.stringify(savedBody)).not.toContain(FAKE_QWEN_KEY);
    await expect(page.locator(SEL.qwenKey)).toHaveValue("");

    // Test key: a task id that cannot exist, answered by the fake.
    const tested = page.waitForResponse((response) => isPath(response, "/api/settings/qwen/test", "POST"));
    await page.locator(SEL.qwenTest).click();
    const testBody = await (await tested).json();
    expect(testBody).toEqual(expect.objectContaining({ ok: true, verdict: "accepted" }));
    expect(fake.polls()).toHaveLength(1);
    expect(fake.polls()[0]).toEqual(expect.objectContaining({ knownKey: true, taskStatus: "UNKNOWN" }));

    // Switched on.
    const switched = page.waitForResponse((response) => isPath(response, "/api/settings/qwen", "POST"));
    await expect(page.locator(SEL.qwenToggle)).toBeEnabled();
    await page.locator(SEL.qwenToggle).check();
    const switchedBody = await (await switched).json();
    expect(switchedBody.enabled, JSON.stringify(switchedBody)).toBe(true);
    expect(await page.content()).not.toContain(FAKE_QWEN_KEY);

    // A fresh page: no setup wall, and New Chat offers Qwen Image alone.
    await loadApp(page);
    await expect(page.locator(SEL.emptyHeading)).toHaveText(tEn("sidebar.empty.firstChatHeading"));
    await page.locator(SEL.newChatButton).click();
    await expect(page.locator(SEL.newChatModal)).toHaveClass(/visible/);
    await expect(page.locator(SEL.newChatSetupNote)).toBeHidden();
    await expect(page.locator(SEL.newChatConfirm)).toHaveText(tEn("journal.newChat.start"));
    await expect(page.locator(SEL.newChatProvider)).toHaveValue("qwen-image");
    await expect(page.locator(`${SEL.newChatProvider} option`)).toHaveCount(1);
  });

  test("New Chat starts a Qwen chat; a 1K generation goes through the task API and books its price", async ({ page }) => {
    let bootstrapResponse = null;
    await page.route("**/api/conversation/bootstrap", async (route) => {
      const response = await route.fetch();
      const text = await response.text();
      try { bootstrapResponse = JSON.parse(text); } catch { bootstrapResponse = null; }
      return route.fulfill({ response, body: text });
    });
    await loadApp(page);
    await page.locator(SEL.newChatButton).click();
    await expect(page.locator(SEL.newChatModal)).toHaveClass(/visible/);
    await expect(page.locator(SEL.newChatProvider)).toHaveValue("qwen-image");
    await expect(page.locator(SEL.newChatModel)).toHaveValue(FAKE_QWEN_MODEL);
    await page.locator(SEL.newChatConfirm).click();
    await expect.poll(() => bootstrapResponse !== null).toBe(true);
    expect(bootstrapResponse?.selectedProviderType).toBe("qwen");
    expect(bootstrapResponse?.selectedModel).toBe(FAKE_QWEN_MODEL);
    conversationId = String(bootstrapResponse?.conversationId || "");
    expect(conversationId).toBeTruthy();
    await expect(page.locator(`.conv-item.active[onclick*="${conversationId}"]`)).toHaveCount(1);
    await expect(page.locator(SEL.composerModel)).toHaveValue(FAKE_QWEN_MODEL);

    // The Qwen composer: no quality and no format; Qwen's sizes; prompt
    // rewriting "direct" by default (D4).
    await selectComposerOption(page, SEL.size, SIZE_1K);
    await expect(page.locator(SEL.quality)).toBeHidden();
    await expect(page.locator(SEL.format)).toBeHidden();
    const sizes = await page.locator(`${SEL.size} option`).evaluateAll((options) => options.map((option) => option.value));
    expect(sizes).toEqual(expect.arrayContaining(["auto", SIZE_1K, "2048x2048"]));
    await expect(page.locator(SEL.promptExtend)).toHaveValue("direct");
    await expect(page.locator(SEL.background)).toHaveValue("auto");
    await closeComposerSettings(page);

    const prompt = "A red fox in fresh snow, flat colours";
    await page.locator(SEL.messageInput).fill(prompt);
    const sent = await sendFromComposer(page);
    expect(sent.status, JSON.stringify(sent.result)).toBe(200);
    expect(sent.body.model).toBe(FAKE_QWEN_MODEL);
    expect(sent.body.contextTier).toBe(SIZE_1K);
    composerRelayMode = String(sent.body.relayMode || "");

    const ran = await takeImageTurn();
    expect(ran.message.id).toBe(String(sent.result?.messageId || ""));
    expect(ran.message.imageOperationId).toBeTruthy();
    expect(ran.result).toEqual(expect.objectContaining({ via: "operation", outcome: "completed" }));

    await expect(replies(page)).toHaveCount(1, { timeout: TURN_TIMEOUT_MS });
    await expect.poll(() => lastReplySize(page)).toBe(SIZE_1K);
    await expect.poll(() => lastReplyColour(page)).toEqual([...FAKE_QWEN_COLOURS.generation]);
    await expect(replies(page).last()).toContainText(FAKE_QWEN_MODEL);

    // What Model Studio was asked: one async create, polled to its end, the
    // result fetched without the key.
    const creates = fake.creates();
    expect(creates).toHaveLength(1);
    expect(creates[0]).toEqual(expect.objectContaining({ knownKey: true, asyncHeader: true, status: 200, model: FAKE_QWEN_MODEL, messages: 1, role: "user" }));
    expect(creates[0].parts).toEqual([{ kind: "text", text: expect.stringContaining(prompt) }]);
    expect(creates[0].parameters).toEqual(expect.objectContaining({ size: "1024*1024", n: 1, prompt_extend: true, prompt_extend_mode: "direct" }));
    expect(creates[0].parameters).not.toHaveProperty("negative_prompt");
    expect(creates[0].parameters).not.toHaveProperty("consistent_edit");
    expect(creates[0].parameters).not.toHaveProperty("force_rgba");
    const polls = fake.polls(creates[0].taskId);
    expect(polls.map((poll) => poll.taskStatus)).toEqual(["RUNNING", "SUCCEEDED"]);
    expect(polls.every((poll) => poll.knownKey)).toBe(true);
    const downloads = fake.downloads();
    expect(downloads).toHaveLength(1);
    expect(downloads[0]).toEqual(expect.objectContaining({ status: 200, withKey: false, taskId: creates[0].taskId }));

    // Booked at Qwen's price for one 1K output, on Qwen's own cap.
    bookedUsd += GENERATE_1K_USD;
    await expect.poll(async () => (await qwenUsage())?.spentUsd).toBeCloseTo(bookedUsd, 6);
    expect(GENERATE_1K_USD).toBeCloseTo(0.012, 6);
    const openai = (await api("/api/image-usage")).payload;
    expect(openai.spentUsd ?? 0).toBe(0);
  });

  test("a second turn edits the first result: it goes back as the base, with consistent edit", async ({ page }) => {
    expect(conversationId, "the Qwen chat of the step before").toBeTruthy();
    await openQwenChat(page);
    await expect(replies(page)).toHaveCount(1);
    await replies(page).last().getByRole("button", { name: tEn("explorer.image.edit") }).click();
    await expect(page.locator(SEL.editTarget)).toHaveClass(/visible/);

    const prompt = "The same fox at night under a full moon";
    await page.locator(SEL.messageInput).fill(prompt);
    const sent = await sendFromComposer(page);
    expect(sent.status, JSON.stringify(sent.result)).toBe(200);
    expect(sent.body.imageTarget).toEqual(expect.objectContaining({ messageId: expect.any(String), imageId: expect.any(String) }));

    const ran = await takeImageTurn();
    expect(ran.result).toEqual(expect.objectContaining({ via: "operation", outcome: "completed" }));
    await expect(replies(page)).toHaveCount(2, { timeout: TURN_TIMEOUT_MS });
    await expect.poll(() => lastReplyColour(page)).toEqual([...FAKE_QWEN_COLOURS.edit]);
    await expect(replies(page).last().getByRole("button", { name: tEn("explorer.image.editedFrom") })).toBeVisible();

    // The first result went back first, as the base, then the one text part.
    const creates = fake.creates();
    expect(creates).toHaveLength(2);
    const edit = creates[1];
    expect(edit.status).toBe(200);
    expect(edit.parts).toEqual([
      { kind: "image", form: "data", mime: "image/png", png: { width: 1024, height: 1024 } },
      { kind: "text", text: expect.stringContaining(prompt) },
    ]);
    expect(edit.parameters).toEqual(expect.objectContaining({ consistent_edit: true, prompt_extend_mode: "direct" }));
    expect(edit.parameters).not.toHaveProperty("force_rgba");

    // One 1K output and one input image.
    bookedUsd += EDIT_1K_USD;
    expect(EDIT_1K_USD).toBeCloseTo(0.020, 6);
    await expect.poll(async () => (await qwenUsage())?.spentUsd).toBeCloseTo(bookedUsd, 6);
  });

  test("an edit with a transparent background sends force_rgba, leaves consistent edit out, and says so", async ({ page }) => {
    await openQwenChat(page);
    await expect(replies(page)).toHaveCount(2);
    await replies(page).last().getByRole("button", { name: tEn("explorer.image.edit") }).click();
    await selectComposerOption(page, SEL.background, "transparent");
    await closeComposerSettings(page);

    await page.locator(SEL.messageInput).fill("Cut the fox out on a transparent background");
    const sent = await sendFromComposer(page);
    expect(sent.status, JSON.stringify(sent.result)).toBe(200);

    const ran = await takeImageTurn();
    expect(ran.result).toEqual(expect.objectContaining({ via: "operation", outcome: "completed" }));
    await expect(replies(page)).toHaveCount(3, { timeout: TURN_TIMEOUT_MS });
    await expect(replies(page).last()).toContainText("Transparency asked: consistent edit is off for this turn.");

    const edit = fake.creates()[2];
    expect(edit.status).toBe(200);
    expect(edit.parts.map((part) => part.kind)).toEqual(["image", "text"]);
    expect(edit.parameters).toEqual(expect.objectContaining({ force_rgba: true }));
    expect(edit.parameters).not.toHaveProperty("consistent_edit");

    bookedUsd += EDIT_1K_USD;
    await expect.poll(async () => (await qwenUsage())?.spentUsd).toBeCloseTo(bookedUsd, 6);
    // Back to Auto for the steps after.
    await selectComposerOption(page, SEL.background, "auto");
    await closeComposerSettings(page);
  });

  test("a rate limit (429) is tried once more and the turn completes, booked once", async ({ page }) => {
    await openQwenChat(page);
    await selectComposerOption(page, SEL.size, SIZE_1K);
    await expect(page.locator(SEL.background)).toHaveValue("auto");
    await closeComposerSettings(page);
    fake.throttleNext();

    await page.locator(SEL.messageInput).fill("A lighthouse at dawn, flat colours");
    const sent = await sendFromComposer(page);
    expect(sent.status, JSON.stringify(sent.result)).toBe(200);
    const ran = await takeImageTurn();
    expect(ran.result).toEqual(expect.objectContaining({ via: "operation", outcome: "completed" }));
    await expect(replies(page)).toHaveCount(4, { timeout: TURN_TIMEOUT_MS });

    const [throttled, retried] = fake.creates().slice(3);
    expect(throttled).toEqual(expect.objectContaining({ status: 429, knownKey: true }));
    expect(throttled.taskId).toBeUndefined();
    expect(retried).toEqual(expect.objectContaining({ status: 200 }));
    expect(retried.taskId).toBeTruthy();
    // The runner waits before its one retry.
    expect(retried.at - throttled.at).toBeGreaterThanOrEqual(1500);
    expect(fake.creates()).toHaveLength(5);

    bookedUsd += GENERATE_1K_USD;
    await expect.poll(async () => (await qwenUsage())?.spentUsd).toBeCloseTo(bookedUsd, 6);
  });

  test("a moderation refusal (DataInspectionFailed) ends the turn with its note and books nothing", async ({ page }) => {
    fake.moderateNext();
    const sent = await api("/api/message", {
      method: "POST",
      body: { conversationId, text: "A flagged prompt the fake refuses", model: FAKE_QWEN_MODEL, contextTier: SIZE_1K, ...(composerRelayMode ? { relayMode: composerRelayMode } : {}) },
    });
    expect(sent.status, JSON.stringify(sent.payload)).toBe(200);
    const ran = await takeImageTurn();
    expect(ran.result?.outcome).toBe("terminal");
    const refused = fake.creates().at(-1);
    expect(refused).toEqual(expect.objectContaining({ status: 400 }));
    expect(fake.creates()).toHaveLength(6);
    // The note the chat shows is the relay's own text (no catalog string).
    await openQwenChat(page);
    await expect(page.locator(SEL.replyMessage).last()).toContainText(QWEN_IMAGE_MODERATION_NOTE, { timeout: TURN_TIMEOUT_MS });
    const usage = await qwenUsage();
    expect(usage.spentUsd).toBeCloseTo(bookedUsd, 6);
    expect(usage.reservedUsd ?? 0).toBe(0);
  });

  test("at Qwen's own daily cap a send is refused before anything goes out, with the draft kept", async ({ page }) => {
    // A cap below what the steps booked.
    const capped = await api("/api/settings/qwen", { method: "POST", body: { imageDailyCapUsd: 0.05 } });
    expect(capped.status, JSON.stringify(capped.payload)).toBe(200);
    expect(capped.payload.imageDailyCapUsd).toBe(0.05);
    await expect.poll(async () => (await qwenUsage())?.reached).toBe(true);

    await openQwenChat(page);
    await expect(page.locator(SEL.spendBanner)).toBeVisible();
    await expect(page.locator(SEL.spendBanner)).toHaveAttribute("data-kind", "reached");
    const prompt = "A sailing boat on a calm sea";
    await page.locator(SEL.messageInput).fill(prompt);
    const refused = await sendFromComposer(page);
    expect(refused.status, JSON.stringify(refused.result)).toBe(409);
    expect(refused.result?.code).toBe("QWEN_IMAGE_DAILY_CAP_REACHED");
    await expect(page.locator(SEL.messageInput)).toHaveValue(prompt);

    // Nothing was queued, nothing went to Model Studio.
    const pending = await chatWorker().poll();
    expect(pending.payload?.message ?? null).toBeNull();
    expect(fake.creates()).toHaveLength(6);
    // The OpenAI cap is not touched.
    const usage = (await api("/api/image-usage")).payload;
    expect(usage.reached ?? false).toBe(false);
  });
});

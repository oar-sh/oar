import { DatabaseSync } from "node:sqlite";
import { expect, test, devices } from "@playwright/test";
import { relayToken, relayDbPath } from "./e2e-env.mjs";
import { createFakeWorker, respondAsWorker, settleFakeWorkers, startConversation } from "./helpers/fake-worker.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

// A turn paused at the Claude usage limit, through the relay's own routes and
// its own queue: what the worker posts when the CLI refuses a turn, a message
// the user sends while the pause lasts, Resume now and Cancel. The isolated
// relay runs no Claude worker, so the spec is the worker: it dequeues the row
// with the worker's identity and answers it the way the worker does.

const { defaultBrowserType: _ignored, ...pixel } = devices["Pixel 7"];
test.use({ ...pixel });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withDb(work) {
  const db = new DatabaseSync(relayDbPath());
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function heldRows(conversationId) {
  return withDb((db) => db.prepare(
    `SELECT id, status, next_attempt_at, text FROM queue WHERE conversation_id = ? AND usage_limit_pause IS NOT NULL ORDER BY rowid`,
  ).all(conversationId));
}

function usageLimitRefusal(messageId, resetsAt) {
  return {
    kind: "claude-usage-limit",
    code: "usage-limit",
    stableCode: "claude.usage-limit",
    message: "You've hit your session limit",
    guidance: "The turn carries on by itself after the reset.",
    rateLimitType: "five_hour",
    resetsAt,
    failedAt: new Date().toISOString(),
    queueMessageId: messageId,
  };
}

// The Claude model the chats are pinned to.
const CLAUDE_MODEL = "claude-sonnet-5-5";

// Made as the web client makes a chat (bound to its session from the start),
// then rebound to Claude in the relay's database, pinned to a Claude model as
// a Claude chat is (a send falls back to the chat's pinned model only); its
// worker is a Claude worker (a Claude chat's turn goes only to a worker of
// its kind).
async function seedClaudeConversation(text) {
  const started = await startConversation({ text }, { workerKind: "claude" });
  const conversationId = String(started.conversationId || "");
  withDb((db) => db.prepare(`UPDATE runtime_sessions SET provider_type = 'claude', provider_model = ? WHERE conversation_id = ?`).run(CLAUDE_MODEL, conversationId));
  return { conversationId, messageId: String(started.messageId || ""), sessionId: started.worker.sessionId };
}

/** A send into the Claude chat: answered 200 on its pinned model, queued with it. */
async function sendClaude(request, headers, conversationId, text) {
  const sent = await request.post("/api/message", {
    headers,
    data: { conversationId, text, relayMode: "agent", model: CLAUDE_MODEL },
  });
  expect(sent.status()).toBe(200);
  const body = await sent.json();
  expect({
    ok: body.ok,
    conversationId: body.conversationId,
    runtimeProviderType: body.runtimeProviderType,
    runtimeProviderModel: body.runtimeProviderModel,
    selectedBaseModel: body.selectedBaseModel,
    warning: body.warning,
  }).toEqual({
    ok: true,
    conversationId,
    runtimeProviderType: "claude",
    runtimeProviderModel: CLAUDE_MODEL,
    selectedBaseModel: CLAUDE_MODEL,
    warning: null,
  });
  const messageId = String(body.messageId || "");
  expect(messageId).not.toBe("");
  expect(withDb((db) => db.prepare(`SELECT model FROM queue WHERE id = ?`).get(messageId))?.model).toBe(CLAUDE_MODEL);
  return messageId;
}

/** Dequeue as the conversation's worker; returns the id handed out, or "". */
async function dequeueNext(seed) {
  const worker = createFakeWorker({ sessionId: seed.sessionId, conversationId: seed.conversationId });
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const answer = await worker.poll();
    expect(answer.ok).toBeTruthy();
    const message = answer.payload?.message || null;
    if (message) return String(message.id);
    await sleep(150);
  }
  return "";
}

async function refuse(request, headers, { conversationId, messageId, resetsAt }) {
  const answered = await respondAsWorker(messageId, {
    conversationId,
    text: "You've hit your session limit",
    model: CLAUDE_MODEL,
    mode: "agent",
    terminalError: usageLimitRefusal(messageId, resetsAt),
  });
  expect(answered.ok).toBeTruthy();
  return answered.payload;
}

test("a paused turn holds one follow-up through a message sent meanwhile, and Resume now sends it", async ({ page, request }) => {
  const token = relayToken();
  const headers = { Authorization: `Bearer ${token}` };
  const stamp = Date.now();
  const resetsAt = new Date(Date.now() + 90 * 60 * 1000).toISOString();
  const seed = await seedClaudeConversation(`Pause seed ${stamp}`);
  const { conversationId } = seed;

  try {
    expect(await dequeueNext(seed)).toBe(seed.messageId);
    // Other specs leave queued messages on this relay: the count is compared
    // with what it was, not with zero.
    const queuedBefore = Number((await (await request.get("/api/status", { headers })).json()).pendingCount || 0);
    await refuse(request, headers, { conversationId, messageId: seed.messageId, resetsAt });

    // Paused: one held follow-up, listed by the relay, not counted as queued
    // work, and handed to no worker.
    let held = heldRows(conversationId);
    expect(held.length).toBe(1);
    expect(held[0].status).toBe("pending");
    const listed = await (await request.get("/api/usage-limit", { headers })).json();
    expect(listed.pauses.map((pause) => pause.conversationId)).toContain(conversationId);
    const status = await (await request.get("/api/status", { headers })).json();
    expect(Number(status.pendingCount || 0)).toBe(queuedBefore);
    expect(await dequeueNext(seed)).toBe("");

    // The page shows the pause and when the turn carries on.
    await page.addInitScript((id) => { localStorage.setItem("copilot_last_conv", id); }, conversationId);
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await page.waitForLoadState("networkidle");
    const banner = page.locator("#usage-limit-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("5-hour limit"); // i18n-ignore: shared/claude-usage-limit.mjs's own window label, not planUsage text
    await expect(page.locator(".msg.assistant").last()).toContainText("Paused");

    // A message sent during the pause is an ordinary message: it is delivered
    // at once, ahead of the held follow-up.
    const sentId = await sendClaude(request, headers, conversationId, `Sent during the pause ${stamp}`);
    expect(await dequeueNext(seed)).toBe(sentId);

    // The CLI refuses it as well: still one follow-up, still held.
    await refuse(request, headers, { conversationId, messageId: sentId, resetsAt });
    held = heldRows(conversationId);
    expect(held.length).toBe(1);
    expect(Date.parse(held[0].next_attempt_at)).toBeGreaterThan(Date.now());
    await expect(banner).toBeVisible();

    // Resume now: the banner goes and the follow-up is what the worker gets.
    await banner.getByRole("button", { name: /resume now/i }).click();
    await expect(banner).toBeHidden();
    expect(await dequeueNext(seed)).toBe(held[0].id);
    const after = await (await request.get("/api/usage-limit", { headers })).json();
    expect(after.pauses.map((pause) => pause.conversationId)).not.toContain(conversationId);

    const answered = await respondAsWorker(held[0].id, { conversationId, text: "carried on", model: CLAUDE_MODEL, mode: "agent" });
    expect(answered.ok).toBeTruthy();
    // The answer is where the user looks for it: below what was written
    // during the pause, not above it at the time of the first refusal. On
    // the open page first, then after a reload.
    const readOrder = () => page.locator(".msg").evaluateAll((nodes) => nodes.map((node) => (node.querySelector(".msg-bubble")?.innerText || "").replace(/\s+/g, " ")));
    const expectOrder = async () => {
      await expect(page.locator(".msg.assistant").last()).toContainText("carried on");
      const order = await readOrder();
      const sentAt = order.findIndex((text) => text.includes("Sent during the pause"));
      const followUps = order.filter((text) => text.includes("Automatic message from OAR"));
      const followUpAt = order.findIndex((text) => text.includes("Automatic message from OAR"));
      expect(sentAt).toBeGreaterThan(-1);
      expect(followUps.length).toBe(1);
      expect(followUpAt).toBeGreaterThan(sentAt);
      // It quotes both refused requests, in the order they were sent.
      expect(order[followUpAt]).toContain(`Pause seed ${stamp}`);
      expect(order[followUpAt]).toContain(`Sent during the pause ${stamp}`);
    };
    await expectOrder();
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expectOrder();
  } finally {
    await request.post("/api/usage-limit/cancel", { headers, data: { conversationId } }).catch(() => {});
    await request.post(`/api/conversation/${conversationId}/archive`, { headers }).catch(() => {});
  }
});

test("Cancel drops the held follow-up and nothing is sent at the reset", async ({ page, request }) => {
  const token = relayToken();
  const headers = { Authorization: `Bearer ${token}` };
  const stamp = Date.now();
  const resetsAt = new Date(Date.now() + 90 * 60 * 1000).toISOString();
  const seed = await seedClaudeConversation(`Cancel seed ${stamp}`);
  const { conversationId } = seed;

  try {
    expect(await dequeueNext(seed)).toBe(seed.messageId);
    await refuse(request, headers, { conversationId, messageId: seed.messageId, resetsAt });
    expect(heldRows(conversationId).length).toBe(1);

    await page.addInitScript((id) => { localStorage.setItem("copilot_last_conv", id); }, conversationId);
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await page.waitForLoadState("networkidle");
    const banner = page.locator("#usage-limit-banner");
    await expect(banner).toBeVisible();

    await expect(page.locator(".msg.user").last()).toContainText("Automatic message from OAR");
    await banner.getByRole("button", { name: /cancel/i }).click();
    await expect(banner).toBeHidden();
    expect(heldRows(conversationId).length).toBe(0);
    expect(await dequeueNext(seed)).toBe("");
    // The relay's own message goes with it, on the open page and for good:
    // it was never sent.
    await expect(page.locator(".msg", { hasText: "Automatic message from OAR" })).toHaveCount(0);
    expect(withDb((db) => db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND text LIKE 'Automatic message from OAR%'`).get(conversationId).n)).toBe(0);

    // The conversation is usable again: the next message is delivered.
    const sentId = await sendClaude(request, headers, conversationId, `After the cancel ${stamp}`);
    expect(await dequeueNext(seed)).toBe(sentId);
    await respondAsWorker(sentId, { conversationId, text: "answered", model: CLAUDE_MODEL, mode: "agent" });
  } finally {
    await request.post("/api/usage-limit/cancel", { headers, data: { conversationId } }).catch(() => {});
    await request.post(`/api/conversation/${conversationId}/archive`, { headers }).catch(() => {});
  }
});

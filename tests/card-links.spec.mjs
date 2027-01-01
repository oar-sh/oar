import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { startRelayServer } from "./relay-server-harness.mjs";
import { attemptOf, settleFakeWorkers, startConversation } from "./helpers/fake-worker.mjs";
import { waitForLiveSocket } from "./helpers/browser-signin.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

/**
 * Links in question cards, on two relays of their own: relay A (where the
 * browser is) and relay B, paired both ways.
 *
 * - In a session on A: the card a turn waits on links the http(s) address in
 *   its question, and the ask in 📓 Questions links the one in its Details.
 * - In A's Inbox: an ask about a session on B, listed under B, links the
 *   address in its Details.
 * - Every link opens in a new tab (target, rel) with the address as written;
 *   a javascript: text in the same card is text.
 *
 * No worker runs: the sessions are conversations a message created, and the
 * turn the one card waits on is a message the spec took as the session's
 * worker (helpers/fake-worker.mjs). Every address is made up.
 */

const DESKTOP = { width: 1280, height: 900 };
const PREVIEW = "https://example.com/preview/7?mode=full";
const SCRIPT = "javascript:alert(1)";
const DETAIL = `Preview (made up):\n  ${PREVIEW}.\nNot a link: ${SCRIPT}\n<b>not bold</b>`;

test.describe.serial("links in question cards", () => {
  test.describe.configure({ timeout: 180_000 });

  let relayA = null;
  let relayB = null;
  const suffix = Date.now();
  const sessions = {};

  function apiOf(relay) {
    return async (route, { method = "GET", body } = {}) => {
      const response = await fetch(`${relay.baseUrl}${route}`, {
        method,
        headers: { Authorization: `Bearer ${relay.token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, payload: await response.json().catch(() => null) };
    };
  }
  const apiA = (...args) => apiOf(relayA)(...args);
  const apiB = (...args) => apiOf(relayB)(...args);
  apiA.relay = { baseUrl: () => relayA.baseUrl, token: () => relayA.token };

  async function conversation(api, text) {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload.conversationId;
  }

  async function ask(conversationId, args) {
    const asked = await apiA("/api/remote-relays/tool", { method: "POST", body: { conversationId, action: "ask", args } });
    expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
    expect(asked.payload?.question_id, JSON.stringify(asked.payload)).toBeTruthy();
    return asked.payload.question_id;
  }

  async function openApp(page) {
    await page.setViewportSize(DESKTOP);
    await page.goto(`${relayA.baseUrl}/?token=${encodeURIComponent(relayA.token)}`);
    await page.waitForFunction(() => typeof window.openConversation === "function" && typeof window.toggleInboxView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    // The start is over (it opens a chat or a view of its own until then) and
    // the socket is up: what the test opens next stays open.
    await expect(page.locator("html")).toHaveAttribute("data-app-start", "done", { timeout: 30_000 });
    await waitForLiveSocket(page);
  }

  /** The one link under `host`: the preview address, opening in a new tab. */
  async function expectPreviewLink(host) {
    const links = host.locator("a");
    await expect(links).toHaveCount(1);
    await expect(links).toHaveText(PREVIEW);
    await expect(links).toHaveAttribute("href", PREVIEW);
    await expect(links).toHaveAttribute("target", "_blank");
    await expect(links).toHaveAttribute("rel", "noopener noreferrer");
  }

  test.beforeAll(async () => {
    relayA = await startRelayServer({ token: randomUUID() });
    relayB = await startRelayServer({ token: randomUUID() });
    expect((await apiA("/api/settings/pwa-app-name", { method: "POST", body: { appName: "relay-a" } })).status).toBe(200);
    expect((await apiB("/api/settings/pwa-app-name", { method: "POST", body: { appName: "relay-b" } })).status).toBe(200);
    expect((await apiA("/api/settings/agent-sessions", { method: "POST", body: { enabled: true } })).status).toBe(200);
    expect((await apiA("/api/settings/remote-relays", { method: "POST", body: { publicUrl: relayA.baseUrl } })).status).toBe(200);
    const added = await apiA("/api/remote-relays", { method: "POST", body: { url: relayB.baseUrl, token: relayB.token } });
    expect(added.payload?.ok, JSON.stringify(added.payload)).toBe(true);
    expect(added.payload?.pairedBack, JSON.stringify(added.payload)).toBe(true);
    // On A: a lead whose first message names relay-b (which unlocks it there). On B: the session it asks about.
    sessions.lead = await conversation(apiA, `harbour lead ${suffix}: plan the survey with relay-b`);
    sessions.far = await conversation(apiB, `harbour far ${suffix}`);
  });

  test.afterAll(async () => {
    await Promise.all([relayA?.stop(), relayB?.stop()]);
    relayA = null;
    relayB = null;
  });

  test("in the session: the waiting card's question and the ask's Details link the address, in a new tab; javascript: stays text", async ({ page }) => {
    const { conversationId, messageId, worker } = await startConversation({ text: `harbour card ${suffix}` }, apiA.relay);
    await worker.take(messageId);
    const prompt = `Is the preview right? ${PREVIEW}. Not a link: ${SCRIPT}`;
    const card = await apiA("/api/relay-question", {
      method: "POST",
      body: { ...attemptOf(messageId), queueId: messageId, prompt, choices: ["Yes", "No"], allowFreeform: false, timeout_ms: 600_000 },
    });
    expect(card.status, JSON.stringify(card.payload)).toBe(200);
    const askId = await ask(conversationId, { question: "Publish the preview?", options: ["Publish", "Hold"], detail: DETAIL });

    await openApp(page);
    await page.evaluate((id) => window.openConversation(id), conversationId);

    // The card the turn waits on.
    const body = page.locator(`.relay-question-container[data-question-id="${card.payload.question.id}"] .relay-question-body`);
    await expect(body).toBeVisible();
    await expect(body).toHaveText(prompt);
    await expectPreviewLink(body);

    // The ask, in 📓 Questions: its Details are open there.
    await page.locator("#questions-btn").click();
    const item = page.locator(`#questions-panel .inbox-item[data-item-id="${askId}"]`);
    await expect(item).toBeVisible();
    const detail = item.locator(".inbox-item-detail-text");
    await expect(detail).toBeVisible();
    await expect(detail).toHaveText(DETAIL, { useInnerText: true });
    await expectPreviewLink(detail);
    expect(await detail.evaluate((node) => [node.tagName, getComputedStyle(node).whiteSpace, node.querySelectorAll("*").length])).toEqual(["PRE", "pre-wrap", 1]);
    await expect(item.locator(".inbox-item-question a")).toHaveCount(0);
  });

  test("in the Inbox: a paired relay's ask links the address in its Details, in a new tab; javascript: stays text", async ({ page }) => {
    const askId = await ask(sessions.lead, { relay: "relay-b", session: sessions.far, question: "Publish the preview there?", options: ["Publish", "Hold"], detail: DETAIL });
    // Stored on B: the card A shows is B's.
    const onB = await apiB(`/api/relay-question/${encodeURIComponent(askId)}`);
    expect(onB.payload?.question?.kind, JSON.stringify(onB.payload)).toBe("ask");

    await openApp(page);
    const inbox = page.locator(".inbox-view");
    await expect(async () => {
      if (!(await inbox.isVisible())) await page.evaluate(() => window.toggleInboxView());
      await expect(inbox).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    const there = page.locator('.inbox-relay:has(.inbox-relay-name:text-is("relay-b"))');
    const item = there.locator(`.inbox-item[data-item-id="${askId}"]`);
    await expect(item).toBeVisible({ timeout: 30_000 });
    await expect(item.locator(".inbox-item-relay")).toHaveText("relay-b");
    await item.locator("details.inbox-item-detail summary").click();
    const detail = item.locator(".inbox-item-detail-text");
    await expect(detail).toBeVisible();
    await expect(detail).toHaveText(DETAIL, { useInnerText: true });
    await expectPreviewLink(detail);
    expect(await detail.evaluate((node) => [node.tagName, getComputedStyle(node).whiteSpace, node.querySelectorAll("*").length])).toEqual(["PRE", "pre-wrap", 1]);
    expect(await page.locator(".inbox-view b").count()).toBe(0);
  });
});

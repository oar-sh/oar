import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect, test } from "@playwright/test";

import { sleep, startRelayServer } from "./relay-server-harness.mjs";
import { attemptOf, completeTurn, settleFakeWorkers, startConversation } from "./helpers/fake-worker.mjs";
import { tEn } from "../server/public/app/i18n-test-helper.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

/**
 * Questions that don't block (relay_tool ask) and the Inbox, on two relays
 * of their own: relay A (where the browser is) and relay B, paired one way
 * (A knows B).
 *
 * - The sidebar's Inbox button counts what waits; the Inbox lists it per
 *   relay, newest first; Answer, an option, and Dismiss close an ask; what
 *   closed stays under a divider; the filter narrows to the owner's sessions
 *   or the agents'.
 * - Agent text is plain text: HTML in an ask's detail shows as written.
 * - The asking session gets question_answered as a relay event.
 * - In its session an ask is a 📓 stub that opens 📓 at it, where it is
 *   answered in place; the session is not blocked.
 * - On a phone the Inbox is one column with full-width buttons.
 * - An ask about a session on B, from A's agent: listed in A's Inbox under B.
 *   With B's entry for A at 'read' (a PATCH on B), read-only with popup
 *   buttons and "Open there" (B's person answers it on B); B's session and
 *   A's asker are told. With B's entry for A at 'full' (the default), it is
 *   answered in A's Inbox, over the pairing, with "Open there" beside.
 * - An approval card on B: A's Inbox row says what it is about. With B's
 *   entry for A at 'prompt' (a PATCH on B; an approval needs 'full'), one
 *   "Answer there" and "Open there"; A's badge follows within its ~20 s watch
 *   of B, not the Inbox's minute; with push on A only, A pushes it once
 *   (web-push stubbed: tests/web-push-capture-preload.mjs records the payload).
 *
 * No worker runs: the sessions are conversations a message created, and a
 * "turn" for the one card a turn waits on is a message the spec took off the
 * queue as the session's worker (helpers/fake-worker.mjs).
 */

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const PUSH_CAPTURE_PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), "web-push-capture-preload.mjs");
const XSS_DETAIL = 'Background:\n<img src=x onerror="window.__inboxXss=1"><b>bold?</b>';

test.describe.serial("the Inbox", () => {
  test.describe.configure({ timeout: 180_000 });

  let relayA = null;
  let relayB = null;
  // What relay A's web-push sender would have sent, one JSON line per push.
  let pushCaptureA = "";
  const suffix = Date.now();
  const sessions = {};

  function apiOf(relay) {
    return async (route, { method = "GET", body, headers = {} } = {}) => {
      const response = await fetch(`${relay.baseUrl}${route}`, {
        method,
        headers: { Authorization: `Bearer ${relay.token}`, "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, payload: await response.json().catch(() => null) };
    };
  }
  const apiA = (...args) => apiOf(relayA)(...args);
  const apiB = (...args) => apiOf(relayB)(...args);
  // The same relays, for the workers the spec plays (helpers/fake-worker.mjs).
  apiA.relay = { baseUrl: () => relayA.baseUrl, token: () => relayA.token };
  apiB.relay = { baseUrl: () => relayB.baseUrl, token: () => relayB.token };
  const toolA = (conversationId, action, args = {}) => apiA("/api/remote-relays/tool", { method: "POST", body: { conversationId, action, args } });

  /**
   * B's permission for A (PATCH /api/remote-relays/:id on B): what A's Inbox
   * answers of B's cards over the pairing ('read': none, 'prompt': asks and
   * questions, 'full': approvals too). The default after pairing is 'full'.
   */
  async function permissionOnBForA(permission) {
    const listed = await apiB("/api/remote-relays");
    const entry = (listed.payload?.relays || []).find((relay) => relay.url === relayA.baseUrl);
    expect(entry, JSON.stringify(listed.payload)).toBeTruthy();
    const patched = await apiB(`/api/remote-relays/${encodeURIComponent(entry.id)}`, { method: "PATCH", body: { permission } });
    expect(patched.status, JSON.stringify(patched.payload)).toBe(200);
  }

  // A session no turn runs in, made by a bare first message (the lead's names linux-test).
  async function conversation(api, text, relayMode = "agent") {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode, model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload;
  }

  async function conversationWithRunningTurn(api, text, relayMode = "agent") {
    // Made as the web client makes a chat: bound to its session from the start.
    const { conversationId, messageId, worker } = await startConversation({ text, relayMode }, api.relay);
    await worker.take(messageId);
    return { conversationId, messageId };
  }

  /** The relay events written into a conversation, as their texts. */
  async function eventTexts(api, conversationId) {
    const { payload } = await api(`/api/conversation/${encodeURIComponent(conversationId)}?limit=50`);
    return (payload?.messages || []).filter((message) => message.kind === "relay-event").map((message) => String(message.text || ""));
  }

  async function expectEvent(api, conversationId, pattern) {
    await expect.poll(async () => (await eventTexts(api, conversationId)).some((text) => pattern.test(text)), { timeout: 20_000 }).toBe(true);
  }

  async function openApp(page, viewport, relay = relayA) {
    await page.setViewportSize(viewport);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleInboxView === "function");
  }

  async function openInbox(page) {
    const button = page.locator("#inbox-btn");
    // On screen and the topmost element at its centre: a phone's drawer, or a
    // collapsed desktop sidebar, has to open first.
    const reachable = () => button.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      if (!rect.width || rect.left < 0 || rect.right > window.innerWidth) return false;
      const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return Boolean(top && (top === node || node.contains(top)));
    });
    // The start screen lies over everything until it has faded out: judged
    // under it, the drawer would be toggled shut.
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    // The app may still open the last conversation after the start, and
    // opening one shuts the drawer (and leaves the Inbox): each try opens
    // what is shut again, until the Inbox stays open.
    const inbox = page.locator(".inbox-view");
    await expect(async () => {
      if (!(await inbox.isVisible())) {
        if (!(await reachable())) {
          await page.locator("#sidebar-toggle").click();
          await expect.poll(reachable, { timeout: 3_000 }).toBe(true);
        }
        await button.click({ timeout: 3_000 });
      }
      await expect(inbox).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
  }

  test.beforeAll(async () => {
    relayA = await startRelayServer({
      token: randomUUID(),
      overrides: ({ stateRoot }) => {
        pushCaptureA = path.join(stateRoot, "pushes.jsonl");
        return {
          RELAY_E2E_PUSH_CAPTURE: pushCaptureA,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import=${pathToFileURL(PUSH_CAPTURE_PRELOAD).href}`.trim(),
        };
      },
    });
    relayB = await startRelayServer({ token: randomUUID() });
    expect((await apiA("/api/settings/pwa-app-name", { method: "POST", body: { appName: "win-test" } })).status).toBe(200);
    expect((await apiB("/api/settings/pwa-app-name", { method: "POST", body: { appName: "linux-test" } })).status).toBe(200);
    expect((await apiA("/api/settings/agent-sessions", { method: "POST", body: { enabled: true } })).status).toBe(200);
    // Paired both ways with keys: asks and Inbox reads between the two are
    // the relays' own, verified (origin binding).
    expect((await apiA("/api/settings/remote-relays", { method: "POST", body: { publicUrl: relayA.baseUrl } })).status).toBe(200);
    const added = await apiA("/api/remote-relays", { method: "POST", body: { url: relayB.baseUrl, token: relayB.token } });
    expect(added.payload?.ok, JSON.stringify(added.payload)).toBe(true);
    expect(added.payload?.pairedBack, JSON.stringify(added.payload)).toBe(true);
    // On A: a lead (its first message names linux-test, which unlocks it there),
    // a worker, and a session whose turn waits on a card.
    sessions.lead = (await conversation(apiA, `cache lead ${suffix}: plan the work with linux-test`)).conversationId;
    sessions.worker = (await conversation(apiA, `cache worker ${suffix}`)).conversationId;
    sessions.waiting = await conversationWithRunningTurn(apiA, `theme picker ${suffix}`);
    const card = await apiA("/api/relay-question", {
      method: "POST",
      body: { ...attemptOf(sessions.waiting.messageId), queueId: sessions.waiting.messageId, prompt: "Which theme?", choices: ["Light", "Dark"], allowFreeform: false, timeout_ms: 600_000 },
    });
    expect(card.status, JSON.stringify(card.payload)).toBe(200);
    sessions.cardId = card.payload.question.id;
    // On B: a session A's lead asks about.
    sessions.far = (await conversation(apiB, `far worker ${suffix}`)).conversationId;
  });

  test.afterAll(async () => {
    await Promise.all([relayA?.stop(), relayB?.stop()]);
    relayA = null;
    relayB = null;
  });

  test("desktop: count, list, answer, dismiss, filter; agent text stays text; the askers are told", async ({ page }) => {
    const own = await toolA(sessions.lead, "ask", {
      question: "Which database for the cache?",
      options: ["Postgres", "SQLite"],
      recommendation: "SQLite",
      detail: XSS_DETAIL,
    });
    expect(own.status, JSON.stringify(own.payload)).toBe(200);
    expect(own.payload.status).toBe("pending");
    const behalf = await toolA(sessions.lead, "ask", { session: sessions.worker, question: "May the worker rename the module?" });
    expect(behalf.status, JSON.stringify(behalf.payload)).toBe(200);

    await openApp(page, DESKTOP);
    await expect(page.locator("#inbox-count")).toHaveText("3");
    await openInbox(page);
    const inbox = page.locator(".inbox-view");
    const here = inbox.locator('.inbox-relay[data-relay-id="self"]');
    await expect(here.locator(".inbox-relay-name")).toHaveText("win-test (this relay)");
    await expect(here.locator(".inbox-item")).toHaveCount(3);
    // Newest first: the ask on the worker's behalf, then the lead's, then the card.
    await expect(here.locator(".inbox-item-question").first()).toHaveText("May the worker rename the module?");

    const ownCard = inbox.locator(`.inbox-item[data-item-id="${own.payload.question_id}"]`);
    await expect(ownCard.locator(".inbox-choice.recommended")).toHaveAttribute("data-choice", "SQLite");
    await ownCard.locator("details summary").click();
    await expect(ownCard.locator(".inbox-item-detail-text")).toHaveText(XSS_DETAIL);
    expect(await inbox.locator("img, b").count()).toBe(0);
    expect(await page.evaluate(() => window.__inboxXss)).toBeUndefined();

    // The filter: the worker's session is the owner's too here (a message made it).
    await inbox.locator('[data-inbox-filter="agents"]').click();
    await expect(here.locator(".inbox-item")).toHaveCount(0);
    await inbox.locator('[data-inbox-filter="all"]').click();
    await expect(here.locator(".inbox-item")).toHaveCount(3);
    // A right click on a filter chip puts it back: "who" and Unanswered.
    await inbox.locator('[data-inbox-filter="agents"]').click();
    await inbox.locator('[data-inbox-filter="agents"]').click({ button: "right" });
    await expect(inbox.locator('[data-inbox-filter="all"]')).toHaveAttribute("aria-pressed", "true");
    await inbox.locator('[data-inbox-view="unanswered"]').click();
    await inbox.locator('[data-inbox-view="unanswered"]').click({ button: "right" });
    await expect(inbox.locator('[data-inbox-view="unanswered"]')).toHaveAttribute("aria-pressed", "false");
    await expect(here.locator(".inbox-item")).toHaveCount(3);

    // Answer with the recommended option: it moves under the divider.
    await ownCard.locator(".inbox-choice.recommended").click();
    await expect(page.locator("#inbox-count")).toHaveText("2");
    await expect(here.locator(".inbox-divider")).toHaveText(tEn("inbox.divider.lastDay"));
    await expect(inbox.locator(`.inbox-item[data-item-id="${own.payload.question_id}"] .inbox-item-outcome`)).toHaveText("Answered: SQLite");
    await expectEvent(apiA, sessions.lead, /question_answered \(question_id ask_[0-9a-f]+\) "Which database for the cache\?" → the user answered "SQLite"/);

    // Dismiss the one asked on the worker's behalf: the worker and the lead hear of it.
    await inbox.locator(`.inbox-item[data-item-id="${behalf.payload.question_id}"] .inbox-dismiss`).click();
    await expect(page.locator("#inbox-count")).toHaveText("1");
    await expectEvent(apiA, sessions.worker, /question_answered .* → the user dismissed it/);
    await expectEvent(apiA, sessions.lead, /"May the worker rename the module\?" → the user dismissed it/);

    // The card a turn waits on, answered from here like in its session.
    const waiting = inbox.locator(`.inbox-item[data-item-id="${sessions.cardId}"]`);
    await expect(waiting.locator(".inbox-item-kind")).toHaveText(tEn("inbox.card.sessionWaits", { kind: tEn("inbox.kind.question") }));
    await waiting.locator('.inbox-choice[data-choice="Dark"]').click();
    await expect(page.locator("#inbox-count")).toHaveText("");
    const answered = await apiA(`/api/relay-question/${encodeURIComponent(sessions.cardId)}`);
    expect(answered.payload.question.status).toBe("answered");
    expect(answered.payload.question.answer).toBe("Dark");
  });

  test("the Inbox opens at the top, and comes back where it was left", async ({ page }, testInfo) => {
    // A short window: the Inbox overflows, so there is a scroll height to
    // remember. A long session is open first and scrolled down, as it is
    // when the Inbox is used: its height must not become the Inbox's.
    // Bound to its session from the start, so it takes more messages.
    let queued = await startConversation({ text: `long chat ${suffix}` }, apiA.relay);
    const long = queued.conversationId;
    for (let turn = 0; turn < 8; turn += 1) {
      // Each turn taken and answered by the session's worker.
      expect((await completeTurn(queued, { text: `reply ${turn}`, model: "gpt-5.4-mini", mode: "agent" }, { ...apiA.relay, stay: true })).status).toBe(200);
      const next = await apiA("/api/message", { method: "POST", body: { conversationId: long, text: `message ${turn}`, relayMode: "agent", model: "gpt-5.4-mini" } });
      expect(next.status, JSON.stringify(next.payload)).toBe(200);
      queued = next.payload;
    }
    await page.addInitScript((id) => { window.localStorage.setItem("copilot_last_conv", id); }, long);
    await openApp(page, { width: 1280, height: 360 });
    const messages = page.locator("#messages");
    await expect.poll(() => messages.locator("[data-message-id]").count()).toBeGreaterThan(10);
    await messages.evaluate((node) => { node.scrollTop = 300; });
    expect(await messages.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await openInbox(page);
    expect(await messages.evaluate((node) => node.scrollTop)).toBe(0);
    await page.screenshot({ path: testInfo.outputPath("inbox-opens-at-top.png") });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await page.screenshot({ path: testInfo.outputPath("inbox-opens-at-top-light.png") });
    await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));
    await messages.evaluate((node) => { node.scrollTop = 120; });
    const kept = await messages.evaluate((node) => node.scrollTop);
    expect(kept).toBeGreaterThan(0);
    // The button again leaves the Inbox; opening it once more finds the height.
    await page.locator("#inbox-btn").click();
    await expect(page.locator(".inbox-view")).toHaveCount(0);
    await openInbox(page);
    await expect.poll(() => messages.evaluate((node) => node.scrollTop)).toBe(kept);
  });

  test("in its session an ask is a 📓 stub; 📓 answers it in place and the session is not blocked", async ({ page }) => {
    const asked = await toolA(sessions.worker, "ask", { question: "Keep the old API for a release?", options: ["Yes", "No"] });
    expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
    await page.addInitScript((id) => { window.localStorage.setItem("copilot_last_conv", id); }, sessions.worker);
    await openApp(page, DESKTOP);
    // Its stub: in the live bubble when the session's message was handed out
    // already (a turn ran when it asked), else standing alone at the end.
    const listed = await apiA(`/api/relay-asks?conversationId=${encodeURIComponent(sessions.worker)}`);
    const queueId = listed.payload?.asks?.find((entry) => entry.id === asked.payload.question_id)?.queueId || null;
    const stub = page.locator(`${queueId ? `:is(#thinking-indicator[data-message-id="${queueId}"], .msg.assistant[data-source-message-id="${queueId}"])` : ".relay-ask-stub-container"} .msg-ask-stub[data-ask-id="${asked.payload.question_id}"]`);
    await expect(stub).toHaveText("📓 Question for you");
    await expect(page.locator(".msg-ask-stub")).toHaveCount(1);
    await expect(page.locator(".relay-ask-container")).toHaveCount(0);
    await expect(page.locator("#input-area")).toBeVisible();
    await stub.click();
    const card = page.locator(`#questions-panel .inbox-item[data-item-id="${asked.payload.question_id}"]`);
    await expect(card).toBeVisible();
    await expect(card.locator(".inbox-item-kind")).toHaveText(tEn("inbox.ask.labelPanel"));
    await card.locator(".inbox-answer-text").fill("Yes, until 2.0");
    await card.locator(".inbox-answer").click();
    await expect(card.locator(".inbox-item-outcome")).toHaveText("Answered: Yes, until 2.0");
    // Closed: in its turn's bubble the stub says so; a standalone line goes.
    if (queueId) await expect(stub).toHaveText("📓 Answered: Yes, until 2.0");
    else await expect(stub).toHaveCount(0);
    // Typed text that is no option carries none.
    await expectEvent(apiA, sessions.worker, /"Keep the old API for a release\?" → the user answered "Yes, until 2\.0" \(via relay "win-test"\)$/m);
  });

  test("phone: one column, buttons the full width", async ({ page }) => {
    const asked = await toolA(sessions.lead, "ask", { question: "Ship on Friday?", options: ["Yes", "No"], urgency: "now" });
    expect(asked.status).toBe(200);
    await openApp(page, PHONE);
    await openInbox(page);
    const item = page.locator(`.inbox-item[data-item-id="${asked.payload.question_id}"]`);
    await expect(item.locator(".inbox-item-urgent")).toHaveText(tEn("inbox.card.urgent"));
    // Measured in one go: the Inbox draws its list anew when the load it
    // started on opening comes back, and a card found before that redraw has
    // no box any more (boundingBox() is null for a node no longer in the page).
    const measure = () => page.evaluate((id) => {
      const card = document.querySelector(`.inbox-view .inbox-item[data-item-id="${id}"]`);
      if (!card?.checkVisibility()) return null;
      const box = (node) => {
        const rect = node.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      };
      const part = (selector) => card.querySelector(selector);
      if (!part('.inbox-choice[data-choice="Yes"]') || !part('.inbox-choice[data-choice="No"]') || !part(".inbox-answer")) return null;
      return {
        card: box(card),
        yes: box(part('.inbox-choice[data-choice="Yes"]')),
        no: box(part('.inbox-choice[data-choice="No"]')),
        answer: box(part(".inbox-answer")),
      };
    }, asked.payload.question_id);
    let boxes = null;
    await expect.poll(async () => (boxes = await measure())).not.toBeNull();
    const { card: itemBox, yes, no, answer } = boxes;
    expect(itemBox.x).toBeGreaterThanOrEqual(0);
    expect(itemBox.x + itemBox.width).toBeLessThanOrEqual(PHONE.width);
    // Stacked, each as wide as the others and nearly the card's width.
    expect(no.y).toBeGreaterThan(yes.y);
    expect(Math.abs(yes.width - no.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(yes.width - answer.width)).toBeLessThanOrEqual(1);
    expect(yes.width).toBeGreaterThan(itemBox.width * 0.8);
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim();
    if (shotDir) {
      // The drawer slides shut once the Inbox opens: shot when it is gone.
      await expect.poll(() => page.evaluate(() => document.getElementById("sidebar").getBoundingClientRect().right <= 0)).toBe(true);
      for (const theme of ["dark", "light"]) {
        await page.evaluate((wanted) => window.updateTheme(wanted), theme);
        // The theme repaints (as questions-panel.spec's shots wait).
        await page.waitForTimeout(150);
        await page.screenshot({ path: `${shotDir}/inbox-phone-${theme}.png` });
      }
      await page.evaluate(() => window.updateTheme("dark"));
    }
    await item.locator('.inbox-choice[data-choice="No"]').click();
    await expect(item.locator(".inbox-item-outcome")).toHaveText("Answered: No");
  });

  test("an ask about a session on a paired relay that A may not answer: listed under it, answered there (popup buttons, \"Open there\"), both sides told", async ({ page }) => {
    const asked = await toolA(sessions.lead, "ask", { relay: "linux-test", session: sessions.far, question: "Run the migration tonight?", options: ["Tonight", "Tomorrow"] });
    expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
    const id = asked.payload.question_id;
    // Stored on B, with its card there.
    const onB = await apiB(`/api/relay-question/${encodeURIComponent(id)}`);
    expect(onB.payload.question.kind).toBe("ask");
    expect(onB.payload.question.askedBy.relay).toBe("win-test");
    // B lets A read only (PATCH on B, after the ask exists): A's Inbox answers nothing of B's.
    await permissionOnBForA("read");

    await openApp(page, DESKTOP);
    await openInbox(page);
    const there = page.locator('.inbox-relay:has(.inbox-relay-name:text-is("linux-test"))');
    const item = there.locator(`.inbox-item[data-item-id="${id}"]`);
    await expect(item).toBeVisible();
    await expect(item.locator(".inbox-item-relay")).toHaveText("linux-test");
    await expect(item.locator(".inbox-item-question")).toHaveText("Run the migration tonight?");
    // A paired relay's ask is answered there, by its person. B's page takes
    // ?answer= (capabilities.answerLink, stored when A added B): one button
    // per option opens B's page in a popup with it preselected; nothing is
    // answered from here.
    const choices = item.locator('button[data-inbox-action="answer-there"]');
    await expect(choices).toHaveText(["Tonight", "Tomorrow"]);
    for (const choice of await choices.all()) {
      await expect(choice).toHaveAttribute("data-inbox-action", "answer-there");
      await expect(choice).toHaveClass(/inbox-answer-there-choice/);
    }
    await expect(item.locator(".inbox-answer-there-hint")).toHaveText("answers on linux-test");
    await expect(item.locator(".inbox-answer-text")).toHaveCount(0);
    const open = item.locator(".inbox-open-there-button");
    await expect(open).toHaveText(tEn("common.action.openThere"));
    await expect(open).toHaveAttribute("href", `${relayB.baseUrl}/?conv=${sessions.far}`);
    await expect(open).toHaveAttribute("target", "_blank");
    await permissionOnBForA("full");

    // Answered on B by its person; A's Inbox follows.
    const answered = await apiB(`/api/relay-question/${encodeURIComponent(id)}/answer`, { method: "POST", body: { choice: "Tomorrow", answer: "" } });
    expect(answered.status, JSON.stringify(answered.payload)).toBe(200);
    await page.evaluate(() => window.toggleInboxView()).catch(() => {});
    await openInbox(page);
    await expect(item.locator(".inbox-item-outcome")).toHaveText(/^Answered: Tomorrow/, { timeout: 20_000 });
    await expect(item.locator(".inbox-open-there-button")).toHaveCount(0);

    const after = await apiB(`/api/relay-question/${encodeURIComponent(id)}`);
    expect(after.payload.question.status).toBe("answered");
    await expectEvent(apiB, sessions.far, /"Run the migration tonight\?" → the user answered "Tomorrow"/);
    // A's lead learns it through the link (a fetch every few seconds).
    await expectEvent(apiA, sessions.lead, /linux-test · session .*question_answered \(question_id ask_[0-9a-f]+\) "Run the migration tonight\?" → the user answered "Tomorrow"/);
    // No agent answers it: not A's with answer_question.
    const byTool = await toolA(sessions.lead, "answer_question", { relay: "linux-test", question_id: id, choices: ["Tonight"] });
    expect(byTool.status).toBe(403);
  });

  test("an ask about a session on a paired relay that lets A answer: answered in A's Inbox over the pairing, \"Open there\" beside, both sides told", async ({ page }) => {
    // B's entry for A is at 'full' (the default after pairing; the test before sets it back).
    const asked = await toolA(sessions.lead, "ask", { relay: "linux-test", session: sessions.far, question: "Rotate the logs now?", options: ["Now", "Later"] });
    expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
    const id = asked.payload.question_id;

    await openApp(page, DESKTOP);
    await openInbox(page);
    const there = page.locator('.inbox-relay:has(.inbox-relay-name:text-is("linux-test"))');
    await expect(there.locator(".inbox-relay-state")).toHaveText(tEn("inbox.paired.online"));
    const item = there.locator(`.inbox-item[data-item-id="${id}"]`);
    await expect(item).toBeVisible();
    await expect(item.locator(".inbox-item-relay-state")).toHaveText(tEn("inbox.paired.online"));
    // Answered here: its own buttons and field, no popup buttons; "Open there" as a link beside.
    await expect(item.locator('button[data-inbox-action="answer-there"]')).toHaveCount(0);
    await expect(item.locator(".inbox-answer-text")).toHaveCount(1);
    await expect(item.locator(".inbox-open-there-link")).toHaveAttribute("href", `${relayB.baseUrl}/?conv=${sessions.far}`);
    const choice = item.locator('button.inbox-choice[data-choice="Now"]');
    await expect(choice).toHaveAttribute("data-relay-id", /.+/);
    await choice.click();
    await expect(item.locator(".inbox-item-outcome")).toHaveText(/^Answered: Now/, { timeout: 20_000 });

    // B holds the card and took the answer, as from A.
    const after = await apiB(`/api/relay-question/${encodeURIComponent(id)}`);
    expect(after.payload.question.status).toBe("answered");
    expect(after.payload.question.answeredVia).toBe("win-test");
    await expectEvent(apiB, sessions.far, /"Rotate the logs now\?" → the user answered "Now"/);
    await expectEvent(apiA, sessions.lead, /linux-test · session .*question_answered \(question_id ask_[0-9a-f]+\) "Rotate the logs now\?" → the user answered "Now"/);
  });

  // Every change of a question (socket) and the minute's poll draw the Inbox
  // anew; an open Details fold used to come back closed. Made-up texts only.
  test("an open Details fold stays open when the Inbox is drawn again in the background", async ({ page }, testInfo) => {
    const stub = await toolA(sessions.lead, "ask", {
      question: "Approve the plan for the cache layer?",
      options: ["Approve", "Revise"],
      detail: "Plan draft (made up):\n1. Add a read-through cache in front of the store\n2. Expire entries after 10 minutes\n3. Count hits and misses in the status view",
    });
    expect(stub.status, JSON.stringify(stub.payload)).toBe(200);
    const shotDir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim() || testInfo.outputPath();
    let later = 0;
    for (const [name, viewport] of [["desktop", DESKTOP], ["phone", PHONE]]) {
      await openApp(page, viewport);
      await openInbox(page);
      const card = page.locator(`.inbox-item[data-item-id="${stub.payload.question_id}"]`);
      const fold = card.locator("details.inbox-item-detail");
      await card.locator("details summary").click();
      await expect(fold).toHaveAttribute("open", "");
      // Marks this drawing of the card: a re-render replaces the node.
      await card.evaluate((node) => { node.dataset.drawing = "before"; });
      // A background change: another session's question comes in.
      later += 1;
      const other = await toolA(sessions.worker, "ask", { question: `Background question ${later}?` });
      expect(other.status).toBe(200);
      await expect(page.locator(`.inbox-item[data-item-id="${other.payload.question_id}"]`)).toBeVisible();
      await expect(card).not.toHaveAttribute("data-drawing", "before");
      await expect(fold).toHaveAttribute("open", "");
      await expect(card.locator(".inbox-item-detail-text")).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${shotDir}/inbox-details-open-after-update-${name}.png` });
    }
    // Closed by hand, it stays closed through the next update.
    const card = page.locator(`.inbox-item[data-item-id="${stub.payload.question_id}"]`);
    await card.locator("details summary").click();
    await expect(card.locator("details.inbox-item-detail")).not.toHaveAttribute("open", "");
    const last = await toolA(sessions.worker, "ask", { question: "Background question 3?" });
    await expect(page.locator(`.inbox-item[data-item-id="${last.payload.question_id}"]`)).toBeVisible();
    await expect(card.locator("details.inbox-item-detail")).not.toHaveAttribute("open", "");
  });

  // ─── Filters, groups and folds ─────────────────────────────────

  test("Unanswered and This relay narrow the list; a grouped session's ask sits under its group, and Groups picks it", async ({ page }) => {
    // On A: a group of the worker, an ask in it, one outside it answered.
    const grouped = await apiA("/api/conversation-groups", { method: "POST", body: { name: "Harbour survey", conversationIds: [sessions.worker] } });
    expect(grouped.status, JSON.stringify(grouped.payload)).toBe(200);
    const groupId = grouped.payload.group.id;
    const inGroup = await toolA(sessions.worker, "ask", { question: "Survey the north pier first?", options: ["Yes", "No"] });
    expect(inGroup.status, JSON.stringify(inGroup.payload)).toBe(200);
    const done = await toolA(sessions.lead, "ask", { question: "Keep the tide tables?", options: ["Yes", "No"] });
    expect((await apiA(`/api/relay-question/${encodeURIComponent(done.payload.question_id)}/answer`, { method: "POST", body: { answer: "Yes" } })).status).toBe(200);
    // On B: its session in a group of B's; A's Inbox learns it from B.
    expect((await apiB("/api/conversation-groups", { method: "POST", body: { name: "Night shift", conversationIds: [sessions.far] } })).status).toBe(200);
    const far = await toolA(sessions.lead, "ask", { relay: "linux-test", session: sessions.far, question: "Close the lock at dusk?" });
    expect(far.status, JSON.stringify(far.payload)).toBe(200);

    await openApp(page, DESKTOP);
    await openInbox(page);
    const inbox = page.locator(".inbox-view");
    const here = inbox.locator('.inbox-relay[data-relay-id="self"]');
    const there = page.locator('.inbox-relay:has(.inbox-relay-name:text-is("linux-test"))');
    // The grouped ask under its group's sub-section, the rest under "No group".
    const group = here.locator(`.inbox-group[data-group-id="${groupId}"]`);
    await expect(group.locator("h3 .inbox-group-name")).toHaveText("Harbour survey");
    await expect(group.locator(`.inbox-item[data-item-id="${inGroup.payload.question_id}"]`)).toBeVisible();
    await expect(here.locator(".inbox-group.is-no-group h3 .inbox-group-name")).toHaveText(tEn("inbox.sections.noGroup"));
    await expect(here.locator(`.inbox-group.is-no-group .inbox-item[data-item-id="${done.payload.question_id}"]`)).toHaveAttribute("data-status", "answered");
    // B's items are all in one group: no sub-heading there.
    await expect(there.locator(`.inbox-item[data-item-id="${far.payload.question_id}"]`)).toBeVisible();
    await expect(there.locator(".inbox-group")).toHaveCount(0);

    // Unanswered: what closed goes, everywhere.
    const unanswered = inbox.locator('[data-inbox-view="unanswered"]');
    await unanswered.click();
    await expect(unanswered).toHaveAttribute("aria-pressed", "true");
    await expect(inbox.locator('.inbox-item[data-status="answered"], .inbox-item[data-status="dismissed"]')).toHaveCount(0);
    await expect(inbox.locator(".inbox-divider")).toHaveCount(0);
    // This relay: B's section goes.
    const thisRelay = inbox.locator('[data-inbox-view="this-relay"]');
    await thisRelay.click();
    await expect(there).toHaveCount(0);
    await expect(here.locator(`.inbox-item[data-item-id="${inGroup.payload.question_id}"]`)).toBeVisible();
    // Kept across a reload.
    await page.reload();
    await page.waitForFunction(() => typeof window.toggleInboxView === "function");
    await openInbox(page);
    await expect(thisRelay).toHaveAttribute("aria-pressed", "true");
    await expect(there).toHaveCount(0);
    await thisRelay.click();
    await unanswered.click();
    await expect(there).toBeVisible();

    // Groups ▾: one group ticked, only its items; B's group is named with B.
    const picker = inbox.locator("details.inbox-groups-picker");
    await picker.locator("summary").click();
    await expect(picker.locator(".inbox-groups-label", { hasText: "Night shift · linux-test" })).toBeVisible();
    await picker.locator("label.inbox-groups-choice", { hasText: "Harbour survey" }).click();
    await expect(picker.locator("summary")).toHaveText("Groups (1) ▾");
    await expect(picker).toHaveAttribute("open", "");
    // One group left: its items, without a sub-heading.
    await expect(here.locator(`.inbox-item[data-item-id="${inGroup.payload.question_id}"]`)).toBeVisible();
    await expect(here.locator(".inbox-group")).toHaveCount(0);
    await expect.poll(() => here.locator(".inbox-item").evaluateAll((cards) => [...new Set(cards.map((card) => card.dataset.groupId))])).toEqual([groupId]);
    await expect(here.locator(`.inbox-item[data-item-id="${done.payload.question_id}"]`)).toHaveCount(0);
    // B's waiting asks are filtered out, and its section says so instead of vanishing.
    await expect(there.locator(".inbox-item")).toHaveCount(0);
    await expect(there.locator(".inbox-empty")).toHaveText(tEn("inbox.empty.noMatch"));
    // Escape closes the picker; unticked, everything is back.
    await page.keyboard.press("Escape");
    await expect(picker).not.toHaveAttribute("open", "");
    await picker.locator("summary").click();
    await picker.locator("label.inbox-groups-choice", { hasText: "Harbour survey" }).click();
    await expect(picker.locator("summary")).toHaveText(tEn("inbox.filter.groups"));
    await expect(there).toBeVisible();
  });

  test("➖ folds every card to one line, ➕ unfolds them, and a section folds to its heading; the folds survive a reload", async ({ page }) => {
    const asked = await toolA(sessions.lead, "ask", { question: "Paint the bridge railings green?", options: ["Yes", "No"], urgency: "now" });
    expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
    await openApp(page, DESKTOP);
    await openInbox(page);
    const inbox = page.locator(".inbox-view");
    const foldAll = inbox.locator(".inbox-fold-all");
    await expect(foldAll).toHaveText("➖");
    await expect(foldAll).toHaveAttribute("aria-label", tEn("inbox.fold.all"));
    await foldAll.click();
    await expect(foldAll).toHaveText("➕");
    await expect(foldAll).toHaveAttribute("aria-label", tEn("inbox.fold.unfoldAll"));
    await expect(inbox.locator(".inbox-item:not(.is-folded)")).toHaveCount(0);
    const row = inbox.locator(`.inbox-item[data-item-id="${asked.payload.question_id}"] .inbox-item-unfold`);
    await expect(row).toHaveAttribute("aria-expanded", "false");
    await expect(row.locator(".inbox-fold-part")).toHaveText([tEn("inbox.kind.question"), tEn("inbox.card.urgent"), /^(just now|\d+ min)$/, "Paint the bridge railings green?", /cache lead/]);
    await expect(inbox.locator(".inbox-answer-text")).toHaveCount(0);

    await page.reload();
    await page.waitForFunction(() => typeof window.toggleInboxView === "function");
    await openInbox(page);
    await expect(inbox.locator(".inbox-item.is-folded").first()).toBeVisible();
    await expect(inbox.locator(".inbox-item:not(.is-folded)")).toHaveCount(0);
    // One unfolded by its row, then ➖ again; ➕ unfolds every card.
    await row.click();
    const card = inbox.locator(`.inbox-item[data-item-id="${asked.payload.question_id}"]`);
    await expect(card.locator(".inbox-answer")).toBeVisible();
    await expect(foldAll).toHaveText("➖");
    await foldAll.click();
    await foldAll.click();
    await expect(inbox.locator(".inbox-item.is-folded")).toHaveCount(0);

    // A relay section folds to its heading and counts.
    const there = page.locator('.inbox-relay:has(.inbox-relay-name:text-is("linux-test"))');
    const chevron = there.locator(".inbox-relay-heading .inbox-section-fold");
    await chevron.click();
    await expect(chevron).toHaveAttribute("aria-expanded", "false");
    await expect(there.locator(".inbox-item")).toHaveCount(0);
    await expect(there.locator(".inbox-section-count")).toHaveText(/waiting|answered/);
    await page.reload();
    await page.waitForFunction(() => typeof window.toggleInboxView === "function");
    await openInbox(page);
    await expect(there.locator(".inbox-relay-heading .inbox-section-fold")).toHaveAttribute("aria-expanded", "false");
    await expect(there.locator(".inbox-item")).toHaveCount(0);
    await there.locator(".inbox-relay-heading .inbox-section-fold").click();
    await expect(there.locator(".inbox-item").first()).toBeVisible();
    // An urgent ask left waiting would turn the badge into the urgent count for the next tests.
    expect((await apiA(`/api/relay-question/${encodeURIComponent(asked.payload.question_id)}/dismiss`, { method: "POST", body: {} })).status).toBe(200);
  });

  // ─── Other relays' approval cards ──────────────────────────────

  /** B knows A too, so an agent on B can act on A (and needs an approval card for it in ask mode). */
  async function pairBWithA() {
    const listed = await apiB("/api/remote-relays");
    if ((listed.payload?.relays || []).some((relay) => relay.url === relayA.baseUrl)) return;
    const added = await apiB("/api/remote-relays", { method: "POST", body: { url: relayA.baseUrl, token: relayA.token, pairBack: false } });
    expect(added.payload?.ok, JSON.stringify(added.payload)).toBe(true);
  }

  /**
   * An agent on B in ask mode asks for a new session on A: B puts an
   * approval card on its turn, and the tool call waits for it. Resolves the
   * card's id, its session and the waiting call.
   */
  async function approvalCardOnB(label) {
    await pairBWithA();
    const turn = await conversationWithRunningTurn(apiB, `${label} ${suffix}: start a docs session on win-test`, "ask");
    const waiting = apiB("/api/remote-relays/tool", {
      method: "POST",
      body: { conversationId: turn.conversationId, action: "create_session", args: { relay: "win-test", title: "Docs pass", text: "Draft the release notes from the merged pull requests" } },
    });
    let id = "";
    await expect.poll(async () => {
      const { payload } = await apiB(`/api/relay-questions?conversationId=${encodeURIComponent(turn.conversationId)}`);
      id = String((payload?.questions || []).find((question) => question.status === "pending")?.id || "");
      return id;
    }, { timeout: 20_000 }).not.toBe("");
    return { id, conversationId: turn.conversationId, waiting };
  }

  async function denyOnB(card) {
    // As B's page answers it: with the session the card belongs to.
    const answered = await apiB(`/api/relay-question/${encodeURIComponent(card.id)}/answer`, { method: "POST", body: { answer: "Deny", sdk_session_id: card.conversationId } });
    expect(answered.status, JSON.stringify(answered.payload)).toBe(200);
    await card.waiting;
  }

  function pushesOfA() {
    try {
      return fs.readFileSync(pushCaptureA, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).payload);
    } catch {
      return [];
    }
  }

  test("an approval card on B: A's row says what it is about, one Answer there and Open there; the badge follows without the minute's poll", async ({ page }) => {
    await openApp(page, DESKTOP);
    const count = page.locator("#inbox-count");
    const countNow = async () => Number((await count.textContent()) || 0) || 0;
    await expect.poll(countNow).toBeGreaterThan(0);
    const before = await countNow();
    const loadedAt = Date.now();

    const card = await approvalCardOnB("docs lead");
    // B lets A answer asks but not approvals (PATCH on B, after the card exists): "Answer there".
    await permissionOnBForA("prompt");
    // A's watch of B (every ~20 s) tells the page; the Inbox's own poll is a minute.
    await expect.poll(countNow, { timeout: 40_000 }).toBe(before + 1);
    expect(Date.now() - loadedAt).toBeLessThan(60_000);

    await openInbox(page);
    const item = page.locator(`.inbox-relay:has(.inbox-relay-name:text-is("linux-test")) .inbox-item[data-item-id="${card.id}"]`);
    await expect(item).toBeVisible();
    await expect(item.locator(".inbox-item-kind")).toHaveText(tEn("inbox.card.sessionWaits", { kind: tEn("inbox.approval.createSession") }));
    await expect(item.locator(".inbox-item-summary")).toHaveText(/^linux-test · New session requested by '.+': Docs pass$/);
    await expect(item.locator(".inbox-open-there-button")).toHaveAttribute("href", `${relayB.baseUrl}/?conv=${card.conversationId}`);
    // B's page takes ?answer= (capabilities.answerLink): the approval gets one
    // "Answer there" (the choice is made on B, never here), not its choices.
    // Its one answer button (the chevron beside its kind folds it).
    const answerThere = item.locator("button[data-inbox-action]");
    await expect(answerThere).toHaveCount(1);
    await expect(answerThere).toHaveText(tEn("inbox.remote.answerThere"));
    await expect(answerThere).toHaveClass(/inbox-answer-there-choice/);
    await expect(answerThere).toHaveAttribute("aria-label", tEn("inbox.remote.answerNewWindow", { relay: "linux-test" }));
    await expect(item.locator(".inbox-answer-there-hint")).toHaveText("answers on linux-test");
    await expect(page.locator(".inbox-view")).not.toContainText("Draft the release notes");
    await permissionOnBForA("full");

    await denyOnB(card);
    await expect.poll(countNow, { timeout: 40_000 }).toBe(before);
  });

  test("push on A only: A pushes B's card once, titled by B, with the link there and no answer buttons", async () => {
    // No browser is open: no device is active, and A's watch runs for its push subscriber.
    const subscribed = await apiA("/api/push/subscribe", {
      method: "POST",
      body: {
        deviceId: `e2e-phone-${suffix}`,
        label: "phone",
        subscription: { endpoint: `https://push.example.test/e2e-phone-${suffix}`, keys: { p256dh: "e2e-p256dh", auth: "e2e-auth" } },
        preferences: { content: { preview: "full" } },
      },
    });
    expect(subscribed.status, JSON.stringify(subscribed.payload)).toBe(200);
    const card = await approvalCardOnB("notes lead");
    const remote = () => pushesOfA().filter((payload) => payload.data?.remoteRelayId);
    await expect.poll(() => remote().length, { timeout: 40_000 }).toBe(1);
    const [payload] = remote();
    expect(payload.title).toBe(tEn('push.remote.approvalTitle', { relay: 'linux-test' }));
    expect(payload.body).toMatch(/^New session requested by '.+': Docs pass$/);
    expect(payload.data.url).toBe(`${relayB.baseUrl}/?conv=${card.conversationId}`);
    expect(payload.data.questionId).toBeUndefined();
    expect(payload.data.choices).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain("Draft the release notes");
    // The next sweeps push it no more.
    await sleep(25_000);
    expect(remote()).toHaveLength(1);
    if (process.env.INBOX_PUSH_PAYLOAD_OUT) fs.writeFileSync(process.env.INBOX_PUSH_PAYLOAD_OUT, `${JSON.stringify(payload, null, 2)}\n`);
    await denyOnB(card);
  });

  // Last in the file: its asks stay pending, which later counts would see.
  test("steady scrolling: an ask added above the reader, or one answered there, does not move what they read", async ({ page }) => {
    const reading = (await conversation(apiA, `harbour survey ${suffix}`)).conversationId;
    const ids = [];
    for (let n = 1; n <= 8; n += 1) {
      const asked = await toolA(reading, "ask", { question: `Survey point ${n}: keep the buoy where it is?`, options: ["Keep", "Move"], detail: `Point ${n} (made up).` });
      expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
      ids.push(asked.payload.question_id);
    }
    await openApp(page, { width: 1280, height: 600 });
    await openInbox(page);
    const messages = page.locator("#messages");
    for (const id of ids) await expect(page.locator(`.inbox-item[data-item-id="${id}"]`)).toBeAttached();
    // Newest first: the middle of the eight is point 4, under point 5. The
    // reader has 10 px of point 4 scrolled past.
    const reader = ids[3];
    const above = ids[4];
    await messages.evaluate((node, id) => {
      const card = node.querySelector(`.inbox-item[data-item-id="${id}"]`);
      node.scrollTop += card.getBoundingClientRect().top - node.getBoundingClientRect().top + 10;
    }, reader);
    const topOf = (id) => page.locator(`.inbox-item[data-item-id="${id}"]`).evaluate((node) => node.getBoundingClientRect().top);
    const firstVisible = () => messages.evaluate((node) => {
      const view = node.getBoundingClientRect();
      return [...node.querySelectorAll(".inbox-item")].find((card) => card.getBoundingClientRect().bottom > view.top + 1)?.dataset.itemId || "";
    });
    expect(await firstVisible()).toBe(reader);
    const before = await topOf(reader);
    // Marks this drawing: a refresh replaces every card.
    await messages.evaluate((node) => { node.querySelector(".inbox-view").dataset.drawing = "before"; });

    // A new ask: listed first, above the reader.
    const added = await toolA(reading, "ask", { question: "Survey point 9: keep the buoy where it is?", options: ["Keep", "Move"] });
    expect(added.status, JSON.stringify(added.payload)).toBe(200);
    await expect(page.locator(`.inbox-item[data-item-id="${added.payload.question_id}"]`)).toBeAttached();
    await expect(page.locator(".inbox-view")).not.toHaveAttribute("data-drawing", "before");
    expect(Math.abs((await topOf(reader)) - before)).toBeLessThanOrEqual(2);

    // The card above the reader is answered (elsewhere): it moves under the
    // divider, and the reader's card stays where it is.
    const answered = await apiA(`/api/relay-question/${encodeURIComponent(above)}/answer`, { method: "POST", body: { choice: "Keep", answer: "Keep" } });
    expect(answered.status, JSON.stringify(answered.payload)).toBe(200);
    await expect(page.locator(`.inbox-item[data-item-id="${above}"]`)).toHaveAttribute("data-status", "answered");
    expect(Math.abs((await topOf(reader)) - before)).toBeLessThanOrEqual(2);
    expect(await firstVisible()).toBe(reader);
  });
});

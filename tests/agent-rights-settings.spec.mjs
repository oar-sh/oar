import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { sleep, startRelayServer } from "./relay-server-harness.mjs";
import { settleFakeWorkers, startConversation } from "./helpers/fake-worker.mjs";
import { escapeRe, tEn } from "./i18n-en.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

/**
 * Agent rights in Settings → Relays → Agent sessions: each right the relay
 * lists with Ask / Always allow, and the sessions a right is allowed for
 * ("Allow for this session" on the right's card), each with Revoke. At a
 * desktop and at a phone width.
 *
 * No model runs here. The spec calls POST /api/remote-relays/tool the way a
 * worker's tool adapter does, with the id of the conversation the "agent"
 * runs in; the card sits on that conversation's turn, a message this process
 * took as its worker (helpers/fake-worker.mjs). A create_session that names a
 * group which is not there asks for the right to create session groups.
 */

const LAYOUTS = {
  desktop: { viewport: { width: 1280, height: 800 } },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};
const CARD_TIMEOUT = 20_000;
const FLOOR = 28;

let relay = null;
const onRelay = { baseUrl: () => relay.baseUrl, token: () => relay.token };

async function api(route, { method = "GET", body } = {}) {
  const response = await fetch(`${relay.baseUrl}${route}`, {
    method,
    headers: { Authorization: `Bearer ${relay.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, payload: await response.json().catch(() => null) };
}

async function pendingCards(conversationId) {
  const { payload } = await api(`/api/relay-questions?status=pending&conversationId=${encodeURIComponent(conversationId)}`);
  return (payload?.questions || []).filter((question) => question?.context?.source === "remote_relay");
}

/**
 * One tool call that may raise cards on the caller's turn: the right's card
 * is answered "Allow for this session", any other (starting sessions here)
 * "Allow", until the call returns.
 */
async function toolAnsweringCards(conversationId, action, args) {
  let settled = false;
  const call = api("/api/remote-relays/tool", { method: "POST", body: { conversationId, action, args } })
    .finally(() => { settled = true; });
  const rightCards = [];
  const deadline = Date.now() + CARD_TIMEOUT * 3;
  while (!settled && Date.now() < deadline) {
    for (const card of await pendingCards(conversationId)) {
      const right = card.context?.variant === "agent_right";
      if (right) rightCards.push(card);
      const answer = right ? "Allow for this session" : "Allow";
      await api(`/api/relay-question/${encodeURIComponent(card.id)}/answer`, {
        method: "POST",
        body: { answer, ...(card.sdkSessionId ? { sdk_session_id: card.sdkSessionId } : {}) },
      });
    }
    await sleep(150);
  }
  return { result: await call, rightCards };
}

/** The page has signed in: the app's own session proof opens /api/status. */
async function waitForSignIn(page) {
  await expect.poll(() => page.evaluate(async () => (await fetch("/api/status", { headers: { "X-OAR-Session-Proof": localStorage.getItem("oar_session_proof") || "" } })).status), { timeout: 30_000 }).toBe(200);
}

async function openRelaysSettings(browser, layout) {
  const context = await browser.newContext(LAYOUTS[layout]);
  const page = await context.newPage();
  await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
  await waitForSignIn(page);
  await page.waitForFunction(() => typeof window.openSettingsModal === "function");
  await page.evaluate(() => window.openSettingsModal("relays"));
  await expect(page.locator("#settings-panel-relays")).toBeVisible();
  await expect(page.locator("#agent-sessions-rights")).toBeVisible();
  return { context, page };
}

const levelRadio = (page, level) => page.locator(`#agent-sessions-rights-levels input[name="agent-right-level-groups"][value="${level}"]`);
// Every right in Settings starts at Ask; the groups right is the one these tests change.
const LEVELS_ASK = { groups: "ask", projects: "ask", slices: "ask", milestones: "ask", pipelines: "ask" };
const groupsChoice = (page, text) => page.getByRole("radiogroup", { name: tEn('claude.right.groups') }).locator(".agent-sessions-right-choice", { hasText: text });

test.describe.serial("agent rights in Settings → Agent sessions", () => {
  test.describe.configure({ timeout: 180_000 });

  const suffix = Date.now();
  let lead = "";
  const leadTitle = `rights lead ${suffix}`;

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    expect((await api("/api/settings/pwa-app-name", { method: "POST", body: { appName: "win-test" } })).status).toBe(200);
    expect((await api("/api/settings/agent-sessions", { method: "POST", body: { enabled: true } })).status).toBe(200);
    // Made while nothing else is queued: the dequeue can only return its message.
    const { conversationId, messageId, worker } = await startConversation({ text: leadTitle }, onRelay);
    await worker.take(messageId);
    lead = conversationId;
  });

  test.afterAll(async () => {
    if (relay) await relay.stop();
    relay = null;
  });

  test("desktop: the groups right shows Ask; Always allow is saved, kept across a reload, and set back", async ({ browser }) => {
    const before = (await api("/api/settings/agent-sessions")).payload;
    expect(before.rights).toEqual({ levels: LEVELS_ASK, grants: [] });

    const { context, page } = await openRelaysSettings(browser, "desktop");
    const rights = page.locator("#agent-sessions-rights");
    await expect(rights).toContainText(tEn("shell.settings.relays.agentRights"));
    await expect(page.locator("#agent-right-label-groups")).toHaveText(tEn('claude.right.groups'));
    await expect(rights).toContainText(tEn('claude.right.alwaysHelp', { help: tEn('claude.right.groupsHelp') }));
    await expect(page.getByRole("radiogroup", { name: tEn('claude.right.groups') })).toBeVisible();
    await expect(levelRadio(page, "ask")).toBeChecked();
    await expect(levelRadio(page, "always")).not.toBeChecked();
    await expect(page.locator("#agent-sessions-rights-grants")).toBeHidden();

    await levelRadio(page, "always").check();
    await expect(page.locator("#agent-sessions-status")).toHaveText(tEn('claude.right.savedAlways', { right: tEn('claude.right.groups') }));
    expect((await api("/api/settings/agent-sessions")).payload.rights.levels).toEqual({ ...LEVELS_ASK, groups: "always" });

    await page.reload();
    await waitForSignIn(page);
    await page.waitForFunction(() => typeof window.openSettingsModal === "function");
    await page.evaluate(() => window.openSettingsModal("relays"));
    await expect(levelRadio(page, "always")).toBeChecked();

    // Changed elsewhere: the open page follows the socket event.
    expect((await api("/api/settings/agent-sessions", { method: "POST", body: { rights: { levels: { groups: "ask" } } } })).status).toBe(200);
    await expect(levelRadio(page, "ask")).toBeChecked();
    await context.close();
  });

  test("desktop: Allow for this session on the card lists the session; Revoke takes it off", async ({ browser }) => {
    const { result, rightCards } = await toolAnsweringCards(lead, "create_session", {
      relay: "this", text: "list the open work", title: "rights helper one", group: `Rights group ${suffix}`, wait_seconds: 0,
    });
    expect(result.status, JSON.stringify(result.payload)).toBe(200);
    expect(rightCards).toHaveLength(1);
    const grants = (await api("/api/settings/agent-sessions")).payload.rights.grants;
    expect(grants.map((grant) => [grant.conversationId, grant.title, grant.right])).toEqual([[lead, leadTitle, "groups"]]);

    const { context, page } = await openRelaysSettings(browser, "desktop");
    const list = page.locator("#agent-sessions-rights-grants");
    await expect(list).toBeVisible();
    await expect(list).toContainText(tEn('claude.right.allowedFor', { right: tEn('claude.right.groups'), title: leadTitle }));
    // The level is still Ask: the grant is the session's own.
    await expect(levelRadio(page, "ask")).toBeChecked();

    await list.getByRole("button", { name: new RegExp(`^${escapeRe(tEn('claude.right.revoke'))}`) }).click();
    await expect(list).toBeHidden();
    await expect(page.locator("#agent-sessions-status")).toHaveText(tEn('claude.right.revoked', { right: tEn('claude.right.groups') }));
    expect((await api("/api/settings/agent-sessions")).payload.rights.grants).toEqual([]);
    await context.close();
  });

  test("phone: the right and the list fit the width, their controls keep the tap floor, and both work", async ({ browser }) => {
    // Asked again after the revoke: a new grant for the list.
    const { result, rightCards } = await toolAnsweringCards(lead, "create_session", {
      relay: "this", text: "check the notes", title: "rights helper two", group: `Rights group two ${suffix}`, wait_seconds: 0,
    });
    expect(result.status, JSON.stringify(result.payload)).toBe(200);
    expect(rightCards).toHaveLength(1);

    const { context, page } = await openRelaysSettings(browser, "phone");
    const rights = page.locator("#agent-sessions-rights");
    await rights.scrollIntoViewIfNeeded();
    const list = page.locator("#agent-sessions-rights-grants");
    await expect(list).toContainText(tEn('claude.right.allowedFor', { right: tEn('claude.right.groups'), title: leadTitle }));

    // Nothing runs past the panel's right edge.
    const overflow = await page.evaluate(() => {
      const panel = document.getElementById("settings-panel-relays");
      const edge = Math.min(panel.getBoundingClientRect().right, window.innerWidth);
      const parts = [...document.querySelectorAll("#agent-sessions-rights, #agent-sessions-rights *")];
      return parts.filter((node) => node.getBoundingClientRect().right > edge + 1).map((node) => node.id || node.className || node.tagName);
    });
    expect(overflow).toEqual([]);

    // The choices and Revoke are big enough to tap.
    for (const target of [
      groupsChoice(page, tEn('claude.right.ask')),
      groupsChoice(page, tEn('claude.right.always')),
      list.getByRole("button", { name: new RegExp(`^${escapeRe(tEn('claude.right.revoke'))}`) }),
    ]) {
      const box = await target.boundingBox();
      expect(box, "drawn").toBeTruthy();
      expect(box.height).toBeGreaterThanOrEqual(FLOOR);
    }

    await groupsChoice(page, tEn('claude.right.always')).tap();
    await expect(levelRadio(page, "always")).toBeChecked();
    await expect(page.locator("#agent-sessions-status")).toHaveText(tEn('claude.right.savedAlways', { right: tEn('claude.right.groups') }));
    await groupsChoice(page, tEn('claude.right.ask')).tap();
    await expect(levelRadio(page, "ask")).toBeChecked();
    expect((await api("/api/settings/agent-sessions")).payload.rights.levels).toEqual(LEVELS_ASK);

    await list.getByRole("button", { name: new RegExp(`^${escapeRe(tEn('claude.right.revoke'))}`) }).tap();
    await expect(list).toBeHidden();
    expect((await api("/api/settings/agent-sessions")).payload.rights.grants).toEqual([]);
    await context.close();
  });
});

import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";

import { startRelayServer } from "./relay-server-harness.mjs";
import { resolveDatabaseFile } from "../server/services/database-file.mjs";
import { readRelaySecretsFile, relaySecretsPath } from "../server/services/owner-secret-store.mjs";
import { createProjectService } from "../server/services/project-service.mjs";
import { REMOTE_RELAY_SETTING_KEYS } from "../shared/remote-relay-contract.mjs";
import { mintAgentTokenWithKey } from "../shared/relay-credentials.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * The owner verifies: a slice flagged "owner verifies" that an agent marks
 * verified waits in the Inbox of its project's relay, with the agent's
 * evidence and Verify / Reject. On two relays of their own, paired both
 * ways: relay A keeps the project, relay B only shows the item.
 *
 * - The agent's note is plain text, never markup.
 * - Verify sends the slice version the card shows: a stale card is refused,
 *   the Inbox shows it as it is now, and the next Verify goes through; the
 *   item goes and the asking session is told.
 * - Reject needs a note; with one, the slice goes back to in progress.
 * - On B the item is read-only: "Open there" to A's page, no answer buttons,
 *   no evidence.
 * - On a phone the card fits the width.
 *
 * The project and its flagged slices are the person's, written into A's
 * database (no person route sets the flag yet). The agents' steps go through
 * relay_tool with the sessions' own agent tokens. No worker runs.
 */

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const XSS_NOTE = 'Checked by hand:\n<img src=x onerror="window.__verifyXss=1"> **all green**';
const PERSON = { kind: "person" };

test.describe.serial("the owner verifies", () => {
  test.describe.configure({ timeout: 180_000 });

  let relayA = null;
  let relayB = null;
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

  // A session's own agent token, as its worker gets it. Never printed.
  function agentToken(conversationId) {
    const { secrets } = readRelaySecretsFile(relaySecretsPath(relayA.dataDir));
    expect(Boolean(secrets?.agentKey), "the test relay has an agent key").toBe(true);
    return mintAgentTokenWithKey(secrets.agentKey, { kind: "session", subject: conversationId });
  }
  const asAgent = (conversationId, action, args) => apiA("/api/remote-relays/tool", {
    method: "POST",
    headers: { Authorization: `Bearer ${agentToken(conversationId)}` },
    body: { conversationId, action, args },
  });

  async function conversation(api, text) {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload.conversationId;
  }

  // The person's writes, on A's database.
  function onDatabaseA(fn) {
    const db = new Database(resolveDatabaseFile(relayA.dataDir).path);
    try {
      db.pragma("busy_timeout = 5000");
      const self = JSON.parse(db.prepare("SELECT value FROM app_settings WHERE key = ?").get(REMOTE_RELAY_SETTING_KEYS.instanceId).value);
      return fn(createProjectService({ db, selfRelayId: self, now: () => Date.now(), logger: { log() {}, warn() {} } }), db);
    } finally {
      db.close();
    }
  }
  const sliceRow = (key) => onDatabaseA((_service, db) => ({ ...db.prepare("SELECT state, version, verified_json FROM project_slices WHERE key = ?").get(key) }));

  async function implemented(slice) {
    for (const state of ["in_progress", "implemented"]) {
      const moved = await asAgent(sessions.lead, "update_slice", { relay: "this", project: "harbour", slice, state });
      expect(moved.status, JSON.stringify(moved.payload)).toBe(200);
    }
  }

  async function askVerify(slice, checkNote) {
    const asked = await asAgent(sessions.checker, "update_slice", { relay: "this", project: "harbour", slice, state: "verified", check_note: checkNote });
    expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
    let item = null;
    await expect.poll(async () => {
      const { payload } = await apiA("/api/inbox");
      item = (payload?.relays?.[0]?.items || []).find((entry) => entry.kind === "owner_verify" && entry.sliceKey === slice) || null;
      return Boolean(item);
    }).toBe(true);
    return item;
  }

  async function openApp(page, viewport, relay) {
    await page.setViewportSize(viewport);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleInboxView === "function");
  }

  async function openInbox(page) {
    const button = page.locator("#inbox-btn");
    const reachable = () => button.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      if (!rect.width || rect.left < 0 || rect.right > window.innerWidth) return false;
      const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return Boolean(top && (top === node || node.contains(top)));
    });
    await expect(page.locator("#startup-loading")).toHaveCount(0);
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

  async function expectEvent(conversationId, pattern) {
    await expect.poll(async () => {
      const { payload } = await apiA(`/api/conversation/${encodeURIComponent(conversationId)}?limit=50`);
      return (payload?.messages || []).some((message) => message.kind === "relay-event" && pattern.test(String(message.text || "")));
    }, { timeout: 20_000 }).toBe(true);
  }

  test.beforeAll(async () => {
    relayA = await startRelayServer({ token: randomUUID() });
    relayB = await startRelayServer({ token: randomUUID() });
    expect((await apiA("/api/settings/pwa-app-name", { method: "POST", body: { appName: "harbour-test" } })).status).toBe(200);
    expect((await apiB("/api/settings/pwa-app-name", { method: "POST", body: { appName: "pier-test" } })).status).toBe(200);
    expect((await apiA("/api/settings/agent-sessions", { method: "POST", body: { enabled: true } })).status).toBe(200);
    expect((await apiA("/api/settings/remote-relays", { method: "POST", body: { publicUrl: relayA.baseUrl } })).status).toBe(200);
    const added = await apiA("/api/remote-relays", { method: "POST", body: { url: relayB.baseUrl, token: relayB.token } });
    expect(added.payload?.ok, JSON.stringify(added.payload)).toBe(true);
    expect(added.payload?.pairedBack, JSON.stringify(added.payload)).toBe(true);
    // Two sessions of their own lineage: one builds, the other checks.
    sessions.lead = await conversation(apiA, `pier lead ${suffix}`);
    sessions.checker = await conversation(apiA, `pier checker ${suffix}`);
    onDatabaseA((service) => {
      service.createProject(PERSON, { key: "harbour", name: "Harbour lights" });
      service.addMilestone(PERSON, "harbour", { key: "m1", title: "First lamps" });
      service.addSlice(PERSON, "harbour", { milestone: "m1", key: "lamps", title: "Fit the lamps", ownerVerifies: true });
      service.addSlice(PERSON, "harbour", { milestone: "m1", key: "wiring", title: "Lay the wiring", ownerVerifies: true });
    });
    await implemented("lamps");
    await implemented("wiring");
  });

  test.afterAll(async () => {
    await Promise.all([relayA?.stop(), relayB?.stop()]);
    relayA = null;
    relayB = null;
  });

  test("desktop: the card with the agent's evidence as text; a stale Verify refreshes; Verify decides and the asker is told", async ({ page }) => {
    await openApp(page, DESKTOP, relayA);
    await openInbox(page);
    const item = await askVerify("lamps", XSS_NOTE);
    // A second verify while the owner decides is refused.
    const again = await asAgent(sessions.checker, "update_slice", { relay: "this", project: "harbour", slice: "lamps", state: "verified", check_note: "Checked again." });
    expect(again.status, JSON.stringify(again.payload)).toBe(409);
    expect(again.payload.code).toBe("PROJECT_AWAITING_OWNER");

    // The open Inbox learns of it through the socket.
    const card = page.locator(`.inbox-view .inbox-item[data-item-id="${item.id}"]`);
    await expect(card).toBeVisible();
    await expect(card.locator(".inbox-item-kind")).toHaveText(tEn("inbox.verify.label"));
    await expect(card.locator(".inbox-item-header")).toHaveText(tEn("inbox.card.project", { name: "Harbour lights" }));
    await expect(card.locator(".inbox-item-question")).toHaveText("lamps · Fit the lamps");
    await expect(card.locator(".inbox-item-detail-text")).toHaveText(XSS_NOTE);
    expect(await card.locator("img, strong, b").count()).toBe(0);
    expect(await page.evaluate(() => window.__verifyXss)).toBeUndefined();
    const verify = card.locator(".inbox-verify-accept");
    await expect(verify).toHaveAttribute("data-version", String(item.version));

    // The person edits the slice meanwhile: the card's version is stale.
    onDatabaseA((service) => service.editSlice(PERSON, "harbour", "lamps", { notes: "Use the brass fittings." }));
    const current = sliceRow("lamps").version;
    expect(current).toBeGreaterThan(item.version);
    await verify.click();
    await expect(page.locator("#relay-toast")).not.toBeEmpty();
    await expect(card.locator(".inbox-verify-accept")).toHaveAttribute("data-version", String(current));
    expect(sliceRow("lamps").state).toBe("implemented");

    await card.locator(".inbox-answer-text").fill("Looks right on site.");
    await card.locator(".inbox-verify-accept").click();
    await expect(card).toHaveCount(0);
    const slice = sliceRow("lamps");
    expect(slice.state).toBe("verified");
    expect(JSON.parse(slice.verified_json).by.kind).toBe("person");
    await expectEvent(sessions.checker, /project_verification: the owner verified the verification \S+ this session asked for on slice "lamps" .* The owner's note: "Looks right on site\."/);
  });

  test("a paired relay lists it read-only: Open there to the home relay's page, no answer buttons", async ({ page }) => {
    const item = await askVerify("wiring", "Wiring tested end to end.");
    // A shows its Inbox only to a relay signed in with the key it gave: B
    // reads it once it holds that key and its row for A is online (the
    // call that confirmed the key counts as a check).
    await expect.poll(async () => {
      const { payload } = await apiB("/api/remote-relays");
      const home = (payload?.relays || []).find((relay) => relay.name === "harbour-test");
      return home?.peerKey?.theirKey === true && home?.lastStatus === "online";
    }, { timeout: 20_000, intervals: [250, 500, 1_000] }).toBe(true);
    // Well under the health interval: the list comes without B's next check.
    await expect.poll(async () => {
      const { payload } = await apiB("/api/inbox");
      const home = (payload?.relays || []).find((relay) => relay.name === "harbour-test");
      return (home?.items || []).some((entry) => entry.id === item.id);
    }, { timeout: 15_000, intervals: [500, 1_000, 2_000] }).toBe(true);
    await openApp(page, DESKTOP, relayB);
    await openInbox(page);
    const there = page.locator('.inbox-relay:has(.inbox-relay-name:text-is("harbour-test"))');
    const card = there.locator(`.inbox-item[data-item-id="${item.id}"]`);
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.locator(".inbox-item-question")).toHaveText("wiring · Lay the wiring");
    const open = card.locator(".inbox-open-there-button");
    await expect(open).toHaveText(tEn("common.action.openThere"));
    await expect(open).toHaveAttribute("href", `${relayA.baseUrl}/`);
    await expect(card.locator(".inbox-verify-accept, .inbox-verify-reject, .inbox-answer-text")).toHaveCount(0);
    await expect(card).not.toContainText("Wiring tested end to end.");
  });

  test("phone: the card fits; Reject needs a note, and with one the slice goes back to in progress", async ({ page }) => {
    await openApp(page, PHONE, relayA);
    await openInbox(page);
    const { payload } = await apiA("/api/inbox");
    const item = payload.relays[0].items.find((entry) => entry.kind === "owner_verify" && entry.sliceKey === "wiring");
    const card = page.locator(`.inbox-view .inbox-item[data-item-id="${item.id}"]`);
    await expect(card.locator(".inbox-verify-reject")).toBeVisible();
    const boxes = await card.evaluate((node) => {
      const box = (el) => { const rect = el.getBoundingClientRect(); return { left: rect.left, right: rect.right }; };
      return { card: box(node), verify: box(node.querySelector(".inbox-verify-accept")), reject: box(node.querySelector(".inbox-verify-reject")) };
    });
    for (const part of Object.values(boxes)) {
      expect(part.left).toBeGreaterThanOrEqual(0);
      expect(part.right).toBeLessThanOrEqual(PHONE.width);
    }

    await card.locator(".inbox-verify-reject").click();
    await expect(page.locator("#relay-toast")).toContainText(tEn("inbox.notice.rejectNeedsNote"));
    expect(sliceRow("wiring").state).toBe("implemented");
    await card.locator(".inbox-answer-text").fill("The junction box is open.");
    await card.locator(".inbox-verify-reject").click();
    await expect(card).toHaveCount(0);
    expect(sliceRow("wiring").state).toBe("in_progress");
    await expectEvent(sessions.checker, /project_verification: the owner rejected the verification \S+ .* slice "wiring" .* The owner's note: "The junction box is open\."/);
  });
});


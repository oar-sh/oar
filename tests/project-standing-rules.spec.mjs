import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { tEn } from "./i18n-en.mjs";
import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { readRelaySecretsFile, relaySecretsPath } from "../server/services/owner-secret-store.mjs";
import { mintAgentTokenWithKey } from "../shared/relay-credentials.mjs";

/**
 * A project's standing rules, on a relay of its own:
 *
 * - the Settings fold has the rules box with its counter; the counter is
 *   read out only near the limit and at it; Save keeps the rules and an
 *   agent's read_project shows them; an agent's update_project leaves them;
 * - an agent proposes a rule: the Inbox card shows it as text (no markup, no
 *   bidi controls), with Add, Edit and add, Dismiss; Add appends it, Edit and
 *   add appends the edited text, Dismiss changes nothing;
 * - at 1920 × 1080, and on a phone (Pixel 7) the card and the fold fit the width;
 * - all of it in the dark theme and the light one (the app's own setting).
 *
 * The project is made in the relay's database while it is stopped
 * (project-seed-helpers.mjs). The agent's steps go through relay_tool with
 * the session's own agent token. No worker runs.
 */

const DESKTOP = { width: 1920, height: 1080 };
// The browser is a worker's setting; the rest of the phone for its group.
const { defaultBrowserType: _browser, ...PIXEL_7 } = devices["Pixel 7"];
const owner = { kind: "person" };
const XSS_RULE = 'Never <img src=x onerror="window.__rulesXss=1"> <b>force</b>-push.';
const BIDI_RULE = "Check the \u202Elogs\u202C daily.";
// A model a test relay offers without Copilot's own list (no prompt reaches a
// model here).
const MODEL = "gpt-5.4-mini";

for (const theme of ["dark", "light"]) test.describe.serial(`a project's standing rules (${theme})`, () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  const suffix = Date.now();
  const sessions = {};
  const api = (...args) => apiOf(relay)(...args);

  // A session's own agent token, as its worker gets it. Never printed.
  function agentToken(conversationId) {
    const { secrets } = readRelaySecretsFile(relaySecretsPath(relay.dataDir));
    expect(Boolean(secrets?.agentKey), "the test relay has an agent key").toBe(true);
    return mintAgentTokenWithKey(secrets.agentKey, { kind: "session", subject: conversationId });
  }
  async function asAgent(conversationId, action, args) {
    const response = await fetch(`${relay.baseUrl}/api/remote-relays/tool`, {
      method: "POST",
      headers: { Authorization: `Bearer ${agentToken(conversationId)}`, "content-type": "application/json" },
      body: JSON.stringify({ conversationId, action, args }),
    });
    return { status: response.status, payload: await response.json().catch(() => null) };
  }

  async function conversation(text) {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: MODEL } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload.conversationId;
  }

  async function rulesNow() {
    const read = await asAgent(sessions.agent, "read_project", { relay: "this", project: "orchard" });
    expect(read.status, JSON.stringify(read.payload)).toBe(200);
    return read.payload.project.rules;
  }

  async function openApp(page, viewport) {
    await page.addInitScript((value) => { window.localStorage.setItem("copilot_theme", value); }, theme);
    if (viewport) await page.setViewportSize(viewport);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function" && typeof window.toggleInboxView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
  }

  async function openSettings(page, viewport) {
    await openApp(page, viewport);
    const view = page.locator(".projects-view");
    await expect(async () => {
      if (!(await view.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      await expect(view).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await view.locator(".project-row", { hasText: "Orchard" }).locator(".project-name").click();
    await page.locator('.project-page-toolbar [data-page-action="settings"]').click();
    const fold = page.locator(".project-settings-dialog .project-settings");
    await expect(fold.locator('textarea[name="rules"]')).toBeVisible();
    return fold;
  }

  async function openInbox(page, viewport) {
    await openApp(page, viewport);
    const inbox = page.locator(".inbox-view");
    await expect(async () => {
      if (!(await inbox.isVisible())) await page.evaluate(() => window.toggleInboxView());
      await expect(inbox).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    return inbox;
  }

  async function propose(text) {
    const answer = await asAgent(sessions.agent, "propose_rule", { relay: "this", project: "orchard", text });
    expect(answer.status, JSON.stringify(answer.payload)).toBe(200);
    expect(answer.payload.status).toBe("pending");
    return answer.payload.proposalId;
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    // A name of its own, so the Inbox does not name the machine.
    expect((await api("/api/settings/pwa-app-name", { method: "POST", body: { appName: "Relay A" } })).status).toBe(200);
    expect((await api("/api/settings/agent-sessions", { method: "POST", body: { enabled: true } })).status).toBe(200);
    sessions.agent = await conversation(`orchard agent ${suffix}`);
    relay = await seeded(relay, (service) => {
      service.createProject(owner, { key: "orchard", name: "Orchard", goal: "Apples by autumn" });
      service.addMilestone(owner, "orchard", { key: "trees", title: "Trees" });
      service.addSlice(owner, "orchard", { milestone: "trees", key: "plant", title: "Plant the trees" });
      service.updateProject(owner, "orchard", { state: "active" });
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("desktop: the rules box counts, is read out near the limit and at it, and Save keeps the rules", async ({ page }, testInfo) => {
    const fold = await openSettings(page, DESKTOP);
    const box = fold.locator('textarea[name="rules"]');
    const shown = fold.locator(".project-settings-count");
    const live = fold.locator(".project-settings-live");
    await expect(box).toHaveValue("");
    await expect(shown).toHaveText("0 / 4,000 characters");
    await expect(shown).toHaveAttribute("aria-hidden", "true");
    await expect(live).toHaveAttribute("aria-live", "polite");
    await expect(live).toHaveText("");

    await box.fill("Run the tests first.");
    await expect(shown).toHaveText("20 / 4,000 characters");
    await expect(live).toHaveText("");
    await box.fill("r".repeat(3700));
    await expect(live).toHaveText("300 characters left of 4,000.");
    await box.fill("r".repeat(4000));
    await expect(live).toHaveText("The limit is 4,000 characters.");
    await expect(shown).toHaveAttribute("data-band", "at");
    await box.press("End");
    await box.pressSequentially("xyz");
    await expect(box).toHaveValue("r".repeat(4000));
    await page.screenshot({ path: testInfo.outputPath(`rules-at-limit-1920-${theme}.png`) });

    await box.fill("Run the tests first.\nWrite in English.");
    await expect(live).toHaveText("");
    const version = await fold.getAttribute("data-version");
    await fold.locator('[data-page-action="settings-save"]').click();
    await expect(fold).not.toHaveAttribute("data-version", version);
    await expect(fold.locator('textarea[name="rules"]')).toHaveValue("Run the tests first.\nWrite in English.");
    await page.screenshot({ path: testInfo.outputPath(`rules-saved-1920-${theme}.png`) });

    expect(await rulesNow()).toBe("Run the tests first.\nWrite in English.");
    // The rules are the owner's: an agent's update_project leaves them.
    const tried = await asAgent(sessions.agent, "update_project", { relay: "this", project: "orchard", rules: "Anything goes." });
    expect(tried.payload?.ignored || [], JSON.stringify(tried.payload)).toContain("rules");
    expect(await rulesNow()).toBe("Run the tests first.\nWrite in English.");
  });

  test("desktop: a proposed rule waits as a card of text; Add, Edit and add, and Dismiss", async ({ page }, testInfo) => {
    const inbox = await openInbox(page, DESKTOP);
    const xss = await propose(XSS_RULE);
    const bidi = await propose(BIDI_RULE);
    const plain = await propose("Keep the ladder dry.");

    const card = (id) => inbox.locator(`.inbox-rule[data-item-id="${id}"]`);
    await expect(card(xss)).toBeVisible({ timeout: 20_000 });
    await expect(card(xss).locator(".inbox-item-kind")).toHaveText(tEn("inbox.rule.label"));
    await expect(card(xss).locator(".inbox-item-header")).toHaveText(tEn("inbox.card.project", { name: "Orchard" }));
    await expect(card(xss).locator(".inbox-rule-text")).toHaveText(XSS_RULE);
    await expect(card(bidi).locator(".inbox-rule-text")).toHaveText("Check the logs daily.");
    expect(await inbox.locator(".inbox-rule img, .inbox-rule b").count()).toBe(0);
    expect(await page.evaluate(() => window.__rulesXss)).toBeUndefined();
    for (const label of [tEn("common.action.add"), tEn("inbox.rule.editAndAdd"), tEn("common.action.dismiss")]) {
      await expect(card(plain).locator(".inbox-rule-actions").getByRole("button", { name: label, exact: true })).toBeVisible();
    }
    await page.screenshot({ path: testInfo.outputPath(`rule-cards-1920-${theme}.png`) });

    await card(plain).locator(".inbox-rule-add").click();
    await expect(card(plain)).toHaveCount(0);
    expect(await rulesNow()).toBe("Run the tests first.\nWrite in English.\nKeep the ladder dry.");

    await card(bidi).locator(".inbox-rule-edit-open").click();
    const edit = card(bidi).locator(".inbox-rule-edit textarea");
    await expect(edit).toBeVisible();
    await expect(card(bidi).locator(".inbox-rule-actions")).toBeHidden();
    await expect(card(bidi).getByRole("textbox", { name: tEn("inbox.rule.editLabel"), exact: true })).toBeVisible();
    const editCount = card(bidi).locator(".inbox-rule-count");
    await expect(editCount).toHaveText(tEn("inbox.rule.count", { count: "21", max: "1,000" }));
    await edit.fill("r".repeat(1000));
    await expect(editCount).toHaveAttribute("data-band", "at");
    await expect(card(bidi).locator(".inbox-rule-live")).toHaveText(tEn("inbox.rule.countAt", { max: "1,000" }));
    await edit.fill("Check the logs every morning.");
    await expect(editCount).toHaveText(tEn("inbox.rule.count", { count: "29", max: "1,000" }));
    await page.screenshot({ path: testInfo.outputPath(`rule-edit-1920-${theme}.png`) });
    await card(bidi).locator(".inbox-rule-edit-add").click();
    await expect(card(bidi)).toHaveCount(0);
    expect(await rulesNow()).toBe("Run the tests first.\nWrite in English.\nKeep the ladder dry.\nCheck the logs every morning.");

    await card(xss).locator(".inbox-rule-dismiss").click();
    await expect(card(xss)).toHaveCount(0);
    expect(await rulesNow()).toBe("Run the tests first.\nWrite in English.\nKeep the ladder dry.\nCheck the logs every morning.");
    expect(await page.evaluate(() => window.__rulesXss)).toBeUndefined();
  });

  test.describe("a phone", () => {
    test.use(PIXEL_7);

    test("phone: the rule card and the rules box fit the width", async ({ page }, testInfo) => {
      const id = await propose("Close the gate after you.");
      const inbox = await openInbox(page);
      const card = inbox.locator(`.inbox-rule[data-item-id="${id}"]`);
      await expect(card).toBeVisible({ timeout: 20_000 });
      const wide = (locator) => locator.evaluate((node) => node.getBoundingClientRect().right <= window.innerWidth + 0.5);
      expect(await wide(card)).toBe(true);
      for (const name of [".inbox-rule-add", ".inbox-rule-edit-open", ".inbox-rule-dismiss"]) expect(await wide(card.locator(name))).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`rule-card-pixel7-${theme}.png`) });
      await card.locator(".inbox-rule-dismiss").click();
      await expect(card).toHaveCount(0);

      const fold = await openSettings(page);
      expect(await wide(fold.locator('textarea[name="rules"]'))).toBe(true);
      expect(await wide(fold.locator(".project-settings-count"))).toBe(true);
      // On a phone the box and its counter are below the fold.
      await fold.locator(".project-settings-count").scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`rules-box-pixel7-${theme}.png`) });
    });
  });
});

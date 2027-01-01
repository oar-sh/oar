import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { readRelaySecretsFile, relaySecretsPath } from "../server/services/owner-secret-store.mjs";
import { mintAgentTokenWithKey } from "../shared/relay-credentials.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * An agent's backfill of shipped slices, on a relay of its own:
 *
 * - the agent books two shipped slices with relay_tool update_project
 *   backfill; nothing shows on the project page yet;
 * - the Inbox has one card that lists both slices with their commits, the
 *   agent's titles as text only, Confirm and Discard;
 * - Confirm books them: the toast says both checks are still pending (the
 *   test session has no checkout), never that the commits were checked; the
 *   project page shows them merged with a pending check, the changes say
 *   the owner confirmed the backfill, and each slice it added reads as
 *   added by the agent, confirmed by the owner.
 *
 * The project is made in the relay's database while it is stopped
 * (project-seed-helpers.mjs), with the slices right set to "always" for
 * agents. The agent's step goes through relay_tool with the session's own
 * agent token. No worker runs.
 */

const DESKTOP = { width: 1920, height: 1080 };
const owner = { kind: "person" };
// A model a test relay offers without Copilot's own list (no prompt reaches a model here).
const MODEL = "gpt-5.4-mini";
const XSS_TITLE = 'Fence <img src=x onerror="window.__backfillXss=1">';
const COMMITS = ["a1".repeat(20), "b2".repeat(20)];

test.describe.serial("an agent's backfill", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  let session = "";
  const api = (...args) => apiOf(relay)(...args);

  // A session's own agent token, as its worker gets it. Never printed.
  function agentToken(conversationId) {
    const { secrets } = readRelaySecretsFile(relaySecretsPath(relay.dataDir));
    expect(Boolean(secrets?.agentKey), "the test relay has an agent key").toBe(true);
    return mintAgentTokenWithKey(secrets.agentKey, { kind: "session", subject: conversationId });
  }
  async function asAgent(action, args) {
    const response = await fetch(`${relay.baseUrl}/api/remote-relays/tool`, {
      method: "POST",
      headers: { Authorization: `Bearer ${agentToken(session)}`, "content-type": "application/json" },
      body: JSON.stringify({ conversationId: session, action, args }),
    });
    return { status: response.status, payload: await response.json().catch(() => null) };
  }

  async function openApp(page) {
    await page.setViewportSize(DESKTOP);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function" && typeof window.toggleInboxView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    expect((await api("/api/settings/pwa-app-name", { method: "POST", body: { appName: "Relay A" } })).status).toBe(200);
    expect((await api("/api/settings/agent-sessions", { method: "POST", body: { enabled: true } })).status).toBe(200);
    const queued = await api("/api/message", { method: "POST", body: { text: "orchard history pass", relayMode: "agent", model: MODEL } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    session = queued.payload.conversationId;
    relay = await seeded(relay, (service, db) => {
      service.createProject(owner, { key: "orchard", name: "Orchard", goal: "Apples by autumn", repo: { url: "https://example.com/demo.git", branch: "main" } });
      service.addMilestone(owner, "orchard", { key: "trees", title: "Trees" });
      service.addSlice(owner, "orchard", { milestone: "trees", key: "plant", title: "Plant the trees" });
      service.updateProject(owner, "orchard", { state: "active" });
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)")
        .run("remote_relay_agent_right_levels", JSON.stringify({ slices: "always" }), new Date().toISOString());
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("Confirm on the one card books the shipped slices merged, and the changes say so", async ({ page }, testInfo) => {
    const filed = await asAgent("update_project", {
      relay: "this",
      project: "orchard",
      backfill: {
        slices: [
          { milestone: "trees", key: "fence", title: XSS_TITLE, state: "merged", commit: COMMITS[0], branch: "feat/fence", note: "shipped last spring" },
          { milestone: "trees", key: "gate", title: "Gate", state: "merged", commit: COMMITS[1], branch: "feat/gate" },
        ],
      },
    });
    expect(filed.status, JSON.stringify(filed.payload)).toBe(200);
    expect([filed.payload.backfill.status, filed.payload.backfill.count]).toEqual(["pending", 2]);
    const before = await api("/api/projects/orchard");
    expect(before.payload.milestones[0].slices.map((row) => row.key)).toEqual(["plant"]);

    await openApp(page);
    const inbox = page.locator(".inbox-view");
    await expect(async () => {
      if (!(await inbox.isVisible())) await page.evaluate(() => window.toggleInboxView());
      await expect(inbox).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    const card = inbox.locator(".inbox-backfill");
    await expect(card).toHaveCount(1, { timeout: 20_000 });
    await expect(card.locator(".inbox-item-kind")).toHaveText(tEn("inbox.backfill.label"));
    await expect(card.locator("p.inbox-item-question")).toHaveText("Book 2 shipped slices in Orchard?");
    await expect(card.locator(".inbox-backfill-title")).toHaveText([XSS_TITLE, "Gate"]);
    await expect(card.locator(".inbox-backfill-sha")).toHaveText(COMMITS.map((commit) => commit.slice(0, 12)));
    expect(await card.locator("img").count()).toBe(0);
    expect(await page.evaluate(() => window.__backfillXss)).toBeUndefined();
    await expect(card.getByRole("button", { name: tEn("common.action.discard"), exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("backfill-card-1920.png") });

    await card.getByRole("button", { name: tEn("common.action.confirm"), exact: true }).click();
    const toast = page.locator("#relay-toast");
    await expect(toast).toContainText("Confirmed: 2 slices booked; 2 checks still pending.", { timeout: 30_000 });
    await expect(toast).not.toContainText("checked");
    await page.screenshot({ path: testInfo.outputPath("backfill-toast-1920.png") });
    await expect(card).toHaveCount(0, { timeout: 30_000 });

    await page.evaluate(() => window.toggleProjectsView());
    const view = page.locator(".projects-view");
    const root = page.locator(".project-page");
    await expect(async () => {
      if (await view.isVisible()) await view.locator(".project-row", { hasText: "Orchard" }).locator(".project-name").click({ timeout: 2_000 });
      else if (!(await root.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      await expect(root.locator(".project-page-name")).toHaveText("Orchard", { timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    for (const key of ["fence", "gate"]) {
      const slice = root.locator(".project-slice", { has: page.locator(".project-slice-key", { hasText: new RegExp(`^${key}$`) }) });
      await expect(slice.locator(".project-slice-merged")).toHaveText(tEn("project.merged.pendingMark"));
    }
    await expect(root.locator('[data-block="changes"] .project-page-change-text', { hasText: "A backfill of 2 slices confirmed" }))
      .toHaveText(["A backfill of 2 slices confirmed by the owner (2 merged)"]);
    const added = root.locator('[data-block="changes"] .project-page-change', { hasText: "added by a backfill" });
    await expect(added.locator(".project-page-change-text")).toHaveText(["Slice gate added by a backfill, confirmed by the owner", "Slice fence added by a backfill, confirmed by the owner"]);
    await expect(added.locator(".project-page-change-who")).toHaveText([tEn("project.who.homeAgent"), tEn("project.who.homeAgent")]);
    // The changes block can be drawn again by a live update: scroll to the one there now.
    await expect(async () => {
      await root.locator('[data-block="changes"]').scrollIntoViewIfNeeded({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await page.screenshot({ path: testInfo.outputPath("backfill-booked-1920.png") });

    const after = await api("/api/projects/orchard");
    const booked = after.payload.milestones[0].slices.filter((row) => row.key !== "plant");
    expect(booked.map((row) => [row.key, row.state])).toEqual([["fence", "implemented"], ["gate", "implemented"]]);
  });
});

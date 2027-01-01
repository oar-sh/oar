import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * The spinner of a slice whose claiming session works, though that session
 * carries no project: a session claims "Hinges" and its first turn waits in
 * the queue, another claims "Latch" and is idle. Hinges spins, and its
 * milestone; Latch does not; "Running now" lists neither (neither carries the
 * project). Desktop, dark and light. Hinges' queued turn is then cancelled:
 * the open page stops its spinner with no Refresh.
 *
 * The project and the claims are made in the relay's database while it is
 * stopped (project-seed-helpers.mjs).
 */

const DESKTOP = { width: 1280, height: 800 };
const owner = { kind: "person" };

test.describe.serial("a project's page: a claimer's spinner", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  let hinges = null;
  const suffix = Date.now();
  const api = (...args) => apiOf(relay)(...args);

  async function conversation(text) {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload;
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    hinges = await conversation(`oil the hinges ${suffix}`);
    const latch = (await conversation(`fit the latch ${suffix}`)).conversationId;
    relay = await seeded(relay, (service, db, selfRelayId) => {
      service.createProject(owner, { key: "shed", name: "Garden shed", goal: "A dry shed" });
      service.addMilestone(owner, "shed", { key: "door", title: "Door" });
      service.addSlice(owner, "shed", { milestone: "door", key: "hinges", title: "Hinges" });
      service.addSlice(owner, "shed", { milestone: "door", key: "latch", title: "Latch" });
      service.updateProject(owner, "shed", { state: "active" });
      const agent = (conversationId) => ({ kind: "agent", relayId: selfRelayId, conversationId, calledAs: conversationId, rights: [], lineage: [{ relayId: selfRelayId, conversationId }] });
      service.setSliceState(agent(hinges.conversationId), "shed", "hinges", { state: "in_progress" });
      service.setSliceState(agent(latch), "shed", "latch", { state: "in_progress" });
      // Latch's session idle: its first turn is over.
      db.prepare(`UPDATE queue SET status = 'done' WHERE conversation_id = ?`).run(latch);
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("desktop, dark and light: the working claimer's slice spins, the idle one's does not, Running now stays empty; the working one's turn ending stops it on the open page", async ({ browser }) => {
    for (const theme of ["light", "dark"]) {
      const context = await browser.newContext({ viewport: DESKTOP });
      await context.addInitScript((value) => { window.localStorage.setItem("copilot_theme", value); }, theme);
      try {
        const page = await context.newPage();
        await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
        await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
        await expect(page.locator("#startup-loading")).toHaveCount(0);
        const view = page.locator(".projects-view");
        await expect(async () => {
          if (!(await view.isVisible())) await page.evaluate(() => window.toggleProjectsView());
          await expect(view).toBeVisible({ timeout: 2_000 });
        }).toPass({ timeout: 30_000 });
        await view.locator(".project-row", { hasText: "Garden shed" }).locator(".project-name").click();
        const projectPage = page.locator(".project-page");
        const slice = (key) => projectPage.locator(".project-slice", { has: page.locator(".project-slice-key", { hasText: new RegExp(`^${key}$`) }) });
        const door = projectPage.locator(".project-milestone-fold", { has: page.locator(".project-milestone-title", { hasText: /^Door$/ }) }).locator("summary");

        await expect(slice("hinges").locator(`.project-activity-spinner[aria-label="${tEn("project.mark.active")}"]`)).toHaveCount(1, { timeout: 20_000 });
        await expect(slice("hinges")).toHaveClass(/\bis-active\b/);
        await expect(slice("latch").locator(".project-activity-slot > *")).toHaveCount(0);
        await expect(door.locator(`.project-activity-spinner[aria-label="${tEn("project.mark.running")}"]`)).toHaveCount(1);
        await expect(projectPage.locator('[data-block="running"] .project-page-session-row')).toHaveCount(0);
        await slice("hinges").evaluate((node) => node.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: test.info().outputPath(`claimer-desktop-${theme}.png`) });

        if (theme === "dark") {
          // Hinges' queued turn is cancelled: the open page follows it, with no Refresh.
          const cancelled = await api(`/api/conversation/${encodeURIComponent(hinges.conversationId)}/cancel-queued-turn`, { method: "POST", body: { messageId: hinges.messageId } });
          expect(cancelled.status, JSON.stringify(cancelled.payload)).toBe(200);
          expect(cancelled.payload.cancelled, JSON.stringify(cancelled.payload)).toBe(true);
          await expect(slice("hinges").locator(".project-activity-slot > *")).toHaveCount(0);
          await expect(slice("hinges")).not.toHaveClass(/\bis-active\b/);
          await expect(door.locator(`.project-activity-spinner[aria-label="${tEn("project.mark.running")}"]`)).toHaveCount(0);
          await expect(projectPage.locator('[data-block="running"] .project-page-session-row')).toHaveCount(0);
        }
      } finally {
        await context.close();
      }
    }
  });
});

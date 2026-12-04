import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { PROJECT_REF_COLUMN } from "../server/migrations/0045-session-project-ref.mjs";
import { createRelayAskService } from "../server/services/relay-ask-service.mjs";

/**
 * A project's page, opened from its name in the Projects view, on a relay of
 * its own:
 *
 * - its four blocks in order: the milestones (the current one open), what
 *   waits on the owner, what runs now, the changes;
 * - every name and title is text: HTML in them shows as written;
 * - Verify on the page settles the card, and the slice shows Verified;
 * - Back shows the list at the project;
 * - on a phone the page is one column, nothing wider than the screen.
 *
 * The project, a session that carries it and that session's question are
 * made in the relay's database while it is stopped (project-seed-helpers.mjs).
 */

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const XSS_NAME = 'Walnut <img src=x onerror="window.__pageXss=1"><b>bold?</b>';
const XSS_SESSION = 'Soil <img src=x onerror="window.__pageXss=2">';
const owner = { kind: "person" };

test.describe.serial("a project's page", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  const suffix = Date.now();
  const api = (...args) => apiOf(relay)(...args);

  async function conversation(text) {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload.conversationId;
  }

  async function openPage(page, viewport) {
    await page.setViewportSize(viewport);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    const view = page.locator(".projects-view");
    // The app may still open the last conversation after the start, which
    // leaves the view: open it again until it stays.
    await expect(async () => {
      if (!(await view.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      await expect(view).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await view.locator(".project-row", { hasText: "Raised beds" }).locator(".project-name").click();
    const projectPage = page.locator(".project-page");
    await expect(projectPage.locator('[data-block="changes"] .project-page-change').first()).toBeVisible();
    return projectPage;
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    const soil = await conversation(`garden soil ${suffix}`);
    const seeds = await conversation(`garden seeds ${suffix}`);
    relay = await seeded(relay, (service, db, selfRelayId) => {
      service.createProject(owner, { key: "walnut", name: XSS_NAME, goal: "A quiet garden" });
      service.addMilestone(owner, "walnut", { key: "beds", title: "Raised beds" });
      service.addMilestone(owner, "walnut", { key: "paths", title: "Paths" });
      service.addSlice(owner, "walnut", { milestone: "beds", key: "soil", title: "Soil" });
      service.addSlice(owner, "walnut", { milestone: "beds", key: "seeds", title: "Seeds", ownerVerifies: true });
      service.addSlice(owner, "walnut", { milestone: "paths", key: "gravel", title: "Gravel" });
      service.updateProject(owner, "walnut", { state: "active" });
      const projectId = service.readProject("walnut", { historyLimit: 0 }).project.id;
      const slices = new Map(service.readProject("walnut", { historyLimit: 0 }).milestones.flatMap((milestone) => milestone.slices).map((slice) => [slice.key, slice.id]));
      db.prepare(`UPDATE conversations SET title = ? WHERE id = ?`).run(XSS_SESSION, soil);
      for (const [id, key] of [[soil, "soil"], [seeds, "seeds"]]) {
        const ref = { homeRelayId: selfRelayId, projectId, sliceId: slices.get(key), setAt: new Date().toISOString() };
        db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(ref), id);
      }
      const agent = (conversationId) => ({ kind: "agent", relayId: selfRelayId, conversationId, calledAs: conversationId, rights: [], lineage: [{ relayId: selfRelayId, conversationId }] });
      service.setSliceState(agent(soil), "walnut", "soil", { state: "in_progress" });
      service.setSliceState(agent(seeds), "walnut", "seeds", { state: "in_progress" });
      service.setSliceState(agent(seeds), "walnut", "seeds", { state: "implemented" });
      // Another session checks it; the slice waits on the owner.
      service.setSliceState(agent(soil), "walnut", "seeds", { state: "verified", checkNote: "sown in rows" });
      createRelayAskService({ db, logger: { log() {}, warn() {} } }).create({ conversationId: soil, createdBy: soil, question: "Which spade?" });
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("desktop: four blocks in order, text stays text, Verify settles the card, Back shows the list at the project", async ({ page }) => {
    const projectPage = await openPage(page, DESKTOP);
    await expect(projectPage.locator(".project-page-name")).toHaveText(XSS_NAME);
    expect(await projectPage.locator("[data-block]").evaluateAll((nodes) => nodes.map((node) => node.dataset.block))).toEqual(["milestones", "waiting", "running", "changes"]);
    const folds = projectPage.locator(".project-milestone-fold");
    await expect(folds.nth(0)).toHaveJSProperty("open", true);
    await expect(folds.nth(1)).toHaveJSProperty("open", false);
    const waiting = projectPage.locator('[data-block="waiting"]');
    await expect(waiting.locator(".inbox-verify")).toHaveCount(1);
    await expect(waiting.locator(".project-page-card-text")).toHaveText("Which spade?");
    const running = projectPage.locator('[data-block="running"]');
    await expect(running.locator(".project-page-session", { hasText: "Soil" })).toHaveText(XSS_SESSION);
    expect(await projectPage.locator("img, b").count()).toBe(0);
    expect(await page.evaluate(() => window.__pageXss)).toBeUndefined();

    await waiting.locator(".inbox-answer-text").fill("rows look even");
    await waiting.locator('[data-inbox-action="verify"]').click();
    await expect(waiting.locator(".inbox-verify")).toHaveCount(0);
    await expect(projectPage.locator('[data-slice-id] .project-slice-chip', { hasText: "Verified" })).toHaveCount(1);
    await expect(projectPage.locator('[data-block="changes"] .project-page-change').first()).toContainText("You");

    await projectPage.locator('[data-page-action="back"]').click();
    const view = page.locator(".projects-view");
    await expect(view.locator(".project-row.is-focused .project-name")).toHaveText(XSS_NAME);
  });

  test("desktop: the settings pause and resume the project, archive and unarchive it; the name stays text", async ({ page }) => {
    const projectPage = await openPage(page, DESKTOP);
    const fold = projectPage.locator(".project-settings");
    await expect(fold).toHaveJSProperty("open", false);
    await fold.locator("summary").click();
    await expect(fold.locator('[name="name"]')).toHaveValue(XSS_NAME);
    expect(await fold.locator("img, b").count()).toBe(0);

    const version = await fold.getAttribute("data-version");
    await fold.locator('select[name="state"]').selectOption("paused");
    await fold.locator('[name="pausedUntil"]').fill("2027-03-01");
    await fold.locator('[name="pauseNote"]').fill("resting over winter");
    await fold.locator('[data-page-action="settings-save"]').click();
    await expect(fold).not.toHaveAttribute("data-version", version);
    await expect(fold).toHaveJSProperty("open", true);
    await expect(fold.locator('select[name="state"]')).toHaveValue("paused");
    await expect(fold.locator('[name="pausedUntil"]')).toHaveValue("2027-03-01");
    await expect(fold.locator('[name="pauseNote"]')).toHaveValue("resting over winter");

    const paused = await fold.getAttribute("data-version");
    await fold.locator('select[name="state"]').selectOption("active");
    await fold.locator('[data-page-action="settings-save"]').click();
    await expect(fold).not.toHaveAttribute("data-version", paused);
    await expect(fold.locator('select[name="state"]')).toHaveValue("active");

    page.once("dialog", (dialog) => dialog.accept());
    await fold.locator('[data-page-action="settings-archive"]').click();
    await expect(fold).toHaveAttribute("data-mode", "archived");
    await expect(fold.locator('[data-page-action="settings-save"]')).toHaveCount(0);
    await fold.locator('[data-page-action="settings-unarchive"]').click();
    await expect(fold).toHaveAttribute("data-mode", "edit");
    expect(await page.evaluate(() => window.__pageXss)).toBeUndefined();
  });

  test("phone: one column, nothing wider than the screen", async ({ page }) => {
    const projectPage = await openPage(page, PHONE);
    await expect(projectPage.locator('[data-block="milestones"]')).toBeVisible();
    await projectPage.locator(".project-settings summary").click();
    await expect(projectPage.locator('.project-settings [name="name"]')).toBeVisible();
    const overflow = await page.evaluate(() => [...document.querySelectorAll(".project-page *")].some((node) => node.getBoundingClientRect().right > window.innerWidth + 1));
    expect(overflow).toBe(false);
  });
});

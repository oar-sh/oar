import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";

/**
 * A project's warnings, on a relay of its own:
 *
 * - the Projects row shows their count as a badge;
 * - the project page shows the count on its head, and on each slice that has
 *   any a badge right after its state chip, with its lines under the slice;
 * - a slice without warnings has no badge;
 * - on a Pixel 7 the badges stay on the screen, nothing wider than it.
 *
 * Two slices in progress depend on one not verified: two warnings.
 */

const DESKTOP = { width: 1280, height: 800 };
const owner = { kind: "person" };

test.describe.serial("a project's warnings", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;

  async function openProjects(page) {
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
    return view;
  }

  async function openPage(page) {
    const view = await openProjects(page);
    await view.locator(".project-row", { hasText: "Hedgerow" }).locator(".project-name").click();
    const projectPage = page.locator(".project-page");
    await expect(projectPage.locator(".project-page-head")).toBeVisible();
    return projectPage;
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    relay = await seeded(relay, (service) => {
      service.createProject(owner, { key: "hedgerow", name: "Hedgerow", goal: "A hedge along the path" });
      service.addMilestone(owner, "hedgerow", { key: "plant", title: "Planting" });
      service.addSlice(owner, "hedgerow", { milestone: "plant", key: "soil", title: "Prepare the soil" });
      service.addSlice(owner, "hedgerow", { milestone: "plant", key: "hawthorn", title: "Plant hawthorn", dependsOn: ["soil"] });
      service.addSlice(owner, "hedgerow", { milestone: "plant", key: "hazel", title: "Plant hazel", dependsOn: ["soil"] });
      service.updateProject(owner, "hedgerow", { state: "active" });
      for (const key of ["hawthorn", "hazel"]) service.setSliceState(owner, "hedgerow", key, { state: "in_progress" });
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("desktop: the row's count, the page's head, and a badge right after the state chip of each slice that has one", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const view = await openProjects(page);
    const row = view.locator(".project-row", { hasText: "Hedgerow" });
    await expect(row.locator(".project-row-extra .project-warn-badge")).toHaveText("⚠ 2 warnings");

    const projectPage = await openPage(page);
    await expect(projectPage.locator(".project-page-head > .project-warn-badge")).toHaveText("⚠ 2 warnings");
    const slice = (key) => projectPage.locator(".project-slice", { has: page.locator(".project-slice-key", { hasText: key }) });
    for (const key of ["hawthorn", "hazel"]) {
      const head = slice(key).locator(".project-slice-head");
      const badge = head.locator(".project-slice-warn");
      await expect(badge).toHaveText("⚠ 1");
      await expect(badge).toHaveAttribute("aria-label", "1 warning");
      expect(await head.locator(":scope > *").evaluateAll((nodes) => nodes.slice(0, 4).map((node) => node.className))).toEqual(["project-activity-slot", "project-slice-chip", "project-slice-warn", "project-slice-key"]);
      await expect(slice(key).locator(".project-slice-warning")).toContainText("Depends on slices not verified: soil");
    }
    await expect(slice("soil").locator(".project-slice-warn")).toHaveCount(0);
  });

  test("Pixel 7: the badges stay on the screen and nothing is wider than it", async ({ browser }) => {
    const context = await browser.newContext(devices["Pixel 7"]);
    try {
      const page = await context.newPage();
      const projectPage = await openPage(page);
      const width = page.viewportSize().width;
      const badges = projectPage.locator(".project-warn-badge, .project-slice-warn");
      await expect(badges).toHaveCount(3);
      for (const box of await badges.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()))) {
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(width);
        expect(box.width).toBeGreaterThan(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    } finally {
      await context.close();
    }
  });
});

import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * A project's usage, on a relay of its own:
 *
 * - the page's 📈 modal shows the totals and since when it counts, and a tab
 *   each for the tables by milestone, by slice (with the turns without a
 *   slice) and by week, this week marked and none from before counting began;
 * - a Grok cost reads as an estimate and carries its note, in its own tab;
 * - on a Pixel 7 the tables stack: no table head, each cell with its label,
 *   nothing wider than the screen;
 * - both themes, light and dark, on the desktop and on the phone.
 *
 * The turns are filed in the database as the relay files them: two under
 * slices of the first milestone, one Grok turn, one without a slice, one of
 * last week.
 */

const DESKTOP = { width: 1920, height: 1080 };
const THEMES = ["light", "dark"];
const owner = { kind: "person" };

function localDay(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

test.describe.serial("a project's usage", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;

  async function openPage(page, theme) {
    await page.addInitScript((value) => { window.localStorage.setItem("copilot_theme", value); }, theme);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    const view = page.locator(".projects-view");
    await expect(async () => {
      if (!(await view.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      await expect(view).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await view.locator(".project-row", { hasText: "Orchard" }).locator(".project-name").click();
    const projectPage = page.locator(".project-page");
    await expect(projectPage.locator(".project-page-head")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBe(theme === "light" ? "light" : null);
    return projectPage;
  }

  // The 📈 modal, open with its usage loaded.
  async function openUsage(page, projectPage) {
    await projectPage.locator('[data-page-action="usage"]').click();
    const usage = page.locator("dialog.project-usage-dialog");
    await expect(usage).toBeVisible();
    await expect(usage.locator('[role="tab"]').first()).toBeVisible();
    return usage;
  }

  const tab = (usage, id) => usage.locator(`[data-usage-tab="${id}"]`).click();

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    relay = await seeded(relay, (service, db, selfRelayId) => {
      service.createProject(owner, { key: "orchard", name: "Orchard", goal: "Apple trees along the wall" });
      service.addMilestone(owner, "orchard", { key: "plant", title: "Planting" });
      service.addSlice(owner, "orchard", { milestone: "plant", key: "pits", title: "Dig the pits" });
      service.addSlice(owner, "orchard", { milestone: "plant", key: "trees", title: "Set the trees" });
      service.addMilestone(owner, "orchard", { key: "care", title: "Care" });
      service.addSlice(owner, "orchard", { milestone: "care", key: "water", title: "Water in" });
      service.updateProject(owner, "orchard", { state: "active" });
      const read = service.readProject("orchard", { historyLimit: 0 });
      const [pits, trees] = read.milestones[0].slices.map((slice) => slice.id);
      const now = new Date();
      const today = localDay(now);
      const lastWeek = localDay(new Date(now.getTime() - 7 * 86_400_000));
      const at = now.toISOString();
      const file = db.prepare(`INSERT INTO project_usage_turns
        (turn_id, run_id, model, home_relay_id, project_id, slice_id, provider, billing, at, day, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_usd, filed_at)
        VALUES (?, 'run-1', ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)`);
      file.run("turn-1", "composer-2", selfRelayId, read.project.id, pits, "cursor", at, today, 12_400, 3_100, null, 410_000, null, at);
      file.run("turn-2", "claude-opus-5-5", selfRelayId, read.project.id, trees, "claude", at, today, 2_300, 8_800, 15_000, 1_250_000, 1.84, at);
      file.run("turn-3", "grok-4", selfRelayId, read.project.id, trees, "grok", at, today, 900, 1_200, null, null, 0.12, at);
      file.run("turn-4", "composer-2", selfRelayId, read.project.id, null, "cursor", at, today, 640, 220, null, 9_000, null, at);
      file.run("turn-5", "gpt-5", selfRelayId, read.project.id, pits, "github", at, lastWeek, 5_000, 700, null, 30_000, 0.21, at);
    });
    // A neutral relay name, not the machine's.
    expect((await apiOf(relay)("/api/settings/pwa-app-name", { method: "POST", body: { appName: "Relay A" } })).status).toBe(200);
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  for (const theme of THEMES) {
    test(`desktop, ${theme}: the totals, the tables by milestone, slice and week, and the Grok note`, async ({ page }, testInfo) => {
      await page.setViewportSize(DESKTOP);
      const projectPage = await openPage(page, theme);
      await expect(projectPage.locator('[data-block="usage"]')).toHaveCount(0);
      const usage = await openUsage(page, projectPage);
      await expect(usage.locator(".project-usage-totals")).toContainText("In all: 5 turns");
      await expect(usage.locator(".project-page-note", { hasText: "Counted since" })).toContainText("turns from before OAR counted usage do not count");
      await expect(usage.locator('[role="tab"]')).toHaveText([tEn("projects.usage.inAll"), tEn("projects.usage.byMilestone"), tEn("projects.usage.bySlice"), tEn("projects.usage.byWeek"), tEn("projects.usage.notes")]);
      await tab(usage, "slices");
      await expect(usage.locator(".project-usage-slices caption")).toHaveText(tEn("projects.usage.bySlice"));
      await expect(usage.locator(".project-usage-slices tr.is-loose")).toContainText(tEn("projects.usage.noSlice"));
      await tab(usage, "weeks");
      await expect(usage.locator(".project-usage-weeks tr.is-current")).toContainText(tEn("projects.usage.thisWeek"));
      // Counting began last week: this week and that one, nothing before.
      await expect(usage.locator(".project-usage-weeks tbody tr")).toHaveCount(2);
      await usage.screenshot({ path: testInfo.outputPath(`project-usage-desktop-${theme}.png`) });
      await tab(usage, "notes");
      await expect(usage.locator(".project-usage-note")).toContainText("API key can't be told apart");
    });

    test(`Pixel 7, ${theme}: the tables stack, each cell with its label, nothing wider than the screen`, async ({ browser }, testInfo) => {
      const context = await browser.newContext(devices["Pixel 7"]);
      try {
        const page = await context.newPage();
        const projectPage = await openPage(page, theme);
        const usage = await openUsage(page, projectPage);
        await tab(usage, "slices");
        await expect(usage.locator(".project-usage-slices thead")).toBeHidden();
        const label = await usage.locator(".project-usage-slices tbody td").nth(1)
          .evaluate((node) => getComputedStyle(node, "::before").content);
        expect(label).toContain(tEn("projects.usage.turns"));
        const width = page.viewportSize().width;
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        for (const box of await usage.locator("table:visible").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()))) {
          expect(box.right).toBeLessThanOrEqual(width);
        }
        await usage.screenshot({ path: testInfo.outputPath(`project-usage-phone-${theme}.png`) });
      } finally {
        await context.close();
      }
    });
  }
});

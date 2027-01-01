import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * The project page's usage, in its 📈 modal and on the unfolded items:
 *
 * - the page loads without the usage; 📈 sits between the settings and 🔄;
 * - 📈 opens a modal that reads the usage then, a tab per part (In all, By
 *   milestone, By slice, By week, Notes), one panel shown at a time; ✕ and
 *   Escape close it;
 * - an unfolded slice and its milestone show their own sums;
 * - both themes, light and dark.
 *
 * The turns are filed in the database as the relay files them: two under
 * slices of the first milestone, one Grok turn, one without a slice.
 */

const DESKTOP = { width: 1440, height: 1000 };
const THEMES = ["light", "dark"];
const owner = { kind: "person" };

function localDay(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

test.describe.serial("the project page's usage modal", () => {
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
    await view.locator(".project-row", { hasText: "Greenhouse" }).locator(".project-name").click();
    const projectPage = page.locator(".project-page");
    await expect(projectPage.locator(".project-page-head")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBe(theme === "light" ? "light" : null);
    return projectPage;
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    relay = await seeded(relay, (service, db, selfRelayId) => {
      service.createProject(owner, { key: "greenhouse", name: "Greenhouse", goal: "Seedlings under glass" });
      service.addMilestone(owner, "greenhouse", { key: "seed", title: "Seedlings" });
      service.addSlice(owner, "greenhouse", { milestone: "seed", key: "trays", title: "Sow the trays" });
      service.addSlice(owner, "greenhouse", { milestone: "seed", key: "light", title: "Hang the lamps" });
      service.addMilestone(owner, "greenhouse", { key: "pot", title: "Potting on" });
      service.addSlice(owner, "greenhouse", { milestone: "pot", key: "pots", title: "Fill the pots" });
      service.updateProject(owner, "greenhouse", { state: "active" });
      const read = service.readProject("greenhouse", { historyLimit: 0 });
      const [trays, light] = read.milestones[0].slices.map((slice) => slice.id);
      const now = new Date();
      const today = localDay(now);
      const at = now.toISOString();
      const file = db.prepare(`INSERT INTO project_usage_turns
        (turn_id, run_id, model, home_relay_id, project_id, slice_id, provider, billing, at, day, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_usd, filed_at)
        VALUES (?, 'run-1', ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)`);
      file.run("turn-1", "composer-2", selfRelayId, read.project.id, trays, "cursor", at, today, 12_400, 3_100, null, 410_000, null, at);
      file.run("turn-2", "claude-opus-5-5", selfRelayId, read.project.id, trays, "claude", at, today, 2_300, 8_800, 15_000, 1_250_000, 1.84, at);
      file.run("turn-3", "grok-4", selfRelayId, read.project.id, light, "grok", at, today, 900, 1_200, null, null, 0.12, at);
      file.run("turn-4", "composer-2", selfRelayId, read.project.id, null, "cursor", at, today, 640, 220, null, 9_000, null, at);
    });
    // A neutral relay name, not the machine's.
    expect((await apiOf(relay)("/api/settings/pwa-app-name", { method: "POST", body: { appName: "Relay A" } })).status).toBe(200);
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  for (const theme of THEMES) {
    test(`${theme}: 📈 opens the usage modal, its tabs switch, ✕ and Escape close it`, async ({ page }, testInfo) => {
      await page.setViewportSize(DESKTOP);
      const reads = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (/^\/api\/projects\/[^/]+$/.test(url.pathname)) reads.push(url.search);
      });
      const projectPage = await openPage(page, theme);
      // The page itself: no usage block, and its read asks for none.
      await expect(projectPage.locator('[data-block="usage"]')).toHaveCount(0);
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every((search) => !search.includes("usage=1"))).toBe(true);
      const actions = await projectPage.locator(".project-page-toolbar-actions > button").evaluateAll((nodes) => nodes.map((node) => node.dataset.pageAction));
      expect(actions.slice(-2)).toEqual(["usage", "refresh"]);
      expect(actions.indexOf("settings")).toBeLessThan(actions.indexOf("usage"));
      const button = projectPage.locator('[data-page-action="usage"]');
      await expect(button).toHaveAttribute("aria-label", tEn("projects.usage.button"));
      await projectPage.locator(".project-page-toolbar").screenshot({ path: testInfo.outputPath(`usage-header-${theme}.png`) });

      await button.click();
      const usage = page.locator("dialog.project-usage-dialog");
      await expect(usage).toBeVisible();
      await expect(usage.locator("#project-usage-title")).toHaveText("Usage: Greenhouse");
      const tabs = usage.locator('[role="tab"]');
      await expect(tabs).toHaveText([tEn("projects.usage.inAll"), tEn("projects.usage.byMilestone"), tEn("projects.usage.bySlice"), tEn("projects.usage.byWeek"), tEn("projects.usage.notes")]);
      expect(reads.some((search) => search.includes("usage=1"))).toBe(true);
      const shown = () => usage.locator(".project-usage-panel:not([hidden])");
      await expect(shown()).toHaveCount(1);
      await expect(usage.locator(".project-usage-totals")).toContainText("In all: 4 turns");
      await expect(usage.locator(".project-page-note", { hasText: "Counted since" })).toBeVisible();
      await usage.screenshot({ path: testInfo.outputPath(`usage-modal-totals-${theme}.png`) });
      const panels = { milestones: tEn("projects.usage.byMilestone"), slices: tEn("projects.usage.bySlice"), weeks: tEn("projects.usage.byWeek") };
      for (const [id, caption] of Object.entries(panels)) {
        await usage.locator(`[data-usage-tab="${id}"]`).click();
        await expect(usage.locator(`[data-usage-tab="${id}"]`)).toHaveAttribute("aria-selected", "true");
        await expect(shown()).toHaveCount(1);
        await expect(shown().locator("caption")).toHaveText(caption);
        await usage.screenshot({ path: testInfo.outputPath(`usage-modal-${id}-${theme}.png`) });
      }
      await expect(shown().locator("tr.is-current")).toContainText(tEn("projects.usage.thisWeek"));
      await usage.locator('[data-usage-tab="slices"]').click();
      await expect(shown().locator("tr.is-loose")).toContainText(tEn("projects.usage.noSlice"));
      await usage.locator('[data-usage-tab="notes"]').click();
      await expect(shown().locator(".project-usage-note")).toContainText("API key can't be told apart");
      await usage.screenshot({ path: testInfo.outputPath(`usage-modal-notes-${theme}.png`) });

      await usage.locator(".project-usage-close").click();
      await expect(page.locator("dialog.project-usage-dialog")).toHaveCount(0);
      await expect(button).toBeFocused();
      // Again, and Escape closes it too; it opens on In all.
      await button.click();
      const again = page.locator("dialog.project-usage-dialog");
      await expect(again.locator('[data-usage-tab="totals"]')).toHaveAttribute("aria-selected", "true");
      // The keyboard: the active tab takes the focus, ←/→ and End move along the strip.
      await again.locator('[data-usage-tab="totals"]').focus();
      await page.keyboard.press("ArrowRight");
      await expect(again.locator('[data-usage-tab="milestones"]')).toBeFocused();
      await expect(again.locator(".project-usage-panel:not([hidden])")).toHaveAttribute("data-usage-panel", "milestones");
      await page.keyboard.press("End");
      await expect(again.locator('[data-usage-tab="notes"]')).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(again.locator('[data-usage-tab="totals"]')).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(again.locator(".project-usage-panel:not([hidden])")).toHaveAttribute("data-usage-panel", "notes");
      await page.keyboard.press("Escape");
      await expect(page.locator("dialog.project-usage-dialog")).toHaveCount(0);
    });

    test(`${theme}: an unfolded slice and its milestone show their own sums`, async ({ page }, testInfo) => {
      await page.setViewportSize(DESKTOP);
      const projectPage = await openPage(page, theme);
      const milestone = projectPage.locator(".project-milestone-fold", { hasText: "Seedlings" });
      if (!(await milestone.evaluate((node) => node.open))) await milestone.locator("summary.project-milestone-head").click();
      await expect(milestone.locator(":scope > .project-milestone-usage")).toContainText("Usage: 3 turns · 15.6k input · 13.1k output");
      const slice = milestone.locator(".project-slice", { hasText: "Sow the trays" });
      await expect(slice.locator(".project-slice-usage")).toBeHidden();
      await slice.locator("button.project-slice-head[data-slice-fold]").click();
      await expect(slice.locator(".project-slice-usage")).toBeVisible();
      await expect(slice.locator(".project-slice-usage")).toContainText("Usage: 2 turns · 14.7k input · 11.9k output");
      // A slice without turns shows none.
      const pots = projectPage.locator(".project-slice", { hasText: "Fill the pots" });
      await expect(pots.locator(".project-slice-usage")).toHaveCount(0);
      await milestone.screenshot({ path: testInfo.outputPath(`usage-unfolded-${theme}.png`) });
    });
  }
});

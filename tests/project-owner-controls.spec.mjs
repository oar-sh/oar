import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { escapeRe, tEn } from "./i18n-en.mjs";

/**
 * The owner's controls on a project's page, on a relay of its own:
 *
 * - on a Pixel 7: each milestone's and each slice's "…" menu and every
 *   dialog they open (Rename, Add milestone, Add slice, Edit, Drop, Remove
 *   link) fit the screen; Esc and Cancel close them and give the "…" the
 *   focus back; nothing is wider than the screen; Add milestone is a + in
 *   the pinned bar, a finger's size, and the bar stays one row at 360 px;
 * - at 1280: Close is off with its reason while a slice is open; Rename,
 *   Close, Add milestone, Add slice, Edit, Drop, Restore and Remove link
 *   change the project, and the page shows the change; with Settings →
 *   Projects → New milestones on Top, a new milestone goes above the open,
 *   parked and closed ones and is scrolled into view with its "…" focused;
 * - Release claim… on a slice a session holds in progress: its dialog names
 *   the session and fits a phone; at 1280 it gives the slice back to ready,
 *   and the changes show the owner's reason.
 *
 * Each step leaves a screenshot in the test's output folder. The project is
 * made in the relay's database while it is stopped (project-seed-helpers.mjs).
 */

const owner = { kind: "person" };
const PHONE = devices["Pixel 7"];
const DESKTOP = { viewport: { width: 1280, height: 800 } };

test.describe.serial("the owner's controls on a project's page", () => {
  test.describe.configure({ timeout: 240_000 });

  let relay = null;
  const suffix = Date.now();
  const api = (...args) => apiOf(relay)(...args);

  async function conversation(text) {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload.conversationId;
  }

  async function openPage(page) {
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    const view = page.locator(".projects-view");
    const projectPage = page.locator(".project-page");
    await expect(async () => {
      if (await view.isVisible()) await view.locator(".project-row", { hasText: "Orchard" }).locator(".project-name").click({ timeout: 2_000 });
      else if (!(await projectPage.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      await expect(projectPage.locator(".project-page-name")).toHaveText("Orchard", { timeout: 2_000 });
      await expect(projectPage.locator('[data-block="milestones"] .project-slice').first()).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    return projectPage;
  }

  const milestone = (root, title) => root.locator(".project-milestone", { has: root.page().locator(".project-milestone-title", { hasText: new RegExp(`^${title}$`) }) });
  const slice = (root, key) => root.locator(".project-slice", { has: root.page().locator(".project-slice-key", { hasText: new RegExp(`^${key}$`) }) });
  const menu = (page) => page.locator("body > .context-menu");
  const entries = (page) => menu(page).locator("button, .context-menu-note").allTextContents();
  const dialog = (page) => page.locator("dialog[open]");
  const noOverflow = (page) => page.evaluate(() => [...document.querySelectorAll(".project-page *, dialog[open] *, .context-menu *")]
    .filter((node) => node.getBoundingClientRect().right > window.innerWidth + 1).map((node) => node.className || node.tagName));

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    const picker = await conversation(`orchard picker ${suffix}`);
    const checker = await conversation(`orchard checker ${suffix}`);
    relay = await seeded(relay, (service, db, selfRelayId) => {
      service.createProject(owner, { key: "orchard", name: "Orchard", goal: "Fruit by autumn" });
      service.addMilestone(owner, "orchard", { key: "trees", title: "Trees", goal: "Every tree in the ground" });
      service.addMilestone(owner, "orchard", { key: "hedges", title: "Hedges" });
      service.addMilestone(owner, "orchard", { key: "shed", title: "Shed" });
      service.addMilestone(owner, "orchard", { key: "fence", title: "Fence" });
      service.addSlice(owner, "orchard", { milestone: "trees", key: "apple", title: "Plant the apple trees" });
      service.addSlice(owner, "orchard", { milestone: "trees", key: "pear", title: "Plant the pear", notes: "Two rows by the wall", state: "ready" });
      service.addSlice(owner, "orchard", { milestone: "trees", key: "plum", title: "Plant the plum" });
      service.addSlice(owner, "orchard", { milestone: "hedges", key: "privet", title: "Cut the privet" });
      service.updateProject(owner, "orchard", { state: "active" });
      const agent = (conversationId) => ({ kind: "agent", relayId: selfRelayId, conversationId, calledAs: conversationId, rights: [], lineage: [{ relayId: selfRelayId, conversationId }] });
      for (const [key, by] of [["apple", picker], ["privet", picker]]) {
        service.setSliceState(agent(by), "orchard", key, { state: "in_progress" });
        service.setSliceState(agent(by), "orchard", key, { state: "implemented" });
        service.setSliceState(agent(checker), "orchard", key, { state: "verified", checkNote: `${key} done` });
      }
      // Beehives: a slice the picker holds in progress, for Release claim….
      service.addMilestone(owner, "orchard", { key: "bees", title: "Beehives" });
      service.addSlice(owner, "orchard", { milestone: "bees", key: "hive", title: "Set up the hive", state: "ready" });
      service.setSliceState(agent(picker), "orchard", "hive", { state: "in_progress" });
      service.addLink(owner, "orchard", { kind: "url", ref: "https://example.com/pear", title: "Planting guide", slice: "pear" });
      service.addLink(owner, "orchard", { kind: "url", ref: "https://example.com/soil", title: "Soil test", slice: "pear" });
      service.parkMilestone(owner, "orchard", "shed");
      service.closeMilestone(owner, "orchard", "fence");
      for (const id of [picker, checker]) db.prepare(`UPDATE queue SET status = 'done' WHERE conversation_id = ?`).run(id);
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("phone: every menu and dialog fits the screen; Esc and Cancel give the \"…\" the focus back", async ({ browser }) => {
    const context = await browser.newContext(PHONE);
    const page = await context.newPage();
    const shot = (name) => test.info().outputPath(`owner-phone-${name}.png`);
    try {
      const root = await openPage(page);
      await page.screenshot({ path: shot("page") });

      const trees = milestone(root, "Trees");
      await trees.locator('[data-page-action="milestone-menu"]').click();
      expect(await entries(page)).toEqual([tEn("project.milestoneMenu.rename"), tEn("project.milestoneMenu.close"), tEn("project.milestone.closeOpen", { count: 2, keys: "pear, plum" }), tEn("project.milestoneMenu.park"), tEn("project.milestoneMenu.addSlice")]);
      await expect(menu(page).locator("button", { hasText: new RegExp("^" + escapeRe(tEn("project.milestoneMenu.close")) + "$") })).toBeDisabled();
      expect(await noOverflow(page)).toEqual([]);
      await page.screenshot({ path: shot("milestone-menu") });
      await page.keyboard.press("Escape");
      await expect(menu(page)).toHaveCount(0);
      await expect(trees.locator('[data-page-action="milestone-menu"]')).toBeFocused();

      for (const [label, name] of [[tEn("project.milestoneMenu.rename"), "rename"], [tEn("project.milestoneMenu.addSlice"), "add-slice"]]) {
        await trees.locator('[data-page-action="milestone-menu"]').click();
        await menu(page).locator("button", { hasText: label }).click();
        await expect(dialog(page)).toBeVisible();
        expect(await noOverflow(page)).toEqual([]);
        await page.screenshot({ path: shot(`${name}-dialog`) });
        await dialog(page).locator(".project-reopen-cancel").click();
        await expect(dialog(page)).toHaveCount(0);
        await expect(trees.locator('[data-page-action="milestone-menu"]')).toBeFocused();
      }

      // Add milestone: a + in the pinned bar, a finger's size, named for a screen reader.
      const add = root.locator('.project-page-toolbar [data-page-action="add-milestone"]');
      await expect(add).toHaveAccessibleName(tEn("project.milestoneDialog.addTitle"));
      await expect(add.locator(".project-page-add-text")).toBeHidden();
      const box = await add.boundingBox();
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      await add.click();
      await expect(dialog(page)).toBeVisible();
      await page.screenshot({ path: shot("add-milestone-dialog") });
      await page.keyboard.press("Escape");
      await expect(dialog(page)).toHaveCount(0);
      await expect(add).toBeFocused();
      await add.click();
      await dialog(page).locator(".project-reopen-cancel").click();
      await expect(add).toBeFocused();

      // At 360 px the bar keeps one row and nothing is wider than the screen.
      await page.setViewportSize({ width: 360, height: 740 });
      const bar = root.locator(".project-page-toolbar");
      const tops = await bar.locator("button, a").evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().top)));
      expect(new Set(tops).size, `one row: ${tops}`).toBe(1);
      expect(await noOverflow(page)).toEqual([]);
      await bar.screenshot({ path: shot("header-360") });
      await page.setViewportSize(PHONE.viewport);

      const pear = slice(root, "pear");
      await pear.locator('[data-page-action="slice-menu"]').click();
      expect(await entries(page)).toEqual([tEn("project.sliceMenu.edit"), tEn("project.sliceMenu.verify"), tEn("project.sliceMenu.move"), tEn("project.sliceMenu.drop")]);
      expect(await noOverflow(page)).toEqual([]);
      await page.screenshot({ path: shot("slice-menu") });
      for (const [label, name] of [[tEn("project.sliceMenu.edit"), "edit"], [tEn("project.sliceMenu.drop"), "drop"]]) {
        if (!(await menu(page).count())) await pear.locator('[data-page-action="slice-menu"]').click();
        await menu(page).locator("button", { hasText: label }).click();
        await expect(dialog(page)).toBeVisible();
        expect(await noOverflow(page)).toEqual([]);
        await page.screenshot({ path: shot(`${name}-dialog`) });
        await dialog(page).locator(".project-reopen-cancel").click();
        await expect(pear.locator('[data-page-action="slice-menu"]')).toBeFocused();
      }

      await pear.locator("button.project-slice-head").click();
      await expect(pear.locator(".project-page-link")).toHaveCount(2);
      await page.screenshot({ path: shot("links") });
      await pear.locator('[data-page-action="remove-link"]').first().click();
      await expect(dialog(page)).toBeVisible();
      await page.screenshot({ path: shot("remove-link-dialog") });
      await dialog(page).locator(".project-reopen-cancel").click();
      await expect(pear.locator('[data-page-action="remove-link"]').first()).toBeFocused();
      expect(await noOverflow(page)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("desktop: Rename, Close, Add milestone, Add slice, Edit, Drop, Restore and Remove link change the project", async ({ browser }) => {
    const context = await browser.newContext(DESKTOP);
    const page = await context.newPage();
    const shot = (name) => test.info().outputPath(`owner-desktop-${name}.png`);
    try {
      const root = await openPage(page);
      const menuOf = (title) => milestone(root, title).locator('[data-page-action="milestone-menu"]');
      await menuOf("Trees").click();
      await page.screenshot({ path: shot("milestone-menu") });
      await menu(page).locator("button", { hasText: tEn("project.milestoneMenu.rename") }).click();
      await dialog(page).locator('[name="title"]').fill("Fruit trees");
      await page.screenshot({ path: shot("rename-dialog") });
      await dialog(page).locator(".project-reopen-submit").click();
      await expect(dialog(page)).toHaveCount(0);
      await expect(milestone(root, "Fruit trees")).toHaveCount(1);
      await expect(menuOf("Fruit trees")).toBeFocused();

      // Hedges: every slice verified, so Close goes.
      await menuOf("Hedges").click();
      expect(await entries(page)).toEqual([tEn("project.milestoneMenu.rename"), tEn("project.milestoneMenu.close"), tEn("project.milestoneMenu.park"), tEn("project.milestoneMenu.addSlice")]);
      await menu(page).locator("button", { hasText: new RegExp("^" + escapeRe(tEn("project.milestoneMenu.close")) + "$") }).click();
      await expect(milestone(root, "Hedges").locator(".project-milestone-closed")).toHaveText("closed");

      await root.locator(".project-page-toolbar").screenshot({ path: shot("header") });
      await root.locator('.project-page-toolbar [data-page-action="add-milestone"]').click();
      await dialog(page).locator('[name="title"]').fill("Greenhouse");
      await dialog(page).locator('[name="key"]').fill("glass");
      await page.screenshot({ path: shot("add-milestone-dialog") });
      await dialog(page).locator(".project-reopen-submit").click();
      await expect(milestone(root, "Greenhouse")).toHaveCount(1);
      await expect(menuOf("Greenhouse")).toBeFocused();
      const titles = () => root.locator(".project-milestone-title").allTextContents();
      expect((await titles()).at(-1), "Bottom, the default: last").toBe("Greenhouse");

      await menuOf("Greenhouse").click();
      await menu(page).locator("button", { hasText: tEn("project.milestoneMenu.addSlice") }).click();
      await dialog(page).locator('[name="key"]').fill("tomato");
      await dialog(page).locator('[name="title"]').fill("Sow the tomatoes");
      await dialog(page).locator('input[name="state"][value="ready"]').check();
      await page.screenshot({ path: shot("add-slice-dialog") });
      await dialog(page).locator(".project-reopen-submit").click();
      await expect(slice(root, "tomato").locator(".project-slice-chip")).toHaveText(tEn("project.state.ready"));
      await expect(slice(root, "tomato").locator('[data-page-action="slice-menu"]')).toBeFocused();

      const pear = slice(root, "pear");
      await pear.locator('[data-page-action="slice-menu"]').click();
      await page.screenshot({ path: shot("slice-menu") });
      await menu(page).locator("button", { hasText: tEn("project.sliceMenu.edit") }).click();
      await dialog(page).locator('[name="title"]').fill("Plant the pears");
      await dialog(page).locator('input[name="state"][value="planned"]').check();
      await page.screenshot({ path: shot("edit-dialog") });
      await dialog(page).locator(".project-reopen-submit").click();
      await expect(pear.locator(".project-slice-title")).toHaveText("Plant the pears");
      await expect(pear.locator(".project-slice-chip")).toHaveText(tEn("project.state.planned"));

      const plum = slice(root, "plum");
      await plum.locator('[data-page-action="slice-menu"]').click();
      await menu(page).locator("button", { hasText: tEn("project.sliceMenu.drop") }).click();
      await dialog(page).locator('[name="note"]').fill("No room for a plum this year");
      await page.screenshot({ path: shot("drop-dialog") });
      await dialog(page).locator(".project-reopen-submit").click();
      await expect(plum.locator(".project-slice-chip")).toHaveText(tEn("project.state.dropped"));
      await plum.locator('[data-page-action="slice-menu"]').click();
      await menu(page).locator("button", { hasText: tEn("project.sliceMenu.restore") }).click();
      await expect(plum.locator(".project-slice-chip")).toHaveText(tEn("project.state.planned"));

      // Every slice of the trees is planned or verified: Close stays off.
      await menuOf("Fruit trees").click();
      await expect(menu(page).locator("button", { hasText: new RegExp("^" + escapeRe(tEn("project.milestoneMenu.close")) + "$") })).toBeDisabled();
      await page.keyboard.press("Escape");

      if ((await pear.locator("button.project-slice-head").getAttribute("aria-expanded")) !== "true") await pear.locator("button.project-slice-head").click();
      await expect(pear.locator(".project-page-link")).toHaveCount(2);
      await pear.locator('[data-page-action="remove-link"]').first().click();
      await page.screenshot({ path: shot("remove-link-dialog") });
      await dialog(page).locator(".project-reopen-submit").click();
      await expect(pear.locator(".project-page-link")).toHaveCount(1);
      await expect(pear.locator('[data-page-action="remove-link"]')).toBeFocused();
      await page.screenshot({ path: shot("after") });
      const changes = await root.locator('[data-block="changes"] .project-page-change-text').allTextContents();
      expect(changes.join("\n")).toContain("Link removed (url)");
      expect(changes.join("\n")).toContain("Milestone hedges closed");
    } finally {
      await context.close();
    }
  });

  test("Release claim…: the dialog names the session that holds the slice; with a reason, the slice is ready and the changes say why", async ({ browser }) => {
    // Beehives is not the current milestone: it opens by its head.
    async function hiveOf(root) {
      const bees = milestone(root, "Beehives");
      if (!(await bees.locator("details.project-milestone-fold").evaluate((node) => node.open))) await bees.locator("summary.project-milestone-head").click();
      const hive = slice(root, "hive");
      await expect(hive.locator('[data-page-action="slice-menu"]')).toBeVisible();
      return hive;
    }
    const lead = (holder) => `Held by ${holder}. It goes back to ready, for any session to take.`;

    await test.step("phone: the slice menu offers Release claim…, its dialog fits the screen, Cancel gives the \"…\" the focus back", async () => {
      const context = await browser.newContext(PHONE);
      const page = await context.newPage();
      const shot = (name) => test.info().outputPath(`owner-phone-${name}.png`);
      try {
        const hive = await hiveOf(await openPage(page));
        await expect(hive.locator(".project-slice-chip")).toHaveText(tEn("project.state.inProgress"));
        const holder = (await hive.locator(".project-slice-owner").textContent()).replace(/^Owner session: /, "");
        expect(holder).toBeTruthy();
        await hive.locator('[data-page-action="slice-menu"]').click();
        expect(await entries(page)).toEqual([tEn("project.sliceMenu.edit"), tEn("project.sliceMenu.verify"), tEn("project.sliceMenu.move"), tEn("project.sliceMenu.release"), tEn("project.sliceMenu.drop")]);
        await menu(page).locator("button", { hasText: tEn("project.sliceMenu.release") }).click();
        await expect(dialog(page).locator(".project-reopen-title")).toHaveText("Release the claim on hive");
        await expect(dialog(page).locator(".project-reopen-lead")).toHaveText(lead(holder));
        expect(await noOverflow(page)).toEqual([]);
        await page.screenshot({ path: shot("release-dialog") });
        await dialog(page).locator(".project-reopen-cancel").click();
        await expect(dialog(page)).toHaveCount(0);
        await expect(hive.locator('[data-page-action="slice-menu"]')).toBeFocused();
        await expect(hive.locator(".project-slice-chip")).toHaveText(tEn("project.state.inProgress"));
      } finally {
        await context.close();
      }
    });

    await test.step("desktop: Release with a reason puts the slice in Ready, drops its owner session and writes the reason into the changes", async () => {
      const context = await browser.newContext(DESKTOP);
      const page = await context.newPage();
      const shot = (name) => test.info().outputPath(`owner-desktop-${name}.png`);
      try {
        const root = await openPage(page);
        const hive = await hiveOf(root);
        await hive.locator('[data-page-action="slice-menu"]').click();
        await menu(page).locator("button", { hasText: tEn("project.sliceMenu.release") }).click();
        await dialog(page).locator('[name="note"]').fill("  The picker moved on to the pears  ");
        await page.screenshot({ path: shot("release-dialog") });
        await dialog(page).locator(".project-reopen-submit").click();
        await expect(dialog(page)).toHaveCount(0);
        await expect(hive.locator(".project-slice-chip")).toHaveText(tEn("project.state.ready"));
        await expect(hive.locator(".project-slice-owner")).toHaveCount(0);
        await expect(hive.locator('[data-page-action="slice-menu"]')).toBeFocused();
        await expect(root.locator('[data-block="changes"] .project-page-change-text', { hasText: "hive: In progress → Ready" }))
          .toHaveText(["hive: In progress → Ready: claim released by the owner: The picker moved on to the pears"]);
        await page.screenshot({ path: shot("released") });

        // Ready now: no claim to release.
        await hive.locator('[data-page-action="slice-menu"]').click();
        expect(await entries(page)).toEqual([tEn("project.sliceMenu.edit"), tEn("project.sliceMenu.verify"), tEn("project.sliceMenu.move"), tEn("project.sliceMenu.drop")]);
        await page.keyboard.press("Escape");
      } finally {
        await context.close();
      }
    });
  });

  // Last: a new milestone on top becomes the current one, which the tests above do not expect.
  test("desktop: with New milestones on Top a new milestone goes above the open, parked and closed ones, scrolled into view, its \"…\" focused", async ({ browser }) => {
    const context = await browser.newContext(DESKTOP);
    const page = await context.newPage();
    const shot = (name) => test.info().outputPath(`owner-desktop-${name}.png`);
    try {
      const root = await openPage(page);
      const menuOf = (title) => milestone(root, title).locator('[data-page-action="milestone-menu"]');
      const titles = () => root.locator(".project-milestone-title").allTextContents();

      // Settings → General → Projects → New milestones: Top. The open page
      // follows it at once: a new milestone goes above the open, parked
      // (Shed) and closed (Fence, Hedges) ones, scrolled into view, its "…" focused.
      await page.evaluate(() => window.openSettingsModal("general"));
      const projects = page.locator("#settings-section-projects");
      await projects.scrollIntoViewIfNeeded();
      await expect(page.locator("#project-new-milestones-select")).toBeEnabled();
      await page.locator("#project-new-milestones-select").selectOption("top");
      await expect(page.locator("#project-placement-status")).toHaveText(tEn("projects.placement.milestonesTop"));
      await projects.screenshot({ path: shot("setting-projects") });
      await page.keyboard.press("Escape");
      await expect(page.locator("#settings-modal")).not.toHaveClass(/visible/);
      await root.locator('[data-block="changes"]').scrollIntoViewIfNeeded();
      await root.locator('.project-page-toolbar [data-page-action="add-milestone"]').click();
      await dialog(page).locator('[name="title"]').fill("Seedlings");
      await dialog(page).locator('[name="key"]').fill("seedlings");
      await dialog(page).locator(".project-reopen-submit").click();
      await expect(menuOf("Seedlings")).toBeFocused();
      expect((await titles())[0]).toBe("Seedlings");
      expect(await titles()).toEqual(expect.arrayContaining(["Shed", "Fence", "Hedges"]));
      await expect(milestone(root, "Seedlings")).toBeInViewport();
      await page.screenshot({ path: shot("top-added") });
      const reset = await api("/api/settings/project-placement", { method: "POST", body: { milestones: "bottom" } });
      expect(reset.status).toBe(200);
    } finally {
      await context.close();
    }
  });
});

import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { clickHeaderAction } from "./header-actions-helpers.mjs";
import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * Release groups on a project's page, on a relay of its own: a group folded
 * or unfolded by hand, and its Single slices box, stay so
 *
 * - through a reload of the browser, another project's page and back, a
 *   change that repaints the page, and a search;
 * - when the project is closed and opened again: Back to the list and the
 *   project's row, and the Projects button to the chat and back.
 *
 * And the page funnel's Releases: All, Open or Released, counted, kept
 * through a reload, the funnel lit while not All.
 *
 * Two projects with the same two open groups, and a third with a released
 * group and an open one, are made in the relay's database while it is
 * stopped (project-seed-helpers.mjs), beside one conversation, the chat a
 * closed Projects view goes back to; each test starts in a browser that
 * keeps nothing yet.
 */

const DESKTOP = { width: 1280, height: 800 };
const owner = { kind: "person" };

test.describe("a project's page: release groups keep their folds", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  let chat = "";
  const api = (...args) => apiOf(relay)(...args);

  const pageOf = (page) => page.locator(".project-page");
  const group = (page, key) => pageOf(page).locator(".project-release", { has: page.locator(".project-release-key", { hasText: new RegExp(`^${key.replaceAll(".", "\\.")}$`) }) });
  const fold = (page, key) => group(page, key).locator(":scope > .project-release-fold");
  const singles = (page, key) => fold(page, key).locator(":scope > .project-release-singles");
  // Group 2.0.0, group 2.1.0, the Single slices of 2.1.0: open or not.
  const state = async (page) => [
    await fold(page, "2.0.0").evaluate((node) => node.open),
    await fold(page, "2.1.0").evaluate((node) => node.open),
    await singles(page, "2.1.0").evaluate((node) => node.open),
  ];

  async function shows(page, name) {
    await expect(pageOf(page).locator(".project-page-name")).toHaveText(name);
    await expect(pageOf(page).locator(".project-release").first()).toBeVisible();
  }

  async function openProject(page, name) {
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    const view = page.locator(".projects-view");
    const projectPage = pageOf(page);
    // Projects opens at the list the first time, and at the project open
    // last after a reload.
    await expect(async () => {
      if (await view.isVisible()) await view.locator(".project-row", { hasText: name }).locator(".project-name").click({ timeout: 2_000 });
      else if (!(await projectPage.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      await expect(projectPage.locator(".project-page-name")).toHaveText(name, { timeout: 2_000 });
      await expect(projectPage.locator(".project-release").first()).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    return projectPage;
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    const queued = await api("/api/message", { method: "POST", body: { text: `orchard rota ${Date.now()}`, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    chat = queued.payload.conversationId;
    relay = await seeded(relay, (service) => {
      for (const [key, name] of [["plum", "Plum orchard"], ["hazel", "Hazel hedge"]]) {
        service.createProject(owner, { key, name, goal: "Fruit by autumn" });
        service.addMilestone(owner, key, { key: "trees", title: "Trees" });
        service.addMilestone(owner, key, { key: "fence", title: "Fence" });
        service.addSlice(owner, key, { milestone: "trees", key: "graft", title: "Graft the saplings" });
        service.addSlice(owner, key, { milestone: "fence", key: "posts", title: "Set the posts" });
        service.addSlice(owner, key, { milestone: "fence", key: "wire", title: "String the wire" });
        service.addReleaseGroup(owner, key, { key: "2.0.0", title: "Autumn" });
        service.addReleaseGroup(owner, key, { key: "2.1.0", title: "Winter" });
        service.setReleaseMembers(owner, key, "2.0.0", { add: { milestones: ["trees"], slices: ["wire"] } });
        service.setReleaseMembers(owner, key, "2.1.0", { add: { slices: ["posts"] } });
        service.updateProject(owner, key, { state: "active" });
      }
      // A third with a released group and an open one, for the funnel's Releases.
      service.createProject(owner, { key: "pear", name: "Pear row", goal: "Pears by autumn" });
      service.addMilestone(owner, "pear", { key: "shed", title: "Tool shed" });
      service.addMilestone(owner, "pear", { key: "rows", title: "Pear rows" });
      service.addSlice(owner, "pear", { milestone: "shed", key: "roof", title: "Mend the roof" });
      service.addSlice(owner, "pear", { milestone: "rows", key: "plant", title: "Plant the rows" });
      const { releaseGroupId: shipped } = service.addReleaseGroup(owner, "pear", { key: "1.9.0", title: "Summer" });
      service.addReleaseGroup(owner, "pear", { key: "2.0.0", title: "Autumn" });
      service.setReleaseMembers(owner, "pear", shipped, { add: { milestones: ["shed"] } });
      service.setReleaseMembers(owner, "pear", "2.0.0", { add: { milestones: ["rows"] } });
      const roof = service.readProject("pear", { historyLimit: 0 }).milestones.flatMap((m) => m.slices).find((s) => s.key === "roof");
      service.setSliceState(owner, "pear", roof.id, { state: "dropped", note: "not needed" });
      service.closeRelease(owner, "pear", shipped, { commit: "a".repeat(40) });
      service.updateProject(owner, "pear", { state: "active" });
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("a group folded, another's Single slices folded: kept through a reload, another project and back, a change of the project, and a search", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    let projectPage = await openProject(page, "Plum orchard");
    // An open group starts unfolded, its Single slices too.
    await expect(fold(page, "2.0.0")).toHaveJSProperty("open", true);
    await expect(singles(page, "2.0.0")).toHaveJSProperty("open", true);
    expect(await state(page)).toEqual([true, true, true]);

    await fold(page, "2.0.0").locator(":scope > summary").click();
    await singles(page, "2.1.0").locator(":scope > summary").click();
    expect(await state(page)).toEqual([false, true, false]);

    await test.step("a reload of the browser", async () => {
      projectPage = await openProject(page, "Plum orchard");
      expect(await state(page)).toEqual([false, true, false]);
    });

    await test.step("another project's page and back", async () => {
      await projectPage.locator('[data-page-action="back"]').click();
      const view = page.locator(".projects-view");
      await view.locator(".project-row", { hasText: "Hazel hedge" }).locator(".project-name").click();
      await shows(page, "Hazel hedge");
      // Its own groups are as they start.
      expect(await state(page)).toEqual([true, true, true]);
      await projectPage.locator('[data-page-action="back"]').click();
      await view.locator(".project-row", { hasText: "Plum orchard" }).locator(".project-name").click();
      await shows(page, "Plum orchard");
      expect(await state(page)).toEqual([false, true, false]);
    });

    await test.step("a change of the project repaints the page", async () => {
      const read = await api("/api/projects/plum");
      expect(read.status, JSON.stringify(read.payload)).toBe(200);
      const added = await api("/api/projects/plum/milestones", { method: "POST", body: { key: "gate", title: "Garden gate", goal: "", version: read.payload.project.version } });
      expect(added.status, JSON.stringify(added.payload)).toBe(200);
      await expect(projectPage.locator(".project-milestone-title", { hasText: "Garden gate" })).toBeVisible();
      expect(await state(page)).toEqual([false, true, false]);
      await projectPage.locator('[data-page-action="refresh"]').click();
      await expect(projectPage.locator(".project-milestone-title", { hasText: "Garden gate" })).toBeVisible();
      expect(await state(page)).toEqual([false, true, false]);
    });

    await test.step("a search opens what it finds; cleared, the folds are as before, and after a reload too", async () => {
      await projectPage.locator('[data-page-action="page-filter"]').click();
      const field = page.locator(".project-filter-popover .project-filter-search");
      await field.fill("wire");
      await expect(fold(page, "2.0.0")).toHaveJSProperty("open", true);
      await field.fill("posts");
      await expect(singles(page, "2.1.0")).toHaveJSProperty("open", true);
      await field.fill("");
      await expect(fold(page, "2.0.0")).toHaveJSProperty("open", false);
      expect(await state(page)).toEqual([false, true, false]);
      await page.keyboard.press("Escape");
      projectPage = await openProject(page, "Plum orchard");
      expect(await state(page)).toEqual([false, true, false]);
    });

    await test.step("unfolded again by hand: kept through a reload", async () => {
      await fold(page, "2.0.0").locator(":scope > summary").click();
      await singles(page, "2.1.0").locator(":scope > summary").click();
      expect(await state(page)).toEqual([true, true, true]);
      projectPage = await openProject(page, "Plum orchard");
      expect(await state(page)).toEqual([true, true, true]);
    });
  });

  test("a group folded, another's Single slices folded: kept when the project is closed and opened again; unfolded by hand, kept the same way", async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const projectPage = pageOf(page);
    const view = page.locator(".projects-view");
    const openChat = () => new URL(page.url()).searchParams.get("conv");

    // The chat first, then Projects from its header: the list, and the project's row.
    await page.addInitScript((id) => { localStorage.setItem("copilot_last_conv", id); }, chat);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    await expect.poll(openChat).toBe(chat);
    await clickHeaderAction(page, "projects");
    await view.locator(".project-row", { hasText: "Hazel hedge" }).locator(".project-name").click();
    await shows(page, "Hazel hedge");

    // Back shows the list, the page is gone; the project's row opens it again.
    async function closeToListAndOpen() {
      await projectPage.locator('[data-page-action="back"]').click();
      await expect(view.locator(".project-row", { hasText: "Hazel hedge" })).toBeVisible();
      await expect(projectPage).toBeHidden();
      await view.locator(".project-row", { hasText: "Hazel hedge" }).locator(".project-name").click();
      await shows(page, "Hazel hedge");
    }

    // The Projects button leaves the view for the chat it was opened from;
    // pressed again, the view opens at the project that was open last.
    async function closeToChatAndOpen() {
      await clickHeaderAction(page, "projects");
      await expect(page.locator("body")).not.toHaveClass(/\bprojects-view-active\b/);
      await expect.poll(openChat).toBe(chat);
      await expect(projectPage).toBeHidden();
      await expect(view).toBeHidden();
      await clickHeaderAction(page, "projects");
      await expect(page.locator("body")).toHaveClass(/\bprojects-view-active\b/);
      await shows(page, "Hazel hedge");
    }

    expect(await state(page)).toEqual([true, true, true]);
    await fold(page, "2.0.0").locator(":scope > summary").click();
    await singles(page, "2.1.0").locator(":scope > summary").click();
    expect(await state(page)).toEqual([false, true, false]);

    await test.step("folded: closed to the list and opened again", async () => {
      await closeToListAndOpen();
      expect(await state(page)).toEqual([false, true, false]);
    });

    await test.step("folded: closed to the chat and opened again", async () => {
      await closeToChatAndOpen();
      expect(await state(page)).toEqual([false, true, false]);
    });

    await fold(page, "2.0.0").locator(":scope > summary").click();
    await singles(page, "2.1.0").locator(":scope > summary").click();
    expect(await state(page)).toEqual([true, true, true]);

    await test.step("unfolded: closed to the list and opened again", async () => {
      await closeToListAndOpen();
      expect(await state(page)).toEqual([true, true, true]);
    });

    await test.step("unfolded: closed to the chat and opened again", async () => {
      await closeToChatAndOpen();
      expect(await state(page)).toEqual([true, true, true]);
    });
  });

  test("the funnel's Releases: Open and Released leave out the other groups, counted, the funnel lit; kept through a reload; All again shows every group", async ({ page }, testInfo) => {
    await page.setViewportSize(DESKTOP);
    let projectPage = await openProject(page, "Pear row");
    const funnel = () => projectPage.locator('[data-page-action="page-filter"]');
    const popover = page.locator(".project-filter-popover");
    const releases = popover.locator('fieldset[data-filter-name="project-page-release-mode"]');
    const shown = () => projectPage.locator(".project-release .project-release-key").allTextContents();
    const counts = () => releases.locator(".project-filter-option-count").allTextContents();
    const pick = (mode) => releases.locator(`input[value="${mode}"]`).check();

    expect(await shown()).toEqual(["1.9.0", "2.0.0"]);
    await expect(funnel()).not.toHaveClass(/\bis-filtered\b/);
    await funnel().click();
    await expect(popover.locator("fieldset > legend")).toHaveText([tEn("project.filter.milestonesLegend"), tEn("project.filter.releasesLegend")]);
    expect(await counts()).toEqual(["2", "1", "1"]);
    await expect(releases.locator("input:checked")).toHaveValue("all");

    // The popover with both sections, light and dark.
    for (const theme of ["light", "dark"]) {
      await page.evaluate((name) => document.documentElement.setAttribute("data-theme", name), theme);
      await page.screenshot({ path: testInfo.outputPath(`page-filter-releases-${theme}.png`) });
    }

    await test.step("Open leaves out the released group with its milestone", async () => {
      await pick("open");
      await expect.poll(shown).toEqual(["2.0.0"]);
      await expect(projectPage.locator(".project-milestone-title", { hasText: "Tool shed" })).toHaveCount(0);
      await expect(funnel()).toHaveClass(/\bis-filtered\b/);
      await expect(funnel().locator(".project-funnel-count")).toHaveText("1");
      await expect(funnel()).toHaveAttribute("title", /Releases: Open/);
      expect(await counts()).toEqual(["2", "1", "1"]);
    });

    await test.step("Released leaves out the open one", async () => {
      await pick("released");
      await expect.poll(shown).toEqual(["1.9.0"]);
      await expect(projectPage.locator(".project-milestone-title", { hasText: "Pear rows" })).toHaveCount(0);
      await expect(funnel().locator(".project-funnel-count")).toHaveText("1");
    });

    await test.step("kept through a reload of the browser", async () => {
      await page.keyboard.press("Escape");
      projectPage = await openProject(page, "Pear row");
      await expect.poll(shown).toEqual(["1.9.0"]);
      await expect(funnel()).toHaveClass(/\bis-filtered\b/);
      await funnel().click();
      await expect(releases.locator("input:checked")).toHaveValue("released");
      await expect(popover.locator('fieldset[data-filter-name="project-page-filter-mode"] input:checked')).toHaveValue("all");
    });

    await test.step("All again: every group, the funnel not lit", async () => {
      await pick("all");
      await expect.poll(shown).toEqual(["1.9.0", "2.0.0"]);
      await expect(funnel()).not.toHaveClass(/\bis-filtered\b/);
      await page.keyboard.press("Escape");
      projectPage = await openProject(page, "Pear row");
      expect(await shown()).toEqual(["1.9.0", "2.0.0"]);
    });
  });
});

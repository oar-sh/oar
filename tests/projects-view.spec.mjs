import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * The Projects view, the project line under a group's head and the group
 * menu's "Attach to project…" and "Detach", on two relays of their own:
 * relay A (where the browser is) and relay B, paired with keys.
 *
 * - The sidebar's Projects button opens the view in the transcript's place:
 *   A's projects first, then B's, each with "Open there" to its page on B;
 *   B's section shows it online, its rows name B as their home, and a row
 *   opens its page here, read from B; its Back shows the list at that row.
 * - A project's text is plain text: HTML in its name shows as written.
 * - Attaching a group of A from its menu draws the line under the group's
 *   head; the line opens that project's page, whose Back shows the list at
 *   the project; Detach takes it away.
 * - On a phone the view is one column, nothing wider than the screen.
 *
 * Projects are made the way their person makes them, in the relays'
 * databases while the relays are stopped (project-seed-helpers.mjs).
 */

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const XSS_NAME = 'Walnut <img src=x onerror="window.__projectsXss=1"><b>bold?</b>';
const owner = { kind: "person" };

test.describe.serial("the Projects view", () => {
  test.describe.configure({ timeout: 180_000 });

  let relayA = null;
  let relayB = null;
  let groupId = "";
  const suffix = Date.now();

  const apiA = (...args) => apiOf(relayA)(...args);
  const apiB = (...args) => apiOf(relayB)(...args);

  async function conversation(api, text) {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload.conversationId;
  }

  async function openApp(page, viewport) {
    await page.setViewportSize(viewport);
    await page.goto(`${relayA.baseUrl}/?token=${encodeURIComponent(relayA.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
  }

  async function openProjects(page) {
    const view = page.locator(".projects-view");
    // The app may still open the last conversation after the start, which
    // leaves the view: open it again until it stays.
    await expect(async () => {
      if (!(await view.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      await expect(view).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    return view;
  }

  async function groupMenu(page) {
    await page.locator(`#conv-list .conv-group-head[data-group-id="${groupId}"]`).first().click({ button: "right" });
    const menu = page.locator(".context-menu");
    await expect(menu).toBeVisible({ timeout: 5_000 });
    return menu;
  }

  test.beforeAll(async () => {
    relayA = await startRelayServer({ token: randomUUID() });
    relayB = await startRelayServer({ token: randomUUID() });
    expect((await apiA("/api/settings/pwa-app-name", { method: "POST", body: { appName: "bench-relay" } })).status).toBe(200);
    expect((await apiB("/api/settings/pwa-app-name", { method: "POST", body: { appName: "lab-relay" } })).status).toBe(200);
    expect((await apiA("/api/settings/remote-relays", { method: "POST", body: { publicUrl: relayA.baseUrl } })).status).toBe(200);
    const added = await apiA("/api/remote-relays", { method: "POST", body: { url: relayB.baseUrl, token: relayB.token } });
    expect(added.payload?.ok, JSON.stringify(added.payload)).toBe(true);
    const one = await conversation(apiA, `garden beds ${suffix}`);
    const two = await conversation(apiA, `garden paths ${suffix}`);
    const made = await apiA("/api/conversation-groups", { method: "POST", body: { name: "Garden", conversationIds: [one, two] } });
    expect(made.status, JSON.stringify(made.payload)).toBe(200);
    groupId = made.payload.group.id;
    relayA = await seeded(relayA, (service) => {
      service.createProject(owner, { key: "walnut", name: XSS_NAME, goal: "A quiet garden" });
      service.addMilestone(owner, "walnut", { key: "beds", title: "Raised beds" });
      service.addSlice(owner, "walnut", { milestone: "beds", key: "soil", title: "Soil" });
      service.addSlice(owner, "walnut", { milestone: "beds", key: "seeds", title: "Seeds" });
      service.updateProject(owner, "walnut", { state: "active" });
      service.createProject(owner, { key: "sketch", name: "Sketch" });
    });
    relayB = await seeded(relayB, (service) => {
      service.createProject(owner, { key: "hedge", name: "Hedge" });
      service.addMilestone(owner, "hedge", { key: "trim", title: "Trim" });
      service.addSlice(owner, "hedge", { milestone: "trim", key: "north", title: "North side" });
      service.updateProject(owner, "hedge", { state: "active" });
    });
  });

  test.afterAll(async () => {
    await Promise.all([relayA?.stop(), relayB?.stop()]);
    relayA = null;
    relayB = null;
  });

  test("desktop: both relays, text stays text, the paired one online, homed there, its rows open here, Open there beside", async ({ page }) => {
    await openApp(page, DESKTOP);
    const view = await openProjects(page);
    await expect(page.locator("#projects-btn")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#input-area")).toBeHidden();
    const here = view.locator('.projects-section[data-relay-id="self"]');
    await expect(here.locator(".project-row")).toHaveCount(2);
    const walnut = here.locator(".project-row", { hasText: "Raised beds" });
    await expect(walnut.locator(".project-name")).toHaveText(XSS_NAME);
    await expect(walnut.locator(".project-state")).toHaveText(tEn("projects.state.active"));
    await expect(walnut.locator(".project-progress-label")).toHaveText("0 of 2 verified");
    await expect(walnut.locator('.project-row-extra[data-slot="cards"]')).toHaveCount(1);
    expect(await view.locator("img, b").count()).toBe(0);
    expect(await page.evaluate(() => window.__projectsXss)).toBeUndefined();
    const there = view.locator(".projects-section.is-paired");
    await expect(there.locator(".projects-section-name")).toHaveText("lab-relay");
    // B answered the list call: its head says online, with the relays' dot.
    const state = there.locator(".projects-section-head .projects-section-status");
    await expect(state).toHaveText(tEn("common.status.online"));
    await expect(state).toHaveAttribute("data-status", "online");
    await expect(state.locator('.remote-relay-dot[data-status="online"]')).toHaveCount(1);
    await expect(there.locator(".projects-problem")).toHaveCount(0);
    // B is at tracker level 4 or more: its row opens its page here, read
    // from B; it carries no control, and is not the read-only row of a lower level.
    const hedge = there.locator(".project-row", { hasText: "Hedge" });
    await expect(hedge.locator(".project-name")).toHaveText("Hedge");
    await expect(hedge).not.toHaveClass(/is-read-only/);
    await expect(hedge).toHaveAttribute("data-open-relay-name", "lab-relay");
    expect(await hedge.getAttribute("data-open-relay-id")).toBeTruthy();
    await expect(hedge.locator(".project-home")).toHaveText("Home: lab-relay");
    await expect(hedge).toHaveAttribute("title", "Hedge is homed on lab-relay; its page opens here, read from there.");
    // "Open there" stays beside: that project's page on B, its home.
    await expect(hedge.locator("button, input, select, textarea, [draggable=\"true\"]")).toHaveCount(0);
    await expect(hedge.locator(".projects-open-there")).toHaveAttribute("aria-label", "Open Hedge on lab-relay, its home, to edit it");
    const href = new URL(await hedge.locator(".projects-open-there").getAttribute("href"));
    expect(href.host).toBe(new URL(relayB.baseUrl).host);
    expect(href.searchParams.get("project")).toBe(await hedge.getAttribute("data-project-id"));
    await expect(there.locator(".projects-section-head .projects-open-there")).toHaveCount(0);
  });

  test("desktop: the paired relay's row opens its page here, read from B; Back shows the list at it", async ({ page }) => {
    await openApp(page, DESKTOP);
    const view = await openProjects(page);
    const hedge = view.locator(".projects-section.is-paired .project-row", { hasText: "Hedge" });
    const hedgeId = await hedge.getAttribute("data-project-id");
    await hedge.locator(".project-name").click();
    const projectPage = page.locator(".project-page");
    await expect(projectPage.locator(".project-page-name")).toHaveText("Hedge");
    expect(await projectPage.getAttribute("data-project-id")).toBe(hedgeId);
    await expect(projectPage.locator(".project-state").first()).toHaveText(tEn("projects.state.active"));
    await expect(projectPage).toContainText("North side");
    // Online: no offline line; what only the home does links there.
    await expect(projectPage.locator(".project-page-read-only")).toHaveCount(0);
    const home = projectPage.locator(".project-page-home-link");
    await expect(home).toHaveText("Do this on lab-relay");
    expect(new URL(await home.getAttribute("href")).host).toBe(new URL(relayB.baseUrl).host);
    await projectPage.locator('[data-page-action="back"]').click();
    await expect(view).toBeVisible();
    await expect(view.locator(".project-row.is-focused .project-name")).toHaveText("Hedge");
  });

  test("desktop: attach a group, its line opens the project's page, Back shows the list at it, detach takes it away", async ({ page }) => {
    await openApp(page, DESKTOP);
    let menu = await groupMenu(page);
    await menu.locator('[data-menu-item="project-attach"]').click();
    const choice = page.locator("#summary-modal-body .projects-attach-choice", { hasText: "Walnut" });
    // A name over 60 characters is clipped in the picker; its text stays text.
    await expect(choice).toHaveText(`${XSS_NAME.slice(0, 59)}… · Active`);
    await choice.click();
    const line = page.locator(`#conv-list .conv-group-head[data-group-id="${groupId}"] .conv-project-line`).first();
    await expect(line.locator(".conv-project-label")).toHaveText("0 of 2 verified");
    await expect(line.locator(".conv-project-more")).toHaveCount(0);
    await line.click();
    const projectPage = page.locator(".project-page");
    await expect(projectPage.locator(".project-page-name")).toHaveText(XSS_NAME);
    await projectPage.locator('[data-page-action="back"]').click();
    const view = page.locator(".projects-view");
    await expect(view).toBeVisible();
    await expect(view.locator(".project-row.is-focused .project-name")).toHaveText(XSS_NAME);
    menu = await groupMenu(page);
    await menu.locator('[data-menu-item^="project-detach-"]').click();
    await expect(page.locator(`#conv-list .conv-group-head[data-group-id="${groupId}"] .conv-project-line`)).toHaveCount(0);
  });

  test("phone: one column, nothing wider than the screen", async ({ page }) => {
    await openApp(page, PHONE);
    const view = await openProjects(page);
    await expect(view.locator(".project-row").first()).toBeVisible();
    const overflow = await page.evaluate(() => {
      const host = document.getElementById("messages");
      return [...host.querySelectorAll(".projects-view *")].some((node) => node.getBoundingClientRect().right > window.innerWidth + 1);
    });
    expect(overflow).toBe(false);
  });
});

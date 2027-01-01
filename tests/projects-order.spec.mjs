import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * The Projects list's own order, kept in the browser (`oar.projects.order`),
 * on relay A (where the browser is) and relay B, paired with keys:
 *
 *  1. desktop: a mouse drag puts A's third project first; a reload keeps it;
 *     the drop opens nothing, a click on a row after it still opens its page;
 *  2. the order button: A–Z, then Z–A, without ⋮ and with a note on a drag;
 *     Manual shows the dragged order again; a reload keeps the mode;
 *  3. keyboard: Alt+↓ on a focused row moves it, the focus stays, Enter opens it;
 *  4. ⋮ → Move to top on B's row reorders B's section only;
 *  5. Show archived: an archived project shows at its kept place, and a move
 *     while it is hidden keeps that place;
 *  6. a broken entry: the relay's order, no error;
 *  7. a project made on A after an order is kept joins at the bottom;
 *  8. phone (390×844): a long press and a move reorder; the toolbar fits,
 *     nothing is wider than the screen, ⋮ is at least 44 px.
 *
 * Projects are made in the relays' databases while they are stopped
 * (project-seed-helpers.mjs), with set creation times: the relay lists them
 * in that order.
 */

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const ORDER_KEY = "oar.projects.order";
const SORTED = tEn("projects.list.sorted");
const owner = { kind: "person" };

test.describe.serial("the Projects list's own order", () => {
  test.describe.configure({ timeout: 180_000 });

  let relayA = null;
  let relayB = null;
  let relayIdA = "";
  const ids = {};

  const apiA = (...args) => apiOf(relayA)(...args);
  const apiB = (...args) => apiOf(relayB)(...args);

  // Projects with set creation times, so the relay's order is known; `active` ones get a slice first.
  function seedProjects(service, db, list) {
    list.forEach(({ key, name, active = false, archived = false }, index) => {
      service.createProject(owner, { key, name });
      if (active) {
        service.addMilestone(owner, key, { key: "first", title: "First" });
        service.addSlice(owner, key, { milestone: "first", key: "one", title: "One" });
        service.updateProject(owner, key, { state: "active" });
      }
      if (archived) service.updateProject(owner, key, { archived: true });
      db.prepare("UPDATE projects SET created_at = ? WHERE key = ?").run(`2026-12-01T10:0${index}:00.000Z`, key);
    });
  }

  async function readIds() {
    for (const [api, scope] of [[apiA, "?archived=1"], [apiB, "?scope=self"]]) {
      const { payload } = await api(`/api/projects${scope}`);
      const self = payload.relays.find((relay) => relay.self);
      if (api === apiA) relayIdA = self.relayId;
      for (const project of self.projects) ids[project.name] = project.id;
    }
  }

  async function openApp(page, viewport = DESKTOP) {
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
    await expect(view.locator(".projects-section.is-paired .project-row").first()).toBeVisible();
    return view;
  }

  // The entry as another visit left it, then the app afresh.
  async function keep(page, entry) {
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [ORDER_KEY, typeof entry === "string" ? entry : JSON.stringify(entry)]);
    await page.reload();
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    return openProjects(page);
  }
  const manual = (names, at = 1) => ({ v: 1, mode: "manual", sections: { [relayIdA]: { ids: names.map((name) => ids[name]), at } } });
  const kept = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) || "null"), ORDER_KEY);

  const section = (page, self = true) => page.locator(`.projects-view .projects-section.${self ? "is-self" : "is-paired"}`);
  const names = (page, self = true) => section(page, self).locator("li.project-row .project-name").allTextContents();
  const row = (page, name) => page.locator(`.projects-view li.project-row[data-project-id="${ids[name]}"]`);

  async function mouseDrag(page, from, to) {
    const a = await from.boundingBox();
    const b = await to.boundingBox();
    await page.mouse.move(a.x + 40, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + 40, a.y + a.height / 2 + 8, { steps: 2 });
    await page.mouse.move(b.x + 40, b.y + 4, { steps: 8 });
    await expect(to).toHaveClass(/project-drop-before/);
    await page.mouse.up();
  }

  test.beforeAll(async () => {
    relayA = await startRelayServer({ token: randomUUID() });
    relayB = await startRelayServer({ token: randomUUID() });
    expect((await apiA("/api/settings/pwa-app-name", { method: "POST", body: { appName: "relay-a" } })).status).toBe(200);
    expect((await apiB("/api/settings/pwa-app-name", { method: "POST", body: { appName: "relay-b" } })).status).toBe(200);
    expect((await apiA("/api/settings/remote-relays", { method: "POST", body: { publicUrl: relayA.baseUrl } })).status).toBe(200);
    const added = await apiA("/api/remote-relays", { method: "POST", body: { url: relayB.baseUrl, token: relayB.token } });
    expect(added.payload?.ok, JSON.stringify(added.payload)).toBe(true);
    relayA = await seeded(relayA, (service, db) => seedProjects(service, db, [
      { key: "cedar", name: "Cedar" },
      { key: "dormant", name: "Dormant", archived: true },
      { key: "apple", name: "Apple" },
      { key: "birch", name: "Birch" },
    ]));
    relayB = await seeded(relayB, (service, db) => seedProjects(service, db, [
      { key: "fig", name: "Fig", active: true },
      { key: "elm", name: "Elm", active: true },
    ]));
    await readIds();
  });

  test.afterAll(async () => {
    await Promise.all([relayA?.stop(), relayB?.stop()]);
    relayA = null;
    relayB = null;
  });

  test("1. desktop: a drag puts the third first, a reload keeps it, the drop opens nothing and a click still does", async ({ page }) => {
    await openApp(page);
    const view = await openProjects(page);
    expect(await names(page)).toEqual(["Cedar", "Apple", "Birch"]);
    await expect(view.locator("ul.projects-list").first()).toHaveAttribute("data-project-drag", "on");
    await mouseDrag(page, row(page, "Birch"), row(page, "Cedar"));
    await expect.poll(() => names(page)).toEqual(["Birch", "Cedar", "Apple"]);
    await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
    await page.waitForTimeout(300);
    await expect(page.locator(".project-page")).toHaveCount(0);
    expect((await kept(page)).sections[relayIdA].ids).toEqual([ids.Birch, ids.Cedar, ids.Apple]);
    await expect(view.locator(".projects-live")).toHaveText("Moved “Birch” to position 1 of 3");
    await page.reload();
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await openProjects(page);
    expect(await names(page)).toEqual(["Birch", "Cedar", "Apple"]);
    await row(page, "Apple").locator(".project-name").click();
    await expect(page.locator(".project-page .project-page-name")).toHaveText("Apple");
    await page.locator('.project-page [data-page-action="back"]').click();
    await expect.poll(() => names(page)).toEqual(["Birch", "Cedar", "Apple"]);
  });

  test("2. the order button: A–Z and Z–A without ⋮, a drag says why; Manual again; a reload keeps the mode", async ({ page }) => {
    await openApp(page);
    const view = await keep(page, manual(["Birch", "Cedar", "Apple"]));
    const toggle = view.locator("button.projects-order-toggle");
    await expect(toggle).toHaveText("Order: Manual");
    await expect(toggle).toHaveAttribute("aria-label", "Project order: Manual. Change to A–Z.");
    await expect(view.locator(".project-row-menu").first()).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveText("Order: A–Z");
    expect(await names(page)).toEqual(["Apple", "Birch", "Cedar"]);
    expect(await names(page, false)).toEqual(["Elm", "Fig"]);
    await expect(view.locator(".project-row-menu")).toHaveCount(0);
    await expect(view.locator("ul.projects-list").first()).toHaveAttribute("data-project-drag", "sorted");
    // A drag moves nothing and says why.
    const a = await row(page, "Cedar").boundingBox();
    await page.mouse.move(a.x + 40, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + 40, a.y - 60, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator("#relay-toast")).toContainText(SORTED);
    await expect(page.locator(".project-page")).toHaveCount(0);
    expect(await names(page)).toEqual(["Apple", "Birch", "Cedar"]);
    await toggle.click();
    await expect(toggle).toHaveText("Order: Z–A");
    expect(await names(page)).toEqual(["Cedar", "Birch", "Apple"]);
    await toggle.click();
    await expect(toggle).toHaveText("Order: Manual");
    expect(await names(page)).toEqual(["Birch", "Cedar", "Apple"]);
    await toggle.click();
    await page.reload();
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    const again = await openProjects(page);
    await expect(again.locator("button.projects-order-toggle")).toHaveText("Order: A–Z");
    expect(await names(page)).toEqual(["Apple", "Birch", "Cedar"]);
    expect((await kept(page)).sections[relayIdA].ids).toEqual([ids.Birch, ids.Cedar, ids.Apple]);
  });

  test("3. keyboard: Alt+↓ moves the focused row and keeps the focus on it; Enter opens its page", async ({ page }) => {
    await openApp(page);
    await keep(page, manual(["Cedar", "Apple", "Birch"]));
    await row(page, "Cedar").focus();
    await page.keyboard.press("Alt+ArrowDown");
    await expect.poll(() => names(page)).toEqual(["Apple", "Cedar", "Birch"]);
    await expect(row(page, "Cedar")).toBeFocused();
    await page.keyboard.press("Alt+ArrowDown");
    await expect.poll(() => names(page)).toEqual(["Apple", "Birch", "Cedar"]);
    await expect(row(page, "Cedar")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".project-page .project-page-name")).toHaveText("Cedar");
  });

  test("4. ⋮ → Move to top on B's row reorders B's section only", async ({ page }) => {
    await openApp(page);
    await keep(page, manual(["Cedar", "Apple", "Birch"]));
    expect(await names(page, false)).toEqual(["Fig", "Elm"]);
    await row(page, "Elm").locator(".project-row-menu").click();
    const menu = page.locator(".context-menu");
    await expect(menu.locator("[data-menu-item]")).toHaveText([tEn("projects.row.moveTop"), tEn("common.action.moveUp")]);
    await menu.locator('[data-menu-item="project-move-top"]').click();
    await expect.poll(() => names(page, false)).toEqual(["Elm", "Fig"]);
    expect(await names(page)).toEqual(["Cedar", "Apple", "Birch"]);
    await expect(page.locator(".project-page")).toHaveCount(0);
    const entry = await kept(page);
    expect(entry.sections[relayIdA].ids).toEqual([ids.Cedar, ids.Apple, ids.Birch]);
    const other = Object.keys(entry.sections).find((key) => key !== relayIdA);
    expect(entry.sections[other].ids).toEqual([ids.Elm, ids.Fig]);
  });

  test("5. Show archived: the archived project at its kept place; a move while it is hidden keeps that place", async ({ page }) => {
    await openApp(page);
    const view = await keep(page, manual(["Birch", "Dormant", "Cedar", "Apple"]));
    expect(await names(page)).toEqual(["Birch", "Cedar", "Apple"]);
    await row(page, "Birch").focus();
    await page.keyboard.press("Alt+ArrowDown");
    await expect.poll(() => names(page)).toEqual(["Cedar", "Birch", "Apple"]);
    expect((await kept(page)).sections[relayIdA].ids).toEqual([ids.Cedar, ids.Dormant, ids.Birch, ids.Apple]);
    await view.locator("[data-projects-archived]").check();
    await expect.poll(() => names(page)).toEqual(["Cedar", "Dormant", "Birch", "Apple"]);
  });

  test("6. a broken entry: the relay's order, no error", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error" && /order|JSON|projects-(view|ui)/i.test(message.text())) errors.push(message.text());
    });
    await openApp(page);
    const view = await keep(page, "{x");
    expect(await names(page)).toEqual(["Cedar", "Apple", "Birch"]);
    await expect(view.locator("button.projects-order-toggle")).toHaveText("Order: Manual");
    expect(errors).toEqual([]);
  });

  test("7. a project made on A after an order is kept joins at the bottom", async ({ page }) => {
    await openApp(page);
    await keep(page, manual(["Birch", "Cedar", "Apple"]));
    relayA = await seeded(relayA, (service, db) => {
      service.createProject(owner, { key: "aspen", name: "Aspen" });
      db.prepare("UPDATE projects SET created_at = ? WHERE key = ?").run("2026-12-01T09:00:00.000Z", "aspen");
    });
    await readIds();
    await openApp(page);
    await openProjects(page);
    expect(await names(page)).toEqual(["Birch", "Cedar", "Apple", "Aspen"]);
  });

  test("8. phone: a long press and a move reorder; the toolbar fits, nothing wider than the screen, ⋮ at least 44 px", async ({ browser }) => {
    const context = await browser.newContext({ ...devices["Pixel 7"], viewport: PHONE });
    try {
      const page = await context.newPage();
      await openApp(page, PHONE);
      const view = await keep(page, manual(["Cedar", "Apple", "Birch", "Aspen"]));
      const menu = await row(page, "Cedar").locator(".project-row-menu").boundingBox();
      expect(menu.width).toBeGreaterThanOrEqual(44);
      expect(menu.height).toBeGreaterThanOrEqual(44);
      const toggle = await view.locator("button.projects-order-toggle").boundingBox();
      expect(toggle.height).toBeGreaterThanOrEqual(44);
      const overflow = await page.evaluate(() => {
        const host = document.getElementById("messages");
        return [...host.querySelectorAll(".projects-view *")].filter((node) => node.getBoundingClientRect().right > window.innerWidth + 1).map((node) => node.className);
      });
      expect(overflow).toEqual([]);
      const cdp = await context.newCDPSession(page);
      const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: Math.round(x), y: Math.round(y) }] });
      const from = await row(page, "Birch").locator(".project-name").boundingBox();
      const start = { x: from.x + 10, y: from.y + from.height / 2 };
      await touch("touchStart", start.x, start.y);
      await page.waitForTimeout(700);
      await expect(row(page, "Birch")).toHaveClass(/project-drag-lifted/);
      const target = await row(page, "Cedar").boundingBox();
      for (let step = 1; step <= 10; step += 1) await touch("touchMove", start.x, start.y + ((target.y + 4 - start.y) * step) / 10);
      await expect(row(page, "Cedar")).toHaveClass(/project-drop-before/);
      await touch("touchEnd", 0, 0);
      await expect.poll(() => names(page)).toEqual(["Birch", "Cedar", "Apple", "Aspen"]);
      await page.waitForTimeout(300);
      await expect(page.locator(".project-page")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
});

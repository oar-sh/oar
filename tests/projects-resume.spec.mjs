import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { startConversation, settleFakeWorkers } from "./helpers/fake-worker.mjs";
import { clickHeaderAction } from "./header-actions-helpers.mjs";
import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";

/**
 * Projects on a phone when the app goes away and comes back, on a relay of
 * its own. With a project's page open (a milestone folded open by hand):
 *
 * - the app hidden and shown again (the page's visibility, read through
 *   document.visibilityState, overridden and its event dispatched; the
 *   background grace set to 0, so the socket really drops and connects again);
 * - the page frozen and resumed (CDP Page.setWebLifecycleState);
 * - a page shown again from the back-forward cache (a `pageshow` with
 *   `persisted: true`, dispatched: a page with an open socket is not kept in
 *   that cache, so the harness cannot bring one back from it);
 * - the socket's transport closed under it, and connected again.
 *
 * After each: the same project's page, the same milestone open, the Projects
 * button pressed, and one tap on it goes back to the session it came from;
 * the next tap opens the view again at that page, the milestone still open.
 * Back walks the page, then the list.
 * However it is left, the session's transcript takes the list's place.
 * The header's ✕ closes Projects, the Inbox, Status and Media with the
 * history as Back leaves it.
 */

test.use({ ...devices["Pixel 7"], browserName: "chromium" });

const owner = { kind: "person" };

async function installVisibilityControl(page) {
  await page.addInitScript(() => {
    window.__COPILOT_BACKGROUND_GRACE_MS = 0;
    let state = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => state === "hidden" });
    window.__setVisibility = (next) => {
      state = next;
      document.dispatchEvent(new Event("visibilitychange"));
    };
  });
}

test.describe.serial("Projects when the app comes back", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  let origin = "";
  // Two sessions with a finished turn each, made as the web client makes them.
  const sessions = { compost: "", soil: "" };
  const suffix = Date.now();
  const api = (...args) => apiOf(relay)(...args);
  const convParam = (page) => new URL(page.url()).searchParams.get("conv");

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    const queued = await api("/api/message", { method: "POST", body: { text: `hedge rota ${suffix}`, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    origin = queued.payload.conversationId;
    for (const name of Object.keys(sessions)) {
      const started = await startConversation({ text: `${name} question ${suffix}` }, { baseUrl: () => relay.baseUrl, token: () => relay.token });
      await started.worker.take(started.messageId);
      const answered = await started.worker.respond(started.messageId, { text: `${name} answer ${suffix}`, model: "gpt-5.4-mini", mode: "agent" });
      expect(answered.ok).toBeTruthy();
      sessions[name] = started.conversationId;
    }
    relay = await seeded(relay, (service) => {
      service.createProject(owner, { key: "hedgerow", name: "Hedgerow", goal: "A hedge along the lane" });
      service.addMilestone(owner, "hedgerow", { key: "planting", title: "Planting" });
      service.addMilestone(owner, "hedgerow", { key: "fencing", title: "Fencing" });
      service.addSlice(owner, "hedgerow", { milestone: "planting", key: "whips", title: "Whips" });
      service.addSlice(owner, "hedgerow", { milestone: "fencing", key: "posts", title: "Posts" });
      service.updateProject(owner, "hedgerow", { state: "active" });
      service.createProject(owner, { key: "pond", name: "Pond" });
      service.updateProject(owner, "pond", { state: "active" });
    });
  });

  test.afterAll(async () => {
    await settleFakeWorkers();
    await relay?.stop();
    relay = null;
  });

  const projectsButton = (page) => page.locator("#projects-btn");
  const projectPage = (page) => page.locator("#messages > .project-page");
  const fold = (page, title) => projectPage(page).locator(".project-milestone-fold", { hasText: title });

  /**
   * The Projects button: 📁 in the chat header, or its twin under ︙ where
   * the header has no room for it.
   */
  async function tapProjects(page) {
    await clickHeaderAction(page, "projects");
  }

  /**
   * From now on, records every moment the transcript's place was wiped: an
   * empty state drawn into it, or its children taken with nothing put back.
   * A reload of the page itself replaces its node in one step, which is fine.
   */
  async function watchForWipes(page) {
    await page.evaluate(() => {
      const host = document.getElementById("messages");
      window.__wipes = [];
      new MutationObserver((records) => {
        for (const record of records) {
          const added = [...record.addedNodes].filter((node) => node.nodeType === 1);
          if (added.some((node) => node.matches(".empty-state") || node.querySelector(".empty-state"))) window.__wipes.push("empty state");
          else if (record.removedNodes.length && !added.length && !host.firstElementChild) window.__wipes.push("emptied");
        }
      }).observe(host, { childList: true });
    });
  }

  const wipes = (page) => page.evaluate(() => window.__wipes);

  async function expectSamePage(page) {
    await expect(projectPage(page)).toBeVisible();
    await expect(projectPage(page).locator(".project-page-name")).toHaveText("Hedgerow");
    await expect(fold(page, "Fencing")).toHaveJSProperty("open", true);
    await expect(page.locator("#messages > .empty-state")).toHaveCount(0);
    await expect(page.locator("body")).toHaveClass(/\bprojects-view-active\b/);
    await expect(projectsButton(page)).toHaveAttribute("aria-pressed", "true");
  }

  async function connectedAgain(page, cause) {
    await page.evaluate(async (how) => {
      const socket = await window.connectSocket();
      const back = new Promise((resolve) => socket.once("connect", resolve));
      if (how === "transport") socket.io.engine.close();
      await back;
    }, cause);
  }

  /**
   * One tap leaves for the session it came from; the next opens the view
   * again, at the same project's page with the same milestone open.
   */
  async function oneTapEachWay(page) {
    await tapProjects(page);
    await expect(page.locator("body")).not.toHaveClass(/\bprojects-view-active\b/);
    await expect(projectsButton(page)).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => convParam(page)).toBe(origin);
    await tapProjects(page);
    await expectSamePage(page);
    await expect(page.locator("#messages > .projects-view")).toHaveCount(0);
  }

  async function openHedgerow(page) {
    await page.locator("#messages .project-row", { hasText: "Hedgerow" }).locator(".project-state").tap();
    await expect(projectPage(page)).toBeVisible();
    await expect(projectPage(page).locator(".project-page-name")).toHaveText("Hedgerow");
    const fencing = fold(page, "Fencing");
    if (!(await fencing.evaluate((node) => node.open))) await fencing.locator("summary").first().tap();
    await expect(fencing).toHaveJSProperty("open", true);
  }

  test("hidden and shown, frozen and resumed, shown from the cache, the socket back: the project stays", async ({ page }) => {
    await installVisibilityControl(page);
    await page.addInitScript((id) => { localStorage.setItem("copilot_last_conv", id); }, origin);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    await expect.poll(() => convParam(page)).toBe(origin);

    // A whole row opens its project, not only its name; at least 44 px to tap.
    await tapProjects(page);
    await expect(page.locator("#messages > .projects-view")).toBeVisible();
    const row = page.locator("#messages .project-row", { hasText: "Hedgerow" });
    expect((await row.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await openHedgerow(page);
    await watchForWipes(page);

    // 1. Hidden, then shown: the transport is suspended at once and the
    //    foreground recovery runs; the socket connects again.
    const backOnline = connectedAgain(page, "wait");
    await page.evaluate(() => window.__setVisibility("hidden"));
    await expect(page.locator("#cli-dot")).toHaveClass("offline");
    await page.evaluate(() => window.__setVisibility("visible"));
    await backOnline;
    await expect(page.locator("#cli-dot")).toHaveClass("online", { timeout: 15_000 });
    await page.waitForTimeout(1_500);
    await expectSamePage(page);
    expect(await wipes(page), "refreshed in place, never wiped").toEqual([]);

    // 2. Frozen and resumed, as Android does with an app in the background.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
    await page.waitForTimeout(500);
    await cdp.send("Page.setWebLifecycleState", { state: "active" });
    await expect(page.locator("#cli-dot")).toHaveClass("online", { timeout: 15_000 });
    await page.waitForTimeout(1_500);
    await expectSamePage(page);

    // 3. Shown again from the back-forward cache.
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await expect(page.locator("#cli-dot")).toHaveClass("online", { timeout: 15_000 });
    await page.waitForTimeout(1_500);
    await expectSamePage(page);

    // 4. The socket's transport closed under it: it connects again and
    //    reads what it missed.
    await connectedAgain(page, "transport");
    await page.waitForTimeout(1_500);
    await expectSamePage(page);
    expect(await wipes(page), "refreshed in place, never wiped").toEqual([]);

    await oneTapEachWay(page);
  });

  test("Back walks the project's page, then the list, then the session it came from", async ({ page }) => {
    await page.addInitScript((id) => { localStorage.setItem("copilot_last_conv", id); }, origin);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    await expect.poll(() => convParam(page)).toBe(origin);
    // History entries are laid from the first touch on.
    await page.locator("#messages").tap();

    await tapProjects(page);
    await expect(page.locator("#messages > .projects-view")).toBeVisible();
    await openHedgerow(page);

    await page.goBack();
    await expect(page.locator("#messages > .projects-view")).toBeVisible();
    await expect(page.locator("#messages .project-row.is-focused")).toContainText("Hedgerow");
    await expect(projectsButton(page)).toHaveAttribute("aria-pressed", "true");

    await page.goBack();
    await expect(page.locator("body")).not.toHaveClass(/\bprojects-view-active\b/);
    await expect(projectsButton(page)).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => convParam(page)).toBe(origin);

    // One tap opens it again; on the list alone, Back leaves at once.
    await tapProjects(page);
    await expect(page.locator("#messages > .projects-view")).toBeVisible();
    await page.goBack();
    await expect(page.locator("body")).not.toHaveClass(/\bprojects-view-active\b/);
    await expect.poll(() => convParam(page)).toBe(origin);

    // A project's page left by its own ← Projects: Back then leaves the list, not a page gone.
    await tapProjects(page);
    await openHedgerow(page);
    const onPage = await page.evaluate(() => history.state?.oarPos);
    await projectPage(page).locator('[data-page-action="back"]').tap();
    await expect(page.locator("#messages > .projects-view")).toBeVisible();
    // The app takes the page's entry back itself (history.go(-1)); Back after that.
    await expect.poll(() => page.evaluate(() => history.state?.oarPos)).toBeLessThan(onPage);
    await page.goBack();
    await expect(page.locator("body")).not.toHaveClass(/\bprojects-view-active\b/);
    await expect.poll(() => convParam(page)).toBe(origin);
  });

  test("the header's ✕ closes Projects, the Inbox, Status and Media as Back does: the same history length and position", async ({ page }) => {
    const entry = () => page.evaluate(() => ({ length: history.length, position: history.state?.oarPos }));
    const closeButton = page.locator("#view-close-btn");
    const views = [
      { name: "Projects", bodyClass: /\bprojects-view-active\b/, open: () => tapProjects(page) },
      { name: "Inbox", bodyClass: /\binbox-view-active\b/, open: () => page.evaluate(() => window.toggleInboxView()) },
      { name: "Status", bodyClass: /\bstatus-view-active\b/, open: () => page.evaluate(() => window.toggleStatusView()) },
      { name: "Media", bodyClass: /\bmedia-view-active\b/, open: () => page.evaluate(() => window.toggleMediaView()) },
    ];

    await page.addInitScript((id) => { localStorage.setItem("copilot_last_conv", id); }, origin);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    await expect.poll(() => convParam(page)).toBe(origin);
    // History entries are laid from the first touch on.
    await page.locator("#messages").tap();
    await expect(closeButton).toBeHidden();
    const onSession = await entry();

    for (const view of views) {
      async function opened() {
        await view.open();
        await expect(page.locator("body")).toHaveClass(view.bodyClass);
        // The view's own entry is laid on top of the session's.
        await expect.poll(async () => (await entry()).position, view.name).toBeGreaterThan(onSession.position);
      }
      async function closed() {
        await expect(page.locator("body")).not.toHaveClass(view.bodyClass);
        await expect(closeButton).toBeHidden();
        await expect.poll(() => convParam(page), view.name).toBe(origin);
      }

      // Back first: what it leaves is the measure.
      await opened();
      await page.goBack();
      await closed();
      await expect.poll(async () => (await entry()).position, view.name).toBe(onSession.position);
      const afterBack = await entry();

      // The ✕, labelled for the view, leaves the same.
      await opened();
      await expect(closeButton).toBeVisible();
      await expect(closeButton).toHaveAttribute("aria-label", `Close ${view.name}`);
      await closeButton.tap();
      await closed();
      await expect.poll(entry, view.name).toEqual(afterBack);
    }
  });

  test("left by Back, the button, a session or a link, the session's transcript takes the list's place; no history entry is added", async ({ page }) => {
    const { compost, soil } = sessions;
    const answer = (name) => page.locator("#messages .msg", { hasText: `${name} answer ${suffix}` });
    const position = () => page.evaluate(() => history.state?.oarPos);
    const length = () => page.evaluate(() => history.length);
    const row = (id) => page.locator(`#conv-list .conv-item[data-conversation-id="${id}"]`);
    async function openSidebar() {
      if (!(await page.locator("#sidebar").evaluate((node) => node.classList.contains("open")))) await page.locator("#sidebar-toggle").tap();
    }
    async function listOnce() {
      await expect(page.locator("#messages > .projects-view")).toHaveCount(1);
      await expect(page.locator("#messages > .project-page")).toHaveCount(0);
    }
    async function left(name) {
      await expect(page.locator("body")).not.toHaveClass(/\bprojects-view-active\b/);
      await expect(page.locator("#messages > .projects-view")).toHaveCount(0);
      await expect(page.locator("#messages > .project-page")).toHaveCount(0);
      await expect(answer(name)).toBeVisible();
      await expect.poll(() => convParam(page)).toBe(sessions[name]);
    }

    await page.addInitScript((id) => { localStorage.setItem("copilot_last_conv", id); }, compost);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    await expect.poll(() => convParam(page)).toBe(compost);
    await expect(answer("compost")).toBeVisible();
    // History entries are laid from the first touch on.
    await page.locator("#messages").tap();

    // Compost, then Soil from the list.
    await openSidebar();
    await row(soil).tap();
    await expect.poll(() => convParam(page)).toBe(soil);
    await expect(answer("soil")).toBeVisible();
    const onSoil = await position();

    // The Projects button, in and out, twice: the list is drawn once each
    // time, and "Show archived" stays as it was left.
    for (const round of [1, 2]) {
      await tapProjects(page);
      await listOnce();
      const archived = page.locator("#messages > .projects-view [data-projects-archived]");
      if (round === 1) {
        await archived.tap();
        await expect(archived).toBeChecked();
      } else {
        await expect(archived).toBeChecked();
      }
      await expect.poll(position).toBeGreaterThan(onSoil);
      const before = await length();
      await tapProjects(page);
      await left("soil");
      // Its own entry taken back, none written for the session.
      await expect.poll(position).toBe(onSoil);
      expect(await length(), `round ${round}`).toBe(before);
    }

    // Back: the list leaves, Soil is drawn, the entries stay as they were,
    // and the next Back opens the session before.
    await tapProjects(page);
    await listOnce();
    await expect.poll(position).toBeGreaterThan(onSoil);
    const withProjects = await length();
    await page.goBack();
    await left("soil");
    await expect.poll(position).toBe(onSoil);
    expect(await length()).toBe(withProjects);
    await page.goBack();
    await left("compost");

    // A session tapped in the list.
    await tapProjects(page);
    await listOnce();
    await openSidebar();
    await row(soil).tap();
    await left("soil");

    // A link to a session (?conv=): Soil, where the last visit names Compost.
    await tapProjects(page);
    await listOnce();
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}&conv=${encodeURIComponent(soil)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await left("soil");
  });
});

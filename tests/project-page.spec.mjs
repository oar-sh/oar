import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { startConversation } from "./helpers/fake-worker.mjs";
import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { PROJECT_REF_COLUMN } from "../server/migrations/0045-session-project-ref.mjs";
import { createRelayAskService } from "../server/services/relay-ask-service.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * A project's page, opened from its name in the Projects view, on a relay of
 * its own:
 *
 * - its four blocks in order: the milestones (the current one open), what
 *   waits on the owner, what runs now, the changes;
 * - every name and title is text: HTML in them shows as written;
 * - Verify on the page settles the card, and the slice shows Verified;
 * - Back shows the list at the project;
 * - a parked milestone reads "parked" in its head;
 * - Move to milestone… moves a slice out of a parked milestone and back: the
 *   target opens, the slice has the focus; Esc cancels;
 * - on a phone the page is one column, nothing wider than the screen;
 * - scrolled down a third and to the end, at 1920 and on a Pixel 7, dark and
 *   light: Back and Refresh stay where they were, on the theme's background,
 *   nothing over them, and both still work; at 660 px they are a finger's size;
 * - a spinner on a slice a session works on now, there as the turn starts; on
 *   its milestone too, a check on a closed one, a bar on each; a still dot
 *   with reduced motion; the mark's slot one width, mark or none;
 * - who works on it now: a chip on the slice of a session at work ("working ·
 *   this relay · …"), which opens that session; with entries of a paired relay
 *   (made up, put into the page's answer): a link to the session there, a
 *   pipeline step's name, several sessions as a count that unfolds, a chip
 *   without news, and "N agents active" in the milestone's head with the
 *   milestone's own session under it; dark and light, desktop and phone.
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
  let gravel = "";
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
    // Bound to its session, as the web client makes one: the spec sends it a
    // second message.
    gravel = (await startConversation({ text: `garden gravel ${suffix}` }, { baseUrl: () => relay.baseUrl, token: () => relay.token })).conversationId;
    relay = await seeded(relay, (service, db, selfRelayId) => {
      service.createProject(owner, { key: "walnut", name: XSS_NAME, goal: "A quiet garden" });
      service.addMilestone(owner, "walnut", { key: "beds", title: "Raised beds" });
      service.addMilestone(owner, "walnut", { key: "paths", title: "Paths" });
      // Enough to scroll the page at 1920.
      for (let n = 1; n <= 24; n += 1) service.addMilestone(owner, "walnut", { key: `row-${n}`, title: `Hedge row ${n}` });
      service.addSlice(owner, "walnut", { milestone: "beds", key: "soil", title: "Soil" });
      service.addSlice(owner, "walnut", { milestone: "beds", key: "seeds", title: "Seeds", ownerVerifies: true });
      service.addSlice(owner, "walnut", { milestone: "paths", key: "gravel", title: "Gravel" });
      service.updateProject(owner, "walnut", { state: "active" });
      service.parkMilestone(owner, "walnut", "paths");
      const projectId = service.readProject("walnut", { historyLimit: 0 }).project.id;
      const slices = new Map(service.readProject("walnut", { historyLimit: 0 }).milestones.flatMap((milestone) => milestone.slices).map((slice) => [slice.key, slice.id]));
      db.prepare(`UPDATE conversations SET title = ? WHERE id = ?`).run(XSS_SESSION, soil);
      for (const [id, key] of [[soil, "soil"], [seeds, "seeds"], [gravel, "gravel"]]) {
        const ref = { homeRelayId: selfRelayId, projectId, sliceId: slices.get(key), setAt: new Date().toISOString() };
        db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(ref), id);
      }
      const agent = (conversationId) => ({ kind: "agent", relayId: selfRelayId, conversationId, calledAs: conversationId, rights: [], lineage: [{ relayId: selfRelayId, conversationId }] });
      service.setSliceState(agent(soil), "walnut", "soil", { state: "in_progress" });
      service.setSliceState(agent(seeds), "walnut", "seeds", { state: "in_progress" });
      service.setSliceState(agent(seeds), "walnut", "seeds", { state: "implemented" });
      // Another session checks it; the slice waits on the owner.
      service.setSliceState(agent(soil), "walnut", "seeds", { state: "verified", checkNote: "sown in rows" });
      // Gravel in progress, its session idle: its first turn is over.
      service.setSliceState(agent(gravel), "walnut", "gravel", { state: "in_progress" });
      db.prepare(`UPDATE queue SET status = 'done' WHERE conversation_id = ?`).run(gravel);
      service.closeMilestone(owner, "walnut", "row-24");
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
    await expect(projectPage.locator('[data-slice-id] .project-slice-chip', { hasText: tEn("project.state.verified") })).toHaveCount(1);
    await expect(projectPage.locator('[data-block="changes"] .project-page-change').first()).toContainText(tEn("project.who.owner"));

    await projectPage.locator('[data-page-action="back"]').click();
    const view = page.locator(".projects-view");
    await expect(view.locator(".project-row.is-focused .project-name")).toHaveText(XSS_NAME);
  });

  test("desktop: a parked milestone reads \"parked\" in its head, folded, its slices shown", async ({ page }) => {
    const projectPage = await openPage(page, DESKTOP);
    const paths = projectPage.locator(".project-milestone-fold", { has: page.locator(".project-milestone-title", { hasText: /^Paths$/ }) });
    await expect(paths).toHaveJSProperty("open", false);
    await expect(paths.locator(".project-milestone-head .project-milestone-closed")).toHaveText("parked");
    await expect(paths.locator(".project-milestone-head .project-milestone-progress")).toHaveText("0 of 1 verified");
    await paths.locator("summary").click();
    await expect(paths.locator(".project-slice-title", { hasText: "Gravel" })).toBeVisible();
    const beds = projectPage.locator(".project-milestone-fold", { has: page.locator(".project-milestone-title", { hasText: /^Raised beds$/ }) });
    await expect(beds.locator(".project-milestone-closed")).toHaveCount(0);
  });

  test("desktop: Move to milestone… moves a slice out of a parked milestone and back; the target opens, the slice has the focus; Esc cancels", async ({ page }) => {
    const projectPage = await openPage(page, DESKTOP);
    const foldOf = (title) => projectPage.locator(".project-milestone-fold", { has: page.locator(".project-milestone-title", { hasText: new RegExp(`^${title}$`) }) });
    const paths = foldOf("Paths");
    const beds = foldOf("Raised beds");
    await paths.locator("summary").click();
    const gravel = () => projectPage.locator('.project-slice', { has: page.locator(".project-slice-key", { hasText: /^gravel$/ }) });
    const dialog = page.locator("dialog.project-move-dialog");
    // Move to milestone… is in the slice's "…" menu.
    const openMove = async () => {
      await gravel().locator('[data-page-action="slice-menu"]').click();
      await page.locator(".context-menu button", { hasText: tEn("project.sliceMenu.move") }).click();
    };
    // A move reloads the page, and the relay's word of it (projects_changed)
    // reloads it once more a little later: both repaint the slice's row. The
    // focus is checked once both answers are in and two frames are drawn.
    const moved = async (submit) => {
      let read = 0;
      const count = async (response) => {
        if (response.request().method() !== "GET" || !/^\/api\/projects\/[^/]+$/.test(new URL(response.url()).pathname)) return;
        await response.finished().catch(() => {});
        read += 1;
      };
      page.on("response", count);
      try {
        await submit();
        await expect(dialog).toHaveCount(0);
        await expect.poll(() => read, { message: "the move's reload and the one after the relay's word of it" }).toBeGreaterThanOrEqual(2);
      } finally {
        page.off("response", count);
      }
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };

    // Esc cancels: nothing moves, the focus is back on the slice's "…".
    await openMove();
    await expect(dialog).toBeVisible();
    const milestones = await dialog.locator('select[name="milestone"] option').allTextContents();
    expect(milestones).toContain("Raised beds");
    expect(milestones).toContain("Hedge row 1");
    expect(milestones).not.toContain("Hedge row 24");
    expect(milestones.some((text) => text.startsWith("Paths"))).toBe(false);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(gravel().locator('[data-page-action="slice-menu"]')).toBeFocused();
    await expect(paths.locator(".project-slice-key", { hasText: /^gravel$/ })).toHaveCount(1);

    // Into the open milestone, after soil.
    await openMove();
    await dialog.locator('select[name="milestone"]').selectOption({ label: "Raised beds" });
    await dialog.locator('select[name="after"]').selectOption({ label: "After soil" });
    await moved(() => dialog.locator(".project-reopen-submit").click());
    await expect(beds).toHaveJSProperty("open", true);
    expect(await beds.locator(".project-slice-key").allTextContents()).toEqual(["soil", "gravel", "seeds"]);
    // Gravel has nothing to fold (Move is in its "…" menu): no fold to keep open.
    await expect(gravel().locator(".project-slice-body")).toHaveCount(0);
    await expect(gravel()).toBeFocused();
    await expect(projectPage.locator('[data-block="changes"] .project-page-change').first()).toContainText("Slice gravel moved from paths to beds");

    // And back into the parked one, at the end; it counts nowhere.
    await openMove();
    await dialog.locator('select[name="milestone"]').selectOption({ label: "Paths (parked: counts nowhere)" });
    await expect(dialog.locator('select[name="after"] option')).toHaveText([tEn("project.move.atEnd")]);
    await moved(() => dialog.locator(".project-reopen-submit").click());
    await expect(paths).toHaveJSProperty("open", true);
    await expect(paths.locator(".project-slice-key", { hasText: /^gravel$/ })).toHaveCount(1);
    await expect(gravel()).toBeFocused();
    await expect(projectPage.locator('[data-block="changes"] .project-page-change').first()).toContainText("Slice gravel moved from beds to paths");
  });

  test("desktop: the settings pause and resume the project, archive and unarchive it; the name stays text", async ({ page }) => {
    const projectPage = await openPage(page, DESKTOP);
    await expect(projectPage.locator(".project-settings")).toHaveCount(0);
    const gear = projectPage.locator('.project-page-toolbar [data-page-action="settings"]');
    await gear.click();
    const dialog = page.locator("dialog.project-settings-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: tEn("project.toolbar.settings") })).toBeVisible();
    const fold = dialog.locator(".project-settings");
    await expect(fold.locator('[name="name"]')).toHaveValue(XSS_NAME);
    expect(await fold.locator("img, b").count()).toBe(0);

    const version = await fold.getAttribute("data-version");
    await fold.locator('select[name="state"]').selectOption("paused");
    await fold.locator('[name="pausedUntil"]').fill("2027-03-01");
    await fold.locator('[name="pauseNote"]').fill("resting over winter");
    await fold.locator('[data-page-action="settings-save"]').click();
    await expect(fold).not.toHaveAttribute("data-version", version);
    await expect(dialog).toBeVisible();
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
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(gear).toBeFocused();
    expect(await page.evaluate(() => window.__pageXss)).toBeUndefined();
  });

  for (const [where, options] of [["1920", { viewport: { width: 1920, height: 1080 } }], ["Pixel 7", devices["Pixel 7"]]]) {
    for (const theme of ["dark", "light"]) {
      test(`${where}, ${theme}: scrolled down, Back, the funnel and Refresh stay at the top, on the page's background, nothing over them, both work`, async ({ browser }) => {
        const context = await browser.newContext(options);
        await context.addInitScript((value) => { window.localStorage.setItem("copilot_theme", value); }, theme);
        try {
          const page = await context.newPage();
          const projectPage = await openPage(page, options.viewport);
          expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme") || "dark")).toBe(theme);
          const buttons = () => page.evaluate(() => {
            const rect = (node) => { const box = node.getBoundingClientRect(); return { top: box.top, left: box.left, width: box.width, height: box.height }; };
            const bar = document.querySelector(".project-page-toolbar");
            return {
              back: rect(bar.querySelector('[data-page-action="back"]')),
              filter: rect(bar.querySelector('[data-page-action="page-filter"]')),
              refresh: rect(bar.querySelector('[data-page-action="refresh"]')),
              scrolled: bar.classList.contains("is-scrolled"),
            };
          });
          const before = await buttons();
          expect(before.scrolled, "at the top: no edge").toBe(false);
          if (where === "Pixel 7") {
            for (const name of ["back", "filter", "refresh"]) {
              expect(before[name].width, `${name} width`).toBeGreaterThanOrEqual(44);
              expect(before[name].height, `${name} height`).toBeGreaterThanOrEqual(44);
            }
          }

          const room = await page.evaluate(() => {
            const host = document.getElementById("messages");
            return host.scrollHeight - host.clientHeight;
          });
          expect(room, "the page scrolls by more than 300 px: the seed's 24 hedge-row milestones make it long enough").toBeGreaterThan(300);
          // A third of the way down, then at the end: the same place, nothing over them.
          for (const [depth, at] of [["a third down", 1 / 3], ["at the end", 1]]) {
            await page.evaluate((share) => {
              const host = document.getElementById("messages");
              host.scrollTop = Math.round((host.scrollHeight - host.clientHeight) * share);
            }, at);
            await expect.poll(async () => (await buttons()).scrolled, `${depth}: the edge`).toBe(true);
            const after = await buttons();
            for (const name of ["back", "filter", "refresh"]) {
              expect(after[name].top, `${depth}, ${name}: the same top`).toBeCloseTo(before[name].top, 0);
              expect(after[name].left, `${depth}, ${name}: the same place`).toBeCloseTo(before[name].left, 0);
            }
            await expectUncovered(page, depth);
          }

          await projectPage.locator('[data-page-action="refresh"]').click();
          await expect(projectPage.locator('[data-block="changes"] .project-page-change').first()).toBeVisible();
          expect((await buttons()).refresh.top, "after Refresh: the same top").toBeCloseTo(before.refresh.top, 0);
          await projectPage.locator('[data-page-action="back"]').click();
          await expect(page.locator(".projects-view")).toBeVisible();
        } finally {
          await context.close();
        }
      });
    }
  }

  // Nothing over the buttons; the page's own background behind them, and the
  // page's name scrolled away under it.
  async function expectUncovered(page, depth) {
    const cover = await page.evaluate(() => {
      const bar = document.querySelector(".project-page-toolbar");
      const hit = (node) => {
        const box = node.getBoundingClientRect();
        const points = [[0.5, 0.5], [0.1, 0.2], [0.9, 0.8]].map(([x, y]) => document.elementFromPoint(box.left + box.width * x, box.top + box.height * y));
        return points.every((found) => found && node.contains(found));
      };
      const opaque = (color) => !/rgba\(.*,\s*0(\.\d+)?\)$/.test(color) && color !== "transparent";
      return {
        back: hit(bar.querySelector('[data-page-action="back"]')),
        filter: hit(bar.querySelector('[data-page-action="page-filter"]')),
        refresh: hit(bar.querySelector('[data-page-action="refresh"]')),
        background: getComputedStyle(bar).backgroundColor,
        page: getComputedStyle(document.body).backgroundColor,
        opaque: opaque(getComputedStyle(bar).backgroundColor),
        nameUnder: document.querySelector(".project-page-name").getBoundingClientRect().bottom < bar.getBoundingClientRect().bottom,
      };
    });
    expect(cover.back, `${depth}: nothing over Back`).toBe(true);
    expect(cover.filter, `${depth}: nothing over the funnel`).toBe(true);
    expect(cover.refresh, `${depth}: nothing over Refresh`).toBe(true);
    expect(cover.opaque, `${depth}: the bar's background ${cover.background}`).toBe(true);
    expect(cover.background, `${depth}: the page's background`).toBe(cover.page);
    expect(cover.nameUnder, `${depth}: the name scrolled under the bar`).toBe(true);
  }

  test("660 px, between the phone offsets and the phone: Back, the funnel and Refresh are a finger's size", async ({ page }) => {
    const projectPage = await openPage(page, { width: 660, height: 800 });
    for (const action of ["back", "page-filter", "refresh"]) {
      const box = await projectPage.locator(`.project-page-toolbar [data-page-action="${action}"]`).boundingBox();
      expect(box.width, `${action} width`).toBeGreaterThanOrEqual(44);
      expect(box.height, `${action} height`).toBeGreaterThanOrEqual(44);
    }
  });

  test("activity: a spinner on a slice worked on now, there as the turn starts; the milestone's spinner, check and bar; a still dot with reduced motion; one slot width", async ({ browser }) => {
    let started = false;
    for (const [where, options] of [["1920", { viewport: { width: 1920, height: 1080 } }], ["Pixel 7", devices["Pixel 7"]]]) {
      for (const theme of ["dark", "light"]) {
        const context = await browser.newContext(options);
        await context.addInitScript((value) => { window.localStorage.setItem("copilot_theme", value); }, theme);
        try {
          const page = await context.newPage();
          const projectPage = await openPage(page, options.viewport);
          const slice = (key) => projectPage.locator(".project-slice", { has: page.locator(".project-slice-key", { hasText: new RegExp(`^${key}$`) }) });
          const head = (title) => projectPage.locator(".project-milestone-fold", { has: page.locator(".project-milestone-title", { hasText: new RegExp(`^${title}$`) }) }).locator("summary");
          const marks = (node) => node.locator(".project-activity-slot > *");

          // Soil's first turn still waits in the queue: its session works now.
          await expect(slice("soil").locator(`.project-activity-spinner[role="img"][aria-label="${tEn("project.mark.active")}"]`)).toHaveCount(1);
          await expect(marks(slice("seeds"))).toHaveCount(0);
          await expect(head("Raised beds").locator(`.project-activity-spinner[aria-label="${tEn("project.mark.running")}"]`)).toHaveCount(1);
          await expect(head("Hedge row 24").locator(`.project-activity-done[aria-label="${tEn("project.mark.done")}"]`)).toHaveText("✓");
          await expect(marks(head("Hedge row 1"))).toHaveCount(0);
          const bar = head("Raised beds").locator('[role="progressbar"]');
          await expect(bar).toBeVisible();
          await expect(bar).toHaveAttribute("aria-valuetext", /^\d+ of 2 verified$/);
          // Folded, its bar still shows.
          await expect(head("Paths").locator('[role="progressbar"]')).toHaveAttribute("aria-valuetext", "0 of 1 verified");
          await expect(head("Paths").locator('[role="progressbar"]')).toBeVisible();

          if (!started) {
            // Gravel's session idle: no spinner, until a turn of it starts (message_status), with no Refresh.
            await expect(marks(slice("gravel"))).toHaveCount(0);
            await expect(marks(head("Paths"))).toHaveCount(0);
            const queued = await api("/api/message", { method: "POST", body: { conversationId: gravel, text: `rake the gravel ${suffix}`, relayMode: "agent", model: "gpt-5.4-mini" } });
            expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
            started = true;
          }
          await expect(slice("gravel").locator(`[aria-label="${tEn("project.mark.active")}"]`)).toHaveCount(1);
          await expect(head("Paths").locator(`[aria-label="${tEn("project.mark.running")}"]`)).toHaveCount(1);

          // Every slot one width, a mark in it or none. Not those inside a
          // folded milestone (gravel's, in Paths): what a closed fold holds
          // beyond its summary may be measured at any size. Every milestone's
          // own slot is in its summary and counts, and so does a slot 0 px wide.
          const widths = await projectPage.locator(".project-activity-slot").evaluateAll((nodes) => nodes
            .filter((node) => !node.closest("details:not([open]) > :not(summary)"))
            .map((node) => node.getBoundingClientRect().width));
          // Raised beds with soil and seeds, Paths, and the 24 hedge rows.
          expect(widths.length).toBe(28);
          expect(new Set(widths.map((width) => width.toFixed(1))).size, `slot widths ${widths}`).toBe(1);
          expect(widths[0]).toBeGreaterThan(0);
          const spinner = slice("soil").locator(".project-activity-spinner");
          expect(await spinner.evaluate((node) => getComputedStyle(node).animationName)).toBe("project-activity-spin");
          await page.screenshot({ path: test.info().outputPath(`activity-${where.replace(" ", "-")}-${theme}.png`) });

          await page.emulateMedia({ reducedMotion: "reduce" });
          const still = await spinner.evaluate((node) => {
            const style = getComputedStyle(node);
            return { animation: style.animationName, border: style.borderTopWidth, background: style.backgroundColor };
          });
          expect(still.animation, "no animation").toBe("none");
          expect(still.border, "a dot, not a ring").toBe("0px");
          expect(still.background, "a filled dot").not.toMatch(/^rgba\(0, 0, 0, 0\)$|^transparent$/);
          await page.screenshot({ path: test.info().outputPath(`activity-${where.replace(" ", "-")}-${theme}-reduced-motion.png`) });
        } finally {
          await context.close();
        }
      }
    }
  });

  test("who works on it now: a chip on a slice's row that opens the session; a paired relay's session, a pipeline step, a count for several, no news, and the milestone's agents active", async ({ browser }) => {
    const FAR = "instance-relay-b";
    const at = new Date().toISOString();
    const far = (session, extra = {}) => ({ session, root: session, relayId: FAR, relay: "relay B", role: "implementer", model: "model-x", state: "working", lastActivityAt: at, ...extra });
    for (const [where, options] of [["desktop", { viewport: DESKTOP }], ["phone", { viewport: PHONE, hasTouch: true, isMobile: true }]]) {
      for (const theme of ["light", "dark"]) {
        const context = await browser.newContext(options);
        await context.addInitScript((value) => { window.localStorage.setItem("copilot_theme", value); }, theme);
        try {
          const page = await context.newPage();
          let madeUp = false;
          // The entries a paired relay would send, put into the page's answer.
          await page.route(/\/api\/projects\/prj_[^/?]+(\?.*)?$/, async (route) => {
            if (!madeUp || route.request().method() !== "GET") return route.continue();
            const response = await route.fetch();
            const body = await response.json();
            body.activity = [...(body.activity || []), { id: "r-b", relayId: FAR, name: "relay B", url: "https://relay-b.example.test", self: false, reachable: true, sessions: [], cards: [] }];
            for (const milestone of body.milestones || []) {
              if (milestone.key !== "beds") continue;
              milestone.agentsActive = 4;
              milestone.activity = [far("far-lead", { role: "orchestrator" })];
              for (const slice of milestone.slices || []) {
                if (slice.key === "soil") slice.activity = [far("far-step", { role: "implement", step: "implement" })];
                if (slice.key === "seeds") slice.activity = [far("far-one"), far("far-two", { role: "checker", state: "waiting", model: "" }), far("far-three", { role: "helper", state: "stale" })];
              }
            }
            return route.fulfill({ response, json: body });
          });
          const projectPage = await openPage(page, options.viewport);
          const slice = (key) => projectPage.locator(".project-slice", { has: page.locator(".project-slice-key", { hasText: new RegExp(`^${key}$`) }) });
          const beds = projectPage.locator(".project-milestone-fold", { has: page.locator(".project-milestone-title", { hasText: /^Raised beds$/ }) });

          // Soil's session works on this relay: its chip comes by itself, and no title is in it.
          const own = slice("soil").locator("button.project-live-chip.is-working");
          await expect(own).toHaveCount(1, { timeout: 20_000 });
          await expect(own).toHaveText(/^working · this relay · (implementing|helping)( \(.+\))?$/);
          await expect(own).not.toContainText("Soil");
          await expect(beds.locator("summary .project-milestone-agents")).toHaveText(/^\d+ agents? active$/);

          madeUp = true;
          await projectPage.locator('.project-page-toolbar [data-page-action="refresh"]').click();
          const step = slice("soil").locator("a.project-live-chip");
          await expect(step).toHaveText("working · relay B · step implement (model-x)");
          await expect(step).toHaveAttribute("href", /^https:\/\/relay-b\.example\.test\/.*far-step/);
          await expect(step).toHaveAttribute("target", "_blank");
          const count = slice("seeds").locator("summary.project-live-count");
          await expect(count).toHaveText("3 agents: 1 working, 1 waiting on a card, 1 no news");
          await expect(slice("seeds").locator(".project-live-item")).toHaveCount(3);
          await expect(slice("seeds").locator(".project-live-item").first()).toBeHidden();
          await count.click();
          await expect(slice("seeds").locator(".project-live-item .project-live-chip")).toHaveText([
            "working · relay B · implementing (model-x)",
            "waiting on a card · relay B · checking",
            "no news · relay B · helping (model-x)",
          ]);
          const stale = slice("seeds").locator(".project-live-chip.is-stale");
          await expect(stale).toHaveAttribute("title", tEn("project.live.staleTitle"));
          expect(await stale.evaluate((node) => getComputedStyle(node).borderTopStyle)).toBe("dashed");
          await expect(beds.locator("summary .project-milestone-agents")).toHaveText("4 agents active");
          await expect(beds.locator(":scope > .project-live.is-milestone .project-live-chip")).toHaveText("working · relay B · orchestrating (model-x)");
          const overflow = await page.evaluate(() => [...document.querySelectorAll(".project-page .project-live, .project-page .project-live *, .project-milestone-agents")].some((node) => node.getBoundingClientRect().right > window.innerWidth + 1));
          expect(overflow, "no chip wider than the screen").toBe(false);
          await beds.evaluate((node) => node.scrollIntoView({ block: "center" }));
          await page.screenshot({ path: test.info().outputPath(`live-${where}-${theme}.png`) });

          if (where === "desktop" && theme === "light") {
            // Its own session's chip opens that session.
            madeUp = false;
            await projectPage.locator('.project-page-toolbar [data-page-action="refresh"]').click();
            await expect(own).toHaveCount(1);
            await own.click();
            await expect(page.locator(".projects-view")).toBeHidden();
          }
        } finally {
          await context.close();
        }
      }
    }
  });

  test("phone: one column, nothing wider than the screen", async ({ page }) => {
    const projectPage = await openPage(page, PHONE);
    await expect(projectPage.locator('[data-block="milestones"]')).toBeVisible();
    await projectPage.locator('.project-page-toolbar [data-page-action="settings"]').click();
    await expect(page.locator('.project-settings-dialog [name="name"]')).toBeVisible();
    await expect(page.locator('.project-settings-dialog [data-page-action="settings-save"]')).toBeInViewport();
    const overflow = await page.evaluate(() => [...document.querySelectorAll(".project-page *, .project-settings-dialog *")].some((node) => node.getBoundingClientRect().right > window.innerWidth + 1));
    expect(overflow).toBe(false);
  });
});

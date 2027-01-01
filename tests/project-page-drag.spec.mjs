import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { escapeRe, tEn } from "./i18n-en.mjs";

/**
 * Slices and milestones reorder by drag and drop on a project's page, on a
 * relay of its own:
 *
 *  1. a mouse drag moves a slice within its milestone: the line shows where
 *     it lands, the page shows the order at once, the full order goes out
 *     with the version, a reload keeps it, and the drop unfolds nothing;
 *  2. a 3 px move is a click (it folds), 6 px starts a drag;
 *  3. a slice stays in its milestone: a drop on another list or outside the
 *     column sends nothing, and Esc cancels;
 *  4. a milestone drags under All, under Unfinished and under a page search:
 *     it lands right next to its target, also past a hidden closed one, and
 *     the ones left out keep their order; under Finished no head drags (only
 *     closed ones are shown);
 *  5. a filtered list (its funnel or the page search) still drags: the slice
 *     lands right next to its target and the slices left out keep their order;
 *  6. a closed milestone does not drag and still folds; a read-only page
 *     (a draft) has no drag;
 *  7. only the heads drag: the ⋮, the funnel and the strip beside a head
 *     start nothing;
 *  8. touch: a long press lifts the row and a move drags it, on a list its
 *     funnel or the page search filters too; a short swipe scrolls;
 *  9. a long list scrolls while the row is held near the bottom edge;
 * 10. a change that comes in during a drag waits until the drop;
 * 11. an order changed meanwhile: the drop is refused with "The milestone
 *     changed meanwhile." and the page shows the relay's order.
 * 12. two mouse drags in a row on the same head both land, a text
 *     selection before them included; outside a drag a slice's key still
 *     selects with the mouse.
 * 13. a mouse press on another slice while the first drop's reload is on its
 *     way: the reload draws that row anew under the pointer, and the drag
 *     still moves the slice.
 * 14. the same by touch: a long press on another slice while the first
 *     drop's reload is on its way keeps its row, lifts it and drags it
 *     without panning the page.
 * 15. a release group drags by its head with the mouse: the line shows
 *     where it lands, the page shows the order at once, the group goes after
 *     the one above its place with its version, a folded group and its
 *     folded Single slices stay folded, and a reload keeps order and folds.
 * 16. the same by touch: a long press lifts the group and a move drags it.
 * 17. three moves of release groups made in a row (Move up) queue: each
 *     goes with the version the one before answered, all land in order and
 *     nothing is said.
 * 18. with Settings → General → Projects → Release groups on Newest first,
 *     a mixed stored order shows newest first, the heads do not drag (a line
 *     says why), the ⋮ has no Move up; Manual shows the stored order again
 *     and the drag is back.
 *
 * The projects are made in the relay's database while it is stopped
 * (project-seed-helpers.mjs); the change meanwhile goes through the relay's
 * own order route.
 */

const owner = { kind: "person" };
const DESKTOP = { viewport: { width: 1280, height: 800 } };
// The app's service worker is not registered: its first install caches the
// whole shell and takes the page over in the background, in the middle of a
// test. No test here uses the worker.
const NO_WORKER = { serviceWorkers: "block" };
const HEDGE_ROWS = Array.from({ length: 24 }, (_, index) => `row${String(index + 1).padStart(2, "0")}`);

test.describe.serial("slices and milestones reorder by drag on a project's page", () => {
  // Measured with two workers: the relay's start and seed (beforeAll) 6-22 s,
  // the first test with it 25-48 s, the others 5-20 s, and 69 s once when the
  // host stalled both workers. The config's 60 s is too tight for that; this is not.
  test.describe.configure({ timeout: 120_000 });
  test.use({ ...DESKTOP, ...NO_WORKER });

  let relay = null;
  const suffix = Date.now();
  const api = (...args) => apiOf(relay)(...args);

  async function conversation(text) {
    const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    return queued.payload.conversationId;
  }

  // The project as the relay has it: ids and versions by key.
  let projectId = "";
  async function orchard() {
    if (!projectId) {
      const { payload } = await api("/api/projects");
      const found = [];
      const walk = (value) => {
        if (!value || typeof value !== "object") return;
        if (value.name === "Orchard" && typeof value.id === "string") found.push(value.id);
        for (const item of Object.values(value)) walk(item);
      };
      walk(payload);
      expect(found.length, "Orchard is in the relay's list").toBeGreaterThan(0);
      projectId = found[0];
    }
    const read = await api(`/api/projects/${encodeURIComponent(projectId)}`);
    expect(read.status, JSON.stringify(read.payload)).toBe(200);
    const milestones = new Map();
    for (const milestone of read.payload.milestones || []) {
      milestones.set(milestone.key, {
        id: milestone.id,
        version: milestone.version,
        slices: new Map((milestone.slices || []).map((slice) => [slice.key, slice.id])),
        order: (milestone.slices || []).map((slice) => slice.id),
      });
    }
    return { id: projectId, version: read.payload.project?.version, milestones, order: (read.payload.milestones || []).map((milestone) => milestone.id) };
  }

  async function changeSliceOrder(milestone, order) {
    const sent = await api(`/api/projects/${encodeURIComponent(projectId)}/milestones/${encodeURIComponent(milestone.id)}/slices/order`, {
      method: "POST",
      body: { version: milestone.version, order },
    });
    expect(sent.status, JSON.stringify(sent.payload)).toBe(200);
  }

  async function openPage(page, name = "Orchard") {
    // Loaded anew (also when the page is open, which is the tests' reload);
    // what the tests need is waited for below, not the "load" event.
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    const view = page.locator(".projects-view");
    const projectPage = page.locator(".project-page");
    await expect(async () => {
      if (await view.isVisible()) await view.locator(".project-row", { hasText: name }).locator(".project-name").click({ timeout: 2_000 });
      else if (!(await projectPage.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      else if ((await projectPage.locator(".project-page-name").textContent()) !== name) await projectPage.locator('[data-page-action="back"]').first().click({ timeout: 2_000 });
      await expect(projectPage.locator(".project-page-name")).toHaveText(name, { timeout: 2_000 });
      await expect(projectPage.locator('[data-block="milestones"] .project-slice').first()).toBeAttached({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    return projectPage;
  }

  // The order requests the page sends.
  function watchOrders(page) {
    const sent = [];
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      const { pathname } = new URL(request.url());
      if (/\/order$/.test(pathname)) sent.push({ path: pathname, body: request.postDataJSON() });
    });
    return sent;
  }

  // The later event for a check that nothing went out or moved: the page
  // sends a drop's order in the release itself and requests show in the order
  // they go out, so once a request the page makes two frames later is seen,
  // every order before it is in `sent` and drawn. Answered here, not by the relay.
  const SETTLED_PATH = "/e2e-settled";
  const settledPages = new WeakSet();
  let settledCount = 0;
  async function settled(page) {
    if (!settledPages.has(page)) {
      settledPages.add(page);
      await page.route((url) => url.pathname === SETTLED_PATH, (route) => route.fulfill({ status: 204 }));
    }
    const url = `${SETTLED_PATH}?n=${++settledCount}`;
    const seen = page.waitForRequest((request) => request.url().endsWith(url));
    await page.evaluate((target) => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      .then(() => fetch(target, { method: "POST" })), url);
    await seen;
  }

  const fold =(page, id) => page.locator(`.project-page .project-milestone-fold[data-milestone-id="${id}"]`);
  const milestoneHead = (page, id) => fold(page, id).locator("summary.project-milestone-head").first();
  // A milestone's funnel and ⋮ sit in a strip beside its fold, not inside it.
  const milestoneTools = (page, id) => page.locator(`.project-page .project-milestone:has(> .project-milestone-fold[data-milestone-id="${id}"]) > .project-milestone-tools`);
  const list = (page, id) => page.locator(`.project-page ol.project-slices[data-milestone-id="${id}"]`);
  const row = (page, id) => page.locator(`.project-page li.project-slice[data-slice-id="${id}"]`);
  const sliceHead = (page, id) => row(page, id).locator(".project-slice-head").first();
  const shownSlices = (page, id) => list(page, id).evaluate((node) => [...node.children].filter((item) => item.matches("li.project-slice")).map((item) => item.dataset.sliceId));
  const shownMilestones = (page) => page.locator(".project-page .project-milestone-fold[data-milestone-id]").evaluateAll((nodes) => nodes.map((node) => node.dataset.milestoneId));
  const toast = (page) => page.locator("#relay-toast");
  const isOpen = (page, id) => fold(page, id).evaluate((node) => (node.closest("details") || node.querySelector("details"))?.open === true);

  async function unfold(page, id) {
    if (!(await isOpen(page, id))) await milestoneHead(page, id).click();
    await expect.poll(() => isOpen(page, id)).toBe(true);
  }

  // A repaint after a drop replaces the page: scroll and measure again until one element holds still for both.
  async function centre(locator) {
    let box = null;
    await expect(async () => {
      await locator.scrollIntoViewIfNeeded({ timeout: 1_000 });
      box = await locator.boundingBox();
      expect(box, "the element is on screen").not.toBeNull();
    }).toPass({ timeout: 10_000 });
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
  }

  /** Presses `from`, moves past the threshold, then to `to`'s top (before) or bottom (after) edge; `hold` runs before the release. */
  async function mouseDrag(page, from, to, { edge = "before", hold = null, release = true } = {}) {
    const start = await centre(from);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x, start.y + 8, { steps: 3 });
    if (to) {
      const box = await to.boundingBox();
      expect(box, "the drop target is on screen").not.toBeNull();
      await page.mouse.move(box.x + box.width / 2, edge === "before" ? box.y + 3 : box.y + box.height - 3, { steps: 10 });
    }
    if (hold) await hold();
    if (release) await page.mouse.up();
  }

  async function pageSearch(page, text) {
    const field = page.locator(".project-filter-search:visible");
    if (!(await field.count())) await page.locator('.project-page [data-page-action="page-filter"]').first().click();
    await page.locator(".project-filter-search:visible").fill(text);
  }

  async function pageMode(page, mode) {
    const modes = page.locator('input[name="project-page-filter-mode"]');
    if (!(await modes.first().isVisible())) await page.locator('.project-page [data-page-action="page-filter"]').first().click();
    await page.locator(`input[name="project-page-filter-mode"][value="${mode}"]`).check();
  }

  async function closeFilter(page) {
    await page.keyboard.press("Escape");
    await expect(page.locator(".project-filter-search:visible")).toHaveCount(0);
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    const picker = await conversation(`orchard picker ${suffix}`);
    const checker = await conversation(`orchard checker ${suffix}`);
    relay = await seeded(relay, (service, db, selfRelayId) => {
      service.createProject(owner, { key: "orchard", name: "Orchard", goal: "Fruit by autumn" });
      service.addMilestone(owner, "orchard", { key: "trees", title: "Trees" });
      service.addMilestone(owner, "orchard", { key: "fence", title: "Fence" });
      service.addMilestone(owner, "orchard", { key: "beds", title: "Beds" });
      service.addMilestone(owner, "orchard", { key: "hedges", title: "Hedges" });
      for (const [key, title] of [["pear", "Plant the pear"], ["plum", "Plant the plum"], ["quince", "Plant the quince"], ["apple", "Plant the apple trees"]]) {
        service.addSlice(owner, "orchard", { milestone: "trees", key, title });
      }
      for (const [key, title] of [["gate", "Hang the gate"], ["posts", "Set the posts"]]) {
        service.addSlice(owner, "orchard", { milestone: "fence", key, title });
        service.setSliceState(owner, "orchard", key, { state: "dropped", note: "the old fence stays" });
      }
      service.closeMilestone(owner, "orchard", "fence", {});
      service.addSlice(owner, "orchard", { milestone: "beds", key: "carrot", title: "Sow the carrots" });
      service.addSlice(owner, "orchard", { milestone: "beds", key: "leek", title: "Sow the leeks" });
      for (const key of HEDGE_ROWS) service.addSlice(owner, "orchard", { milestone: "hedges", key, title: `Hedge ${key}` });
      service.updateProject(owner, "orchard", { state: "active" });
      // The apple is verified by another session: its head folds.
      const agent = (conversationId) => ({ kind: "agent", relayId: selfRelayId, conversationId, calledAs: conversationId, rights: [], lineage: [{ relayId: selfRelayId, conversationId }] });
      service.setSliceState(agent(picker), "orchard", "apple", { state: "in_progress" });
      service.setSliceState(agent(picker), "orchard", "apple", { state: "implemented" });
      service.setSliceState(agent(checker), "orchard", "apple", { state: "verified", checkNote: "apple rows staked and watered" });
      // Three release groups: one with a milestone, one with a single slice, an empty one.
      service.createProject(owner, { key: "vineyard", name: "Vineyard", goal: "Wine in three years" });
      service.addMilestone(owner, "vineyard", { key: "vines", title: "Vines" });
      service.addMilestone(owner, "vineyard", { key: "press", title: "Press" });
      service.addSlice(owner, "vineyard", { milestone: "vines", key: "stakes", title: "Set the stakes" });
      service.addSlice(owner, "vineyard", { milestone: "vines", key: "wire", title: "Run the wire" });
      service.addSlice(owner, "vineyard", { milestone: "press", key: "barrel", title: "Order the barrels" });
      service.addSlice(owner, "vineyard", { milestone: "press", key: "crank", title: "Oil the crank" });
      service.updateProject(owner, "vineyard", { state: "active" });
      for (const [key, title] of [["1.0.0", "Planting"], ["1.1.0", "Cellar"], ["1.2.0", "Labels"]]) service.addReleaseGroup(owner, "vineyard", { key, title });
      service.setReleaseMembers(owner, "vineyard", "1.0.0", { add: { milestones: ["vines"] } });
      service.setReleaseMembers(owner, "vineyard", "1.1.0", { add: { slices: ["barrel"] } });
      // A draft: read-only on its page.
      service.createProject(owner, { key: "shed", name: "Shed", goal: "A dry place for tools", state: "draft" });
      service.addMilestone(owner, "shed", { key: "walls", title: "Walls" });
      service.addSlice(owner, "shed", { milestone: "walls", key: "boards", title: "Cut the boards" });
      service.addSlice(owner, "shed", { milestone: "walls", key: "roof", title: "Felt the roof" });
      for (const id of [picker, checker]) db.prepare(`UPDATE queue SET status = 'done' WHERE conversation_id = ?`).run(id);
    });
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("1. a mouse drag moves a slice within its milestone, at once, with the full order and version; a reload keeps it", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    const before = await orchard();
    const trees = before.milestones.get("trees");
    const [pear, plum, quince, apple] = ["pear", "plum", "quince", "apple"].map((key) => trees.slices.get(key));
    await unfold(page, trees.id);
    expect(await shownSlices(page, trees.id)).toEqual([pear, plum, quince, apple]);
    await expect(sliceHead(page, apple)).toHaveAttribute("aria-expanded", "false");
    await mouseDrag(page, sliceHead(page, apple), row(page, pear), {
      hold: async () => {
        await expect(page.locator(".project-drag-ghost")).toHaveCount(1);
        await expect(row(page, pear)).toHaveClass(/project-drop-before/);
      },
    });
    // The new order shows before the relay answers.
    await expect.poll(() => shownSlices(page, trees.id), { timeout: 2_000 }).toEqual([apple, pear, plum, quince]);
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].path).toBe(`/api/projects/${before.id}/milestones/${trees.id}/slices/order`);
    expect(sent[0].body).toEqual({ version: trees.version, order: [apple, pear, plum, quince] });
    await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
    await expect(page.locator(".project-drop-before, .project-drop-after")).toHaveCount(0);
    // The click that ends the drag unfolds nothing.
    await expect(sliceHead(page, apple)).toHaveAttribute("aria-expanded", "false");
    await expect.poll(async () => (await orchard()).milestones.get("trees").order).toEqual([apple, pear, plum, quince]);
    await openPage(page);
    await unfold(page, trees.id);
    expect(await shownSlices(page, trees.id)).toEqual([apple, pear, plum, quince]);
  });

  test("2. a 3 px move is a click that folds; 6 px starts a drag", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    const { milestones } = await orchard();
    const trees = milestones.get("trees");
    const apple = trees.slices.get("apple");
    await unfold(page, trees.id);
    const head = sliceHead(page, apple);
    const expanded = await head.getAttribute("aria-expanded");
    const start = await centre(head);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x, start.y + 3, { steps: 3 });
    await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
    await page.mouse.up();
    await expect(head).toHaveAttribute("aria-expanded", expanded === "true" ? "false" : "true");
    await head.click();
    await expect(head).toHaveAttribute("aria-expanded", expanded);
    const again = await centre(head);
    await page.mouse.move(again.x, again.y);
    await page.mouse.down();
    await page.mouse.move(again.x, again.y + 6, { steps: 3 });
    await expect(page.locator(".project-drag-ghost")).toHaveCount(1);
    await expect(row(page, apple)).toHaveClass(/project-drag-source/);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
    await expect(head).toHaveAttribute("aria-expanded", expanded);
    expect(sent).toEqual([]);
  });

  test("3. a slice stays in its milestone: another list, outside the column and Esc send nothing", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    const { milestones } = await orchard();
    const trees = milestones.get("trees");
    const beds = milestones.get("beds");
    await unfold(page, trees.id);
    await unfold(page, beds.id);
    const order = await shownSlices(page, trees.id);
    const moving = order[order.length - 1];
    // Over another milestone's list.
    await mouseDrag(page, sliceHead(page, moving), row(page, beds.slices.get("leek")), {
      hold: async () => { await expect(row(page, beds.slices.get("leek"))).not.toHaveClass(/project-drop-(before|after)/); },
    });
    // Outside the page's column.
    const column = await page.locator(".project-page").boundingBox();
    const start = await centre(sliceHead(page, moving));
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x, start.y + 8, { steps: 3 });
    await page.mouse.move(Math.max(2, column.x - 40), start.y, { steps: 6 });
    await page.mouse.move(column.x + column.width + 40 < DESKTOP.viewport.width ? column.x + column.width + 40 : 2, 4, { steps: 6 });
    await page.mouse.up();
    // Esc while dragging.
    await mouseDrag(page, sliceHead(page, moving), row(page, order[0]), {
      release: false,
      hold: async () => {
        await expect(row(page, order[0])).toHaveClass(/project-drop-before/);
        await page.keyboard.press("Escape");
        await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
        await expect(page.locator(".project-drop-before, .project-drop-after")).toHaveCount(0);
      },
    });
    await page.mouse.up();
    await settled(page);
    expect(sent).toEqual([]);
    expect(await shownSlices(page, trees.id)).toEqual(order);
    expect((await orchard()).milestones.get("trees").order).toEqual(order);
  });

  test("4. a milestone drags under All, under Unfinished and under a page search (right next to its target, also past the hidden closed one); under Finished nothing moves", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    let project = await orchard();
    const [trees, fence, beds, hedges] = ["trees", "fence", "beds", "hedges"].map((key) => project.milestones.get(key).id);
    expect(project.order).toEqual([trees, fence, beds, hedges]);
    await expect(milestoneHead(page, fence)).not.toHaveAttribute("data-milestone-drag", /./);
    // All: Beds above Trees.
    await mouseDrag(page, milestoneHead(page, beds), milestoneHead(page, trees), {
      hold: async () => { await expect(page.locator(".project-page .project-drop-before")).toHaveCount(1); },
    });
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].path).toBe(`/api/projects/${project.id}/milestones/order`);
    expect(sent[0].body).toEqual({ version: project.version, order: [beds, trees, fence, hedges] });
    await expect.poll(async () => (await orchard()).order).toEqual([beds, trees, fence, hedges]);
    // Unfinished: the closed Fence is hidden; Hedges lands right before Trees, past it.
    project = await orchard();
    await pageMode(page, "unfinished");
    await closeFilter(page);
    await expect(fold(page, fence)).toHaveCount(0);
    await mouseDrag(page, milestoneHead(page, hedges), milestoneHead(page, trees));
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1].body).toEqual({ version: project.version, order: [beds, hedges, trees, fence] });
    await expect.poll(async () => (await orchard()).order).toEqual([beds, hedges, trees, fence]);
    // Finished: no head drags.
    await pageMode(page, "finished");
    await closeFilter(page);
    await expect(page.locator('.project-page summary.project-milestone-head[data-milestone-drag="on"]')).toHaveCount(0);
    const shownFinished = await shownMilestones(page);
    if (shownFinished.length) await mouseDrag(page, milestoneHead(page, shownFinished[0]), null);
    await pageMode(page, "all");
    await closeFilter(page);
    // A page search ("ee": Trees by its title, Beds by its leeks; Hedges and
    // the closed Fence left out): Trees lands right before Beds; Hedges and
    // the closed Fence keep their order.
    await pageSearch(page, "ee");
    await closeFilter(page);
    expect(await shownMilestones(page)).toEqual([beds, trees]);
    await expect(milestoneHead(page, trees)).toHaveAttribute("data-milestone-drag", "on");
    await page.screenshot({ path: test.info().outputPath("milestone-search-before.png") });
    await mouseDrag(page, milestoneHead(page, trees), milestoneHead(page, beds));
    await expect.poll(() => sent.length).toBe(3);
    expect(sent[2].body.order).toEqual([trees, beds, hedges, fence]);
    await expect.poll(async () => (await orchard()).order).toEqual([trees, beds, hedges, fence]);
    await page.screenshot({ path: test.info().outputPath("milestone-search-after.png") });
    await pageSearch(page, "");
    await closeFilter(page);
    await settled(page);
    expect(sent.length).toBe(3);
    expect(await shownMilestones(page)).toEqual([trees, beds, hedges, fence]);
  });

  // A slice dropped on a filtered list: right before or after its target,
  // the slices left out (pear and apple: "u" finds plum and quince) in their order.
  function expectNextTo(order, before, dragged, target, edge) {
    expect(order.length).toBe(before.length);
    expect(order.indexOf(dragged) - order.indexOf(target)).toBe(edge === "before" ? -1 : 1);
    const rest = (list) => list.filter((id) => id !== dragged);
    expect(rest(order)).toEqual(rest(before));
  }

  test("5. a filtered list still drags: its funnel and the page search; the slice lands next to its target, the others keep their order", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    const { milestones } = await orchard();
    const trees = milestones.get("trees");
    await unfold(page, trees.id);
    const order = await shownSlices(page, trees.id);
    const [plum, quince] = ["plum", "quince"].map((key) => trees.slices.get(key));
    // The milestone's funnel: a search for "u".
    await milestoneTools(page, trees.id).locator('[data-page-action="milestone-filter"]').first().click();
    await page.locator(".project-filter-search:visible").fill("u");
    await closeFilter(page);
    await expect(list(page, trees.id)).toHaveAttribute("data-slice-drag", "on");
    const shown = await shownSlices(page, trees.id);
    expect(new Set(shown)).toEqual(new Set([plum, quince]));
    const [first, second] = shown;
    await mouseDrag(page, sliceHead(page, second), row(page, first));
    await expect.poll(() => sent.length).toBe(1);
    expectNextTo(sent[0].body.order, order, second, first, "before");
    await expect.poll(() => shownSlices(page, trees.id)).toEqual([second, first]);
    await page.screenshot({ path: test.info().outputPath("slice-funnel-after.png") });
    await milestoneTools(page, trees.id).locator('[data-page-action="milestone-filter"]').first().click();
    await page.locator(".project-filter-search:visible").fill("");
    await closeFilter(page);
    const afterFunnel = await shownSlices(page, trees.id);
    expect(afterFunnel).toEqual(sent[0].body.order);
    // The page search: the first one shown goes after the last one shown.
    await pageSearch(page, "u");
    await closeFilter(page);
    await expect(list(page, trees.id)).toHaveAttribute("data-slice-drag", "on");
    const found = await shownSlices(page, trees.id);
    await mouseDrag(page, sliceHead(page, found[0]), row(page, found[found.length - 1]), { edge: "after" });
    await expect.poll(() => sent.length).toBe(2);
    expectNextTo(sent[1].body.order, afterFunnel, found[0], found[found.length - 1], "after");
    await pageSearch(page, "");
    await closeFilter(page);
    await settled(page);
    expect(await shownSlices(page, trees.id)).toEqual(sent[1].body.order);
    expect((await orchard()).milestones.get("trees").order).toEqual(sent[1].body.order);
    await expect(toast(page)).not.toContainText("Clear the filter");
  });

  test("6. a closed milestone does not drag and still folds; a read-only page has no drag", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    const { milestones } = await orchard();
    const fence = milestones.get("fence");
    const trees = milestones.get("trees");
    await expect(milestoneHead(page, fence.id)).not.toHaveAttribute("data-milestone-drag", /./);
    await expect(page.locator(`.project-page ol.project-slices[data-milestone-id="${fence.id}"][data-slice-drag]`)).toHaveCount(0);
    const wasOpen = await isOpen(page, fence.id);
    await mouseDrag(page, milestoneHead(page, fence.id), milestoneHead(page, trees.id));
    await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
    await milestoneHead(page, fence.id).click();
    await expect.poll(() => isOpen(page, fence.id)).toBe(!wasOpen);
    await unfold(page, fence.id);
    const gate = fence.slices.get("gate");
    const posts = fence.slices.get("posts");
    await mouseDrag(page, sliceHead(page, posts), row(page, gate));
    await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
    // A draft's page is read-only: nothing on it drags.
    const shed = await openPage(page, "Shed");
    await expect(shed.locator("[data-slice-drag], [data-milestone-drag]")).toHaveCount(0);
    const heads = shed.locator(".project-slice-head");
    await expect(heads).toHaveCount(2);
    await mouseDrag(page, heads.nth(1), heads.nth(0));
    await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
    await settled(page);
    expect(sent).toEqual([]);
  });

  test("7. only the heads drag: the ⋮, the funnel and the strip beside a head start nothing", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    const { milestones } = await orchard();
    const trees = milestones.get("trees");
    const beds = milestones.get("beds");
    await unfold(page, trees.id);
    const order = await shownSlices(page, trees.id);
    const starts = [
      row(page, order[1]).locator('[data-page-action="slice-menu"]').first(),
      milestoneTools(page, trees.id).locator('[data-page-action="milestone-menu"]').first(),
      milestoneTools(page, trees.id).locator('[data-page-action="milestone-filter"]').first(),
      milestoneTools(page, trees.id).first(),
    ];
    for (const start of starts) {
      await expect(start).toBeAttached();
      await mouseDrag(page, start, milestoneHead(page, beds.id), {
        hold: async () => { await expect(page.locator(".project-drag-ghost")).toHaveCount(0); },
      });
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
    }
    await settled(page);
    expect(sent).toEqual([]);
    expect(await shownSlices(page, trees.id)).toEqual(order);
  });

  test("8. touch: a long press lifts the row and a move drags it, also on a list its funnel or the page search filters; a short swipe scrolls", async ({ browser }) => {
    const context = await browser.newContext({ ...devices["Pixel 7"], ...NO_WORKER });
    try {
      const page = await context.newPage();
      const sent = watchOrders(page);
      await openPage(page);
      const cdp = await context.newCDPSession(page);
      const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: Math.round(x), y: Math.round(y) }] });
      const { milestones } = await orchard();
      const trees = milestones.get("trees");
      await unfold(page, trees.id);
      const order = await shownSlices(page, trees.id);
      // A long press, then a move: the last slice goes first.
      const last = order[order.length - 1];
      const start = await centre(sliceHead(page, last));
      await touch("touchStart", start.x, start.y);
      await page.waitForTimeout(700);
      await expect(row(page, last)).toHaveClass(/project-drag-lifted/);
      const target = await row(page, order[0]).boundingBox();
      for (let step = 1; step <= 10; step += 1) {
        await touch("touchMove", start.x, start.y + ((target.y + 3 - start.y) * step) / 10);
      }
      await expect(row(page, order[0])).toHaveClass(/project-drop-before/);
      await touch("touchEnd", 0, 0);
      await expect.poll(() => sent.length).toBe(1);
      expect(sent[0].body.order).toEqual([last, ...order.slice(0, -1)]);
      // A long press and a move on a filtered list: the slice lands next to its target.
      const touchDrag = async (from, to) => {
        const at = await centre(sliceHead(page, from));
        await touch("touchStart", at.x, at.y);
        await page.waitForTimeout(700);
        await expect(row(page, from)).toHaveClass(/project-drag-lifted/);
        const box = await row(page, to).boundingBox();
        for (let step = 1; step <= 10; step += 1) await touch("touchMove", at.x, at.y + ((box.y + 3 - at.y) * step) / 10);
        await expect(row(page, to)).toHaveClass(/project-drop-before/);
        await touch("touchEnd", 0, 0);
      };
      // The milestone's funnel ("u": plum and quince shown).
      await milestoneTools(page, trees.id).locator('[data-page-action="milestone-filter"]').first().click();
      await page.locator(".project-filter-search:visible").fill("u");
      await closeFilter(page);
      let before = sent[0].body.order;
      let found = await shownSlices(page, trees.id);
      expect(found.length).toBe(2);
      await touchDrag(found[1], found[0]);
      await expect.poll(() => sent.length).toBe(2);
      expectNextTo(sent[1].body.order, before, found[1], found[0], "before");
      await page.screenshot({ path: test.info().outputPath("phone-slice-funnel-after.png") });
      await milestoneTools(page, trees.id).locator('[data-page-action="milestone-filter"]').first().click();
      await page.locator(".project-filter-search:visible").fill("");
      await closeFilter(page);
      // The page search.
      await pageSearch(page, "u");
      await closeFilter(page);
      before = sent[1].body.order;
      found = await shownSlices(page, trees.id);
      await touchDrag(found[1], found[0]);
      await expect.poll(() => sent.length).toBe(3);
      expectNextTo(sent[2].body.order, before, found[1], found[0], "before");
      await pageSearch(page, "");
      await closeFilter(page);
      // A short swipe scrolls the transcript.
      await page.locator("#messages").evaluate((node) => { node.scrollTop = 0; });
      const swipe = await centre(sliceHead(page, (await shownSlices(page, trees.id))[0]));
      await page.locator("#messages").evaluate((node) => { node.scrollTop = 0; });
      await touch("touchStart", swipe.x, swipe.y + 200);
      for (let step = 1; step <= 6; step += 1) await touch("touchMove", swipe.x, swipe.y + 200 - step * 30);
      await touch("touchEnd", 0, 0);
      await expect.poll(() => page.locator("#messages").evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
      await settled(page);
      expect(sent.length).toBe(3);
    } finally {
      await context.close();
    }
  });

  test("9. a long list scrolls while the row is held near the bottom edge, and the line follows", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    const sent = watchOrders(page);
    await openPage(page);
    const { milestones } = await orchard();
    const hedges = milestones.get("hedges");
    await unfold(page, hedges.id);
    const order = await shownSlices(page, hedges.id);
    await row(page, order[0]).scrollIntoViewIfNeeded();
    const messages = page.locator("#messages");
    const box = await messages.boundingBox();
    const top = await messages.evaluate((node) => node.scrollTop);
    const start = await centre(sliceHead(page, order[0]));
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x, start.y + 8, { steps: 3 });
    await page.mouse.move(start.x, box.y + box.height - 8, { steps: 10 });
    const marked = () => page.locator(".project-page .project-drop-before, .project-page .project-drop-after").evaluateAll((nodes) => nodes.map((node) => node.dataset.sliceId || ""));
    const first = await marked();
    await expect.poll(() => messages.evaluate((node) => node.scrollTop), { timeout: 5_000 }).toBeGreaterThan(top + 100);
    await expect.poll(marked, { timeout: 5_000 }).not.toEqual(first);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await settled(page);
    expect(sent).toEqual([]);
  });

  test("10. a change that comes in during a drag waits; the page repaints after the drop", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    const before = await orchard();
    const trees = before.milestones.get("trees");
    const beds = before.milestones.get("beds");
    await unfold(page, trees.id);
    await unfold(page, beds.id);
    const order = await shownSlices(page, trees.id);
    const bedsOrder = await shownSlices(page, beds.id);
    const moving = order[order.length - 1];
    await mouseDrag(page, sliceHead(page, moving), row(page, order[0]), {
      hold: async () => {
        // A mark on the rows under the pointer: a repaint would replace them.
        await page.evaluate(() => { for (const node of document.querySelectorAll(".project-page li.project-slice")) node.dataset.e2eHeld = "1"; });
        // The page has the change once its reload answers with it and that answer is read.
        const pagePath = `/api/projects/${encodeURIComponent(before.id)}`;
        const reloaded = page.waitForResponse(async (response) => {
          if (response.request().method() !== "GET" || new URL(response.url()).pathname !== pagePath) return false;
          const answer = await response.json().catch(() => null);
          const shown = (answer?.milestones || []).find((milestone) => milestone.id === beds.id)?.slices?.map((slice) => slice.id);
          return JSON.stringify(shown) === JSON.stringify([...bedsOrder].reverse());
        });
        await changeSliceOrder(beds, [...bedsOrder].reverse());
        await reloaded;
        await settled(page);
        expect(await shownSlices(page, beds.id)).toEqual(bedsOrder);
        await expect(row(page, moving)).toHaveAttribute("data-e2e-held", "1");
        await expect(page.locator(".project-drag-ghost")).toHaveCount(1);
      },
    });
    await expect.poll(() => sent.length).toBe(1);
    await expect.poll(() => shownSlices(page, beds.id)).toEqual([...bedsOrder].reverse());
    await expect.poll(() => shownSlices(page, trees.id)).toEqual([moving, ...order.slice(0, -1)]);
    await expect(page.locator('.project-page li.project-slice[data-e2e-held="1"]')).toHaveCount(0);
  });

  test("11. an order changed meanwhile: the drop is refused and the page shows the relay's order", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    const before = await orchard();
    const trees = before.milestones.get("trees");
    await unfold(page, trees.id);
    const order = await shownSlices(page, trees.id);
    const theirs = [...order].reverse();
    const answered = page.waitForResponse((response) => response.request().method() === "POST" && /\/slices\/order$/.test(new URL(response.url()).pathname));
    await mouseDrag(page, sliceHead(page, order[order.length - 1]), row(page, order[0]), {
      hold: async () => { await changeSliceOrder(trees, theirs); },
    });
    const response = await answered;
    expect(response.status()).toBe(409);
    expect(sent.length).toBe(1);
    expect(sent[0].body.version).toBe(trees.version);
    await expect(toast(page)).toContainText(tEn("project.notice.milestoneChanged"));
    await expect.poll(() => shownSlices(page, trees.id)).toEqual(theirs);
    expect((await orchard()).milestones.get("trees").order).toEqual(theirs);
  });

  test("12. two mouse drags in a row on the same head both land; outside a drag a slice's key still selects", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    const before = await orchard();
    const trees = before.milestones.get("trees");
    await unfold(page, trees.id);
    const order = await shownSlices(page, trees.id);
    // The last slice whose head folds nothing: its key is plain text in the head.
    const moving = await list(page, trees.id).evaluate((node) => [...node.querySelectorAll(":scope > li.project-slice")]
      .filter((item) => item.querySelector(".project-slice-head")?.tagName === "DIV").at(-1)?.dataset.sliceId || "");
    expect(moving, "a slice with a plain head").not.toBe("");
    expect(order.indexOf(moving), "it is not the first slice").toBeGreaterThan(0);
    const rest = order.filter((id) => id !== moving);
    const key = () => row(page, moving).locator(".project-slice-key").first();
    const keyText = String(await key().textContent()).trim();
    const selected = () => page.evaluate(() => String(window.getSelection?.() || ""));
    // First drag, pressed on the key's own selected text: it goes first.
    await key().dblclick();
    expect(await selected()).toContain(keyText);
    const first = [moving, ...rest];
    await mouseDrag(page, key(), row(page, order[0]));
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].body).toEqual({ version: trees.version, order: first });
    await expect.poll(async () => (await orchard()).milestones.get("trees").order).toEqual(first);
    await expect.poll(() => shownSlices(page, trees.id)).toEqual(first);
    expect(await selected()).toBe("");
    // Second drag on the same key, selected again: to the end.
    const now = (await orchard()).milestones.get("trees");
    await key().dblclick();
    expect(await selected()).toContain(keyText);
    const second = [...rest, moving];
    await mouseDrag(page, key(), row(page, rest[rest.length - 1]), { edge: "after" });
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1].body).toEqual({ version: now.version, order: second });
    await expect.poll(async () => (await orchard()).milestones.get("trees").order).toEqual(second);
    await expect.poll(() => shownSlices(page, trees.id)).toEqual(second);
    // No drag now: the key selects again.
    await page.evaluate(() => window.getSelection?.()?.removeAllRanges());
    await key().dblclick();
    expect(await selected()).toContain(keyText);
  });

  test("13. a second drag pressed while the first drop's reload is on its way still moves its slice", async ({ page }) => {
    const sent = watchOrders(page);
    await openPage(page);
    const before = await orchard();
    const trees = before.milestones.get("trees");
    await unfold(page, trees.id);
    const order = await shownSlices(page, trees.id);
    // The page's reloads wait at a gate until the second press is down.
    const held = [];
    let open = () => {};
    const gate = new Promise((resolve) => { open = resolve; });
    const pagePath = `/api/projects/${encodeURIComponent(before.id)}`;
    await page.route((url) => url.pathname === pagePath, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      held.push(route.request().url());
      await gate;
      await route.continue();
    });
    // Drop 1: the last slice goes first.
    const first = [order[order.length - 1], ...order.slice(0, -1)];
    await mouseDrag(page, sliceHead(page, first[0]), row(page, order[0]));
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].body).toEqual({ version: trees.version, order: first });
    await expect.poll(async () => (await orchard()).milestones.get("trees").order).toEqual(first);
    await expect.poll(() => held.length, { message: "the reload after drop 1 waits at the gate" }).toBeGreaterThanOrEqual(1);
    expect(await shownSlices(page, trees.id)).toEqual(first);
    const middle = (await orchard()).milestones.get("trees");
    // Drop 2, pressed before the reload lands: the second slice goes last.
    const moving = first[1];
    const second = [first[0], ...first.slice(2), moving];
    const start = await centre(sliceHead(page, moving));
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await row(page, moving).evaluate((node) => { node.dataset.e2ePressed = "1"; });
    open();
    // The reload drew the pressed row anew.
    await expect(page.locator(".project-page [data-e2e-pressed]")).toHaveCount(0);
    await expect(row(page, moving)).toHaveCount(1);
    expect(await shownSlices(page, trees.id)).toEqual(first);
    await page.mouse.move(start.x, start.y + 8, { steps: 3 });
    const target = await row(page, first[first.length - 1]).boundingBox();
    expect(target, "the drop target is on screen").not.toBeNull();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height - 3, { steps: 10 });
    await page.mouse.up();
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1].body).toEqual({ version: middle.version, order: second });
    await expect.poll(async () => (await orchard()).milestones.get("trees").order).toEqual(second);
    await expect.poll(() => shownSlices(page, trees.id)).toEqual(second);
    await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
  });

  test("14. touch: a second long press while the first drop's reload is on its way keeps its row, lifts it and drags it", async ({ browser }) => {
    const context = await browser.newContext({ ...devices["Pixel 7"], ...NO_WORKER });
    try {
      const page = await context.newPage();
      const sent = watchOrders(page);
      await openPage(page);
      const cdp = await context.newCDPSession(page);
      const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: Math.round(x), y: Math.round(y) }] });
      const nextFrames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const before = await orchard();
      const trees = before.milestones.get("trees");
      await unfold(page, trees.id);
      const order = await shownSlices(page, trees.id);
      // The page's reloads wait at a gate until the second press is down.
      const held = [];
      let open = () => {};
      const gate = new Promise((resolve) => { open = resolve; });
      const pagePath = `/api/projects/${encodeURIComponent(before.id)}`;
      await page.route((url) => url.pathname === pagePath, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        held.push(route.request().url());
        await gate;
        await route.continue();
      });
      // Drop 1 by touch: the last slice goes first.
      const first = [order[order.length - 1], ...order.slice(0, -1)];
      const start = await centre(sliceHead(page, first[0]));
      await touch("touchStart", start.x, start.y);
      await page.waitForTimeout(700);
      await expect(row(page, first[0])).toHaveClass(/project-drag-lifted/);
      const top = await row(page, order[0]).boundingBox();
      for (let step = 1; step <= 10; step += 1) await touch("touchMove", start.x, start.y + ((top.y + 3 - start.y) * step) / 10);
      await touch("touchEnd", 0, 0);
      await expect.poll(() => sent.length).toBe(1);
      expect(sent[0].body).toEqual({ version: trees.version, order: first });
      await expect.poll(async () => (await orchard()).milestones.get("trees").order).toEqual(first);
      await expect.poll(() => held.length, { message: "the reload after drop 1 waits at the gate" }).toBeGreaterThanOrEqual(1);
      expect(await shownSlices(page, trees.id)).toEqual(first);
      const middle = (await orchard()).milestones.get("trees");
      // Drop 2, pressed before the reload lands: the second slice goes last.
      const moving = first[1];
      const second = [first[0], ...first.slice(2), moving];
      const pressed = await centre(sliceHead(page, moving));
      await touch("touchStart", pressed.x, pressed.y);
      await row(page, moving).evaluate((node) => { node.dataset.e2ePressed = "1"; });
      const reloaded = page.waitForResponse((response) => response.request().method() === "GET" && new URL(response.url()).pathname === pagePath);
      open();
      await reloaded;
      await nextFrames();
      // The page holds from the press: the pressed row is still the one shown, not yet lifted.
      await expect(page.locator(".project-page [data-e2e-pressed]")).toHaveCount(1);
      await expect(page.locator(".project-drag-lifted")).toHaveCount(0);
      await page.waitForTimeout(700);
      await expect(row(page, moving)).toHaveClass(/project-drag-lifted/);
      await expect(page.locator(".project-page [data-e2e-pressed]")).toHaveCount(1);
      const messages = page.locator("#messages");
      const scrolled = await messages.evaluate((node) => node.scrollTop);
      const target = await row(page, first[first.length - 1]).boundingBox();
      expect(target, "the drop target is on screen").not.toBeNull();
      const endY = target.y + target.height - 3;
      for (let step = 1; step <= 10; step += 1) await touch("touchMove", pressed.x, pressed.y + ((endY - pressed.y) * step) / 10);
      await expect(row(page, first[first.length - 1])).toHaveClass(/project-drop-after/);
      await expect(page.locator(".project-drag-ghost")).toHaveCount(1);
      expect(await messages.evaluate((node) => node.scrollTop), "the finger dragged, the page did not pan").toBe(scrolled);
      await touch("touchEnd", 0, 0);
      await expect.poll(() => sent.length).toBe(2);
      expect(sent[1].body).toEqual({ version: middle.version, order: second });
      await expect.poll(async () => (await orchard()).milestones.get("trees").order).toEqual(second);
      await expect.poll(() => shownSlices(page, trees.id)).toEqual(second);
      await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
      await expect(page.locator(".project-page [data-e2e-pressed]")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // ─── Release groups (the Vineyard project) ───

  async function vineyard() {
    const { payload } = await api("/api/projects");
    const found = [];
    const walk = (value) => {
      if (!value || typeof value !== "object") return;
      if (value.name === "Vineyard" && typeof value.id === "string") found.push(value.id);
      for (const item of Object.values(value)) walk(item);
    };
    walk(payload);
    expect(found.length, "Vineyard is in the relay's list").toBeGreaterThan(0);
    const read = await api(`/api/projects/${encodeURIComponent(found[0])}`);
    expect(read.status, JSON.stringify(read.payload)).toBe(200);
    const groups = new Map((read.payload.releaseGroups || []).map((group) => [group.key, { id: group.id, version: group.version }]));
    return { id: found[0], groups, order: (read.payload.releaseGroups || []).map((group) => group.id) };
  }
  // The groups in the relay's order put back as seeded, whatever a test before left.
  async function seededGroupOrder() {
    let after = "";
    for (const key of ["1.0.0", "1.1.0", "1.2.0"]) {
      const { id, groups } = await vineyard();
      const group = groups.get(key);
      const sent = await api(`/api/projects/${encodeURIComponent(id)}/releases/${encodeURIComponent(group.id)}`, { method: "PATCH", body: { after, version: group.version } });
      expect(sent.status, JSON.stringify(sent.payload)).toBe(200);
      after = group.id;
    }
    return vineyard();
  }
  function watchReleaseMoves(page) {
    const sent = [];
    page.on("request", (request) => {
      if (request.method() !== "PATCH") return;
      const { pathname } = new URL(request.url());
      if (/\/releases\/[^/]+$/.test(pathname)) sent.push({ path: pathname, body: request.postDataJSON() });
    });
    return sent;
  }
  const groupRow = (page, id) => page.locator(`.project-page li.project-release[data-release-id="${id}"]`);
  const groupHead = (page, id) => groupRow(page, id).locator("summary.project-release-head").first();
  const shownGroups = (page) => page.locator(".project-page ul.project-release-list > li.project-release[data-release-id]").evaluateAll((nodes) => nodes.map((node) => node.dataset.releaseId));
  const foldOpen = (page, foldId) => page.locator(`.project-page details[data-fold-id="${foldId}"]`).evaluate((node) => node.open);

  test("15. a mouse drag moves a release group: after the one above its place, with its version; a folded group and its Single slices stay folded; a reload keeps order and folds", async ({ page }) => {
    const before = await seededGroupOrder();
    const [planting, cellar, labels] = ["1.0.0", "1.1.0", "1.2.0"].map((key) => before.groups.get(key));
    const sent = watchReleaseMoves(page);
    const orders = watchOrders(page);
    await openPage(page, "Vineyard");
    expect(await shownGroups(page)).toEqual([planting.id, cellar.id, labels.id]);
    await expect(groupHead(page, cellar.id)).toHaveAttribute("data-release-drag", "on");
    // Cellar's Single slices folded, then Cellar itself.
    const singles = `singles:${cellar.id}`;
    await page.locator(`.project-page details[data-fold-id="${singles}"] > summary`).click();
    await expect.poll(() => foldOpen(page, singles)).toBe(false);
    await groupHead(page, cellar.id).click();
    await expect.poll(() => foldOpen(page, cellar.id)).toBe(false);
    // Cellar (folded) above Planting: the line, the ghost, then the drop.
    await mouseDrag(page, groupHead(page, cellar.id), groupRow(page, planting.id), {
      hold: async () => {
        await expect(groupRow(page, planting.id)).toHaveClass(/project-drop-before/);
        await expect(page.locator(".project-drag-ghost")).toHaveCount(1);
        await expect(groupRow(page, cellar.id)).toHaveClass(/project-drag-source/);
        expect(await foldOpen(page, cellar.id), "folded while it is held").toBe(false);
      },
    });
    await expect.poll(() => shownGroups(page)).toEqual([cellar.id, planting.id, labels.id]);
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toEqual({ path: `/api/projects/${before.id}/releases/${cellar.id}`, body: { after: "", version: cellar.version } });
    await expect.poll(async () => (await vineyard()).order).toEqual([cellar.id, planting.id, labels.id]);
    await settled(page);
    await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
    expect(await foldOpen(page, cellar.id), "the drop did not unfold it").toBe(false);
    expect(await foldOpen(page, planting.id)).toBe(true);
    await expect(toast(page)).toBeHidden();
    // Planting (unfolded, its milestone inside) under Labels: last, after Labels.
    const middle = await vineyard();
    await mouseDrag(page, groupHead(page, planting.id), groupRow(page, labels.id), {
      edge: "after",
      hold: async () => { await expect(groupRow(page, labels.id)).toHaveClass(/project-drop-after/); },
    });
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]).toEqual({ path: `/api/projects/${before.id}/releases/${planting.id}`, body: { after: labels.id, version: middle.groups.get("1.0.0").version } });
    await expect.poll(() => shownGroups(page)).toEqual([cellar.id, labels.id, planting.id]);
    await expect.poll(async () => (await vineyard()).order).toEqual([cellar.id, labels.id, planting.id]);
    // A 3 px move on a head is a click: it folds, nothing goes out.
    const head = await centre(groupHead(page, labels.id));
    await page.mouse.move(head.x, head.y);
    await page.mouse.down();
    await page.mouse.move(head.x, head.y + 3);
    await page.mouse.up();
    await expect.poll(() => foldOpen(page, labels.id)).toBe(false);
    await settled(page);
    expect(sent.length).toBe(2);
    expect(orders, "no slice or milestone order went out").toEqual([]);
    // A reload: the order and every fold as left.
    await openPage(page, "Vineyard");
    expect(await shownGroups(page)).toEqual([cellar.id, labels.id, planting.id]);
    expect(await foldOpen(page, cellar.id)).toBe(false);
    expect(await foldOpen(page, labels.id)).toBe(false);
    expect(await foldOpen(page, planting.id)).toBe(true);
    await groupHead(page, cellar.id).click();
    await expect.poll(() => foldOpen(page, cellar.id)).toBe(true);
    expect(await foldOpen(page, singles), "its Single slices are still folded").toBe(false);
  });

  test("16. touch: a long press lifts a release group and a move drags it; a folded group stays folded", async ({ browser }) => {
    const before = await seededGroupOrder();
    const [planting, cellar, labels] = ["1.0.0", "1.1.0", "1.2.0"].map((key) => before.groups.get(key));
    const context = await browser.newContext({ ...devices["Pixel 7"], ...NO_WORKER });
    try {
      const page = await context.newPage();
      const sent = watchReleaseMoves(page);
      await openPage(page, "Vineyard");
      const cdp = await context.newCDPSession(page);
      const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: Math.round(x), y: Math.round(y) }] });
      expect(await shownGroups(page)).toEqual([planting.id, cellar.id, labels.id]);
      // Labels folded by a tap, then held and dragged above Planting.
      await groupHead(page, labels.id).tap();
      await expect.poll(() => foldOpen(page, labels.id)).toBe(false);
      const start = await centre(groupHead(page, labels.id));
      await touch("touchStart", start.x, start.y);
      await page.waitForTimeout(700);
      await expect(groupRow(page, labels.id)).toHaveClass(/project-drag-lifted/);
      const target = await groupRow(page, planting.id).boundingBox();
      expect(target, "the drop target is on screen").not.toBeNull();
      for (let step = 1; step <= 10; step += 1) await touch("touchMove", start.x, start.y + ((target.y + 3 - start.y) * step) / 10);
      await expect(groupRow(page, planting.id)).toHaveClass(/project-drop-before/);
      await expect(page.locator(".project-drag-ghost")).toHaveCount(1);
      await touch("touchEnd", 0, 0);
      await expect.poll(() => sent.length).toBe(1);
      expect(sent[0]).toEqual({ path: `/api/projects/${before.id}/releases/${labels.id}`, body: { after: "", version: labels.version } });
      await expect.poll(() => shownGroups(page)).toEqual([labels.id, planting.id, cellar.id]);
      await expect.poll(async () => (await vineyard()).order).toEqual([labels.id, planting.id, cellar.id]);
      await settled(page);
      await expect(page.locator(".project-drag-ghost")).toHaveCount(0);
      expect(await foldOpen(page, labels.id), "the drop did not unfold it").toBe(false);
      // A short swipe on a head (no long press) drags nothing.
      const swipe = await centre(groupHead(page, cellar.id));
      await touch("touchStart", swipe.x, swipe.y);
      for (let step = 1; step <= 5; step += 1) await touch("touchMove", swipe.x, swipe.y - step * 12);
      await touch("touchEnd", 0, 0);
      await settled(page);
      expect(sent.length).toBe(1);
    } finally {
      await context.close();
    }
  });

  test("17. three moves of release groups made in a row queue: each goes with the version the one before answered, all land in order and nothing is said", async ({ page }) => {
    const before = await seededGroupOrder();
    const [planting, cellar, labels] = ["1.0.0", "1.1.0", "1.2.0"].map((key) => before.groups.get(key));
    const sent = watchReleaseMoves(page);
    const answers = [];
    page.on("response", (response) => {
      if (response.request().method() === "PATCH" && /\/releases\/[^/]+$/.test(new URL(response.url()).pathname)) answers.push(response.status());
    });
    // The relay's answers wait until all three moves are made.
    let letGo = () => {};
    const held = new Promise((resolve) => { letGo = resolve; });
    await page.route(/\/api\/projects\/[^/]+\/releases\/[^/?]+$/, async (route) => {
      if (route.request().method() === "PATCH") await held;
      await route.continue();
    });
    try {
      await openPage(page, "Vineyard");
      expect(await shownGroups(page)).toEqual([planting.id, cellar.id, labels.id]);
      const moveUp = async (id) => {
        await groupRow(page, id).locator('[data-page-action="release-menu"]').click();
        await page.locator("body > .context-menu button", { hasText: tEn("common.action.moveUp") }).click();
      };
      await moveUp(labels.id);
      await expect.poll(() => shownGroups(page)).toEqual([planting.id, labels.id, cellar.id]);
      await moveUp(labels.id);
      await expect.poll(() => shownGroups(page)).toEqual([labels.id, planting.id, cellar.id]);
      await moveUp(cellar.id);
      await expect.poll(() => shownGroups(page)).toEqual([labels.id, cellar.id, planting.id]);
      expect(sent.length, "one on its way, two wait").toBe(1);
      letGo();
      await expect.poll(() => answers.length).toBe(3);
      expect(answers).toEqual([200, 200, 200]);
      expect(sent).toEqual([
        { path: `/api/projects/${before.id}/releases/${labels.id}`, body: { after: planting.id, version: labels.version } },
        { path: `/api/projects/${before.id}/releases/${labels.id}`, body: { after: "", version: labels.version + 1 } },
        { path: `/api/projects/${before.id}/releases/${cellar.id}`, body: { after: labels.id, version: cellar.version } },
      ]);
      await expect.poll(async () => (await vineyard()).order).toEqual([labels.id, cellar.id, planting.id]);
      await settled(page);
      expect(await shownGroups(page)).toEqual([labels.id, cellar.id, planting.id]);
      await expect(toast(page)).toBeHidden();
    } finally {
      letGo();
    }
  });
  test("18. Release groups on Newest first: a mixed stored order shows by version, no head drags, the ⋮ has no Move up; Manual brings back the stored order and the drag", async ({ page }) => {
    const seededOrder = await seededGroupOrder();
    const [planting, cellar, labels] = ["1.0.0", "1.1.0", "1.2.0"].map((key) => seededOrder.groups.get(key));
    // Stored order mixed: 1.1.0, 1.0.0, 1.2.0.
    const moved = await api(`/api/projects/${encodeURIComponent(seededOrder.id)}/releases/${encodeURIComponent(cellar.id)}`, { method: "PATCH", body: { after: "", version: cellar.version } });
    expect(moved.status, JSON.stringify(moved.payload)).toBe(200);
    const sent = watchReleaseMoves(page);
    try {
      const set = await api("/api/settings/project-placement", { method: "POST", body: { releaseOrder: "newest" } });
      expect(set.status, JSON.stringify(set.payload)).toBe(200);
      expect(set.payload.releaseOrder).toBe("newest");
      await openPage(page, "Vineyard");
      await expect.poll(() => shownGroups(page)).toEqual([labels.id, cellar.id, planting.id]);
      await expect(page.locator(".project-page .project-releases-order-hint")).toContainText("newest first by version");
      for (const id of [planting.id, cellar.id, labels.id]) await expect(groupHead(page, id)).not.toHaveAttribute("data-release-drag", "on");
      await mouseDrag(page, groupHead(page, planting.id), groupRow(page, labels.id));
      await settled(page);
      expect(sent, "a drag sends nothing").toEqual([]);
      expect(await shownGroups(page)).toEqual([labels.id, cellar.id, planting.id]);
      await groupRow(page, cellar.id).locator('[data-page-action="release-menu"]').click();
      await expect(page.locator("body > .context-menu")).toBeVisible();
      await expect(page.locator("body > .context-menu button", { hasText: new RegExp(escapeRe(tEn("common.action.moveUp")) + "|" + escapeRe(tEn("common.action.moveDown"))) })).toHaveCount(0);
      // The ⋮ menu holds a history entry of its own (session-history.mjs): its
      // close pops it with history.go(-1) a moment later, and a navigation
      // started before that pop lands is aborted by it (net::ERR_ABORTED).
      const menuEntry = await page.evaluate(() => history.state?.oarOverlay ?? null);
      await page.keyboard.press("Escape");
      await expect(page.locator("body > .context-menu")).toHaveCount(0);
      if (menuEntry) await expect.poll(() => page.evaluate(() => history.state?.oarOverlay ?? null), { message: "the menu's history entry is popped" }).not.toBe(menuEntry);
      // Manual: the stored order (unchanged by the sort), and the drag is back.
      const manual = await api("/api/settings/project-placement", { method: "POST", body: { releaseOrder: "manual" } });
      expect(manual.status, JSON.stringify(manual.payload)).toBe(200);
      await openPage(page, "Vineyard");
      await expect.poll(() => shownGroups(page)).toEqual([cellar.id, planting.id, labels.id]);
      expect((await vineyard()).order).toEqual([cellar.id, planting.id, labels.id]);
      await expect(page.locator(".project-page .project-releases-order-hint")).toHaveCount(0);
      await expect(groupHead(page, planting.id)).toHaveAttribute("data-release-drag", "on");
    } finally {
      await api("/api/settings/project-placement", { method: "POST", body: { releaseOrder: "manual" } });
    }
  });
});

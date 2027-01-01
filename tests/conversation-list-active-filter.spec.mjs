import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { expect, test } from "@playwright/test";

import { resolveDatabaseFile } from "../server/services/database-file.mjs";
import { sleep, startRelayServer } from "./relay-server-harness.mjs";
import { attemptOf, completeTurn, respondAsWorker, settleFakeWorkers, startConversation } from "./helpers/fake-worker.mjs";
import { tEn } from "./i18n-en.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

/**
 * The sidebar's 🔥 toggle (active sessions only), against a relay of its own:
 *
 *  - off, every session shows; on (by keyboard), only the working one, the
 *    recently finished one and the one with a plan card waiting;
 *  - it combines with the title filter, and an empty result offers to turn
 *    it off;
 *  - a background task starting brings an old session in, live, and its end
 *    takes it out again;
 *  - the setting survives a reload, and a session ages out of the
 *    five-minute window by itself;
 *  - the window slider under the filter row narrows the window to a minute
 *    or widens it to a day, and is kept across a reload;
 *  - on a phone the toggle and the field share the row.
 *
 * No model runs: the spec plays the worker (it dequeues a turn, posts a plan
 * card and replies). The test relay runs no workers, so its /api/status
 * answer gains a ready worker for the sessions that run background work, as
 * in conversation-list-activity-colour.spec.mjs. Titles are invented.
 */

const MINUTE = 60 * 1000;

function createApi(getRelay) {
  return async function api(route, { method = "GET", body, headers = {} } = {}) {
    const relay = getRelay();
    const response = await fetch(`${relay.baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${relay.token}`, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, payload };
  };
}

test.describe.serial("the 🔥 active filter in the sidebar", () => {
  test.describe.configure({ timeout: 120_000 });

  let relay = null;
  const onRelay = { baseUrl: () => relay.baseUrl, token: () => relay.token };
  const api = createApi(() => relay);
  const seeded = { plan: "", old: "", working: "", recent: "" };
  const sessions = { working: "", old: "" };

  /** Sets a conversation's list time in the relay's own (throwaway) database. */
  function setUpdatedAt(conversationId, msAgo) {
    const db = new DatabaseSync(resolveDatabaseFile(relay.dataDir).path);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(new Date(Date.now() - msAgo).toISOString(), conversationId);
    } finally {
      db.close();
    }
  }

  // A chat made as the web client makes one: bound to its session (its own
  // id) from the start.
  const chat = (title) => startConversation({ text: title }, onRelay);

  // A whole turn by a worker that ends.
  async function reply(turn) {
    const replied = await completeTurn(turn, { text: "done", model: "gpt-5.4-mini", mode: "agent" }, onRelay);
    expect(replied.status).toBe(200);
  }

  const publishTasks = (conversationId, tasks) => api("/api/background-tasks", { method: "POST", body: { conversationId, tasks } });

  const row = (page, id) => page.locator(`#conv-list .conv-item[data-conversation-id="${id}"]`);
  const toggle = (page) => page.locator("#conv-active-toggle");

  async function openApp(page) {
    await page.route("**/api/status", async (route) => {
      const response = await route.fetch();
      const body = await response.json().catch(() => null);
      if (!response.ok() || !body) return route.fulfill({ response });
      const sessionWorker = body.sessionWorker && typeof body.sessionWorker === "object" ? body.sessionWorker : {};
      const workers = Array.isArray(sessionWorker.workers) ? sessionWorker.workers : [];
      body.sessionWorker = {
        ...sessionWorker,
        workers: [
          ...workers,
          ...Object.values(sessions).map((sdkSessionId) => ({ sdkSessionId, status: "ready", uiState: "ready", workerId: `worker-${sdkSessionId}` })),
        ],
      };
      return route.fulfill({ response, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.addInitScript(watchListFetches);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await listSettled(page);
  }

  // In the page, before the app: when its socket came up (the relay dot turns
  // `online` in the socket's connect handler only) and the list fetches since.
  function watchListFetches() {
    const watch = { onlineAt: 0, lastStartAt: 0, inFlight: 0 };
    window.__listWatch = watch;
    const isList = (input) => /\/api\/conversations(\?|$)/.test(String(input?.url || input || ""));
    const fetchBefore = window.fetch;
    window.fetch = function (input, init) {
      if (!isList(input)) return fetchBefore.call(this, input, init);
      watch.inFlight += 1;
      watch.lastStartAt = Date.now();
      return fetchBefore.call(this, input, init).finally(() => { watch.inFlight -= 1; });
    };
    const markOnline = () => {
      const dot = document.getElementById("cli-dot");
      if (!watch.onlineAt && dot?.classList.contains("online")) watch.onlineAt = Date.now();
    };
    new MutationObserver(markOnline).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
  }

  /**
   * The app started, its socket is up, and the list fetch its connect handler
   * starts has answered: a task published now reaches the page as a live
   * event, and no list answer from before it lands afterwards.
   */
  async function listSettled(page) {
    await expect(page.locator("html")).toHaveAttribute("data-app-start", "done", { timeout: 30_000 });
    await expect(page.locator("#cli-dot")).toHaveClass(/\bonline\b/, { timeout: 30_000 });
    await page.waitForFunction(() => {
      const watch = window.__listWatch;
      return Boolean(watch && watch.onlineAt && watch.lastStartAt >= watch.onlineAt && watch.inFlight === 0);
    }, null, { timeout: 30_000 });
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });

    // A plan card waits in this one: its turn ran, posted the card, and ended.
    const plan = await chat("Plan the storage migration");
    seeded.plan = plan.conversationId;
    await plan.worker.take(plan.messageId);
    const board = await api("/api/relay-board", {
      method: "POST",
      body: {
        ...attemptOf(plan.messageId),
        queueId: plan.messageId,
        messageId: plan.messageId,
        conversationId: plan.conversationId,
        mode: "plan",
        boardType: "plan_ready",
        title: "Plan ready for review", // i18n-ignore: board title the fixture sends
        body: "1. Copy the tables\n2. Switch the reads",
        actions: [{ id: "autopilot", label: "Implement in autopilot", mode: "autopilot" }],
        recommendedAction: "autopilot",
      },
    });
    expect(board.status, JSON.stringify(board.payload)).toBe(200);
    expect((await respondAsWorker(plan.messageId, { text: "done", model: "gpt-5.4-mini", mode: "agent" })).status).toBe(200);

    const old = await chat("Old notes on the backlog");
    seeded.old = old.conversationId;
    // The session the /api/status answer gains a worker for: the conversation's own.
    sessions.old = old.conversationId;
    await reply(old);
    const working = await chat("Build the release bundle");
    seeded.working = working.conversationId;
    sessions.working = working.conversationId;
    await reply(working);
    const recent = await chat("Recently finished review");
    seeded.recent = recent.conversationId;
    await reply(recent);

    // Everything but the recent one is hours old.
    for (const key of ["plan", "old", "working"]) setUpdatedAt(seeded[key], 3 * 60 * MINUTE);
    expect((await publishTasks(seeded.working, [{ taskId: "task-build", taskType: "shell", description: "npm run build", startedAt: Date.now() }])).status).toBe(200);
  });

  test.afterAll(async () => {
    await relay?.stop();
  });

  test("on, by keyboard: working, recent and waiting sessions show, with the count; AND with the title filter", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openApp(page);
    for (const id of Object.values(seeded)) await expect(row(page, id)).toHaveCount(1);
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
    await expect(toggle(page)).toHaveAccessibleName(`${tEn("sidebar.active.filterLabel")} · ${tEn("common.filter.resetHint")}`);

    await toggle(page).focus();
    await page.keyboard.press("Space");
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
    await expect(row(page, seeded.old)).toHaveCount(0);
    for (const key of ["recent", "working", "plan"]) await expect(row(page, seeded[key])).toHaveCount(1);
    await expect(toggle(page).locator(".conv-active-count")).toHaveText("3");
    await expect(page.locator("#conv-filter-status")).toHaveText("3 active sessions");

    await page.locator("#conv-filter-input").fill("storage");
    await expect(page.locator("#conv-list .conv-item")).toHaveCount(1);
    await expect(row(page, seeded.plan)).toHaveCount(1);
    await expect(toggle(page).locator(".conv-active-count")).toHaveText("1");

    await page.locator("#conv-filter-input").fill("backlog");
    await expect(page.locator("#conv-list .conv-active-empty")).toContainText(tEn("journal.active.noneMatch"));
    await page.locator("#conv-list [data-active-filter-off]").click();
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
    await expect(row(page, seeded.old)).toHaveCount(1);
    await page.locator("#conv-filter-clear").click();
  });

  test("live: a background task brings an old session in and its end takes it out; the setting survives a reload", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => { window.localStorage.setItem("copilot_conv_active_filter", "1"); });
    await openApp(page);
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
    await expect(row(page, seeded.old)).toHaveCount(0);

    expect((await publishTasks(seeded.old, [{ taskId: "task-sync", taskType: "shell", description: "sync the mirror", startedAt: Date.now() }])).status).toBe(200);
    await expect(row(page, seeded.old)).toHaveCount(1, { timeout: 10_000 });
    expect((await publishTasks(seeded.old, [])).status).toBe(200);
    await expect(row(page, seeded.old)).toHaveCount(0, { timeout: 10_000 });

    await page.reload();
    await listSettled(page);
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
    await expect(row(page, seeded.recent)).toHaveCount(1);
    await expect(row(page, seeded.old)).toHaveCount(0);
  });

  test("with 🔥 stored on, the list does not say \"Nothing active\" before its first page arrives", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => { window.localStorage.setItem("copilot_conv_active_filter", "1"); });
    let held = true;
    await page.route("**/api/conversations?*", async (route) => {
      if (held) await sleep(2500);
      held = false;
      return route.continue();
    });
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`, { waitUntil: "domcontentloaded" });
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
    const list = page.locator("#conv-list");
    for (let i = 0; i < 8; i += 1) {
      await expect(list).not.toContainText("Nothing active");
      await expect(list.locator("[data-active-filter-off]")).toHaveCount(0);
      await sleep(150);
    }
    await expect(row(page, seeded.plan)).toHaveCount(1, { timeout: 15_000 });
  });

  test("a session ages out of the five-minute window by itself", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => { window.localStorage.setItem("copilot_conv_active_filter", "1"); });
    // Finished four minutes and 35 seconds ago: 25 seconds left in the window,
    // more than a cold start of the page takes, so the row is seen first.
    setUpdatedAt(seeded.recent, 5 * MINUTE - 25_000);
    await openApp(page);
    await expect(row(page, seeded.recent)).toHaveCount(1);
    // Then it leaves by itself, at the window's edge: no reload, no event.
    await expect(row(page, seeded.recent)).toHaveCount(0, { timeout: 40_000 });
    await expect(row(page, seeded.plan)).toHaveCount(1);
  });

  test("the window slider: at 1 min a session idle for 2 min drops out, at 24 h one idle for 20 h shows; kept across a reload", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => { window.localStorage.setItem("copilot_conv_active_filter", "1"); });
    setUpdatedAt(seeded.recent, 2 * MINUTE);
    setUpdatedAt(seeded.old, 20 * 60 * MINUTE);
    await openApp(page);
    const sliderRow = page.locator("#conv-active-window-row");
    const slider = page.locator("#conv-active-window");
    const label = page.locator("#conv-active-window-label");
    await expect(sliderRow).toBeVisible();
    await expect(label).toHaveText(tEn("sidebar.active.window", { span: tEn("sidebar.active.minutes", { count: 5 }) }));
    await expect(row(page, seeded.recent)).toHaveCount(1);
    await expect(row(page, seeded.old)).toHaveCount(0);

    await slider.fill("0");
    await expect(label).toHaveText(tEn("sidebar.active.window", { span: tEn("sidebar.active.minutes", { count: 1 }) }));
    await expect(slider).toHaveAttribute("aria-valuetext", tEn("sidebar.active.window", { span: tEn("sidebar.active.minutes", { count: 1 }) }));
    await expect(row(page, seeded.recent)).toHaveCount(0);
    // Working and waiting sessions show whatever the window.
    await expect(row(page, seeded.working)).toHaveCount(1);
    await expect(row(page, seeded.plan)).toHaveCount(1);
    await expect(toggle(page)).toHaveAttribute("title", /\(last 1 min\)/);
    await expect(toggle(page).locator(".conv-active-count")).toHaveText("2");

    await slider.fill("11");
    await expect(label).toHaveText(tEn("sidebar.active.window", { span: tEn("sidebar.active.hours", { count: 24 }) }));
    await expect(row(page, seeded.recent)).toHaveCount(1);
    await expect(row(page, seeded.old)).toHaveCount(1);
    await expect(toggle(page).locator(".conv-active-count")).toHaveText("4");

    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(slider).toHaveValue("11");
    await expect(label).toHaveText(tEn("sidebar.active.window", { span: tEn("sidebar.active.hours", { count: 24 }) }));
    await expect(row(page, seeded.old)).toHaveCount(1);

    // 🔥 off: the slider row goes with it.
    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
    await expect(sliderRow).toBeHidden();
  });

  test("on a phone the toggle and the field share the row", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    try {
      await openApp(page);
      await page.locator("#sidebar-toggle").click();
      await expect(toggle(page)).toBeVisible();
      // The sidebar slides in: measured once it is in place.
      await expect.poll(async () => (await toggle(page).boundingBox())?.x ?? -1).toBeGreaterThanOrEqual(0);
      const boxes = await page.evaluate(() => {
        const rect = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width }; };
        return { toggle: rect("conv-active-toggle"), input: rect("conv-filter-input"), viewport: window.innerWidth };
      });
      expect(boxes.toggle.left).toBeGreaterThanOrEqual(0);
      expect(boxes.toggle.right).toBeLessThanOrEqual(boxes.input.left);
      expect(boxes.input.right).toBeLessThanOrEqual(boxes.viewport);
      expect(boxes.input.width).toBeGreaterThan(150);
      expect(Math.abs((boxes.toggle.top + boxes.toggle.bottom) / 2 - (boxes.input.top + boxes.input.bottom) / 2)).toBeLessThan(3);
    } finally {
      await context.close();
    }
  });
});

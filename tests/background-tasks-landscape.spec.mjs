import { expect, test, devices } from "@playwright/test";
import { relayToken } from "./e2e-env.mjs";

// Phone landscape leaves ~360px of height: the background-task list's height
// budget must keep the whole composer on screen, and the list must scroll by
// touch. Real touch events (CDP touchStart/Move/End) — the synthetic
// scroll-gesture API does not drive touch scrolling reliably here.

const { defaultBrowserType: _ignored, ...pixelLandscape } = devices["Pixel 7 landscape"];
test.use({ ...pixelLandscape });

async function touchSwipe(cdp, x, fromY, toY) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: fromY }] });
  for (let step = 1; step <= 10; step += 1) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y: fromY + ((toY - fromY) * step) / 10 }],
    });
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("phone landscape keeps portrait text size, the composer on screen, and the task list touch-scrollable", async ({ page, request }) => {
  const token = relayToken();
  const headers = { Authorization: `Bearer ${token}` };
  let conversationId = "";
  try {
    const queued = await request.post("/api/message", {
      headers,
      data: { text: `bg-landscape-${Date.now()}`, relayMode: "autopilot", model: "gpt-5.4-mini" },
    });
    expect(queued.ok()).toBeTruthy();
    conversationId = String((await queued.json())?.conversationId || "");
    const now = Date.now();
    const tasks = Array.from({ length: 7 }, (_, index) => ({
      taskId: `landscape-${now}-${index}`,
      taskType: "local_agent",
      subagentType: "general-purpose",
      description: `Job ${index}`,
      startedAt: now,
      model: "claude-opus-5-5",
      lastToolCall: "Tool (Bash): npm test -- --long-flag",
      totalTokens: 1000,
    }));
    const published = await request.post("/api/background-tasks", { headers, data: { conversationId, tasks } });
    expect(published.ok()).toBeTruthy();

    await page.addInitScript((id) => localStorage.setItem("copilot_last_conv", id), conversationId);
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await page.waitForLoadState("networkidle");
    const panel = page.locator("#background-tasks-panel");
    await expect(page.locator("#background-tasks-chip")).toBeVisible();
    if ((await panel.getAttribute("open")) === null) await page.locator("#background-tasks-chip").click();
    await expect(panel).toHaveAttribute("open", "");

    const layout = await page.evaluate(() => {
      const list = document.getElementById("background-panel-body");
      return {
        viewportHeight: innerHeight,
        inputBottom: document.getElementById("input-area").getBoundingClientRect().bottom,
        sendBottom: document.getElementById("send-btn").getBoundingClientRect().bottom,
        scrollHeight: list.scrollHeight,
        clientHeight: list.clientHeight,
      };
    });
    // Rotating keeps the portrait text size (Pixel 7 portrait root: 14px);
    // the desktop root (16px) used to apply once the width passed 680px.
    const rootFontPx = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
    expect(rootFontPx).toBeGreaterThanOrEqual(12);
    expect(rootFontPx).toBeLessThanOrEqual(14.01);
    expect(layout.inputBottom).toBeLessThanOrEqual(layout.viewportHeight + 1);
    expect(layout.sendBottom).toBeLessThanOrEqual(layout.viewportHeight);
    expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight);

    // The chip opens the list as a slide-up (8px, 0.16s). Measure the list
    // only once the panel's animation has ended and two frames in a row give
    // the same box; a box from mid-animation is up to 8px too low.
    const list = page.locator("#background-panel-body");
    const box = await list.evaluate(async (el) => {
      const panelEl = el.closest("details");
      await Promise.all(panelEl.getAnimations().map((animation) => animation.finished));
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      const read = () => JSON.stringify(el.getBoundingClientRect());
      let last = read();
      // At most 60 frames (~1 s): a box that never settles is measured as it is then.
      for (let frames = 0; frames < 60; frames += 1) {
        await frame();
        const next = read();
        if (next === last) break;
        last = next;
      }
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x, y, width, height };
    });
    // Start the swipe in the list's vertical middle, well inside it.
    const x = Math.round(box.x + box.width / 2);
    const fromY = Math.round(box.y + box.height / 2);
    expect(await list.evaluate((el, [px, py]) => el.contains(document.elementFromPoint(px, py)), [x, fromY])).toBe(true);
    const cdp = await page.context().newCDPSession(page);
    await touchSwipe(cdp, x, fromY, Math.round(box.y + 2));
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  } finally {
    if (conversationId) {
      await request.post("/api/background-tasks", { headers, data: { conversationId, tasks: [] } }).catch(() => {});
      await request.delete(`/api/conversation/${encodeURIComponent(conversationId)}`, { headers }).catch(() => {});
    }
  }
});

// Android resizes the layout for the keyboard (interactive-widget=
// resizes-content). Playwright cannot open a keyboard; shrinking the
// viewport while the emulated screen stays put is the same resize.
const readRootFontPx = (page) => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));

// Chromium's mobile emulation ignores the `screen` option and reports the
// viewport as the screen, shrinking it with the viewport; a real phone's
// screen never changes when the keyboard opens. Pin it to the device's.
async function openApp(page, screenSize) {
  await page.addInitScript(({ width, height }) => {
    for (const [key, value] of Object.entries({ width, height, availWidth: width, availHeight: height })) {
      Object.defineProperty(window.screen, key, { get: () => value, configurable: true });
    }
  }, screenSize);
  await page.goto(`/?token=${encodeURIComponent(relayToken())}`);
  await page.waitForLoadState("networkidle");
}

test("the keyboard opening leaves phone-landscape text size alone", async ({ page }) => {
  await openApp(page, pixelLandscape.screen);
  const { width } = page.viewportSize();
  const before = await readRootFontPx(page);
  expect(before).toBeCloseTo(14, 1);
  await page.setViewportSize({ width, height: 150 });
  expect(await readRootFontPx(page)).toBe(before);
});

test.describe("portrait phone", () => {
  test.use({ viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true });

  test("the keyboard leaves the text size alone even when the page turns wider than tall", async ({ page }) => {
    await openApp(page, { width: 390, height: 844 });
    const before = await readRootFontPx(page);
    expect(before).toBeCloseTo(390 * 0.034, 1);
    await page.setViewportSize({ width: 390, height: 300 });
    expect(await readRootFontPx(page)).toBe(before);
  });
});

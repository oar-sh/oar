import { expect, test } from "@playwright/test";
import { relayToken } from "./e2e-env.mjs";
import { completeTurn, settleFakeWorkers, startConversation } from "./helpers/fake-worker.mjs";
import { tEn } from "./i18n-en.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

/**
 * The page makes room for the storage hold's red bar, and Settings → Tools
 * keeps its button labels inside their buttons, on a desktop and a phone
 * viewport, in Night and Day, against the shared e2e relay.
 *
 * - The hold comes from /api/status (`storageHold`), as a relay on hold
 *   answers it: the test relay is not held, so its answer gains the field.
 *   Every header button stays clickable below the bar (nothing covers its
 *   middle) and starts below the bar's lower edge.
 *   The bar follows a top inset that changes while it shows; the close
 *   buttons of Settings and the Context panel, its Refresh, a toast and the
 *   pending-action banner start below it; the phone's list opens right below
 *   the chat header without a second gap for the bar or a top inset.
 * - Settings → Tools: each "Apply to … sessions" button holds its label.
 * - A session's 🧰 Tools tab: the dot of a tool changed from its default
 *   sits on the name's line, right after the name.
 */

const HOLD = { cause: "low-space", freeBytes: 300 * 1024 * 1024, since: "2026-12-01T08:00:00.000Z" };

async function seed(text) {
  const started = await startConversation({ text });
  const conversationId = String(started.conversationId || "").trim();
  expect(conversationId).toBeTruthy();
  const responded = await completeTurn(started, { text: `${text} reply`, model: "gpt-5.4-mini", mode: "agent" });
  expect(responded.ok).toBeTruthy();
  return conversationId;
}

async function openApp(page, { theme, hold, providers = false }) {
  await page.addInitScript((value) => {
    try { window.localStorage.setItem("copilot_theme", value); } catch {}
  }, theme === "day" ? "light" : "dark");
  if (hold) {
    await page.route("**/api/status", async (route) => {
      const response = await route.fetch();
      const body = response.ok() ? await response.json().catch(() => null) : null;
      if (!body) return route.fulfill({ response });
      return route.fulfill({ response, json: { ...body, storageHold: HOLD } });
    });
  }
  if (providers) {
    // The test relay sets up Copilot only; more providers give the
    // matrix the narrow columns whose button labels wrap.
    await page.route(/\/api\/settings\/(claude|cursor|grok)(\?.*)?$/, async (route) => {
      const response = await route.fetch();
      const body = route.request().method() === "GET" && response.ok() ? await response.json().catch(() => null) : null;
      if (!body) return route.fulfill({ response });
      return route.fulfill({ response, json: { ...body, enabled: true } });
    });
    await page.route(/\/api\/agent-sdks\/status(\?.*)?$/, async (route) => {
      const response = await route.fetch();
      const body = response.ok() ? await response.json().catch(() => null) : null;
      if (!body) return route.fulfill({ response });
      return route.fulfill({ response, json: { ...body, sdks: {} } });
    });
  }
  await page.goto(`/?token=${encodeURIComponent(relayToken())}`);
  await page.waitForLoadState("networkidle");
  await page.waitForFunction(() => typeof window.openConversation === "function");
}

// The visible buttons of the chat header and, where it shows, the list's head.
async function headerButtons(page) {
  const all = page.locator("#chat-header button:visible, .sidebar-header button:visible");
  const count = await all.count();
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const button = all.nth(i);
    const box = await button.boundingBox();
    const viewport = page.viewportSize();
    // Only the ones on the screen (a closed phone list is off to the left).
    if (box && box.width > 0 && box.x >= 0 && box.x + box.width <= viewport.width + 1) out.push(button);
  }
  return out;
}

// The hold bar's lower edge once its height is set (the page starts below it).
async function heldBar(page) {
  const banner = page.locator("#storage-hold-banner");
  await expect(banner).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const bar = document.getElementById("storage-hold-banner").getBoundingClientRect();
    return getComputedStyle(document.documentElement).getPropertyValue("--storage-hold-height").trim() === `${Math.ceil(bar.height)}px`;
  })).toBe(true);
  const bar = await banner.boundingBox();
  return bar.y + bar.height;
}

// A top inset as a phone's keyboard or notch gives (store.js keeps
// --viewport-top-offset; this one wins over what it sets).
async function setTopInset(page, px) {
  await page.evaluate((value) => {
    let style = document.getElementById("test-top-inset");
    if (!style) {
      style = document.createElement("style");
      style.id = "test-top-inset";
      document.head.append(style);
    }
    style.textContent = `:root { --viewport-top-offset: ${value}px !important; }`;
    window.dispatchEvent(new Event("resize"));
  }, px);
}

// A phone browser in fullscreen (not an installed app): pwa-install.js sets
// these classes from the display mode; kept so while the test runs.
async function keepBrowserFullscreen(page) {
  await page.evaluate(() => {
    const keep = () => {
      if (!document.body.classList.contains("immersive-top")) document.body.classList.add("immersive-top");
      if (document.body.classList.contains("installed-app")) document.body.classList.remove("installed-app");
    };
    keep();
    new MutationObserver(keep).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    window.dispatchEvent(new Event("resize"));
  });
}

// Each button starts below the bar and nothing covers its middle.
async function expectClearOfBar(page, buttons, barBottom) {
  for (const button of buttons) {
    await expect(button).toBeVisible();
    const box = await button.boundingBox();
    const name = await button.evaluate((node) => node.id || node.getAttribute("aria-label") || node.textContent.trim());
    expect(box.y, `${name} starts below the bar`).toBeGreaterThanOrEqual(barBottom - 0.5);
    await button.click({ trial: true, timeout: 3000 });
  }
}

for (const profile of [
  { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
  { name: "phone", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
]) {
  test.describe(`room for the top bar on a ${profile.name} viewport`, () => {
    test.use(profile.use);

    for (const theme of ["night", "day"]) {
      test(`${theme}: the hold bar covers no header button; they start below it and take clicks`, async ({ page }, testInfo) => {
        const id = await seed(`storage-hold-room-${profile.name}-${theme}-${Date.now()} kiln log`);
        await openApp(page, { theme, hold: true });
        await page.evaluate((conversationId) => window.openConversation(conversationId), id);
        const banner = page.locator("#storage-hold-banner");
        await expect(banner).toBeVisible();
        await expect(banner).toContainText(tEn("usage.hold.banner").split("{cause}")[0].trim());
        await expect(page.locator("#chat-header")).toBeVisible();
        // The bar's height is set once it is laid out.
        await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--storage-hold-height").trim())).toMatch(/^[1-9]\d*px$/);
        await page.screenshot({ path: testInfo.outputPath(`hold-${profile.name}-${theme}.png`) });
        const bar = await banner.boundingBox();
        const barBottom = bar.y + bar.height;
        const buttons = await headerButtons(page);
        expect(buttons.length).toBeGreaterThan(2);
        for (const button of buttons) {
          const box = await button.boundingBox();
          const name = await button.evaluate((node) => node.id || node.getAttribute("aria-label") || node.textContent.trim());
          expect(box.y, `${name} starts below the bar`).toBeGreaterThanOrEqual(barBottom - 0.5);
          // Nothing covers its middle: a click there reaches it.
          await button.click({ trial: true, timeout: 3000 });
        }
      });
    }

    test("the bar follows a top inset that changes while it shows; the header buttons stay below it", async ({ page }) => {
      const id = await seed(`storage-hold-room-inset-${profile.name}-${Date.now()} glaze kiln`);
      await openApp(page, { theme: "night", hold: true });
      await page.evaluate((conversationId) => window.openConversation(conversationId), id);
      const before = await heldBar(page);
      await setTopInset(page, 47);
      // Two frames on, before the next status poll renders the bar again,
      // the page has made room for the taller bar.
      const now = await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve({
        bar: Math.ceil(document.getElementById("storage-hold-banner").getBoundingClientRect().height),
        room: getComputedStyle(document.documentElement).getPropertyValue("--storage-hold-height").trim(),
      })))));
      expect(now.bar).toBeGreaterThan(before + 40);
      expect(now.room).toBe(`${now.bar}px`);
      const barBottom = await heldBar(page);
      const buttons = await headerButtons(page);
      expect(buttons.length).toBeGreaterThan(2);
      await expectClearOfBar(page, buttons, barBottom);
    });

    test("the close buttons of Settings and the Context panel, and its Refresh, are clear of the bar", async ({ page }) => {
      const id = await seed(`storage-hold-room-dialogs-${profile.name}-${Date.now()} clay jars`);
      await openApp(page, { theme: "night", hold: true });
      await page.evaluate((conversationId) => window.openConversation(conversationId), id);
      const barBottom = await heldBar(page);
      await page.evaluate(() => window.openSettingsModal());
      await expectClearOfBar(page, [page.locator("#settings-modal .summary-close")], barBottom);
      await page.locator("#settings-modal .summary-close").click();
      await expect(page.locator("#settings-modal")).toBeHidden();
      await page.locator("#context-btn").click();
      await expectClearOfBar(page, [page.locator("#summary-modal-refresh"), page.locator("#summary-modal .summary-close")], barBottom);
    });

    test("a toast and the pending-action banner start below the bar", async ({ page }) => {
      await openApp(page, { theme: "night", hold: true });
      const barBottom = await heldBar(page);
      const tops = await page.evaluate(() => {
        const toast = document.getElementById("relay-toast");
        toast.textContent = "Glaze recipe saved.";
        toast.classList.add("visible");
        const pending = document.getElementById("pending-action-banner");
        pending.hidden = false;
        pending.textContent = "Kiln restart queued.";
        pending.classList.add("visible");
        return { toast: toast.getBoundingClientRect().top, pending: pending.getBoundingClientRect().top };
      });
      expect(tops.toast).toBeGreaterThanOrEqual(barBottom - 0.5);
      expect(tops.pending).toBeGreaterThanOrEqual(barBottom - 0.5);
    });

    test("the New Chat dialog keeps its own height below the bar, and its close button is clear of it", async ({ page }, testInfo) => {
      await openApp(page, { theme: "night", hold: true });
      const barBottom = await heldBar(page);
      await page.evaluate(() => window.newConversation());
      const close = page.locator("#new-conversation-model-modal .summary-close");
      await expect(close).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`new-chat-${profile.name}.png`) });
      // Its height without the hold, measured in the same layout.
      const heights = await page.evaluate(() => {
        const dialog = document.querySelector("#new-conversation-model-modal .summary-dialog");
        const held = dialog.getBoundingClientRect().height;
        document.body.classList.remove("storage-held");
        const free = dialog.getBoundingClientRect().height;
        document.body.classList.add("storage-held");
        return { held, free };
      });
      expect(heights.held, "no taller than without the hold").toBeLessThanOrEqual(heights.free + 1);
      const dialog = await page.locator("#new-conversation-model-modal .summary-dialog").boundingBox();
      expect(dialog.y).toBeGreaterThanOrEqual(barBottom - 0.5);
      expect(dialog.y + dialog.height).toBeLessThanOrEqual(page.viewportSize().height + 0.5);
      await expectClearOfBar(page, [close], barBottom);
    });

    test("the full-height panels open below the bar: each close button takes a click", async ({ page }) => {
      await openApp(page, { theme: "night", hold: true });
      const barBottom = await heldBar(page);
      for (const [modal, button] of [
        ["#file-preview-modal", ".file-preview-close"],
        ["#subagent-viewer-modal", ".subagent-viewer-close"],
        ["#task-console-modal", ".task-console-close"],
        ["#worker-log-modal", ".worker-log-close"],
        ["#repo-browser-modal", ".repo-browser-close"],
      ]) {
        // Shown as their scripts show them; the test needs only the chrome.
        await page.locator(modal).evaluate((node) => node.classList.add("visible"));
        await expectClearOfBar(page, [page.locator(`${modal} ${button}`)], barBottom);
        await page.locator(modal).evaluate((node) => node.classList.remove("visible"));
      }
    });

    if (profile.name === "phone") {
      for (const room of [
        { name: "the hold bar", hold: true, inset: 0 },
        { name: "a top inset", hold: false, inset: 47 },
        { name: "a top inset in browser fullscreen", hold: false, inset: 47, fullscreen: true },
        { name: "the hold bar in browser fullscreen", hold: true, inset: 47, fullscreen: true },
      ]) {
        test(`the conversation list opens right below the chat header under ${room.name}, with no second gap`, async ({ page }, testInfo) => {
          await openApp(page, { theme: "night", hold: room.hold });
          if (room.inset) await setTopInset(page, room.inset);
          if (room.fullscreen) await keepBrowserFullscreen(page);
          const barBottom = room.hold ? await heldBar(page) : 0;
          await page.locator("#sidebar-toggle").click();
          await expect(page.locator("#sidebar.open")).toBeVisible();
          // The list's top follows the chat header (store.js sets it on resize).
          await expect.poll(() => page.evaluate(() => Math.abs(document.getElementById("sidebar").getBoundingClientRect().top - document.getElementById("chat-header").getBoundingClientRect().bottom))).toBeLessThanOrEqual(1);
          const place = await page.evaluate(() => ({
            list: document.getElementById("sidebar").getBoundingClientRect().top,
            header: document.querySelector("#sidebar .sidebar-header").getBoundingClientRect().top,
            newButton: document.getElementById("new-conv-btn").getBoundingClientRect().top,
          }));
          await page.screenshot({ path: testInfo.outputPath(`list-${room.name.replaceAll(" ", "-")}.png`) });
          // In browser fullscreen the chat header itself reaches into the inset.
          expect(place.list).toBeGreaterThanOrEqual(Math.max(barBottom, room.fullscreen ? 0 : room.inset) - 0.5);
          expect(place.header, "the list's head is not pulled up out of the list").toBeGreaterThanOrEqual(place.list - 0.5);
          expect(place.newButton - place.list, "New sits at the top of the list").toBeLessThan(20);
          await expectClearOfBar(page, [page.locator("#new-conv-btn")], barBottom);
        });
      }
    }

    test("Settings → Tools: each Apply button holds its label, Night and Day", async ({ page }, testInfo) => {
      await openApp(page, { theme: "night", hold: false, providers: true });
      await page.evaluate(() => window.openSettingsModal("tools"));
      const visible = profile.name === "phone" ? ".tools-cards [data-tools-apply]" : ".tools-matrix [data-tools-apply]";
      const buttons = page.locator(visible);
      await expect(buttons.first()).toBeVisible();
      for (const theme of ["night", "day"]) {
        await page.evaluate((day) => {
          if (day) document.documentElement.setAttribute("data-theme", "light");
          else document.documentElement.removeAttribute("data-theme");
        }, theme === "day");
        await page.screenshot({ path: testInfo.outputPath(`tools-${profile.name}-${theme}.png`) });
        const spills = await buttons.evaluateAll((nodes) => nodes.map((node) => {
          const box = node.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(node);
          const text = range.getBoundingClientRect();
          return { label: node.textContent.trim(), top: text.top - box.top, bottom: box.bottom - text.bottom, left: text.left - box.left, right: box.right - text.right };
        }).filter((row) => Math.min(row.top, row.bottom, row.left, row.right) < -0.5));
        expect(spills, `${theme}: labels outside their buttons`).toEqual([]);
        expect(await buttons.count()).toBeGreaterThanOrEqual(3);
      }
    });

    test("a session's Tools tab: a changed tool's dot sits next to its name, Night and Day", async ({ page }, testInfo) => {
      const id = await seed(`storage-hold-room-tools-${profile.name}-${Date.now()} clay jars`);
      await openApp(page, { theme: "night", hold: false });
      await page.evaluate((conversationId) => window.openConversation(conversationId), id);
      await page.locator("#context-btn").click();
      await page.locator('#summary-modal-body [data-context-tab="tools"]').click();
      const boxes = page.locator("#summary-modal-body input[data-session-tool]");
      await expect(boxes.first()).toBeVisible();
      const key = await boxes.evaluateAll((nodes) => nodes.find((node) => !node.disabled)?.getAttribute("data-session-tool") || "");
      expect(key).toBeTruthy();
      // Switched away from its default, the tool gets its dot.
      await page.locator(`#summary-modal-body input[data-session-tool="${key}"]`).click();
      const row = page.locator(`#summary-modal-body [data-tools-row="${key}"]`);
      await expect(row.locator(".tools-differs-dot")).toBeVisible();
      for (const theme of ["night", "day"]) {
        await page.evaluate((day) => {
          if (day) document.documentElement.setAttribute("data-theme", "light");
          else document.documentElement.removeAttribute("data-theme");
        }, theme === "day");
        await page.screenshot({ path: testInfo.outputPath(`tools-tab-${profile.name}-${theme}.png`) });
        const place = await row.evaluate((node) => {
          const name = node.querySelector(".tools-name");
          const text = [...name.childNodes].find((child) => child.nodeType === Node.TEXT_NODE);
          const range = document.createRange();
          range.selectNodeContents(text);
          const line = range.getClientRects();
          const last = line[line.length - 1];
          const dot = node.querySelector(".tools-differs-dot").getBoundingClientRect();
          return { middle: dot.top + dot.height / 2, lineTop: last.top, lineBottom: last.bottom, gap: dot.left - last.right };
        });
        expect(place.middle, `${theme}: the dot is on the name's line`).toBeGreaterThanOrEqual(place.lineTop);
        expect(place.middle, `${theme}: the dot is on the name's line`).toBeLessThanOrEqual(place.lineBottom);
        expect(place.gap, `${theme}: the dot follows the name`).toBeGreaterThanOrEqual(0);
        expect(place.gap, `${theme}: the dot follows the name`).toBeLessThan(20);
      }
    });
  });
}

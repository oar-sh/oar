import { randomUUID } from "node:crypto";

import { devices, expect, test } from "@playwright/test";

import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * The sidebar's head, with three questions waiting in the Inbox:
 *
 * - a phone (Pixel 7): New says New; Status and Inbox are icons only, each
 *   at least 44×44 and named by its label and title, ⬇ as large (📁 Projects
 *   is one of the chat header's actions, not the head's);
 *   the Inbox count is a badge on the icon, inside the button; one row,
 *   nothing out of the sidebar;
 * - wider, the list's own width picks the form: W (+ New Chat and each
 *   button's icon and word) where W's row fits, S (+ New and the words)
 *   where S's fits, else I (the icons, as on a phone); the list goes no
 *   narrower than I's row; the words forms keep to half the window, only I
 *   may need more. At 1280 on first open: W. From 681 to 1280 one
 *   form and one row at every width. At 681 and font scale 1.5: I, one row,
 *   the list I's row and wider than half the window. A drag down and back up
 *   at 1920 and 1280, at font scale 1 and 1.5, and at 1024 and 1.5: one form change per edge crossed
 *   (watched frame by frame), one row in every frame, the narrowest list at
 *   I's row with 44 px targets; near W's and S's edges the drag catches on
 *   the edge, from either side, and lets go a little past the catch. At 1920,
 *   the list caught on W's edge: seven more questions, and W holds on one row
 *   in every frame (the list widens with the count); caught at "3" and the
 *   page opened again at "10", still W; caught at "10", the count's step to
 *   "100" (the badge's own, the easing slowed 20×) keeps W on one row in
 *   every frame, the list wider at once, while shut and open still ease.
 *   At 1024 and 1.5 W's row (at 1280 it fits)
 *   is wider than half the window: the list opens at half in S, W is out of
 *   reach, the drag changes S and I once each way and catches at S's edge
 *   only; ten questions waiting there: the count "10" whole on its icon at
 *   the narrowest;
 * - a phone at the largest font (1.5; Pixel 7, 360 and 320 px wide): New, ⬇
 *   and the two icons on one row in the drawer, the count whole inside
 *   its button.
 *
 * Screenshots of the head go to the test's output (sidebar-header-phone.png,
 * -wide.png, -681.png, -720.png, -790.png, and at 1920: -1920-I.png at the
 * narrowest, -1920-S.png on S's edge, -1920-W.png on W's), the first two
 * taken before the checks, so this file run on an older build gives the
 * "before" pictures.
 */

// The browser is a worker's setting: chromium for the file, the rest of the
// phone per group.
const { defaultBrowserType: _browser, ...PIXEL_7 } = devices["Pixel 7"];
test.use({ browserName: "chromium" });
const WIDE = { width: 1280, height: 800 };
const NARROWEST_WIDE = { width: 681, height: 800 };
// How close to W's or S's edge a drag catches (store.js SIDEBAR_SNAP_PX), and
// how far past it a caught drag lets go (SIDEBAR_SNAP_LET_GO_PX).
const CATCH_PX = 10;
const LET_GO_PX = 14;
const SHOT_WIDTHS = [681, 720, 790];
// The New Chat button's three forms: wide, short, phone.
const NEW_SHORT = tEn("shell.sidebar.newChatShort");
const NEW_WIDE = `${NEW_SHORT} ${tEn("shell.sidebar.newChatWide")}`;
const NEW_PHONE = tEn("shell.sidebar.newChatPhone");
const BUTTONS = [
  { id: "status-btn", name: tEn("shell.sidebar.status"), icon: "📋" },
  { id: "inbox-btn", name: tEn("shell.sidebar.inbox"), icon: "📥" },
];

test.describe.serial("the sidebar's head: icons on a phone; wider, the form by the list's width", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  let conversationId = "";
  const suffix = Date.now();

  async function api(route, { method = "GET", body } = {}) {
    const response = await fetch(`${relay.baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${relay.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, payload: await response.json().catch(() => null) };
  }

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    expect((await api("/api/settings/agent-sessions", { method: "POST", body: { enabled: true } })).status).toBe(200);
    const queued = await api("/api/message", { method: "POST", body: { text: `garden rota ${suffix}`, relayMode: "agent", model: "gpt-5.4-mini" } });
    expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
    conversationId = queued.payload.conversationId;
    for (const question of ["Water the ferns?", "Prune the ivy?", "Rake the moss?"]) {
      const asked = await api("/api/remote-relays/tool", { method: "POST", body: { conversationId, action: "ask", args: { question } } });
      expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
    }
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  async function openApp(page, count = "3") {
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleInboxView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    await expect(page.locator("#inbox-count")).toHaveText(count, { timeout: 20_000 });
  }

  // The head in full view: a phone's drawer opened and slid in (the app may
  // still open the last session, which shuts it: open it again until it stays).
  async function showHead(page) {
    const head = page.locator("#sidebar .sidebar-header");
    await expect(async () => {
      const inView = await page.locator("#inbox-btn").evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth;
      });
      if (!inView) await page.locator("#sidebar-toggle").click({ timeout: 3_000 });
      await expect(page.locator("#inbox-btn")).toBeInViewport({ ratio: 1, timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await settled(page);
    return head;
  }

  // The sidebar has stopped sliding and resizing (both are animated).
  async function settled(page) {
    await page.evaluate(() => { window.__headLast = ""; });
    await page.waitForFunction(() => {
      const rect = document.querySelector("#sidebar .sidebar-header").getBoundingClientRect();
      const now = `${rect.x}:${rect.width}:${rect.height}`;
      const steady = window.__headLast === now;
      window.__headLast = now;
      return steady;
    }, null, { polling: 300 });
  }

  // What the head looks like: its rows, what sticks out, each button's box,
  // and whether its word and the count show.
  function measure(page) {
    return page.evaluate((ids) => {
      const head = document.querySelector("#sidebar .sidebar-header");
      const sidebar = document.getElementById("sidebar").getBoundingClientRect();
      const box = head.getBoundingClientRect();
      const shown = (node) => {
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        return getComputedStyle(node).display !== "none" && rect.width > 0 && rect.height > 0;
      };
      const items = [...head.children].filter(shown);
      const tops = [...new Set(items.map((node) => Math.round(node.getBoundingClientRect().top + node.getBoundingClientRect().height / 2)))];
      const rows = tops.sort((a, b) => a - b).reduce((count, top, i, all) => count + (i && top - all[i - 1] > 8 ? 1 : 0), 1);
      const outside = items
        .filter((node) => {
          const rect = node.getBoundingClientRect();
          return rect.left < box.left - 0.5 || rect.right > box.right + 0.5 || rect.right > sidebar.right + 0.5;
        })
        .map((node) => node.id || node.className);
      const badge = document.getElementById("inbox-count");
      const inbox = document.getElementById("inbox-btn").getBoundingClientRect();
      const badgeBox = badge.getBoundingClientRect();
      return {
        rows,
        outside,
        scrolls: head.scrollWidth > head.clientWidth + 1,
        newLabel: [...document.getElementById("new-conv-btn").children].filter(shown).map((node) => node.innerText.replace(/\s+/g, " ").trim()).join(""),
        buttons: Object.fromEntries(ids.map((id) => {
          const node = document.getElementById(id);
          const rect = node.getBoundingClientRect();
          return [id, {
            width: rect.width,
            height: rect.height,
            icon: shown(node.querySelector(".head-icon")),
            word: shown(node.querySelector(".head-word")),
          }];
        })),
        badge: {
          text: badge.textContent,
          shown: shown(badge),
          inside: badgeBox.left >= inbox.left - 0.5 && badgeBox.right <= inbox.right + 0.5
            && badgeBox.top >= inbox.top - 0.5 && badgeBox.bottom <= inbox.bottom + 0.5,
        },
      };
    }, BUTTONS.map((button) => button.id));
  }

  async function expectNames(page) {
    for (const { id, name, icon } of BUTTONS) {
      const button = page.locator(`#${id}`);
      await expect(button).toHaveAttribute("title", name);
      await expect(button.locator(".head-icon")).toHaveText(icon);
    }
    await expect(page.getByRole("button", { name: tEn("shell.sidebar.status"), exact: true })).toBeVisible();
    await expect(page.locator("#inbox-btn")).toHaveAttribute("aria-label", "Inbox, 3 questions waiting");
    await expect(page.locator("#inbox-btn")).toHaveAttribute("aria-pressed", "false");
    // 📁 left the head for the chat header.
    await expect(page.locator("#sidebar .sidebar-header #projects-btn")).toHaveCount(0);
  }

  // The head's form as its classes give it (W, S or I), and the list's width
  // as the store set it.
  function state(page) {
    return page.evaluate(() => {
      const head = document.querySelector("#sidebar .sidebar-header");
      return {
        form: head.classList.contains("head-icons-only") ? "I" : head.classList.contains("head-short") ? "S" : "W",
        list: Math.round(Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sidebar-width"))),
      };
    });
  }

  // Frame by frame, as the frame paints (after the page's own resize
  // observers; a measure's own brief switch never reaches a frame): each
  // change of form with the list's width then, and the most rows the head
  // had in any one frame, since the last reset.
  async function watchHead(page) {
    await page.evaluate(() => {
      const head = document.querySelector("#sidebar .sidebar-header");
      const form = () => (head.classList.contains("head-icons-only") ? "I" : head.classList.contains("head-short") ? "S" : "W");
      const list = () => Math.round(Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sidebar-width")));
      const rows = () => {
        const tops = [...head.children]
          .filter((node) => getComputedStyle(node).display !== "none" && node.getBoundingClientRect().width > 0)
          .map((node) => { const rect = node.getBoundingClientRect(); return Math.round(rect.top + rect.height / 2); })
          .sort((a, b) => a - b);
        return tops.reduce((count, top, i) => count + (i && top - tops[i - 1] > 8 ? 1 : 0), 1);
      };
      const watch = {
        form,
        list,
        reset() { watch.changes = [`${form()}@${list()}`]; watch.maxRows = rows(); },
      };
      window.__head = watch;
      watch.reset();
      let last = form();
      const sample = () => {
        // A new observer's first call comes after the page's in this frame.
        const probe = new ResizeObserver(() => {
          probe.disconnect();
          const now = form();
          if (now !== last) watch.changes.push(`${now}@${list()}`);
          last = now;
          watch.maxRows = Math.max(watch.maxRows, rows());
        });
        probe.observe(head);
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
  }
  const watched = (page) => page.evaluate(() => ({ changes: window.__head.changes, maxRows: window.__head.maxRows }));

  // One drag of the list's edge: the pointer moves so the list would be each
  // width in turn; "list:form" a frame after each move.
  async function dragList(page, widths) {
    const handle = await page.locator("#sidebar-resizer").boundingBox();
    const x0 = handle.x + handle.width / 2;
    const y = handle.y + handle.height / 2;
    const from = (await state(page)).list;
    await page.mouse.move(x0, y);
    await page.mouse.down();
    const seen = [];
    for (const width of widths) {
      await page.mouse.move(Math.max(1, x0 + width - from), y);
      seen.push(await page.evaluate(() => new Promise((resolve) => {
        requestAnimationFrame(() => resolve(`${window.__head.list()}:${window.__head.form()}`));
      })));
    }
    await page.mouse.up();
    return seen;
  }

  // The row's own width (New at its label's, not grown into the free room)
  // against the drawer's.
  function rowAndDrawer(page) {
    return page.evaluate(() => {
      const head = document.querySelector("#sidebar .sidebar-header");
      const px = (value) => Number.parseFloat(value) || 0;
      const shown = (node) => node && getComputedStyle(node).display !== "none" && node.getBoundingClientRect().width > 0;
      const items = [...head.children].filter(shown);
      const style = getComputedStyle(head);
      let row = px(style.paddingLeft) + px(style.paddingRight) + px(style.columnGap) * (items.length - 1);
      for (const node of items) {
        if (node.id !== "new-conv-btn") {
          row += node.getBoundingClientRect().width;
          continue;
        }
        const label = document.createRange();
        label.selectNodeContents(node);
        const own = getComputedStyle(node);
        row += Math.max(px(own.minWidth), label.getBoundingClientRect().width
          + px(own.paddingLeft) + px(own.paddingRight) + px(own.borderLeftWidth) + px(own.borderRightWidth));
      }
      const newButton = document.getElementById("new-conv-btn").getBoundingClientRect();
      const install = document.getElementById("install-btn").getBoundingClientRect();
      return {
        row: Math.ceil(row),
        drawer: Math.round(document.getElementById("sidebar").getBoundingClientRect().width),
        install: shown(document.getElementById("install-btn")),
        installButton: { width: install.width, height: install.height },
        newButton: { width: newButton.width, height: newButton.height },
      };
    });
  }

  test.describe("a phone", () => {
    test.use(PIXEL_7);

    test("New, then three icons of 44 px or more, ⬇ as large, the count on the icon, one row", async ({ page }, testInfo) => {
      await openApp(page);
      const head = await showHead(page);
      // First, so the same step takes the "before" picture on an older build.
      await head.screenshot({ path: testInfo.outputPath("sidebar-header-phone.png") });
      await expectNames(page);
      const facts = await measure(page);
      expect(facts.newLabel).toBe(NEW_PHONE);
      for (const { id } of BUTTONS) {
        const button = facts.buttons[id];
        expect(button.icon, id).toBe(true);
        expect(button.word, `${id}: icon only`).toBe(false);
        expect(button.width, `${id} width`).toBeGreaterThanOrEqual(44);
        expect(button.height, `${id} height`).toBeGreaterThanOrEqual(44);
      }
      expect(facts.badge).toEqual({ text: "3", shown: true, inside: true });
      const fit = await rowAndDrawer(page);
      expect(fit.install, "⬇ shown").toBe(true);
      expect(fit.installButton.width, "⬇ width").toBeGreaterThanOrEqual(44);
      expect(fit.installButton.height, "⬇ height").toBeGreaterThanOrEqual(44);
      expect(facts.rows).toBe(1);
      expect(facts.outside).toEqual([]);
      expect(facts.scrolls).toBe(false);
    });
  });

  test.describe("wider", () => {
    test.use({ viewport: WIDE });

    test("1280 on first open: + New Chat, an icon and a word each, the count beside the word, one row", async ({ page }, testInfo) => {
      await openApp(page);
      const head = await showHead(page);
      // First, so the same step takes the "before" picture on an older build.
      await head.screenshot({ path: testInfo.outputPath("sidebar-header-wide.png") });
      await expectNames(page);
      const facts = await measure(page);
      expect(facts.newLabel).toBe(NEW_WIDE);
      for (const { id } of BUTTONS) {
        expect(facts.buttons[id].icon, id).toBe(true);
        expect(facts.buttons[id].word, id).toBe(true);
      }
      expect(facts.badge).toEqual({ text: "3", shown: true, inside: true });
      expect(facts.rows).toBe(1);
      expect(facts.outside).toEqual([]);
      expect(facts.scrolls).toBe(false);
    });

    test("681 to 1280: one form, one row and nothing out of the sidebar at every width; W at 1280", async ({ page }, testInfo) => {
      await page.setViewportSize(NARROWEST_WIDE);
      await openApp(page);
      await showHead(page);
      const forms = [];
      for (let width = NARROWEST_WIDE.width; ; width = Math.min(WIDE.width, width + (width < 800 ? 10 : 50))) {
        await page.setViewportSize({ width, height: NARROWEST_WIDE.height });
        await settled(page);
        const now = await measure(page);
        const words = BUTTONS.map(({ id }) => now.buttons[id].word);
        expect(new Set(words).size, `${width} px: one form`).toBe(1);
        expect(now.rows, `${width} px: one row`).toBe(1);
        expect(now.outside, `${width} px`).toEqual([]);
        expect(now.scrolls, `${width} px`).toBe(false);
        forms.push(`${width}:${(await state(page)).form}`);
        if (width === WIDE.width) break;
      }
      for (const width of SHOT_WIDTHS) {
        await page.setViewportSize({ width, height: NARROWEST_WIDE.height });
        await settled(page);
        await page.locator("#sidebar .sidebar-header").screenshot({ path: testInfo.outputPath(`sidebar-header-${width}.png`) });
      }
      testInfo.annotations.push({ type: "forms", description: forms.join(" ") });
      console.log(`sidebar head by window: ${forms.join(" ")}`);
      expect(forms.at(-1)).toBe(`${WIDE.width}:W`);
    });

    test("720 to 660 and back, twice: the list takes the phone breakpoint at once, no easing either way", async ({ page }) => {
      await page.setViewportSize({ width: 720, height: WIDE.height });
      await openApp(page);
      await showHead(page);
      // The sidebar's slide and width two frames after the resize.
      const easing = () => page.evaluate(() => new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const sidebar = document.getElementById("sidebar");
          resolve(sidebar.getAnimations().map((animation) => animation.transitionProperty)
            .filter((property) => ["width", "min-width", "flex-basis", "transform"].includes(property)));
        }));
      }));
      for (const width of [660, 720, 660, 720]) {
        await page.setViewportSize({ width, height: WIDE.height });
        expect(await easing(), `${width} px: at once`).toEqual([]);
        await settled(page);
      }
    });

    test("681 at font scale 1.5: I, one row, the list I's row, wider than half the window", async ({ page }) => {
      await page.setViewportSize(NARROWEST_WIDE);
      await page.addInitScript(() => { window.localStorage.setItem("copilot_font_scale", "1.5"); });
      await openApp(page);
      await showHead(page);
      const now = await state(page);
      const fit = await rowAndDrawer(page);
      const facts = await measure(page);
      console.log(`sidebar head, 681 px at 1.5: list ${now.list} px, I's row ${fit.row} px`);
      expect(now.form).toBe("I");
      expect(facts.rows, "one row").toBe(1);
      expect(facts.outside).toEqual([]);
      expect(facts.scrolls).toBe(false);
      expect(now.list, `I's row ${fit.row} px`).toBeGreaterThanOrEqual(fit.row);
      expect(now.list, "past half the window").toBeGreaterThan(340);
    });

    test("1920, the list caught on W's edge: seven more questions, W holds in every frame, the list widens with the count; withdrawn, back on W's edge", async ({ page }) => {
      await page.setViewportSize({ width: 1920, height: WIDE.height });
      await openApp(page);
      await showHead(page);
      await watchHead(page);
      const start = await state(page);
      expect(start.form, "first open: W").toBe("W");
      // A drag that ends caught on W's edge stores that width.
      const seen = await dragList(page, [start.list + 30, start.list + 6]);
      expect(seen.at(-1), seen.join(" ")).toBe(`${start.list}:W`);
      await settled(page);
      await page.evaluate(() => window.__head.reset());

      const added = [];
      try {
        for (let n = 4; n <= 10; n += 1) {
          const asked = await api("/api/remote-relays/tool", { method: "POST", body: { conversationId, action: "ask", args: { question: `Mulch bed ${n}?` } } });
          expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
          added.push(asked.payload.question_id);
        }
        await expect(page.locator("#inbox-count")).toHaveText("10", { timeout: 20_000 });
        await settled(page);
        const grown = await state(page);
        const fit = await rowAndDrawer(page);
        const facts = await measure(page);
        console.log(`sidebar head, 1920 at W: list ${start.list} px at "3", ${grown.list} px at "10" (row ${fit.row} px)`);
        const frames = await watched(page);
        expect(frames.changes, "W in every frame").toEqual([`W@${start.list}`]);
        // The list takes the count's width at once (only a toggle eases it),
        // so no frame paints the new row in the old width; the step to "100"
        // below watches that with the easing slowed.
        expect(frames.maxRows, "one row in every frame").toBe(1);
        expect(grown.form, "W holds").toBe("W");
        expect(grown.list, "the list widens with the count").toBeGreaterThan(start.list);
        expect(grown.list, `W's row ${fit.row} px`).toBeGreaterThanOrEqual(fit.row);
        expect(facts.newLabel).toBe(NEW_WIDE);
        for (const { id } of BUTTONS) expect(facts.buttons[id].word, id).toBe(true);
        expect(facts.badge).toEqual({ text: "10", shown: true, inside: true });
        expect(facts.rows).toBe(1);
        expect(facts.outside).toEqual([]);
        expect(facts.scrolls).toBe(false);
      } finally {
        for (const id of added) {
          const withdrawn = await api("/api/remote-relays/tool", { method: "POST", body: { conversationId, action: "withdraw", args: { question_id: id } } });
          expect(withdrawn.status, JSON.stringify(withdrawn.payload)).toBe(200);
        }
      }
      await expect(page.locator("#inbox-count")).toHaveText("3", { timeout: 20_000 });
      await settled(page);
      expect(await state(page), "back on W's edge").toEqual(start);
      expect((await watched(page)).maxRows, "one row in every frame, back down").toBe(1);
    });

    test("1920, caught on W's edge at \"10\": the count steps to \"100\", W on one row in every frame, the list wider at once; shut and open still ease", async ({ page }) => {
      await page.setViewportSize({ width: 1920, height: WIDE.height });
      await openApp(page);
      await showHead(page);
      await watchHead(page);
      const start = await state(page);
      expect(start.form, "first open: W").toBe("W");
      const added = [];
      try {
        for (let n = 4; n <= 10; n += 1) {
          const asked = await api("/api/remote-relays/tool", { method: "POST", body: { conversationId, action: "ask", args: { question: `Edge bed ${n}?` } } });
          expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
          added.push(asked.payload.question_id);
        }
        await expect(page.locator("#inbox-count")).toHaveText("10", { timeout: 20_000 });
        await settled(page);
        const before = await state(page);
        const seen = await dragList(page, [before.list + 30, before.list + 6]);
        expect(seen.at(-1), seen.join(" ")).toBe(`${before.list}:W`);
        await settled(page);
        const ten = await state(page);

        // Eased 20× slower, a width that eases in would paint the wider row
        // wrapped for seconds. One conversation may hold 20 asks: the step to
        // "100" is the badge's own (the next refresh sets it back).
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Animation.enable");
        await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.05 });
        await page.evaluate(() => window.__head.reset());
        await page.evaluate(() => { document.getElementById("inbox-count").textContent = "100"; });
        await settled(page);
        const hundred = await state(page);
        const frames = await watched(page);
        console.log(`sidebar head, 1920 at W: ${ten.list} px at "10", ${hundred.list} px at "100", ${frames.maxRows} row(s) at most`);
        expect(frames.changes, "W in every frame").toEqual([`W@${ten.list}`]);
        expect(frames.maxRows, "one row in every frame").toBe(1);
        expect(hundred.form, "W holds").toBe("W");
        expect(hundred.list, "the list widens with the count").toBeGreaterThan(ten.list);

        // Shut and open: the sidebar's width eases to its end, as before. No
        // count changes while it eases here; that a toggle keeps easing through
        // one is store.js's toggle flag (sidebar-header-fit.test.mjs).
        const toggle = () => page.evaluate(() => new Promise((resolve) => {
          const sidebar = document.getElementById("sidebar");
          const done = (event) => { if (event.propertyName === "width") resolve(event.type); };
          sidebar.addEventListener("transitionend", done);
          sidebar.addEventListener("transitioncancel", done);
          document.getElementById("sidebar-toggle").click();
          requestAnimationFrame(() => requestAnimationFrame(() => {
            if (!sidebar.getAnimations().some((animation) => animation.transitionProperty === "width")) resolve("no easing");
          }));
        }));
        expect(await toggle(), "shutting eases").toBe("transitionend");
        await settled(page);
        expect(await toggle(), "opening eases").toBe("transitionend");
        await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
        await settled(page);
        expect((await state(page)).form, "open again: W").toBe("W");
      } finally {
        for (const id of added) {
          const withdrawn = await api("/api/remote-relays/tool", { method: "POST", body: { conversationId, action: "withdraw", args: { question_id: id } } });
          expect(withdrawn.status, JSON.stringify(withdrawn.payload)).toBe(200);
        }
      }
      await expect(page.locator("#inbox-count")).toHaveText("3", { timeout: 20_000 });
    });

    test("1920, caught on W's edge at \"3\", the page shut: seven more questions, opened again at \"10\", W, the list on W's edge", async ({ page }) => {
      await page.setViewportSize({ width: 1920, height: WIDE.height });
      await openApp(page);
      await showHead(page);
      await watchHead(page);
      const start = await state(page);
      expect(start.form, "first open: W").toBe("W");
      const seen = await dragList(page, [start.list + 30, start.list + 6]);
      expect(seen.at(-1), seen.join(" ")).toBe(`${start.list}:W`);
      await settled(page);
      await page.goto("about:blank");

      const added = [];
      try {
        for (let n = 4; n <= 10; n += 1) {
          const asked = await api("/api/remote-relays/tool", { method: "POST", body: { conversationId, action: "ask", args: { question: `Weed path ${n}?` } } });
          expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
          added.push(asked.payload.question_id);
        }
        await openApp(page, "10");
        await showHead(page);
        const again = await state(page);
        const fit = await rowAndDrawer(page);
        const facts = await measure(page);
        console.log(`sidebar head, 1920 opened again: list ${start.list} px at "3", ${again.list} px at "10" (row ${fit.row} px)`);
        expect(again.form, "W holds").toBe("W");
        expect(again.list, "the list widens with the count").toBeGreaterThan(start.list);
        expect(again.list, `W's row ${fit.row} px`).toBeGreaterThanOrEqual(fit.row);
        expect(facts.newLabel).toBe(NEW_WIDE);
        expect(facts.badge).toEqual({ text: "10", shown: true, inside: true });
        expect(facts.rows).toBe(1);
      } finally {
        for (const id of added) {
          const withdrawn = await api("/api/remote-relays/tool", { method: "POST", body: { conversationId, action: "withdraw", args: { question_id: id } } });
          expect(withdrawn.status, JSON.stringify(withdrawn.payload)).toBe(200);
        }
      }
    });

    for (const width of [1920, 1280, 1024]) {
      for (const scale of width === 1024 ? [1.5] : [1, 1.5]) {
        // At 1280 and 1.5 W's row (about 530 px with "10") fits in half the
        // window. At 1024 and 1.5 it is wider than half (512): W is out of
        // reach, while S's row (about 490 px) still fits.
        const last = width === 1024 && scale === 1.5;
        const capped = last;
        const half = width / 2;
        test(`${width} px at font scale ${scale}: ${capped ? "W out of reach, the list opens at half in S; " : ""}a drag down and back up, one form change per edge, the catch at ${capped ? "S's edge" : "W's and S's edges"}, one row${last ? "; ten questions at the narrowest" : ""}`, async ({ page }, testInfo) => {
          await page.setViewportSize({ width, height: WIDE.height });
          if (scale !== 1) await page.addInitScript((value) => { window.localStorage.setItem("copilot_font_scale", value); }, String(scale));
          let count = "3";
          if (last) {
            for (let n = 4; n <= 10; n += 1) {
              const asked = await api("/api/remote-relays/tool", { method: "POST", body: { conversationId, action: "ask", args: { question: `Weed bed ${n}?` } } });
              expect(asked.status, JSON.stringify(asked.payload)).toBe(200);
            }
            count = "10";
          }
          await openApp(page, count);
          await showHead(page);
          await watchHead(page);
          const shot = (name) => width === 1920 && scale === 1
            && page.locator("#sidebar .sidebar-header").screenshot({ path: testInfo.outputPath(`sidebar-header-1920-${name}.png`) });
          const start = await state(page);
          if (capped) expect(start, "first open: S, the list at half the window").toEqual({ form: "S", list: half });
          else expect(start.form, "first open: W, the list at W's width").toBe("W");

          // Down to the narrowest, 4 px a move: W (where in reach), S, I, each once; one row in every frame.
          const down = [];
          for (let list = start.list; list > 100; list -= 4) down.push(list);
          await dragList(page, [...down, 0]);
          await settled(page);
          const downward = await watched(page);
          expect(downward.changes.map((change) => change[0]), `down: ${downward.changes.join(" ")}`).toEqual(capped ? ["S", "I"] : ["W", "S", "I"]);
          expect(downward.maxRows, "down: one row in every frame").toBe(1);

          // The narrowest list is I's row: the buttons alone, 44 px targets.
          const narrowest = await state(page);
          const fit = await rowAndDrawer(page);
          expect(narrowest.form).toBe("I");
          expect(narrowest.list, `I's row ${fit.row} px`).toBeGreaterThanOrEqual(fit.row);
          expect(narrowest.list, `I's row ${fit.row} px`).toBeLessThanOrEqual(fit.row + 8);
          const atMin = await measure(page);
          expect(atMin.newLabel).toBe(NEW_PHONE);
          expect(fit.newButton.width, "New width").toBeGreaterThanOrEqual(44);
          for (const { id } of BUTTONS) {
            expect(atMin.buttons[id].word, `${id}: icon only`).toBe(false);
            expect(atMin.buttons[id].width, `${id} width`).toBeGreaterThanOrEqual(44);
            expect(atMin.buttons[id].height, `${id} height`).toBeGreaterThanOrEqual(44);
          }
          expect(atMin.rows).toBe(1);
          expect(atMin.outside).toEqual([]);
          expect(atMin.scrolls).toBe(false);
          expect(atMin.badge).toEqual({ text: count, shown: true, inside: true });
          const clipped = await page.locator("#inbox-count").evaluate((node) => node.scrollWidth > node.clientWidth + 0.5 || node.scrollHeight > node.clientHeight + 0.5);
          expect(clipped, "the count whole").toBe(false);
          await shot("I");

          // Back up, 4 px a move: I, S, W (where in reach), each once, each
          // landing on its edge (the catch); W's edge is the width the list
          // opened at. Out of reach, the list stops at half in S.
          await page.evaluate(() => window.__head.reset());
          const up = [];
          for (let list = narrowest.list; list <= start.list + 120; list += 4) up.push(list);
          await dragList(page, up);
          await settled(page);
          const upward = await watched(page);
          expect(upward.changes.map((change) => change[0]), `up: ${upward.changes.join(" ")}`).toEqual(capped ? ["I", "S"] : ["I", "S", "W"]);
          expect(upward.maxRows, "up: one row in every frame").toBe(1);
          const edgeS = Number(upward.changes[1].split("@")[1]);
          const edgeW = capped ? 0 : Number(upward.changes[2].split("@")[1]);
          if (capped) expect(await state(page), "W out of reach: half the window, S").toEqual({ form: "S", list: half });
          else expect(edgeW, "the catch lands on W's edge").toBe(start.list);
          testInfo.annotations.push({ type: "edges", description: `I ${narrowest.list}, S ${edgeS}, W ${capped ? `over ${half}` : edgeW} px` });
          console.log(`sidebar head, ${width} px at ${scale}: I ${narrowest.list}, S ${edgeS}, W ${capped ? `over ${half}` : edgeW} px`);
          // S has room of its own between the two catches: a step past one
          // catch's let-go is not in the other's catch.
          const far = LET_GO_PX + 1;
          if (!capped) expect(edgeW - edgeS, "S's span").toBeGreaterThan(far + CATCH_PX);
          expect(edgeS - narrowest.list, "I's span").toBeGreaterThan(far);

          // Out of reach of W, S's edge may sit right under half the window:
          // the catch from below, and back down past its let-go; then up to
          // half. The steps follow the measured edge and half the window;
          // the one limit is S's edge at or under half (else no S at half).
          if (capped) {
            const room = half - edgeS;
            testInfo.annotations.push({ type: "S's edge under half the window", description: `${room} px` });
            expect(room, `S's edge ${edgeS} px, half the window ${half} px`).toBeGreaterThanOrEqual(0);
            const below = edgeS - far;
            const seen = await dragList(page, [below, edgeS - 6, below, half + 100]);
            const expected = [[below, "I"], [edgeS, "S"], [below, "I"], [half, "S"]];
            seen.forEach((step, i) => {
              const [list, form] = step.split(":");
              expect(form, `S edge ${edgeS}, step ${i}: ${seen.join(" ")}`).toBe(expected[i][1]);
              expect(Math.abs(Number(list) - expected[i][0]), `S edge, step ${i} (${list})`).toBeLessThanOrEqual(expected[i][0] === edgeS ? 0 : 1);
            });
            await settled(page);
            const there = await measure(page);
            expect(there.newLabel, "S at half").toBe(NEW_SHORT);
            for (const { id } of BUTTONS) expect(there.buttons[id].word, `S at half: ${id}`).toBe(true);
            expect(there.rows, "S at half: one row").toBe(1);
            expect(there.outside, "S at half").toEqual([]);
            expect(there.scrolls, "S at half").toBe(false);
            expect((await watched(page)).maxRows, "the catch: one row in every frame").toBe(1);
            return;
          }

          // Near each edge, from either side, the drag catches on it and
          // holds; past the let-go it lets go.
          for (const [edge, above, below, name, label] of [[edgeW, "W", "S", "W", NEW_WIDE], [edgeS, "S", "I", "S", NEW_SHORT]]) {
            const seen = await dragList(page, [edge + far, edge + 6, edge - 6, edge - far, edge - 6, edge + 6, edge + far, edge]);
            const expected = [[edge + far, above], [edge, above], [edge, above], [edge - far, below], [edge, above], [edge, above], [edge + far, above], [edge, above]];
            seen.forEach((step, i) => {
              const [list, form] = step.split(":");
              const [wanted, wantedForm] = expected[i];
              expect(form, `${name} edge ${edge}, step ${i}: ${seen.join(" ")}`).toBe(wantedForm);
              if (wanted === edge) expect(Number(list), `${name} edge, step ${i}: caught`).toBe(edge);
              else expect(Math.abs(Number(list) - wanted), `${name} edge, step ${i}: let go (${list})`).toBeLessThanOrEqual(1);
            });
            await settled(page);
            const there = await measure(page);
            expect(there.newLabel, `${name} edge`).toBe(label);
            for (const { id } of BUTTONS) expect(there.buttons[id].word, `${name} edge: ${id}`).toBe(true);
            expect(there.rows, `${name} edge: one row`).toBe(1);
            expect(there.outside, `${name} edge`).toEqual([]);
            expect(there.scrolls, `${name} edge`).toBe(false);
            await shot(name);
          }
          expect((await watched(page)).maxRows, "the catches: one row in every frame").toBe(1);
        });
      }
    }
  });

  test.describe("a phone at the largest font", () => {
    test.use(PIXEL_7);

    for (const [name, size] of [["Pixel 7", null], ["360 px", { width: 360, height: 780 }], ["320 px", { width: 320, height: 640 }]]) {
      test(`${name}: New, ⬇ and the three icons on one row, targets of 44 px or more, the count whole in its button, nothing out of the drawer`, async ({ page }, testInfo) => {
        if (size) await page.setViewportSize(size);
        await page.addInitScript(() => { window.localStorage.setItem("copilot_font_scale", "1.5"); });
        await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
        await page.waitForFunction(() => typeof window.toggleInboxView === "function");
        await expect(page.locator("#inbox-count")).toHaveText(/^\d+$/, { timeout: 20_000 });
        const head = await showHead(page);
        await head.screenshot({ path: testInfo.outputPath(`sidebar-header-1.5-phone-${size ? size.width : "pixel-7"}.png`) });
        const fit = await rowAndDrawer(page);
        testInfo.annotations.push({ type: "row / drawer", description: `${fit.row} / ${fit.drawer} px (⬇ ${fit.install ? "shown" : "hidden"})` });
        console.log(`sidebar head, ${name} at 1.5: row ${fit.row} px, drawer ${fit.drawer} px, ⬇ ${fit.install ? "shown" : "hidden"}`);
        const facts = await measure(page);
        expect(facts.newLabel).toBe(NEW_PHONE);
        expect(fit.install, "⬇ shown").toBe(true);
        expect(fit.newButton.width, "New width").toBeGreaterThanOrEqual(44);
        expect(fit.newButton.height, "New height").toBeGreaterThanOrEqual(44);
        expect(fit.installButton.width, "⬇ width").toBeGreaterThanOrEqual(44);
        expect(fit.installButton.height, "⬇ height").toBeGreaterThanOrEqual(44);
        for (const { id } of BUTTONS) {
          expect(facts.buttons[id].word, `${id}: icon only`).toBe(false);
          expect(facts.buttons[id].width, `${id} width`).toBeGreaterThanOrEqual(44);
          expect(facts.buttons[id].height, `${id} height`).toBeGreaterThanOrEqual(44);
        }
        expect(facts.badge.shown, "the count shown").toBe(true);
        expect(facts.badge.inside, `the count "${facts.badge.text}" inside its button`).toBe(true);
        const clipped = await page.locator("#inbox-count").evaluate((node) => node.scrollWidth > node.clientWidth + 0.5 || node.scrollHeight > node.clientHeight + 0.5);
        expect(clipped, "the count whole").toBe(false);
        expect(facts.rows, `one row (row ${fit.row} px, drawer ${fit.drawer} px)`).toBe(1);
        expect(facts.outside).toEqual([]);
        expect(facts.scrolls).toBe(false);
        expect(fit.row).toBeLessThanOrEqual(fit.drawer);
      });
    }
  });
});

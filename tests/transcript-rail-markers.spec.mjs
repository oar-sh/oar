import { expect, test } from "@playwright/test";
import { relayToken } from "./e2e-env.mjs";
import { attemptOf, bootstrapConversation, createFakeWorker, respondAsWorker, settleFakeWorkers } from "./helpers/fake-worker.mjs";

// No turn a fake worker still holds outlives this file.
test.afterAll(() => settleFakeWorkers());

// The dots beside the scrollbar, end to end without a model: the spec queues
// messages with POST /api/message (an agent's prompt carries its `origin`),
// takes them off the queue and answers them as the session's worker
// (helpers/fake-worker.mjs), and streams a reply with POST /api/stream.
//
// - Each message you sent has a dark green dot at its row's share of the
//   scroll height; an agent's prompt has none.
// - While a reply streams in and grows by several screens, the dots move with
//   it before the turn ends, and the reader who follows the end stays there.
// - The rail covers no message text, the ⌄ button or the composer, on a phone
//   and on a desktop.
// - With nothing to mark, the rail stays hidden.

const FILLER = "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ";
const AGENT_ORIGIN = {
  relayId: "relay-fixture-rail",
  relayName: "rail-test",
  conversationId: "conv-fixture-rail-lead",
  conversationTitle: "weekly summary",
  model: "claude-fixture",
  hops: 1,
};
const DEVICES = {
  desktop: { viewport: { width: 1280, height: 860 } },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
};
// Percent of the scroll height a dot may be off its row.
const TOLERANCE = 0.5;

function createRelay(request) {
  const headers = { Authorization: `Bearer ${relayToken()}` };
  let conversationId = "";
  let ownerSessionId = "";

  async function ensureConversation(title) {
    if (!conversationId) conversationId = await bootstrapConversation({ title });
    return conversationId;
  }

  async function queue(text, extra = {}) {
    await ensureConversation(text);
    const queued = await request.post("/api/message", {
      headers,
      data: { text, relayMode: "agent", model: "gpt-5.4-mini", conversationId, ...extra },
    });
    expect(queued.ok(), await queued.text()).toBeTruthy();
    const body = await queued.json();
    if (!ownerSessionId) ownerSessionId = String(body.ownerSessionId || "");
    return String(body.messageId);
  }

  async function dequeue(messageId) {
    await createFakeWorker({ sessionId: ownerSessionId || conversationId, conversationId }).take(messageId);
  }

  async function answer(messageId, text) {
    const answered = await respondAsWorker(messageId, { conversationId, text, model: "gpt-5.4-mini", mode: "agent" });
    expect(answered.ok, JSON.stringify(answered.payload)).toBeTruthy();
  }

  async function turn(text, reply = `Answer to ${text}. ${FILLER.repeat(3)}`, extra = {}) {
    const messageId = await queue(text, extra);
    await dequeue(messageId);
    await answer(messageId, reply);
    return messageId;
  }

  async function stream(messageId, text) {
    const streamed = await request.post("/api/stream", {
      headers,
      data: { ...attemptOf(messageId), messageId, conversationId, text, mode: "agent", done: false },
    });
    expect(streamed.ok(), await streamed.text()).toBeTruthy();
  }

  async function cleanup() {
    if (!conversationId) return;
    const worker = createFakeWorker({ sessionId: ownerSessionId || conversationId, conversationId });
    for (const held of worker.holding) {
      await worker.respond(held, { text: "cleanup", model: "gpt-5.4-mini", mode: "agent" }).catch(() => {});
    }
    await request.delete(`/api/conversation/${encodeURIComponent(conversationId)}`, { headers }).catch(() => {});
  }

  return {
    ensureConversation, queue, dequeue, answer, turn, stream, cleanup,
    get conversationId() { return conversationId; },
  };
}

async function openConversation(page, conversationId) {
  await page.addInitScript((id) => localStorage.setItem("copilot_last_conv", id), conversationId);
  await page.goto(`/?token=${encodeURIComponent(relayToken())}`);
  await page.waitForLoadState("networkidle");
}

// The green dots and where the rows they stand for sit.
function railState(page, ownIds) {
  return page.evaluate((ids) => {
    const el = document.getElementById("messages");
    const rail = document.getElementById("transcript-separator-rail");
    const rows = ids
      .map((id) => el.querySelector(`:scope > .msg[data-message-id="${id}"]`))
      .filter(Boolean);
    const dots = rail ? [...rail.querySelectorAll(".transcript-rail-dot.is-mine")] : [];
    return {
      hidden: !rail || rail.hidden || getComputedStyle(rail).display === "none",
      rows: rows.length,
      expected: rows.map((row) => (row.offsetTop / el.scrollHeight) * 100),
      dots: dots.map((dot) => parseFloat(dot.style.top)),
      titles: dots.map((dot) => dot.title),
      colour: dots[0] ? getComputedStyle(dots[0]).backgroundColor : "",
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      distance: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop),
    };
  }, ownIds);
}

function dotsMatchRows(state) {
  if (state.dots.length !== state.expected.length) return false;
  return state.expected.every((top, index) => Math.abs(state.dots[index] - top) <= TOLERANCE);
}

async function expectDotsOnRows(page, ownIds) {
  await expect.poll(async () => dotsMatchRows(await railState(page, ownIds)), { timeout: 5_000 }).toBe(true);
}

async function expectAtBottom(page) {
  await expect.poll(async () => (await railState(page, [])).distance, { timeout: 5_000 }).toBeLessThanOrEqual(1);
}

// Boxes that only touch (the rail starts where the padding starts) do not
// count; a quarter pixel absorbs subpixel rounding.
function intersects(a, b) {
  const slack = 0.25;
  return a.left < b.right - slack && b.left < a.right - slack && a.top < b.bottom - slack && b.top < a.bottom - slack;
}

// The boxes the rail must stay clear of: the bubbles in view with every line
// and row in them, the ⌄ button when shown, and the composer.
function layoutBoxes(page) {
  return page.evaluate(() => {
    const box = (rect) => ({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
    const rail = document.getElementById("transcript-separator-rail");
    const text = [];
    for (const bubble of document.querySelectorAll("#messages > .msg .msg-bubble")) {
      // The bubble's own edge counts as well as the lines and rows in it.
      const edge = bubble.getBoundingClientRect();
      if (edge.bottom > 0 && edge.top < innerHeight) text.push(box(edge));
      const range = document.createRange();
      range.selectNodeContents(bubble);
      for (const rect of range.getClientRects()) {
        if (rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight) text.push(box(rect));
      }
    }
    const button = document.getElementById("jump-to-bottom-btn");
    const buttonShown = !!button && getComputedStyle(button).display !== "none" && button.getBoundingClientRect().width > 0;
    return {
      rail: box(rail.getBoundingClientRect()),
      text,
      button: buttonShown ? box(button.getBoundingClientRect()) : null,
      composer: box(document.getElementById("input-area").getBoundingClientRect()),
    };
  });
}

async function expectRailCoversNothing(page) {
  const boxes = await layoutBoxes(page);
  expect(boxes.text.length).toBeGreaterThan(0);
  expect(boxes.text.filter((rect) => intersects(rect, boxes.rail))).toEqual([]);
  expect(intersects(boxes.composer, boxes.rail)).toBe(false);
  return boxes;
}

for (const [name, device] of Object.entries(DEVICES)) {
  test.describe(name, () => {
    test.use(device);

    test("your messages have dark green dots at their rows, an agent's prompt none, and the rail covers nothing", async ({ page, request }) => {
      test.setTimeout(120_000);
      const relay = createRelay(request);
      try {
        const own = [];
        for (let index = 0; index < 4; index += 1) own.push(await relay.turn(`Question ${index}. ${FILLER}`));
        const prompt = await relay.turn("report builder: list the totals", `Totals: 42 rows. ${FILLER.repeat(3)}`, { origin: AGENT_ORIGIN });
        for (let index = 4; index < 7; index += 1) own.push(await relay.turn(`Question ${index}. <b>not bold</b> ${FILLER}`));
        await openConversation(page, relay.conversationId);
        await expect(page.locator(`#messages > .msg[data-message-id="${prompt}"]`)).toHaveCount(1);

        await expectDotsOnRows(page, own);
        const state = await railState(page, own);
        expect(state.hidden).toBe(false);
        expect(state.rows).toBe(own.length);
        // Dark green on the dark theme, a deeper one on the light theme.
        expect(["rgb(35, 134, 54)", "rgb(17, 99, 41)"]).toContain(state.colour);
        expect(state.titles[0].startsWith("Question 0. Lorem ipsum")).toBe(true);
        expect(state.titles[0].endsWith("…")).toBe(true);
        expect(state.titles[4].startsWith("Question 4.")).toBe(true);
        for (const title of state.titles) expect(title.length).toBeLessThanOrEqual(60);
        await expect(page.locator("#transcript-separator-rail")).toHaveAttribute("aria-hidden", "true");
        await expect(page.locator("#transcript-separator-rail .transcript-rail-dot b")).toHaveCount(0);

        // At the end, and two screens up with the ⌄ button shown.
        await page.evaluate(() => { const el = document.getElementById("messages"); el.scrollTop = el.scrollHeight; });
        await expectAtBottom(page);
        await expectRailCoversNothing(page);
        await page.evaluate(() => {
          const el = document.getElementById("messages");
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight * 3);
        });
        await expect(page.locator("#jump-to-bottom-btn")).toBeVisible();
        const boxes = await expectRailCoversNothing(page);
        expect(boxes.button).not.toBeNull();
        expect(intersects(boxes.button, boxes.rail)).toBe(false);
      } finally {
        await relay.cleanup();
      }
    });

    test("while a reply streams in, the dots follow it before the turn ends and the end stays in view", async ({ page, request }) => {
      test.setTimeout(120_000);
      const relay = createRelay(request);
      try {
        const own = [];
        for (let index = 0; index < 5; index += 1) own.push(await relay.turn(`Question ${index}. ${FILLER}`));
        await openConversation(page, relay.conversationId);
        await expect(page.locator("#messages > .msg[data-message-id]")).toHaveCount(10);
        await page.evaluate(() => { const el = document.getElementById("messages"); el.scrollTop = el.scrollHeight; });
        await expectAtBottom(page);

        const running = await relay.queue("Write the long report");
        own.push(running);
        await relay.dequeue(running);
        await expect(page.locator("#thinking-indicator")).toHaveCount(1);
        await expectDotsOnRows(page, own);
        const before = await railState(page, own);
        const live = page.locator("#thinking-stream");

        // Parts until the page has grown by more than three screens, however
        // tall the font sets a part; the cap only stops a runaway.
        let reply = "";
        let grown = 0;
        for (let part = 1; part <= 40 && grown <= before.clientHeight * 3; part += 1) {
          reply += `Part ${part} of the report. ${FILLER.repeat(5)}\n\n`;
          await relay.stream(running, reply);
          await expect(live).toContainText(`Part ${part} of the report.`);
          await expectAtBottom(page);
          await expectDotsOnRows(page, own);
          grown = (await railState(page, own)).scrollHeight - before.scrollHeight;
        }

        const during = await railState(page, own);
        // Grown by several screens, still running, and every dot moved up
        // with it: the share of each row shrank.
        expect(during.scrollHeight - before.scrollHeight).toBeGreaterThan(before.clientHeight * 3);
        await expect(page.locator("#thinking-indicator")).toHaveCount(1);
        expect(during.dots.at(-1)).toBeLessThan(before.dots.at(-1) - 5);
        expect(during.dots[1]).toBeLessThan(before.dots[1]);
        await expect(page.locator("#jump-to-bottom-btn")).toBeHidden();

        await relay.answer(running, `${reply}The report is done.`);
        await expect(page.locator("#messages .msg.assistant").last()).toContainText("The report is done.");
        await expectAtBottom(page);
        await expectDotsOnRows(page, own);
      } finally {
        await relay.cleanup();
      }
    });

    test("with nothing to mark, the rail stays hidden", async ({ page, request }) => {
      test.setTimeout(60_000);
      const relay = createRelay(request);
      try {
        await relay.ensureConversation("An empty conversation");
        await openConversation(page, relay.conversationId);
        await page.waitForTimeout(600);
        const state = await railState(page, []);
        expect(state.hidden).toBe(true);
        expect(state.dots).toEqual([]);
      } finally {
        await relay.cleanup();
      }
    });
  });
}

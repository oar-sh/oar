import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import { escapeRe, tEn } from "./i18n-en.mjs";

import { startRelayServer } from "./relay-server-harness.mjs";
import { apiOf } from "./helpers/browser-signin.mjs";
import { BOT_VIEW_KEYS, botViewKeys } from "./helpers/bot-view-keys.mjs";
import { FAKE_TELEGRAM_CHAT_ID, FAKE_TELEGRAM_TOKEN, FAKE_TELEGRAM_TOKEN_ROTATED, startFakeTelegram } from "./fake-telegram-api.mjs";
import { telegramFakeOverrides } from "./telegram-fake-preload.mjs";

/**
 * Settings → Bots, end to end (docs/plans/bot-interface.md, slice 3), on a
 * relay of its own whose bots talk to a fake Telegram
 * (tests/fake-telegram-api.mjs, through tests/telegram-fake-preload.mjs):
 * the relay's routes, its token check, its poll and its chat link are the
 * real ones; only Telegram is the fake. Nothing here reaches a network.
 *
 * - Add a bot: the token field is a password field, emptied on Add, and the
 *   token is in no storage of the page afterwards; GET /api/bots has the
 *   keys of the service's view (tests/helpers/bot-view-keys.mjs);
 * - Make a start code: the /start command, the t.me link, the expiry; the
 *   fake's user sends it and the chat links ("unlink first");
 * - a refused token stops the poll, with Restart polling;
 * - a flag (Approval cards too), a token replacement, Unlink chat, Remove.
 *
 * No screenshot, video or trace: a token must not end up in a test artefact.
 */

test.use({ screenshot: "off", video: "off", trace: "off", viewport: { width: 1280, height: 800 } });

let telegram = null;
let relay = null;
let api = null;

test.beforeAll(async () => {
  telegram = await startFakeTelegram();
  relay = await startRelayServer({ token: randomUUID(), overrides: telegramFakeOverrides(telegram.baseUrl) });
  api = apiOf(relay);
});

test.afterAll(async () => {
  await relay?.stop();
  await telegram?.stop();
  relay = null;
  telegram = null;
});

async function pageStorage(page) {
  return page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + document.cookie);
}

test("Settings → Bots: add, start code, chat link, poll state, flags, token, unlink, remove", async ({ page }) => {
  page.on("dialog", (dialog) => dialog.accept());

  await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
  await page.waitForFunction(() => typeof window.openSettingsModal === "function");
  await page.evaluate(() => window.openSettingsModal("bots"));
  await expect(page.locator("#settings-panel-bots")).toBeVisible();
  await expect(page.locator("#bots-status")).toHaveText(tEn('bots.list.empty'));

  // Add: a password field, emptied on Add; the relay checks the token with the fake.
  const tokenField = page.locator("#bots-add-token");
  await expect(tokenField).toHaveAttribute("type", "password");
  await page.locator("#bots-add-name").fill("Phone");
  await tokenField.fill(FAKE_TELEGRAM_TOKEN);
  await page.locator('#bots-add-section [data-bot-action="add"]').click();
  const card = page.locator("#bots-list .bots-bot");
  await expect(card).toHaveCount(1);
  await expect(tokenField).toHaveValue("");
  await expect(card.locator(".bots-bot-name")).toHaveText("Phone · @home_test_bot");
  await expect(card.locator(".bots-poll-state")).toHaveText(new RegExp(`^${escapeRe(tEn('bots.poll.running'))}`));
  expect(telegram.calls("getMe").length).toBeGreaterThan(0);
  expect((await pageStorage(page)).includes("TEST-not-a-real")).toBe(false);
  expect((await page.content()).includes("TEST-not-a-real")).toBe(false);

  // The relay's view has the service's keys, and no token.
  const listed = await api("/api/bots");
  expect(listed.status).toBe(200);
  expect(listed.payload.bots).toHaveLength(1);
  expect(botViewKeys(listed.payload.bots[0])).toEqual([...BOT_VIEW_KEYS].sort());
  expect(JSON.stringify(listed.payload).includes("TEST-not-a-real")).toBe(false);
  const botId = listed.payload.bots[0].id;
  await expect(card).toHaveAttribute("data-bot-id", botId);

  // Start code and its link.
  await card.locator('[data-bot-action="code"]').click();
  await expect(card.locator(".bots-code-input")).toHaveValue(/^\/start [A-HJ-NP-Z2-9]{8}$/);
  const code = (await card.locator(".bots-code-input").inputValue()).slice("/start ".length);
  await expect(card.locator(".bots-code-link")).toHaveAttribute("href", `https://t.me/home_test_bot?start=${code}`);
  await expect(card.locator(".bots-code-expiry")).toHaveText(new RegExp(`^${escapeRe(tEn('bots.code.expiryMinutes', { minutes: 'X' }).split('X')[0])}`));

  // The user sends it; the relay links the chat and says so there.
  telegram.pushMessage(`/start ${code}`);
  await expect.poll(() => telegram.calls("sendMessage").map((call) => String(call.body?.chat_id)), { timeout: 15_000 }).toContain(String(FAKE_TELEGRAM_CHAT_ID));
  // The page reads the list again while a code is up.
  await expect(card.locator(".bots-code")).toHaveCount(0, { timeout: 15_000 });
  await expect(card.locator('[data-bot-action="code"]')).toHaveCount(0);
  await expect(card.locator(".bots-chat-state")).toHaveText(tEn('bots.chat.linked'));

  // Telegram refuses the token: the poll stops and says why; Restart polling.
  telegram.refuse(true);
  await expect.poll(async () => (await api("/api/bots")).payload.bots[0].poll.state, { timeout: 15_000 }).toBe("unauthorized");
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("oar:settings-tab-shown", { detail: { tab: "bots" } })));
  await expect(card.locator(".bots-poll-state")).toContainText(tEn('bots.poll.unauthorized'));
  telegram.refuse(false);
  await card.locator('[data-bot-action="restart"]').click();
  await expect(card.locator(".bots-poll-state")).toHaveText(new RegExp(`^${escapeRe(tEn('bots.poll.running'))}`));

  // A flag.
  await card.locator('input[data-flag="forwardErrors"]').check();
  await expect.poll(async () => (await api("/api/bots")).payload.bots[0].flags.forwardErrors).toBe(true);
  await expect(card.locator('input[data-flag="forwardUrgent"]')).toBeChecked();

  // Approval cards: its row, off by default; checked, the relay keeps it.
  const approvals = card.locator('input[data-flag="forwardApprovals"]');
  await expect(approvals).not.toBeChecked();
  await expect(card.locator("label", { hasText: tEn('bots.flag.forwardApprovals') })).toHaveAttribute("title", tEn('bots.flag.forwardApprovalsHelp'));
  await approvals.check();
  await expect.poll(async () => (await api("/api/bots")).payload.bots[0].flags.forwardApprovals).toBe(true);
  expect((await api("/api/bots")).payload.bots[0].flags.forwardErrors).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("oar:settings-tab-shown", { detail: { tab: "bots" } })));
  await expect(approvals).toBeChecked();

  // Language: the last active device by default; a language chosen is kept
  // with the bot's settings, the flags stay as they were.
  const language = card.locator("select[data-bot-locale]");
  await expect(language).toHaveValue("");
  await expect(language.locator("option").first()).toHaveText(tEn('bots.locale.lastDevice'));
  await language.selectOption("de");
  await expect.poll(async () => (await api("/api/bots")).payload.bots[0].locale).toBe("de");
  expect((await api("/api/bots")).payload.bots[0].flags.forwardApprovals).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("oar:settings-tab-shown", { detail: { tab: "bots" } })));
  await expect(language).toHaveValue("de");
  await language.selectOption("");
  await expect.poll(async () => (await api("/api/bots")).payload.bots[0].locale).toBe("");

  // Replace the token: write only, the field emptied; the relay checks it with the fake.
  const replace = card.locator(".bots-replace-token input");
  await expect(replace).toHaveAttribute("type", "password");
  const getMeBefore = telegram.calls("getMe").length;
  await replace.fill(FAKE_TELEGRAM_TOKEN_ROTATED);
  await card.locator('[data-bot-action="token"]').click();
  await expect.poll(() => telegram.calls("getMe").length).toBeGreaterThan(getMeBefore);
  await expect(card.locator(".bots-replace-token input")).toHaveValue("");
  await expect(card.locator(".bots-poll-state")).toHaveText(new RegExp(`^${escapeRe(tEn('bots.poll.running'))}`));
  expect((await pageStorage(page)).includes("TEST-not-a-real")).toBe(false);

  // Unlink, then a code can be made again.
  await card.locator('[data-bot-action="unlink"]').click();
  await expect(card.locator('[data-bot-action="code"]')).toBeVisible();
  expect((await api("/api/bots")).payload.bots[0].chatLinked).toBe(false);

  // Remove.
  await card.locator('[data-bot-action="remove"]').click();
  await expect(card).toHaveCount(0);
  await expect(page.locator("#bots-status")).toHaveText(tEn('bots.list.empty'));
  expect((await api("/api/bots")).payload.bots).toEqual([]);
});

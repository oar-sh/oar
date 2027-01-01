import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import { escapeRe, tEn } from "./i18n-en.mjs";

import { startRelayServer } from "./relay-server-harness.mjs";
import { apiOf } from "./helpers/browser-signin.mjs";
import { FAKE_TELEGRAM_TOKEN, startFakeTelegram } from "./fake-telegram-api.mjs";
import { telegramFakeOverrides } from "./telegram-fake-preload.mjs";

/**
 * A conversation's Telegram bots in its row menu (docs/plans/bot-interface.md,
 * slice 4), on a relay of its own whose bots talk to a fake Telegram
 * (tests/fake-telegram-api.mjs). Nothing here reaches a network.
 *
 * - No bot: the row menu has no bot entries.
 * - One bot: "Link to bot", then the default line and "Unlink from bot"; a
 *   second link is not the default until "Make default for bot"; unlinking
 *   the default hands it to the link left.
 * - Two bots: one entry, "Telegram bots…", opening a menu that lists each
 *   bot with what it is to the conversation, and its actions.
 * - The header's ︙ menu: "Telegram bots…" opens the same list for the
 *   conversation that is open.
 *
 * No screenshot, video or trace: a token must not end up in a test artefact.
 */

const SECOND_TOKEN = "234567:TEST-not-a-real-token-second";

test.use({ screenshot: "off", video: "off", trace: "off", viewport: { width: 1280, height: 800 } });

let telegram = null;
let relay = null;
let api = null;

test.beforeAll(async () => {
  telegram = await startFakeTelegram({ tokens: [FAKE_TELEGRAM_TOKEN, SECOND_TOKEN] });
  relay = await startRelayServer({ token: randomUUID(), overrides: telegramFakeOverrides(telegram.baseUrl) });
  api = apiOf(relay);
});

test.afterAll(async () => {
  await relay?.stop();
  await telegram?.stop();
  relay = null;
  telegram = null;
});

async function newConversation(text) {
  const queued = await api("/api/message", { method: "POST", body: { text, relayMode: "agent", model: "gpt-5.4-mini" } });
  expect(queued.status, JSON.stringify(queued.payload)).toBe(200);
  return queued.payload.conversationId;
}

async function addBot(name, token) {
  const added = await api("/api/bots", { method: "POST", body: { name, token } });
  expect(added.status).toBe(201);
  return added.payload.bot.id;
}

async function sessionsOf(botId) {
  const { payload } = await api("/api/bots");
  return payload.bots.find((bot) => bot.id === botId)?.sessions ?? null;
}

test("row menu: link, default, unlink; several bots behind Telegram bots…; the same list from ︙", async ({ page }) => {
  const first = await newConversation(`bot link first ${randomUUID().slice(0, 8)}`);
  const second = await newConversation(`bot link second ${randomUUID().slice(0, 8)}`);

  await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
  await page.waitForFunction(() => typeof window.openConversation === "function");
  const row = (id) => page.locator(`#conv-list .conv-item[data-conversation-id="${id}"]`);
  const menu = page.locator(".context-menu");
  const openRowMenu = async (id) => {
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await row(id).click({ button: "right" });
    await expect(menu).toBeVisible({ timeout: 5_000 });
  };
  await expect(row(first)).toBeVisible();
  await expect(row(second)).toBeVisible();

  // No bot: no bot entries.
  await openRowMenu(first);
  await expect(menu.locator('[data-menu-item="archive"]')).toBeVisible();
  await expect(menu.locator('[data-menu-item^="bot-"]')).toHaveCount(0);

  // One bot. The menu reads the bots again when its list is older than a few seconds.
  const phone = await addBot("Phone", FAKE_TELEGRAM_TOKEN);
  await expect(async () => {
    await openRowMenu(first);
    await expect(menu.locator(`[data-menu-item="bot-link-${phone}"]`)).toHaveText(tEn('bots.menu.linkNamed', { bot: 'Phone' }), { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await menu.locator(`[data-menu-item="bot-link-${phone}"]`).click();
  await expect.poll(() => sessionsOf(phone)).toEqual([{ conversationId: first, isDefault: true, archived: false, mode: 'all' }]);

  await openRowMenu(first);
  await expect(menu.locator(`[data-menu-item="bot-default-${phone}"]`)).toHaveText(tEn('bots.menu.isDefaultNamed', { bot: 'Phone' }));
  await expect(menu.locator(`[data-menu-item="bot-unlink-${phone}"]`)).toHaveText(tEn('bots.menu.unlinkNamed', { bot: 'Phone' }));

  // A second link is not the default until it is made one.
  await openRowMenu(second);
  await menu.locator(`[data-menu-item="bot-link-${phone}"]`).click();
  await expect.poll(() => sessionsOf(phone)).toEqual([
    { conversationId: first, isDefault: true, archived: false, mode: 'all' },
    { conversationId: second, isDefault: false, archived: false, mode: 'all' },
  ]);
  await openRowMenu(second);
  await expect(menu.locator(`[data-menu-item="bot-default-${phone}"]`)).toHaveText(tEn('bots.menu.makeDefaultNamed', { bot: 'Phone' }));
  await menu.locator(`[data-menu-item="bot-default-${phone}"]`).click();
  await expect.poll(async () => (await sessionsOf(phone)).filter((s) => s.isDefault).map((s) => s.conversationId)).toEqual([second]);

  // Unlinking the default hands it to the link left.
  await openRowMenu(second);
  await menu.locator(`[data-menu-item="bot-unlink-${phone}"]`).click();
  await expect.poll(() => sessionsOf(phone)).toEqual([{ conversationId: first, isDefault: true, archived: false, mode: 'all' }]);

  // Two bots: one entry, and a second menu per bot.
  const tablet = await addBot("Tablet", SECOND_TOKEN);
  await expect(async () => {
    await openRowMenu(first);
    await expect(menu.locator('[data-menu-item="bot-sessions"]')).toHaveText(tEn('bots.menu.entry'), { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await expect(menu.locator(`[data-menu-item^="bot-link-"]`)).toHaveCount(0);
  await menu.locator('[data-menu-item="bot-sessions"]').click();
  const list = page.locator(`.context-menu[aria-label="${tEn('bots.menu.title')}"]`);
  await expect(list).toBeVisible();
  await expect(list.locator(`[data-menu-item="bot-state-${phone}"]`)).toHaveText(tEn('bots.menu.botState', { bot: 'Phone', state: `${tEn('bots.menu.linked')}, ${tEn('bots.menu.defaultSession')}` }));
  await expect(list.locator(`[data-menu-item="bot-state-${tablet}"]`)).toHaveText(tEn('bots.menu.botState', { bot: 'Tablet', state: tEn('bots.menu.notLinked') }));
  await list.locator(`[data-menu-item="bot-link-${tablet}"]`).click();
  await expect.poll(() => sessionsOf(tablet)).toEqual([{ conversationId: first, isDefault: true, archived: false, mode: 'all' }]);
  expect(await sessionsOf(phone)).toEqual([{ conversationId: first, isDefault: true, archived: false, mode: 'all' }]);

  // The header's ︙ menu opens the same list for the open conversation.
  await page.keyboard.press("Escape");
  await page.evaluate((id) => window.openConversation(id), second);
  // openConversation resolves before history has caught up: the session's entry
  // is written after the pop that takes out the closed list's entry. The switch
  // has landed once history holds it; ︙ then takes its entry above it.
  await page.waitForFunction((id) => window.history.state?.oarConv === id
    && new URLSearchParams(window.location.search).get("conv") === id, second);
  await page.locator("#chat-actions-menu-btn").click();
  const botsEntry = page.locator("#chat-menu-bots");
  await expect(botsEntry).toBeVisible();
  await expect(botsEntry).toHaveText(`🤖 ${tEn('bots.menu.entry')}`);
  await botsEntry.click();
  await expect(page.locator("#chat-actions-menu")).toBeHidden();
  await expect(list).toBeVisible();
  await expect(list.locator(`[data-menu-item="bot-state-${tablet}"]`)).toHaveText(tEn('bots.menu.botState', { bot: 'Tablet', state: tEn('bots.menu.notLinked') }));
  await list.locator(`[data-menu-item="bot-link-${tablet}"]`).click();
  await expect.poll(() => sessionsOf(tablet)).toEqual([
    { conversationId: first, isDefault: true, archived: false, mode: 'all' },
    { conversationId: second, isDefault: false, archived: false, mode: 'all' },
  ]);

  // The page never held a token.
  expect((await page.content()).includes("TEST-not-a-real")).toBe(false);
});

import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { HEADER_ACTIONS, isHeaderActionAvailable, waitForHeaderFit } from "./header-actions-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * Settings with no conversation open, on a fresh install.
 *
 * This spec boots its own relay on an empty database with no provider turned
 * on, the state a first start lands in: the ︙ menu must work there, Settings
 * must be reachable from it, from the empty transcript and from New Chat, and
 * nothing may create a Copilot chat as if Copilot were set up. The shared
 * read-only view keeps Day/Night only. Half way through, the relay is marked
 * "Copilot ready" the way a real discovery would, and the screen, the
 * composer and New Chat must follow without a reload. Everything runs on a
 * desktop and on a phone viewport, where the sidebar is an off-canvas drawer.
 *
 * The shared e2e relay is not used: its catalog is marked "Copilot ready" by
 * the runner, which is exactly the state the first half must not see.
 */

// Day/Night and Check Usage are relay-wide too, but they are priority+
// actions now: a header button while it fits, a ︙ twin otherwise (see
// TWIN_ENTRIES and header-actions-helpers.mjs).
const RELAY_WIDE_ENTRIES = [
  "chat-menu-pwa-version",
  "chat-menu-queue-status",
  "chat-menu-select-models",
  "chat-menu-media",
  "chat-menu-settings",
  "chat-menu-about",
  "chat-menu-restart-relay",
  // Shown by default; Settings → Appearance can hide it.
  "chat-menu-suspend-host",
];

const PER_CONVERSATION_ENTRIES = [
  "chat-menu-edit-title",
  "chat-menu-share-conversation",
  // Shown only while the open conversation has a live link.
  "chat-menu-stop-sharing",
  "chat-menu-preview-shared",
  "chat-menu-archive",
  "chat-menu-change-cwd",
  "chat-menu-git-changes",
  "chat-menu-kill-session",
];

// The ︙ twins of the header's priority+ actions: shown only while their
// header button does not fit, so the width decides which ones a menu holds.
const TWIN_ENTRIES = Object.values(HEADER_ACTIONS).map((action) => action.menu.slice(1));

const SETUP_PLACEHOLDER = tEn("composer.setupRequired");

for (const profile of [
  { name: "desktop", use: { viewport: { width: 1280, height: 800 } }, touch: false },
  { name: "phone", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, touch: true },
]) {
  test.describe(`settings without a session on a ${profile.name} viewport`, () => {
    test.use(profile.use);
    // One relay for the describe; the readiness flip half way through is a
    // state the later tests build on, so the order matters.
    test.describe.configure({ mode: "serial" });

    let relay = null;
    let headers = null;

    test.beforeAll(async () => {
      relay = await startRelayServer({ token: randomUUID() });
      headers = { Authorization: `Bearer ${relay.token}` };
    });

    test.afterAll(async () => {
      if (relay) await relay.stop();
      relay = null;
    });

    const api = (path) => `${relay.baseUrl}${path}`;
    const press = async (locator) => (profile.touch ? locator.tap() : locator.click());
    const emptyState = (page) => page.locator("#messages .empty-state");

    async function loadApp(page) {
      await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
      await page.waitForLoadState("networkidle");
      await page.waitForFunction(() => typeof window.openConversation === "function");
    }

    async function conversationCount(request) {
      const response = await request.get(api("/api/conversations"), { headers });
      expect(response.ok()).toBeTruthy();
      const body = await response.json();
      return (body.conversations || []).length;
    }

    // A conversation row exists after a bootstrap: the test relay launches no
    // worker (CLI spawn is disabled), defers the launch and answers 200.
    async function seedConversation(request, title) {
      const response = await request.post(api("/api/conversation/bootstrap"), {
        headers,
        data: { title, model: "gpt-5.4-mini" },
      });
      const body = await response.json();
      expect(response.status(), JSON.stringify(body)).toBe(200);
      const conversationId = String(body?.conversationId || "").trim();
      expect(conversationId).toBeTruthy();
      return conversationId;
    }

    // Opens a conversation seeded through the API in a page that is already
    // loaded: the list is read again first, so the header shows the title.
    async function openSeeded(page, conversationId, title) {
      await page.evaluate(async (id) => {
        await window.refreshConversations?.();
        await window.openConversation(id);
      }, conversationId);
      await expect(page.locator("#chat-title")).toHaveText(title);
    }

    async function visibleMenuEntryIds(page) {
      return page.locator("#chat-actions-menu").evaluate((menu) => (
        Array.from(menu.children)
          .filter((child) => !child.hidden && getComputedStyle(child).display !== "none")
          .map((child) => child.id)
      ));
    }

    async function openMenu(page) {
      const trigger = page.locator("#chat-actions-menu-btn");
      await expect(trigger).toBeVisible();
      await expect(trigger).toBeEnabled();
      await press(trigger);
      const menu = page.locator("#chat-actions-menu");
      await expect(menu).toBeVisible();
      const box = await menu.boundingBox();
      const viewport = page.viewportSize();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
      return menu;
    }

    async function closeMenu(page) {
      await page.keyboard.press("Escape");
      await expect(page.locator("#chat-actions-menu")).toBeHidden();
    }

    async function expectRelayWideMenu(page) {
      await waitForHeaderFit(page);
      await openMenu(page);
      const visible = await visibleMenuEntryIds(page);
      expect(visible.filter((id) => !TWIN_ENTRIES.includes(id))).toEqual(RELAY_WIDE_ENTRIES);
      for (const id of PER_CONVERSATION_ENTRIES) {
        await expect(page.locator(`#${id}`)).toBeHidden();
      }
      // Day/Night and Check Usage stay one tap away: in the header or in ︙.
      for (const key of ["theme", "usage"]) {
        expect(await isHeaderActionAvailable(page, key), key).toBe(true);
      }
      // A twin shows only for a header button that is not there.
      for (const [key, action] of Object.entries(HEADER_ACTIONS)) {
        if (visible.includes(action.menu.slice(1))) await expect(page.locator(action.inline), key).toBeHidden();
      }
    }

    async function openSettingsFromMenu(page) {
      await press(page.locator("#chat-menu-settings"));
      await expect(page.locator("#chat-actions-menu")).toBeHidden();
      await expect(page.locator("#settings-modal")).toHaveClass(/visible/);
    }

    async function expectSettingsOnProviders(page) {
      await expect(page.locator("#settings-modal")).toHaveClass(/visible/);
      await expect(page.locator("#settings-tab-providers")).toHaveAttribute("aria-selected", "true");
      await expect(page.locator("#settings-panel-providers")).toBeVisible();
    }

    async function closeSettings(page) {
      await press(page.locator("#settings-modal .summary-close"));
      await expect(page.locator("#settings-modal")).not.toHaveClass(/visible/);
    }

    async function expectEmptyState(page, variant) {
      await expect(emptyState(page)).toHaveAttribute("data-variant", variant);
      await expect(emptyState(page)).toBeVisible();
      // The screen may be drawn again (same content) between the two reads:
      // a box from a node on its way out is null, so read until there is one.
      const viewport = page.viewportSize();
      await expect.poll(async () => {
        const box = await emptyState(page).boundingBox();
        return box ? box.x + box.width <= viewport.width + 1 : null;
      }, { message: "the empty screen fits the viewport" }).toBe(true);
    }

    async function openNewChat(page) {
      if (profile.touch) await page.evaluate(() => window.toggleSidebar?.(true));
      await press(page.locator("#new-conv-btn"));
      await expect(page.locator("#new-conversation-model-modal")).toHaveClass(/visible/);
    }

    async function cancelNewChat(page) {
      await press(page.locator("#new-conversation-model-modal .summary-close"));
      await expect(page.locator("#new-conversation-model-modal")).not.toHaveClass(/visible/);
      if (profile.touch) await page.evaluate(() => window.toggleSidebar?.(false));
    }

    test("fresh install: the menu works and reaches Settings → Providers", async ({ page }) => {
      await loadApp(page);
      await expect(page.locator("#chat-title")).toHaveText(tEn("journal.header.none"));
      await expectRelayWideMenu(page);
      await openSettingsFromMenu(page);
      await press(page.locator("#settings-tab-providers"));
      await expectSettingsOnProviders(page);
      await press(page.locator("#settings-provider-tab-claude"));
      await expect(page.locator("#settings-provider-panel-claude")).toBeVisible();
      await closeSettings(page);
      // Closing Settings leaves the menu usable.
      await openMenu(page);
    });

    test("fresh install: the empty screen points to Settings → Providers", async ({ page }) => {
      await loadApp(page);
      await expectEmptyState(page, "setup");
      await expect(emptyState(page).locator("h3")).toHaveText(tEn("sidebar.empty.setupHeading"));
      await expect(emptyState(page).locator("p")).toContainText("Settings → Providers");
      await expect(emptyState(page).locator("p")).toContainText(tEn("sidebar.empty.setupText"));
      await expect(page.locator("#empty-state-open-settings")).toBeVisible();
      await expect(page.locator("#empty-state-new-chat")).toBeVisible();
      await expect(page.locator("#empty-state-show-conversations")).toHaveCount(0);
      await press(page.locator("#empty-state-open-settings"));
      await expectSettingsOnProviders(page);
      await closeSettings(page);
      // The second action opens New Chat, which is in its own setup state.
      await press(page.locator("#empty-state-new-chat"));
      await expect(page.locator("#new-conversation-model-modal")).toHaveClass(/visible/);
      await expect(page.locator("#new-conversation-setup-note")).toBeVisible();
      await press(page.locator("#new-conversation-model-modal .summary-close"));
      await expect(page.locator("#new-conversation-model-modal")).not.toHaveClass(/visible/);
    });

    test("fresh install: the composer does not create a chat", async ({ page, request }) => {
      await loadApp(page);
      const input = page.locator("#msg-input");
      await expect(input).toBeDisabled();
      await expect(input).toHaveAttribute("placeholder", SETUP_PLACEHOLDER);
      await expect(page.locator("#send-btn")).toBeDisabled();
      await expect(page.locator("#send-btn")).toHaveAttribute("title", SETUP_PLACEHOLDER);
      // Even a send forced from script creates nothing.
      await page.evaluate(async () => {
        const field = document.getElementById("msg-input");
        field.value = "hello from a fresh install";
        await window.sendMessage?.();
      });
      await page.waitForTimeout(500);
      expect(await conversationCount(request)).toBe(0);
      await expectEmptyState(page, "setup");
    });

    test("fresh install: New Chat does not pretend Copilot is ready", async ({ page, request }) => {
      await loadApp(page);
      await openNewChat(page);
      const note = page.locator("#new-conversation-setup-note");
      const openSettings = page.locator("#new-conversation-open-settings");
      const confirm = page.locator("#new-conversation-model-confirm");
      await expect(note).toBeVisible();
      await expect(note).toContainText("Settings → Providers");
      await expect(openSettings).toBeVisible();
      await expect(openSettings).toHaveClass(/summary-btn-accent/);
      await expect(confirm).toHaveText(tEn("journal.newChat.startAnyway"));
      await expect(confirm).toBeEnabled();
      await expect(page.locator("#new-conversation-provider-row")).toBeHidden();

      // Settings first: the modal closes, Settings opens on Providers, no chat exists.
      await press(openSettings);
      await expect(page.locator("#new-conversation-model-modal")).not.toHaveClass(/visible/);
      await expectSettingsOnProviders(page);
      await closeSettings(page);
      expect(await conversationCount(request)).toBe(0);

      // "Anyway" still works: exactly one conversation, opened on screen.
      if (profile.touch) await page.evaluate(() => window.toggleSidebar?.(false));
      await openNewChat(page);
      await press(confirm);
      await expect(page.locator("#new-conversation-model-modal")).not.toHaveClass(/visible/, { timeout: 30_000 });
      await expect.poll(() => conversationCount(request), { timeout: 30_000 }).toBe(1);
      await expect(page.locator("#chat-title")).toHaveText("New Conversation"); // i18n-ignore: the relay's placeholder title, data
      await expect(page.locator("#msg-input")).toBeEnabled();

      // Deleted again from another device: back to the setup screen.
      const list = await (await request.get(api("/api/conversations"), { headers })).json();
      const created = String(list.conversations[0].id);
      const deleted = await request.delete(api(`/api/conversation/${created}`), { headers });
      expect(deleted.ok()).toBeTruthy();
      await expect(page.locator("#chat-title")).toHaveText(tEn("journal.header.none"));
      await expectEmptyState(page, "setup");
      await expect(page.locator("#msg-input")).toBeDisabled();
      expect(await conversationCount(request)).toBe(0);
    });

    test("the shared view has no Settings, and an unknown share is a plain 404", async ({ request, browser }) => {
      const conversationId = await seedConversation(request, "Sample chat to share");
      try {
        const share = await request.post(api(`/api/conversation/${conversationId}/share`), { headers });
        expect(share.ok()).toBeTruthy();
        const sharePath = String((await share.json()).path || "").trim();
        expect(sharePath).toMatch(/^\/shared\//);

        // No app shell for a link that does not exist (or no longer does).
        for (const path of ["/shared/no-such-share-fixture", `/shared/${"0".repeat(64)}`]) {
          const missing = await request.get(`${relay.baseUrl}${path}`);
          expect(missing.status()).toBe(404);
          expect(await missing.text()).toBe("Not Found");
        }

        const context = await browser.newContext(profile.use);
        try {
          const sharedPage = await context.newPage();
          await sharedPage.goto(`${relay.baseUrl}${sharePath}`);
          await sharedPage.waitForLoadState("networkidle");
          // Day/Night only: in the header while it fits (and then there is no
          // ︙ at all, the menu would be empty), else as the menu's one entry.
          await waitForHeaderFit(sharedPage);
          const trigger = sharedPage.locator("#chat-actions-menu-btn");
          if (await sharedPage.locator("#theme-toggle-btn").isVisible()) {
            await expect(trigger).toBeHidden();
            for (const key of Object.keys(HEADER_ACTIONS).filter((name) => name !== "theme")) {
              await expect(sharedPage.locator(HEADER_ACTIONS[key].inline), key).toBeHidden();
            }
          } else {
            await expect(trigger).toBeVisible();
            await expect(trigger).toBeEnabled();
            await (profile.touch ? trigger.tap() : trigger.click());
            await expect(sharedPage.locator("#chat-actions-menu")).toBeVisible();
            expect(await visibleMenuEntryIds(sharedPage)).toEqual(["chat-menu-theme-toggle"]);
          }
          await expect(sharedPage.locator("#chat-menu-settings")).toBeHidden();
          await expect(sharedPage.locator("#settings-modal")).not.toHaveClass(/visible/);
          // None of the empty-screen actions exist in the shared view.
          await expect(sharedPage.locator("#empty-state-open-settings")).toHaveCount(0);
          await expect(sharedPage.locator("#msg-input")).toBeDisabled();
        } finally {
          await context.close();
        }
      } finally {
        await request.delete(api(`/api/conversation/${conversationId}`), { headers }).catch(() => {});
      }
    });

    test("readiness flips without a reload once a real Copilot catalog arrives", async ({ page, request }) => {
      await loadApp(page);
      await expectEmptyState(page, "setup");
      await expect(page.locator("#msg-input")).toBeDisabled();

      // What a discovery or a worker snapshot does: the catalog's source is no
      // longer the seed. Non-authoritative and naming a curated model, so the
      // model list itself does not change.
      const posted = await request.post(api("/api/models/snapshot"), {
        headers,
        data: { source: "e2e-harness:copilot-ready", models: ["gpt-5.4-mini"] },
      });
      expect(posted.ok()).toBeTruthy();

      await expectEmptyState(page, "first-chat");
      await expect(emptyState(page).locator("h3")).toHaveText(tEn("sidebar.empty.firstChatHeading"));
      await expect(page.locator("#empty-state-new-chat")).toBeVisible();
      await expect(page.locator("#empty-state-open-settings")).toBeVisible();
      await expect(page.locator("#msg-input")).toBeEnabled();
      await expect(page.locator("#msg-input")).not.toHaveAttribute("placeholder", SETUP_PLACEHOLDER);
      await expect(page.locator("#send-btn")).toHaveAttribute("title", tEn("composer.sendTitle"));

      // New Chat is back to its usual layout.
      await openNewChat(page);
      await expect(page.locator("#new-conversation-setup-note")).toBeHidden();
      await expect(page.locator("#new-conversation-open-settings")).toBeHidden();
      await expect(page.locator("#new-conversation-model-confirm")).toHaveText(tEn("journal.newChat.start"));
      await cancelNewChat(page);
      expect(await conversationCount(request)).toBe(0);
    });

    test("the menu and the screen stay right after the last conversation is deleted, here or from another device", async ({ page, request }) => {
      page.on("dialog", (dialog) => { dialog.accept().catch(() => {}); });
      await loadApp(page);

      // Deleted from this client's row menu.
      const first = await seedConversation(request, "Sample chat to delete here");
      await openSeeded(page, first, "Sample chat to delete here");
      await openMenu(page);
      await expect(page.locator("#chat-menu-edit-title")).toBeVisible();
      await closeMenu(page);
      if (profile.touch) await page.evaluate(() => window.toggleSidebar?.(true));
      const row = page.locator(`#conv-list .conv-item[data-conversation-id="${first}"]`);
      await expect(row).toBeVisible();
      if (profile.touch) {
        await row.evaluate(async (node) => {
          const box = node.getBoundingClientRect();
          const init = { bubbles: true, pointerType: "touch", clientX: box.x + 20, clientY: box.y + 10, pointerId: 7 };
          node.dispatchEvent(new PointerEvent("pointerdown", init));
          // A long press opens the menu when the finger lifts.
          await new Promise((resolve) => setTimeout(resolve, 650));
          node.dispatchEvent(new PointerEvent("pointerup", init));
        });
      } else {
        await row.click({ button: "right" });
      }
      const contextMenu = page.locator(".context-menu");
      await expect(contextMenu).toBeVisible();
      await contextMenu.locator('[data-menu-item="delete"]').click();
      await expect(row).toHaveCount(0);
      if (profile.touch) await page.evaluate(() => window.toggleSidebar?.(false));
      await expect(page.locator("#chat-title")).toHaveText(tEn("journal.header.none"));
      await expectEmptyState(page, "first-chat");
      await expectRelayWideMenu(page);
      await closeMenu(page);

      // Deleted through the API, as another device would: the socket path.
      const second = await seedConversation(request, "Sample chat to delete elsewhere");
      await openSeeded(page, second, "Sample chat to delete elsewhere");
      const deleted = await request.delete(api(`/api/conversation/${second}`), { headers });
      expect(deleted.ok()).toBeTruthy();
      await expect(page.locator("#chat-title")).toHaveText(tEn("journal.header.none"));
      await expectEmptyState(page, "first-chat");
      await expectRelayWideMenu(page);
      await openSettingsFromMenu(page);
      await closeSettings(page);
      expect(await conversationCount(request)).toBe(0);
    });

    test("a fresh client on a relay with conversations gets the menu and the list before anything is opened", async ({ page, request }) => {
      const conversationId = await seedConversation(request, "Sample chat left over");
      try {
        await loadApp(page);
        await expect(page.locator(`#conv-list .conv-item[data-conversation-id="${conversationId}"]`)).toHaveCount(1);
        await expect(page.locator("#chat-title")).toHaveText(tEn("journal.header.none"));
        await expectEmptyState(page, "pick");
        await expect(emptyState(page).locator("h3")).toHaveText(tEn("sidebar.empty.pickHeading"));
        await expect(page.locator("#empty-state-new-chat")).toBeVisible();
        if (profile.touch) {
          await expect(page.locator("#sidebar")).not.toHaveClass(/open/);
          await press(page.locator("#empty-state-show-conversations"));
          await expect(page.locator("#sidebar")).toHaveClass(/open/);
          await page.evaluate(() => window.toggleSidebar?.(false));
        } else {
          await expect(page.locator("#empty-state-show-conversations")).toHaveCount(0);
        }
        await expectRelayWideMenu(page);
        await openSettingsFromMenu(page);
        await closeSettings(page);
      } finally {
        await request.delete(api(`/api/conversation/${conversationId}`), { headers }).catch(() => {});
      }
    });
  });
}

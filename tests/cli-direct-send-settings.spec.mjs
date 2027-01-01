import { randomUUID } from "node:crypto";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * Settings → Security → Direct prompts from host scripts, on a relay of its
 * own, at a phone and a desktop width: the section is there with its text,
 * off by default; switching it on and off is stored by the relay.
 *
 * OAR_E2E_SCREENSHOT_DIR, when set, gets one picture of the section per width.
 * The Security tab shows no token or link until asked, so nothing secret is in it.
 */

const WIDTHS = [
  { name: "phone", viewport: { width: 390, height: 844 } },
  { name: "desktop", viewport: { width: 1280, height: 800 } },
];

test.describe.serial("Settings → Security → Direct prompts from host scripts", () => {
  test.describe.configure({ timeout: 120_000, retries: 0 });

  let relay = null;

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
  });

  test.afterAll(async () => {
    if (relay) await relay.stop();
    relay = null;
  });

  async function stored() {
    const response = await fetch(`${relay.baseUrl}/api/settings/cli-direct-send`, { headers: { Authorization: `Bearer ${relay.token}` } });
    expect(response.status).toBe(200);
    return (await response.json()).enabled;
  }

  for (const { name, viewport } of WIDTHS) {
    test(`${name}: off by default, switched on and off, stored by the relay`, async ({ browser }) => {
      const context = await browser.newContext({ viewport });
      try {
        const page = await context.newPage();
        await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
        await page.waitForFunction(() => typeof window.openSettingsModal === "function");
        await expect(page.locator("#app")).toHaveClass(/visible/);
        const loaded = page.waitForResponse((response) => response.url().endsWith("/api/settings/cli-direct-send")
          && response.request().method() === "GET");
        await page.evaluate(() => window.openSettingsModal("security"));
        await loaded;
        const section = page.locator("#cli-direct-send-section");
        await section.scrollIntoViewIfNeeded();
        await expect(section).toBeVisible();
        await expect(section.locator("h3")).toHaveText(tEn("shell.settings.security.directPromptsHostScripts"));
        await expect(page.locator("#cli-direct-send-help")).toContainText("An agent with a shell on this machine can print a CLI token too.");
        const toggle = page.locator("#cli-direct-send-toggle");
        await expect(toggle).toBeEnabled();
        await expect(toggle).not.toBeChecked();
        expect(await stored()).toBe(false);

        const box = await section.boundingBox();
        expect(box.width).toBeLessThanOrEqual(viewport.width);

        let dialogs = 0;
        page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });
        const saved = page.waitForResponse((response) => response.url().endsWith("/api/settings/cli-direct-send")
          && response.request().method() === "POST");
        await toggle.check();
        await saved;
        await expect(toggle).toBeChecked();
        await expect(toggle).toBeEnabled();
        expect(await stored()).toBe(true);
        await expect(page.locator("#cli-direct-send-status")).toBeHidden();

        const dir = String(process.env.OAR_E2E_SCREENSHOT_DIR || "").trim();
        if (dir) await page.screenshot({ path: path.join(dir, `cli-direct-send-${name}.png`) });

        await toggle.uncheck();
        await expect.poll(stored).toBe(false);
        await expect(toggle).not.toBeChecked();
        expect(dialogs, "no confirm dialog").toBe(0);
      } finally {
        await context.close();
      }
    });
  }
});

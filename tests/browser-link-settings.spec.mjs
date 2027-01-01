import { expect, test } from "@playwright/test";
import { tEn } from "./i18n-en.mjs";

import { relayBaseUrl, relayToken } from "./e2e-env.mjs";

/**
 * Settings → Browser link, end to end on the shared relay:
 *
 * - "Make a pairing code" shows a code (oarbc1_…), its expiry and the relay
 *   URL to enter in the extension;
 * - a browser extension pairs with that code (POST /api/browser-link/pair
 *   from the test process over loopback, with an extension's Origin, as the
 *   extension does), and the list shows the link once the tab is opened again;
 * - Revoke removes it, and the link is gone from the relay.
 *
 * No screenshot, video or trace: the code and the key must not end up in a
 * test artefact. Their values are only compared, never printed.
 */

const CODE_SHAPE = /^oarbc1_[A-Za-z0-9_-]{43}$/;
const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";

test.use({ screenshot: "off", video: "off", trace: "off" });

async function openBrowserLinkTab(page) {
  await page.evaluate(() => window.openSettingsModal("browser-link"));
  await expect(page.locator("#settings-modal")).toHaveClass(/visible/);
  await expect(page.locator("#settings-panel-browser-link")).toBeVisible();
}

test("Settings → Browser link: a pairing code, a linked browser, Revoke", async ({ page, request }) => {
  await page.goto(`/?token=${encodeURIComponent(relayToken())}`);
  await page.waitForLoadState("networkidle");
  await page.waitForFunction(() => typeof window.openSettingsModal === "function");

  await openBrowserLinkTab(page);
  await expect(page.locator("#browser-link-agents-toggle")).not.toBeChecked();
  await expect(page.locator("#browser-link-relay-url")).toHaveText(/^http:\/\/127\.0\.0\.1:\d+$/);

  await page.locator("#browser-link-code-btn").click();
  await expect(page.locator("#browser-link-code")).toBeVisible();
  await expect(page.locator("#browser-link-expiry")).toHaveText(/^Works once/);
  const code = await page.locator("#browser-link-code-input").inputValue();
  expect(CODE_SHAPE.test(code)).toBe(true);

  // The extension's side: loopback, its own Origin, the code.
  const paired = await request.post(`${relayBaseUrl()}/api/browser-link/pair`, {
    headers: { Origin: `chrome-extension://${EXTENSION_ID}` },
    data: { code, extensionId: EXTENSION_ID, userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0", label: "Test browser" },
  });
  expect(paired.status()).toBe(200);
  const answer = await paired.json();
  expect(/^oarb1_/.test(answer.key)).toBe(true);
  expect(answer.linkId).toMatch(/^bl_/);
  // Single use.
  const again = await request.post(`${relayBaseUrl()}/api/browser-link/pair`, {
    headers: { Origin: `chrome-extension://${EXTENSION_ID}` },
    data: { code, extensionId: EXTENSION_ID },
  });
  expect(again.status()).toBe(401);

  await page.evaluate(() => window.openSettingsModal("general"));
  await openBrowserLinkTab(page);
  const row = page.locator(`#browser-link-list .browser-link-row[data-link-id="${answer.linkId}"]`);
  await expect(row).toBeVisible();
  await expect(row).toContainText("Test browser");
  await expect(row).toContainText(tEn("general.browserLink.extension", { id: EXTENSION_ID }));
  await expect(row).toContainText(tEn("general.browserLink.notConnected"));
  // The code was used: it left the page.
  await expect(page.locator("#browser-link-code")).toBeHidden();

  await row.locator(".browser-link-revoke-btn").click();
  await expect(row).toHaveCount(0);
  const listed = await request.get(`${relayBaseUrl()}/api/browser-link`, {
    headers: { Authorization: `Bearer ${relayToken()}` },
  });
  expect(listed.status()).toBe(200);
  expect((await listed.json()).links.map((link) => link.id)).not.toContain(answer.linkId);
});

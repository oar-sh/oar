import { expect, test } from "@playwright/test";
import { relayToken } from "./e2e-env.mjs";
import { waitForApp } from "./helpers/browser-signin.mjs";

// waitForApp (helpers/browser-signin.mjs) waits for <html data-app-start="done">.
// The page sets it once its start is over: after the start itself and, on
// a page that is signed in already, after the session renewal that follows
// it. A mark set before the renewal answered would let a test act while the
// renewal still runs. A page signed in by its cookie sends no other POST
// /api/auth/session than the renewal, so holding that one holds the end.

const isRenewal = (request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/auth/session";

test("the app's start counts as over only once its session renewal answered", async ({ page }) => {
  await page.goto(`/?token=${encodeURIComponent(relayToken())}`);
  await waitForApp(page);

  let release = () => {};
  const held = new Promise((resolve) => { release = resolve; });
  await page.route((url) => url.pathname === "/api/auth/session", async (route) => {
    if (route.request().method() === "POST") await held;
    await route.continue();
  });
  const renewalSent = page.waitForRequest(isRenewal);
  await page.reload();
  await renewalSent;
  await expect(page.locator("#app")).toHaveClass(/visible/);
  await expect(page.locator("#auth-gate")).toBeHidden();
  // The rest of the start has run meanwhile; only the renewal is missing.
  await page.waitForFunction(() => typeof window.openSettingsModal === "function");
  expect(await page.locator("html").getAttribute("data-app-start"), "not over while the renewal is held").toBeNull();

  const renewed = page.waitForResponse((response) => isRenewal(response.request()));
  release();
  expect((await renewed).ok(), "the renewal answered").toBe(true);
  await waitForApp(page);
});

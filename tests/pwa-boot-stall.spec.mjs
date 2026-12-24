import { expect, test } from "@playwright/test";

// The start screen waits on the app's service worker (index.html,
// __activateCurrentPwaShell) for a bounded time only. A first visit does not
// wait for the worker's install at all; a page under an older worker waits
// for the update and the newer worker's take-over at most
// __PWA_INSTALL_WAIT_MS (15 s) in all and then starts under the older worker,
// with no reload. An update that fails drops the older worker and reloads the
// page once; when that unregister is still pending at the end of the 15 s (it
// waits behind a stalled install), the app starts under the older worker with
// no reload. Each test holds, fails or stands in for one of the worker's own
// requests. A newer shell is made by serving the page with its version
// raised.

const INSTALL_WAIT_MS = 15_000;
// One file of the shell the worker's install caches (sw.js, STATIC_ASSETS).
// The start screen and the sign-in box never load it themselves.
const PRECACHED_FONT = /\/vendor\/katex@[^/]+\/dist\/fonts\/KaTeX_AMS-Regular\.woff2(?:\?|$)/;
const SHELL_PAGE = (url) => url.pathname === "/" || url.pathname === "/index.html";

let heldRoutes = [];

test.afterEach(async () => {
  await Promise.all(heldRoutes.map((route) => route.abort().catch(() => {})));
  heldRoutes = [];
});

/** Holds every request to `url` the service worker makes; `() => count` held so far. */
async function holdWorkerRequests(context, url) {
  await context.route(url, (route) => {
    if (!route.request().serviceWorker()) return route.continue();
    heldRoutes.push(route);
    return undefined;
  });
  return () => heldRoutes.length;
}

/** Holds every request to `url`, the page's and the worker's; `() => count` held so far. */
async function holdAllRequests(context, url) {
  await context.route(url, (route) => {
    heldRoutes.push(route);
  });
  return () => heldRoutes.length;
}

/** Serves the app page with its shell version raised to `<version>-next`. */
async function serveNextShell(context) {
  await context.route(SHELL_PAGE, async (route) => {
    const response = await route.fetch();
    const body = (await response.text())
      .replace(/const __PWA_VERSION = '([^']*)';/, (_, version) => `const __PWA_VERSION = '${version}-next';`);
    await route.fulfill({ response, body });
  });
}

/** Counts the page's loads in the tab (sessionStorage outlives a reload). */
async function countLoads(page) {
  await page.addInitScript(() => {
    if (window.top !== window) return;
    sessionStorage.setItem("test-page-loads", String(Number(sessionStorage.getItem("test-page-loads") || 0) + 1));
  });
  // -1 while a load is under way (its page cannot be read yet).
  return () => page.evaluate(() => Number(sessionStorage.getItem("test-page-loads") || 0)).catch(() => -1);
}

/**
 * When the page asked for app/bootstrap.js, the end of the start's wait on
 * the worker: ms after its own HTML came in (page load before and the module
 * graph after are not counted).
 */
async function bootstrapRequestedAfter(page) {
  return page.evaluate(() => {
    const bootstrap = performance.getEntriesByType("resource").find((entry) => /\/app\/bootstrap\.js\?/.test(entry.name));
    const [navigation] = performance.getEntriesByType("navigation");
    return bootstrap && navigation ? bootstrap.startTime - navigation.responseEnd : null;
  });
}

async function expectSignInBox(page, timeout) {
  await expect(page.locator("#startup-loading")).toHaveCount(0, { timeout });
  await expect(page.locator("#token-input")).toBeVisible();
}

/** Loads the app once and waits until its own worker controls the page; its shell version. */
async function underInstalledWorker(page) {
  await page.goto("/");
  await expectSignInBox(page);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 30_000 });
  return page.evaluate(() => window.__COPILOT_PWA_VERSION);
}

const workerState = (page) => page.evaluate(async () => {
  const registration = await navigator.serviceWorker.getRegistration();
  return {
    controller: navigator.serviceWorker.controller?.scriptURL || "",
    installing: Boolean(registration?.installing),
  };
});

test("a first visit starts the app while the worker's install is still held", async ({ page, context }) => {
  const loads = await countLoads(page);
  const held = await holdWorkerRequests(context, PRECACHED_FONT);
  const started = Date.now();
  await page.goto("/");
  await expectSignInBox(page, INSTALL_WAIT_MS - 5_000);
  expect(Date.now() - started).toBeLessThan(INSTALL_WAIT_MS - 5_000);
  // The worker did ask for the held file, and its install is still waiting on it.
  await expect.poll(held).toBeGreaterThan(0);
  expect(await workerState(page)).toEqual({ controller: "", installing: true });
  expect(await loads()).toBe(1);
});

test("a first visit whose worker script never comes starts the app after the wait", async ({ page, context }) => {
  const loads = await countLoads(page);
  const held = await holdAllRequests(context, /\/sw\.js\?/);
  const started = Date.now();
  await page.goto("/");
  await expectSignInBox(page, INSTALL_WAIT_MS + 10_000);
  expect(Date.now() - started).toBeGreaterThan(INSTALL_WAIT_MS - 1_000);
  expect(held()).toBeGreaterThan(0);
  expect(await loads()).toBe(1);
});

test("an older worker that is only slow to update lets the app start, with no reload", async ({ page, context }) => {
  const loads = await countLoads(page);
  const version = await underInstalledWorker(page);
  await serveNextShell(context);
  const held = await holdWorkerRequests(context, PRECACHED_FONT);
  const started = Date.now();
  await page.reload();
  await expectSignInBox(page, INSTALL_WAIT_MS + 10_000);
  // It waited the update out, under the older worker, and did not reload.
  expect(Date.now() - started).toBeGreaterThan(INSTALL_WAIT_MS - 1_000);
  expect(held()).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__COPILOT_PWA_VERSION)).toBe(`${version}-next`);
  expect((await workerState(page)).controller).toContain(`sw.js?v=${version}`);
  expect((await workerState(page)).controller).not.toContain("-next");
  expect(await loads()).toBe(2);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), `copilot_pwa_recovery_${version}-next`)).toBeNull();
});

test("an older worker whose update fails reloads the page once, then the app starts", async ({ page, context }) => {
  const loads = await countLoads(page);
  const version = await underInstalledWorker(page);
  await serveNextShell(context);
  let refused = 0;
  await context.route(/\/sw\.js\?v=[^&]*-next/, (route) => {
    refused += 1;
    return route.fulfill({ status: 500, body: "" });
  });
  await page.reload();
  await expect.poll(loads, { timeout: INSTALL_WAIT_MS }).toBe(3);
  await expectSignInBox(page);
  expect(refused).toBeGreaterThan(0);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), `copilot_pwa_recovery_${version}-next`)).toBe("1");
  // The recovery reloads only once.
  await page.waitForTimeout(2_000);
  expect(await loads()).toBe(3);
});

// A newer worker whose install takes most of the wait. It is served in place
// of the newer sw.js for the first install only: the update after it checks
// the script past the page's routes, finds the newer shell's own worker and
// installs that, whose precache the test then holds so it never takes the
// page over. The product's worker is not changed.
const SLOW_INSTALLING_WORKER = `self.addEventListener("install", (event) => {
  event.waitUntil(new Promise((resolve) => setTimeout(resolve, ${INSTALL_WAIT_MS - 4_000})));
});`;

test("the update and the take-over after it share one wait, with no reload", async ({ page, context }) => {
  const loads = await countLoads(page);
  const version = await underInstalledWorker(page);
  await serveNextShell(context);
  let served = 0;
  await context.route(/\/sw\.js\?v=[^&]*-next/, (route) => {
    served += 1;
    return route.fulfill({ status: 200, contentType: "text/javascript", body: SLOW_INSTALLING_WORKER });
  });
  const held = await holdWorkerRequests(context, PRECACHED_FONT);
  await page.reload();
  await expectSignInBox(page, INSTALL_WAIT_MS + 30_000);
  // The update came through after the slow install (the newer shell's own
  // worker asked for the held file), and the take-over had only what was left
  // of the 15 s, not its own 5 s on top: the app starts under the older worker.
  const waited = await bootstrapRequestedAfter(page);
  expect(waited).toBeGreaterThan(INSTALL_WAIT_MS - 1_000);
  expect(waited).toBeLessThan(INSTALL_WAIT_MS + 1_000);
  expect(served).toBeGreaterThan(0);
  expect(held()).toBeGreaterThan(0);
  expect((await workerState(page)).controller).toContain(`sw.js?v=${version}`);
  expect((await workerState(page)).controller).not.toContain("-next");
  expect(await loads()).toBe(2);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), `copilot_pwa_recovery_${version}-next`)).toBeNull();
});

// A newer worker whose install never ends: the update is in, the take-over
// never comes, and the recovery's unregister waits behind that install.
const STALLED_WORKER = `self.addEventListener("install", (event) => {
  event.waitUntil(new Promise(() => {}));
});`;

test("a newer install that stalls: the recovery does not reload, the app starts under the older worker at the 15 s", async ({ page, context }) => {
  const loads = await countLoads(page);
  const version = await underInstalledWorker(page);
  await serveNextShell(context);
  await context.route(/\/sw\.js\?v=[^&]*-next/, (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: STALLED_WORKER }));
  await page.reload();
  await expectSignInBox(page, INSTALL_WAIT_MS + 30_000);
  const waited = await bootstrapRequestedAfter(page);
  expect(waited).toBeGreaterThan(INSTALL_WAIT_MS - 1_000);
  expect(waited).toBeLessThan(INSTALL_WAIT_MS + 1_000);
  expect((await workerState(page)).controller).toContain(`sw.js?v=${version}`);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), `copilot_pwa_recovery_${version}-next`)).toBeNull();
  // No reload, then or when the unregister goes through later.
  await page.waitForTimeout(2_000);
  expect(await loads()).toBe(2);
});

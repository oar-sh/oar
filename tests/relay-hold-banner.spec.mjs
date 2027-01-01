import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import { escapeRe, tEn } from "./i18n-en.mjs";

import { apiOf } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";

const BY_PIPELINE = tEn('bots.hold.byPipeline', { pipeline: 'night-maintenance' }).replace(/^, /, '');

/**
 * The maintenance hold in the app, on a relay of its own:
 *
 * - A pipeline's relay_hold gate holds the relay: the banner says so, with
 *   since when and by which pipeline, on desktop and on a phone, light and
 *   dark. The status says it too, and never the hold's id.
 * - While held, another pipeline's run starts no step.
 * - At 1280 px the banner sits right of the sidebar, a widened one too.
 * - "Release now" is the owner's: the banner goes, the gate gives idle
 *   false with "released by the owner", and the waiting run goes on.
 *
 * Nothing is rebooted here: the gate's settle time is longer than the test,
 * so it never says idle, and the pipeline has no reboot step.
 */

const DESKTOP = { width: 1280, height: 860 };
const PHONE = { width: 390, height: 844 };
const lines = (...parts) => parts.join("\n");
const NIGHT = lines(
  "---",
  "pipeline: night-maintenance",
  "title: Night maintenance",
  "version: 1",
  "segments:",
  "  hold:",
  "    type: relay_hold",
  "    deadline_minutes: 30",
  "    settle_seconds: 1800",
  "    poll_seconds: 1",
  "---",
  "",
);
const OTHER = lines(
  "---",
  "pipeline: demo-build",
  "title: Demo build",
  "version: 1",
  "segments:",
  "  room:",
  "    type: resources",
  "---",
  "",
);

test.describe.serial("the maintenance hold banner", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  const ids = {};
  const runs = {};
  const api = (...args) => apiOf(relay)(...args);
  const runView = async (key) => (await api(`/api/pipelines/${encodeURIComponent(ids[key])}/runs/${encodeURIComponent(runs[key])}`)).payload;
  const holdOfStatus = async () => (await api("/api/status")).payload?.maintenanceHold ?? null;

  async function openApp(page, viewport, scheme) {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.togglePipelinesView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
  }

  async function start(key) {
    const started = await api(`/api/pipelines/${encodeURIComponent(ids[key])}/runs`, { method: "POST", body: { inputs: {} } });
    expect(started.status, JSON.stringify(started.payload)).toBe(200);
    runs[key] = String(started.payload?.run?.id || "");
    expect(runs[key]).not.toBe("");
  }

  const row = (page) => page.locator('#pending-action-banner [data-pending="maintenance-hold"]');

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    for (const [key, text] of [["night-maintenance", NIGHT], ["demo-build", OTHER]]) {
      const made = await api("/api/pipelines", { method: "POST", body: { text, state: "active" } });
      expect(made.status, JSON.stringify(made.payload)).toBe(200);
      ids[key] = made.payload.pipelineId;
    }
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("a relay that is not held shows no banner row", async ({ page }) => {
    expect(await holdOfStatus()).toBeNull();
    await openApp(page, DESKTOP, "light");
    await expect(row(page)).toHaveCount(0);
  });

  test("the gate holds the relay: the banner names the pipeline, on desktop and phone; another run waits", async ({ page }) => {
    await openApp(page, DESKTOP, "light");
    await start("night-maintenance");

    // The page learns it from the relay's event, without a reload.
    await expect(row(page)).toBeVisible({ timeout: 30_000 });
    await expect(row(page).locator(".pending-action-text"))
      .toHaveText(new RegExp(`^🛠️ ${escapeRe(tEn('bots.hold.held', { since: tEn('bots.hold.since', { time: 'HHMM' }), by: tEn('bots.hold.byPipeline', { pipeline: 'night-maintenance' }) })).replace('HHMM', '\\d{1,2}:\\d{2}( [AP]M)?')}$`));
    await expect(row(page).getByRole("button", { name: tEn('bots.hold.release') })).toBeVisible();

    const hold = await holdOfStatus();
    expect(hold?.phase).toBe("waiting");
    expect(hold?.by?.pipeline).toBe("night-maintenance");
    expect(Object.keys(hold).sort()).toEqual(["by", "phase", "since", "until"]);
    expect(JSON.stringify(hold)).not.toContain("hold_");

    // Another pipeline's run is written and starts no step.
    await start("demo-build");
    await page.waitForTimeout(3_000);
    const waiting = await runView("demo-build");
    expect(waiting?.run?.state, JSON.stringify(waiting?.run)).not.toBe("succeeded");
    expect((waiting?.steps || []).filter((step) => step.state === "succeeded" || step.state === "running")).toEqual([]);

    // A phone in the dark theme, after a reload: the row comes with the status.
    await openApp(page, PHONE, "dark");
    await expect(row(page)).toBeVisible({ timeout: 30_000 });
    await expect(row(page).locator(".pending-action-text")).toContainText(BY_PIPELINE);
    const button = row(page).getByRole("button", { name: tEn('bots.hold.release') });
    await expect(button).toBeVisible();
    const box = await button.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
  });

  test("at 1280 px the banner stays right of the sidebar, at its own width and a wide one", async ({ page }, testInfo) => {
    for (const percent of [null, 40]) {
      if (percent !== null) await page.evaluate((value) => localStorage.setItem("copilot_sidebar_width_pct_landscape", String(value)), percent);
      await openApp(page, DESKTOP, "dark");
      await expect(row(page)).toBeVisible({ timeout: 30_000 });
      const sidebar = await page.locator("#sidebar").boundingBox();
      const banner = await page.locator("#pending-action-banner").boundingBox();
      if (percent !== null) expect(sidebar.width).toBeGreaterThan(DESKTOP.width * 0.3);
      expect(banner.x, `sidebar ${percent ?? "default"}`).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);
      expect(banner.x + banner.width).toBeLessThanOrEqual(DESKTOP.width);
      await page.screenshot({ path: testInfo.outputPath(`hold-banner-1280-sidebar-${percent ?? "default"}.png`) });
    }
  });

  test("Release now ends the hold at once: the banner goes, the gate says not idle, the waiting run goes on", async ({ page }) => {
    await openApp(page, DESKTOP, "dark");
    await expect(row(page)).toBeVisible({ timeout: 30_000 });
    await row(page).getByRole("button", { name: tEn('bots.hold.release') }).click();
    await expect(row(page)).toHaveCount(0, { timeout: 30_000 });
    expect(await holdOfStatus()).toBeNull();

    await expect.poll(async () => (await runView("night-maintenance"))?.run?.state, { timeout: 30_000 }).toBe("succeeded");
    const gate = (await runView("night-maintenance")).steps.find((step) => step.segment === "hold");
    expect(gate.outputs.idle).toBe(false);
    expect(gate.outputs.reason).toBe("released by the owner");
    expect(gate.outputs.hold_id).toBeUndefined();

    await expect.poll(async () => (await runView("demo-build"))?.run?.state, { timeout: 30_000 }).toBe("succeeded");

    // Still gone after a reload.
    await page.reload();
    await page.waitForFunction(() => typeof window.togglePipelinesView === "function");
    await expect(row(page)).toHaveCount(0);
  });
});

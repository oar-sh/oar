import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { apiOf } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * The pipelines overview's organizer, on a relay of its own (desktop):
 *
 * - Search over the use line, Esc clears it; a tag added in the row's
 *   editor becomes a chip that filters the list.
 * - Pin two pipelines: Pinned and All pipelines headings, Alt+↑ reorders
 *   the pins and the order survives a reload; unpinned, the headings go.
 * - A control switch and Agents may run added to the Quick switches bar and
 *   flipped there; the values are the relay's after a reload. ⚡ in the
 *   header opens them outside the overview.
 * - The Paused switch on the pipeline's page: no revision; locked while the
 *   file pauses, and the relay refuses switching it off.
 * - Groups: two made, filled by dragging a row and by 📁, reordered by
 *   dragging a head, kept after a reload; one deleted, its pipeline stays.
 */

const DESKTOP = { width: 1280, height: 860 };
const lines = (...parts) => parts.join("\n");
const text = (key, title, { use = "", paused = false } = {}) => lines(
  "---",
  `pipeline: ${key}`,
  `title: ${title}`,
  ...(use ? [`use: ${use}`] : []),
  "version: 1",
  ...(paused ? ["run: { paused: true }"] : []),
  "controls:",
  "  window:",
  "    type: switch",
  "    title: Window",
  "---",
  "",
);
const PIPELINES = [
  ["asset-sync", "Asset sync", {}],
  ["deploy-check", "Deploy check", {}],
  ["nightly-report", "Nightly report", { use: "Run after midnight with the date as inputs.day" }],
];

test.describe.serial("the pipelines organizer", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  const ids = {};
  const api = (...args) => apiOf(relay)(...args);

  async function openApp(page) {
    await page.setViewportSize(DESKTOP);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.togglePipelinesView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
  }

  async function openPipelines(page) {
    const view = page.locator(".pipelines-view");
    await expect(async () => {
      if (!(await view.isVisible())) await page.evaluate(() => window.togglePipelinesView());
      await expect(view).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await expect(view.locator("[data-pipeline-org-search]")).toBeVisible();
    return view;
  }

  const rowKeys = (scope) => scope.locator(".pipeline-row .pipeline-key").allTextContents();
  const listed = async () => (await api("/api/pipelines")).payload;
  const one = async (key) => (await listed()).pipelines.find((entry) => entry.key === key);

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    for (const [key, title, options] of PIPELINES) {
      const made = await api("/api/pipelines", { method: "POST", body: { text: text(key, title, options), state: "active" } });
      expect(made.status, JSON.stringify(made.payload)).toBe(200);
      ids[key] = made.payload.pipelineId;
    }
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("search covers the use line; a tag becomes a chip that filters", async ({ page }) => {
    await openApp(page);
    const view = await openPipelines(page);
    expect(await rowKeys(view)).toEqual(["asset-sync", "deploy-check", "nightly-report"]);
    // No tags, no pins, no Quick switches: no chips, no headings, no bar.
    await expect(view.locator(".pipelines-org-chips")).toHaveCount(0);
    await expect(view.locator(".pipelines-group-heading")).toHaveCount(0);
    await expect(view.locator(".pipelines-quick-bar")).toHaveCount(0);

    const search = view.locator("[data-pipeline-org-search]");
    await search.fill("midnight");
    await expect.poll(() => rowKeys(view)).toEqual(["nightly-report"]);
    await expect(view.locator(".pipeline-use")).toHaveText("Run after midnight with the date as inputs.day");
    await expect(search).toBeFocused();
    await search.press("Escape");
    await expect.poll(() => rowKeys(view)).toEqual(["asset-sync", "deploy-check", "nightly-report"]);

    await view.locator(`[data-pipeline-org-tags="${ids["nightly-report"]}"]`).click();
    const input = view.locator(`[data-pipeline-org-tag-input="${ids["nightly-report"]}"]`);
    await input.fill("Night Job");
    await input.press("Enter");
    const chip = view.locator('.pipelines-org-chips [data-pipeline-org-chip="night-job"]');
    await expect(chip).toHaveText("night-job 1");
    expect((await one("nightly-report")).org.tags).toEqual(["night-job"]);
    await view.locator(`[data-pipeline-org-tags-done="${ids["nightly-report"]}"]`).click();
    await chip.click();
    await expect.poll(() => rowKeys(view)).toEqual(["nightly-report"]);
    await expect(chip).toHaveAttribute("aria-pressed", "true");
    await chip.click();
    await expect.poll(() => rowKeys(view)).toEqual(["asset-sync", "deploy-check", "nightly-report"]);
    // The tag made no revision.
    expect((await one("nightly-report")).version).toBe(1);
  });

  test("pins: Pinned on top, Alt+↑ reorders and the order survives a reload; unpinned, the headings go", async ({ page }) => {
    await openApp(page);
    let view = await openPipelines(page);
    await view.locator(`[data-pipeline-org-pin="${ids["deploy-check"]}"]`).click();
    await expect(view.locator(".pipelines-group-heading")).toHaveText([tEn("pipelines.view.pinned"), tEn("pipelines.view.allPipelines")]);
    await view.locator(`[data-pipeline-org-pin="${ids["nightly-report"]}"]`).click();
    const pinned = view.locator(".pipelines-group-heading", { hasText: tEn("pipelines.view.pinned") }).locator("xpath=following-sibling::ul[1]");
    await expect.poll(() => rowKeys(pinned)).toEqual(["deploy-check", "nightly-report"]);
    expect(await rowKeys(view)).toEqual(["deploy-check", "nightly-report", "asset-sync"]);

    await view.locator(`.pipeline-row[data-pipeline-id="${ids["nightly-report"]}"]`).focus();
    await page.keyboard.press("Alt+ArrowUp");
    await expect.poll(() => rowKeys(pinned)).toEqual(["nightly-report", "deploy-check"]);
    await page.reload();
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    view = await openPipelines(page);
    await expect.poll(() => rowKeys(view)).toEqual(["nightly-report", "deploy-check", "asset-sync"]);

    for (const key of ["nightly-report", "deploy-check"]) await view.locator(`[data-pipeline-org-pin="${ids[key]}"]`).click();
    await expect(view.locator(".pipelines-group-heading")).toHaveCount(0);
    await expect.poll(() => rowKeys(view)).toEqual(["asset-sync", "deploy-check", "nightly-report"]);
  });

  test("Quick switches: a control and Agents may run added from a row and flipped in the bar", async ({ page }) => {
    await openApp(page);
    let view = await openPipelines(page);
    const id = ids["nightly-report"];
    await view.locator(`[data-pipeline-org-picker="${id}"]`).click();
    await view.locator(`[data-pipeline-quick-add="control"][data-pipeline-quick-add-of="${id}"][data-pipeline-quick-add-key="window"]`).click();
    const bar = view.locator(".pipelines-quick-bar");
    await expect(bar).toBeVisible();
    // The picker stays open: the added switch is ticked, the next one is a tap away.
    await expect(view.locator(`[data-pipeline-quick-add="control"][data-pipeline-quick-add-of="${id}"]`)).toBeDisabled();
    await view.locator(`[data-pipeline-quick-add="agents_may_run"][data-pipeline-quick-add-of="${id}"]`).click();
    await expect(bar.locator(".pipeline-switch-label")).toHaveText(["Nightly report · Window", "Nightly report · Agents may run"]);

    const control = bar.locator(`[data-pipeline-quick-control="window"][data-pipeline-quick-of="${id}"]`);
    await expect(control).toHaveAttribute("aria-checked", "false");
    await control.click();
    await expect(control).toHaveAttribute("aria-checked", "true");
    // The row's own switch shows the same value.
    await expect(view.locator(`.pipeline-row[data-pipeline-id="${id}"] [data-pipeline-control="window"]`)).toHaveAttribute("aria-checked", "true");
    await bar.locator(`[data-pipeline-quick-agents="${id}"]`).click();
    await expect(bar.locator(`[data-pipeline-quick-agents="${id}"]`)).toHaveAttribute("aria-checked", "true");

    await page.reload();
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    view = await openPipelines(page);
    await expect(view.locator(`.pipelines-quick-bar [data-pipeline-quick-control="window"]`)).toHaveAttribute("aria-checked", "true");
    // Both entries are still there, in the order they were added.
    await expect(view.locator(".pipelines-quick-bar .pipeline-switch-label")).toHaveText(["Nightly report · Window", "Nightly report · Agents may run"]);
    await expect(view.locator(`.pipelines-quick-bar [data-pipeline-quick-agents="${id}"]`)).toHaveAttribute("aria-checked", "true");
    const after = await one("nightly-report");
    expect(after.controls.find((entry) => entry.key === "window").value).toBe("on");
    expect(after.agentsMayRun).toBe(true);
    expect(after.version).toBe(1);

    // Out of the overview (none open: the list goes too), ⚡ in the header opens the same switches.
    await page.evaluate(() => window.togglePipelinesView());
    await expect(view).toHaveCount(0);
    const quick = page.locator("#quick-switches-btn");
    await quick.click();
    const menu = page.locator(".pipelines-quick-menu");
    await expect(menu.locator(".pipeline-switch-label")).toHaveText(["Nightly report · Window", "Nightly report · Agents may run"]);
    const menuControl = menu.locator(`[data-pipeline-quick-control="window"][data-pipeline-quick-of="${id}"]`);
    await menuControl.click();
    await expect(menuControl).toHaveAttribute("aria-checked", "false");
    await expect.poll(async () => (await one("nightly-report")).controls.find((entry) => entry.key === "window").value).toBe("off");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(quick).toBeFocused();
  });

  test("the Paused switch on the page: no revision; locked while the file pauses", async ({ page }) => {
    await openApp(page);
    const view = await openPipelines(page);
    await view.locator(`.pipeline-row[data-pipeline-id="${ids["asset-sync"]}"] .pipeline-name`).click();
    const editor = page.locator(".pipeline-editor");
    const pause = editor.locator(`[data-pipeline-pause="${ids["asset-sync"]}"]`);
    await expect(pause).toHaveAttribute("aria-checked", "false");
    await pause.click();
    await expect(pause).toHaveAttribute("aria-checked", "true");
    await expect(editor.locator(".pipeline-editor-title .pipeline-state")).toHaveText("active · paused");
    let read = (await api(`/api/pipelines/${ids["asset-sync"]}`)).payload.pipeline;
    expect([read.paused, read.pausedBy, read.version]).toEqual([true, ["switch"], 1]);

    // The file pauses too: the switch stays on and locked, and the relay refuses switching it off.
    const saved = await api(`/api/pipelines/${ids["asset-sync"]}`, { method: "PATCH", body: { text: text("asset-sync", "Asset sync", { paused: true }), version: 1 } });
    expect(saved.status, JSON.stringify(saved.payload)).toBe(200);
    await page.reload();
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    const list = await openPipelines(page);
    await list.locator(`.pipeline-row[data-pipeline-id="${ids["asset-sync"]}"] .pipeline-name`).click();
    const locked = page.locator(`.pipeline-editor [data-pipeline-pause="${ids["asset-sync"]}"]`);
    await expect(locked).toBeDisabled();
    await expect(locked).toHaveAttribute("aria-checked", "true");
    await expect(page.locator(".pipeline-editor")).toContainText("edit the file to resume");
    const off = await api(`/api/pipelines/${ids["asset-sync"]}/pause`, { method: "POST", body: { on: false } });
    expect([off.status, off.payload.code]).toEqual([409, "PIPELINE_PAUSED_IN_FILE"]);
    read = (await api(`/api/pipelines/${ids["asset-sync"]}`)).payload.pipeline;
    expect(read.pausedBy).toEqual(["file", "switch"]);
  });

  test("groups: made, filled by drag and by 📁, reordered by dragging a head; kept after a reload; deleted, the pipelines stay", async ({ page }) => {
    await openApp(page);
    let view = await openPipelines(page);
    const section = (name) => view.locator(".pipelines-org-section").filter({ has: page.locator("h3", { hasText: new RegExp(`^${name} \\(`) }) });
    const heads = () => view.locator(".pipelines-org-section h3").allTextContents();
    await view.locator("[data-pipeline-org-group-by]").selectOption("group");
    await expect(view.locator(".pipelines-org-section h3")).toHaveText(["Not in a group (3)"]);
    for (const name of ["Daily", "Weekly"]) {
      await view.locator("[data-pipeline-org-group-new]").click();
      const input = view.locator('[data-pipeline-org-group-input="create"]');
      await input.fill(name);
      await input.press("Enter");
      await expect(section(name)).toHaveCount(1);
    }
    expect(await heads()).toEqual(["Daily (0)", "Weekly (0)", "Not in a group (3)"]);

    // A row's ⠿ dragged onto a group's section; another row moved with 📁.
    await view.locator(`[data-pipeline-org-drag-row="${ids["asset-sync"]}"]`).dragTo(section("Daily"));
    await expect.poll(() => rowKeys(section("Daily"))).toEqual(["asset-sync"]);
    await view.locator(`[data-pipeline-org-move="${ids["deploy-check"]}"]`).click();
    await view.locator(`[data-pipeline-org-move-of="${ids["deploy-check"]}"]`, { hasText: "Weekly" }).click();
    await expect.poll(() => rowKeys(section("Weekly"))).toEqual(["deploy-check"]);
    // A group's head dragged onto another's puts it before that one.
    await section("Weekly").locator("[data-pipeline-org-group-drag]").dragTo(section("Daily").locator("[data-pipeline-org-group-drag]"));
    await expect.poll(heads).toEqual(["Weekly (1)", "Daily (1)", "Not in a group (1)"]);

    await page.reload();
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    view = await openPipelines(page);
    await expect.poll(heads).toEqual(["Weekly (1)", "Daily (1)", "Not in a group (1)"]);
    expect(await rowKeys(section("Daily"))).toEqual(["asset-sync"]);
    // Groups make no revision.
    expect((await one("deploy-check")).version).toBe(1);

    const remove = section("Daily").locator("[data-pipeline-org-group-delete]");
    await remove.click();
    await expect(remove).toHaveText(tEn("pipelines.org.deleteGroupArmed"));
    await remove.click();
    await expect.poll(heads).toEqual(["Weekly (1)", "Not in a group (2)"]);
    expect((await listed()).pipelines.map((entry) => entry.key).sort()).toEqual(["asset-sync", "deploy-check", "nightly-report"]);
  });
});

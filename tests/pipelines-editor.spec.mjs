import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { apiOf } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * The Pipelines view and its editor, on a relay of its own:
 *
 * - Desktop: a new pipeline from the list, three segments from the palette,
 *   a wire dragged from an output port onto a segment, saved; the file has it.
 * - Desktop: a wire of the wrong type is refused with the reason; the text
 *   view shows an error at its line and the canvas goes read-only until it is
 *   fixed; Save; the history shows the diff, and Revert brings the old text back.
 * - Phone: `?pipeline=` opens the editor read-only (no palette, no Save,
 *   the text read-only, the canvas to look at).
 * - Texts from the file stay text.
 * - Desktop: a change whose check did not answer is not saved; what is typed
 *   in a panel field survives the repaint of a check's answer; leaving the
 *   view with unsaved changes asks, and Cancel stays; so does a session's
 *   pipeline pill, which would open a run in the editor's place.
 * - Desktop: a switch in the list flips without opening the pipeline, its
 *   value comes back after a reload, Space flips it with focus kept on it,
 *   and a refusal puts the old value back.
 * - A run started with Run… waits on its gate: the card is in the Inbox, as
 *   no session's; answered in the run view on a phone, the run ends, the card
 *   reads answered, and a second answer is refused.
 * - Desktop: a text with positions written by hand opens with every card
 *   where the text puts it and nothing to save; a change saved keeps them.
 */

const DESKTOP = { width: 1280, height: 860 };
const PHONE = { width: 390, height: 844 };
const lines = (...parts) => parts.join("\n");
const DEMO = lines(
  "---",
  "pipeline: demo",
  'title: "Demo <img src=x onerror=window.__pipelinesXss=1>"',
  "version: 1",
  "inputs:",
  "  - { name: id, type: text }",
  "segments:",
  "  design:",
  "    type: agent",
  "    inputs: { id: inputs.id }",
  "    outputs: [{ name: board, type: image }, { name: facts, type: json }]",
  "  review:",
  "    type: check",
  "    inputs: { board: { from: design.board, type: image } }",
  "layout:",
  "  inputs: [40, 40]",
  "  design: [320, 40]",
  "  review: [640, 40]",
  "---",
  "",
  "## design",
  "",
  "Draw {{inputs.id}}.",
  "",
);

test.describe.serial("the Pipelines editor", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  const api = (...args) => apiOf(relay)(...args);

  async function openApp(page, viewport, query = "") {
    await page.setViewportSize(viewport);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}${query}`);
    await page.waitForFunction(() => typeof window.togglePipelinesView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
  }

  async function openPipelines(page) {
    const view = page.locator(".pipelines-view");
    await expect(async () => {
      if (!(await view.isVisible())) await page.evaluate(() => window.togglePipelinesView());
      await expect(view).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    return view;
  }

  async function center(locator) {
    // A repaint between finding the element and measuring it (a late answer) answers no box: measured again.
    let box = null;
    await expect.poll(async () => (box = await locator.boundingBox()), { timeout: 10_000 }).toBeTruthy();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }

  async function drag(page, from, to) {
    const a = await center(from);
    const b = await center(to);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
    await page.mouse.move(b.x, b.y, { steps: 4 });
    await page.mouse.up();
  }

  const port = (page, node, side, name) => page.locator(`circle.pipeline-port[data-node="${node}"][data-side="${side}"][data-port="${name}"]`);
  const card = (page, node) => page.locator(`.pipeline-node[data-node="${node}"] .pipeline-node-box`);

  test.beforeAll(async () => {
    relay = await startRelayServer({ token: randomUUID() });
    const made = await api("/api/pipelines", { method: "POST", body: { text: DEMO } });
    expect(made.status, JSON.stringify(made.payload)).toBe(200);
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
  });

  test("desktop: a three-segment pipeline built on the canvas and saved", async ({ page }) => {
    await openApp(page, DESKTOP);
    const view = await openPipelines(page);
    await expect(page.locator("#pipelines-btn")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#input-area")).toBeHidden();
    await expect(view.locator(".pipeline-row .pipeline-name")).toHaveText("Demo <img src=x onerror=window.__pipelinesXss=1>");
    expect(await view.locator("img").count()).toBe(0);

    await view.locator("[data-pipeline-new]").click();
    await view.locator('input[name="key"]').fill("trio");
    await view.locator('input[name="title"]').fill("Three steps");
    await view.locator('.pipelines-new-form button[type="submit"]').click();
    const editor = page.locator(".pipeline-editor");
    await expect(editor.locator(".pipeline-key")).toHaveText("trio");
    await expect(editor.locator(".pipeline-canvas-empty")).toBeVisible();

    for (const type of ["agent", "check", "owner_gate"]) await editor.locator(`.pipeline-palette-item[data-segment-type="${type}"]`).click();
    await expect(editor.locator(".pipeline-node:not(.is-inputs)")).toHaveCount(3);
    await expect(editor.locator(".pipeline-dirty")).toHaveText(tEn("pipelines.view.unsaved"));
    // The new one is selected: the properties panel shows it.
    await expect(editor.locator(".pipeline-node.is-selected")).toHaveAttribute("data-node", "owner-gate");
    await expect(editor.locator(".pipeline-props")).toBeVisible();

    await drag(page, port(page, "check", "out", "verdict"), card(page, "owner-gate"));
    await expect(editor.locator('.pipeline-wire[data-wire="check.verdict>owner-gate.verdict"]')).toHaveCount(1);
    await expect(port(page, "owner-gate", "in", "verdict")).toHaveCount(1);

    await editor.locator("[data-pipeline-save]").click();
    await expect(editor.locator(".pipeline-banner.is-notice")).toHaveText(/Saved as revision 2\./);
    await expect(editor.locator(".pipeline-dirty")).toHaveCount(0);
    const saved = await api("/api/pipelines/trio");
    expect(saved.payload.pipeline.version).toBe(2);
    expect(Object.keys(saved.payload.pipeline.model.segments)).toEqual(["agent", "check", "owner-gate"]);
    expect(saved.payload.pipeline.model.segments["owner-gate"].inputs).toEqual({ verdict: "check.verdict" });
    expect(saved.payload.pipeline.text).toContain("title: Three steps");
  });

  test("desktop: a wrong wire refused; text errors at their lines; save, diff and revert", async ({ page }) => {
    await openApp(page, DESKTOP);
    const view = await openPipelines(page);
    await view.locator('.pipeline-row[data-pipeline-id]', { hasText: "demo" }).first().click();
    const editor = page.locator(".pipeline-editor");
    await expect(editor.locator(".pipeline-node[data-node='review']")).toBeVisible();

    await drag(page, port(page, "design", "out", "facts"), port(page, "review", "in", "board"));
    await expect(page.locator("#relay-toast")).toContainText("Not wired: Input board of review takes image, but design.facts gives json.");
    await expect(editor.locator(".pipeline-dirty")).toHaveCount(0);

    await editor.locator('[data-pipeline-tab="text"]').click();
    const area = editor.locator("[data-pipeline-text]");
    const original = await area.inputValue();
    await area.fill(original.replace("version: 1", "version: 1\nsegments: [oops"));
    await expect(editor.locator(".pipeline-text-line.is-error").first()).toBeVisible();
    await expect(editor.locator(".pipeline-finding.is-error").first()).toContainText("error:");
    await expect(editor.locator("[data-pipeline-save]")).toBeDisabled();
    await editor.locator('[data-pipeline-tab="canvas"]').click();
    await expect(editor.locator(".pipeline-canvas.is-read-only")).toBeVisible();
    await expect(editor.locator(".pipeline-canvas-note")).toContainText("The text has errors");

    await editor.locator('[data-pipeline-tab="text"]').click();
    await area.fill(original.replace("version: 1", "version: 1\n# a note from the text view"));
    await expect(editor.locator(".pipeline-finding")).toHaveCount(0);
    await editor.locator('[data-pipeline-tab="canvas"]').click();
    await expect(editor.locator(".pipeline-canvas.is-read-only")).toHaveCount(0);
    await editor.locator("[data-pipeline-save]").click();
    await expect(editor.locator(".pipeline-banner.is-notice")).toHaveText(/Saved as revision 2\./);

    await editor.locator('[data-pipeline-tab="history"]').click();
    await expect(editor.locator(".pipeline-revision")).toHaveCount(2);
    await editor.locator('[data-pipeline-rev="2"]').click();
    await expect(editor.locator(".pipeline-diff-line.is-added")).toHaveText(["+# a note from the text view"]);
    await editor.locator('[data-pipeline-rev="1"]').click();
    page.once("dialog", (dialog) => dialog.accept());
    await editor.locator('[data-pipeline-revert="1"]').click();
    await expect(editor.locator(".pipeline-banner.is-notice")).toHaveText(/Reverted to revision 1 \(now revision 3\)\./);
    await expect(editor.locator(".pipeline-revision")).toHaveCount(3);
    const read = await api("/api/pipelines/demo");
    expect(read.payload.pipeline.version).toBe(3);
    expect(read.payload.pipeline.text).toBe(DEMO);
    expect(await page.evaluate(() => window.__pipelinesXss)).toBeUndefined();
  });

  test("phone: ?pipeline= opens the editor read-only", async ({ page }) => {
    await openApp(page, PHONE, "&pipeline=demo");
    const editor = page.locator(".pipeline-editor");
    await expect(editor).toBeVisible({ timeout: 30_000 });
    await expect(editor.locator(".pipeline-key")).toHaveText("demo");
    await expect(editor).toContainText("Read-only on a narrow screen");
    await expect(editor.locator(".pipeline-editor-actions")).toHaveCount(0);
    await expect(editor.locator(".pipeline-palette")).toHaveCount(0);
    await expect(editor.locator(".pipeline-canvas.is-read-only")).toBeVisible();
    await expect(editor.locator(".pipeline-props select:not([disabled]), .pipeline-props input:not([disabled]), .pipeline-props textarea:not([disabled])")).toHaveCount(0);
    expect(new URL(page.url()).searchParams.has("pipeline")).toBe(false);
    // Nothing wider than the screen.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await editor.locator('[data-pipeline-tab="text"]').click();
    await expect(editor.locator("[data-pipeline-text]")).toHaveJSProperty("readOnly", true);
    // A tap on a card selects it; it cannot be dragged away.
    await editor.locator('[data-pipeline-tab="canvas"]').click();
    await card(page, "design").click();
    await expect(editor.locator(".pipeline-node.is-selected")).toHaveAttribute("data-node", "design");
    await expect(editor.locator(".pipeline-dirty")).toHaveCount(0);
  });

  test("desktop: an unchecked change is not saved; typing survives a check; leaving asks", async ({ page }) => {
    await openApp(page, DESKTOP);
    const view = await openPipelines(page);
    await view.locator('.pipeline-row[data-pipeline-id]', { hasText: "demo" }).first().click();
    const editor = page.locator(".pipeline-editor");
    await card(page, "design").click();
    const props = editor.locator(".pipeline-props");
    const control = (path) => props.locator(`[data-path='${JSON.stringify(path)}']`).first().locator("input, textarea, select").first();
    const timeout = control(["segments", "design", "timeout_minutes"]);
    const before = (await api("/api/pipelines/demo")).payload.pipeline.version;

    // The check does not answer (here: refused as too long): Save keeps the change and says why.
    await page.route("**/api/pipelines/check", (route) => route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ ok: false, error: "The pipeline text is too long.", code: "PIPELINE_TOO_LONG" }),
    }));
    await timeout.fill("30");
    await timeout.press("Tab");
    await expect(editor.locator(".pipeline-dirty")).toHaveText(tEn("pipelines.view.unsaved"));
    await editor.locator("[data-pipeline-save]").click();
    await expect(editor.locator(".pipeline-banner.is-notice")).toContainText("Not saved. The change could not be checked");
    await expect(editor.locator(".pipeline-dirty")).toHaveText(tEn("pipelines.view.unsaved"));
    expect((await api("/api/pipelines/demo")).payload.pipeline.version).toBe(before);
    await page.unroute("**/api/pipelines/check");
    await editor.locator("[data-pipeline-save]").click();
    await expect(editor.locator(".pipeline-banner.is-notice")).toHaveText(new RegExp(`Saved as revision ${before + 1}\\.`));
    expect((await api("/api/pipelines/demo")).payload.pipeline.model.segments.design.timeout_minutes).toBe(30);

    // A check held back while another field is typed in: its answer repaints the panel, the typing stays.
    let release = null;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route("**/api/pipelines/check", async (route) => {
      await held;
      await route.continue();
    });
    await timeout.fill("45");
    await timeout.press("Tab");
    // A text field (executor.model is a select now, the shared picker's).
    const cwd = control(["segments", "design", "executor", "cwd"]);
    await cwd.click();
    await cwd.pressSequentially("work");
    await cwd.evaluate((node) => { node.dataset.beforeCheck = "1"; });
    const answered = page.waitForResponse("**/api/pipelines/check");
    release();
    await answered;
    await expect(props.locator("[data-before-check]")).toHaveCount(0);
    await expect(cwd).toHaveValue("work");
    await expect(cwd).toBeFocused();
    await page.unroute("**/api/pipelines/check");

    // A session's pipeline pill opens a run in place of the editor: unsaved changes ask first; Cancel keeps them.
    await expect(editor.locator(".pipeline-dirty")).toHaveText(tEn("pipelines.view.unsaved"));
    await page.evaluate(() => {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "conv-pipeline-pill";
      pill.dataset.pipelineId = "demo";
      pill.dataset.runId = "run-elsewhere";
      pill.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:99999";
      pill.textContent = "demo";
      pill.setAttribute("onclick", "openPipelineFromPill(event,this)");
      document.body.append(pill);
    });
    let asked = 0;
    page.once("dialog", (dialog) => { asked += 1; dialog.dismiss(); });
    await page.locator("body > .conv-pipeline-pill").click();
    await expect.poll(() => asked).toBe(1);
    await expect(editor).toBeVisible();
    await expect(cwd).toHaveValue("work");
    await expect(editor.locator(".pipeline-dirty")).toHaveText(tEn("pipelines.view.unsaved"));
    await page.evaluate(() => document.querySelector("body > .conv-pipeline-pill")?.remove());

    // Leaving for another view with unsaved changes asks; Cancel stays in the editor.
    await expect(editor.locator(".pipeline-dirty")).toHaveText(tEn("pipelines.view.unsaved"));
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.evaluate(() => window.toggleProjectsView());
    await expect(editor).toBeVisible();
    await expect(editor.locator(".pipeline-dirty")).toHaveText(tEn("pipelines.view.unsaved"));
    await expect(page.locator("#pipelines-btn")).toHaveAttribute("aria-pressed", "true");
    page.once("dialog", (dialog) => dialog.accept());
    await page.evaluate(() => window.toggleProjectsView());
    await expect(page.locator(".pipeline-editor")).toHaveCount(0);
    await expect(page.locator("#pipelines-btn")).toHaveAttribute("aria-pressed", "false");
    expect((await api("/api/pipelines/demo")).payload.pipeline.version).toBe(before + 1);
  });

  test("desktop: a switch in the list flips without opening the pipeline, keeps its value over a reload, keeps focus on Space, and a refusal puts it back", async ({ page }) => {
    const text = lines(
      "---",
      "pipeline: switched",
      "title: Switched",
      "version: 1",
      "controls:",
      "  window: { type: switch, title: Maintenance window, default: off }",
      "segments:",
      "  work:",
      "    type: agent",
      "---",
      "",
    );
    const made = await api("/api/pipelines", { method: "POST", body: { text } });
    expect(made.status, JSON.stringify(made.payload)).toBe(200);
    const valueHere = async () => (await api("/api/pipelines/switched")).payload.pipeline.controls.find((control) => control.key === "window").value;

    await openApp(page, DESKTOP);
    const view = await openPipelines(page);
    const id = made.payload.pipelineId;
    const toggle = () => view.locator(`.pipeline-row[data-pipeline-id="${id}"] .pipeline-switch[data-pipeline-control="window"]`);
    await expect(toggle()).toHaveAttribute("aria-checked", "false");
    await expect(toggle()).toHaveAttribute("role", "switch");
    await expect(toggle()).toContainText("Maintenance window");

    // A tap flips it here and on the relay; the list stays, no editor opens.
    await toggle().click();
    await expect(toggle()).toHaveAttribute("aria-checked", "true");
    await expect.poll(valueHere).toBe("on");
    await expect(page.locator(".pipeline-editor")).toHaveCount(0);
    await expect(view.locator(".pipelines-list")).toBeVisible();

    // The value comes from the relay after a reload.
    await page.reload();
    await page.waitForFunction(() => typeof window.togglePipelinesView === "function");
    const again = await openPipelines(page);
    await expect(again.locator(`.pipeline-switch[data-pipeline-control-of="${id}"][data-pipeline-control="window"]`)).toHaveAttribute("aria-checked", "true");

    // From the keyboard: Space flips it, and focus stays on that switch (painted in place, not repainted).
    await toggle().focus();
    await page.keyboard.press("Space");
    await expect(toggle()).toHaveAttribute("aria-checked", "false");
    await expect.poll(valueHere).toBe("off");
    // Past the list's debounce: the flip's own event repaints nothing.
    await page.waitForTimeout(800);
    await expect(toggle()).toBeFocused();
    expect(await page.evaluate(() => document.activeElement?.dataset?.pipelineControl)).toBe("window");
    // A list load for another change replaces the rows: the same switch has focus again.
    const listed = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/pipelines" && response.request().method() === "GET");
    const other = await api("/api/pipelines", { method: "POST", body: { text: text.replace("pipeline: switched", "pipeline: switched-two").replace("title: Switched", "title: Switched two") } });
    expect(other.status, JSON.stringify(other.payload)).toBe(200);
    await listed;
    await expect(view.locator('.pipeline-row[data-pipeline-id] .pipeline-name', { hasText: "Switched two" })).toBeVisible();
    await expect(toggle()).toBeFocused();

    // A refusal puts the old value back and says why.
    await page.route("**/api/pipelines/*/controls", (route) => route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ error: "the relay refused the flip", code: "PIPELINE_CONFLICT" }),
    }));
    await toggle().click();
    await expect(page.locator("#relay-toast")).toContainText("Maintenance window stays off");
    await expect(toggle()).toHaveAttribute("aria-checked", "false");
    await expect(page.locator(".pipeline-editor")).toHaveCount(0);
    expect(await valueHere()).toBe("off");
    await page.unroute("**/api/pipelines/*/controls");
  });

  test("desktop and phone: a gate of a run started with Run… gets its card in the Inbox; answered in the run view, the run ends and the card is answered", async ({ browser, page }) => {
    const text = lines(
      "---",
      "pipeline: gated",
      "title: Gated release",
      "version: 1",
      "segments:",
      "  approve:",
      "    type: owner_gate",
      "    options: [Ship it, Hold]",
      "---",
      "",
      "## approve",
      "",
      "Ship the release?",
      "",
    );
    const made = await api("/api/pipelines", { method: "POST", body: { text, state: "active" } });
    expect(made.status, JSON.stringify(made.payload)).toBe(200);
    const id = made.payload.pipelineId;
    const cards = async () => ((await api("/api/inbox")).payload.relays.find((relay) => relay.self)?.items || [])
      .filter((item) => /Ship the release\?/.test(String(item.question || "")));

    // Run… from the editor: no session started it.
    await openApp(page, DESKTOP);
    const view = await openPipelines(page);
    await view.locator(`.pipeline-row[data-pipeline-id="${id}"]`).click();
    const editor = page.locator(".pipeline-editor");
    await expect(editor.locator(".pipeline-key")).toHaveText("gated");
    await editor.locator("[data-pipeline-run]").click();
    const form = editor.locator("[data-pipeline-run-form]");
    await expect(form).toContainText(tEn("pipelines.run.noInputs"));
    const started = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/runs") && response.request().method() === "POST");
    await form.locator('button[type="submit"]').click();
    const runId = (await (await started).json()).run.id;
    expect(runId).toBeTruthy();
    await expect(form.locator(".pipeline-run-result")).toContainText("started");

    // Its card is in the Inbox, as no session's: nothing to open.
    await expect.poll(async () => (await cards()).map((card) => card.status), { timeout: 30_000 }).toEqual(["pending"]);
    const [held] = await cards();
    expect(held.session?.id || "").toBe("");
    await page.evaluate(() => window.toggleInboxView());
    const item = page.locator(".inbox-view .inbox-item", { hasText: "Ship the release?" });
    await expect(item).toHaveCount(1, { timeout: 30_000 });
    await expect(item.locator(".inbox-item-session")).toHaveText(tEn("inbox.card.notInSession"));
    await expect(item.locator(".inbox-open-session")).toHaveCount(0);
    await expect(item.locator('.inbox-choice[data-choice="Ship it"]')).toBeVisible();

    // The run view on a phone: the gate's question and its options, full width, nothing wider than the screen.
    const context = await browser.newContext();
    try {
      const phone = await context.newPage();
      await openApp(phone, PHONE, `&pipeline=${encodeURIComponent(id)}&run=${encodeURIComponent(runId)}`);
      const answers = phone.locator(".pipeline-editor .pipeline-hold-answer");
      await expect(answers).toHaveCount(1, { timeout: 30_000 });
      await expect(answers.locator(".pipeline-hold-question")).toContainText("Ship the release?");
      const ship = answers.locator('.pipeline-hold-choice[data-run-hold-choice="Ship it"]');
      await expect(answers.locator(".pipeline-hold-choice")).toHaveText(["Ship it", "Hold"]);
      const box = await ship.boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThan(PHONE.width / 2);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      const holdId = await answers.getAttribute("data-hold-id");

      await ship.click();
      await expect(phone.locator(".pipeline-editor .pipeline-run-state.is-run-succeeded").first()).toBeVisible({ timeout: 30_000 });
      await expect(answers).toHaveCount(0);

      // The card is answered with it, here and in the open Inbox; a second answer is refused.
      await expect.poll(async () => (await cards()).map((card) => [card.status, card.choice]), { timeout: 15_000 }).toEqual([["answered", "Ship it"]]);
      await expect(item.locator(".inbox-item-outcome")).toContainText("Ship it", { timeout: 15_000 });
      await expect(item.locator(".inbox-choice")).toHaveCount(0);
      const again = await api(`/api/pipelines/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/holds/${encodeURIComponent(holdId)}/answer`, { method: "POST", body: { choice: "Hold" } });
      expect(again.status, JSON.stringify(again.payload)).toBe(409);
      expect(again.payload.code).toBe("PIPELINE_HOLD_GONE");
    } finally {
      await context.close();
    }
  });

  test("desktop: a text with positions by hand opens as it is, and Save after a change keeps every position", async ({ page }) => {
    // Crowded on purpose, as the old layout put cards: Arrange would move them all.
    const placed = lines(
      "---",
      "pipeline: placed",
      "version: 1",
      "inputs:",
      "  - { name: id, type: text }",
      "segments:",
      "  first:",
      "    type: agent",
      "    inputs: { id: inputs.id }",
      "    outputs: [{ name: note, type: text }]",
      "  second:",
      "    type: agent",
      "    inputs: { note: first.note }",
      "    outputs: [{ name: note, type: text }]",
      "  third:",
      "    type: agent",
      "    inputs: { a: first.note, b: second.note }",
      "layout:",
      "  inputs: [40, 40]",
      "  first: [300, 40]",
      "  second: [300, 250]",
      "  third: [560, 140]",
      "---",
      "",
    );
    const made = await api("/api/pipelines", { method: "POST", body: { text: placed } });
    expect(made.status, JSON.stringify(made.payload)).toBe(200);
    await openApp(page, DESKTOP);
    const view = await openPipelines(page);
    await view.locator(".pipeline-row[data-pipeline-id]", { hasText: "placed" }).first().click();
    const editor = page.locator(".pipeline-editor");
    await expect(editor.locator(".pipeline-key")).toHaveText("placed");
    for (const [node, at] of [["first", "300 40"], ["second", "300 250"], ["third", "560 140"]]) {
      await expect(editor.locator(`.pipeline-node[data-node="${node}"]`)).toHaveAttribute("transform", `translate(${at})`);
    }
    await expect(editor.locator(".pipeline-dirty")).toHaveCount(0);
    await expect(editor.locator("[data-pipeline-save]")).toBeDisabled();

    // One change in the panel, saved: the text gains that line and nothing else.
    await card(page, "third").click();
    const timeout = editor.locator(".pipeline-props").locator(`[data-path='${JSON.stringify(["segments", "third", "timeout_minutes"])}']`).first().locator("input").first();
    await timeout.fill("20");
    await timeout.press("Tab");
    await expect(editor.locator(".pipeline-dirty")).toHaveText(tEn("pipelines.view.unsaved"));
    await editor.locator("[data-pipeline-save]").click();
    await expect(editor.locator(".pipeline-banner.is-notice")).toHaveText(/Saved as revision 2\./);
    const saved = (await api("/api/pipelines/placed")).payload.pipeline;
    expect(saved.model.layout).toEqual({ inputs: [40, 40], first: [300, 40], second: [300, 250], third: [560, 140] });
    const added = saved.text.split("\n").filter((line) => !placed.split("\n").includes(line));
    expect(added).toEqual(["    timeout_minutes: 20"]);
  });
});

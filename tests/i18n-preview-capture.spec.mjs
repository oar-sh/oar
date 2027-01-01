import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { completeTurn, settleFakeWorkers, startConversation } from "./helpers/fake-worker.mjs";
import { waitForApp } from "./helpers/browser-signin.mjs";
import { apiOf, seeded } from "./project-seed-helpers.mjs";
import { repoRoot, startRelayServer } from "./relay-server-harness.mjs";
import { PROJECT_REF_COLUMN } from "../server/migrations/0045-session-project-ref.mjs";
import { createRelayAskService } from "../server/services/relay-ask-service.mjs";

// The i18n preview capture: the main screens of the app in one locale
// (OAR_PREVIEW_LOCALE), at a phone and a desktop size, one screenshot each
// under OAR_PREVIEW_OUT/<viewport>/<NN>-<screen>.png, and shots.json listing
// every screen with whether it opened. It checks nothing: the pictures are
// for a person to look at. Run it with tests/i18n-preview-run.mjs, which
// also draws the contact sheets; without OAR_PREVIEW_LOCALE the e2e run
// skips it.

test.skip(!process.env.OAR_PREVIEW_LOCALE, "run it with tests/i18n-preview-run.mjs");
test.describe.configure({ retries: 0 });
test.use({ serviceWorkers: "block", locale: "en-US", screenshot: "off", video: "off", trace: "off" });
test.setTimeout(120_000);

const LOCALE = String(process.env.OAR_PREVIEW_LOCALE || "en").trim();
const OUT = path.resolve(process.env.OAR_PREVIEW_OUT || path.join(repoRoot, "test-results", "i18n-preview", LOCALE));
const PREVIEW_VIEWPORTS = Object.freeze([
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 900 },
]);

const owner = { kind: "person" };

// Invented fixture data, in Greek as in the layout sweep: in every locale it
// reads as data, never as a text the app should have translated.
const SEED = {
  chat: "Δοκιμή συνομιλίας",
  reply: "Απάντηση με αρκετό κείμενο για δύο γραμμές στην οθόνη του τηλεφώνου, και λίγο ακόμα.",
  project: "Κήπος",
  milestone: "Παρτέρια",
  slice: "Χώμα",
  ask: "Ποιο φτυάρι;",
  relay: "Αγρός",
};

const GATED_PIPELINE = [
  "---", "pipeline: kipos-gate", "title: Πύλη", "version: 1", "segments:", "  approve:", "    type: owner_gate",
  "    options: [Ναι, Όχι]", "---", "", "## approve", "", "Συνέχεια;", "",
].join("\n");

let relay = null;
let conversationId = "";
let pipelineId = "";
let runId = "";
const shots = [];

test.beforeAll(async () => {
  test.setTimeout(240_000);
  relay = await startRelayServer({ token: randomUUID() });
  const api = apiOf(relay);
  const ready = await api("/api/models/snapshot", { method: "POST", body: { source: "e2e-harness:copilot-ready", models: ["gpt-5.4-mini"] } });
  expect(ready.status, JSON.stringify(ready.payload)).toBe(200);
  const opts = { baseUrl: () => relay.baseUrl, token: () => relay.token };
  const queued = await startConversation({ text: SEED.chat, title: SEED.chat }, opts);
  conversationId = queued.conversationId;
  await completeTurn(queued, { text: SEED.reply, model: "gpt-5.4-mini", mode: "agent" }, opts);
  const gated = await api("/api/pipelines", { method: "POST", body: { text: GATED_PIPELINE, state: "active" } });
  expect(gated.status, JSON.stringify(gated.payload)).toBe(200);
  pipelineId = gated.payload.pipelineId;
  const run = await api(`/api/pipelines/${encodeURIComponent(pipelineId)}/runs`, { method: "POST", body: { inputs: {} } });
  expect(run.status, JSON.stringify(run.payload)).toBe(200);
  runId = run.payload?.run?.id || run.payload?.runId || "";
  relay = await seeded(relay, (service, db, selfRelayId) => {
    service.createProject(owner, { key: "kipos", name: SEED.project, goal: SEED.project });
    service.addMilestone(owner, "kipos", { key: "beds", title: SEED.milestone });
    service.addSlice(owner, "kipos", { milestone: "beds", key: "soil", title: SEED.slice });
    service.updateProject(owner, "kipos", { state: "active" });
    const read = service.readProject("kipos", { historyLimit: 0 });
    const sliceId = read.milestones.flatMap((m) => m.slices).find((s) => s.key === "soil").id;
    const ref = { homeRelayId: selfRelayId, projectId: read.project.id, sliceId, setAt: new Date().toISOString() };
    db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(ref), conversationId);
    const agent = { kind: "agent", relayId: selfRelayId, conversationId, calledAs: conversationId, rights: [], lineage: [{ relayId: selfRelayId, conversationId }] };
    service.setSliceState(agent, "kipos", "soil", { state: "in_progress" });
    createRelayAskService({ db, logger: { log() {}, warn() {} } }).create({ conversationId, createdBy: conversationId, question: SEED.ask, options: ["Α", "Β"] });
  });
  // An invented relay name, so the host's name shows nowhere (inbox groups, About).
  const named = await apiOf(relay)("/api/settings/pwa-app-name", { method: "POST", body: { appName: SEED.relay } });
  expect(named.status, JSON.stringify(named.payload)).toBe(200);
});

test.afterAll(async () => {
  await settleFakeWorkers().catch(() => {});
  await relay?.stop();
  relay = null;
  writeShots();
});

// The screens, in sheet order: [name, title, open(page, vp), extra query].
const SCREENS = [
  ["chat", "Chat", async (page) => openChat(page)],
  ["composer", "Composer settings", async (page) => {
    await openChat(page);
    await page.locator("#composer-settings-btn").click();
    await expect(page.locator("#composer-settings")).toBeVisible();
  }],
  ["sidebar", "Sidebar", async (page, vp) => {
    if (vp.name !== "phone") return;
    await expect(async () => {
      if (!(await page.locator("#sidebar.open").count())) await page.locator("#sidebar-toggle").click();
      await expect(page.locator("#sidebar.open")).toHaveCount(1, { timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  }],
  ["settings-appearance", "Settings › Appearance", async (page) => openSettings(page, "appearance")],
  ["settings-bots", "Settings › Bots", async (page) => openSettings(page, "bots")],
  ["project-page", "Project page", async (page) => {
    const view = await openView(page, ".projects-view", "toggleProjectsView");
    await view.locator(".project-row", { hasText: SEED.milestone }).locator(".project-name").first().click();
    await expect(page.locator(".project-page")).toBeVisible();
  }],
  ["pipeline-editor", "Pipeline editor", async (page) => {
    const view = await openView(page, ".pipelines-view", "togglePipelinesView");
    await view.locator(`.pipeline-row[data-pipeline-id="${pipelineId}"] .pipeline-row-head .pipeline-key`).click();
    await expect(page.locator(".pipeline-editor .pipeline-key")).toHaveText("kipos-gate");
  }],
  ["pipeline-run", "Pipeline run", async (page) => {
    await expect(page.locator(".pipeline-editor .pipeline-run-state").first()).toBeVisible({ timeout: 30_000 });
  }, () => `&pipeline=${encodeURIComponent(pipelineId)}&run=${encodeURIComponent(runId)}`],
  ["inbox", "Inbox", async (page) => {
    await openView(page, ".inbox-view", "toggleInboxView");
    await expect(page.locator(".inbox-view .inbox-item").first()).toBeVisible({ timeout: 30_000 });
  }],
  ["card", "Question card", async (page) => {
    await openChat(page);
    await page.locator("#questions-btn").click();
    await expect(page.locator("#questions-panel .inbox-item").first()).toBeVisible({ timeout: 20_000 });
  }],
  ["explorer", "Explorer", async (page) => {
    await page.waitForFunction(() => typeof window.openRepoBrowser === "function");
    await page.evaluate(() => window.openRepoBrowser());
    await expect(page.locator("#repo-browser-modal")).toHaveClass(/visible/);
    await page.waitForTimeout(800);
  }],
  ["about", "About", async (page) => {
    await openChat(page);
    await expect(async () => {
      if (!(await page.locator("#chat-actions-menu").isVisible())) await page.locator("#chat-actions-menu-btn").click();
      await expect(page.locator("#chat-actions-menu")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    await page.locator("#chat-menu-about").click();
    await expect(page.locator('#summary-modal[data-kind="about"]')).toHaveClass(/visible/);
  }],
];

for (const vp of PREVIEW_VIEWPORTS) {
  test.describe(`${LOCALE} ${vp.name} ${vp.width}x${vp.height}`, () => {
    SCREENS.forEach(([name, title, open, extra = ""], index) => {
      test(name, async ({ page }) => {
        const file = `${vp.name}/${String(index + 1).padStart(2, "0")}-${name}.png`;
        const shot = { screen: name, title, viewport: vp.name, file, opened: false };
        shots.push(shot);
        try {
          await openApp(page, vp, typeof extra === "function" ? extra() : extra);
          await open(page, vp);
          shot.opened = true;
        } catch (error) {
          shot.error = String(error?.message || error).split("\n")[0].slice(0, 300);
        }
        await page.waitForTimeout(400);
        await neutralPaths(page).catch(() => {});
        fs.mkdirSync(path.join(OUT, vp.name), { recursive: true });
        await page.screenshot({ path: path.join(OUT, file) }).catch((error) => { shot.error ||= String(error?.message || error).slice(0, 300); });
      });
    });
  });
}

async function openApp(page, vp, extra = "") {
  await page.setViewportSize({ width: vp.width, height: vp.height });
  await page.addInitScript((locale) => {
    try {
      localStorage.setItem("oar_locale", locale);
      localStorage.removeItem("copilot_last_conv");
    } catch {}
  }, LOCALE);
  await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}${extra}`);
  await waitForApp(page);
  await expect(page.locator("#startup-loading")).toHaveCount(0);
}

async function openChat(page) {
  await page.evaluate((id) => window.openConversation(id), conversationId);
  await expect(page.locator("#messages .msg", { hasText: SEED.reply.slice(0, 20) }).first()).toBeVisible({ timeout: 20_000 });
}

async function openSettings(page, tab) {
  await page.evaluate((t) => window.openSettingsModal(t), tab);
  await expect(page.locator("#settings-modal")).toHaveClass(/visible/);
  await expect(page.locator(`#settings-panel-${tab}`)).toBeVisible();
  await page.waitForTimeout(500);
}

async function openView(page, selector, toggle) {
  const view = page.locator(selector);
  await expect(async () => {
    if (!(await view.isVisible())) await page.evaluate((fn) => window[fn](), toggle);
    await expect(view).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await page.waitForTimeout(500);
  return view;
}

// The host's paths (the checkout, the test server's temp state, the home
// folder) as neutral ones in the page's text, right before the picture: the
// sheets go to people, and the machine they were taken on is none of theirs.
async function neutralPaths(page) {
  const swaps = [
    [relay.stateRoot, "/home/dev/.oar-test"],
    [repoRoot, "/home/dev/oar"],
    [os.homedir(), "/home/dev"],
  ].filter(([from]) => from && from.length > 1).sort((a, b) => b[0].length - a[0].length);
  await page.evaluate(({ swaps, folder }) => {
    // The checkout's folder name alone (the explorer's root), as a whole word.
    const name = new RegExp(`(^|[\\s/])${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s/])`, "g");
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      let text = node.nodeValue;
      for (const [from, to] of swaps) text = text.split(from).join(to);
      text = text.replace(name, "$1oar");
      if (text !== node.nodeValue) node.nodeValue = text;
    }
  }, { swaps, folder: path.basename(repoRoot) });
}

function writeShots() {
  fs.mkdirSync(OUT, { recursive: true });
  const order = (s) => PREVIEW_VIEWPORTS.findIndex((v) => v.name === s.viewport) * 100 + SCREENS.findIndex(([n]) => n === s.screen);
  const sorted = [...shots].sort((a, b) => order(a) - order(b));
  fs.writeFileSync(path.join(OUT, "shots.json"), `${JSON.stringify({ locale: LOCALE, shots: sorted }, null, 2)}\n`);
}

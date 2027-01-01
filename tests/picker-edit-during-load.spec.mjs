import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";

import { resolveDatabaseFile } from "../server/services/database-file.mjs";
import { repoRoot, startRelayServer } from "./relay-server-harness.mjs";

/**
 * A chat picked from the list on a slow link: its transcript answer is held
 * back 3 s. The relay answers at once, before the pick below; the page gets
 * that older answer only after it.
 *
 * A model, mode or effort picked meanwhile is stored (PATCH); the older answer
 * used to put the values from before the pick back into the pickers, and the
 * next Send stored them again. Now a pick made after the request was sent wins
 * over its answer, in the picked field only and in that chat only; a billing
 * switch the same way. A pick the relay refused goes back to what the relay
 * has. Plan only is not part of the transcript answer's state on the page.
 *
 * A Claude chat answered by the stand-in worker
 * (tests/fixtures/claude-stand-in-session-worker.mjs), set up as in
 * tests/new-chat-first-send.spec.mjs. No model is asked.
 */

const fixtures = path.join(repoRoot, "server", "services", "fixtures");
const standInWorker = path.join(repoRoot, "tests", "fixtures", "claude-stand-in-session-worker.mjs");

const MODEL = "claude-opus-5";
const OTHER_MODEL = "claude-sonnet-5";
const CLAUDE_SETTINGS = {
  claude_enabled: "true",
  claude_model: MODEL,
  claude_models: JSON.stringify([MODEL, OTHER_MODEL]),
  claude_model_efforts: JSON.stringify({ [MODEL]: ["low", "medium", "high"], [OTHER_MODEL]: ["low", "medium", "high"] }),
};
const replyTo = (prompt) => `Stand-in worker reply: ${prompt}`;
const HOLD_MS = 3_000;
// The SDK install, a worker launch and one delivery, on a loaded machine.
const LAUNCH_TIMEOUT = 90_000;

// Each test stands alone: a failed one does not stop the others (a new
// worker then starts its own relay).
test.describe("Picks made while a chat's transcript is on its way", () => {
  test.describe.configure({ timeout: 240_000 });

  let relay = null;
  let tmuxDir = "";

  const recordsDir = () => path.join(relay.stateRoot, "worker-records");
  const readRecords = () => (fs.existsSync(recordsDir())
    ? fs.readdirSync(recordsDir()).filter((name) => name.endsWith(".json")).map((name) => {
      try { return JSON.parse(fs.readFileSync(path.join(recordsDir(), name), "utf8")); } catch { return null; }
    }).filter(Boolean)
    : []);

  async function relayApi(method, route, body) {
    const response = await fetch(`${relay.baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${relay.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let parsed = null;
    try { parsed = await response.json(); } catch {}
    return { status: response.status, body: parsed };
  }

  async function listedConversations() {
    const listed = await relayApi("GET", "/api/conversations");
    return Array.isArray(listed.body) ? listed.body : (listed.body?.conversations || []);
  }

  function seedClaudeSettings() {
    const db = new Database(resolveDatabaseFile(relay.dataDir).path);
    try {
      const now = new Date().toISOString();
      const upsert = db.prepare(`
        INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `);
      for (const [key, value] of Object.entries(CLAUDE_SETTINGS)) upsert.run(key, value, now);
    } finally {
      db.close();
    }
  }

  function killOwnTmuxServer() {
    if (!tmuxDir) return;
    try {
      execFileSync("tmux", ["kill-server"], { stdio: "ignore", env: { ...process.env, TMUX_TMPDIR: tmuxDir, TMUX: "" } });
    } catch {
      // No server (no worker was launched in tmux, or no tmux on this host).
    }
  }

  test.beforeAll(async () => {
    // host-platform: the store and the relay spawn the launcher this host's OS can run.
    const stubExt = process.platform === "win32" ? ".cmd" : ".sh"; // host-platform: launcher per OS
    relay = await startRelayServer({
      token: randomUUID(),
      allowCli: true,
      persistWorkerConfig: true,
      overrides: ({ stateRoot }) => {
        tmuxDir = path.join(stateRoot, "tmux");
        fs.mkdirSync(tmuxDir, { recursive: true, mode: 0o700 });
        return {
          COPILOT_WEB_RELAY_CLAUDE_WORKER_PATH: standInWorker,
          COPILOT_WEB_RELAY_AGENT_SDK_INSTALL_COMMAND: path.join(fixtures, `agent-sdk-install-stub${stubExt}`),
          OAR_SDK_DIR: path.join(stateRoot, "sdks"),
          OAR_AGENT_SDK_SOURCE: "store",
          TMUX_TMPDIR: tmuxDir,
          TMUX: "",
          TMUX_PANE: "",
        };
      },
    });
    seedClaudeSettings();
  });

  test.afterAll(async () => {
    if (relay) {
      // Each delete of a chat with an idle worker waits out its 3 s stop grace: one by one they could run past the hook's timeout (the describe's, above).
      await Promise.all((await listedConversations().catch(() => [])).map((conversation) =>
        relayApi("DELETE", `/api/conversation/${encodeURIComponent(conversation.id)}`).catch(() => {})));
      for (const record of readRecords()) {
        try { process.kill(record.pid); } catch {}
      }
    }
    killOwnTmuxServer();
    if (relay) await relay.stop();
    relay = null;
  });

  async function openApp(browser, prepare = async () => {}) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await prepare(context);
    const page = await context.newPage();
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => typeof window.showContext === "function");
    return { context, page };
  }

  // Routes go first: a poll still out at the close then has no handler left to
  // answer it on a disposed response (it is dropped, not failed).
  async function closeApp(context) {
    for (const page of context.pages()) await page.unrouteAll({ behavior: "ignoreErrors" });
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }

  async function bootstrapChat(body) {
    const made = await relayApi("POST", "/api/conversation/bootstrap", { providerType: "claude", ...body });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const conversationId = String(made.body?.conversationId || "");
    expect(conversationId).toBeTruthy();
    return conversationId;
  }

  async function storedPreferences(conversationId) {
    const row = (await listedConversations()).find((conversation) => conversation.id === conversationId);
    return { model: row?.preferredModel, mode: row?.preferredRelayMode, effort: row?.preferredReasoningEffort };
  }

  const pickers = (page) => page.evaluate(() => ({
    model: document.getElementById("model-select")?.value,
    mode: document.getElementById("mode-select")?.value,
    effort: document.getElementById("reasoning-effort-select")?.value,
  }));

  // The chat's transcript: the relay is asked at once, the page gets the
  // answer HOLD_MS later (`edit` may change it first). `asked` resolves once
  // the relay has answered, so a pick made after it is newer than the answer.
  function holdTranscript(page, conversationId, { edit = (answer) => answer, held = () => true } = {}) {
    const state = { asked: null, answered: null };
    let markAsked = () => {};
    let markAnswered = () => {};
    const arm = () => {
      state.asked = new Promise((resolve) => { markAsked = resolve; });
      state.answered = new Promise((resolve) => { markAnswered = resolve; });
    };
    arm();
    state.arm = arm;
    page.route((url) => new URL(url).pathname === `/api/conversation/${conversationId}`, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      // A poll still out when the test closes its page has no one to answer.
      let response;
      let answer;
      try {
        response = await route.fetch();
        answer = edit(await response.json());
      } catch (error) {
        if (page.isClosed()) return;
        throw error;
      }
      const holding = held();
      markAsked();
      if (holding) await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
      await route.fulfill({ response, json: answer });
      if (holding) setTimeout(markAnswered, 300);
    });
    return state;
  }

  async function openFromList(page, conversationId) {
    await page.locator(`#conv-list .conv-item[data-conversation-id="${conversationId}"]`).click();
  }

  const pick = (page, select, value) => page.selectOption(select, value, { force: true });

  test("a model picked while the transcript is on its way stays, and the next Send carries it", async ({ browser }) => {
    const pickedId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Kiln schedule" });
    const { context, page } = await openApp(browser);
    try {
      // The answer says another effort than the list row, but the write sent
      // later stored the page's: the write's answer is newer, its effort stands.
      const hold = holdTranscript(page, pickedId, { edit: (answer) => ({ ...answer, preferredReasoningEffort: "medium" }) });
      await openFromList(page, pickedId);
      await hold.asked;
      await expect(page.locator("#model-select")).toHaveValue(OTHER_MODEL);
      const stored = page.waitForResponse((response) => response.url().endsWith(`/api/conversation/${pickedId}/preferences`));
      await pick(page, "#model-select", MODEL);
      expect((await stored).status()).toBe(200);
      await hold.answered;
      expect(await pickers(page)).toEqual({ model: MODEL, mode: "plan", effort: "low" });
      expect(await storedPreferences(pickedId)).toEqual(await pickers(page));
      expect((await storedPreferences(pickedId)).model).toBe(MODEL);
      const posts = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/api/message") && request.method() === "POST") posts.push(JSON.parse(request.postData() || "{}"));
      });
      const prompt = "Count the clay jars by the kiln.";
      await page.fill("#msg-input", prompt);
      await page.click("#send-btn");
      await expect(page.locator(".msg.assistant", { hasText: replyTo(prompt) }).last()).toBeVisible({ timeout: LAUNCH_TIMEOUT });
      expect(posts.map((post) => [post.conversationId, post.model, post.relayMode, post.reasoningEffort])).toEqual([[pickedId, MODEL, "plan", "low"]]);
      expect((await storedPreferences(pickedId)).model).toBe(MODEL);
    } finally {
      await closeApp(context);
    }
  });

  test("a mode picked while the transcript is on its way stays; another chat's answer keeps its own", async ({ browser }) => {
    const pickedId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Glaze recipes" });
    const otherId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Shelf labels" });
    const { context, page } = await openApp(browser);
    try {
      const hold = holdTranscript(page, pickedId, { edit: (answer) => ({ ...answer, preferredModel: MODEL }) });
      await openFromList(page, pickedId);
      await hold.asked;
      await expect(page.locator("#mode-select")).toHaveValue("plan");
      const stored = page.waitForResponse((response) => response.url().endsWith(`/api/conversation/${pickedId}/preferences`));
      await pick(page, "#mode-select", "ask");
      expect((await stored).status()).toBe(200);
      await hold.answered;
      // The write's answer is newer than the transcript's edited model.
      expect(await pickers(page)).toEqual({ model: OTHER_MODEL, mode: "ask", effort: "low" });
      expect(await storedPreferences(pickedId)).toEqual(await pickers(page));
      expect((await storedPreferences(pickedId)).mode).toBe("ask");
      // The other chat, its answer held as well: its own mode, not the pick.
      const otherHold = holdTranscript(page, otherId);
      await openFromList(page, otherId);
      await otherHold.answered;
      expect(await pickers(page)).toEqual({ model: OTHER_MODEL, mode: "plan", effort: "low" });
      expect(await storedPreferences(otherId)).toEqual({ model: OTHER_MODEL, mode: "plan", effort: "low" });
    } finally {
      await closeApp(context);
    }
  });

  test("an effort picked while the transcript is on its way stays", async ({ browser }) => {
    const pickedId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Clay orders" });
    const { context, page } = await openApp(browser);
    try {
      const hold = holdTranscript(page, pickedId, { edit: (answer) => ({ ...answer, preferredRelayMode: "ask" }) });
      await openFromList(page, pickedId);
      await hold.asked;
      await expect(page.locator("#reasoning-effort-select")).toHaveValue("low");
      const stored = page.waitForResponse((response) => response.url().endsWith(`/api/conversation/${pickedId}/preferences`));
      await pick(page, "#reasoning-effort-select", "high");
      expect((await stored).status()).toBe(200);
      await hold.answered;
      // The write's answer is newer than the transcript's edited mode.
      expect(await pickers(page)).toEqual({ model: OTHER_MODEL, mode: "plan", effort: "high" });
      expect(await storedPreferences(pickedId)).toEqual(await pickers(page));
      expect((await storedPreferences(pickedId)).effort).toBe("high");
    } finally {
      await closeApp(context);
    }
  });

  test("a pick the relay refused while the transcript is on its way goes back to what the relay has", async ({ browser }) => {
    const pickedId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Kiln repairs" });
    const { context, page } = await openApp(browser);
    try {
      // The write fails once the answer is on the page.
      let releaseRefusal = () => {};
      const refusalHeld = new Promise((resolve) => { releaseRefusal = resolve; });
      await page.route((url) => new URL(url).pathname === `/api/conversation/${pickedId}/preferences`, async (route) => {
        await refusalHeld;
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "The conversation store is busy." }) });
      });
      const hold = holdTranscript(page, pickedId);
      await openFromList(page, pickedId);
      await hold.asked;
      await pick(page, "#model-select", MODEL);
      await hold.answered;
      // Until the relay says no, the pick stands.
      expect((await pickers(page)).model).toBe(MODEL);
      const refused = page.waitForResponse((response) => response.url().endsWith(`/api/conversation/${pickedId}/preferences`));
      releaseRefusal();
      expect((await refused).status()).toBe(500);
      await expect(page.locator("#model-select")).toHaveValue(OTHER_MODEL);
      expect(await pickers(page)).toEqual({ model: OTHER_MODEL, mode: "plan", effort: "low" });
      expect(await storedPreferences(pickedId)).toEqual({ model: OTHER_MODEL, mode: "plan", effort: "low" });
    } finally {
      await closeApp(context);
    }
  });

  // The chat's preference writes, each held until let go: `answer(n)` says
  // whether the relay takes the nth write (it goes through) or refuses it (500).
  function holdWrites(page, conversationId, answer) {
    const letGo = [];
    const seen = [];
    let count = 0;
    page.route((url) => new URL(url).pathname === `/api/conversation/${conversationId}/preferences`, async (route) => {
      const n = count++;
      seen.push(JSON.parse(route.request().postData() || "{}"));
      await new Promise((resolve) => { letGo[n] = resolve; });
      if (answer(n)) return route.continue();
      return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "The conversation store is busy." }) });
    });
    const writeLanded = () => page.waitForResponse((response) => response.url().endsWith(`/api/conversation/${conversationId}/preferences`));
    return { seen, release: async (n) => { await expect.poll(() => seen.length).toBeGreaterThan(n); const landed = writeLanded(); letGo[n](); return (await landed).status(); } };
  }

  test("two picks of one field, both refused while both are out, go back to the relay's value", async ({ browser }) => {
    const pickedId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Glaze firing" });
    const { context, page } = await openApp(browser);
    try {
      const hold = holdTranscript(page, pickedId);
      const writes = holdWrites(page, pickedId, () => false);
      await openFromList(page, pickedId);
      await hold.answered;
      await pick(page, "#reasoning-effort-select", "medium");
      await expect.poll(() => writes.seen.length).toBe(1);
      await pick(page, "#reasoning-effort-select", "high");
      await expect.poll(() => writes.seen.map((write) => write.preferredReasoningEffort)).toEqual(["medium", "high"]);
      expect(await writes.release(0)).toBe(500);
      expect(await writes.release(1)).toBe(500);
      await expect(page.locator("#reasoning-effort-select")).toHaveValue("low");
      expect(await pickers(page)).toEqual({ model: OTHER_MODEL, mode: "plan", effort: "low" });
      expect(await storedPreferences(pickedId)).toEqual({ model: OTHER_MODEL, mode: "plan", effort: "low" });
    } finally {
      await closeApp(context);
    }
  });

  test("a taken pick, then a refused one, while the transcript is on its way: the taken value stays", async ({ browser }) => {
    const pickedId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Clay jar sizes" });
    const { context, page } = await openApp(browser);
    try {
      const hold = holdTranscript(page, pickedId);
      const writes = holdWrites(page, pickedId, (n) => n === 0);
      await openFromList(page, pickedId);
      await hold.asked;
      await pick(page, "#reasoning-effort-select", "medium");
      expect(await writes.release(0)).toBe(200);
      await pick(page, "#reasoning-effort-select", "high");
      // The held answer (low) lands first, then the refusal.
      await hold.answered;
      expect((await pickers(page)).effort).toBe("high");
      expect(await writes.release(1)).toBe(500);
      await expect(page.locator("#reasoning-effort-select")).toHaveValue("medium");
      expect(await pickers(page)).toEqual({ model: OTHER_MODEL, mode: "plan", effort: "medium" });
      expect(await storedPreferences(pickedId)).toEqual({ model: OTHER_MODEL, mode: "plan", effort: "medium" });
    } finally {
      await closeApp(context);
    }
  });

  test("a billing switch made while the transcript is on its way stays", async ({ browser }) => {
    const pickedId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Pottery ledger" });
    const awayId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Jar sizes" });
    // Claude API on with a key, and a switch the relay takes: the page's view
    // of both, so no key is needed. The transcript says the subscription.
    const { context, page } = await openApp(browser, (context) => context.route(
      (url) => new URL(url).pathname === "/api/settings/claude-api",
      (route) => (route.request().method() === "GET"
        ? route.fulfill({ json: { configured: true, enabled: true, availableModels: [MODEL, OTHER_MODEL], monthlyCapUsd: null } })
        : route.continue()),
    ));
    try {
      let holding = false;
      const subscription = { provider: "claude", switchable: { to: "claude-api", allowed: true } };
      const hold = holdTranscript(page, pickedId, { edit: (answer) => ({ ...answer, billing: subscription }), held: () => holding });
      await openFromList(page, pickedId);
      await hold.asked;
      const toggle = page.locator("#claude-billing-toggle");
      await expect(toggle).toHaveAttribute("data-billing", "claude");
      await openFromList(page, awayId);
      await expect(page.locator("#chat-title")).toHaveText("Jar sizes");
      // Back to the chat: its billing is known from the first visit.
      holding = true;
      hold.arm();
      await page.route((url) => new URL(url).pathname === `/api/conversation/${pickedId}/billing`, (route) => route.fulfill({
        json: { ok: true, changed: true, provider: "claude-api", billing: { provider: "claude-api", switchable: { to: "claude", allowed: true } } },
      }));
      await openFromList(page, pickedId);
      await hold.asked;
      await expect(toggle).toHaveAttribute("data-billing", "claude");
      const switched = page.waitForResponse((response) => response.url().endsWith(`/api/conversation/${pickedId}/billing`));
      await toggle.locator('.claude-billing-option[data-billing="claude-api"]').dispatchEvent("click");
      await switched;
      await expect(toggle).toHaveAttribute("data-billing", "claude-api");
      await hold.answered;
      await expect(toggle).toHaveAttribute("data-billing", "claude-api");
      await expect(toggle.locator('.claude-billing-option[data-billing="claude-api"]')).toHaveAttribute("aria-pressed", "true");
    } finally {
      await closeApp(context);
    }
  });
});

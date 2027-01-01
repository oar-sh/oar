import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";

import { resolveDatabaseFile } from "../server/services/database-file.mjs";
import { repoRoot, startRelayServer } from "./relay-server-harness.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * New Chat on a slow relay: a person types and sends at once.
 *
 * Every GET /api/conversations of the page is held back 4 s, as on a relay
 * that answers slowly. The New Chat dialog used to close before the list came
 * back and the new chat was opened; in that window
 * - text typed went into no chat, and the new chat's empty draft replaced it;
 * - a Send posted a message with no conversation, which started a second chat.
 * Now the dialog closes once the composer belongs to the new chat, and a new
 * chat that does not load says why, with the text kept.
 *
 * The composer's model, mode and effort belong to the chat as soon as it is
 * opened, from its list row: a Send before its transcript has loaded (held
 * back 3 s here) carries the chat's own, after New Chat and after a pick
 * from the list, and from the relay's bootstrap answer when the list has no
 * row for the new chat.
 *
 * A Claude chat answered by the stand-in worker
 * (tests/fixtures/claude-stand-in-session-worker.mjs), set up as in
 * tests/session-tools-tab.spec.mjs. No model is asked.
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
const LIST_DELAY_MS = 4_000;
// The SDK install, a worker launch and one delivery, on a loaded machine.
const LAUNCH_TIMEOUT = 90_000;
const LAYOUTS = {
  desktop: { viewport: { width: 1280, height: 800 } },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};

// Each test stands alone: a failed one does not stop the others (a new
// worker then starts its own relay).
test.describe("New Chat on a slow relay: typed and sent at once", () => {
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
      // Each delete of a chat with an idle worker waits out its 3 s stop grace: one by one they ran past the hook's 60 s.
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

  async function openApp(browser, layout) {
    const context = await browser.newContext(LAYOUTS[layout]);
    const page = await context.newPage();
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => typeof window.showContext === "function");
    // The page's list answers slowly from here on.
    await page.route((url) => new URL(url).pathname === "/api/conversations", async (route) => {
      if (route.request().method() === "GET") await new Promise((resolve) => setTimeout(resolve, LIST_DELAY_MS));
      await route.continue();
    });
    return { context, page };
  }

  async function showSidebar(page) {
    const box = await page.locator("#new-conv-btn").boundingBox();
    if (!box || box.x + box.width <= 0) await page.locator("#sidebar-toggle").click();
    await expect(page.locator("#new-conv-btn")).toBeInViewport({ timeout: 3_000 });
  }

  // New Chat → Claude; resolves with the new chat's id once the dialog has
  // closed, which is when a person can type again. Keeps the relay's answer.
  let bootstrapAnswer = null;
  async function startNewChat(page, model = MODEL, effort = "", cwd = "") {
    await showSidebar(page);
    await expect(page.locator("#new-conv-btn")).toBeEnabled();
    await page.locator("#new-conv-btn").click();
    await expect(page.locator("#new-conversation-model-modal")).toHaveClass(/visible/);
    await page.locator("#new-conversation-provider-select").selectOption("claude");
    await page.locator("#new-conversation-model-select").selectOption(model);
    if (effort) await page.locator("#new-conversation-reasoning-select").selectOption(effort);
    if (cwd) {
      await page.locator("#new-conversation-cwd-select").selectOption({ label: tEn("journal.newChat.cwdCustom") });
      await page.locator("#new-conversation-cwd-manual").fill(cwd);
    }
    const bootstrapped = page.waitForResponse((response) => response.url().endsWith("/api/conversation/bootstrap")
      && response.request().method() === "POST");
    await page.locator("#new-conversation-model-confirm").click();
    const bootstrap = await bootstrapped;
    const body = await bootstrap.json();
    bootstrapAnswer = body;
    expect(bootstrap.status(), JSON.stringify(body)).toBe(200);
    const conversationId = String(body.conversationId || "");
    expect(conversationId).toBeTruthy();
    await expect(page.locator("#new-conversation-model-modal")).not.toHaveClass(/visible/, { timeout: 15_000 });
    return conversationId;
  }

  function watchMessagePosts(page) {
    const posts = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/message") && request.method() === "POST") {
        posts.push(JSON.parse(request.postData() || "{}"));
      }
    });
    return posts;
  }

  // Wanted 2: a Send right after the dialog closes goes to the new chat, once.
  async function sendAtOnce(page, prompt) {
    const before = (await listedConversations()).length;
    const posts = watchMessagePosts(page);
    const conversationId = await startNewChat(page);
    await page.fill("#msg-input", prompt);
    await page.click("#send-btn");
    await expect(page.locator(".msg.assistant", { hasText: replyTo(prompt) }).last()).toBeVisible({ timeout: LAUNCH_TIMEOUT });
    expect(posts.map((post) => post.conversationId ?? null)).toEqual([conversationId]);
    // The bootstrapped chat and no other.
    const after = await listedConversations();
    expect(after.length).toBe(before + 1);
    expect(after.map((conversation) => conversation.id)).toContain(conversationId);
    return conversationId;
  }

  test("desktop: a Send right after New Chat goes to the new chat, once", async ({ browser }) => {
    const { context, page } = await openApp(browser, "desktop");
    try {
      await sendAtOnce(page, "Count the clay jars in the east cellar.");
    } finally {
      await context.close();
    }
  });

  test("desktop: text typed right after New Chat stays; the open chat's draft stays behind", async ({ browser }) => {
    // The chat that is open when New Chat is clicked.
    const made = await relayApi("POST", "/api/conversation/bootstrap", { model: MODEL, providerType: "claude", title: "Pottery inventory" });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const firstChatId = String(made.body?.conversationId || "");
    expect(firstChatId).toBeTruthy();
    const { context, page } = await openApp(browser, "desktop");
    try {
      const firstRow = page.locator(`#conv-list .conv-item[data-conversation-id="${firstChatId}"]`);
      await firstRow.click();
      await expect(page.locator(`#conv-list .conv-item.active[data-conversation-id="${firstChatId}"]`)).toHaveCount(1);
      const draft = "Draft that belongs to the first chat.";
      await page.fill("#msg-input", draft);

      const conversationId = await startNewChat(page);
      // Wanted 1: the composer is the new chat's, empty, the moment the dialog
      // has closed (read once: a late open would empty it too), and what is
      // typed at once stays.
      expect(await page.inputValue("#msg-input")).toBe("");
      const typed = "Typed into the new chat at once.";
      await page.fill("#msg-input", typed);
      // Past the new chat's load and the next slow list answer.
      await page.waitForTimeout(LIST_DELAY_MS + 3_000);
      await expect(page.locator(`#conv-list .conv-item.active[data-conversation-id="${conversationId}"]`)).toHaveCount(1);
      await expect(page.locator("#msg-input")).toHaveValue(typed);

      // Each chat holds its own text.
      await page.locator(`#conv-list .conv-item[data-conversation-id="${firstChatId}"]`).click();
      await expect(page.locator(`#conv-list .conv-item.active[data-conversation-id="${firstChatId}"]`)).toHaveCount(1);
      await expect(page.locator("#msg-input")).toHaveValue(draft);
      await page.locator(`#conv-list .conv-item[data-conversation-id="${conversationId}"]`).click();
      await expect(page.locator(`#conv-list .conv-item.active[data-conversation-id="${conversationId}"]`)).toHaveCount(1);
      await expect(page.locator("#msg-input")).toHaveValue(typed);
    } finally {
      await context.close();
    }
  });

  test("desktop: a new chat that does not load says why and keeps the text", async ({ browser }) => {
    const { context, page } = await openApp(browser, "desktop");
    try {
      const known = new Set((await listedConversations()).map((conversation) => conversation.id));
      // Wanted 3: the new chat's load is refused.
      await page.route((url) => {
        const match = /^\/api\/conversation\/([^/]+)$/.exec(new URL(url).pathname);
        return Boolean(match) && match[1] !== "bootstrap" && !known.has(decodeURIComponent(match[1]));
      }, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        return route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "The conversation store is busy." }),
        });
      });
      await startNewChat(page);
      const typed = "Typed while the new chat would not load.";
      await page.fill("#msg-input", typed);
      await expect(page.locator("#relay-toast.visible")).toContainText(tEn("journal.open.newChatFailedReason", { reason: "The conversation store is busy" }).replace(/ Open it again from the list\.$/, ""));
      await page.waitForTimeout(LIST_DELAY_MS + 1_000);
      await expect(page.locator("#msg-input")).toHaveValue(typed);
    } finally {
      await context.close();
    }
  });

  test("phone: typed at once stays, and the Send goes to the new chat, once", async ({ browser }) => {
    const { context, page } = await openApp(browser, "phone");
    try {
      const prompt = "Count the clay jars in the west cellar.";
      const before = (await listedConversations()).length;
      const posts = watchMessagePosts(page);
      const conversationId = await startNewChat(page);
      await page.fill("#msg-input", prompt);
      await page.waitForTimeout(LIST_DELAY_MS + 1_000);
      await expect(page.locator("#msg-input")).toHaveValue(prompt);
      await page.locator("#send-btn").tap();
      await expect(page.locator(".msg.assistant", { hasText: replyTo(prompt) }).last()).toBeVisible({ timeout: LAUNCH_TIMEOUT });
      expect(posts.map((post) => post.conversationId ?? null)).toEqual([conversationId]);
      expect((await listedConversations()).length).toBe(before + 1);
    } finally {
      await context.close();
    }
  });

  test("phone: a Send right after New Chat goes to the new chat, once", async ({ browser }) => {
    const { context, page } = await openApp(browser, "phone");
    try {
      await sendAtOnce(page, "Count the clay jars in the north cellar.");
    } finally {
      await context.close();
    }
  });

  // GET /api/conversation/<id> of the chats `held` picks answers 3 s late.
  async function holdTranscript(page, held) {
    await page.route((url) => {
      const match = /^\/api\/conversation\/([^/]+)$/.exec(new URL(url).pathname);
      return Boolean(match) && match[1] !== "bootstrap" && held(decodeURIComponent(match[1]));
    }, async (route) => {
      if (route.request().method() === "GET") await new Promise((resolve) => setTimeout(resolve, 3_000));
      await route.continue();
    });
  }

  async function storedPreferences(conversationId) {
    const row = (await listedConversations()).find((conversation) => conversation.id === conversationId);
    return { model: row?.preferredModel, mode: row?.preferredRelayMode, effort: row?.preferredReasoningEffort };
  }

  const posted = (post) => ({ model: post.model, mode: post.relayMode, effort: post.reasoningEffort });

  async function bootstrapChat(body) {
    const made = await relayApi("POST", "/api/conversation/bootstrap", { providerType: "claude", ...body });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const conversationId = String(made.body?.conversationId || "");
    expect(conversationId).toBeTruthy();
    return conversationId;
  }

  test("desktop: a Send right after New Chat carries the new chat's model, mode and effort, not the open chat's", async ({ browser }) => {
    const firstChatId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Pottery inventory" });
    const { context, page } = await openApp(browser, "desktop");
    try {
      await page.locator(`#conv-list .conv-item[data-conversation-id="${firstChatId}"]`).click();
      await expect(page.locator("#model-select")).toHaveValue(OTHER_MODEL);
      await holdTranscript(page, (id) => id !== firstChatId);
      const posts = watchMessagePosts(page);
      const conversationId = await startNewChat(page, MODEL);
      const own = await storedPreferences(conversationId);
      expect(own.model).toBe(MODEL);
      const prompt = "Count the clay jars in the south cellar.";
      await page.fill("#msg-input", prompt);
      await page.click("#send-btn");
      await expect(page.locator(".msg.assistant", { hasText: replyTo(prompt) }).last()).toBeVisible({ timeout: LAUNCH_TIMEOUT });
      expect(posts.map((post) => post.conversationId)).toEqual([conversationId]);
      expect(posted(posts[0])).toEqual(own);
      expect((await storedPreferences(conversationId)).model).toBe(MODEL);
    } finally {
      await context.close();
    }
  });

  test("desktop: with no chat open, a Send right after New Chat carries the model picked in the dialog", async ({ browser }) => {
    const { context, page } = await openApp(browser, "desktop");
    try {
      await holdTranscript(page, () => true);
      const posts = watchMessagePosts(page);
      const conversationId = await startNewChat(page, OTHER_MODEL);
      const own = await storedPreferences(conversationId);
      expect(own.model).toBe(OTHER_MODEL);
      const prompt = "Count the clay jars in the attic.";
      await page.fill("#msg-input", prompt);
      await page.click("#send-btn");
      await expect(page.locator(".msg.assistant", { hasText: replyTo(prompt) }).last()).toBeVisible({ timeout: LAUNCH_TIMEOUT });
      expect(posts.map((post) => post.conversationId)).toEqual([conversationId]);
      expect(posted(posts[0])).toEqual(own);
    } finally {
      await context.close();
    }
  });

  test("desktop: a Send right after a pick from the list carries that chat's model, mode and effort", async ({ browser }) => {
    const pickedId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Kiln schedule" });
    const openId = await bootstrapChat({ model: MODEL, relayMode: "agent", reasoningEffort: "high", title: "Glaze recipes" });
    const picked = await storedPreferences(pickedId);
    const open = await storedPreferences(openId);
    for (const key of ["model", "mode", "effort"]) expect(picked[key], key).not.toBe(open[key]);
    const { context, page } = await openApp(browser, "desktop");
    try {
      await page.locator(`#conv-list .conv-item[data-conversation-id="${openId}"]`).click();
      await expect(page.locator("#model-select")).toHaveValue(MODEL);
      await holdTranscript(page, (id) => id === pickedId);
      const posts = watchMessagePosts(page);
      await page.locator(`#conv-list .conv-item[data-conversation-id="${pickedId}"]`).click();
      const prompt = "Count the clay jars by the kiln.";
      await page.fill("#msg-input", prompt);
      await page.click("#send-btn");
      await expect(page.locator(".msg.assistant", { hasText: replyTo(prompt) }).last()).toBeVisible({ timeout: LAUNCH_TIMEOUT });
      expect(posts.map((post) => post.conversationId)).toEqual([pickedId]);
      expect(posted(posts[0])).toEqual(picked);
    } finally {
      await context.close();
    }
  });

  // No list row for the new chat when the dialog closes: the archived view
  // lists archived chats only, or the list does not answer. The relay's
  // bootstrap answer then gives the composer the new chat's own. A folder
  // picked in the dialog makes the relay announce it before it answers, which
  // leaves a stub in the page's records that the answer has to fill in.
  for (const [how, cutList] of [
    ["the archived view is open", (page) => page.evaluate(() => window.toggleArchivedConversations(true))],
    ["the list answers 500", (page) => page.route((url) => new URL(url).pathname === "/api/conversations",
      (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "The conversation store is busy." }) }))],
  ]) for (const cwd of ["", repoRoot]) {
    test(`desktop: with no list row (${how}${cwd ? ", a folder picked" : ""}), a Send right after New Chat carries the new chat's model and effort`, async ({ browser }) => {
      const firstChatId = await bootstrapChat({ model: OTHER_MODEL, relayMode: "plan", reasoningEffort: "low", title: "Shed inventory" });
      const { context, page } = await openApp(browser, "desktop");
      try {
        await page.locator(`#conv-list .conv-item[data-conversation-id="${firstChatId}"]`).click();
        await expect(page.locator("#model-select")).toHaveValue(OTHER_MODEL);
        await cutList(page);
        await holdTranscript(page, (id) => id !== firstChatId);
        const posts = watchMessagePosts(page);
        const conversationId = await startNewChat(page, MODEL, "high", cwd);
        if (cwd) expect(bootstrapAnswer.currentWorkspaceRootPath).toBe(cwd);
        const own = { model: bootstrapAnswer.preferredModel, mode: bootstrapAnswer.preferredRelayMode, effort: bootstrapAnswer.preferredReasoningEffort };
        expect(own).toEqual({ model: MODEL, mode: "plan", effort: "high" });
        const prompt = "Count the clay jars in the shed.";
        await page.fill("#msg-input", prompt);
        await page.click("#send-btn");
        await expect(page.locator(".msg.assistant", { hasText: replyTo(prompt) }).last()).toBeVisible({ timeout: LAUNCH_TIMEOUT });
        expect(posts.map((post) => post.conversationId)).toEqual([conversationId]);
        expect(posted(posts[0])).toEqual(own);
        expect(await storedPreferences(conversationId)).toEqual(own);
      } finally {
        await context.close();
      }
    });
  }
});

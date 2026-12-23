import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";

import { resolveDatabaseFile } from "../server/services/database-file.mjs";
import { repoRoot, startRelayServer } from "./relay-server-harness.mjs";

/**
 * The 🧠 modal's 🧰 Tools tab reaches the session's next turn.
 *
 * A Claude chat answered by the stand-in worker
 * (tests/fixtures/claude-stand-in-session-worker.mjs), which the relay
 * launches the way it launches the real one. For every delivered message the
 * stand-in records which of OAR's tools the Claude worker would put into its
 * `relay` server for that turn, worked out with the worker's own code from the
 * launch env and the delivery. The preview switch is turned off in the tab:
 * the next turn has no preview tool. It is turned on again: the turn after
 * has it back.
 *
 * As in tests/agent-sdk-first-chat.spec.mjs: its own relay with worker
 * launches allowed, the Claude provider switched on by its settings rows, and
 * the store's `npm ci` the stub installer, into a scratch store. No model is
 * asked.
 */

const fixtures = path.join(repoRoot, "server", "services", "fixtures");
const standInWorker = path.join(repoRoot, "tests", "fixtures", "claude-stand-in-session-worker.mjs");

const MODEL = "claude-opus-5";
const CLAUDE_SETTINGS = {
  claude_enabled: "true",
  claude_model: MODEL,
  claude_models: JSON.stringify([MODEL]),
  claude_model_efforts: JSON.stringify({ [MODEL]: ["low", "medium", "high"] }),
};
const PROMPTS = [
  "Count the reed baskets on the north jetty.",
  "Count the reed baskets on the south jetty.",
  "Count the reed baskets on the east jetty.",
];
const replyTo = (prompt) => `Stand-in worker reply: ${prompt}`;
// The SDK install, a worker launch (on Windows a console start and a process
// list read) and one delivery, on a loaded machine.
const LAUNCH_TIMEOUT = 90_000;
const TURN_TIMEOUT = 30_000;

test.describe.serial("the Tools tab and the next turn", () => {
  test.describe.configure({ timeout: 240_000 });

  let relay = null;
  let tmuxDir = "";

  const recordsDir = () => path.join(relay.stateRoot, "worker-records");
  const readRecords = () => (fs.existsSync(recordsDir())
    ? fs.readdirSync(recordsDir()).filter((name) => name.endsWith(".json")).map((name) => {
      try { return JSON.parse(fs.readFileSync(path.join(recordsDir(), name), "utf8")); } catch { return null; }
    }).filter(Boolean)
    : []);
  const replies = () => readRecords().flatMap((record) => record.replies || []);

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
      const listed = await relayApi("GET", "/api/conversations").catch(() => null);
      const conversations = Array.isArray(listed?.body) ? listed.body : (listed?.body?.conversations || []);
      for (const conversation of conversations) {
        await relayApi("DELETE", `/api/conversation/${encodeURIComponent(conversation.id)}`).catch(() => {});
      }
      for (const record of readRecords()) {
        try { process.kill(record.pid); } catch {}
      }
    }
    killOwnTmuxServer();
    if (relay) await relay.stop();
    relay = null;
  });

  test("preview off in the tab: the next turn has no preview tool; on again: it is back", async ({ page }) => {
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForLoadState("networkidle");
    await page.waitForFunction(() => typeof window.showContext === "function");

    // New Chat → Claude.
    await expect(page.locator("#new-conv-btn")).toBeEnabled();
    await page.locator("#new-conv-btn").click();
    await expect(page.locator("#new-conversation-model-modal")).toHaveClass(/visible/);
    await page.locator("#new-conversation-provider-select").selectOption("claude");
    await page.locator("#new-conversation-model-select").selectOption(MODEL);
    const bootstrapped = page.waitForResponse((response) => response.url().endsWith("/api/conversation/bootstrap")
      && response.request().method() === "POST");
    // The new chat's first load (GET /api/conversation/:id).
    const loaded = page.waitForResponse((response) => response.request().method() === "GET"
      && /^\/api\/conversation\/[^/]+$/.test(new URL(response.url()).pathname), { timeout: LAUNCH_TIMEOUT });
    await page.locator("#new-conversation-model-confirm").click();
    const bootstrap = await bootstrapped;
    const bootstrapBody = await bootstrap.json();
    expect(bootstrap.status(), JSON.stringify(bootstrapBody)).toBe(200);
    const conversationId = String(bootstrapBody.conversationId || "");
    expect(conversationId).toBeTruthy();
    await expect(page.locator("#new-conversation-model-modal")).not.toHaveClass(/visible/);
    // The modal closes before the new chat is open: text typed before then is
    // replaced by the chat's own (empty) draft when it opens, and a Send then
    // posts nothing. So the composer is filled once the chat is the open one
    // and its first load has been answered.
    await expect(page.locator(`#conv-list .conv-item.active[data-conversation-id="${conversationId}"]`)).toHaveCount(1);
    await loaded;

    async function sendTurn(prompt, timeout) {
      await page.fill("#msg-input", prompt);
      await expect(page.locator("#msg-input")).toHaveValue(prompt);
      await expect(page.locator("#send-btn")).toBeEnabled();
      const sent = page.waitForResponse((response) => response.url().endsWith("/api/message")
        && response.request().method() === "POST", { timeout: 15_000 });
      await page.click("#send-btn");
      const send = await sent;
      expect(send.status(), await send.text()).toBe(200);
      await expect(page.locator(".msg.assistant", { hasText: replyTo(prompt) }).last()).toBeVisible({ timeout });
      // The stand-in writes its record before it posts the reply; polled all
      // the same, so a slow disk cannot make this a race.
      const find = () => replies().find((entry) => entry.text === replyTo(prompt));
      await expect.poll(() => Boolean(find()), { timeout: 5_000, message: JSON.stringify(readRecords()) }).toBe(true);
      return find();
    }

    // The switch in the 🧠 modal's 🧰 Tools tab, set by a click; the write is
    // answered before the modal closes.
    async function setPreview(on) {
      await page.locator("#context-btn").click();
      await page.locator('#summary-modal-body [data-context-tab="tools"]').click();
      const box = page.locator('#summary-modal-body input[data-session-tool="preview"]');
      await expect(box).toBeVisible();
      await expect(box).toBeEnabled();
      expect(await box.isChecked()).toBe(!on);
      const written = page.waitForResponse((response) => response.url().includes(`/api/conversation/${conversationId}/`)
        && response.request().method() === "PATCH");
      await box.click();
      const answer = await written;
      expect(answer.status(), await answer.text()).toBe(200);
      await expect(box).toBeEnabled();
      if (on) await expect(box).toBeChecked();
      else await expect(box).not.toBeChecked();
      await page.locator("#summary-modal .summary-close").click();
      await expect(page.locator("#summary-modal")).toHaveAttribute("aria-hidden", "true");
    }

    // Every tool on: the first turn has both of OAR's tools.
    expect((await sendTurn(PROMPTS[0], LAUNCH_TIMEOUT)).oarTools).toEqual(["relay_tool", "preview"]);

    await setPreview(false);
    expect((await sendTurn(PROMPTS[1], TURN_TIMEOUT)).oarTools).toEqual(["relay_tool"]);

    await setPreview(true);
    expect((await sendTurn(PROMPTS[2], TURN_TIMEOUT)).oarTools).toEqual(["relay_tool", "preview"]);

    // One worker answered all three: the selection came with the deliveries.
    expect(readRecords().map((record) => record.sessionId)).toEqual([conversationId]);
  });
});

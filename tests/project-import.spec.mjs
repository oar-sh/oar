import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { apiOf } from "./project-seed-helpers.mjs";
import { startRelayServer } from "./relay-server-harness.mjs";
import { readRelaySecretsFile, relaySecretsPath } from "../server/services/owner-secret-store.mjs";
import { mintAgentTokenWithKey } from "../shared/relay-credentials.mjs";
import { tEn } from "./i18n-en.mjs";

/**
 * Import a project, from the Projects view, with the composer in its default
 * mode:
 *
 * - **Import a project** opens New Chat for an import; **Start import** sends
 *   agent as the mode, whatever the composer shows, and the relay starts the
 *   session in agent mode (not plan only), titled "Project import: <key>".
 * - Before the importer proposes, the Inbox card has no **Confirm**.
 * - The importer writes the draft and proposes it through relay_tool with its
 *   session's own agent token (no worker runs).
 * - The Inbox card's **Confirm** makes the project active, and the session's
 *   title gets "· confirmed".
 */

const DESKTOP = { width: 1280, height: 800 };
const KEY = "orchard";

test.describe.serial("import a project", () => {
  test.describe.configure({ timeout: 180_000 });

  let relay = null;
  let folder = "";
  const api = (...args) => apiOf(relay)(...args);

  // A session's own agent token, as its worker gets it. Never printed.
  function agentToken(conversationId) {
    const { secrets } = readRelaySecretsFile(relaySecretsPath(relay.dataDir));
    expect(Boolean(secrets?.agentKey), "the test relay has an agent key").toBe(true);
    return mintAgentTokenWithKey(secrets.agentKey, { kind: "session", subject: conversationId });
  }
  async function asAgent(conversationId, action, args) {
    const response = await fetch(`${relay.baseUrl}/api/remote-relays/tool`, {
      method: "POST",
      headers: { Authorization: `Bearer ${agentToken(conversationId)}`, "content-type": "application/json" },
      body: JSON.stringify({ conversationId, action, args }),
    });
    return { status: response.status, payload: await response.json().catch(() => null) };
  }

  async function openInbox(page) {
    const button = page.locator("#inbox-btn");
    const reachable = () => button.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      if (!rect.width || rect.left < 0 || rect.right > window.innerWidth) return false;
      const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return Boolean(top && (top === node || node.contains(top)));
    });
    const inbox = page.locator(".inbox-view");
    await expect(async () => {
      if (!(await inbox.isVisible())) {
        if (!(await reachable())) {
          await page.locator("#sidebar-toggle").click();
          await expect.poll(reachable, { timeout: 3_000 }).toBe(true);
        }
        await button.click({ timeout: 3_000 });
      }
      await expect(inbox).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
  }

  test.beforeAll(async () => {
    folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "project-import-")));
    relay = await startRelayServer({ token: randomUUID() });
    expect((await api("/api/settings/agent-sessions", { method: "POST", body: { enabled: true } })).status).toBe(200);
  });

  test.afterAll(async () => {
    await relay?.stop();
    relay = null;
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
  });

  test("start from the Projects view in the default mode, propose, Confirm", async ({ page }) => {
    let posted = null;
    let started = null;
    await page.route("**/api/conversation/bootstrap", async (route) => {
      posted = route.request().postDataJSON();
      const response = await route.fetch();
      const text = await response.text();
      started = JSON.parse(text);
      return route.fulfill({ response, body: text });
    });
    await page.addInitScript(() => localStorage.setItem("copilot_selected_model", "gpt-5.4-mini"));
    await page.setViewportSize(DESKTOP);
    await page.goto(`${relay.baseUrl}/?token=${encodeURIComponent(relay.token)}`);
    await page.waitForFunction(() => typeof window.toggleProjectsView === "function");
    await expect(page.locator("#startup-loading")).toHaveCount(0);
    expect(await page.locator("#mode-select").inputValue(), "the composer is in its default mode").not.toBe("plan");

    const view = page.locator(".projects-view");
    await expect(async () => {
      if (!(await view.isVisible())) await page.evaluate(() => window.toggleProjectsView());
      await expect(view).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await view.locator("[data-project-import]").click();
    const modal = page.locator("#new-conversation-model-modal");
    await expect(modal).toHaveClass(/visible/);
    await expect(page.locator("#new-conversation-model-title")).toHaveText(tEn("projects.import.title"));
    await page.locator("#new-conversation-import-key").fill(KEY);
    await page.locator("#new-conversation-import-name").fill("Orchard rows");
    await page.locator("#new-conversation-cwd-select").selectOption("__custom__");
    await page.locator("#new-conversation-cwd-manual").fill(folder);
    await expect(page.locator("#new-conversation-cwd-status")).toContainText(folder);
    await page.locator("#new-conversation-model-confirm").click();

    await expect(modal).not.toHaveClass(/visible/);
    expect(posted?.relayMode, "an import is sent as agent").toBe("agent");
    expect(posted?.projectImport?.key).toBe(KEY);
    expect(started?.planOnly).toBe(false);
    expect(started?.preferredRelayMode).toBe("agent");
    const conversationId = String(started?.conversationId || "");
    const projectId = String(started?.projectImport?.projectId || "");
    expect(conversationId && projectId, JSON.stringify(started)).toBeTruthy();
    await expect(page.locator("#chat-title")).toHaveText(`Project import: ${KEY}`);
    await expect(page.locator("#mode-select")).toHaveValue("agent");
    const draft = await api(`/api/projects/${encodeURIComponent(projectId)}`);
    expect(draft.payload?.project?.state).toBe("draft");

    // The importer writes its draft and hands it over.
    const planned = await asAgent(conversationId, "update_project", {
      relay: "this",
      project: KEY,
      milestones: { add: [{ key: "m1", title: "First rows" }] },
      slices: { add: [{ milestone: "m1", key: "plant", title: "Plant the rows" }] },
    });
    expect(planned.status, JSON.stringify(planned.payload)).toBe(200);
    const early = await api(`/api/projects/${encodeURIComponent(projectId)}/import/answer`, { method: "POST", body: { decision: "confirm" } });
    expect(early.status, "no Confirm before propose").toBe(409);
    expect(early.payload?.code).toBe("PROJECT_IMPORT_NOT_PROPOSED");
    const proposed = await asAgent(conversationId, "update_project", { relay: "this", project: KEY, propose: true });
    expect(proposed.status, JSON.stringify(proposed.payload)).toBe(200);

    await openInbox(page);
    const card = page.locator(".inbox-view .inbox-import");
    await expect(card).toBeVisible();
    await expect(card.locator(".inbox-import-working")).toHaveCount(0);
    await card.locator(".inbox-import-confirm").click();
    await expect.poll(async () => (await api(`/api/projects/${encodeURIComponent(projectId)}`)).payload?.project?.state).toBe("active");
    await expect.poll(async () => (await api(`/api/conversation/${encodeURIComponent(conversationId)}?limit=1`)).payload?.title)
      .toMatch(/· confirmed$/);
  });
});

import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { relayToken, relayDbPath } from "./e2e-env.mjs";
import { tEn } from "./i18n-en.mjs";

// Two browser contexts on one conversation stand in for two devices. Before
// the fix an idle device re-saved its stale (usually empty) composer over the
// other device's draft on every 3s question/status poll, unversioned.

function readDraftText(conversationId) {
  const db = new DatabaseSync(relayDbPath(), { readOnly: true, timeout: 2_000 });
  try {
    const row = db.prepare(`SELECT draft_text FROM conversations WHERE id = ?`).get(conversationId);
    return String(row?.draft_text || "");
  } finally {
    db.close();
  }
}

function readDraftAttachmentCount(conversationId) {
  const db = new DatabaseSync(relayDbPath(), { readOnly: true, timeout: 2_000 });
  try {
    const row = db.prepare(`SELECT draft_attachments FROM conversations WHERE id = ?`).get(conversationId);
    const parsed = JSON.parse(String(row?.draft_attachments || "[]"));
    return Array.isArray(parsed) ? parsed.length : 0;
  } finally {
    db.close();
  }
}

// A 1x1 PNG, pasted through the production paste handler.
const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5Hh9kAAAAASUVORK5CYII=";

async function pastePngIntoComposer(page) {
  await page.evaluate((base64) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], "image.png", { type: "image/png" }));
    const input = document.getElementById("msg-input");
    input.focus();
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, ONE_PIXEL_PNG_BASE64);
}

async function createConversation(request, headers, text) {
  const created = await request.post("/api/message", {
    headers,
    data: { text, relayMode: "ask", model: "gpt-5.4-mini" },
  });
  expect(created.ok(), `POST /api/message answered ${created.status()}`).toBeTruthy();
  const conversationId = String((await created.json())?.conversationId || "");
  expect(conversationId).toBeTruthy();
  return conversationId;
}

async function openDevice(browser, token, conversationId) {
  const context = await browser.newContext();
  await context.addInitScript((id) => {
    localStorage.setItem("copilot_last_conv", id);
  }, conversationId);
  try {
    const page = await context.newPage();
    const draftPatches = [];
    page.on("request", (req) => {
      if (req.method() === "PATCH" && req.url().includes(`/api/conversation/${conversationId}/draft`)) {
        draftPatches.push(req.postDataJSON());
      }
    });
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    // Not networkidle: the app polls every few seconds, so "idle" is a matter
    // of timing and says nothing about the modules having bound.
    await page.waitForFunction(() => typeof window.openConversation === "function");
    await expect(page.locator("#msg-input")).toBeVisible();
    // The seeding message's bubble means the conversation (and its draft) loaded.
    await expect(page.locator(".msg").first()).toBeVisible();
    // Only the socket's connect handler turns the dot green, so from here on
    // this device receives the other one's draft broadcasts.
    await expect(page.locator("#cli-dot")).toHaveClass("online");
    return { context, page, draftPatches };
  } catch (error) {
    // A device that failed to open must not stay connected to the shared relay.
    await context.close().catch(() => {});
    throw error;
  }
}

test("an idle, focused device never overwrites the draft typed on another device", async ({ browser, request }) => {
  const token = relayToken();
  const headers = { Authorization: `Bearer ${token}` };
  const conversationId = await createConversation(request, headers, "draft sync idle device");

  let deviceA;
  let deviceB;
  try {
    deviceA = await openDevice(browser, token, conversationId);
    deviceB = await openDevice(browser, token, conversationId);
    await deviceB.page.click("#msg-input");

    await deviceA.page.fill("#msg-input", "typed on device A");
    await expect.poll(() => readDraftText(conversationId), { timeout: 10_000 }).toBe("typed on device A");

    // B was focused but untouched, so it follows A's draft.
    await expect(deviceB.page.locator("#msg-input")).toHaveValue("typed on device A");

    // Let several question (3s) and worker-status (4s) poll ticks pass.
    await deviceB.page.waitForTimeout(7_000);
    expect(readDraftText(conversationId)).toBe("typed on device A");
    expect(deviceB.draftPatches, "the idle device never saves a draft").toEqual([]);
    await expect(deviceA.page.locator("#msg-input")).toHaveValue("typed on device A");
  } finally {
    await deviceA?.context.close();
    await deviceB?.context.close();
  }
});

test("a programmatic switch while the composer is focused never saves one conversation's text into another", async ({ browser, request }) => {
  const token = relayToken();
  const headers = { Authorization: `Bearer ${token}` };
  const conversationA = await createConversation(request, headers, "draft sync switch source");
  const conversationB = await createConversation(request, headers, "draft sync switch target");

  const device = await openDevice(browser, token, conversationA);
  try {
    await device.page.fill("#msg-input", "only meant for A");
    await expect.poll(() => readDraftText(conversationA), { timeout: 10_000 }).toBe("only meant for A");

    // What a push-notification tap or a compaction redirect does: switch
    // without the composer ever losing focus, then the user leaves it.
    await device.page.evaluate((id) => window.openConversation(id), conversationB);
    await expect(device.page.locator("#msg-input")).toHaveValue("");
    await device.page.evaluate(() => document.getElementById("msg-input").blur());
    await device.page.waitForTimeout(1_500);

    expect(readDraftText(conversationB)).toBe("");
    expect(readDraftText(conversationA)).toBe("only meant for A");
  } finally {
    await device.context.close();
  }
});

test("reopening the conversation on screen keeps its draft attachments", async ({ browser, request }) => {
  const token = relayToken();
  const headers = { Authorization: `Bearer ${token}` };
  const conversationId = await createConversation(request, headers, "draft sync reopen");

  const device = await openDevice(browser, token, conversationId);
  try {
    await pastePngIntoComposer(device.page);
    await expect(device.page.locator(".attachment-preview-uploaded")).toHaveCount(1, { timeout: 15_000 });
    await expect.poll(() => readDraftAttachmentCount(conversationId), { timeout: 10_000 }).toBe(1);

    // What a session bind, a second click on the active conversation, or a
    // push/search jump into it does.
    await device.page.evaluate((id) => window.openConversation(id), conversationId);
    await device.page.waitForTimeout(1_500);

    await expect(device.page.locator(".attachment-preview-item")).toHaveCount(1);
    expect(readDraftAttachmentCount(conversationId)).toBe(1);
  } finally {
    await device.context.close();
  }
});

test("a simultaneous edit keeps the newest keystroke and offers the other text back", async ({ browser, request }) => {
  const token = relayToken();
  const headers = { Authorization: `Bearer ${token}` };
  const conversationId = await createConversation(request, headers, "draft sync simultaneous edit");

  let deviceA;
  let deviceB;
  try {
    deviceA = await openDevice(browser, token, conversationId);
    deviceB = await openDevice(browser, token, conversationId);
    // Hold B's first save in flight so A's save lands in between: B's request
    // then carries a base version the server has already moved past.
    let releaseB;
    const bReleased = new Promise((resolve) => { releaseB = resolve; });
    let bHeld;
    const bIsHeld = new Promise((resolve) => { bHeld = resolve; });
    let heldOnce = false;
    await deviceB.page.route(`**/api/conversation/${conversationId}/draft`, async (route) => {
      if (!heldOnce) {
        heldOnce = true;
        bHeld();
        await bReleased;
      }
      await route.continue();
    });

    await deviceB.page.fill("#msg-input", "typed on device B");
    await bIsHeld;

    await deviceA.page.fill("#msg-input", "typed on device A");
    await expect.poll(() => readDraftText(conversationId), { timeout: 10_000 }).toBe("typed on device A");
    // B is mid-edit: A's broadcast must not clobber its unsaved text.
    await expect(deviceB.page.locator("#msg-input")).toHaveValue("typed on device B");

    releaseB();

    // B's stale save conflicts; B holds the newest keystroke, so it re-saves
    // on top of A's version and offers A's text back.
    await expect.poll(() => readDraftText(conversationId), { timeout: 10_000 }).toBe("typed on device B");
    const restore = deviceB.page.locator("#relay-toast .relay-toast-action");
    await expect(restore).toBeVisible();
    await expect(restore).toHaveText(tEn("transcript.draft.restore"));
    await expect(deviceB.page.locator("#relay-toast")).toContainText("another device");
    expect(deviceB.draftPatches.at(-1)?.draftText).toBe("typed on device B");

    // A had not typed since its save, so it silently follows.
    await expect(deviceA.page.locator("#msg-input")).toHaveValue("typed on device B");

    await restore.click();
    await expect(deviceB.page.locator("#msg-input")).toHaveValue("typed on device A");
    await expect.poll(() => readDraftText(conversationId), { timeout: 10_000 }).toBe("typed on device A");
    await expect(deviceA.page.locator("#msg-input")).toHaveValue("typed on device A");
  } finally {
    await deviceA?.context.close();
    await deviceB?.context.close();
  }
});

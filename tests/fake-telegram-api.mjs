/**
 * A fake of the Telegram Bot API, for the bot specs (tests/bots-settings.spec.mjs,
 * tests/bot-session-links.spec.mjs).
 *
 * An in-process HTTP server on a loopback port. A test relay is pointed at it
 * by tests/telegram-fake-preload.mjs (loaded with `node --import`, the base
 * URL in RELAY_E2E_TELEGRAM_BASE_URL), so the relay's bots call it in place of
 * Telegram. Requests have Telegram's shape: `POST <base>/bot<token>/<method>`
 * with a JSON body; replies are `{ ok: true, result }` or
 * `{ ok: false, error_code, description }`.
 *
 *  - getMe: the fake bot (`FAKE_TELEGRAM_BOT`);
 *  - getUpdates: the queued updates after `offset`, else it waits up to
 *    `holdMs` (not the relay's long poll) for one, then answers [];
 *  - sendMessage, answerCallbackQuery, editMessageReplyMarkup, setWebhook,
 *    deleteWebhook: recorded and answered with ok.
 *
 * Only the tokens in `tokens` are known; any other gets a 401, as Telegram's.
 * `refuse(true)` answers every call with a 401 (a revoked token).
 * Every call is recorded in `seen` as `{ method, body }`: the token is never
 * recorded, and the fake prints nothing.
 *
 * The tokens are invented and have no secret's length (`TEST-not-a-real-…`).
 */

import http from "node:http";

import { listenOnFetchablePort } from "./helpers/fetchable-port.mjs";

export const FAKE_TELEGRAM_TOKEN = "123456:TEST-not-a-real-token";
export const FAKE_TELEGRAM_TOKEN_ROTATED = "123456:TEST-not-a-real-token-rotated";
export const FAKE_TELEGRAM_BOT = Object.freeze({ id: 123456, is_bot: true, first_name: "Phone", username: "home_test_bot" });
export const FAKE_TELEGRAM_CHAT_ID = 700001;

const PATH_RE = /^\/bot([^/]+)\/([A-Za-z]+)$/;

export async function startFakeTelegram({ tokens = [FAKE_TELEGRAM_TOKEN, FAKE_TELEGRAM_TOKEN_ROTATED], holdMs = 300 } = {}) {
  const known = new Set(tokens);
  const seen = [];
  const updates = [];
  const waiters = new Set();
  let nextUpdateId = 1;
  let refusing = false;
  let nextMessageId = 1;

  function wake() {
    for (const waiter of [...waiters]) waiter();
  }

  function pending(offset) {
    const from = Number.isFinite(offset) && offset > 0 ? offset : 0;
    // Telegram forgets what an offset confirmed.
    while (updates.length && updates[0].update_id < from) updates.shift();
    return updates.filter((update) => update.update_id >= from);
  }

  async function getUpdates(body, req) {
    const offset = Number(body?.offset);
    const now = pending(offset);
    if (now.length) return now;
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); waiters.delete(done); resolve(); };
      const timer = setTimeout(done, holdMs);
      waiters.add(done);
      req.once("close", done);
    });
    return pending(offset);
  }

  async function answer(method, body, req) {
    switch (method) {
      case "getMe": return FAKE_TELEGRAM_BOT;
      case "getUpdates": return getUpdates(body, req);
      case "sendMessage": return { message_id: nextMessageId++, chat: { id: Number(body?.chat_id), type: "private" }, date: Math.floor(Date.now() / 1000), text: String(body?.text ?? "") };
      case "answerCallbackQuery":
      case "setWebhook":
      case "deleteWebhook":
      case "editMessageReplyMarkup":
        return true;
      default: return undefined;
    }
  }

  const server = http.createServer(async (req, res) => {
    const reply = (status, payload) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; } catch { body = null; }
    const match = PATH_RE.exec(new URL(req.url, "http://fake.invalid").pathname);
    if (req.method !== "POST" || !match || body === null) return reply(404, { ok: false, error_code: 404, description: "Not Found" });
    const [, token, method] = match;
    seen.push({ method, body });
    if (refusing || !known.has(token)) return reply(401, { ok: false, error_code: 401, description: "Unauthorized" });
    const result = await answer(method, body, req);
    if (result === undefined) return reply(404, { ok: false, error_code: 404, description: "Not Found: method not found" });
    return reply(200, { ok: true, result });
  });
  const port = await listenOnFetchablePort(server, "127.0.0.1");

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    /** Queues an update (its update_id is set here) and wakes a waiting getUpdates. */
    pushUpdate(update) {
      const queued = { ...update, update_id: nextUpdateId++ };
      updates.push(queued);
      wake();
      return queued;
    },
    /** A private message from the fake user's chat. */
    pushMessage(text, { chatId = FAKE_TELEGRAM_CHAT_ID } = {}) {
      return this.pushUpdate({
        message: {
          message_id: nextMessageId++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chatId, type: "private", first_name: "Tester" },
          from: { id: chatId, is_bot: false, first_name: "Tester" },
          text,
        },
      });
    },
    /** With true every call gets a 401 until it is set false again. */
    refuse(on = true) {
      refusing = Boolean(on);
      wake();
    },
    calls(method) {
      return seen.filter((entry) => entry.method === method);
    },
    async stop() {
      wake();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

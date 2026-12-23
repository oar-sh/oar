'use strict';

// The relay's bots, wired outside server-runtime.mjs: the repository over the
// relay's database, the service with the owner secret store's bot tokens, and
// the owner routes (routes/bot-routes.mjs). The runtime calls start() during
// boot, with its other background services and before it listens (a poll
// needs no server, only the database and the secret store), and dispose() at
// shutdown, which aborts every poll and what it still sends.
//
// Outbound (telegram-bot-outbound.mjs): `push`, the runtime's push dispatch
// service, is decorated in place, so its notify* calls reach the bots too.
// In place on purpose: the services built before this point hold the same
// object and look notify* up on it at each call; no one destructures them
// (a destructured copy would miss the bots). `hasActiveDevice` is the push's
// own "a browser has the app open", for the "skip while UI is open" flag.
//
// Inbound (telegram-bot-inbound.mjs): what the linked chat sends. `loopback`
// (remote-relay-loopback.mjs) carries a prompt to this relay's own API;
// `relayAsks` (relay-ask-service.mjs) takes a button's or a reply's answer.
// Without them the bots still poll and link; prompts and answers are refused.

import { createBotMessageRepository } from '../repositories/bot-message-repository.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { createBotSessionLinkRepository } from '../repositories/bot-session-link-repository.mjs';
import { registerBotRoutes } from '../routes/bot-routes.mjs';
import { registerTelegramWebhookRoutes } from '../routes/telegram-webhook-routes.mjs';
import { requestBaseUrl } from '../routes/auth-routes.mjs';
import { createBotInbound } from './telegram-bot-inbound.mjs';
import { createBotOutbound, decorateBotNotices } from './telegram-bot-outbound.mjs';
import { createTelegramBotService } from './telegram-bot-service.mjs';

// The e2e specs' fake Telegram (tests/fake-telegram-api.mjs). Only
// tests/telegram-fake-preload.mjs writes `baseUrl`, loaded with `node
// --import` into a test relay; that file is not in the npm package (package.json
// `files` has no tests/). No env var and no setting reads into it, nothing in
// server/ or shared/ writes it, and the wiring takes it only as a loopback
// http URL: anything else and the bots talk to Telegram as always.
export const TELEGRAM_TEST_HOOK = Object.seal({ baseUrl: '' });

/** The hook's base URL when it is a loopback http URL, else '' (Telegram's own). */
export function testTelegramBaseUrl(hook = TELEGRAM_TEST_HOOK) {
  let url;
  try { url = new URL(String(hook?.baseUrl || '')); } catch { return ''; }
  if (url.protocol !== 'http:' || url.username || url.password) return '';
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return '';
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

export function wireTelegramBots(app, { auth, db, ownerSecretStore, push = null, hasActiveDevice = () => false, logger = console, fetchImpl = globalThis.fetch, publicBaseUrl = null, loopback = null, relayAsks = null, hook = TELEGRAM_TEST_HOOK, isHeld = () => false, noteStorageError = () => {} } = {}) {
  // Inbound: built first, so the poll hands it each update of a linked chat.
  const inbound = createBotInbound({ db, messages: createBotMessageRepository(db), relayAsks, loopback, logger });
  const onLinkedUpdate = (event) => inbound.handleUpdate(event);

  const repository = createBotRepository(db);
  const baseUrl = testTelegramBaseUrl(hook) || undefined;
  const botService = createTelegramBotService({
    repository,
    links: createBotSessionLinkRepository(db),
    secrets: ownerSecretStore,
    logger,
    fetchImpl,
    baseUrl,
    onLinkedUpdate,
    isHeld,
    noteStorageError,
  });
  registerBotRoutes(app, { auth, botService });
  const outbound = createBotOutbound({ db, repository, botService, messages: createBotMessageRepository(db), hasActiveDevice, logger });
  if (push) decorateBotNotices(push, outbound);
  // Webhook mode (slice 7): Telegram's public POST and the owner's mode switch
  // (routes/telegram-webhook-routes.mjs). `publicBaseUrl(req)` is the relay's
  // public address (the one set for pairing, else the request's own).
  registerTelegramWebhookRoutes(app, { auth, botService, publicBaseUrl: publicBaseUrl || ((req) => requestBaseUrl(req)) });
  return { botService, outbound, inbound, start: () => botService.start(), dispose: () => botService.stop() };
}

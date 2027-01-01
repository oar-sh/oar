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
// `relayName` is this relay's name, shown on an approval card's message.
//
// Inbound (telegram-bot-inbound.mjs): what the linked chat sends. `loopback`
// (remote-relay-loopback.mjs) carries a prompt to this relay's own API;
// `relayAsks` (relay-ask-service.mjs) takes a button's or a reply's answer;
// `answerQuestion` (ask-user-routes.mjs) a button's answer of an approval;
// `pairedCards` (relay-ask-routes.mjs) a button's answer of a paired relay's
// approval, sent through the paired Inbox answer.
// Without them the bots still poll and link; prompts and answers are refused.
//
// Cards that close: `io`, the runtime's socket server, has its emit watched
// in place (watchCardCloses): each card close it already announces (a
// relay_tool ask, an agent's card, the sweep's timed-out cards) reaches the
// outbound side, which edits the bots' messages about that card. The emit
// runs first and its value or throw is the caller's; the bots' part is
// queued there. One ledger, shared by both sides, keeps a message from being
// edited twice.
//
// relay_tool notify (telegram-bot-notify.mjs): `notify.call` answers the
// action for the tool route, `notify.offered()` whether Telegram is set up
// (the worker launch shows notify to agents only then). The turns it marks
// for forward_reply are read by the outbound side.

import { createBotMessageRepository } from '../repositories/bot-message-repository.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { createBotSessionLinkRepository } from '../repositories/bot-session-link-repository.mjs';
import { registerBotRoutes } from '../routes/bot-routes.mjs';
import { registerTelegramWebhookRoutes } from '../routes/telegram-webhook-routes.mjs';
import { requestBaseUrl } from '../routes/auth-routes.mjs';
import { createBotInbound } from './telegram-bot-inbound.mjs';
import { createBotNotify, createBotReplyMarks } from './telegram-bot-notify.mjs';
import { createBotMessageLedger, createBotOutbound, decorateBotNotices } from './telegram-bot-outbound.mjs';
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

const WATCHED = Symbol.for('oar.botCardCloses');

/** Wraps `io.emit` in place, so each event also reaches `onEvent`; a second call changes nothing. */
export function watchCardCloses(io, onEvent) {
  if (!io || typeof io.emit !== 'function' || typeof onEvent !== 'function' || io[WATCHED]) return io;
  const emit = io.emit;
  io.emit = function emitWithBots(event, ...args) {
    try {
      return emit.call(this, event, ...args);
    } finally {
      try { onEvent(event, args[0]); } catch {}
    }
  };
  Object.defineProperty(io, WATCHED, { value: true });
  return io;
}

export function wireTelegramBots(app, { auth, db, ownerSecretStore, push = null, hasActiveDevice = () => false, logger = console, fetchImpl = globalThis.fetch, publicBaseUrl = null, loopback = null, relayAsks = null, hook = TELEGRAM_TEST_HOOK, isHeld = () => false, noteStorageError = () => {}, io = null, relayEvents = null, relayName = () => '', answerQuestion = null, pairedCards = null, uiLocaleLast = () => '' } = {}) {
  // Inbound: built first, so the poll hands it each update of a linked chat.
  // `relayEvents` hears each message too (bot_message_received).
  const ledger = createBotMessageLedger();
  // A bot's texts are in its own Language, else the last active device's
  // (`uiLocaleLast`, app-settings.mjs), else English.
  let botService = null;
  const localeOf = (bot) => botService?.localeOf?.(bot) || 'en';
  const inbound = createBotInbound({ db, messages: createBotMessageRepository(db), relayAsks, loopback, logger, ledger, events: relayEvents, answerQuestion, pairedCards, localeOf });
  const onLinkedUpdate = (event) => inbound.handleUpdate(event);

  const repository = createBotRepository(db);
  const baseUrl = testTelegramBaseUrl(hook) || undefined;
  botService = createTelegramBotService({
    repository,
    links: createBotSessionLinkRepository(db),
    secrets: ownerSecretStore,
    logger,
    fetchImpl,
    baseUrl,
    onLinkedUpdate,
    isHeld,
    noteStorageError,
    uiLocaleLast,
  });
  registerBotRoutes(app, { auth, botService });
  const replyMarks = createBotReplyMarks();
  const outbound = createBotOutbound({ db, repository, botService, messages: createBotMessageRepository(db), hasActiveDevice, replyMarks, logger, ledger, relayName });
  const notify = createBotNotify({ db, repository, botService, messages: createBotMessageRepository(db), replyMarks, logger });
  if (push) decorateBotNotices(push, outbound);
  if (io) watchCardCloses(io, outbound.socketEvent);
  // Webhook mode (slice 7): Telegram's public POST and the owner's mode switch
  // (routes/telegram-webhook-routes.mjs). `publicBaseUrl(req)` is the relay's
  // public address (the one set for pairing, else the request's own).
  registerTelegramWebhookRoutes(app, { auth, botService, publicBaseUrl: publicBaseUrl || ((req) => requestBaseUrl(req)) });
  return { botService, outbound, inbound, notify, start: () => botService.start(), dispose: () => botService.stop() };
}

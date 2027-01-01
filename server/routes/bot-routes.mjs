'use strict';

// Chat bot routes (docs/plans/bot-interface.md, services/telegram-bot-service.mjs):
//
//   GET /api/bots                      the relay's bots (never a token)
//   POST /api/bots                     add one: { token, name? }; the token is
//                                      checked with Telegram (getMe) and stored
//                                      in relay-secrets.json; without a name
//                                      the bot takes the one Telegram has
//   PATCH /api/bots/:id                { name?, flags?, locale? }: rename it, set
//                                      its notice flags (BOT_FLAG_DEFAULTS) and
//                                      its Language ('' = the last active device)
//   POST /api/bots/:id/token           { token }: a new token for the same
//                                      bot (getMe), the links kept; write only
//   DELETE /api/bots/:id               remove a bot, its token and its links
//   POST /api/bots/:id/link-code       a single-use start code (10 minutes) and
//                                      its t.me link, for `/start CODE`
//   POST /api/bots/:id/unlink-chat     forget the linked Telegram chat
//   POST /api/bots/:id/restart-poll    poll a stopped bot again (a conflict or
//                                      a refused token), the chat link kept
//   POST /api/bots/:id/sessions/:conversationId
//                                      link a session to the bot (its first
//                                      link is its default); not an archived one
//   DELETE /api/bots/:id/sessions/:conversationId
//                                      unlink it (a default unlinked: the
//                                      oldest link left takes over)
//   POST /api/bots/:id/sessions/:conversationId/default
//                                      make a linked session the default
//
// The session routes answer { bot }, the bot's view with its `sessions`.
//
// All of them are the person's (shared/relay-route-policy.mjs): no agent
// token and no paired relay. No answer and no error carries a token.

import { BotServiceError } from '../services/telegram-bot-service.mjs';

function sendError(res, error) {
  if (error instanceof BotServiceError) {
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  return res.status(500).json({ error: 'The bot request failed', code: 'BOT_ERROR' });
}

/**
 * @param {import('express').Express} app
 * @param {object} deps
 * @param {Function} deps.auth
 * @param {ReturnType<import('../services/telegram-bot-service.mjs').createTelegramBotService>} deps.botService
 */
export function registerBotRoutes(app, { auth, botService } = {}) {
  app.get('/api/bots', auth, (_req, res) => {
    try {
      return res.json({ bots: botService.list() });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post('/api/bots', auth, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.token !== 'string') return res.status(400).json({ error: 'token is required', code: 'BOT_TOKEN_INVALID' });
    if (body.name !== undefined && typeof body.name !== 'string') return res.status(400).json({ error: 'name must be text', code: 'BOT_NAME_INVALID' });
    try {
      const bot = await botService.add({ name: body.name || '', token: body.token });
      return res.status(201).json({ bot });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.delete('/api/bots/:id', auth, (req, res) => {
    try {
      botService.remove(String(req.params?.id || ''));
      return res.json({ ok: true });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post('/api/bots/:id/link-code', auth, (req, res) => {
    try {
      return res.json(botService.createLinkCode(String(req.params?.id || '')));
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.post('/api/bots/:id/unlink-chat', auth, (req, res) => {
    try {
      return res.json({ bot: botService.unlinkChat(String(req.params?.id || '')) });
    } catch (error) {
      return sendError(res, error);
    }
  });

  app.patch('/api/bots/:id', auth, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
      return res.json({ bot: botService.update(String(req.params?.id || ''), { name: body.name, flags: body.flags, locale: body.locale }) });
    } catch (error) {
      return sendError(res, error);
    }
  });

  // Write only: the answer is the bot's view, never the token.
  app.post('/api/bots/:id/token', auth, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.token !== 'string') return res.status(400).json({ error: 'token is required', code: 'BOT_TOKEN_INVALID' });
    try {
      return res.json({ bot: await botService.replaceToken(String(req.params?.id || ''), body.token) });
    } catch (error) {
      return sendError(res, error);
    }
  });

  // The body is not read: this route never takes a token.
  app.post('/api/bots/:id/restart-poll', auth, (req, res) => {
    try {
      return res.json({ bot: botService.restartPoll(String(req.params?.id || '')) });
    } catch (error) {
      return sendError(res, error);
    }
  });

  const sessionRoute = (action) => (req, res) => {
    try {
      return res.json({ bot: botService[action](String(req.params?.id || ''), String(req.params?.conversationId || '')) });
    } catch (error) {
      return sendError(res, error);
    }
  };
  app.post('/api/bots/:id/sessions/:conversationId', auth, sessionRoute('linkSession'));
  app.delete('/api/bots/:id/sessions/:conversationId', auth, sessionRoute('unlinkSession'));
  app.post('/api/bots/:id/sessions/:conversationId/default', auth, sessionRoute('setDefaultSession'));
  // The link's mode: the owner's alone (shared/relay-route-policy.mjs), never an agent's.
  app.post('/api/bots/:id/sessions/:conversationId/mode', auth, (req, res) => {
    try {
      return res.json({ bot: botService.setSessionMode(String(req.params?.id || ''), String(req.params?.conversationId || ''), String(req.body?.mode || '')) });
    } catch (error) {
      return sendError(res, error);
    }
  });
}

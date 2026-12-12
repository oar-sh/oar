'use strict';

// Webhook mode of the chat bots (docs/plans/bot-interface.md, slice 7;
// services/telegram-bot-service.mjs, its "Webhook" block):
//
//   POST /api/telegram/:botId/webhook  Telegram's update for a bot in webhook
//                                      mode. Public by design: Telegram cannot
//                                      send the relay's credentials. Fenced by
//                                      the secret the relay gave setWebhook,
//                                      in X-Telegram-Bot-Api-Secret-Token,
//                                      against that bot's stored hash in
//                                      constant time. Every refusal is the
//                                      same empty 401 (no such bot, a polling
//                                      bot, no secret stored, no header, a
//                                      wrong one or another bot's, the bots
//                                      not running), and none is logged. An
//                                      accepted update is answered at once
//                                      (empty 200) and handled after.
//   POST /api/bots/:id/mode            { mode: 'polling' | 'webhook' }: the
//                                      owner's switch (setWebhook or
//                                      deleteWebhook). Person-only
//                                      (shared/relay-route-policy.mjs).
//
// Neither answer nor any log line carries a token, the secret, the header or
// the update.

import { BotServiceError } from '../services/telegram-bot-service.mjs';

export const TELEGRAM_SECRET_HEADER = 'x-telegram-bot-api-secret-token';

/**
 * @param {import('express').Express} app
 * @param {object} deps
 * @param {Function} deps.auth
 * @param {ReturnType<import('../services/telegram-bot-service.mjs').createTelegramBotService>} deps.botService
 * @param {(req: import('express').Request) => string} [deps.publicBaseUrl] the relay's public address
 */
export function registerTelegramWebhookRoutes(app, { auth, botService, publicBaseUrl = () => '' } = {}) {
  app.post('/api/telegram/:botId/webhook', (req, res) => {
    let accepted = false;
    try {
      accepted = botService.acceptWebhook(String(req.params?.botId || ''), req.get(TELEGRAM_SECRET_HEADER), req.body);
    } catch {
      accepted = false;
    }
    return res.status(accepted ? 200 : 401).end();
  });

  app.post('/api/bots/:id/mode', auth, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    let base = '';
    try { base = String(publicBaseUrl(req) || ''); } catch {}
    try {
      return res.json({ bot: await botService.setMode(String(req.params?.id || ''), body.mode, { publicBaseUrl: base }) });
    } catch (error) {
      if (error instanceof BotServiceError) return res.status(error.status).json({ error: error.message, code: error.code });
      return res.status(500).json({ error: 'The bot request failed', code: 'BOT_ERROR' });
    }
  });
}

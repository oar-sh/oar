'use strict';

// Settings → Security → "Direct prompts from host scripts"
// (services/cli-direct-send-setting.mjs). The person's only: an agent token,
// the cli token and another relay's request are refused (the route policy
// lists both routes as the person's, and the route checks again).
//
//   GET  /api/settings/cli-direct-send   { ok, enabled, default: false }
//   POST /api/settings/cli-direct-send   { enabled: true | false }; 400 otherwise

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { readCliDirectSend, saveCliDirectSend } from '../services/cli-direct-send-setting.mjs';

export const CLI_DIRECT_SEND_ROUTE_PATH = '/api/settings/cli-direct-send';

/**
 * @param {object} app  express app (or a test double)
 * @param {object} options
 * @param {Function} options.auth
 * @param {object} options.stmts  the prepared statements (getAppSetting, upsertAppSetting)
 * @param {object} [options.remoteRelayInbound]
 */
export function registerCliDirectSendRoutes(app, { auth, stmts, remoteRelayInbound = null, logger = console } = {}) {
  function personOnly(req, res) {
    if (!notPerson(req, readRemoteRelayRequest(req, remoteRelayInbound || {}))) return true;
    res.status(403).json({ ok: false, error: 'Direct prompts from host scripts are allowed by this relay\'s user in Settings.', code: REMOTE_RELAY_ERROR_CODES.forbidden });
    return false;
  }

  app.get(CLI_DIRECT_SEND_ROUTE_PATH, auth, (req, res) => {
    if (!personOnly(req, res)) return;
    res.json({ ok: true, enabled: readCliDirectSend(stmts), default: false });
  });

  app.post(CLI_DIRECT_SEND_ROUTE_PATH, auth, (req, res) => {
    if (!personOnly(req, res)) return;
    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ ok: false, error: 'Send { enabled: true } or { enabled: false }.', code: REMOTE_RELAY_ERROR_CODES.invalidInput });
      return;
    }
    try {
      const result = saveCliDirectSend(stmts, req.body.enabled);
      if (!result.ok) {
        res.status(503).json({ ok: false, error: result.error });
        return;
      }
      res.json({ ok: true, enabled: result.enabled, default: false });
    } catch (error) {
      try { logger?.warn?.(`[cli-direct-send] save failed: ${String(error?.message || error?.code || 'error')}`); } catch {}
      res.status(500).json({ ok: false, error: 'The setting could not be saved on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
    }
  });
}

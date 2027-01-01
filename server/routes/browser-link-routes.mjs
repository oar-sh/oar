'use strict';

// Browser link routes (docs/browser-link.md, services/browser-link-service.mjs):
//
//   POST /api/browser-link/pair      the extension trades a pairing code for its
//                                    key: no `auth` (the code is the credential),
//                                    strictly local (isStrictlyLocal: never
//                                    through a tunnel or a reverse proxy), and
//                                    the Origin must be the extension's own;
//   GET /api/browser-link            Settings → Browser link: the links, the
//                                    owner's setting and the URL to enter in
//                                    the extension;
//   POST /api/browser-link/codes     a new pairing code (the last one stops working);
//   DELETE /api/browser-link/:id     revoke a link;
//   POST /api/settings/browser-link  "Agents may use linked browsers" (off by default).
//
// All but the pairing are the person's (shared/relay-route-policy.mjs).

import { BROWSER_LINK_PAIR_PATH, extensionIdFromOrigin } from '../../shared/browser-link-protocol.mjs';
import { isStrictlyLocal } from '../services/request-boundary.mjs';
import { tServer } from '../i18n.mjs';

export const BROWSER_LINK_AGENTS_SETTING_KEY = 'browser_link_agents';

/** Whether agents may use the linked browsers: the owner's setting, off unless switched on. */
export function browserLinkAgentsEnabled(readSetting) {
  try {
    return String(readSetting(BROWSER_LINK_AGENTS_SETTING_KEY) ?? '').trim() === '1';
  } catch {
    return false;
  }
}

function firstHeader(value) {
  return String((Array.isArray(value) ? value[0] : value) ?? '').trim();
}

/**
 * @param {import('express').Express} app
 * @param {object} deps
 * @param {Function} deps.auth
 * @param {import('../services/browser-link-service.mjs').BrowserLinkService} deps.browserLinkService
 * @param {(key: string) => string} deps.readSetting
 * @param {(key: string, value: string) => void} deps.writeSetting
 * @param {(req: object) => boolean} [deps.isTrulyLocal]  the relay's local check (request-boundary.mjs)
 * @param {() => {id: string, name: string}} deps.relayIdentity
 * @param {() => string} deps.loopbackUrl  `http://127.0.0.1:<port>`
 */
export function registerBrowserLinkRoutes(app, {
  auth,
  browserLinkService,
  readSetting,
  writeSetting,
  isTrulyLocal = undefined,
  relayIdentity = () => ({ id: '', name: '' }),
  loopbackUrl = () => '',
} = {}) {
  const service = browserLinkService;
  const localOptions = typeof isTrulyLocal === 'function' ? { isTrulyLocal } : {};

  function identity() {
    try {
      const self = relayIdentity() || {};
      return { id: String(self.id || ''), name: String(self.name || '') };
    } catch {
      return { id: '', name: '' };
    }
  }

  function url() {
    try { return String(loopbackUrl() || ''); } catch { return ''; }
  }

  app.post(BROWSER_LINK_PAIR_PATH, (req, res) => {
    if (!isStrictlyLocal(req, localOptions)) {
      return res.status(403).json({ error: tServer('en', 'errors.browserLinkNotLocal', 'A browser pairs over loopback only, on the relay\'s own machine.'), code: 'BROWSER_LINK_NOT_LOCAL' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const extensionId = String(body.extensionId ?? '').trim();
    if (!extensionId || extensionIdFromOrigin(firstHeader(req.headers?.origin)) !== extensionId) {
      return res.status(403).json({ error: tServer('en', 'errors.browserLinkOrigin', 'The request must come from the extension it pairs (its Origin).'), code: 'BROWSER_LINK_ORIGIN' });
    }
    const result = service.pair({ code: body.code, extensionId, userAgent: body.userAgent, label: body.label });
    if (!result?.ok) {
      if (result?.status === 429) res.setHeader('Retry-After', String(Math.max(1, Number(result.retryAfterSeconds) || 60)));
      return res.status(result?.status || 400).json({ error: result?.error || 'Pairing failed', code: result?.code || 'BROWSER_LINK_FAILED' });
    }
    return res.json({ key: result.key, linkId: result.linkId, relay: identity() });
  });

  app.get('/api/browser-link', auth, (_req, res) => {
    res.json({
      links: service.list(),
      agentsEnabled: browserLinkAgentsEnabled(readSetting),
      relayUrl: url(),
    });
  });

  app.post('/api/browser-link/codes', auth, (_req, res) => {
    const made = service.createPairingCode();
    res.json({ code: made.code, expiresAt: made.expiresAt, relayUrl: url() });
  });

  app.delete('/api/browser-link/:id', auth, (req, res) => {
    if (!service.revoke(String(req.params?.id || ''))) return res.status(404).json({ error: 'No such browser link' });
    return res.json({ ok: true });
  });

  app.post('/api/settings/browser-link', auth, (req, res) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
    try {
      writeSetting(BROWSER_LINK_AGENTS_SETTING_KEY, enabled ? '1' : '0');
    } catch {
      return res.status(500).json({ error: 'The browser link setting could not be stored' });
    }
    // Switched off, the tab events still held for agents go at once; the
    // setting is stored either way.
    try {
      service.agentsSettingChanged?.(enabled);
    } catch (error) {
      console.warn(`[browser-link] the held tab events could not be dropped: ${error?.message || error}`);
    }
    return res.json({ enabled: browserLinkAgentsEnabled(readSetting), default: false });
  });
}

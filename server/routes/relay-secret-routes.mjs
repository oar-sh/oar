'use strict';

// Settings → Secrets: the relay's write-only secret store
// (relay-secret-service.mjs). For this relay's user only: an
// agent token and another relay's request are refused, and no route answers
// a value.
//
//   GET    /api/settings/secrets         the names, descriptions and times
//   PUT    /api/settings/secrets/:name   set or replace ({ value, description? }):
//                                        201 new, 200 replaced; { description }
//                                        alone changes (null or '' clears) the
//                                        description of a set secret (404 when
//                                        not set), its value untouched;
//                                        { agentsMayReplace } (true or false,
//                                        with or without the rest) lets this
//                                        relay's agents replace it or not
//   DELETE /api/settings/secrets/:name   delete (404 when not set)

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { SECRET_ERRORS, SecretError } from '../services/relay-secret-service.mjs';

export const RELAY_SECRET_ROUTE_PATHS = Object.freeze({
  list: '/api/settings/secrets',
  one: '/api/settings/secrets/:name',
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {object} app      express app (or a test double)
 * @param {object} options
 * @param {Function} options.auth
 * @param {Function} options.secrets   () => the secret service, made on first use
 * @param {object} [options.remoteRelayInbound]
 */
export function registerRelaySecretRoutes(app, { auth, secrets, remoteRelayInbound = null, logger = console } = {}) {
  function store() {
    const service = typeof secrets === 'function' ? secrets() : null;
    if (!service) throw new SecretError(SECRET_ERRORS.unavailable, 'The secret store is not available on this relay.', 503);
    return service;
  }

  function handle(what, run) {
    return async (req, res) => {
      const request = readRemoteRelayRequest(req, remoteRelayInbound || {});
      if (notPerson(req, request)) {
        res.status(403).json({ ok: false, error: 'Secrets are set by this relay\'s user in Settings.', code: REMOTE_RELAY_ERROR_CODES.forbidden });
        return;
      }
      try {
        const { status = 200, body } = await run(req);
        res.status(status).json(body);
      } catch (error) {
        if (error instanceof SecretError) {
          res.status(error.status).json({ ok: false, error: error.message, code: error.code, details: error.details });
          return;
        }
        try { logger?.warn?.(`[secrets] ${what} failed: ${String(error?.code || error?.name || 'error')}`); } catch {}
        res.status(500).json({ ok: false, error: 'The change failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      }
    };
  }

  app.get(RELAY_SECRET_ROUTE_PATHS.list, auth, handle('list', () => ({ body: { ok: true, secrets: store().listNames() } })));

  app.put(RELAY_SECRET_ROUTE_PATHS.one, auth, handle('set', (req) => {
    const body = isPlainObject(req.body) ? req.body : {};
    const name = String(req.params.name || '');
    const hasDescription = Object.hasOwn(body, 'description');
    const hasReplace = Object.hasOwn(body, 'agentsMayReplace');
    if (hasReplace && typeof body.agentsMayReplace !== 'boolean') {
      throw new SecretError(SECRET_ERRORS.invalid, 'agentsMayReplace is true or false.', 400, { field: 'agentsMayReplace' });
    }
    const service = store();
    if (body.value === undefined && (hasDescription || hasReplace)) {
      let secret = hasDescription ? service.describe(name, body.description) : null;
      if (hasReplace) secret = service.setAgentsMayReplace(name, body.agentsMayReplace);
      return { body: { ok: true, created: false, secret } };
    }
    let { created, secret } = service.set(name, body.value, hasDescription ? { description: body.description } : {});
    if (hasReplace) secret = service.setAgentsMayReplace(name, body.agentsMayReplace);
    return { status: created ? 201 : 200, body: { ok: true, created, secret } };
  }));

  app.delete(RELAY_SECRET_ROUTE_PATHS.one, auth, handle('delete', (req) => {
    store().remove(String(req.params.name || ''));
    return { body: { ok: true } };
  }));
}

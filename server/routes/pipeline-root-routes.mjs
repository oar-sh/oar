'use strict';

// Settings → Security → Pipeline folder (pipeline-root.mjs): the folder
// pipeline work is confined to on this relay. For this relay's user only: an
// agent token and another relay's request are refused (the route policy
// denies both, and the route checks again).
//
//   GET /api/settings/pipeline-root   { value, source: env | config | unset,
//                                       envName, problem, workspaceRoot }
//   PUT /api/settings/pipeline-root   { value }: an absolute path of an
//                                       existing folder, or '' / null to clear
//                                       it; 400 invalid (also without `value`),
//                                       409 set by the environment

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { PipelineRootError } from '../services/pipeline-root.mjs';

export const PIPELINE_ROOT_ROUTE_PATH = '/api/settings/pipeline-root';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {object} app      express app (or a test double)
 * @param {object} options
 * @param {Function} options.auth
 * @param {Function} options.setting   () => the pipeline root setting (createPipelineRootSetting)
 * @param {object} [options.remoteRelayInbound]
 */
export function registerPipelineRootRoutes(app, { auth, setting, remoteRelayInbound = null, logger = console } = {}) {
  function handle(what, run) {
    return async (req, res) => {
      const request = readRemoteRelayRequest(req, remoteRelayInbound || {});
      if (notPerson(req, request)) {
        res.status(403).json({ ok: false, error: 'The pipeline folder is set by this relay\'s user in Settings.', code: REMOTE_RELAY_ERROR_CODES.forbidden });
        return;
      }
      try {
        const service = typeof setting === 'function' ? setting() : null;
        if (!service) throw new PipelineRootError('unavailable', 'The pipeline folder setting is not available on this relay.', 503);
        res.status(200).json({ ok: true, ...(await run(service, req)) });
      } catch (error) {
        if (error instanceof PipelineRootError) {
          res.status(error.status).json({ ok: false, error: error.message, code: error.code });
          return;
        }
        try { logger?.warn?.(`[pipeline-root] ${what} failed: ${String(error?.message || error?.code || 'error')}`); } catch {}
        res.status(500).json({ ok: false, error: 'The pipeline folder could not be saved on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      }
    };
  }

  app.get(PIPELINE_ROOT_ROUTE_PATH, auth, handle('read', (service) => service.read()));
  app.put(PIPELINE_ROOT_ROUTE_PATH, auth, handle('save', (service, req) => {
    // Only an explicit value clears ('' or null); a body without `value` changes nothing.
    if (!isPlainObject(req.body) || !Object.hasOwn(req.body, 'value')) {
      throw new PipelineRootError('invalid', 'Send { value }: the folder\'s absolute path, or "" or null to clear it.');
    }
    return service.save(req.body.value);
  }));
}

'use strict';

// Script segments' routes (plan S5, pipeline-scripts.mjs):
//
//   POST /api/remote-pipeline-script/call   a paired relay's script step runs
//        here (its key of a current pairing, and the owner's "run pipeline
//        scripts for <relay>"); a request that goes away changes nothing.

import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PIPELINE_SCRIPT_PATH } from '../../shared/remote-relay-contract.mjs';

export function registerPipelineScriptRoutes(app, {
  auth,
  scripts,
  remoteRelayInbound = null,
  logger = console,
} = {}) {
  const failed = (res, error, what) => {
    logger?.warn?.(`[pipelines] ${what} failed: ${error?.message || error}`);
    if (!res.headersSent) res.status(500).json({ ok: false, error: `${what} failed on this relay; see its server log`, code: REMOTE_RELAY_ERROR_CODES.internal });
  };

  app.post(REMOTE_RELAY_PIPELINE_SCRIPT_PATH, auth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await scripts().peer({ req, inbound: remoteRelayInbound });
      if (!res.writableEnded) res.status(result.status).json(result.body);
    } catch (error) {
      failed(res, error, 'The script call');
    }
  });
}

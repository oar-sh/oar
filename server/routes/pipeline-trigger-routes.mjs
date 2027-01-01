'use strict';

// Pipeline triggers over HTTP (services/pipeline-triggers.mjs).
//
//   POST   /api/pipelines/hooks/:hookId       a webhook call. Public by design:
//                                             the caller cannot send the relay's
//                                             credentials. Fenced by the hook's
//                                             secret in X-OAR-Hook-Secret, checked
//                                             in constant time against its stored
//                                             SHA-256. Order: the
//                                             body cap while it streams (413,
//                                             pipelineHookBodyParser, before the
//                                             relay's JSON parser), the secret
//                                             (every failure the same bodiless
//                                             401: no hook, a deleted one, no or a
//                                             wrong secret, a deleted pipeline, no
//                                             webhook entry naming the hook), the
//                                             rate (429, 30 a minute per hook),
//                                             then the body (422 when it is not
//                                             JSON or the inputs fail the port
//                                             check). A run answers 202, a
//                                             re-delivery (X-OAR-Delivery) 200 with
//                                             duplicate, a skip (paused, queue
//                                             full, draft) 409 with the reason. No
//                                             answer or log line carries the
//                                             secret or the body. The 202 carries
//                                             runToken, once; every answer is
//                                             Cache-Control: no-store.
//   GET    /api/pipelines/hooks/:hookId/runs/:runId
//                                             the run's state as its caller may
//                                             see it (pipeline-hook-runs.mjs).
//   POST   /api/pipelines/hooks/:hookId/runs/:runId/settle
//                                             { step, choice, note?, edits? } for
//                                             a gate open to hooks. Both public,
//                                             fenced by the run token in
//                                             X-OAR-Run-Token: every refusal the
//                                             same bodiless 401, then the rate
//                                             (429), then the body (422). The
//                                             settle body has the hook's cap.
//
// The person's own routes (this relay's user only, like routes/pipeline-routes.mjs):
//
//   POST   /api/pipelines/:pipelineId/runs   the Run button ({ inputs }): a run
//                                             now, autostart or not
//   POST   /api/pipelines/:pipelineId/runs/:runId/start
//                                             the manual Start of a run that waits
//                                             for one (autostart off)
//   GET    /api/pipelines/:pipelineId/triggers
//                                             its schedule rows, hooks (no
//                                             secrets) and ignored event counts
//   POST   /api/pipelines/:pipelineId/hooks  a new hook ({ name }): answers its
//                                             secret, once
//   POST   /api/pipelines/:pipelineId/hooks/:hookId/rotate
//                                             a new secret, once; the old one ends
//   DELETE /api/pipelines/:pipelineId/hooks/:hookId

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { PipelineError } from '../services/pipeline-service.mjs';
import { PipelineRunError } from '../services/pipeline-engine.mjs';
import {
  PIPELINE_HOOK_DELIVERY_HEADER,
  PIPELINE_HOOK_ID_PREFIX,
  PIPELINE_HOOK_SECRET_HEADER,
  PIPELINE_TRIGGER_LIMITS,
  PipelineTriggerError,
} from '../services/pipeline-triggers.mjs';
import { PIPELINE_HOOK_RUN_TOKEN_HEADER } from '../services/pipeline-hook-runs.mjs';

export const PIPELINE_TRIGGER_ROUTE_PATHS = Object.freeze({
  hook: '/api/pipelines/hooks/:hookId',
  hookRun: '/api/pipelines/hooks/:hookId/runs/:runId',
  hookSettle: '/api/pipelines/hooks/:hookId/runs/:runId/settle',
  runs: '/api/pipelines/:pipelineId/runs',
  start: '/api/pipelines/:pipelineId/runs/:runId/start',
  triggers: '/api/pipelines/:pipelineId/triggers',
  hooks: '/api/pipelines/:pipelineId/hooks',
  rotate: '/api/pipelines/:pipelineId/hooks/:hookId/rotate',
  oneHook: '/api/pipelines/:pipelineId/hooks/:hookId',
});

// Hook ids start with hk_, so a pipeline keyed `hooks` keeps its own
// person routes (POST /api/pipelines/hooks/runs is its Run, not a hook).
const HOOK_PATH_RE = /^\/api\/pipelines\/hooks\/hk_[^/]+(?:\/runs\/[^/]+\/settle)?\/?$/;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Mounted before the relay's JSON parser: a webhook call's body is read raw
 * with the 256 KB cap while it streams (413 past it, before anything else),
 * so the 20 MB JSON parser never reads it. `raw` is express.raw.
 */
export function pipelineHookBodyParser(raw) {
  const read = raw({ type: () => true, limit: PIPELINE_TRIGGER_LIMITS.hookBodyBytes });
  return (req, res, next) => {
    if (req.method !== 'POST' || !HOOK_PATH_RE.test(req.path || '')) return next();
    return read(req, res, (error) => {
      if (!error) return next();
      return res.status(error.status === 413 || error.type === 'entity.too.large' ? 413 : 400).end();
    });
  };
}

/**
 * @param {object} app
 * @param {object} options
 * @param {Function} options.auth
 * @param {Function} options.triggers  () => the triggers (pipeline-triggers.mjs)
 * @param {object} [options.remoteRelayInbound]
 */
export function registerPipelineTriggerRoutes(app, { auth, triggers, remoteRelayInbound = null, logger = console } = {}) {
  app.post(PIPELINE_TRIGGER_ROUTE_PATHS.hook, (req, res, next) => {
    if (!String(req.params?.hookId || '').startsWith(PIPELINE_HOOK_ID_PREFIX)) return next();
    let answer = { status: 401 };
    try {
      answer = triggers().acceptHook({
        hookId: String(req.params?.hookId || ''),
        secret: req.get(PIPELINE_HOOK_SECRET_HEADER),
        body: Buffer.isBuffer(req.body) ? req.body : null,
        delivery: req.get(PIPELINE_HOOK_DELIVERY_HEADER) || '',
        clientKey: req.ip || '',
      }) || { status: 401 };
    } catch (error) {
      try { logger?.warn?.(`[pipeline-triggers] webhook failed: ${String(error?.code || error?.name || 'error')}`); } catch {}
      answer = { status: 500, json: { ok: false, code: 'internal' } };
    }
    // The 202 carries the run token: no cache may keep any of its answers.
    res.set('Cache-Control', 'no-store');
    if (answer.json) return res.status(answer.status).json(answer.json);
    return res.status(answer.status).end();
  });

  // The run token's calls: no line here holds the token, its hash or an id.
  function hookRunCall(what, call) {
    return (req, res, next) => {
      if (!String(req.params?.hookId || '').startsWith(PIPELINE_HOOK_ID_PREFIX)) return next();
      let answer = { status: 401 };
      try {
        answer = call(triggers(), {
          hookId: String(req.params?.hookId || ''),
          runId: String(req.params?.runId || ''),
          token: req.get(PIPELINE_HOOK_RUN_TOKEN_HEADER),
          clientKey: req.ip || '',
        }, req) || { status: 401 };
      } catch (error) {
        try { logger?.warn?.(`[pipeline-triggers] webhook run ${what} failed: ${String(error?.code || error?.name || 'error')}`); } catch {}
        answer = { status: 500, json: { ok: false, code: 'internal' } };
      }
      res.set('Cache-Control', 'no-store');
      if (answer.json) return res.status(answer.status).json(answer.json);
      return res.status(answer.status).end();
    };
  }
  app.get(PIPELINE_TRIGGER_ROUTE_PATHS.hookRun, hookRunCall('read', (parts, call) => parts.readHookRun(call)));
  app.post(PIPELINE_TRIGGER_ROUTE_PATHS.hookSettle, hookRunCall('settle', (parts, call, req) => parts.settleHookRun({
    ...call, body: Buffer.isBuffer(req.body) ? req.body : null,
  })));

  function refuseRemote(req, res) {
    const request = readRemoteRelayRequest(req, remoteRelayInbound || {});
    if (!notPerson(req, request)) return false;
    res.status(403).json({ ok: false, error: 'Pipelines are run by this relay\'s user here; agents use the relay_tool.', code: REMOTE_RELAY_ERROR_CODES.forbidden });
    return true;
  }

  function handle(what, run) {
    return async (req, res) => {
      if (refuseRemote(req, res)) return;
      try {
        res.json(await run(req));
      } catch (error) {
        if (error instanceof PipelineError || error instanceof PipelineRunError) {
          return res.status(error.status).json({ ok: false, error: error.message, code: error.code, details: error.details });
        }
        if (error instanceof PipelineTriggerError) return res.status(error.status).json({ ok: false, error: error.message, code: error.code });
        try { logger?.warn?.(`[pipeline-triggers] ${what} failed: ${String(error?.code || error?.name || 'error')}`); } catch {}
        return res.status(500).json({ ok: false, error: 'The request failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      }
    };
  }

  const bodyOf = (req) => (isPlainObject(req.body) ? req.body : {});
  const OWNER = Object.freeze({ kind: 'person' });

  app.post(PIPELINE_TRIGGER_ROUTE_PATHS.runs, auth, handle('run', (req) => {
    const inputs = bodyOf(req).inputs;
    if (inputs !== undefined && !isPlainObject(inputs)) throw new PipelineTriggerError('PIPELINE_TRIGGER_INVALID', 'inputs must be a map of the input ports');
    return triggers().run({ pipeline: req.params.pipelineId, inputs: inputs || {}, kind: 'manual', actor: OWNER });
  }));
  app.post(PIPELINE_TRIGGER_ROUTE_PATHS.start, auth, handle('start', (req) => triggers().start(req.params.pipelineId, req.params.runId, OWNER)));
  app.get(PIPELINE_TRIGGER_ROUTE_PATHS.triggers, auth, handle('triggers', (req) => {
    const described = triggers().describe(req.params.pipelineId);
    if (!described) throw new PipelineTriggerError('PIPELINE_NOT_FOUND', 'no such pipeline', 404);
    return { ok: true, ...described };
  }));
  app.post(PIPELINE_TRIGGER_ROUTE_PATHS.hooks, auth, handle('hook create', (req) => ({ ok: true, ...triggers().createHook(req.params.pipelineId, bodyOf(req).name) })));
  app.post(PIPELINE_TRIGGER_ROUTE_PATHS.rotate, auth, handle('hook rotate', (req) => ({ ok: true, ...triggers().rotateHook(req.params.pipelineId, req.params.hookId) })));
  app.delete(PIPELINE_TRIGGER_ROUTE_PATHS.oneHook, auth, handle('hook delete', (req) => triggers().deleteHook(req.params.pipelineId, req.params.hookId)));
}

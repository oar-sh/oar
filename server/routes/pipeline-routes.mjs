'use strict';

// The Pipelines view: the owner's list, editor, text view and history of
// this relay's pipelines (pipeline-service.mjs). For the browser only: an
// agent token, and another relay's request, are refused (agents get their
// own actions with the per-pipeline grants).
//
//   GET    /api/pipelines                    every pipeline (no texts)
//   POST   /api/pipelines                    create ({ text } or { key,
//                                            title? }, state?, note?)
//   GET    /api/pipelines/schema             the property table, the segment
//                                            and port types: the properties
//                                            panel builds its fields from it
//   POST   /api/pipelines/check              check without saving: { text },
//                                            or { model, base? } written over
//                                            base first; answers the text,
//                                            the model, errors and problems
//                                            with their lines, and warnings
//                                            when there are any; with
//                                            `pipeline` (its id or key) the
//                                            script steps are checked against
//                                            that pipeline's scripts
//   GET    /api/pipelines/:pipelineId        one whole (text, model, errors,
//                                            problems, mirror state)
//   PATCH  /api/pipelines/:pipelineId        change it ({ text } or { model },
//                                            state?, note?, version)
//   DELETE /api/pipelines/:pipelineId        delete it softly (`?version=`)
//   GET    /api/pipelines/:pipelineId/revisions
//                                            the history, newest first
//                                            (`?before=<rev>&limit=`)
//   GET    /api/pipelines/:pipelineId/revisions/:rev
//                                            one revision: its text and diff
//                                            (?from=N: the diff from rev N)
//   POST   /api/pipelines/:pipelineId/revert ({ rev, version, note? })
//   GET    /api/pipelines/:pipelineId/mirror the mirror file looked at now
//   POST   /api/pipelines/:pipelineId/mirror/import
//                                            "Import from file" ({ version })
//   POST   /api/pipelines/:pipelineId/mirror/overwrite
//                                            "Overwrite file" ({ version }; a
//                                            pipeline changed since is a
//                                            conflict)
//   POST   /api/pipelines/:pipelineId/agents-may-run
//                                            the owner's "Agents may run and
//                                            control" ({ on: true | false })
//   POST   /api/pipelines/:pipelineId/agent-edits-keep
//                                            the owner's "Agent edits keep
//                                            agents may run" ({ on: true | false })
//   POST   /api/pipelines/:pipelineId/pause the owner's pause switch ({ on: true |
//                                            false }; no revision; off is refused
//                                            while the file pauses)
//   POST   /api/pipeline-organizer/...       pins, tags, Quick switches, sort
//                                            (pipeline-organizer-routes.mjs)
//   .../:pipelineId/scripts...               its own scripts and their
//                                            revisions (pipeline-stored-script-routes.mjs)
//   GET    /api/pipelines/script-programs    what each script program finds
//                                            here (pipeline-stored-script-routes.mjs)
//
// With `engine`, the run viewer's read-only routes too (pipeline-run-routes.mjs),
// and the list's rows carry their run facts (`runs`). Without `?deleted=1`
// the list also carries the organizer's facts: `organizer` (Quick switches,
// sort, tag counts) and per row `org` and `attention`.
//
// The person writes as { kind: 'person' }. A write's answer is the service's;
// a refusal is { ok: false, error, code, details } with the service's status
// (PIPELINE_CONFLICT carries who changed it, PIPELINE_UNUSABLE the errors
// and problems with their lines).

import { Buffer } from 'node:buffer';

import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_MODES } from '../../shared/remote-relay-contract.mjs';
import { outputWarnings } from '../../shared/pipeline-calls.mjs';
import { untrustedWarnings } from '../../shared/pipeline-untrusted.mjs';
import { parsePipelineText, pipelineModelDifference, validatePipelineText, writePipelineText } from '../../shared/pipeline-format.mjs';
import {
  EXECUTOR_KINDS,
  IMPLICIT_OUTPUTS,
  executorMcpModelWarnings,
  PIPELINE_PROPERTY_SCOPES,
  ROUTING_SEGMENT_TYPES,
  SEGMENT_TYPES,
  SEGMENT_TYPE_PROPERTIES,
} from '../../shared/pipeline-properties.mjs';
import { FILE_PORT_TYPES, MODEL3D_EXTENSIONS, PORT_CONSTRAINTS, PORT_TYPES, placeholderSyntaxWarnings } from '../../shared/pipeline-ports.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { PIPELINE_ERRORS, PIPELINE_LIMITS, PipelineError, normalizePipelineText } from '../services/pipeline-service.mjs';
import { registerPipelineRunRoutes, withRunFacts } from './pipeline-run-routes.mjs';
import { registerPipelineStoredScriptRoutes, registerScriptProgramsRoute } from './pipeline-stored-script-routes.mjs';
import { registerPipelineOrganizerRoutes } from './pipeline-organizer-routes.mjs';
import { attentionOf } from '../services/pipeline-organizer.mjs';

export const PIPELINES_CHANGED_EVENT = 'pipelines_changed';
export const PIPELINE_ROUTE_PATHS = Object.freeze({
  list: '/api/pipelines',
  schema: '/api/pipelines/schema',
  check: '/api/pipelines/check',
  one: '/api/pipelines/:pipelineId',
  revisions: '/api/pipelines/:pipelineId/revisions',
  revision: '/api/pipelines/:pipelineId/revisions/:rev',
  revert: '/api/pipelines/:pipelineId/revert',
  mirror: '/api/pipelines/:pipelineId/mirror',
  mirrorImport: '/api/pipelines/:pipelineId/mirror/import',
  mirrorOverwrite: '/api/pipelines/:pipelineId/mirror/overwrite',
  controls: '/api/pipelines/:pipelineId/controls',
  agentsMayRun: '/api/pipelines/:pipelineId/agents-may-run',
  agentEditsKeep: '/api/pipelines/:pipelineId/agent-edits-keep',
  pause: '/api/pipelines/:pipelineId/pause',
});

const OWNER = Object.freeze({ kind: 'person' });

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const toText = (value) => (typeof value === 'string' ? value.trim() : '');

/** What the properties panel builds its fields from: plain data, the same on every call. */
export function pipelineSchema() {
  return {
    scopes: PIPELINE_PROPERTY_SCOPES,
    segmentTypes: SEGMENT_TYPES,
    segmentTypeProperties: SEGMENT_TYPE_PROPERTIES,
    routingSegmentTypes: ROUTING_SEGMENT_TYPES,
    implicitOutputs: IMPLICIT_OUTPUTS,
    executorKinds: EXECUTOR_KINDS,
    // The modes create_session takes, for the editor's executor.mode list (the file's mode stays a text).
    executorModes: REMOTE_RELAY_MODES,
    portTypes: PORT_TYPES,
    filePortTypes: FILE_PORT_TYPES,
    model3dExtensions: MODEL3D_EXTENSIONS,
    portConstraints: PORT_CONSTRAINTS,
    limits: { text: PIPELINE_LIMITS.text, note: PIPELINE_LIMITS.note },
  };
}

/**
 * A text or a model checked without saving: { ok, text, model, errors,
 * problems, warnings?, usable }. A model is written over `base` (the text it came
 * from), so the text keeps the lines the model did not change; a model that
 * cannot be written as a file without a change is an error at line 1.
 * `context`: the script checks' (pipeline-service.mjs scriptContext), else
 * they are left out.
 */
export function checkPipelineDraft(body, context = null) {
  const input = isPlainObject(body) ? body : {};
  if (input.text != null && input.model != null) throw new PipelineError(PIPELINE_ERRORS.invalid, 'give text or model, not both', { field: 'model' });
  let text;
  if (input.model != null) {
    if (!isPlainObject(input.model)) throw new PipelineError(PIPELINE_ERRORS.invalid, 'model must be a map', { field: 'model' });
    const base = typeof input.base === 'string' ? normalizePipelineText(input.base) : null;
    try {
      text = writePipelineText(input.model, { base });
    } catch (error) {
      return refusedModel(`the model cannot be written: ${error?.message || error}`);
    }
    const back = parsePipelineText(text);
    const lost = back.ok ? pipelineModelDifference(input.model, back.model) : '';
    if (lost) return refusedModel(`the model cannot be written as a file without a change: ${lost}`);
  } else {
    if (typeof input.text !== 'string') throw new PipelineError(PIPELINE_ERRORS.invalid, 'text or model is required', { field: 'text' });
    text = normalizePipelineText(input.text);
  }
  if (Buffer.byteLength(text, 'utf8') > PIPELINE_LIMITS.text) {
    throw new PipelineError(PIPELINE_ERRORS.tooLong, `the pipeline file is larger than ${PIPELINE_LIMITS.text} bytes`, { field: 'text', max: PIPELINE_LIMITS.text });
  }
  const result = validatePipelineText(text, context);
  // What a save answers as warnings; they do not make it unusable.
  const warnings = result.ok ? [...outputWarnings(result.model), ...untrustedWarnings(result.model), ...placeholderSyntaxWarnings(result.model), ...executorMcpModelWarnings(result.model, context?.mcpServer ?? null)].map((warning) => ({ line: result.lineOf(warning.path), ...warning })) : [];
  return {
    ok: true,
    text,
    model: result.ok ? result.model : null,
    errors: result.errors,
    problems: result.problems,
    ...(warnings.length ? { warnings } : {}),
    usable: result.ok && result.problems.length === 0,
  };

  function refusedModel(message) {
    return { ok: true, text: null, model: null, errors: [{ line: 1, code: 'model', message }], problems: [], usable: false };
  }
}

/**
 * @param {object} app      express app (or a test double)
 * @param {object} options
 * @param {Function} options.auth
 * @param {Function} options.service   () => the pipeline service (pipeline-service.mjs), made on first use
 * @param {Function} [options.engine]   () => the run engine: the run viewer's routes
 * @param {Function} [options.dataDir]  () => the relay's data directory (the step logs)
 * @param {object} [options.remoteRelayInbound]
 */
export function registerPipelineRoutes(app, {
  auth,
  service,
  engine = null,
  executors = () => null,
  dataDir = () => null,
  remoteRelayInbound = null,
  logger = console,
} = {}) {
  /** This relay's user only: an agent token, and another relay's request, are refused. */
  function refuseRemote(req, res) {
    const request = readRemoteRelayRequest(req, remoteRelayInbound || {});
    if (!notPerson(req, request)) return false;
    res.status(403).json({ ok: false, error: 'Pipelines are edited by this relay\'s user here; agents use the relay_tool.', code: REMOTE_RELAY_ERROR_CODES.forbidden });
    return true;
  }

  function sendError(res, error, what) {
    if (error instanceof PipelineError) {
      return res.status(error.status).json({ ok: false, error: error.message, code: error.code, details: error.details });
    }
    try {
      logger?.warn?.(`[pipelines] ${what} failed: ${String(error?.code || error?.name || 'error')}`);
    } catch {}
    return res.status(500).json({ ok: false, error: 'The change failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
  }

  const bodyOf = (req) => (isPlainObject(req.body) ? req.body : {});
  const versionOf = (value) => (value === undefined || value === null || value === '' ? undefined : value);
  // A write on a pipeline names the version it was read at: without one it
  // could overwrite a change it never saw.
  const versionRead = (value) => {
    const version = versionOf(value);
    if (version === undefined) throw new PipelineError(PIPELINE_ERRORS.invalid, 'version is the pipeline\'s version as read', { field: 'version' });
    return version;
  };

  function handle(what, run) {
    return async (req, res) => {
      if (refuseRemote(req, res)) return;
      try {
        res.json(await run(req));
      } catch (error) {
        sendError(res, error, what);
      }
    };
  }

  app.get(PIPELINE_ROUTE_PATHS.list, auth, handle('list', (req) => {
    const deleted = String(req.query?.deleted || '') === '1';
    const listed = withRunFacts(service().list({ deleted }), engine, logger);
    if (deleted) return { ok: true, pipelines: listed };
    const organizer = service().organizerOverview?.() ?? null;
    return {
      ok: true,
      pipelines: listed.map((pipeline) => ({ ...pipeline, attention: attentionOf(pipeline) })),
      ...(organizer ? { organizer } : {}),
    };
  }));

  app.post(PIPELINE_ROUTE_PATHS.list, auth, handle('create', (req) => {
    const body = bodyOf(req);
    return service().create(OWNER, {
      ...(typeof body.text === 'string' ? { text: body.text } : {}),
      ...(body.key != null ? { key: toText(body.key) } : {}),
      ...(body.title != null ? { title: toText(body.title) } : {}),
      ...(body.state != null ? { state: body.state } : {}),
      ...(body.note != null ? { note: body.note } : {}),
      // The owner's own save: it allows the maintainer the text names (pipeline-maintainer.mjs).
      maintainerAllow: true,
    });
  }));

  // Before /:pipelineId, so "schema", "check" and "script-programs" are not read as pipeline ids.
  app.get(PIPELINE_ROUTE_PATHS.schema, auth, handle('schema', () => ({ ok: true, ...pipelineSchema() })));
  app.post(PIPELINE_ROUTE_PATHS.check, auth, handle('check', (req) => {
    const ref = toText(bodyOf(req).pipeline);
    return checkPipelineDraft(req.body, ref ? service().scriptContext(ref) : (service().draftContext?.() ?? null));
  }));
  registerScriptProgramsRoute(app, { auth, handle });

  app.get(PIPELINE_ROUTE_PATHS.one, auth, handle('read', (req) => ({ ok: true, pipeline: service().read(req.params.pipelineId) })));

  app.patch(PIPELINE_ROUTE_PATHS.one, auth, handle('update', (req) => {
    const body = bodyOf(req);
    return service().update(OWNER, req.params.pipelineId, {
      ...(body.text != null ? { text: body.text } : {}),
      ...(body.model != null ? { model: body.model } : {}),
      ...(body.state != null ? { state: body.state } : {}),
      ...(body.note != null ? { note: body.note } : {}),
      version: versionRead(body.version),
      // The owner's own save: it allows the maintainer the text names (pipeline-maintainer.mjs).
      maintainerAllow: true,
    });
  }));

  app.delete(PIPELINE_ROUTE_PATHS.one, auth, handle('delete', (req) => service().remove(OWNER, req.params.pipelineId, {
    version: versionRead(req.query?.version ?? bodyOf(req).version),
  })));

  app.get(PIPELINE_ROUTE_PATHS.revisions, auth, handle('revisions', (req) => ({
    ok: true,
    ...service().revisions(req.params.pipelineId, {
      before: versionOf(req.query?.before) ?? null,
      ...(req.query?.limit ? { limit: Number(req.query.limit) } : {}),
    }),
  })));

  app.get(PIPELINE_ROUTE_PATHS.revision, auth, handle('revision', (req) => ({
    ok: true,
    revision: service().revision(req.params.pipelineId, Number(req.params.rev), { from: Number(req.query?.from) || null }),
  })));

  app.post(PIPELINE_ROUTE_PATHS.revert, auth, handle('revert', (req) => {
    const body = bodyOf(req);
    return service().revert(OWNER, req.params.pipelineId, {
      rev: body.rev,
      version: versionRead(body.version),
      ...(body.note != null ? { note: body.note } : {}),
    });
  }));

  app.get(PIPELINE_ROUTE_PATHS.mirror, auth, handle('mirror check', (req) => ({ ok: true, ...service().checkMirror(req.params.pipelineId) })));

  app.post(PIPELINE_ROUTE_PATHS.mirrorImport, auth, handle('mirror import', (req) => service().importMirror(OWNER, req.params.pipelineId, {
    version: versionRead(bodyOf(req).version),
  })));

  app.post(PIPELINE_ROUTE_PATHS.mirrorOverwrite, auth, handle('mirror overwrite', (req) => service().overwriteMirror(OWNER, req.params.pipelineId, {
    version: versionRead(bodyOf(req).version),
  })));

  // The owner sets the pipeline's switches: { controls: { <key>: on | off } }, or { key, value } for one.
  app.post(PIPELINE_ROUTE_PATHS.controls, auth, handle('controls', (req) => {
    const body = bodyOf(req);
    const values = body.controls && typeof body.controls === 'object' && !Array.isArray(body.controls)
      ? body.controls
      : (body.key != null ? { [toText(body.key)]: body.value } : {});
    return service().setControls(OWNER, req.params.pipelineId, values);
  }));

  // The owner lets agents run and control the pipeline without a grant, or not: { on: true | false }.
  app.post(PIPELINE_ROUTE_PATHS.agentsMayRun, auth, handle('agents may run', (req) => service().setAgentsMayRun(OWNER, req.params.pipelineId, bodyOf(req).on)));
  app.post(PIPELINE_ROUTE_PATHS.agentEditsKeep, auth, handle('agent edits keep', (req) => service().setAgentEditsKeep(OWNER, req.params.pipelineId, bodyOf(req).on)));
  // The owner's pause switch: { on: true | false }. No revision; the file's run.paused stays as it is.
  app.post(PIPELINE_ROUTE_PATHS.pause, auth, handle('pause', (req) => service().setOwnerPause(OWNER, req.params.pipelineId, bodyOf(req).on)));
  registerPipelineOrganizerRoutes(app, { auth, service, handle });

  registerPipelineStoredScriptRoutes(app, { auth, scripts: () => service().scripts, handle });

  if (engine) registerPipelineRunRoutes(app, { auth, engine, executors, dataDir, remoteRelayInbound, logger });
}

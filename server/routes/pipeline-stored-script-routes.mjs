'use strict';

// A pipeline's own scripts in the Pipelines view (pipeline-script-service.mjs,
// `service().scripts`). For the browser only, as the view's other routes
// (pipeline-routes.mjs registers these with its own guard and answers):
//
//   GET    /api/pipelines/:pipelineId/scripts           its scripts, no code (`?deleted=1`: deleted ones too)
//   POST   /api/pipelines/:pipelineId/scripts           create ({ name, code?, note? })
//   GET    /api/pipelines/:pipelineId/scripts/:script   one whole, with its code (a deleted one too)
//   PATCH  /api/pipelines/:pipelineId/scripts/:script   new code ({ code, version, note? })
//   DELETE /api/pipelines/:pipelineId/scripts/:script   delete it softly (`?version=` or { version, note? })
//   POST   /api/pipelines/:pipelineId/scripts/:script/rename
//                                                       ({ name, version, pipelineVersion, note? }); rewrites
//                                                       `script: <old>` in the pipeline text
//   POST   /api/pipelines/:pipelineId/scripts/:script/restore
//                                                       a deleted one back ({ version, note? })
//   POST   /api/pipelines/:pipelineId/scripts/:script/revert
//                                                       ({ rev, version, note? })
//   GET    /api/pipelines/:pipelineId/scripts/:script/revisions
//                                                       its history, newest first (`?before=<rev>&limit=`)
//   GET    /api/pipelines/:pipelineId/scripts/:script/revisions/:rev
//                                                       one revision: its code and diff
//
//   GET    /api/pipelines/script-programs              what each program of a script segment finds on
//                                                       this relay: { ok, platform, programs: { <program>:
//                                                       { found: <executable name> | null } } } (`auto`
//                                                       depends on the script: null)
//
// `:script` is the script's id (psc_...) or its name. The person writes as
// { kind: 'person' }; every write names the version it read.

import process from 'node:process';

import { scriptProgramsFound } from '../services/pipeline-script-files.mjs';
import { scriptEnv } from '../services/pipeline-script-runner.mjs';
import { PIPELINE_ERRORS, PipelineError } from '../services/pipeline-service.mjs';

export const PIPELINE_STORED_SCRIPT_ROUTE_PATHS = Object.freeze({
  list: '/api/pipelines/:pipelineId/scripts',
  one: '/api/pipelines/:pipelineId/scripts/:script',
  rename: '/api/pipelines/:pipelineId/scripts/:script/rename',
  restore: '/api/pipelines/:pipelineId/scripts/:script/restore',
  revert: '/api/pipelines/:pipelineId/scripts/:script/revert',
  revisions: '/api/pipelines/:pipelineId/scripts/:script/revisions',
  revision: '/api/pipelines/:pipelineId/scripts/:script/revisions/:rev',
  programs: '/api/pipelines/script-programs',
});

const OWNER = Object.freeze({ kind: 'person' });
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const given = (value) => (value === undefined || value === null || value === '' ? undefined : value);

/**
 * GET /api/pipelines/script-programs; registered before /api/pipelines/:pipelineId
 * (pipeline-routes.mjs), so the name is not read as a pipeline id. Found in the
 * PATH a script step gets.
 */
export function registerScriptProgramsRoute(app, { auth, handle, platform = process.platform, envSource = process.env }) {
  app.get(PIPELINE_STORED_SCRIPT_ROUTE_PATHS.programs, auth, handle('script programs', () => ({
    ok: true,
    platform,
    programs: scriptProgramsFound({ platform, env: scriptEnv(envSource) }),
  })));
}

/**
 * @param {object} app
 * @param {object} options
 * @param {Function} options.auth
 * @param {Function} options.scripts   () => the script service (pipeline-script-service.mjs)
 * @param {Function} options.handle    (what, run) => an express handler: pipeline-routes.mjs's guard and answers
 */
export function registerPipelineStoredScriptRoutes(app, { auth, scripts, handle }) {
  const P = PIPELINE_STORED_SCRIPT_ROUTE_PATHS;
  const bodyOf = (req) => (isPlainObject(req.body) ? req.body : {});
  const note = (body) => (body.note != null ? { note: body.note } : {});
  const versionRead = (value, field = 'version') => {
    if (given(value) === undefined) throw new PipelineError(PIPELINE_ERRORS.invalid, `${field} is the ${field === 'version' ? 'script' : 'pipeline'}'s version as read`, { field });
    return value;
  };

  app.get(P.list, auth, handle('script list', (req) => ({
    ok: true,
    ...scripts().list(req.params.pipelineId, { deleted: String(req.query?.deleted || '') === '1' }),
  })));

  app.post(P.list, auth, handle('script create', (req) => {
    const body = bodyOf(req);
    return scripts().create(OWNER, req.params.pipelineId, { name: body.name, code: body.code ?? '', ...note(body) });
  }));

  app.get(P.one, auth, handle('script read', (req) => ({ ok: true, script: scripts().read(req.params.pipelineId, req.params.script) })));

  app.patch(P.one, auth, handle('script update', (req) => {
    const body = bodyOf(req);
    return scripts().update(OWNER, req.params.pipelineId, req.params.script, { code: body.code, version: versionRead(body.version), ...note(body) });
  }));

  app.delete(P.one, auth, handle('script delete', (req) => {
    const body = bodyOf(req);
    return scripts().remove(OWNER, req.params.pipelineId, req.params.script, { version: versionRead(given(req.query?.version) ?? body.version), ...note(body) });
  }));

  app.post(P.rename, auth, handle('script rename', (req) => {
    const body = bodyOf(req);
    return scripts().rename(OWNER, req.params.pipelineId, req.params.script, {
      name: body.name,
      version: versionRead(body.version),
      pipelineVersion: versionRead(body.pipelineVersion, 'pipelineVersion'),
      ...note(body),
    });
  }));

  app.post(P.restore, auth, handle('script restore', (req) => {
    const body = bodyOf(req);
    return scripts().restore(OWNER, req.params.pipelineId, req.params.script, { version: versionRead(body.version), ...note(body) });
  }));

  app.post(P.revert, auth, handle('script revert', (req) => {
    const body = bodyOf(req);
    return scripts().revert(OWNER, req.params.pipelineId, req.params.script, { rev: body.rev, version: versionRead(body.version), ...note(body) });
  }));

  app.get(P.revisions, auth, handle('script revisions', (req) => ({
    ok: true,
    ...scripts().revisions(req.params.pipelineId, req.params.script, {
      before: given(req.query?.before) ?? null,
      ...(req.query?.limit ? { limit: Number(req.query.limit) } : {}),
    }),
  })));

  app.get(P.revision, auth, handle('script revision', (req) => ({
    ok: true,
    revision: scripts().revision(req.params.pipelineId, req.params.script, Number(req.params.rev)),
  })));
}

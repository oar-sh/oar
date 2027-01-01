'use strict';

// The pipeline organizer's routes (pipeline-organizer.mjs through the
// pipeline service): the owner's pins, tags, Quick switches bar and sort.
// For the browser only, like the rest of the Pipelines view: an agent token
// and another relay's request are refused (the route policy says D, D, and
// `handle` refuses them again), and the service refuses any actor but the
// person (PIPELINE_ORG_OWNER_ONLY). None of it changes a pipeline's text,
// version or revisions. The prefix is not /api/pipelines, so no path here is
// ever read as a pipeline id.
//
//   POST /api/pipeline-organizer/pipelines/:pipelineId
//                                   { pinned?: bool, tags?: [..], groupId?: id | null }
//   POST /api/pipeline-organizer/order
//                                   { pins?: [pipeline ids], quick?: [entry ids],
//                                     groups?: [group ids], members?: { groupId: [pipeline ids] } },
//                                   each the whole list (PIPELINE_ORG_STALE else)
//   POST /api/pipeline-organizer/groups
//                                   { create: { name, parentId? } } | { rename: { id, name } }
//                                   | { delete: id } | { collapse: { id, collapsed } }
//   POST /api/pipeline-organizer/quick
//                                   { add: { pipelineId, kind, controlKey? } }
//                                   or { remove: entryId }
//   GET|POST /api/pipeline-organizer/settings
//                                   { sort?: name | last_run | last_change, agentsMayOrganize?: bool }
//   POST /api/pipeline-organizer/agent-changes/:changeId
//                                   { answer: undo | ok, lastChangeId? }: the Inbox notice holding
//                                   that change, up to the card's newest change
//
// The overview reads all of it with GET /api/pipelines (`organizer`, and
// `org` and `attention` per pipeline).

export const PIPELINE_ORGANIZER_ROUTE_PATHS = Object.freeze({
  pipeline: '/api/pipeline-organizer/pipelines/:pipelineId',
  order: '/api/pipeline-organizer/order',
  quick: '/api/pipeline-organizer/quick',
  settings: '/api/pipeline-organizer/settings',
  agentChange: '/api/pipeline-organizer/agent-changes/:changeId',
  groups: '/api/pipeline-organizer/groups',
});

const OWNER = Object.freeze({ kind: 'person' });
const pick = (body, keys) => Object.fromEntries(keys.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
const bodyOf = (req) => (req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

/** `handle` is pipeline-routes.mjs's: it refuses agents and peers and answers refusals in the service's shape. */
export function registerPipelineOrganizerRoutes(app, { auth, service, handle }) {
  const P = PIPELINE_ORGANIZER_ROUTE_PATHS;
  app.post(P.pipeline, auth, handle('organize', (req) => {
    return service().organize(OWNER, req.params.pipelineId, pick(bodyOf(req), ['pinned', 'tags', 'groupId']));
  }));
  app.post(P.order, auth, handle('organize order', (req) => {
    return service().organizeOrder(OWNER, pick(bodyOf(req), ['pins', 'quick', 'groups', 'members']));
  }));
  app.post(P.quick, auth, handle('quick switches', (req) => service().organizeQuick(OWNER, bodyOf(req))));
  const settings = () => ({ ok: true, sort: service().organizerOverview()?.sort || 'name', agentsMayOrganize: service().organizer.agentsMayOrganize() });
  app.get(P.settings, auth, handle('organize settings', settings));
  app.post(P.settings, auth, handle('organize settings', (req) => {
    const { sort, agentsMayOrganize } = bodyOf(req);
    if (sort !== undefined || agentsMayOrganize === undefined) service().organizeSort(OWNER, sort);
    if (agentsMayOrganize !== undefined) service().organizer.setAgentsMayOrganize(OWNER, agentsMayOrganize);
    return settings();
  }));
  app.post(P.agentChange, auth, handle('agent changes', (req) => service().organizer.answerAgentChange(OWNER, req.params.changeId, bodyOf(req).answer, bodyOf(req).lastChangeId)));
  app.post(P.groups, auth, handle('pipeline groups', (req) => service().organizeGroups(OWNER, pick(bodyOf(req), ['create', 'rename', 'delete', 'collapse']))));
}

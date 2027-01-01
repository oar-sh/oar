'use strict';

// The Projects view and the groups a project shows in the sidebar. For the
// browser only (this relay's user; an agent token, and another relay's
// request, are refused):
//
//   GET    /api/projects                     this relay's projects, then each
//                                            paired relay's, as the Inbox lists
//                                            the relays. `?scope=self`: this
//                                            relay's only, no paired relay is
//                                            asked (the sidebar). `?archived=1`:
//                                            this relay's archived ones too.
//   POST   /api/projects/:projectId/groups   attach a group ({ groupId,
//                                            relayId? }: a paired relay's too)
//   DELETE /api/projects/:projectId/groups/:groupId
//                                            detach it (also a group deleted
//                                            since)
//   GET    /api/projects/:projectId          the project's page (this relay's
//                                            project; a moved one answers
//                                            PROJECT_MOVED with its relay).
//                                            `?paired=1`: the paired relays
//                                            are asked (at most every 30 s);
//                                            else their last answers
//   GET    /api/projects/:projectId/history  older changes (`?before=<seq>`)
//   GET    /api/projects/remote/:relayId/:projectId
//                                            a paired relay's project page,
//                                            opened here (`?historyBefore=`);
//                                            `relayId` its home's instance id
//   POST   /api/projects/remote/:relayId/:projectId/write
//                                            an owner op there ({ op, params,
//                                            body }; project-remote-page.mjs)
//   POST   /api/projects/:projectId/slices/:sliceId/check-again
//                                            the owner's "Check again" of a
//                                            slice's pending commit check
//   POST   /api/projects/:projectId/slices/:sliceId/reopen
//                                            the owner's "Reopen" of a
//                                            verified slice ({ state:
//                                            in_progress | implemented, note,
//                                            version }); answers who is told
//   POST   /api/projects/:projectId/slices/:sliceId/verify
//                                            the owner's "Mark verified…" of
//                                            an implemented, in-progress or
//                                            ready slice ({ note?, commit?,
//                                            force?, version }); answers the
//                                            commit check and who is told
//   POST   /api/projects/:projectId/slices/:sliceId/warnings/{dismiss,undismiss}
//                                            the owner's dismissal of a
//                                            commit-check warning ({ kind,
//                                            mode?, note }) and its undo
//                                            ({ kind })
//   POST   /api/projects/:projectId/slices/:sliceId/move
//                                            the owner's "Move to milestone…"
//                                            ({ milestone, after?, version,
//                                            milestoneVersion })
//   POST   /api/projects/:projectId/milestones/:milestoneId/slices/order
//                                            the owner's drag of a slice: the
//                                            milestone's slices in a new order
//                                            ({ order, version }); not in a
//                                            closed milestone
//   POST   /api/projects/:projectId/milestones/order
//                                            the owner's drag of a milestone
//                                            ({ order, version: the project's })
//   POST   /api/projects/:projectId/milestones
//                                            add a milestone ({ key, title,
//                                            goal?, after?, version: the
//                                            project's })
//   PATCH  /api/projects/:projectId/milestones/:milestoneId
//                                            its key, title, goal ({ version })
//   POST   /api/projects/:projectId/milestones/:milestoneId/{close,reopen,park,unpark}
//                                            ({ version }); a refused close
//                                            names the open slices
//   POST   /api/projects/:projectId/slices   add a slice ({ milestone, key,
//                                            title, notes?, specRef?,
//                                            dependsOn?, after?, state?,
//                                            milestoneVersion })
//   PATCH  /api/projects/:projectId/slices/:sliceId
//                                            its title, notes, spec,
//                                            dependencies, and state planned,
//                                            ready or dropped ({ version,
//                                            note? })
//   DELETE /api/projects/:projectId/links/:linkId
//                                            remove a link
//   PATCH  /api/projects/:projectId          the settings ({ version, name?,
//                                            goal?, key?, state?, pausedUntil?,
//                                            pauseNote?, repo?, staleDays?,
//                                            stubFloor?, archived? };
//                                            project-settings.mjs)
//   GET    /api/projects/:projectId/move-targets
//                                            the paired relays it can move to,
//                                            each asked now (the picker opened)
//   POST   /api/projects/:projectId/move     move it to a paired relay
//                                            ({ toRelayId })
//   POST   /api/projects/:projectId/move/resolve
//                                            "Resolve now": ask the other
//                                            relay again about an open move;
//                                            { withdraw: true }: "Cancel move"
//                                            (the other relay ends its card)
//
// A paired relay is asked through its peer list_projects route, with this
// relay's key, and answers what its agents may list (no drafts, no archived
// projects). Its rows are another relay's data: only the listed fields pass,
// clipped, and the browser draws every text as text. Its section carries its
// online state (`status`, `lastSeenAt`): it is its projects' home, where
// their owner writes happen; this relay never carries one there.

import { randomUUID } from 'node:crypto';
import { REMOTE_OWNER_WRITE_OPS, REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PROJECT_PEER_PATHS, remoteRelayOneWayAdvice, remoteRelayReAddAdvice } from '../../shared/remote-relay-contract.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { isMissingRemoteRoute } from '../services/remote-relay-replies.mjs';
import { REMOTE_RELAY_STATUSES } from '../services/remote-relay-registry-service.mjs';
import { PROJECT_ERRORS, PROJECT_LIMITS, PROJECT_STATES, ProjectError } from '../services/project-service.mjs';
import { TOO_OLD } from '../services/project-remote.mjs';
import { createProjectRepository } from '../repositories/project-repository.mjs';
import { createProjectActivityGather } from '../services/project-activity.mjs';
import { createProjectOwnerOps } from '../services/project-owner-ops.mjs';
import { createProjectPage, pageHistory } from '../services/project-page.mjs';
import { createProjectRemotePage } from '../services/project-remote-page.mjs';
import { createMoveTargets, isUnresolvedMove, resolvedMove, settingsChanges, unresolvedMoveText } from '../services/project-settings.mjs';

// A paired relay is asked this long before it counts as unreachable (the Inbox's).
export const PROJECTS_REMOTE_TIMEOUT_MS = 5_000;
// Rows taken from one paired relay at most.
export const PROJECTS_REMOTE_ROWS_MAX = 200;
// Registry states that mean "do not even try" (the Inbox's).
const UNREACHABLE_STATES = new Set(['offline', 'unauthorized']);
const ID_MAX = 200;
const TIME_MAX = 40;
const LABEL_MAX = PROJECT_LIMITS.title;
const ERROR_MAX = 200;

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(value, max) {
  const text = toText(value);
  return text.length > max ? text.slice(0, max) : text;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// A paired relay's warning count, held to what a badge can show.
const REMOTE_WARNINGS_MAX = 999;

function cleanProgress(progress) {
  if (!isPlainObject(progress)) return null;
  const numbers = {};
  for (const field of ['verified', 'total', 'dropped', 'pendingChecks']) {
    numbers[field] = count(progress[field]);
    if (numbers[field] == null) return null;
  }
  if (numbers.verified > numbers.total) return null;
  const made = numbers.total === 0 ? 'no slices' : `${numbers.verified} of ${numbers.total} verified`;
  return { ...numbers, label: clip(progress.label, LABEL_MAX) || made };
}

function cleanMilestone(milestone) {
  if (!isPlainObject(milestone)) return null;
  const title = clip(milestone.title, PROJECT_LIMITS.title);
  const key = clip(milestone.key, PROJECT_LIMITS.key);
  if (!title && !key) return null;
  return { id: clip(milestone.id, ID_MAX) || null, key: key || null, title: title || null };
}

/** One row of a paired relay's list as this relay passes it on, or null. */
export function cleanRemoteProject(row) {
  if (!isPlainObject(row)) return null;
  const id = clip(row.id, ID_MAX);
  const key = clip(row.key, PROJECT_LIMITS.key);
  if (!id || !key) return null;
  const state = PROJECT_STATES.includes(row.state) ? row.state : null;
  return {
    id,
    key,
    name: clip(row.name, PROJECT_LIMITS.name) || key,
    state,
    pausedUntil: clip(row.pausedUntil, TIME_MAX) || null,
    currentMilestone: cleanMilestone(row.currentMilestone),
    progress: cleanProgress(row.progress),
    updatedAt: clip(row.updatedAt, TIME_MAX) || null,
    version: count(row.version),
    ...(count(row.warnings) ? { warnings: Math.min(count(row.warnings), REMOTE_WARNINGS_MAX) } : {}),
  };
}

/** A registry entry's state for its dot: online, offline, unauthorized, error or unknown. */
function registryStatus(relay) {
  const status = toText(relay?.lastStatus).toLowerCase();
  return REMOTE_RELAY_STATUSES.includes(status) ? status : 'unknown';
}

// The state a list call that failed just now shows: a refused key, no
// answer, or another failure.
function failedStatus(code) {
  if (code === REMOTE_RELAY_ERROR_CODES.unauthorized || code === REMOTE_RELAY_ERROR_CODES.peerKeyRequired) return 'unauthorized';
  return code === REMOTE_RELAY_ERROR_CODES.offline ? 'offline' : 'error';
}

function cleanTotals(totals) {
  if (!isPlainObject(totals)) return null;
  const verified = count(totals.verified);
  const total = count(totals.total);
  return verified == null || total == null || verified > total ? null : { verified, total };
}

/** A paired relay's list answer as this relay passes it on. */
export function cleanRemoteList(body) {
  const rows = Array.isArray(body?.projects) ? body.projects : [];
  const projects = [];
  for (const row of rows) {
    if (projects.length >= PROJECTS_REMOTE_ROWS_MAX) break;
    const clean = cleanRemoteProject(row);
    if (clean) projects.push(clean);
  }
  // The owner-page ops that home lets this relay do (its level for it).
  const sent = Array.isArray(body?.remoteAllowed?.ops) ? body.remoteAllowed.ops : null;
  const remoteAllowed = sent ? { ops: Object.keys(REMOTE_OWNER_WRITE_OPS).filter((op) => sent.includes(op)) } : null;
  return { projects, totals: cleanTotals(body?.totals), remoteAllowed };
}

/**
 * `parts` from createProjectParts (project-tool.mjs); `conversationGroups`
 * this relay's conversation groups; `remoteRelayRegistry` and
 * `remoteRelayClient` reach the paired relays.
 */
export function registerProjectRoutes(app, {
  auth,
  db,
  parts,
  conversationGroups,
  remoteRelayRegistry = null,
  remoteRelayClient = null,
  remoteRelayInbound = null,
  logger = console,
} = {}) {
  let repository = null;
  const groupsOf = (projectId) => {
    repository ??= createProjectRepository(db);
    return repository.groupsOf(projectId).map((row) => ({ relayId: row.relay_id, groupId: row.group_id, addedAt: row.added_at }));
  };

  /** This relay's user only: an agent token, and another relay's request, are refused. */
  function refuseRemote(req, res) {
    const request = readRemoteRelayRequest(req, remoteRelayInbound || {});
    if (!notPerson(req, request)) return false;
    res.status(403).json({ error: 'Projects are shown to this relay\'s user; agents use the relay_tool.', code: REMOTE_RELAY_ERROR_CODES.forbidden });
    return true;
  }

  function ownProjects(includeArchived) {
    const { projects, totals } = parts.service().listProjects({ includeArchived });
    const warnings = parts.warnings?.() || null;
    return { projects: projects.map((row) => ({ ...row, groups: groupsOf(row.id), ...(warnings ? { warnings: warnings.countOf(row.id) } : {}) })), totals };
  }

  /**
   * A paired relay's section: its projects, and its online state for the
   * section's dot (`status`, `lastSeenAt`). A relay that answers the list
   * call now is online, seen now; one not asked keeps the registry's state.
   */
  async function remoteProjects(relay) {
    const entry = {
      id: relay.id,
      // Its instance id: its pages open at /api/projects/remote/<relayId>/….
      relayId: toText(relay.relayId) || null,
      name: toText(relay.name) || relay.id,
      url: toText(relay.url) || null,
      status: registryStatus(relay),
      lastSeenAt: clip(relay.lastSeenAt, TIME_MAX) || null,
      // Its tracker's level (remoteRelays.projects): 4 and up opens its
      // pages here.
      projectsLevel: Number.isInteger(relay.projectsLevel) && relay.projectsLevel > 0 ? relay.projectsLevel : 0,
    };
    const answered = () => ({ ...entry, status: 'online', lastSeenAt: new Date().toISOString() });
    if (UNREACHABLE_STATES.has(toText(relay.lastStatus).toLowerCase())) {
      return { ...entry, reachable: false, error: clip(relay.lastError, ERROR_MAX) || toText(relay.lastStatus), projects: [], totals: null };
    }
    // Added one way: that relay takes list calls only from a relay it lists.
    if (relay.peerTokenState === 'unlisted') {
      return {
        ...entry,
        reachable: true,
        oneWay: true,
        note: `Added one way: ${entry.name} lists its projects only to a relay it lists. To see them here, ${remoteRelayOneWayAdvice(entry.name)}.`,
        projects: [],
        totals: null,
      };
    }
    try {
      const body = await remoteRelayClient.request(relay, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS.list_projects, {
        body: { args: {} },
        timeoutMs: PROJECTS_REMOTE_TIMEOUT_MS,
      });
      return { ...answered(), reachable: true, ...cleanRemoteList(body) };
    } catch (error) {
      const code = toText(error?.code) || toText(error?.remoteBody?.code);
      if (isMissingRemoteRoute(error)) return { ...answered(), reachable: true, error: TOO_OLD, projects: [], totals: null };
      const text = code === REMOTE_RELAY_ERROR_CODES.peerKeyRequired
        ? `it lists its projects only to a relay that signs in with the key it gave it, and this relay holds none it takes: ${remoteRelayReAddAdvice(entry.name)}.`
        : clip(error?.message || String(error), ERROR_MAX);
      return { ...entry, status: failedStatus(code), reachable: false, error: text, projects: [], totals: null };
    }
  }

  // GET /api/projects — this relay's projects, then each paired relay's.
  app.get('/api/projects', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    const selfName = toText(remoteRelayRegistry?.selfName?.()) || 'this relay';
    const self = { id: 'self', relayId: null, name: selfName, self: true, reachable: true };
    try {
      self.relayId = parts.selfRelayId();
      Object.assign(self, ownProjects(String(req.query?.archived || '') === '1'));
    } catch (error) {
      try {
        logger?.warn?.(`[projects] listing failed: ${String(error?.code || error?.name || 'error')}`);
      } catch {}
      Object.assign(self, { error: 'unavailable (see the server log)', projects: [], totals: null });
    }
    let paired = [];
    try {
      paired = remoteRelayRegistry?.list ? ((await remoteRelayRegistry.list()) || []) : [];
    } catch {}
    // This relay's groups attached to a paired relay's projects (the mirror), when there are any.
    try {
      const links = parts.groupLinks?.()?.mirror?.()?.selfLinks?.(paired);
      if (Array.isArray(links) && links.length) self.remoteGroupLinks = links;
    } catch {}
    if (String(req.query?.scope || '') === 'self') return res.json({ relays: [self] });
    const remote = await Promise.all((remoteRelayClient ? paired : []).map(remoteProjects));
    res.json({ relays: [self, ...remote] });
  });

  function sendError(res, error, what = 'group change') {
    if (error instanceof ProjectError) {
      return res.status(error.status).json({ ok: false, error: error.message, code: error.code, details: error.details });
    }
    if (error?.status === 503) return res.status(503).json({ ok: false, error: error.message, code: error.code });
    try {
      logger?.warn?.(`[projects] ${what} failed: ${String(error?.code || error?.name || 'error')}`);
    } catch {}
    return res.status(500).json({ ok: false, error: 'The change failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
  }

  // POST /api/projects/:projectId/groups — attach a group (this relay's or a paired relay's).
  app.post('/api/projects/:projectId/groups', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'group.attach', req.params.projectId, {}, req.body, 'group change');
  });

  // DELETE /api/projects/:projectId/groups/:groupId — detach it.
  app.delete('/api/projects/:projectId/groups/:groupId', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'group.detach', req.params.projectId, { groupId: req.params.groupId, relayId: req.query?.relayId }, {}, 'group change');
  });

  // The owner's page writes (project-owner-ops.mjs), shared with the card
  // answers (relay-ask-routes.mjs) and a paired relay's owner path.
  const ownerOps = createProjectOwnerOps({
    parts,
    registry: remoteRelayRegistry,
    client: remoteRelayClient,
    relayName: () => remoteRelayRegistry?.selfName?.() || '',
    groupExists: (groupId) => !!conversationGroups?.getGroup?.(groupId),
    logger,
  });
  parts.useOwnerOps?.(ownerOps);

  // One owner op as this relay's person: its answer, or the route's 500.
  // Answers the promise of the reply sent.
  function ownerOp(res, op, projectRef, params, body, what) {
    return ownerOps.run(op, { kind: 'person' }, projectRef, params, body)
      .then((out) => res.status(out.status).json(out.body))
      .catch((error) => sendError(res, error, what));
  }

  // ─── A project's page ──────────────────────────────────────────────────────

  let sessionStmt = null;
  const sessionOf = (id) => {
    sessionStmt ??= db.prepare('SELECT id, title FROM conversations WHERE id = ?');
    return toText(id) ? sessionStmt.get(toText(id)) || null : null;
  };
  const relayNameOf = (relayId) => {
    try {
      return toText((remoteRelayRegistry?.list?.() || []).find?.((entry) => entry?.relayId === relayId)?.name);
    } catch {
      return '';
    }
  };
  // The paired relays' activity: the one the warnings use (parts), else its own.
  let ownGatherer = null;
  const gather = (projectId, options) => {
    const shared = parts.gather?.();
    ownGatherer ??= shared ? null : createProjectActivityGather({ registry: remoteRelayRegistry, client: remoteRelayClient, selfRelayId: () => parts.selfRelayId(), usage: () => parts.usage?.() });
    return (shared || ownGatherer).gather(projectId, options);
  };
  const page = createProjectPage({ parts, sessionOf, relayNameOf, gather, moveState: (id) => parts.move().moveState(id) });

  // The relay a moved project went to, for "Open there".
  async function movedTo(error) {
    const homeRelayId = toText(error?.details?.homeRelayId);
    let entry = null;
    try {
      entry = ((await remoteRelayRegistry?.list?.()) || []).find((item) => item?.relayId === homeRelayId) || null;
    } catch {}
    return { homeRelayId, relay: entry ? { name: toText(entry.name) || null, url: toText(entry.url) || null } : null };
  }

  // A paired relay's project page, opened here (project-remote-page.mjs).
  const remotePage = createProjectRemotePage({
    parts,
    registry: remoteRelayRegistry,
    client: remoteRelayClient,
    selfName: () => toText(remoteRelayRegistry?.selfName?.()),
    randomUUID,
    logger,
  });
  const answer = (res, promise, what) => promise
    .then((out) => res.status(out.status).json(out.body))
    .catch((error) => sendError(res, error, what));

  // GET /api/projects/remote/:relayId/:projectId?historyBefore=<seq>&usage=1
  app.get('/api/projects/remote/:relayId/:projectId', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    const usage = String(req.query?.usage || '') === '1';
    return answer(res, remotePage.read(req.params.relayId, req.params.projectId, { historyBefore: req.query?.historyBefore, ...(usage ? { usage } : {}) }), 'remote page read');
  });

  // POST /api/projects/remote/:relayId/:projectId/write { op, params, body }
  app.post('/api/projects/remote/:relayId/:projectId/write', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return answer(res, remotePage.write(req.params.relayId, req.params.projectId, req.body || {}), 'remote page write');
  });

  // GET /api/projects/:projectId?paired=1&usage=1 — the project's page; with
  // usage=1 its whole usage block too (the page's 📈 modal).
  app.get('/api/projects/:projectId', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      const usage = String(req.query?.usage || '') === '1';
      res.json(await page.read(req.params.projectId, { ask: String(req.query?.paired || '') === '1', ...(usage ? { usage } : {}) }));
    } catch (error) {
      if (error instanceof ProjectError && error.code === PROJECT_ERRORS.moved) {
        return res.status(error.status).json({ ok: false, error: error.message, code: error.code, details: await movedTo(error) });
      }
      sendError(res, error, 'page read');
    }
  });

  // GET /api/projects/:projectId/history?before=<seq> — older changes.
  app.get('/api/projects/:projectId/history', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    const before = Number(req.query?.before);
    if (!Number.isSafeInteger(before) || before < 1) {
      return res.status(400).json({ ok: false, error: 'before is a change number.', code: REMOTE_RELAY_ERROR_CODES.invalidInput });
    }
    try {
      const service = parts.service();
      const { project } = service.readProject(req.params.projectId, { historyLimit: 0 });
      res.json(pageHistory(service, project.id, parts.selfRelayId(), { before }));
    } catch (error) {
      sendError(res, error, 'history read');
    }
  });

  // One line per change: the action, the project id's start and the outcome.
  // On a refusal the id may be the param as sent (a key or any text): only
  // the characters an id or key has are kept, at most 8.
  const logged = (action, projectId, outcome) => {
    try {
      logger?.log?.(`[projects] ${action} project=${toText(projectId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8)} → ${outcome}`);
    } catch {}
  };
  const outcomeOf = (error) => toText(error?.code) || 'error';

  // POST /api/projects/:projectId/slices/:sliceId/check-again — the owner's "Check again".
  app.post('/api/projects/:projectId/slices/:sliceId/check-again', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'slice.check_again', req.params.projectId, { sliceId: req.params.sliceId }, {}, 'check again');
  });

  // POST /api/projects/:projectId/slices/:sliceId/reopen — the owner's "Reopen"
  // of a verified slice; answers who is told (project-owner-ops.mjs).
  app.post('/api/projects/:projectId/slices/:sliceId/reopen', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'slice.reopen', req.params.projectId, { sliceId: req.params.sliceId }, req.body, 'reopen');
  });

  // POST /api/projects/:projectId/slices/:sliceId/verify — the owner's "Mark
  // verified…"; a failed commit check is 409 PROJECT_COMMIT_CHECK_FAILED
  // unless `force` (project-owner-ops.mjs slice.verify).
  app.post('/api/projects/:projectId/slices/:sliceId/verify', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'slice.verify', req.params.projectId, { sliceId: req.params.sliceId }, req.body, 'verify');
  });

  // POST /api/projects/:projectId/slices/:sliceId/warnings/dismiss — the
  // owner's "Dismiss" or "Mark confirmed" of a commit-check warning ({ kind,
  // mode?, note, commit }: the commit the page showed; another one since is
  // a conflict); .../warnings/undismiss its "Undo" ({ kind, commit }).
  app.post('/api/projects/:projectId/slices/:sliceId/warnings/dismiss', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    const body = isPlainObject(req.body) ? req.body : {};
    return ownerOp(res, 'slice.warning_dismiss', req.params.projectId, { sliceId: req.params.sliceId }, { kind: body.kind, mode: body.mode, note: body.note, commit: body.commit }, 'dismiss warning');
  });
  app.post('/api/projects/:projectId/slices/:sliceId/warnings/undismiss', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    const body = isPlainObject(req.body) ? req.body : {};
    return ownerOp(res, 'slice.warning_dismiss', req.params.projectId, { sliceId: req.params.sliceId }, { kind: body.kind, commit: body.commit, undo: true }, 'undo dismissal');
  });

  // POST /api/projects/:projectId/slices/:sliceId/move — the owner's "Move to
  // milestone…". The slice's version and the target milestone's pin what the
  // dialog showed: a target parked or reordered since is a conflict, and the
  // page reads it again.
  app.post('/api/projects/:projectId/slices/:sliceId/move', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'slice.move', req.params.projectId, { sliceId: req.params.sliceId }, req.body, 'move slice');
  });

  // POST /api/projects/:projectId/milestones/:milestoneId/slices/order — the
  // owner's drag on the page: { order: every slice id of the milestone, in the
  // new order; version: the milestone's version as shown }. A stale version or
  // another list is a 409 conflict whose details carry the current order. A
  // closed milestone keeps its order (409 PROJECT_MILESTONE_CLOSED).
  app.post('/api/projects/:projectId/milestones/:milestoneId/slices/order', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'slices.order', req.params.projectId, { milestoneId: req.params.milestoneId }, req.body, 'reorder slices');
  });

  // POST /api/projects/:projectId/milestones/order — the owner's drag of a
  // milestone: { order: every milestone id of the project, in the new order;
  // version: the project's version as shown }. Conflicts as above.
  app.post('/api/projects/:projectId/milestones/order', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'milestones.order', req.params.projectId, {}, req.body, 'reorder milestones');
  });

  // ─── The owner's milestones, slices and links ──────────────────────────────
  // Each as the person, by the service's own rules, with the version the page
  // showed: a stale one is a 409 conflict (with the current state, version and
  // who changed it last), and the page reads it again. The bodies are the
  // ops of project-owner-ops.mjs, which a paired relay's page runs too.

  // POST /api/projects/:projectId/milestones — add one ({ key, title, goal?,
  // after?, version: the project's }).
  app.post('/api/projects/:projectId/milestones', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'milestone.add', req.params.projectId, {}, req.body, 'add milestone');
  });

  // ─── Release groups and the release step ───────────────────────────────────
  // POST /api/projects/:projectId/releases — add one ({ key, title?, goal?,
  // after?, version: the project's }). The others pin the group's version.
  app.post('/api/projects/:projectId/releases', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'release.add', req.params.projectId, {}, req.body, 'add release group');
  });
  // PATCH .../releases/:releaseId — { version, key?, title?, goal?, after? }.
  app.patch('/api/projects/:projectId/releases/:releaseId', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'release.change', req.params.projectId, { releaseId: req.params.releaseId }, req.body, 'change release group');
  });
  // POST .../releases/:releaseId/members — { version, add?, remove? }, each
  // { milestones?, slices? }: an item in another group moves here.
  app.post('/api/projects/:projectId/releases/:releaseId/members', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'release.members', req.params.projectId, { releaseId: req.params.releaseId }, req.body, 'fill release group');
  });
  // POST .../releases/:releaseId/close — the release step ({ version,
  // releaseVersion?, commit, tag?, notes? }); refused while a slice is open.
  app.post('/api/projects/:projectId/releases/:releaseId/close', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'release.close', req.params.projectId, { releaseId: req.params.releaseId }, req.body, 'close release');
  });
  // POST .../releases/:releaseId/reopen — the owner takes a release back ({ version }).
  app.post('/api/projects/:projectId/releases/:releaseId/reopen', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'release.reopen', req.params.projectId, { releaseId: req.params.releaseId }, req.body, 'reopen release');
  });
  // PATCH .../releases/:releaseId/notes — a released group's notes ({ version, notes }).
  app.patch('/api/projects/:projectId/releases/:releaseId/notes', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'release.notes', req.params.projectId, { releaseId: req.params.releaseId }, req.body, 'edit release notes');
  });
  // DELETE .../releases/:releaseId — an open group ({ version? }); its items stay.
  app.delete('/api/projects/:projectId/releases/:releaseId', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'release.delete', req.params.projectId, { releaseId: req.params.releaseId }, req.body, 'delete release group');
  });

  // PATCH /api/projects/:projectId/milestones/:milestoneId — its key, title or
  // goal ({ version, key?, title?, goal? }; a closed one keeps its key).
  app.patch('/api/projects/:projectId/milestones/:milestoneId', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'milestone.change', req.params.projectId, { milestoneId: req.params.milestoneId }, req.body, 'change milestone');
  });

  // POST /api/projects/:projectId/milestones/:milestoneId/{close,reopen,park,unpark}
  // ({ version }). A close refused for open slices answers 409
  // PROJECT_MILESTONE_NOT_DONE with details.open [{ id, key, title, state }].
  for (const step of ['close', 'reopen', 'park', 'unpark']) {
    app.post(`/api/projects/:projectId/milestones/:milestoneId/${step}`, auth, (req, res) => {
      if (refuseRemote(req, res)) return;
      return ownerOp(res, `milestone.${step}`, req.params.projectId, { milestoneId: req.params.milestoneId }, req.body, `${step} milestone`);
    });
  }

  // POST /api/projects/:projectId/slices — add one ({ milestone, key, title,
  // notes?, specRef?, dependsOn?, after?, state?: planned | ready,
  // milestoneVersion: the milestone's }).
  app.post('/api/projects/:projectId/slices', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'slice.add', req.params.projectId, {}, req.body, 'add slice');
  });

  // PATCH /api/projects/:projectId/slices/:sliceId — its title, notes, spec
  // and dependencies, and its state among planned, ready and dropped (with a
  // note): { version, title?, notes?, specRef?, dependsOn?, state?, note? }.
  // All of it or nothing: the edit, then the state, in one transaction.
  app.patch('/api/projects/:projectId/slices/:sliceId', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'slice.change', req.params.projectId, { sliceId: req.params.sliceId }, req.body, 'change slice');
  });

  // DELETE /api/projects/:projectId/links/:linkId — remove a link. A link is
  // never edited, so it carries no version: one removed since answers 404
  // PROJECT_LINK_NOT_FOUND, and the page reads the project again.
  app.delete('/api/projects/:projectId/links/:linkId', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    return ownerOp(res, 'link.remove', req.params.projectId, { linkId: req.params.linkId }, {}, 'remove link');
  });

  // ─── The settings and the home relay ───────────────────────────────────────

  const moveTargets = createMoveTargets({ registry: remoteRelayRegistry, client: remoteRelayClient, selfRelayId: () => parts.selfRelayId() });

  // PATCH /api/projects/:projectId — the settings.
  app.patch('/api/projects/:projectId', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      const { changes, version } = settingsChanges(req.body);
      const answer = parts.service().updateProject({ kind: 'person' }, req.params.projectId, changes, { version });
      logged('settings', answer.projectId, 'ok');
      res.json({ ok: true, ...answer });
    } catch (error) {
      logged('settings', req.params.projectId, outcomeOf(error));
      sendError(res, error, 'settings change');
    }
  });

  // GET /api/projects/:projectId/move-targets — the relays it can move to.
  app.get('/api/projects/:projectId/move-targets', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      parts.service().readProject(req.params.projectId, { historyLimit: 0 });
      res.json({ ok: true, ...(await moveTargets.targets()) });
    } catch (error) {
      sendError(res, error, 'move targets');
    }
  });

  // POST /api/projects/:projectId/move — move it to a paired relay.
  app.post('/api/projects/:projectId/move', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      // An unknown project: no paired relay is asked.
      parts.service().readProject(req.params.projectId, { historyLimit: 0 });
      const answer = await parts.move().moveProject({ kind: 'person' }, req.params.projectId, { toRelayId: toText(body.toRelayId) });
      logged('move', answer.projectId, answer.state);
      res.json(answer.state === 'moved' ? { ...answer, ...(await movedTo({ details: answer })) } : answer);
    } catch (error) {
      logged('move', error?.details?.projectId || req.params.projectId, outcomeOf(error));
      sendError(res, error, 'move');
    }
  });

  // POST /api/projects/:projectId/move/resolve — "Resolve now".
  app.post('/api/projects/:projectId/move/resolve', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      const answer = await parts.move().cancelMove({ kind: 'person' }, req.params.projectId, { withdraw: body.withdraw === true });
      logged('move resolve', answer.projectId, answer.state);
      res.json({ ...answer, ...(await movedTo({ details: answer })) });
    } catch (error) {
      const cancelled = resolvedMove(error);
      logged('move resolve', error?.details?.projectId || req.params.projectId, cancelled ? 'cancelled' : outcomeOf(error));
      if (cancelled) return res.json(cancelled);
      if (isUnresolvedMove(error)) return res.status(409).json({ ok: false, error: unresolvedMoveText(error), code: error.code, details: error.details });
      sendError(res, error, 'move resolve');
    }
  });
}

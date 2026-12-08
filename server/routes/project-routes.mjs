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
//   POST   /api/projects/:projectId/groups   attach a group of this relay
//                                            ({ groupId })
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
//   POST   /api/projects/:projectId/slices/:sliceId/check-again
//                                            the owner's "Check again" of a
//                                            slice's pending commit check
//   POST   /api/projects/:projectId/slices/:sliceId/reopen
//                                            the owner's "Reopen" of a
//                                            verified slice ({ state:
//                                            in_progress | implemented, note,
//                                            version }); answers who is told
//   POST   /api/projects/:projectId/slices/:sliceId/move
//                                            the owner's "Move to milestone…"
//                                            ({ milestone, after?, version,
//                                            milestoneVersion })
//   PATCH  /api/projects/:projectId          the settings ({ version, name?,
//                                            goal?, key?, state?, pausedUntil?,
//                                            pauseNote?, repo?, staleDays?,
//                                            archived? }; project-settings.mjs)
//   GET    /api/projects/:projectId/move-targets
//                                            the paired relays it can move to,
//                                            each asked now (the picker opened)
//   POST   /api/projects/:projectId/move     move it to a paired relay
//                                            ({ toRelayId })
//   POST   /api/projects/:projectId/move/resolve
//                                            "Resolve now": ask the other
//                                            relay again about an open move;
//                                            { withdraw: true }: "Cancel move"
//                                            (the other relay ends its card);
//                                            with force: true, cancel it here
//                                            when that relay cannot be asked
//
// A paired relay is asked through its peer list_projects route, with this
// relay's key, and answers what its agents may list (no drafts, no archived
// projects). Its rows are another relay's data: only the listed fields pass,
// clipped, and the browser draws every text as text.

import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PROJECT_PEER_PATHS, remoteRelayOneWayAdvice, remoteRelayReAddAdvice } from '../../shared/remote-relay-contract.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { isMissingRemoteRoute } from '../services/remote-relay-replies.mjs';
import { PROJECT_ERRORS, PROJECT_LIMITS, PROJECT_STATES, ProjectError } from '../services/project-service.mjs';
import { TOO_OLD } from '../services/project-remote.mjs';
import { createProjectRepository } from '../repositories/project-repository.mjs';
import { createProjectActivityGather } from '../services/project-activity.mjs';
import { createProjectReopenNotice } from '../services/project-reopen-notice.mjs';
import { createProjectPage, pageHistory } from '../services/project-page.mjs';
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
// Where the owner's Reopen takes a verified slice (the service's reopen rows).
const REOPEN_STATES = Object.freeze(['in_progress', 'implemented']);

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
  return { projects, totals: cleanTotals(body?.totals) };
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

  async function remoteProjects(relay) {
    const entry = { id: relay.id, name: toText(relay.name) || relay.id, url: toText(relay.url) || null };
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
      return { ...entry, reachable: true, ...cleanRemoteList(body) };
    } catch (error) {
      const code = toText(error?.code) || toText(error?.remoteBody?.code);
      if (isMissingRemoteRoute(error)) return { ...entry, reachable: true, error: TOO_OLD, projects: [], totals: null };
      const text = code === REMOTE_RELAY_ERROR_CODES.peerKeyRequired
        ? `it lists its projects only to a relay that signs in with the key it gave it, and this relay holds none it takes: ${remoteRelayReAddAdvice(entry.name)}.`
        : clip(error?.message || String(error), ERROR_MAX);
      return { ...entry, reachable: false, error: text, projects: [], totals: null };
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
    if (String(req.query?.scope || '') === 'self') return res.json({ relays: [self] });
    let paired = [];
    try {
      paired = remoteRelayClient && remoteRelayRegistry?.list ? ((await remoteRelayRegistry.list()) || []) : [];
    } catch {}
    const remote = await Promise.all(paired.map(remoteProjects));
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

  /**
   * The group a request names, of this relay, or null with the answer sent.
   * Attaching needs the group to exist; detaching does not, so a group
   * deleted since can still be taken off its projects.
   */
  function groupOf(req, res, groupId, relayId, { mustExist = true } = {}) {
    const self = parts.selfRelayId();
    const relay = toText(relayId);
    if (relay && relay !== self) {
      res.status(400).json({ ok: false, error: 'Only a group of this relay can be attached or detached here.', code: REMOTE_RELAY_ERROR_CODES.invalidInput });
      return null;
    }
    const id = toText(groupId);
    if (!id) {
      res.status(400).json({ ok: false, error: 'groupId is required.', code: REMOTE_RELAY_ERROR_CODES.invalidInput });
      return null;
    }
    if (mustExist && !conversationGroups?.getGroup?.(id)) {
      res.status(404).json({ ok: false, error: 'There is no such group on this relay.', code: REMOTE_RELAY_ERROR_CODES.notFound });
      return null;
    }
    return { relayId: self, groupId: id };
  }

  // POST /api/projects/:projectId/groups — attach a group of this relay.
  app.post('/api/projects/:projectId/groups', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      const group = groupOf(req, res, body.groupId, body.relayId);
      if (!group) return;
      res.json(parts.service().attachGroup({ kind: 'person' }, req.params.projectId, group));
    } catch (error) {
      sendError(res, error);
    }
  });

  // DELETE /api/projects/:projectId/groups/:groupId — detach it.
  app.delete('/api/projects/:projectId/groups/:groupId', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      const group = groupOf(req, res, req.params.groupId, req.query?.relayId, { mustExist: false });
      if (!group) return;
      res.json(parts.service().detachGroup({ kind: 'person' }, req.params.projectId, group));
    } catch (error) {
      sendError(res, error);
    }
  });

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

  // GET /api/projects/:projectId — the project's page.
  app.get('/api/projects/:projectId', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      res.json(await page.read(req.params.projectId, { ask: String(req.query?.paired || '') === '1' }));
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
  // The sessions that worked on a reopened slice are told (project-reopen-notice.mjs).
  const reopenNotice = createProjectReopenNotice({
    parts,
    registry: remoteRelayRegistry,
    client: remoteRelayClient,
    relayName: () => remoteRelayRegistry?.selfName?.() || '',
    logger,
  });

  // One check per slice at a time: a second click, or another tab, waits for it.
  const checking = new Map();

  // POST /api/projects/:projectId/slices/:sliceId/check-again — the owner's "Check again".
  app.post('/api/projects/:projectId/slices/:sliceId/check-again', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      const { project, milestones } = parts.service().readProject(req.params.projectId, { historyLimit: 0 });
      const wanted = toText(req.params.sliceId);
      const slice = milestones.flatMap((milestone) => milestone.slices).find((item) => item.id === wanted || item.key === wanted);
      if (!slice) {
        return res.status(404).json({ ok: false, error: 'There is no such slice in this project.', code: PROJECT_ERRORS.sliceNotFound });
      }
      const key = `${project.id}:${slice.id}`;
      let running = checking.get(key);
      if (!running) {
        running = (async () => parts.checkAgain({ kind: 'person' }, project.id, slice.id))();
        checking.set(key, running);
        running.then(() => {}, () => {}).finally(() => {
          if (checking.get(key) === running) checking.delete(key);
        });
      }
      res.json({ ok: true, ...(await running) });
    } catch (error) {
      sendError(res, error, 'check again');
    }
  });

  // POST /api/projects/:projectId/slices/:sliceId/reopen — the owner's "Reopen"
  // of a verified slice, by the service's own rule. The slice's version pins
  // the state read here; what still runs for the old verify on this relay
  // (its re-check job, its drift watch) ends with it.
  // The sessions that implemented it and booked it verified are told once it
  // is written: `told` lists them, this relay's as told or skipped, a paired
  // relay's as pending (the answer never waits on them; how they ended goes
  // to the log).
  app.post('/api/projects/:projectId/slices/:sliceId/reopen', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      const state = toText(body.state);
      if (!REOPEN_STATES.includes(state)) throw new ProjectError(PROJECT_ERRORS.invalid, 'state is in_progress or implemented', { field: 'state' });
      if (!Number.isSafeInteger(body.version)) throw new ProjectError(PROJECT_ERRORS.invalid, 'version is the slice\'s version as shown', { field: 'version' });
      const service = parts.service();
      const { project, milestones } = service.readProject(req.params.projectId, { historyLimit: 0 });
      const wanted = toText(req.params.sliceId);
      const slice = milestones.flatMap((milestone) => milestone.slices).find((item) => item.id === wanted || item.key === wanted);
      if (!slice) throw new ProjectError(PROJECT_ERRORS.sliceNotFound, 'There is no such slice in this project.');
      if (slice.state !== 'verified') {
        throw new ProjectError(PROJECT_ERRORS.notVerified, 'only a verified slice is reopened', { sliceId: slice.id, state: slice.state, version: slice.version });
      }
      const answer = service.setSliceState({ kind: 'person' }, project.id, slice.id, { state, note: body.note }, { version: body.version });
      try {
        parts.outbox?.()?.endRechecks(parts.selfRelayId(), project.id, slice.id);
      } catch (error) {
        logged('reopen', project.id, `rechecks not ended: ${outcomeOf(error)}`);
      }
      let told = [];
      try {
        const notice = reopenNotice.tell({ project, slice, answer, note: body.note });
        told = notice.told;
        notice.done.catch(() => {});
      } catch (error) {
        logged('reopen', project.id, `not told: ${outcomeOf(error)}`);
      }
      logged('reopen', project.id, 'ok');
      res.json({ ok: true, projectId: project.id, ...answer, told });
    } catch (error) {
      logged('reopen', req.params.projectId, outcomeOf(error));
      sendError(res, error, 'reopen');
    }
  });

  // POST /api/projects/:projectId/slices/:sliceId/move — the owner's "Move to
  // milestone…": the slice goes to another milestone of the project (after
  // `after`, else at its end), by the service's own rules. The slice's version
  // and the target milestone's pin what the dialog showed: a target parked or
  // reordered since is a conflict, and the page reads it again.
  app.post('/api/projects/:projectId/slices/:sliceId/move', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      const milestone = toText(body.milestone);
      if (!milestone) throw new ProjectError(PROJECT_ERRORS.invalid, 'milestone names the milestone it goes to', { field: 'milestone' });
      if (body.after != null && typeof body.after !== 'string') throw new ProjectError(PROJECT_ERRORS.invalid, 'after names a slice of that milestone', { field: 'after' });
      if (!Number.isSafeInteger(body.version)) throw new ProjectError(PROJECT_ERRORS.invalid, 'version is the slice\'s version as shown', { field: 'version' });
      if (!Number.isSafeInteger(body.milestoneVersion)) throw new ProjectError(PROJECT_ERRORS.invalid, 'milestoneVersion is the target milestone\'s version as shown', { field: 'milestoneVersion' });
      const after = toText(body.after) || null;
      const answer = parts.service().moveSlice({ kind: 'person' }, req.params.projectId, toText(req.params.sliceId), { milestone, after }, { version: body.version, milestoneVersion: body.milestoneVersion });
      logged('move slice', req.params.projectId, answer.unchanged ? 'unchanged' : 'ok');
      res.json({ ok: true, ...answer });
    } catch (error) {
      logged('move slice', req.params.projectId, outcomeOf(error));
      sendError(res, error, 'move slice');
    }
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
      const answer = await parts.move().cancelMove({ kind: 'person' }, req.params.projectId, { withdraw: body.withdraw === true, force: body.force === true });
      logged('move resolve', answer.projectId, answer.forced ? 'forced' : answer.state);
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

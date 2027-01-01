'use strict';

// relay_tool's project actions on a paired relay: the relay that keeps the
// project reads it, decides and writes (project-peer.mjs); this relay only
// asks its own agent rights for its own session and sends the call there
// with its key.
//
// A paired relay is in reach when the user opened it in the conversation
// (a mention, or its agent's prompt), or, without that, for the calling
// session's own project there (its project ref): that project only, never
// another one, its sessions or a new project. Everything else answers that
// the relay is locked, before anything is read there or created here. Then
// the pairing's permission (read for reads, prompt for update_slice and
// propose_rule, full for update_project), the rate limit, and the tracker of that relay
// (`remoteRelays.projects` in its identity). The rights a write needs are
// asked here, before it is sent; an agent's `verified` brings the commit
// check of this relay's checkout. A write goes once, with one write id, and
// once more with the same id when no answer came. A project that moved is
// followed once, for the project the call is for only, to the relay it
// names, past the same gates as the first call (paired, in reach, the
// pairing's permission for the agent's action, a tracker); the sessions
// here that name it, and the cards filed under it here, follow when that
// relay looked it up.
//
// A call that relay did not answer fails at once with PROJECT_HOME_OFFLINE
// (503: the relay's name and when it was last seen); a write that may have
// reached it says its outcome is unknown and gives its write id. One kind
// of write waits instead, in the outbox (project-outbox.mjs): an
// update_slice with a state change and its evidence or an appended note
// (`mayQueueSlice`), by ids, past the reach, the pairing's permission and
// the rate limit as any call. One that needs an agent right on the slice as
// this relay sees it (the home's answer, else the last read) does not wait,
// and a queued one carries no right: the home refuses what needs one when
// it lands. It answers status "queued" with
// what was queued. A queued write goes out again from here (replay), past
// the same gates at that time but the reach, which was judged when the
// session made the call; no card, no count. A write that carries a version
// goes only to a relay that checks it (`remoteRelays.projects` 3 or more). A
// queued state change with an appended note goes as two writes, the note
// after the state, to a relay below 9 (`sendRow`).
//
// Every read_project answered there refreshes this relay's copy of that
// project's standing rules (project-rules.mjs: delivered to sessions with
// their first prompt; read again past RULES_COPY_MAX_AGE_MS, 60 s).

import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_LOCAL_ALIAS,
  REMOTE_RELAY_PROJECT_OUTBOX_CODES,
  REMOTE_RELAY_PROJECT_PEER_PATHS,
  isRemoteRelayTrackerWriteAction,
  remoteRelayActionPermission,
  remoteRelayPermissionAllows,
} from '../../shared/remote-relay-contract.mjs';
import { failure, homePermissionRefusal, isRemoteRelayError, isTransientRemoteError, isMissingRemoteRoute, shortId } from './remote-relay-replies.mjs';
import { PROJECT_ERRORS, ProjectError, normalizeCommit, normalizeProjectKey, ownerOnlyMove } from './project-service.mjs';
import { settleOrigin } from './pending-link.mjs';
import { creatorLineageField, requestedProjectRef } from './session-project-ref.mjs';
import { compactRead, findSliceIn, logCode, neededRights, planProjectWrite, projectRefusal, readAction, refuseOwnerOnlyMove, refusePeerOwnerStep, sliceRead, withCommitCheck } from './project-peer.mjs';
import { RECHECK_ACTION, isSlowDown, mayQueueSlice, olderUpdatesText, outboxFailure, queuedNote, queuedSummary } from './project-outbox.mjs';
import { uncheckedUsageLinks, usageWarning } from './project-usage-links.mjs';
import { sliceTargetBranch } from './project-slice-target.mjs';
import { repoHintFor } from './project-repo-card.mjs';
import { withRefusalHint } from './project-commit-check.mjs';
import { createCallSnapshots } from './project-usage-snapshot.mjs';

const LOG_PREFIX = '[remote-relays]';
export const PROJECTS_CAPABILITY = 'remoteRelays.projects';
// The tracker level that checks a write's version and refuses another
// session's claim (PROJECT_CLAIMED).
export const PROJECTS_WITH_VERSIONS = 3;
// The tracker level that answers owner_page and owner_write: a paired
// relay's person can open this relay's projects and act on them.
export const PROJECTS_WITH_OWNER_PAGE = 4;
// The tracker level that takes a slice's own target branch (target_branch).
export const PROJECTS_WITH_SLICE_TARGET = 6;
// The tracker level that takes update_slice repo (external evidence) and its
// check under its own key, externalCheck. An older home would drop repo and
// book the commit as its own repository's: such a write is never sent there.
export const PROJECTS_WITH_EXTERNAL_EVIDENCE = 8;
// The tracker level that says a queued update_slice with a state change and
// an appended note is applied whole when it is replayed; below it the outbox
// sends the note as its own write once the state change landed (sendRow).
export const PROJECTS_WITH_NOTE_REPLAY = 9;
// The write id of that note: the row's own, with this after it.
const NOTE_WRITE_SUFFIX = ':note';
const PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{1,190}$/;
const SLICE_ID_RE = /^slc_[A-Za-z0-9_-]{1,190}$/;
const LIST_TIMEOUT_MS = 5000;
const LIST_CONCURRENCY = 4;
const TRACKER_CODES = new Set([...Object.values(PROJECT_ERRORS), REMOTE_RELAY_ERROR_CODES.invalidInput, REMOTE_RELAY_ERROR_CODES.noTurn]);
const PROJECT_CODES = new Set(Object.values(PROJECT_ERRORS));
// A home that answers these has not answered for the project.
const NOT_THERE = new Set([PROJECT_ERRORS.notFound, PROJECT_ERRORS.deleted, PROJECT_ERRORS.moved]);
export const TOO_OLD = 'unavailable (OAR too old)';
const PEER_PATHS = REMOTE_RELAY_PROJECT_PEER_PATHS;

function parseBody(row) {
  try {
    return JSON.parse(row.body_json) || {};
  } catch {
    return {};
  }
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function nonNegativeInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : 0;
}

// An answer decided before the call ends (a refusal, mostly).
class Reply extends Error {
  constructor(reply) {
    super('reply');
    this.reply = reply;
  }
}

function stop(status, code, message, extra = {}) {
  throw new Reply(failure(status, code, message, extra));
}

function remoteCode(error) {
  return text(error?.remoteBody?.code);
}

function sliceIdsOf(view) {
  return (Array.isArray(view?.milestones) ? view.milestones : []).flatMap((milestone) => (milestone.slices || []).map((slice) => slice.id));
}

// The slices an answer of the home showed: all of a project view's, the one
// next_slice named, none otherwise (null).
function answeredSliceIds(action, answer) {
  if (Array.isArray(answer?.milestones)) return sliceIdsOf(answer);
  if (action === 'next_slice' && text(answer?.slice?.id)) return [answer.slice.id];
  return null;
}

function keyOf(ref) {
  try {
    return normalizeProjectKey(text(ref));
  } catch {
    return '';
  }
}

/**
 * `relayAccess(conversationId, entry)`, `buildOrigin(ctx)` and
 * `mapRemoteError(error, relay, { action, args })` are the dispatcher's;
 * `askRights(call, needed, relay)`, `checkForVerify(args)` and
 * `refusalHint(check)` (a failed check's words, naming this relay's
 * checkout: added to the home's refusal here, never sent) the project
 * tool's; `projectRefs` the session refs (or null); `outbox` the tracker
 * outbox (or null); `callerGone(conversationId)` whether a session was
 * deleted here; `noteVerified(input)` hears of each `verified` the home
 * took with this relay's commit check (project-recheck.mjs).
 */
export function createProjectRemote({
  parts,
  registry,
  client,
  relayAccess = () => null,
  buildOrigin = async () => ({}),
  projectRefs = null,
  mapRemoteError,
  getCallerContext = async () => null,
  consumeRateLimit = () => null,
  auditWrite = () => {},
  askRights,
  checkForVerify = async () => null,
  refusalHint = () => '',
  ensureLine = async () => null,
  randomUUID,
  outbox = null,
  callerGone = () => false,
  noteVerified = () => {},
  noteClaimed = () => {},
  linkGate = async () => null,
  logger = console,
} = {}) {
  const snapshots = createCallSnapshots({ usage: () => parts?.usage?.(), db: () => parts?.database?.() });
  // A `verified` the home took with this relay's commit check: the re-check
  // of a pending one starts here. Never fails the call.
  function tookVerified(input) {
    try {
      noteVerified(input);
    } catch (error) {
      try {
        logger?.warn?.(`${LOG_PREFIX} recheck not noted conv=${shortId(input?.conversationId)}: ${logCode(error)}`);
      } catch {}
    }
  }

  // The last list each paired relay answered ({ projects, at }), shown while
  // it does not, through the same filter as a live answer.
  const lastLists = new Map();

  function ownRef(conversationId) {
    try {
      return projectRefs?.read?.(conversationId) || null;
    } catch {
      return null;
    }
  }

  function access(conversationId, entry) {
    try {
      return relayAccess(conversationId, entry) || null;
    } catch {
      return null;
    }
  }

  function lockedText(relay, own) {
    return `Relay "${relay.name}" is locked in this conversation${own ? ': without a mention this session reaches only its own project there' : ''}. Ask the user to mention @${relay.name} (or its name) in a message to allow work there.`;
  }

  function locked(relay, own = null) {
    stop(403, REMOTE_RELAY_ERROR_CODES.locked, lockedText(relay, own), { relay: relay.name });
  }

  function permit(relay, action) {
    if (remoteRelayPermissionAllows(relay.permission, action)) return;
    stop(403, REMOTE_RELAY_ERROR_CODES.forbidden,
      `Relay "${relay.name}" does not let agents ${action.replace(/_/g, ' ')} (permission "${relay.permission}"); ${action} needs "${remoteRelayActionPermission(action)}". The user can change this in Settings → Relays.`,
      { relay: relay.name, permission: relay.permission });
  }

  function request(ctx, method, path, { body, timeoutMs } = {}) {
    return client.request(ctx.relay, method, path, { ...(body !== undefined ? { body } : {}), hops: ctx.hops, ...(timeoutMs ? { timeoutMs } : {}) });
  }

  // Whether the relay keeps a tracker for paired relays, from its identity
  // read now (the stored copy keeps only the fields known when it was read);
  // its level goes on `ctx.trackerLevel`.
  async function hasTracker(ctx, timeoutMs) {
    let identity = null;
    try {
      identity = await request(ctx, 'GET', '/api/relay/identity', { timeoutMs });
    } catch (error) {
      if (!isMissingRemoteRoute(error)) throw error;
    }
    const level = Number(identity?.remoteRelays?.projects);
    ctx.trackerLevel = Number.isFinite(level) ? level : 0;
    return ctx.trackerLevel >= 1;
  }

  // A write that carries a version (the slice's, project's or milestone's
  // as the agent read it) to a relay that would drop it unseen: refused,
  // never sent unchecked.
  function versionsOf(args) {
    return args?.version !== undefined
      || (args?.slices?.move || []).some((item) => item?.version !== undefined)
      || (args?.milestones?.update || []).some((item) => item?.version !== undefined);
  }

  function needVersions(ctx, args) {
    if (!versionsOf(args) || ctx.trackerLevel >= PROJECTS_WITH_VERSIONS) return;
    stop(409, REMOTE_RELAY_ERROR_CODES.projectHomeOutdated,
      `Relay "${ctx.relay.name}" runs an older OAR that does not check the version a write carries (${PROJECTS_CAPABILITY} ${PROJECTS_WITH_VERSIONS}): nothing was sent or changed. Send it without version to write there unchecked.`,
      { relay: ctx.relay.name, capability: PROJECTS_CAPABILITY, note: 'Ask the user to update that relay.' });
  }

  // A slice's own target branch, to a relay that would drop it (and check
  // the commit on the project's branch): refused, never sent.
  function sliceTargetsOf(args) {
    return args?.target_branch !== undefined || (args?.slices?.add || []).some((item) => item?.target_branch !== undefined);
  }

  function needSliceTarget(ctx, args) {
    if (!sliceTargetsOf(args) || ctx.trackerLevel >= PROJECTS_WITH_SLICE_TARGET) return;
    stop(409, REMOTE_RELAY_ERROR_CODES.projectHomeOutdated,
      `Relay "${ctx.relay.name}" runs an older OAR that does not know a slice's own target branch (${PROJECTS_CAPABILITY} ${PROJECTS_WITH_SLICE_TARGET}): nothing was sent or changed. Send it without target_branch.`,
      { relay: ctx.relay.name, capability: PROJECTS_CAPABILITY, note: 'Ask the user to update that relay.' });
  }

  // Evidence from another repository (update_slice repo), to a relay that
  // would drop repo and take the commit as its own repository's: refused,
  // never sent.
  function externalsOf(action, args) {
    return action === 'update_slice' && args?.repo !== undefined;
  }

  function needExternal(ctx, action, args) {
    if (!externalsOf(action, args) || ctx.trackerLevel >= PROJECTS_WITH_EXTERNAL_EVIDENCE) return;
    stop(409, REMOTE_RELAY_ERROR_CODES.projectHomeOutdated,
      `Relay "${ctx.relay.name}" runs an older OAR that does not know evidence from another repository (repo; ${PROJECTS_CAPABILITY} ${PROJECTS_WITH_EXTERNAL_EVIDENCE}): nothing was sent or changed.`,
      { relay: ctx.relay.name, capability: PROJECTS_CAPABILITY, note: 'Ask the user to update that relay.' });
  }

  // The project's relay did not answer: PROJECT_HOME_OFFLINE (503), with its
  // name and when this relay last heard it. `writeId`: a write that may have
  // reached it, its outcome unknown (the same write id is not sent again).
  async function homeOffline(ctx, error, { write = false, writeId = null } = {}) {
    const relay = ctx.askedRelay || ctx.relay;
    let lastSeenAt = text(relay.lastSeenAt) || null;
    if (!lastSeenAt) {
      try {
        const entry = ((await registry.list()) || []).find((item) => text(item?.relayId) === text(relay.relayId));
        lastSeenAt = text(entry?.lastSeenAt) || null;
      } catch {}
    }
    const seen = lastSeenAt ? `last seen ${lastSeenAt}` : 'not seen yet';
    const said = writeId
      ? `Relay "${relay.name}", the project's home, did not answer after the write was sent (${seen}): its outcome is unknown. Read the project there before you write again; nothing waits in a queue.`
      : `Relay "${relay.name}", the project's home, is offline (${seen}). Nothing was ${write ? 'sent or changed' : 'read'}, and nothing waits in a queue: try again when it is back.`;
    // relayCode keeps the code an offline home answered before (503 stays).
    return failure(503, REMOTE_RELAY_ERROR_CODES.projectHomeOffline, said, {
      relay: relay.name,
      relayCode: REMOTE_RELAY_ERROR_CODES.offline,
      details: {
        homeRelayId: text(relay.relayId) || null,
        lastSeenAt,
        ...(writeId ? { outcome: 'unknown', writeId } : {}),
        ...(text(error?.detail) ? { detail: text(error.detail).slice(0, 60) } : {}),
      },
    });
  }

  async function needTracker(ctx, nothing) {
    if (await hasTracker(ctx)) return;
    stop(409, REMOTE_RELAY_ERROR_CODES.unsupported,
      `Relay "${ctx.relay.name}" runs an older OAR without the project tracker for paired relays (${PROJECTS_CAPABILITY}): ${nothing}.`,
      { relay: ctx.relay.name, capability: PROJECTS_CAPABILITY, note: 'Ask the user to update that relay.' });
  }

  // A write's session line: asked of its creating relay first when it has
  // none (project-lineage.mjs); `ctx.lineNote` says why it is still unknown.
  async function lineFor(ctx, conversationId) {
    let line = null;
    try {
      line = await ensureLine(conversationId);
    } catch {
      line = null;
    }
    if (line && line.known === false && text(line.note)) ctx.lineNote = text(line.note);
  }

  async function startCtx(call, relay, { write = false } = {}) {
    const caller = { conversationId: call.conversationId, ...((await getCallerContext(call.conversationId, call.req)) || {}) };
    const hops = nonNegativeInt(caller.hops) + 1;
    const ctx = { relay, caller, hops, conversationId: call.conversationId, signal: call.signal };
    if (write) await lineFor(ctx, call.conversationId);
    ctx.origin = { ...(await buildOrigin(ctx)), ...creatorLineageField(projectRefs, call.conversationId) };
    return ctx;
  }

  // Each call that names a project carries this relay's usage of it
  // (project-usage-snapshot.mjs).
  function post(ctx, action, body) {
    // Not the settle of an inherited link (`stay`): it only asks.
    const snapshot = isPlainObject(body?.args) && !ctx.stay ? snapshots.fieldFor(ctx.relay.relayId, body.args.project) : {};
    return request(ctx, 'POST', PEER_PATHS[action], { body: { ...body, ...snapshot, origin: ctx.origin } });
  }

  // Every read_project the home answers renews this relay's copy of the
  // project's standing rules (project-rules.mjs).
  function heard(ctx, action, answer) {
    if (isPlainObject(answer?.project)) snapshots.learn(ctx.relay.relayId, answer.project);
    if (action === 'read_project' && isPlainObject(answer?.project)) {
      try {
        parts?.rules?.()?.remember(ctx.relay.relayId, text(answer.project.id), answer.project.rules);
      } catch {}
    }
    return answer;
  }

  /**
   * The standing rules of a session's project on the paired relay
   * `homeRelayId`, read in the background for a prompt (project-rules.mjs):
   * `{ rules }`, `{ refused: true }` when that relay refused (not paired,
   * no read permission, its switch off, no such project), or null when it
   * did not answer.
   */
  async function readRules(homeRelayId, projectId) {
    const entry = ((await registry?.list?.()) || []).find((item) => text(item?.relayId) === text(homeRelayId) && !item.identityHold);
    if (!entry || !remoteRelayPermissionAllows(entry.permission, 'read_project')) return { refused: true };
    try {
      const view = await client.request(entry, 'POST', PEER_PATHS.read_project, { body: { args: { project: projectId } }, hops: 1 });
      return typeof view?.project?.rules === 'string' ? { rules: view.project.rules } : null;
    } catch (error) {
      return isTransientRemoteError(error) ? null : { refused: true };
    }
  }

  // propose_rule on the project's relay: sent once (it changes nothing
  // there until the owner decides), never queued.
  async function propose(ctx, args, scope) {
    const project = scope.own ? await ownProject(ctx, scope.own, args.project, 'propose_rule') : args.project;
    const body = await onHome(ctx, 'propose_rule', { args: { project, text: args.text } }, { callId: idOf(project) });
    const { ok: _ok, relay: _relay, ...rest } = isPlainObject(body) ? body : {};
    return { ok: true, relay: ctx.relay.name, ...rest };
  }

  // A project the home says moved, followed only for the project the call is
  // for (`callId`, or the session's own project there) and only past the same
  // gates as the first call, for the action the agent asked (`action`): the
  // pairing, the reach (the own project carries over, nothing else), the
  // pairing's permission and the tracker there. Throws the move itself, or
  // the refusal, with nothing sent to the new relay. A replay (`replay`)
  // skips the reach: it was judged when the session made the call.
  async function movedTo(ctx, error, action, callId, replay = false) {
    const details = isPlainObject(error?.remoteBody?.details) ? error.remoteBody.details : {};
    const homeRelayId = text(details.homeRelayId);
    const projectId = text(details.projectId);
    if (!homeRelayId || !PROJECT_ID_RE.test(projectId) || homeRelayId === ctx.relay.relayId) throw error;
    const own = ownRef(ctx.conversationId);
    // The own project, also when its ref already went to the new home (only
    // a move the new home confirmed repoints it, as during write()'s drain).
    const ownThere = !!own && own.projectId === projectId && (own.homeRelayId === ctx.relay.relayId || own.homeRelayId === homeRelayId);
    if (callId ? projectId !== callId : !ownThere) throw error;
    const entries = (await registry.list()) || [];
    const next = entries.find((entry) => text(entry?.relayId) === homeRelayId) || null;
    if (!next || next.identityHold) {
      stop(409, REMOTE_RELAY_ERROR_CODES.projectHomeUnpaired,
        `The project moved to a relay that is not paired with this one. Nothing was sent there${isRemoteRelayTrackerWriteAction(action) ? ' or changed' : ''}.`,
        { relay: ctx.relay.name, details: { homeRelayId, projectId } });
    }
    if (!replay && !ownThere && !access(ctx.conversationId, next)) locked(next);
    permit(next, action);
    await needTracker({ ...ctx, relay: next }, isRemoteRelayTrackerWriteAction(action) ? 'nothing was changed' : 'nothing was read');
    return { next, projectId };
  }

  // A project id the call names itself; a key names none yet.
  function idOf(ref) {
    const wanted = text(ref);
    return PROJECT_ID_RE.test(wanted) ? wanted : null;
  }

  // A home's refusal that came after it looked the project up: a project
  // code, but not one for a project that is not there or a call it could not
  // read.
  function lookedUp(code) {
    return !!code && PROJECT_CODES.has(code) && code !== PROJECT_ERRORS.invalid && !NOT_THERE.has(code);
  }

  /**
   * One call on the project's relay, following a move once (see movedTo:
   * `outer` is the agent's action, `callId` the project's id when known).
   * `retry`: once more with the same body when no answer came (a write's
   * write id makes that safe). A write sent without an answer marks
   * `ctx.unsure`: it may have reached the home.
   */
  async function onHome(ctx, action, body, { retry = false, outer = action, callId = null, replay = false } = {}) {
    const once = async () => {
      try {
        return heard(ctx, action, await post(ctx, action, body));
      } catch (error) {
        if (isRemoteRelayTrackerWriteAction(action) && outboxFailure(error) === 'unsure') ctx.unsure = true;
        throw error;
      }
    };
    const send = async () => {
      try {
        return await once();
      } catch (error) {
        if (!retry || !isTransientRemoteError(error)) throw error;
        return once();
      }
    };
    try {
      return await send();
    } catch (error) {
      if (remoteCode(error) !== PROJECT_ERRORS.moved || ctx.stay) throw error;
      const moved = await movedTo(ctx, error, outer, callId, replay);
      const oldRelay = ctx.relay;
      const oldHome = oldRelay.relayId;
      ctx.relay = moved.next;
      // By id on the new home: a key there may name another project.
      if (isPlainObject(body?.args) && 'project' in body.args) {
        body = { ...body, args: { ...body.args, project: moved.projectId } };
      }
      // The sessions here follow once the new home looked the project up;
      // a ref stored unchecked stays so unless that answer showed its slice
      // (as markVerified reads an answer). The project's waiting updates and
      // the cards filed under it here follow at the same moment, so a new
      // update finds them on the new home and the cards are read there.
      const repoint = (answer) => {
        try {
          outbox?.retarget(oldHome, moved.projectId, moved.next.relayId);
        } catch {}
        try {
          parts?.filings?.()?.repoint?.({ oldHome, projectId: moved.projectId, newHome: moved.next.relayId });
        } catch {}
        try {
          projectRefs?.repoint?.({
            oldHome,
            projectId: moved.projectId,
            newHome: moved.next.relayId,
            answered: !!answer,
            sliceIds: answeredSliceIds(action, answer),
          });
        } catch {}
      };
      try {
        const answer = await send();
        repoint(answer || {});
        return answer;
      } catch (again) {
        if (lookedUp(remoteCode(again))) {
          repoint(null);
        } else {
          // Until the new home confirmed the project, the old one stays its
          // home here: a new update waits there, behind the waiting ones.
          ctx.relay = oldRelay;
          ctx.askedRelay = moved.next;
        }
        throw again;
      }
    }
  }

  // A refusal from the project's relay as the agent reads it: the tracker's
  // own words for the tracker's codes, else the dispatcher's.
  // `lineNote`: why this relay could not send the session's line, added to
  // the home's refusal for want of it.
  function refusalOf(error, relay, action, args, lineNote = '') {
    const body = isPlainObject(error?.remoteBody) ? error.remoteBody : null;
    const code = text(body?.code);
    if (code && TRACKER_CODES.has(code)) {
      const status = Number(error.status) || 400;
      const said = text(body.error) || text(error.message);
      const message = code === PROJECT_ERRORS.lineageUnknown && text(lineNote) ? `${said} This relay could not send the session's line: ${text(lineNote)}.` : said;
      return failure(status >= 400 && status < 600 ? status : 400, code, message, {
        relay: relay.name,
        ...(isPlainObject(body.details) ? { details: body.details } : {}),
      });
    }
    return homePermissionRefusal(error, relay, action) || mapRemoteError(error, relay, { action, args });
  }

  // Without a mention the session's own project only: by its id, or by its
  // key as its relay answers it (one read). Returns the project's id.
  async function ownProject(ctx, own, ref, outer) {
    const wanted = text(ref);
    if (wanted.toLowerCase() === own.projectId.toLowerCase()) return own.projectId;
    const key = keyOf(wanted);
    if (!key || PROJECT_ID_RE.test(wanted)) locked(ctx.relay, own);
    const view = await onHome(ctx, 'read_project', { args: { project: own.projectId } }, { outer, callId: own.projectId });
    if (text(view?.project?.key) !== key) locked(ctx.relay, own);
    return own.projectId;
  }

  // The reach rule: { open } for a relay opened here, { own } for the
  // session's own project there; locked otherwise. Under { own }, `project`
  // must be the own project's id or a key (ownProject reads which project it
  // names); another id is locked before anything is sent.
  function reach(call, relay, { create = false, project } = {}) {
    if (access(call.conversationId, relay)) return { open: true, own: null };
    const own = ownRef(call.conversationId);
    if (!own || own.homeRelayId !== text(relay.relayId) || create) locked(relay, own && own.homeRelayId === text(relay.relayId) ? own : null);
    const wanted = text(project);
    if (project !== undefined && wanted.toLowerCase() !== own.projectId.toLowerCase() && (!keyOf(wanted) || PROJECT_ID_RE.test(wanted))) locked(relay, own);
    return { open: false, own };
  }

  function rateLimited(call, write, relay) {
    const retryAfterSeconds = consumeRateLimit(call.conversationId, write);
    if (retryAfterSeconds === null || retryAfterSeconds === undefined) return;
    stop(429, REMOTE_RELAY_ERROR_CODES.rateLimited,
      `Too many remote relay calls from this conversation (at most ${REMOTE_RELAY_LIMITS.callsPerMinute} a minute, ${REMOTE_RELAY_LIMITS.writesPerMinute} of them writes). Try again in ${retryAfterSeconds} s.`,
      { relay: relay.name, retryAfterSeconds });
  }

  // The home answered for the project and showed these slices of it (none
  // for a list row): a ref stored unchecked whose slice is among them, or
  // that names none, is checked.
  function markVerified(ctx, projectId, sliceIds) {
    try {
      projectRefs?.markVerified?.(ctx.conversationId, { homeRelayId: ctx.relay.relayId, projectId, sliceIds });
    } catch {}
  }

  async function read(ctx, action, args, scope) {
    const list = action === 'list_projects';
    const project = scope.own && !list ? await ownProject(ctx, scope.own, args.project, action) : args.project;
    const body = await onHome(ctx, action, { args: list ? {} : { ...args, project } }, { callId: list ? null : idOf(project) });
    const { ok: _ok, relay: _relay, ...rest } = isPlainObject(body) ? body : {};
    if (list) {
      const own = ownRef(ctx.conversationId);
      const projects = Array.isArray(rest.projects) ? rest.projects : [];
      if (own && projects.some((row) => row?.id === own.projectId)) markVerified(ctx, own.projectId, null);
      if (scope.own) {
        const { totals: _totals, ...kept } = rest;
        return { ok: true, relay: ctx.relay.name, ...kept, projects: projects.filter((row) => row?.id === scope.own.projectId) };
      }
    }
    if (action === 'read_project' && isPlainObject(rest.project) && args.slice) return sliceAnswer(ctx, args, rest);
    if (action === 'read_project' && isPlainObject(rest.project)) {
      markVerified(ctx, rest.project.id, sliceIdsOf(rest));
      if (rest.view === 'compact') return { ok: true, relay: ctx.relay.name, ...withOwnUsage(ctx, withPending(ctx, rest)) };
      outbox?.remember(ctx.relay.relayId, rest);
      // An older home knows no compact view: it answers in full, and this
      // relay makes the compact one of it.
      if (args.view === 'compact') {
        const ignored = (Array.isArray(rest.ignored) ? rest.ignored : []).filter((name) => name !== 'view' && name !== 'states');
        return { ok: true, relay: ctx.relay.name, ...withOwnUsage(ctx, compactRead(withPending(ctx, rest), { states: args.states })), ...(ignored.length ? { ignored } : {}) };
      }
      return { ok: true, relay: ctx.relay.name, ...withOwnUsage(ctx, withPending(ctx, rest)) };
    }
    if (action === 'next_slice' && PROJECT_ID_RE.test(text(rest.projectId))) markVerified(ctx, rest.projectId, answeredSliceIds(action, rest));
    return { ok: true, relay: ctx.relay.name, ...rest };
  }

  // read_project with slice. An older home ignores slice and answers the
  // whole project: this relay picks the slice out of it, or says it could not.
  function sliceAnswer(ctx, args, rest) {
    let answer = rest;
    if (rest.view !== 'slice') {
      if (!Array.isArray(rest.milestones)) {
        stop(409, REMOTE_RELAY_ERROR_CODES.unsupported,
          `the home relay "${ctx.relay.name}" is older and does not read one slice, and its answer held no slices to pick it from; read the project with milestone or view "compact" instead.`,
          { relay: ctx.relay.name, slice: text(args.slice) });
      }
      outbox?.remember(ctx.relay.relayId, rest);
      answer = sliceRead(rest, args.slice);
    }
    const sliceId = answer.slice?.id;
    markVerified(ctx, answer.project.id, sliceId ? [sliceId] : []);
    const pendingWrites = (outbox?.pending(ctx.relay.relayId, answer.project.id) || []).filter((row) => row.sliceId === sliceId);
    const ignored = (Array.isArray(rest.ignored) ? rest.ignored : []).filter((name) => name !== 'slice');
    return {
      ok: true,
      relay: ctx.relay.name,
      ...answer,
      ...(pendingWrites.length ? { slice: { ...answer.slice, updatePending: true }, pendingWrites } : {}),
      ...(ignored.length ? { ignored } : {}),
    };
  }

  // read_project lists this relay's updates still waiting for the project,
  // and marks their slices.
  function withPending(ctx, view) {
    const pendingWrites = outbox?.pending(ctx.relay.relayId, view.project.id) || [];
    if (!pendingWrites.length) return view;
    const sliceIds = new Set(pendingWrites.map((row) => row.sliceId).filter(Boolean));
    const milestones = (Array.isArray(view.milestones) ? view.milestones : []).map((milestone) => ({
      ...milestone,
      slices: (Array.isArray(milestone.slices) ? milestone.slices : []).map((slice) => (sliceIds.has(slice?.id) ? { ...slice, updatePending: true } : slice)),
    }));
    return { ...view, milestones, pendingWrites };
  }

  // read_project of a paired relay's project also lists this relay's own
  // usage_unattributed warning: the usage it booked under links toward that
  // relay it has not checked yet (the home sees only what it is sent).
  function withOwnUsage(ctx, view) {
    let warning = null;
    try {
      warning = usageWarning(uncheckedUsageLinks(parts?.database?.(), { homeRelayId: ctx.relay.relayId }));
    } catch {
      warning = null;
    }
    if (!warning) return view;
    // The compact view counts its warnings by kind.
    if (isPlainObject(view.warnings)) {
      const kinds = { ...(isPlainObject(view.warnings.kinds) ? view.warnings.kinds : {}) };
      kinds[warning.kind] = (Number(kinds[warning.kind]) || 0) + 1;
      return { ...view, warnings: { ...view.warnings, count: (Number(view.warnings.count) || 0) + 1, kinds } };
    }
    return { ...view, warnings: [...(Array.isArray(view.warnings) ? view.warnings : []), warning] };
  }

  // ─── The outbox ────────────────────────────────────────────────────────────

  // A queued update_slice's answer, once its row is stored; null when it is
  // not. The row keeps the home it was made for and the calling session.
  function enqueue(call, ctx, { projectId, writeId, body, unsure }) {
    try {
      outbox.enqueue({
        home: ctx.relay.relayId,
        projectId,
        writeId,
        action: 'update_slice',
        body,
        maybeSent: unsure,
        conversationId: call.conversationId,
        lineageRoot: text(ctx.origin?.lineage?.[0]?.conversationId) || null,
      });
    } catch (error) {
      try {
        logger?.warn?.(`${LOG_PREFIX} outbox update_slice not queued conv=${shortId(call.conversationId)}: ${logCode(error)}`);
      } catch {}
      return null;
    }
    return {
      ok: true,
      relay: ctx.relay.name,
      status: 'queued',
      applied: unsure ? null : false,
      ...(unsure ? { outcome: 'unknown' } : {}),
      writeId,
      queued: queuedSummary({ projectId, sliceId: body.sliceId, sliceKey: body.sliceKey, args: body.args }),
      note: queuedNote(ctx.relay.name, { unsure }),
    };
  }

  /**
   * An update_slice that never left this relay, queued by ids: those of
   * `view` (the project as read now), else ids as given or keys the
   * session's own project resolves (the last read of it). A `verified`
   * needs the project's repo, from that read or the last one; its commit
   * check is made now. Null when it may not wait (it then answers as it
   * would without the outbox): also when it needs an agent right on the
   * slice as seen here. External evidence (repo) never waits unsent: the
   * home's level is not known, and no check of the project's repository
   * may stand for it.
   */
  async function queueUnsent(call, ctx, action, args, { view = null } = {}) {
    if (!outbox?.available() || !mayQueueSlice(action, args) || externalsOf(action, args)) return null;
    const home = text(ctx.relay?.relayId);
    if (!home) return null;
    let ids = null;
    if (view) {
      try {
        const slice = findSliceIn(view, args.slice);
        ids = { projectId: view.project.id, sliceId: slice.id, sliceKey: slice.key, targetBranch: sliceTargetBranch(slice) || null };
      } catch {
        // A slice the view does not show waits by the ids the call gave (the
        // home judges them); a key needs the view.
        if (!SLICE_ID_RE.test(text(args.slice))) return null;
        ids = { projectId: view.project.id, sliceId: text(args.slice), sliceKey: null, targetBranch: null };
      }
    } else {
      ids = outbox.resolveIds(home, ownRef(call.conversationId), args);
    }
    if (!ids) return null;
    const seen = view || outbox.knownView(home, ids.projectId, ids.sliceId);
    // Refused now, as the home would refuse it when it lands: the commit
    // first, then a move the owner alone makes (the home's order).
    if (args.commit !== undefined) normalizeCommit(args.commit);
    if (!ownerOnlyMayWait(seen, ids.sliceId, args)) return null;
    if (needsRightAsSeen(call, ctx, action, { ...args, slice: ids.sliceId }, seen)) return null;
    let commitCheck = null;
    let repo = null;
    if (args.state === 'verified') {
      const known = view ? { repo: view.project.repo || null } : outbox.knownRepo(home, ids.projectId);
      if (!known) return null;
      repo = known.repo;
      if (repo && text(args.commit)) {
        commitCheck = await checkForVerify({ conversationId: call.conversationId, repo, targetBranch: ids.targetBranch, commit: args.commit, signal: call.signal });
      }
    }
    const { relay: _relay, ...rest } = args;
    return enqueue(call, ctx, {
      projectId: ids.projectId,
      writeId: text(randomUUID()),
      body: {
        args: { ...rest, project: ids.projectId, slice: ids.sliceId },
        rights: [],
        ...(commitCheck ? { commitCheck, repo, hint: refusalHint(commitCheck), ...(ids.targetBranch ? { targetBranch: ids.targetBranch } : {}) } : {}),
        sliceId: ids.sliceId,
        sliceKey: ids.sliceKey,
      },
      unsure: false,
    });
  }

  // The owner-only rule on the slice as `seen` here, after the commit, as
  // the home judges it: such a move is refused (its details as the home's);
  // with a version other than the one seen (the home answers a conflict
  // first) it is not judged here and does not wait (false). A slice `seen`
  // does not show waits by its ids (the home judges it).
  function ownerOnlyMayWait(seen, sliceId, args) {
    if (!seen || !args.state) return true;
    let slice = null;
    try {
      slice = findSliceIn(seen, sliceId);
    } catch {
      return true;
    }
    if (!ownerOnlyMove(slice.state, args.state)) return true;
    if (args.version != null && Number(args.version) !== slice.version) return false;
    refuseOwnerOnlyMove(slice, args.state);
    return true;
  }

  // Whether the update needs an agent right on the project as `seen` here
  // (the home's answer, or the last read of the slice; none: not known). No
  // card asks for a queued update and it carries no right, so such a one
  // never waits. What is seen may be old: the home judges the update again
  // when it lands, and refuses one that needs a right by then.
  function needsRightAsSeen(call, ctx, action, args, seen) {
    if (!seen) return false;
    const { relay: _relay, ...sent } = args;
    try {
      return neededRights(planOn(call, ctx, action, sent, seen)).length > 0;
    } catch {
      // Not planned on what is seen (a slice it does not show, a state that
      // moved on): no right is known to be needed.
      return false;
    }
  }

  // The write itself got no answer: it waits under the write id it went out
  // with (the home applies an id once), marked when it may have reached the
  // home. One that needs a right never waits: the home is asked for none on
  // replay.
  function queueSent(call, ctx, action, args, payload, { view, plan, needed }) {
    if (!outbox?.available() || !view || needed.length || !mayQueueSlice(action, args)) return null;
    let slice = null;
    try {
      slice = findSliceIn(view, plan.sliceId);
    } catch {
      return null;
    }
    // A move the owner alone makes never waits: refused as the home refuses
    // it (its commit was judged before it went out).
    if (!ownerOnlyMayWait(view, slice.id, args)) return null;
    return enqueue(call, ctx, {
      projectId: view.project.id,
      writeId: payload.writeId,
      body: {
        args: payload.args,
        rights: [],
        ...(payload.commitCheck ? { commitCheck: payload.commitCheck, repo: plan.verify?.repo || null, hint: refusalHint(payload.commitCheck), ...(plan.verify?.targetBranch ? { targetBranch: plan.verify.targetBranch } : {}) } : {}),
        // A write with repo may not wait today (mayQueueSlice); should it,
        // its check waits under its own key, with no repo, and never becomes
        // the project's commit check on replay.
        ...(payload.externalCheck ? { externalCheck: payload.externalCheck } : {}),
        sliceId: slice.id,
        sliceKey: slice.key,
      },
      unsure: !!ctx.unsure,
    });
  }

  // The write's plan on `view`; throws the refusal (a project that is
  // moving takes nothing now: PROJECT_MOVING).
  function planOn(call, ctx, action, sent, view) {
    // The home names the caller by its line's first session when it sent one.
    const conversationId = text(ctx.origin?.lineage?.[0]?.conversationId) || call.conversationId;
    return planProjectWrite(action, sent, view, { caller: { conversationId } });
  }

  async function write(call, ctx, action, args, scope) {
    const { relay: _relay, ...sent } = args;
    let view = null;
    if (action === 'update_project' && args.create) {
      // A key in use there asks no right; the new project gets its key there.
      const key = keyOf(args.project);
      let taken = true;
      try {
        await post(ctx, 'read_project', { args: { project: key || text(args.project) } });
      } catch (error) {
        if (!NOT_THERE.has(remoteCode(error))) {
          if (remoteCode(error) !== PROJECT_ERRORS.draft) throw error;
        } else {
          taken = false;
        }
      }
      if (taken) throw new ProjectError(PROJECT_ERRORS.keyTaken, `a project with the key "${key}" exists`, { key });
    } else {
      const readView = async (project) => {
        view = await onHome(ctx, 'read_project', { args: { project } }, { outer: action, callId: idOf(project) });
        outbox?.remember(ctx.relay.relayId, view);
        sent.project = view.project.id;
      };
      await readView(scope.own ? await ownProject(ctx, scope.own, args.project, action) : args.project);
      // A new update never overtakes the project's queue: the queue runs
      // first, and the update is planned on the project as it is after it
      // (read again: the rights, the commit check and the card follow that).
      // A move during the drain hands the rest to the new home: one round more.
      for (let round = 0; round < 2 && outbox?.waiting(ctx.relay.relayId, view.project.id); round += 1) {
        // eslint-disable-next-line no-await-in-loop -- the queue runs before the update
        if (!(await outbox.drain(ctx.relay.relayId, view.project.id))) break;
        // eslint-disable-next-line no-await-in-loop -- the read follows the drain
        await readView(view.project.id);
      }
      // Not drained: the view is older than the queue, so nothing is judged
      // on it. An update that may wait goes behind the queue (the home judges
      // it when it applies); any other is refused until the queue is out.
      if (outbox?.waiting(ctx.relay.relayId, view.project.id)) {
        const queued = await queueUnsent(call, ctx, action, args, { view });
        if (queued) return queued;
        stop(503, REMOTE_RELAY_ERROR_CODES.offline, olderUpdatesText(ctx.relay.name), { relay: ctx.relay.name });
      }
    }
    const plan = planOn(call, ctx, action, sent, view);
    // The home refuses it too; refused here, no card asks and nothing is sent.
    refusePeerOwnerStep(plan);
    const needed = neededRights(plan);
    const granted = await askRights(call, needed, { name: ctx.relay.name, local: false });
    const check = plan.verify
      ? await checkForVerify({ conversationId: call.conversationId, repo: plan.verify.repo, targetBranch: plan.verify.targetBranch, commit: plan.verify.commit, signal: call.signal })
      : null;
    // A check of another repository (external evidence) goes under its own
    // key: never commitCheck, never the project's verified or merged check.
    const commitCheck = plan.verify?.external ? null : check;
    const externalCheck = plan.verify?.external ? check : null;
    // A backfill's merged commits, checked here in one batch as this relay checks its other bookings.
    const backfillChecks = plan.backfill?.length ? [] : null;
    if (backfillChecks) {
      await Promise.all(plan.backfill.map(async (job) => {
        backfillChecks[job.index] = await checkForVerify({ conversationId: call.conversationId, repo: job.repo, targetBranch: job.targetBranch, commit: job.commit, signal: call.signal });
      }));
    }
    const payload = {
      args: sent,
      writeId: text(randomUUID()),
      projectRightsAllowed: granted,
      ...(commitCheck ? { commitCheck } : {}),
      ...(externalCheck ? { externalCheck } : {}),
      ...(backfillChecks ? { backfillChecks: Array.from(backfillChecks, (item) => item || null) } : {}),
    };
    // An older home knows no slices.move, no milestones.update, no
    // repository proposal, no merged mark and no update_slice depends_on: it drops them unseen and runs the rest, or, with
    // nothing else to do, refuses the call as empty.
    const moves = plan.steps.filter((step) => step.step === 'move_slice').length;
    const updates = plan.steps.filter((step) => step.step === 'update_milestone').length;
    const appends = plan.steps.some((step) => step.step === 'append_note');
    const proposes = plan.steps.some((step) => step.step === 'propose_repo');
    const marks = plan.steps.some((step) => step.step === 'merged');
    const targets = plan.steps.some((step) => step.step === 'target_branch');
    const deps = plan.steps.some((step) => step.step === 'depends_on');
    const backfills = plan.steps.some((step) => step.step === 'backfill');
    // External evidence: a home that knows it says so on the step (an older one books the commit as its own repo's).
    const externals = !!text(sent?.repo) && plan.steps.some((step) => step.step === 'state' || step.step === 'merged');
    const olderHome = (done, missing) => {
      const created = done.some((step) => step?.step === 'create');
      const what = missing.join(' and ');
      stop(409, REMOTE_RELAY_ERROR_CODES.unsupported,
        `the home relay is older: ${what} ${missing.length > 1 ? 'were' : 'was'} not applied on "${ctx.relay.name}"${created ? '; the project was created there without it' : ''}. The other changes in details.done were made there.`,
        {
          relay: ctx.relay.name,
          details: { done },
          note: `${created ? 'The project exists now: do not create it again. ' : ''}Ask the user to update that relay${proposes ? ', or to set the repository in the project\'s settings there' : ''}.`,
        });
    };
    const missingOf = (done) => {
      const list = Array.isArray(done) ? done : [];
      return [
        ...(list.filter((step) => step?.step === 'move_slice').length < moves ? ['slices.move'] : []),
        ...(list.filter((step) => step?.step === 'update_milestone').length < updates ? ['milestones.update'] : []),
        ...(appends && !list.some((step) => step?.step === 'append_note') ? ['append_note'] : []),
        ...(proposes && !list.some((step) => step?.step === 'propose_repo') ? ['the repository proposal'] : []),
        ...(marks && !list.some((step) => step?.step === 'merged') ? ['the merged mark'] : []),
        ...(targets && !list.some((step) => step?.step === 'target_branch') ? ['target_branch'] : []),
        ...(deps && !list.some((step) => step?.step === 'depends_on') ? ['depends_on'] : []),
        ...(backfills && !list.some((step) => step?.step === 'backfill') ? ['the backfill'] : []),
        ...(externals && !list.some((step) => step?.external || step?.unchanged) ? ['the external evidence (repo)'] : []),
      ];
    };
    ctx.writing = true;
    let body;
    try {
      body = await onHome(ctx, action, payload, { retry: true, callId: view?.project?.id || null });
    } catch (error) {
      // The home refused this relay's failed check: its refusal names the
      // checkout the check read here, for the calling agent only.
      if (check && isRemoteRelayError(error) && isPlainObject(error.remoteBody) && text(error.remoteBody.code) === PROJECT_ERRORS.commitCheckFailed) {
        const hint = refusalHint(check);
        if (hint) error.remoteBody = { ...error.remoteBody, error: withRefusalHint(text(error.remoteBody.error) || text(error.message), hint) };
      }
      if ((moves || updates || appends || proposes || marks || targets || deps || backfills) && remoteCode(error) === REMOTE_RELAY_ERROR_CODES.invalidInput && /needs something to do/.test(text(error?.remoteBody?.error))) olderHome([], missingOf([]));
      // No answer: an update that may wait is queued under its write id;
      // any other that may have reached the home is told so, with its write
      // id, and does not wait.
      const failed = outboxFailure(error);
      if (failed === 'unsent' || failed === 'unsure') {
        const queued = queueSent(call, ctx, action, args, payload, { view, plan, needed });
        if (queued) return queued;
        throw new Reply(await homeOffline(ctx, error, { write: true, writeId: ctx.unsure ? payload.writeId : null }));
      }
      throw error;
    }
    const { ok: _ok, relay: _home, ...rest } = isPlainObject(body) ? body : {};
    if (view) markVerified(ctx, view.project.id, sliceIdsOf(view));
    // Each move the home did run is one step in `done`, and so is a proposal.
    const missing = missingOf(rest.done);
    if (missing.length) olderHome(Array.isArray(rest.done) ? rest.done : [], missing);
    if (commitCheck) {
      tookVerified({ home: ctx.relay.relayId, projectId: text(rest.projectId) || view.project.id, sliceId: plan.sliceId, commitCheck, repo: plan.verify.repo, targetBranch: plan.verify.targetBranch, conversationId: call.conversationId, answer: rest });
    }
    // The check is this relay's own: shown also when the home is older.
    const answer = withCommitCheck({ ok: true, relay: ctx.relay.name, ...rest }, rest.done, commitCheck);
    // A new project without a proposed repository: the checkout is this relay's.
    if (action === 'update_project' && args.create && args.repo === undefined) answer.repoHint = await repoHintFor(parts, call.conversationId);
    return answer;
  }

  // A link the session inherited is settled with its home before a call of
  // the session goes there (project-link-gate.mjs): dropped or still waiting
  // for the owner answers so, a home that did not answer is offline.
  async function linkSettled(call, relay, write) {
    const held = await linkGate(call, relay, { write });
    if (held?.failure) throw new Reply(held.failure);
    if (held) throw new Reply(await homeOffline({ relay }, null, { write }));
  }

  /** One project action on the paired relay `relay`: `{ status, body }`; never throws. */
  async function run(call, action, args, relay) {
    const writes = isRemoteRelayTrackerWriteAction(action);
    const proposes = action === 'propose_rule';
    let ctx = { relay };
    let audit = false;
    let reply;
    try {
      const scope = reach(call, relay, { create: action === 'update_project' && !!args.create, project: action === 'list_projects' ? undefined : args.project ?? '' });
      permit(relay, action);
      audit = writes || proposes;
      rateLimited(call, writes || proposes, relay);
      await linkSettled(call, relay, writes || proposes);
      ctx = await startCtx(call, relay, { write: writes });
      await needTracker(ctx, writes ? 'nothing was changed' : (proposes ? 'nothing was proposed' : 'nothing was read'));
      if (writes) {
        needVersions(ctx, args);
        needSliceTarget(ctx, args);
        needExternal(ctx, action, args);
      }
      let body;
      if (proposes) body = await propose(ctx, args, scope);
      else body = writes ? await write(call, ctx, action, args, scope) : await read(ctx, action, args, scope);
      reply = { status: 200, body };
      if (body?.status !== 'queued') outbox?.kick();
    } catch (error) {
      // The home did not answer (its identity, the pre-read, a read): it is
      // offline, and nothing was read or sent. An update that may wait does.
      const failed = outboxFailure(error);
      if (failed === 'unsent' || failed === 'unsure') {
        let queued = null;
        let refused = null;
        if (writes && !ctx.writing) {
          try {
            queued = await queueUnsent(call, ctx, action, args);
          } catch (inner) {
            // A commit the home would refuse, or a move the owner alone
            // makes, is refused now, not answered offline.
            if (inner instanceof ProjectError && (inner.details?.field === 'commit' || inner.code === PROJECT_ERRORS.ownerOnly)) refused = inner;
          }
        }
        if (queued) reply = { status: 200, body: queued };
        else if (refused) reply = projectRefusal(ctx.relay.name, refused, writes, []);
        else reply = await homeOffline(ctx, error, { write: writes || proposes });
      } else if (error instanceof Reply) reply = error.reply;
      else if (error instanceof ProjectError) reply = projectRefusal(ctx.relay.name, error, writes, []);
      else if (isRemoteRelayError(error)) reply = refusalOf(error, ctx.askedRelay || ctx.relay, action, args, ctx.lineNote);
      else {
        try {
          logger?.warn?.(`${LOG_PREFIX} ${action} on a paired relay failed conv=${shortId(call.conversationId)}: ${logCode(error)}`);
        } catch {}
        reply = failure(500, REMOTE_RELAY_ERROR_CODES.internal, 'The project action failed on this relay; see its server log.', { relay: ctx.relay.name });
      }
    }
    // A claim there that was answered, or whose answer was lost: its
    // session's end releases it there (project-claim-release.mjs).
    if (action === 'update_slice' && args.state === 'in_progress' && (reply.status === 200 || reply.body?.details?.outcome === 'unknown')) {
      try {
        noteClaimed({ home: text((ctx.askedRelay || ctx.relay)?.relayId), calledAs: call.conversationId });
      } catch {}
    }
    if (audit) {
      const ok = reply.status === 200;
      try {
        auditWrite({ conversationId: call.conversationId, action, relay: { name: ctx.relay.name, id: ctx.relay.id }, session: null, outcome: ok ? (reply.body?.status === 'queued' ? 'queued' : 'ok') : text(reply.body?.code) || String(reply.status), ok });
      } catch {}
    }
    return reply;
  }

  // ─── A queued write goes out again ─────────────────────────────────────────

  const homeNames = new Map();

  // A replay that got no answer or a refusal: only a check here or the
  // home's 4xx refuses a row; any 5xx is tried again, as a 429 (the 14 days
  // bound it).
  function replayFailure(error) {
    const failed = outboxFailure(error);
    if (error instanceof Reply) return { applied: false, status: error.reply.status, code: text(error.reply.body?.code) || REMOTE_RELAY_ERROR_CODES.internal };
    if (failed === 'moving') return { stop: 'project' };
    if (failed || isSlowDown(error) || Number(error?.status) >= 500 || !isRemoteRelayError(error) || !remoteCode(error)) return { stop: 'home' };
    return { applied: false, status: Number(error.status) || 400, code: remoteCode(error), details: error.remoteBody?.details };
  }

  const doneOf = (answer) => (Array.isArray(answer?.done) ? answer.done : []);
  const appliedRow = (done) => ({ applied: true, status: 200, done, duplicate: done.length > 0 && done.every((step) => step?.duplicate === true) });
  // A note the home did not take: the row is refused and its caller told;
  // `done` keeps what did land (the state change).
  const noteNotTaken = (done) => ({ applied: false, status: 409, code: REMOTE_RELAY_PROJECT_OUTBOX_CODES.noteNotApplied, done });
  const takesNote = (done) => done.some((step) => step?.step === 'append_note');
  // An older home's refusal of an update_slice that, without the note it
  // does not know, has nothing to do.
  const isEmptyWrite = (error) => isRemoteRelayError(error) && remoteCode(error) === REMOTE_RELAY_ERROR_CODES.invalidInput && /needs something to do/.test(text(error?.remoteBody?.error));

  /**
   * One queued row sent to its home (past the gates of `replay`): the
   * outcome as `replay` answers it; throws what the home answered otherwise.
   * An update_slice with a state change and an appended note goes in two
   * writes to a home below PROJECTS_WITH_NOTE_REPLAY (one that does not
   * announce it applies both in one write: an older one drops the note
   * unseen and applies the rest): the update without the note under the
   * row's write id, then, once that landed, the note alone under
   * `<write id>:note`, on the slice by its id, with no version, evidence or
   * right. A row whose whole update may have reached the home already (sent
   * at call time, or tried before with no step kept) goes whole, as it first
   * went (the home applies a write id once). Which way,
   * and a state write that landed, is kept on the row before the next send,
   * so no step goes twice and a later pass goes on where this one stopped.
   * A note the home did not take settles the row PROJECT_NOTE_NOT_APPLIED.
   */
  async function sendRow(ctx, row, body, conversationId) {
    const args = isPlainObject(body.args) ? body.args : {};
    const checked = isPlainObject(body.commitCheck) && !externalsOf(row.action, args);
    const callId = PROJECT_ID_RE.test(text(row.project_id)) ? row.project_id : null;
    const send = (sent, writeId, { evidence = true } = {}) => onHome(ctx, row.action, {
      args: sent,
      writeId,
      projectRightsAllowed: evidence && Array.isArray(body.rights) ? body.rights : [],
      ...(evidence && checked ? { commitCheck: body.commitCheck } : {}),
      ...(evidence && isPlainObject(body.externalCheck) ? { externalCheck: body.externalCheck } : {}),
    }, { retry: true, callId, replay: true });
    const landed = (answer) => {
      if (!checked) return;
      const projectId = text(answer?.projectId) || text(row.project_id);
      const repo = isPlainObject(body.repo) ? body.repo : outbox?.knownRepo(text(ctx.relay.relayId), projectId)?.repo || null;
      tookVerified({ home: ctx.relay.relayId, projectId, sliceId: text(answer?.sliceId) || text(body.sliceId), commitCheck: body.commitCheck, repo, ...(text(body.targetBranch) ? { targetBranch: text(body.targetBranch) } : {}), conversationId, answer });
    };
    const notes = row.action === 'update_slice' && args.append_note !== undefined;
    const sliceId = SLICE_ID_RE.test(text(body.sliceId)) ? text(body.sliceId) : '';
    let step = notes ? outbox?.replayStep?.(row) || null : null;
    if (notes && !step) {
      // A row tried before without a step kept went whole (an earlier build).
      const split = ctx.trackerLevel < PROJECTS_WITH_NOTE_REPLAY && !!text(args.state) && !row.maybe_sent && !(Number(row.attempts) > 0) && !!sliceId && !!callId;
      step = { mode: split ? 'split' : 'whole' };
      outbox?.keepReplayStep?.(row, step);
    }
    if (!notes || step.mode !== 'split') {
      let answer;
      try {
        answer = await send(args, row.write_id);
      } catch (error) {
        if (notes && isEmptyWrite(error)) return noteNotTaken([]);
        throw error;
      }
      landed(answer);
      const done = doneOf(answer);
      return notes && !takesNote(done) ? noteNotTaken(done) : appliedRow(done);
    }
    let stateDone = Array.isArray(step.stateDone) ? step.stateDone : null;
    if (!stateDone) {
      const { append_note: _note, ...rest } = args;
      const answer = await send(rest, row.write_id);
      landed(answer);
      stateDone = doneOf(answer).map((item) => ({ step: text(item?.step), ...(text(item?.id) ? { id: text(item.id) } : {}), ...(item?.duplicate === true ? { duplicate: true } : {}) }));
      outbox?.keepReplayStep?.(row, { ...step, stateDone });
    }
    try {
      const done = doneOf(await send({ project: callId, slice: sliceId, append_note: args.append_note }, `${row.write_id}${NOTE_WRITE_SUFFIX}`, { evidence: false }));
      return takesNote(done) ? appliedRow([...stateDone, ...done]) : noteNotTaken(stateDone);
    } catch (error) {
      if (isEmptyWrite(error)) return noteNotTaken(stateDone);
      const failed = replayFailure(error);
      return failed.stop ? failed : { ...failed, done: stateDone };
    }
  }

  /**
   * One row of the outbox, sent again to its home: `{ held }` (the home is
   * not paired now), `{ stop: 'home' | 'project' }` (no answer, slow down,
   * a 5xx, moving), or the outcome `{ applied, status, code, details, duplicate,
   * done, movedTo }`. The caller's side is checked again first (the
   * pairing's permission, the session, the tracker); the origin is built
   * here from the stored session, never from the body.
   */
  async function replay(row) {
    const body = parseBody(row);
    const home = text(row.home_relay_id);
    const conversationId = text(row.conversation_id);
    const entry = ((await registry.list()) || []).find((item) => text(item?.relayId) === home) || null;
    if (!entry || entry.identityHold) return { held: true };
    homeNames.set(home, text(entry.name));
    const ctx = { relay: entry, caller: { conversationId }, hops: 1, conversationId, signal: null };
    let result;
    if (!remoteRelayPermissionAllows(entry.permission, row.action)) {
      result = { applied: false, code: REMOTE_RELAY_ERROR_CODES.forbidden };
    } else if (callerGone(conversationId)) {
      result = { applied: false, code: REMOTE_RELAY_PROJECT_OUTBOX_CODES.callerGone };
    } else {
      try {
        await lineFor(ctx, conversationId);
        ctx.origin = { ...(await buildOrigin(ctx)), ...creatorLineageField(projectRefs, conversationId) };
        if (!(await hasTracker(ctx))) {
          result = { applied: false, code: REMOTE_RELAY_ERROR_CODES.unsupported };
        } else if ((versionsOf(body.args) && ctx.trackerLevel < PROJECTS_WITH_VERSIONS) || (sliceTargetsOf(body.args) && ctx.trackerLevel < PROJECTS_WITH_SLICE_TARGET)
          || (externalsOf(row.action, body.args) && ctx.trackerLevel < PROJECTS_WITH_EXTERNAL_EVIDENCE)) {
          // A versioned write is never applied unchecked, nor a target branch
          // dropped, nor external evidence sent to a home that would book it
          // as its own repository's.
          result = { applied: false, status: 409, code: REMOTE_RELAY_ERROR_CODES.projectHomeOutdated };
        } else {
          result = await sendRow(ctx, row, body, conversationId);
        }
      } catch (error) {
        result = replayFailure(error);
      }
    }
    if (!result.stop && text(ctx.relay.relayId) !== home && (result.applied || lookedUp(result.code))) result.movedTo = text(ctx.relay.relayId);
    if (!result.stop) {
      try {
        auditWrite({
          conversationId,
          action: row.action,
          relay: { name: ctx.relay.name, id: ctx.relay.id },
          session: null,
          outcome: `replay ${shortId(row.write_id)} ${result.applied ? (result.duplicate ? 'duplicate' : 'ok') : result.code}`,
          ok: !!result.applied,
        });
      } catch {}
    }
    return result;
  }

  outbox?.setReplayer({ replay, relayName: (home) => homeNames.get(home) || '' });

  /**
   * A re-check job's definitive result to the project's relay, under the
   * job's write id, past the same gates as a replay (the pairing's
   * permission for update_slice too): `{ held }`, `{ stop }`, or
   * `{ applied, superseded, duplicate, code, movedTo }`; `unsent` when no
   * request went out. A duplicate answer carries the first one: applied
   * stays applied. The body names the result, its time and the remote and
   * ref only. Each answered or refused delivery gets its audit line.
   */
  async function deliverRecheck(row, check) {
    const body = parseBody(row);
    const home = text(row.home_relay_id);
    const conversationId = text(row.conversation_id);
    const entry = ((await registry.list()) || []).find((item) => text(item?.relayId) === home) || null;
    if (!entry || entry.identityHold) return { held: true, unsent: true };
    homeNames.set(home, text(entry.name));
    // The audit line of a delivery, as a replay gets one; no limit counts it.
    const audit = (relay, result) => {
      try {
        auditWrite({
          conversationId,
          action: RECHECK_ACTION,
          relay: { name: relay.name, id: relay.id },
          session: null,
          outcome: `recheck ${shortId(row.write_id)} ${result.applied ? (result.duplicate ? 'duplicate' : 'applied') : (result.superseded ? 'superseded' : result.code)}`,
          ok: !!result.applied,
        });
      } catch {}
    };
    // A result is a write to the home: the pairing must allow one now.
    if (!remoteRelayPermissionAllows(entry.permission, 'update_slice')) {
      const refusal = { applied: false, code: REMOTE_RELAY_ERROR_CODES.forbidden, unsent: true };
      audit(entry, refusal);
      return refusal;
    }
    const ctx = { relay: entry, caller: { conversationId }, hops: 1, conversationId, signal: null };
    let result;
    try {
      ctx.origin = { ...(await buildOrigin(ctx)), ...creatorLineageField(projectRefs, conversationId) };
      if (!(await hasTracker(ctx))) {
        result = { applied: false, code: REMOTE_RELAY_ERROR_CODES.unsupported };
      } else {
        const answer = await onHome(ctx, RECHECK_ACTION, {
          args: { project: text(row.project_id), slice: text(body.sliceId) },
          commit: text(body.commit),
          check: {
            result: check.result,
            checkedAt: check.checkedAt,
            ...(text(check.remote) ? { remote: check.remote } : {}),
            ...(text(check.ref) ? { ref: check.ref } : {}),
          },
          writeId: row.write_id,
        }, { retry: true, outer: 'read_project', callId: text(row.project_id), replay: true });
        const superseded = answer?.superseded === true;
        result = { applied: !superseded, status: 200, ...(superseded ? { superseded: true } : {}), ...(answer?.duplicate ? { duplicate: true } : {}) };
      }
    } catch (error) {
      const failed = outboxFailure(error);
      if (error instanceof Reply) result = { applied: false, status: error.reply.status, code: text(error.reply.body?.code) || REMOTE_RELAY_ERROR_CODES.internal };
      else if (failed === 'moving') result = { stop: 'project' };
      // A home without the route runs an older OAR: nothing to deliver to.
      else if (isRemoteRelayError(error) && isMissingRemoteRoute(error) && !remoteCode(error)) result = { applied: false, status: 404, code: REMOTE_RELAY_ERROR_CODES.unsupported };
      else if (failed || isSlowDown(error) || Number(error?.status) >= 500 || !isRemoteRelayError(error) || !remoteCode(error)) result = { stop: 'home' };
      else result = { applied: false, status: Number(error.status) || 400, code: remoteCode(error) };
    }
    if (!result.stop && text(ctx.relay.relayId) !== home && (result.applied || result.superseded || lookedUp(result.code))) result.movedTo = text(ctx.relay.relayId);
    if (!result.stop) audit(ctx.relay, result);
    return result;
  }

  /** The owner's "Check again", asked of the relay that made the check: `{ result, checkedAt, remote?, ref? }` (an older one sends no ref). */
  async function askCheckCommit(entry, projectId, sliceId) {
    const answer = await client.request(entry, 'POST', PEER_PATHS.check_commit, { body: { projectId, sliceId }, hops: 1 });
    const known = (key) => (text(answer?.[key]) ? { [key]: text(answer[key]) } : {});
    return { result: text(answer?.result), checkedAt: text(answer?.checkedAt) || null, ...known('remote'), ...known('ref') };
  }

  // ─── list_projects "all" ──────────────────────────────────────────────────

  async function listOne(call, entry, own) {
    const ctx = await startCtx(call, entry);
    // What this conversation may see of a relay's list, live or kept: all of
    // it on a relay open here, else the session's own project only.
    const visible = (projects) => (own ? projects.filter((row) => row?.id === own.projectId) : projects);
    const unavailable = (why) => {
      const kept = lastLists.get(entry.id) || null;
      return {
        relay: entry.name,
        unavailable: why,
        lastSeen: kept?.at || null,
        ...(kept ? { projects: visible(kept.projects) } : {}),
      };
    };
    try {
      if (!remoteRelayPermissionAllows(entry.permission, 'list_projects')) return unavailable('unavailable');
      if (await linkGate(call, entry, { bound: LIST_TIMEOUT_MS })) return unavailable('unavailable');
      // One deadline for the identity and the list together.
      const deadline = Date.now() + LIST_TIMEOUT_MS;
      if (!(await hasTracker(ctx, LIST_TIMEOUT_MS))) return unavailable(TOO_OLD);
      const left = deadline - Date.now();
      if (left <= 0) return unavailable('unavailable');
      const body = await request(ctx, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS.list_projects, { body: { args: {}, origin: ctx.origin }, timeoutMs: left });
      const all = Array.isArray(body?.projects) ? body.projects : [];
      lastLists.set(entry.id, { projects: all, at: new Date().toISOString() });
      outbox?.kick();
      const projects = visible(all);
      const mine = ownRef(call.conversationId);
      if (mine && mine.homeRelayId === text(entry.relayId) && all.some((row) => row?.id === mine.projectId)) markVerified(ctx, mine.projectId, null);
      return { relay: entry.name, projects, ...(own ? {} : { totals: body?.totals }) };
    } catch {
      return unavailable('unavailable');
    }
  }

  /**
   * This relay's projects, then those of each paired relay open here (and
   * the session's own project on a relay that is not). A locked relay is not
   * asked and not named.
   */
  async function listAll(call, selfName) {
    const rows = [];
    try {
      rows.push({ relay: selfName || REMOTE_RELAY_LOCAL_ALIAS, self: true, ...readAction(parts.service(), 'list_projects', {}, { warnings: parts.warnings?.() }) });
    } catch {
      rows.push({ relay: selfName || REMOTE_RELAY_LOCAL_ALIAS, self: true, unavailable: 'unavailable' });
    }
    const own = ownRef(call.conversationId);
    const entries = ((await registry.list()) || []).filter((entry) => entry && !entry.identityHold);
    const targets = entries
      .map((entry) => (access(call.conversationId, entry) ? { entry, own: null } : (own && own.homeRelayId === text(entry.relayId) ? { entry, own } : null)))
      .filter(Boolean);
    const found = new Array(targets.length);
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const index = next;
        next += 1;
        // eslint-disable-next-line no-await-in-loop -- a few at a time
        found[index] = await listOne(call, targets[index].entry, targets[index].own);
      }
    };
    await Promise.all(Array.from({ length: Math.min(LIST_CONCURRENCY, targets.length) }, worker));
    return { status: 200, body: { ok: true, relay: 'all', relays: [...rows, ...found] } };
  }

  // ─── A session's project on a paired relay (create_session, update_session) ─

  /**
   * The ref a create_session or update_session stores for `project` (and
   * `slice`) on the relay `project_relay` names, checked there before anyone
   * is asked: `{ ref }` (null: this relay's own project, checked as before)
   * or `{ failure }`. Stored unchecked, ids only, while that relay does not
   * answer. A paused project's ref carries `paused` ({ key, pausedUntil }),
   * never stored. For a session on a paired relay (`local` false),
   * project_relay names this relay: the ref of its own project, which that
   * relay takes from its home alone.
   * `homeRelayId`: the link a new session inherited (`conversationId` is
   * that session, session-project-inherit.mjs), settled with the paired
   * relay of that instance id alone, whatever its name; a project that
   * moved is not followed.
   */
  async function settleSessionRef({ conversationId, caller = null, signal, args, local, req = null, homeRelayId = '' } = {}) {
    const nothing = 'Nothing was created or changed.';
    const stored = text(homeRelayId);
    const name = stored ? '' : text(args.project_relay).replace(/^@/, '');
    const selfName = text(await registry.selfName?.());
    const here = name.toLowerCase() === REMOTE_RELAY_LOCAL_ALIAS || (selfName && name.toLowerCase() === selfName.toLowerCase() && !(await registry.resolve(name))?.relay);
    if (here && local) return { ref: null };
    if (!local) {
      // A session on a paired relay, linked to a project kept here: this
      // relay checks it and sends the ref, which that relay takes from its
      // home alone (settledProjectRef). A third relay's project is linked
      // from the session's own relay, or from that third relay.
      if (!here) {
        return { failure: failure(400, REMOTE_RELAY_ERROR_CODES.invalidInput, `For a session on a paired relay, project_relay names this relay ("${REMOTE_RELAY_LOCAL_ALIAS}"${selfName ? ` or "${selfName}"` : ''}): it links the session to a project kept here. A project on "${name}" is linked from the session's own relay or from "${name}". ${nothing}`, { relay: name }) };
      }
      const asked = requestedProjectRef(projectRefs, { project: args.project, slice: args.slice ?? null, milestone: args.milestone ?? null }, nothing);
      if (asked.refusal) return { failure: { status: asked.refusal.status, body: asked.refusal.body } };
      return { ref: asked.ref };
    }
    // The inherited link's relay by its stored id: one held for its identity is known by name, and not asked.
    const kept = stored ? ((await registry.list?.()) || []).find((item) => text(item?.relayId) === stored) || null : null;
    const resolved = stored ? { relay: kept && !kept.identityHold ? kept : null } : await registry.resolve(name);
    if (!resolved?.relay) {
      return { failure: failure(404, REMOTE_RELAY_ERROR_CODES.unknown, `${stored ? 'The project\'s relay is not paired with this one' : `No paired relay is called "${name}" (project_relay)`}. ${nothing}`.trim(), { relay: stored ? text(kept?.name) || stored : name }) };
    }
    const call = { conversationId, req, signal };
    let ctx = { relay: resolved.relay };
    try {
      const scope = reach(call, resolved.relay, { project: args.project ?? '' });
      permit(resolved.relay, 'read_project');
      // An inherited link's settle asks as the session alone: no caller's facts, no line (pending-link.mjs).
      ctx = { relay: resolved.relay, caller: (!stored && caller) || { conversationId }, hops: nonNegativeInt(stored ? 0 : caller?.hops) + 1, conversationId, signal, stay: !!stored };
      ctx.origin = stored ? settleOrigin(await buildOrigin(ctx), conversationId) : { ...(await buildOrigin(ctx)), ...creatorLineageField(projectRefs, conversationId) };
      try {
        await needTracker(ctx, 'no session was created or changed');
        const project = scope.own ? await ownProject(ctx, scope.own, args.project, 'read_project') : args.project;
        const view = await onHome(ctx, 'read_project', { args: { project } }, { callId: idOf(project) });
        if (view.project.archived) throw new ProjectError(PROJECT_ERRORS.archived, 'the project is archived (read-only)', { projectId: view.project.id });
        if (view.project.moving) throw new ProjectError(PROJECT_ERRORS.moving, 'the project is moving to another relay; try again later', { projectId: view.project.id });
        const slice = args.slice ? findSliceIn(view, args.slice) : null;
        // A paused project: create_session's bootstrap holds the session on it (project-pause-hold.mjs).
        const paused = view.project.state === 'paused' ? { paused: { key: view.project.key, pausedUntil: view.project.pausedUntil || null } } : {};
        return { ref: { homeRelayId: ctx.relay.relayId, projectId: view.project.id, sliceId: slice?.id || null, ...projectRefs.milestonePart(view, args.milestone), ...paused }, ...(stored ? { home: ctx.relay.name } : {}) };
      } catch (error) {
        if (!isTransientRemoteError(error)) throw error;
        // Not reached: by ids only, under the same reach.
        const project = text(args.project);
        const slice = text(args.slice);
        if (!PROJECT_ID_RE.test(project) || (slice && !SLICE_ID_RE.test(slice)) || (scope.own && project !== scope.own.projectId)) throw error;
        return { ref: { homeRelayId: ctx.relay.relayId, projectId: project, sliceId: slice || null, unverified: true } };
      }
    } catch (error) {
      if (error instanceof Reply) return { failure: error.reply };
      if (error instanceof ProjectError) return { failure: projectRefusal(ctx.relay.name, error, false, []) };
      if (isRemoteRelayError(error)) return { failure: refusalOf(error, ctx.askedRelay || ctx.relay, 'read_project', args) };
      throw error;
    }
  }

  return { run, listAll, settleSessionRef, deliverRecheck, askCheckCommit, readRules };
}

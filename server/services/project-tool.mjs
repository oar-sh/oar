'use strict';

// relay_tool's project actions (list_projects, read_project, update_project,
// update_slice, next_slice, propose_rule), for the dispatcher. Only a session's own agent
// token writes, as an agent, and only from the facts of this relay: its
// conversation and lineage come from the conversation rows, its rights from
// the rights service (asked here, one after another, before anything is
// written), and the commit check of an agent's `verified` from its own
// checkout. No argument carries any of them. Each write has its own write
// id. `run` never throws: an unexpected error answers 500 and its log line
// names the action, the conversation and the error's code only.
//
// `relay` names where the project lives: this relay ("this" or its name), a
// paired relay (project-remote.mjs; that relay decides, project-peer.mjs),
// or "all" for list_projects. Left out, it is the relay of the calling
// session's own project, else this one.

import { randomUUID as nodeRandomUUID } from 'crypto';
import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_LOCAL_ALIAS,
  REMOTE_RELAY_LOCAL_ID,
  REMOTE_RELAY_PROJECT_ACTIONS,
  REMOTE_RELAY_PROJECT_ALL,
  REMOTE_RELAY_PROJECT_OUTBOX_CODES,
  isRemoteRelayTrackerWriteAction,
} from '../../shared/remote-relay-contract.mjs';
import { failure, shortId } from './remote-relay-replies.mjs';
import { PROJECT_ERRORS, PROJECT_RIGHTS, ProjectError, createProjectService, normalizeProjectKey } from './project-service.mjs';
import { createProjectVerifier } from './project-verifier.mjs';
import { createCommitChecker, withRefusalHint } from './project-commit-check.mjs';
import { principalOf } from './relay-principal.mjs';
import {
  createProjectPeer,
  executeSteps,
  logCode,
  neededRights,
  planProjectWrite,
  projectRefusal,
  proposeRuleAnswer,
  readAction,
  refused,
  withCommitCheck,
  writeAnswer,
} from './project-peer.mjs';
import { createProjectRemote } from './project-remote.mjs';
import { createProjectOutbox } from './project-outbox.mjs';
import { createProjectRecheck } from './project-recheck.mjs';
import { createProjectClaimRelease } from './project-claim-release.mjs';
import { createProjectDriftWatch } from './project-drift-watch.mjs';
import { createProjectMove } from './project-move.mjs';
import { PROJECT_ACTIVITY_ACTION, createProjectActivityGather, createProjectActivityHandlers, inProgressClaims } from './project-activity.mjs';
import { createUsageRepoint } from './project-usage-move.mjs';
import { createProjectLineage, createProjectLineageHandlers } from './project-lineage.mjs';
import { createProjectReopenHandlers } from './project-reopen-notice.mjs';
import { createProjectOwnerPeer } from './project-owner-peer.mjs';
import { createProjectOwnerCard } from './project-owner-card.mjs';
import { createProjectOwnerOps } from './project-owner-ops.mjs';
import { detachDeletedGroupLocally } from './project-group-system.mjs';
import { createGroupLinkHandlers, createGroupLinkParts, createGroupLinkSender } from './project-group-links.mjs';
import { createHomeGroupView } from './project-group-activity.mjs';
import { createGroupLinkNotices } from './project-group-attach.mjs';
// The hook createProjectParts takes as `groupDeletes`, for the server's wiring.
export { createGroupDeleteHook } from './project-group-system.mjs';
import { createProjectCommitPendingCard } from './project-commit-pending-card.mjs';
import { createProjectChangedFeed, projectDeletedDetail } from './project-changed-events.mjs';
import { createProjectFilings } from './project-filings.mjs';
import { createProjectUsage, pairedRelayKeys } from './project-usage.mjs';
import { createProjectContributors } from './project-contributors.mjs';
import { createProjectLiveActivity } from './project-live-activity.mjs';
import { createProjectLivePush } from './project-live-activity-push.mjs';
import { milestoneSettled } from './session-project-ref.mjs';
import { createProjectSessionHint } from './project-session-hint.mjs';
import { createProjectRules } from './project-rules.mjs';
import { createProjectRuleCard } from './project-rule-card.mjs';
import { createProjectRepoCard, repoHintFor } from './project-repo-card.mjs';
import { createProjectBackfillCard } from './project-backfill-card.mjs';
import { createPauseHold } from './project-pause-hold.mjs';
import { createProjectLinkGate } from './project-link-gate.mjs';
import { onPendingLinkTurn } from './project-usage.mjs';
import { createProjectImportCard, createProjectImportTool } from './project-import.mjs';
import { createProjectWarnings } from './project-warnings.mjs';
import { createProjectSameNameScan } from './project-same-name-scan.mjs';
import { INBOX_REMOTE_CHANGED_EVENT, PROJECTS_CHANGED_EVENT } from '../../shared/relay-asks.mjs';
import { releaseOrderSetting } from './project-placement.mjs';

const LOG_PREFIX = '[remote-relays]';
const INTERNAL_TEXT = 'The project action failed on this relay; see its server log. Steps it reports as done stay done.';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** A relay's name from the registry by its instance id; '' when unknown. */
export function relayNameFrom(relays, relayId) {
  const id = text(relayId);
  if (!id || !relays) return '';
  try {
    if (id === text(relays.instanceId?.())) return text(relays.selfName?.());
    const entry = (relays.list?.() || []).find((item) => text(item?.relayId) === id);
    return text(entry?.name);
  } catch {
    return '';
  }
}

/**
 * The project service, its verifier and this relay's instance id, made when
 * first used and again when the instance id changes. One commit checker
 * serves them all. Throws when the database or the instance id is missing.
 * `hasConversation(id)` answers whether a conversation row is here,
 * `conversationGone(id)` whether it was deleted. `outbox()` is the tracker
 * outbox (null without the database), made once; it tells a session the
 * fate of its queued updates through `relayEvents` (the relay event
 * service, or null). `ownerCard({ sessionOf, relayName })` is the owner's
 * verification card (project-owner-card.mjs). `emit(event, payload)`
 * reaches the browsers: each write that changes a project sends
 * `projects_changed { projectId }` (the Projects view, and that project's
 * page if it is open, reload), and each one that adds or ends a pending
 * verification `inbox_remote_changed` (the Inbox reloads).
 *
 * Each write's history rows become `project_changed` events on
 * `relayEvents` (project-changed-events.mjs), and a deleted project's
 * subscriptions end. `filings()` reads the cards and sessions of a project
 * or slice (project-filings.mjs); `sessionHint(conversationId, messageId)` is
 * the hint of a session's first prompt (project-session-hint.mjs), naming the
 * project's relay with `relayNameOf(relayId)`: by default the name the
 * relay registry `relays` gives it (this relay's own, or a paired one's).
 * The registry's inbound switch also decides whether a paired relay's
 * project subscriptions get events.
 */
export function createProjectParts({
  db,
  selfRelayId,
  checker = null,
  relayEvents = null,
  emit = null,
  relays = null,
  relayNameOf = (relayId) => relayNameFrom(relays, relayId),
  groupDeletes = null,
  // Where a new milestone or slice goes without `after` (project-placement.mjs).
  newItemsAt = undefined,
  // The session-activity tracker, or null: a session's running background
  // tasks for "Running now" (project-filings.mjs).
  tracker = () => null,
  // The event link service (relay-event-link-service.mjs), or null: with it
  // this relay tells the homes of its sessions' projects their live activity
  // (project-live-activity-push.mjs).
  eventLinks = null,
  now = () => Date.now(),
  logger = console,
  // Tests only, never set by the server: a move here lands at once without
  // the offers table, as an OAR before 0049 does (project-move.mjs).
  importsAtOnceForTests = false,
} = {}) {
  // A browser push that fails never undoes the write it tells of.
  const onVerificationsChange = () => {
    try { emit?.(INBOX_REMOTE_CHANGED_EVENT); } catch {}
  };
  const selfNow = () => {
    try { return current().self; } catch { return ''; }
  };
  // While the switch for other relays' agents is off, a paired relay's
  // project subscriptions get no events (its subscribe and fetch are refused too).
  const pairedOpen = () => {
    try { return relays?.getSelfSettings?.()?.inboundEnabled !== false; } catch { return false; }
  };
  const record = (detail, extra = {}) => relayEvents?.recordProjectChanged?.(detail, { ...extra, paired: pairedOpen() });
  const feed = createProjectChangedFeed({ db, selfRelayId: selfNow, record, logger });
  // The project warnings (project-warnings.mjs), made when first used.
  let warnings = null;
  let driftWatch = null;
  let sameName = null;
  const stoppers = new Set();
  let gatherer = null;
  const warningsOf = () => {
    if (!db) return null;
    warnings ??= createProjectWarnings({
      parts,
      record,
      emit: (projectId) => { try { emit?.(PROJECTS_CHANGED_EVENT, { projectId }); } catch {} },
      inbox: () => { try { emit?.(INBOX_REMOTE_CHANGED_EVENT); } catch {} },
      gather: () => gatherer,
      now,
      logger,
    });
    return warnings;
  };
  // The group relays of a deleted project are told (project-group-attach.mjs); set once parts are.
  let groupLinkNotices = null;
  // A failed browser push never holds back the write's events either.
  const onChange = (change) => {
    try { emit?.(PROJECTS_CHANGED_EVENT, { projectId: change?.projectId }); } catch {}
    if (change?.deleted) {
      const detail = projectDeletedDetail(change, selfNow());
      const reason = change.movedTo ? 'project-moved' : 'project-deleted';
      relayEvents?.endProjectSubscriptions?.(change.projectId, { detail, paired: pairedOpen(), reason });
      warningsOf()?.forget(change.projectId);
      if (!change.movedTo) groupLinkNotices?.deleted(change);
    } else {
      feed(change);
      warningsOf()?.evaluate(change?.projectId, { push: false });
    }
  };
  let commitChecker = checker;
  let built = null;
  function current() {
    if (!db) throw new Error('projects need the database');
    const self = text(typeof selfRelayId === 'function' ? selfRelayId() : selfRelayId);
    if (!self) throw new Error('this relay has no instance id yet');
    if (!built || built.self !== self) {
      commitChecker ??= createCommitChecker();
      built = {
        self,
        service: createProjectService({ db, selfRelayId: self, now, logger, onChange, onVerificationsChange, newItemsAt }),
        verifier: createProjectVerifier({ db, selfRelayId: self, checker: commitChecker, now }),
      };
    }
    return built;
  }
  const readProject = (ref) => current().service.readProject(ref, { historyLimit: 0 });
  // A project subscription names a project of this relay that it could list.
  relayEvents?.useProjects?.({
    resolve: (ref) => {
      const { project } = readProject(ref);
      return { id: project.id, state: project.state, archived: project.archived };
    },
  });
  // A group deleted on this relay leaves the projects it was attached to
  // (createGroupDeleteHook in project-group-system.mjs: the deletes before now
  // first), and the paired homes its mirror rows name are told (project-group-links.mjs).
  const groupLinks = createGroupLinkParts({ database: () => db, now, logger });
  groupDeletes?.ready((groupId) => {
    detachDeletedGroupLocally(current().service, groupId);
    groupLinks.groupDeleted(groupId);
  });
  let conversationStmt = null;
  let statusStmt = null;
  let outbox = null;
  let filings = null;
  let usage = null;
  let contributors = null;
  let live = null;
  let hint = null;
  let rules = null;
  let rulesRefresh = null;
  let checkAgain = null;
  let noteVerified = null;
  let moves = null;
  let ownerOps = null;
  const parts = {
    hasConversation: (id) => {
      if (!db) throw new Error('projects need the database');
      conversationStmt ??= db.prepare('SELECT 1 FROM conversations WHERE id = ?');
      return !!text(id) && !!conversationStmt.get(text(id));
    },
    conversationGone: (id) => {
      if (!db) return false;
      try {
        statusStmt ??= db.prepare('SELECT status FROM conversations WHERE id = ?');
        const row = statusStmt.get(text(id));
        return !row || text(row.status) === 'deleted';
      } catch {
        return false;
      }
    },
    outbox: () => {
      if (!db) return null;
      outbox ??= createProjectOutbox({ db, relayEvents: () => relayEvents, now, logger });
      return outbox;
    },
    database: () => db,
    importsAtOnceForTests: importsAtOnceForTests === true,
    // The relay event service, or null (the reopen's notices, project-reopen-notice.mjs).
    relayEvents: () => relayEvents,
    now,
    selfRelayId: () => current().self,
    // Whether this relay has its id yet, without making it: none means no
    // project was ever written here (every write makes it).
    hasSelfRelayId: () => typeof relays?.instanceId !== 'function' || !!text(relays.instanceId({ create: false })),
    service: () => current().service,
    // How the page shows release groups: this relay's setting (project-placement.mjs).
    releaseOrder: () => releaseOrderSetting(newItemsAt),
    verifier: () => current().verifier,
    ownerCard: (options = {}) => createProjectOwnerCard({ ...options, parts, relayEvents: () => relayEvents, logger }),
    // The owner's page writes, one op each (project-owner-ops.mjs): the page
    // routes set the one with this relay's groups (project-routes.mjs);
    // until then the first caller's `options` make one.
    useOwnerOps: (ops) => { ownerOps = ops; },
    ownerOps: (options = {}) => {
      ownerOps ??= createProjectOwnerOps({ ...options, parts, logger });
      return ownerOps;
    },
    importCard: () => createProjectImportCard({ parts, logger }),
    // The verified slices whose commit check stays pending (project-commit-pending-card.mjs).
    commitPendingCard: () => createProjectCommitPendingCard({ parts, now }),
    // A socket event to this relay's browsers (the import card's renames).
    emit: (event, payload) => { try { emit?.(event, payload); } catch {} },
    filings: () => {
      filings ??= createProjectFilings({ db, selfRelayId: selfNow, tracker });
      return filings;
    },
    // The usage of a project's turns (project-usage.mjs; null without the database).
    usage: () => {
      if (!db) return null;
      usage ??= createProjectUsage({ db, now, logger });
      return usage;
    },
    // The sessions that worked on each slice (project-contributors.mjs; null without the database).
    contributors: () => {
      if (!db) return null;
      contributors ??= createProjectContributors({ db, selfRelayId: selfNow, logger });
      return contributors;
    },
    // The live activity of this relay's projects (project-live-activity.mjs; null without the database).
    live: () => {
      if (!db) return null;
      live ??= createProjectLiveActivity({ parts, relays, relayNameOf, now });
      return live;
    },
    // The owner's "Check again" (project-routes.mjs), once createProjectTool has set it.
    useCheckAgain: (run) => { checkAgain = run; },
    checkAgain: (actor, project, slice) => {
      if (!checkAgain) throw Object.assign(new Error('The commit re-check is not ready yet on this relay.'), { code: 'PROJECT_RECHECK_UNAVAILABLE', status: 503 });
      return checkAgain(actor, project, slice);
    },
    // A verify's re-check or drift watch (the owner's "Mark verified…"), once createProjectTool has set it.
    useNoteVerified: (run) => { noteVerified = run; },
    noteVerified: (input) => noteVerified?.(input),
    // The person's move of a project (project-routes.mjs), once createProjectTool has set it.
    useMove: (handle) => { moves = handle; },
    move: () => {
      if (!moves) throw Object.assign(new Error('Moving projects is not ready yet on this relay.'), { code: 'PROJECT_MOVE_UNAVAILABLE', status: 503 });
      return moves;
    },
    // The project hint, then the project's standing rules (project-rules.mjs).
    sessionHint: (conversationId, messageId) => {
      hint ??= createProjectSessionHint({ db, selfRelayId: selfNow, readProject, relayNameOf, logger });
      return [hint(conversationId, messageId), parts.rules().rulesFor(conversationId, messageId)].filter(Boolean).join('\n\n');
    },
    rules: () => {
      rules ??= createProjectRules({
        db,
        selfRelayId: selfNow,
        readRules: (projectId) => readProject(projectId).project.rules,
        refresh: async (homeRelayId, projectId) => (rulesRefresh ? rulesRefresh(homeRelayId, projectId) : null),
        now,
        logger,
      });
      return rules;
    },
    // The paired relays' read of the rules (project-remote.mjs), once createProjectTool has set it.
    useRulesRefresh: (read) => { rulesRefresh = read; },
    ruleCard: (options = {}) => createProjectRuleCard({ ...options, parts, logger }),
    // The waiting repository proposals (project-repo-card.mjs).
    repoCard: (options = {}) => createProjectRepoCard({ ...options, parts, logger }),
    // The waiting backfills (project-backfill-card.mjs).
    backfillCard: (options = {}) => createProjectBackfillCard({ ...options, parts, logger }),
    // The warnings (project-warnings.mjs; null without the database), and the
    // paired relays' activity they and the project page share (set by createProjectTool).
    warnings: warningsOf,
    useGather: (value) => { gatherer = value || null; },
    // This relay's groups attached to paired relays' projects: the mirror and
    // the group-deleted notices (project-group-links.mjs; the sender is the first tool's).
    groupLinks: () => groupLinks,
    gather: () => gatherer,
    recordProjectChanged: record,
    // The drift watch (project-drift-watch.mjs): the first tool's, one per relay.
    driftWatch: () => driftWatch,
    useDriftWatch: (value) => {
      if (driftWatch || !value) return false;
      driftWatch = value;
      return true;
    },
    // The scan for same-name projects on paired relays and its Inbox card
    // (project-same-name-scan.mjs): the first tool's, one per relay.
    sameNameScan: () => sameName,
    useSameNameScan: (value) => {
      if (sameName || !value) return false;
      sameName = value;
      return true;
    },
    // Stops the warnings' sweep and what createProjectTool hands in (the
    // drift watch, the same-name scan); tests use it, at shutdown the timers
    // are unref'd.
    onStop: (fn) => { if (typeof fn === 'function') stoppers.add(fn); },
    stop: () => {
      warnings?.stop();
      for (const fn of stoppers) { try { fn(); } catch {} }
    },
  };
  groupLinkNotices = createGroupLinkNotices({ parts, logger });
  if (db && eventLinks) {
    const push = createProjectLivePush({ db, selfRelayId: selfNow, relays, tracker, links: () => eventLinks, store: () => parts.live(), now, logger });
    eventLinks.setRider?.(push.rider);
    push.start();
    stoppers.add(() => { push.stop(); live?.stop(); });
  }
  return parts;
}

/**
 * `parts` from createProjectParts. `consumeRateLimit(conversationId, write)`,
 * `auditWrite(entry)`, `relayAccess`, `buildOrigin` and `mapRemoteError` are
 * the dispatcher's; `localTarget()` names this relay; `agentRights()` is the
 * rights service (or null); `registry` and `client` reach the paired relays;
 * `projectRefs` holds the sessions' project refs (or null).
 * `requestApproval` is the caller context's card, for the pause hold.
 */
export function createProjectTool({
  parts,
  agentRights = () => null,
  getCallerContext = async () => null,
  consumeRateLimit = () => null,
  auditWrite = () => {},
  localTarget = async () => ({ name: REMOTE_RELAY_LOCAL_ALIAS }),
  randomUUID = nodeRandomUUID,
  logger = console,
  registry = null,
  client = null,
  relayAccess = () => null,
  buildOrigin = async () => ({}),
  projectRefs = null,
  mapRemoteError = (error, relay) => failure(502, text(error?.code) || REMOTE_RELAY_ERROR_CODES.offline, text(error?.message) || 'The relay did not answer as expected.', { relay: relay?.name }),
  requestApproval = async () => false,
  relayAsks = null,
} = {}) {
  // ask { stub: true } is a plan stub: the card and a slice of a project here.
  const handles = (action, args) => REMOTE_RELAY_PROJECT_ACTIONS.includes(action) || (action === 'ask' && args?.stub === true);

  // The writer is the session needWriter let through: always an agent.
  // `line`: ensureLine's answer, whose note says why a line is unknown.
  function actorOf(call, rights, line = null) {
    const context = parts.verifier().verifierContext(call.conversationId);
    return {
      kind: 'agent',
      relayId: parts.selfRelayId(),
      conversationId: context.conversationId || call.conversationId,
      calledAs: call.conversationId,
      relayName: call.relayName,
      rights: [...rights],
      lineage: context.lineage,
      lineageUnknown: context.lineageUnknown,
      ...(context.lineageUnknown && text(line?.note) ? { lineageNote: line.note } : {}),
    };
  }

  // A session created before lines were recorded: its creating relay is
  // asked for the line first (project-lineage.mjs). Never throws.
  const lineFill = parts?.database?.() ? createProjectLineage({ db: parts.database(), verifier: () => parts.verifier(), registry, client, now: parts.now, logger }) : null;
  async function ensureLine(conversationId) {
    try {
      return (await lineFill?.ensure(conversationId)) || null;
    } catch {
      return null;
    }
  }

  // Only a session's own agent token writes, for the conversation it is bound
  // to, and that conversation must still be on this relay. The cli token,
  // the person and every other caller read; the person's own changes do not
  // go through relay_tool. Checked before any card, count or project read.
  function needWriter(call) {
    const principal = principalOf(call.req);
    const session = principal?.kind === 'agent' && principal.agentKind === AGENT_TOKEN_KINDS.session;
    const bound = session ? text(principal.conversationId) : '';
    if (!bound || bound !== call.conversationId) {
      throw refused(PROJECT_ERRORS.readOnlyCaller, 'only a session\'s own agent token changes projects through relay_tool; the cli token, the person and other callers may read them');
    }
    if (!parts.hasConversation(bound)) throw refused(PROJECT_ERRORS.readOnlyCaller, 'the calling session is no longer on this relay');
  }

  // The rights `needed` ([{ right, detail }]), asked one after another: the
  // first refusal ends the call before anything is written. `relay`: where
  // the project lives, for the card.
  async function askRights(call, needed, relay = { name: call.relayName, local: true }) {
    const granted = [];
    let caller = null;
    for (const { right, detail } of needed) {
      const rights = agentRights();
      if (!rights) throw refused(PROJECT_ERRORS.rightRequired, 'agent rights are not available on this relay', { right });
      caller ??= { conversationId: call.conversationId, ...((await getCallerContext(call.conversationId, call.req)) || {}) };
      const decision = await rights.ensureRight({
        right,
        conversationId: call.conversationId,
        callerContext: caller,
        relay,
        detail,
        signal: call.signal,
      });
      if (!decision?.allowed) {
        const code = text(decision?.code) === REMOTE_RELAY_ERROR_CODES.noTurn ? REMOTE_RELAY_ERROR_CODES.noTurn : PROJECT_ERRORS.rightRequired;
        const error = refused(code, text(decision?.error) || `this needs the agent right "${right}"`, { right });
        error.status = 403;
        throw error;
      }
      granted.push(right);
    }
    return granted;
  }

  // The tracker outbox: its sweep starts here, so rows a restart left waiting
  // go out without a call.
  const outbox = registry && client ? parts?.outbox?.() || null : null;
  // The re-check of a pending commit check: its jobs live in the outbox.
  let remote = null;
  let driftWatch = null;
  const recheck = createProjectRecheck({ parts, outbox, remote: () => remote, registry, watch: () => driftWatch, randomUUID, logger });
  // The drift watch of the commits verified `ok` here (its own timer).
  driftWatch = outbox ? (parts?.driftWatch?.() || createProjectDriftWatch({ parts, outbox, deliver: (row, check) => recheck.deliver(row, check), now: parts?.now, logger })) : null;
  // A session's claims end with it, here and on paired relays (held while one does not answer).
  const claims = createProjectClaimRelease({ parts, registry, client, now: parts?.now, logger });
  // create_session's bootstrap refused for a paused project: the owner's card, then once more.
  const holdPaused = createPauseHold({ requestApproval });
  // An inherited link its home has not answered for: settled before a call goes there.
  const linkGate = createProjectLinkGate({
    projectRefs,
    settleSessionRef: (input) => remote.settleSessionRef(input),
    holdPaused,
    getCallerContext,
    localTarget,
    relayEvents: () => parts?.relayEvents?.() || null,
    logger,
  });
  // A turn filed under such a link asks its home again; so does the home's own asking (below).
  onPendingLinkTurn(parts?.database?.() || null, (session) => linkGate.wake(session));
  remote = createProjectRemote({
    linkGate: (call, relay, options) => linkGate.pass(call, relay, options),
    parts,
    registry,
    client,
    relayAccess,
    buildOrigin,
    projectRefs,
    mapRemoteError,
    getCallerContext,
    consumeRateLimit,
    auditWrite,
    askRights,
    checkForVerify: (input) => parts.verifier().checkForVerify(input),
    refusalHint: (check) => parts.verifier().refusalHint?.(check) || '',
    ensureLine,
    randomUUID,
    outbox,
    callerGone: (id) => parts.conversationGone?.(id) ?? false,
    noteVerified: (input) => recheck.noteVerified(input),
    noteClaimed: (input) => claims.noteClaimedThere(input),
    logger,
  });
  outbox?.start();
  if (registry && client && parts?.database?.()) {
    claims.start();
    parts.onStop?.(() => claims.stop());
  }
  parts?.useRulesRefresh?.((homeRelayId, projectId) => remote.readRules(homeRelayId, projectId));

  async function selfName() {
    try {
      return text((await localTarget())?.name) || REMOTE_RELAY_LOCAL_ALIAS;
    } catch {
      return REMOTE_RELAY_LOCAL_ALIAS;
    }
  }

  // A move of this relay's project to a paired relay, and the import of one
  // moved here (its peer paths go past the same gates as the tracker's).
  const move = createProjectMove({ parts, db: parts?.database?.() || null, registry, client, outbox, projectRefs, auditWrite, logger, now: parts?.now });
  const handlers = { ...recheck.handlers, ...move.handlers, ...claims.handlers, ...createProjectActivityHandlers({ parts, repoint: createUsageRepoint({ parts, registry, client, outbox, projectRefs, logger }), logger }), ...createProjectLineageHandlers({ parts, relayAccess }),
    ...createProjectReopenHandlers({ parts, now: parts?.now }),
    // A group attached across a pairing (project-group-links.mjs).
    ...createGroupLinkHandlers({ parts }),
    // The owner's page on a paired relay (project-owner-peer.mjs).
    ...createProjectOwnerPeer({ parts, registry, selfName }) };
  // The home asks about its project: the inherited links to it that wait here are settled with it now.
  const answerActivity = handlers[PROJECT_ACTIVITY_ACTION];
  handlers[PROJECT_ACTIVITY_ACTION] = async (call) => {
    const answer = await answerActivity(call);
    linkGate.wakeHome({ homeRelayId: call?.relayId, projectId: answer?.projectId });
    return answer;
  };
  const peer = createProjectPeer({ parts, registry, selfName, handlers, logger });
  parts?.useCheckAgain?.((actor, project, slice) => recheck.checkAgain(actor, project, slice));
  parts?.useNoteVerified?.((input) => recheck.noteVerified(input));
  parts?.useMove?.({ moveProject: move.moveProject, cancelMove: move.cancelMove, moveState: move.moveState, offerItems: move.offerItems, answerOffer: move.answerOffer });
  outbox?.setLocal?.({ home: () => parts.selfRelayId(), replay: (row) => replayHere(row) });
  if (registry && client) move.start();
  // The paired relays' activity (the warnings and the project page share it),
  // and the warnings' sweep.
  if (registry && client && parts?.useGather && !parts.gather?.()) {
    const groupLinks = createHomeGroupView({ database: () => parts.database?.() || null, service: () => parts.service(), logger });
    // Each relay is asked about its sessions that claim an in-progress slice too.
    const claims = (projectId) => inProgressClaims(parts.service().readProject(projectId, { historyLimit: 0 }));
    parts.useGather(createProjectActivityGather({ registry, client, selfRelayId: () => parts.selfRelayId(), usage: () => parts.usage?.(), groupLinks, movedFrom: (projectId) => move.movedFrom(projectId), claims }));
  }
  if (registry && client) parts?.warnings?.()?.start();
  // Each paired relay scanned once for projects with the same key or name (its own timer).
  if (registry && client && parts?.database?.() && parts.useSameNameScan && !parts.sameNameScan?.()) {
    const scan = createProjectSameNameScan({ parts, registry, client, inbox: () => parts.emit?.(INBOX_REMOTE_CHANGED_EVENT), now: parts.now, logger });
    if (parts.useSameNameScan(scan)) {
      scan.start();
      parts.onStop?.(() => scan.stop());
    }
  }
  // The group-link notices to paired relays (one sender per relay; the
  // group-deleted ones held for a home that does not answer).
  if (registry && client && parts?.groupLinks && !parts.groupLinks().sender()) {
    const sender = createGroupLinkSender({ registry, client, logger });
    if (parts.groupLinks().useSender(sender)) {
      sender.start();
      parts.onStop?.(() => sender.stop());
    }
  }
  if (driftWatch && parts?.useDriftWatch?.(driftWatch)) {
    driftWatch.start();
    parts.onStop(() => driftWatch.stop());
  }

  // ─── This relay ────────────────────────────────────────────────────────────

  async function writeHere(call, action, args) {
    const service = parts.service();
    let view = null;
    if (action === 'update_project' && args.create) {
      const key = normalizeProjectKey(text(args.project));
      let exists = false;
      try {
        service.readProject(key, { historyLimit: 0 });
        exists = true;
      } catch (error) {
        if (!(error instanceof ProjectError) || ![PROJECT_ERRORS.notFound, PROJECT_ERRORS.deleted, PROJECT_ERRORS.moved].includes(error.code)) throw error;
      }
      if (exists) throw refused(PROJECT_ERRORS.keyTaken, `a project with the key "${key}" exists`, { key });
    } else {
      view = await behindMove(service.readProject(args.project, { historyLimit: 0 }));
    }
    const asCaller = actorOf(call, []);
    const plan = planProjectWrite(action, args, view, { caller: { relayId: asCaller.relayId, conversationId: asCaller.conversationId } });
    const rights = await askRights(call, neededRights(plan));
    const check = plan.verify
      ? await parts.verifier().checkForVerify({ conversationId: call.conversationId, repo: plan.verify.repo, targetBranch: plan.verify.targetBranch, commit: plan.verify.commit, signal: call.signal })
      : null;
    // A check of another repository (external evidence) is never the
    // project's commit check: its own key, no re-check, not answered as one.
    const commitCheck = plan.verify?.external ? null : check;
    const externalCheck = plan.verify?.external ? check : null;
    const line = await ensureLine(call.conversationId);
    try {
      executeSteps(service, plan, actorOf(call, rights, line), { writeId: text(randomUUID()), commitCheck, externalCheck }, call.done);
    } catch (error) {
      // A failed check's refusal names the checkout it read here (words only).
      if (error instanceof ProjectError && error.code === PROJECT_ERRORS.commitCheckFailed) {
        error.message = withRefusalHint(error.message, parts.verifier().refusalHint?.(check) || '');
      }
      throw error;
    }
    if (commitCheck) {
      try {
        recheck.noteVerified({ home: parts.selfRelayId(), projectId: plan.state.projectId, sliceId: plan.sliceId, commitCheck, repo: plan.verify.repo, targetBranch: plan.verify.targetBranch, conversationId: call.conversationId, answer: { done: call.done } });
      } catch (error) {
        try { logger?.warn?.(`${LOG_PREFIX} recheck not noted conv=${shortId(call.conversationId)}: ${logCode(error)}`); } catch {}
      }
    }
    const answer = withCommitCheck(writeAnswer(call.relayName, action, plan, call.done), call.done, commitCheck);
    if (action === 'update_project' && args.create && args.repo === undefined) {
      // A new project without a proposed repository: say so, with the
      // session's checkout as a suggestion (its origin, without credentials).
      answer.repoHint = await repoHintFor(parts, call.conversationId);
    }
    return answer;
  }

  // This relay's project while it is moving, or while updates queued then
  // (by an older OAR) still wait: those run first; while the project moves
  // a write is refused with PROJECT_MOVING (503: try again later). Agent
  // writes wait in no queue. Answers the project as it is now.
  async function behindMove(view) {
    const self = parts.selfRelayId();
    const projectId = view.project.id;
    const waits = () => (outbox?.available() ? outbox.waiting(self, projectId) : 0);
    let current = view;
    if (!current.project.moving && waits()) {
      await outbox.drain(self, projectId);
      current = parts.service().readProject(projectId, { historyLimit: 0 });
    }
    if (!current.project.moving && !waits()) return current;
    throw new ProjectError(PROJECT_ERRORS.moving, current.project.moving
      ? 'the project is moving to another relay; try again later'
      : 'updates queued while the project was moving have not all landed yet; try again later', { projectId });
  }

  // An update queued while this relay's project was moving. While it moves
  // the queue waits; once it moved, the rows went with it to the new home
  // (moved in the same transaction; a row that raced it goes now); a move
  // that did not happen leaves the project here, and the row runs here.
  async function replayHere(row) {
    let body = {};
    try {
      body = JSON.parse(row.body_json) || {};
    } catch {}
    const self = parts.selfRelayId();
    const conversationId = text(row.conversation_id);
    const service = parts.service();
    let result;
    try {
      if (parts.conversationGone?.(conversationId)) {
        result = { applied: false, code: REMOTE_RELAY_PROJECT_OUTBOX_CODES.callerGone };
      } else {
        // Asked before the project is read: nothing waits between the read and the write.
        const line = await ensureLine(conversationId);
        const view = service.readProject(row.project_id, { historyLimit: 0 });
        if (view.project.moving) return { stop: 'project' };
        const plan = planProjectWrite(row.action, body.args || {}, view);
        const context = parts.verifier().verifierContext(conversationId);
        const actor = {
          kind: 'agent',
          relayId: self,
          conversationId: context.conversationId || conversationId,
          calledAs: conversationId,
          relayName: '',
          rights: Array.isArray(body.rights) ? body.rights : [],
          lineage: context.lineage,
          lineageUnknown: context.lineageUnknown,
          ...(context.lineageUnknown && text(line?.note) ? { lineageNote: line.note } : {}),
        };
        // External evidence: its check only under its own key, never the project's.
        const commitCheck = !text(body.args?.repo) && body.commitCheck && typeof body.commitCheck === 'object' ? body.commitCheck : null;
        const externalCheck = body.externalCheck && typeof body.externalCheck === 'object' ? body.externalCheck : null;
        const done = [];
        executeSteps(service, plan, actor, { writeId: row.write_id, commitCheck, externalCheck }, done);
        if (commitCheck) {
          try {
            recheck.noteVerified({ home: self, projectId: row.project_id, sliceId: plan.sliceId, commitCheck, repo: body.repo || null, targetBranch: plan.verify?.targetBranch, conversationId, answer: { done } });
          } catch {}
        }
        result = { applied: true, status: 200, done, duplicate: done.length > 0 && done.every((step) => step?.duplicate === true) };
      }
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      if (error.code === PROJECT_ERRORS.moving) return { stop: 'project' };
      const home = text(error.details?.homeRelayId);
      if (error.code === PROJECT_ERRORS.moved && home && home !== self) {
        outbox?.retarget(self, row.project_id, home);
        outbox?.kick();
        return { stop: 'project' };
      }
      result = { applied: false, status: error.status, code: error.code, details: error.details };
    }
    try {
      auditWrite({
        conversationId,
        action: row.action,
        relay: { name: '', id: REMOTE_RELAY_LOCAL_ID },
        session: null,
        outcome: `replay ${shortId(row.write_id)} ${result.applied ? (result.duplicate ? 'duplicate' : 'ok') : result.code}`,
        ok: !!result.applied,
      });
    } catch {}
    return result;
  }

  const rateLimited = (call, retryAfterSeconds) => failure(429, REMOTE_RELAY_ERROR_CODES.rateLimited,
    `Too many remote relay calls from this conversation (at most ${REMOTE_RELAY_LIMITS.callsPerMinute} a minute, ${REMOTE_RELAY_LIMITS.writesPerMinute} of them writes). Try again in ${retryAfterSeconds} s.`,
    { relay: call.relayName, retryAfterSeconds });

  // propose_rule counts and is audited as a write; it changes nothing until the owner decides.
  async function runHere(call, action, args, write) {
    const counted = write || action === 'propose_rule';
    let reply;
    try {
      const retryAfterSeconds = consumeRateLimit(call.conversationId, counted);
      if (retryAfterSeconds !== null && retryAfterSeconds !== undefined) {
        reply = rateLimited(call, retryAfterSeconds);
      } else if (write) {
        reply = { status: 200, body: await writeHere(call, action, args) };
      } else if (action === 'propose_rule') {
        const answer = parts.service().proposeRule(actorOf(call, []), args.project, { text: args.text });
        reply = { status: 200, body: { ok: true, relay: call.relayName, ...proposeRuleAnswer(answer) } };
      } else {
        reply = { status: 200, body: { ok: true, relay: call.relayName, ...readAction(parts.service(), action, args, { warnings: parts.warnings?.(), usage: parts.usage?.(), contributors: parts.contributors?.(), live: parts.live?.(), paired: action === 'read_project' ? await pairedRelayKeys(registry) : null }) } };
      }
    } catch (error) {
      reply = answerError(call, action, error, write);
    }
    if (counted) {
      const ok = reply.status === 200;
      try {
        auditWrite({
          conversationId: call.conversationId,
          action,
          relay: { name: call.relayName, id: REMOTE_RELAY_LOCAL_ID },
          session: null,
          outcome: ok ? 'ok' : text(reply.body?.code) || String(reply.status),
          ok,
        });
      } catch {}
    }
    return reply;
  }

  // An import session's calls on its draft (project-import.mjs).
  const imports = createProjectImportTool({
    parts,
    importerOf: (id) => projectRefs?.importerOf?.(id) || '',
    consumeRateLimit,
    auditWrite: (entry) => auditWrite(entry),
    answerError: (...a) => answerError(...a),
    rateLimited,
    randomUUID,
  });

  function answerError(call, action, error, write) {
    if (error instanceof ProjectError) return projectRefusal(call.relayName, error, write, call.done);
    try {
      logger?.warn?.(`${LOG_PREFIX} ${action} failed conv=${shortId(call.conversationId)}: ${logCode(error)}`);
    } catch {}
    return failure(500, REMOTE_RELAY_ERROR_CODES.internal, INTERNAL_TEXT, {
      relay: call.relayName,
      ...(write ? { details: { done: call.done } } : {}),
    });
  }

  // ─── Where the project lives ───────────────────────────────────────────────

  function selfRelayId() {
    try {
      return parts.selfRelayId();
    } catch {
      return '';
    }
  }

  // { local } | { all } | { relay } (a paired relay's entry) | { failure }.
  async function projectRelay(call, action, args) {
    const named = text(args?.relay);
    if (!named) {
      let own = null;
      try {
        own = projectRefs?.read?.(call.conversationId) || null;
      } catch {}
      if (!own || own.homeRelayId === selfRelayId()) return { local: true };
      const entry = ((await registry?.list?.()) || []).find((item) => text(item?.relayId) === own.homeRelayId && !item.identityHold);
      if (entry) return { relay: entry };
      return {
        failure: failure(409, REMOTE_RELAY_ERROR_CODES.projectHomeUnpaired,
          'This session\'s project lives on a relay that is not paired with this one now. Name relay ("this" or a relay from list_relays) to work on another project. Nothing was read or changed.',
          { relay: call.relayName, details: { homeRelayId: own.homeRelayId, projectId: own.projectId } }),
      };
    }
    const query = named.replace(/^@/, '').toLowerCase();
    if (query === REMOTE_RELAY_PROJECT_ALL) {
      if (action === 'list_projects') return { all: true };
      return { failure: failure(400, REMOTE_RELAY_ERROR_CODES.invalidInput, `relay "${REMOTE_RELAY_PROJECT_ALL}" works with list_projects only: name the relay of the project for ${action}. Nothing was read or changed.`) };
    }
    if (query === REMOTE_RELAY_LOCAL_ALIAS) return { local: true };
    const resolved = await registry?.resolve?.(named);
    if (resolved?.relay) return { relay: resolved.relay };
    if (resolved?.error !== 'ambiguous' && query === call.relayName.toLowerCase()) return { local: true };
    const names = ((await registry?.list?.()) || []).map((entry) => text(entry?.name)).filter(Boolean);
    const known = [`"${REMOTE_RELAY_LOCAL_ALIAS}" (this relay)`, ...names.map((name) => `"${name}"`)].join(', ');
    return {
      failure: failure(404, REMOTE_RELAY_ERROR_CODES.unknown,
        resolved?.error === 'ambiguous'
          ? `"${named}" names more than one paired relay; use its full name (${known}). Nothing was read or changed.`
          : `No relay is called "${named}"; the relays are ${known}. Nothing was read or changed.`,
        { relay: named }),
    };
  }

  // A relay-ask service refusal (relay-ask-service.mjs codes), as the ask action answers it.
  const ASK_REFUSALS = Object.freeze({
    invalid: [400, REMOTE_RELAY_ERROR_CODES.invalidInput],
    limit: [409, REMOTE_RELAY_ERROR_CODES.questionLimit],
    unavailable: [503, REMOTE_RELAY_ERROR_CODES.unsupported],
  });
  const STUB_NOTE = 'The user sees the question as a card in your session and in the Inbox, and the stub as a planned slice of the project\'s parked milestone. '
    + 'Their answer is written into the slice (read_project shows it under stub) and reaches you as a relay event question_answered, as with any ask.';

  /**
   * ask { stub: true, project }: the caller's own card, its question and
   * detail filed at once as a plan stub of a project on this relay (a
   * planned slice of its first parked milestone, keyed ps-NNNN; the service's
   * fileStub). The owner's answer is written into the slice when it comes
   * (answerStub, from the relay-ask service). Counted and audited as a write.
   */
  async function runStub(call, args) {
    needWriter(call);
    if (text(args.session)) throw refused(PROJECT_ERRORS.invalid, 'a plan stub is your own question: leave session out');
    const where = await projectRelay(call, 'ask', { relay: args.relay || REMOTE_RELAY_LOCAL_ALIAS });
    if (where.failure) return where.failure;
    if (!where.local) throw refused(PROJECT_ERRORS.invalid, 'a plan stub is filed into a project on this relay: ask it from a session here, or leave relay out');
    const retryAfterSeconds = consumeRateLimit(call.conversationId, true);
    if (retryAfterSeconds !== null && retryAfterSeconds !== undefined) return rateLimited(call, retryAfterSeconds);
    let reply;
    try {
      if (!relayAsks?.isAvailable?.()) {
        return failure(503, REMOTE_RELAY_ERROR_CODES.unsupported, 'Questions that don\'t block are not available on this relay right now (see its server log). Nothing was asked or filed.', { relay: call.relayName });
      }
      const service = parts.service();
      const project = text(args.project);
      const filed = { question: args.question, detail: args.detail || '' };
      const rights = await askRights(call, [{ right: PROJECT_RIGHTS.slices, detail: `${project}: a plan stub` }]);
      const actor = actorOf(call, rights);
      service.fileStub(actor, project, filed, { dryRun: true });
      const caller = (await getCallerContext(call.conversationId, call.req)) || {};
      let ask;
      try {
        ask = relayAsks.create({
          conversationId: call.conversationId,
          createdBy: call.conversationId,
          question: args.question,
          options: args.options || [],
          recommendation: args.recommendation || '',
          detail: args.detail || '',
          urgency: args.urgency || 'normal',
          queueId: caller.processingRowId || null,
        });
      } catch (error) {
        const mapped = ASK_REFUSALS[text(error?.code)];
        if (!mapped) throw error;
        return failure(mapped[0], mapped[1], `${text(error.message)} Nothing was asked or filed.`, { relay: call.relayName });
      }
      let stub;
      try {
        stub = service.fileStub(actor, project, { ...filed, askId: ask.id });
      } catch (error) {
        // No card without its stub.
        try { relayAsks.withdraw(ask.id, { byConversationId: call.conversationId }); } catch {}
        throw error;
      }
      reply = {
        status: 200,
        body: {
          ok: true,
          relay: call.relayName,
          summary: `ask → ${call.relayName}: question ${ask.id} pending, plan stub ${stub.key} filed`,
          question_id: ask.id,
          status: 'pending',
          question: ask,
          stub: { key: stub.key, number: stub.number, sliceId: stub.sliceId, milestoneId: stub.milestoneId, project },
          note: STUB_NOTE,
        },
      };
    } catch (error) {
      reply = answerError(call, 'ask', error, true);
    }
    try {
      auditWrite({ conversationId: call.conversationId, action: 'ask', relay: { name: call.relayName, id: REMOTE_RELAY_LOCAL_ID }, session: null, outcome: reply.status === 200 ? 'ok stub' : text(reply.body?.code) || String(reply.status), ok: reply.status === 200 });
    } catch {}
    return reply;
  }

  /**
   * One project action, its arguments checked by the contract. Resolves to
   * `{ status, body }`; never throws.
   */
  async function run({ conversationId, action, args = {}, req = null, signal } = {}) {
    const write = isRemoteRelayTrackerWriteAction(action);
    const call = { conversationId: text(conversationId), req, signal, relayName: REMOTE_RELAY_LOCAL_ALIAS, done: [] };
    try {
      call.relayName = await selfName();
      if (action === 'ask') return await runStub(call, args || {});
      if (write || action === 'propose_rule') needWriter(call);
      const where = await projectRelay(call, action, args || {});
      const imported = where.failure || where.all ? null : await imports.run(call, action, args || {}, { write, here: !!where.local });
      if (imported) return imported;
      if (where.failure) return where.failure;
      if (where.relay) return await remote.run(call, action, args || {}, where.relay);
      if (where.all) {
        const retryAfterSeconds = consumeRateLimit(call.conversationId, false);
        if (retryAfterSeconds !== null && retryAfterSeconds !== undefined) {
          return failure(429, REMOTE_RELAY_ERROR_CODES.rateLimited, `Too many remote relay calls from this conversation. Try again in ${retryAfterSeconds} s.`, { relay: call.relayName, retryAfterSeconds });
        }
        return await remote.listAll(call, call.relayName);
      }
    } catch (error) {
      return answerError(call, action, error, write);
    }
    return runHere(call, action, args || {}, write);
  }

  return {
    handles,
    run,
    settleSessionRef: async (input) => milestoneSettled(input?.args, await remote.settleSessionRef(input)),
    holdPaused,
    // The link a new session inherited, settled with its home in the background (project-link-gate.mjs).
    settleLink: (session, creator) => linkGate.settle(session, creator),
    peer: (input) => peer.handle(input),
    // An archived or deleted session gives its claims back (the lifecycle routes call it). Never throws.
    noteConversationGone: (conversationId, options) => claims.noteConversationGone(conversationId, options),
    // A session's line asked of its creating relay when it has none (create_session's origin). Never throws.
    ensureLine,
    // The owner's "Check again" of a slice's pending commit check (its route reaches it through parts).
    checkAgain: (actor, project, slice) => recheck.checkAgain(actor, project, slice),
    // The person's move of a project to a paired relay (no route yet).
    moveProject: (actor, project, options) => move.moveProject(actor, project, options),
    cancelMove: (actor, project) => move.cancelMove(actor, project),
  };
}

'use strict';

// A project write as steps, and this relay's project tracker for the agents
// of a paired relay.
//
// planProjectWrite turns update_project or update_slice into steps from the
// project as read (`view`); executeSteps runs them, one write id each. This
// relay's own relay_tool (project-tool.mjs) plans and runs them here. For a
// project on a paired relay the caller plans them only to ask its own rights
// (project-remote.mjs); that relay reads the project again, plans again and
// runs them (createProjectPeer).
//
// createProjectPeer answers POST /api/remote-projects/…: only for a current
// pairing's key, and only while the inbound switch is on, both before
// anything is looked up; a tracker action also within this relay's own
// permission for that pairing. Who writes comes from the key (its relay) and the
// bound origin (the session there); the arguments are checked again here.
// The rights the caller's relay granted come as `projectRightsAllowed`, its
// commit check as `commitCheck` (a check of another repository, external
// evidence, as `externalCheck`), and its write id is kept apart from every
// other relay's. It never calls another relay. Its log lines carry ids, the
// action and the outcome only.

import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_PERMISSIONS,
  REMOTE_RELAY_PROJECT_LIMITS,
  REMOTE_OWNER_WRITE_ID_MARK,
  isRemoteRelayTrackerWriteAction,
  normalizeRemoteRelayPermission,
  remoteRelayActionPermission,
  remoteRelayPermissionAllows,
  validateRemoteRelayToolInput,
} from '../../shared/remote-relay-contract.mjs';
import { failure, shortId } from './remote-relay-replies.mjs';
import {
  LINEAGE_MAX,
  PROJECT_ERRORS,
  PROJECT_LIMITS,
  PROJECT_RIGHTS,
  ProjectError,
  normalizeCommit,
  normalizeProjectKey,
  normalizeRepo,
  normalizeTargetBranch,
  OWNER_ONLY_MOVE_TEXT,
  ownerOnlyMove,
  readLineage,
  sliceTransitionRule,
} from './project-service.mjs';
import { sliceTargetBranch } from './project-slice-target.mjs';
import { externalCheckRepo, isProjectRepo, readExternalEvidence } from './project-external-evidence.mjs';
import { currentPeerPairing, principalOf } from './relay-principal.mjs';
import { pairedRelayKeys } from './project-usage.mjs';
import { takeCallSnapshot } from './project-usage-snapshot.mjs';
import { ownerOpsFor, sessionStripper } from './project-owner-page.mjs';
import {
  REMOTE_INBOUND_DISABLED_RESPONSE,
  readRemoteRelayRequest,
  remoteRelayInboundEnabled,
} from './remote-relay-inbound.mjs';

const LOG_PREFIX = '[remote-relays]';
const HISTORY_SHOWN = 20;
const SLICE_ID_PREFIX = 'slc_';
const LOG_CODE_RE = /^[A-Za-z0-9_.-]{1,60}$/;
const RIGHT_ORDER = [PROJECT_RIGHTS.projects, PROJECT_RIGHTS.slices, PROJECT_RIGHTS.milestones];
// A paired relay's write id: a UUID, or short printable text.
const PEER_WRITE_ID_RE = /^[\x21-\x7e]{1,120}$/;
const INTERNAL_TEXT = 'The project action failed on this relay; see its server log. Steps it reports as done stay done.';

// The permission this relay's pairing must give for each action beyond the
// tracker's own (createProjectPeer's `handlers`). null: none, the handler
// itself answers only on the caller's own claims, moves and projects
// (group_link: the caller's own mirror rows, and the groups attached under
// its own relay id), or (owner_page, owner_write) checks the entry's level
// itself. One not listed here needs "full".
export const PEER_HANDLER_PERMISSION = Object.freeze({
  check_commit: 'read',
  project_activity: 'read',
  session_lineage: 'read',
  commit_check_result: 'prompt',
  release_claims: null,
  import_project: null,
  move_status: null,
  move_check: null,
  project_reopened: null,
  owner_page: null,
  owner_write: null,
  group_link: null,
});

/** What `action` needs of the pairing's permission: a level, or null for none. */
export function peerActionPermission(action, extra = false) {
  if (!extra) return remoteRelayActionPermission(action) ?? null;
  return Object.prototype.hasOwnProperty.call(PEER_HANDLER_PERMISSION, action) ? PEER_HANDLER_PERMISSION[action] : 'full';
}

// read < prompt < full, the contract's order (remoteRelayPermissionAllows).
function permissionCovers(permission, needed) {
  return REMOTE_RELAY_PERMISSIONS.indexOf(permission) >= REMOTE_RELAY_PERMISSIONS.indexOf(needed);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function clip(value, max = 80) {
  const out = text(value);
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

function sentence(message) {
  const out = text(message) || 'refused';
  return `${out.charAt(0).toUpperCase()}${out.slice(1)}${/[.!?]$/.test(out) ? '' : '.'}`;
}

export function refused(code, message, details = {}) {
  return new ProjectError(code, message, details);
}

export function logCode(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (LOG_CODE_RE.test(code)) return code;
  const name = typeof error?.name === 'string' ? error.name : '';
  return LOG_CODE_RE.test(name) ? name : 'error';
}

// A project the caller may not write to now, as the service would refuse it.
// An import session writes to its own draft (`importing`).
export function writable(project, importing = false) {
  const where = { projectId: project.id };
  if (project.moving) throw refused(PROJECT_ERRORS.moving, 'the project is moving to another relay; try again later', where);
  if (project.archived) throw refused(PROJECT_ERRORS.archived, 'the project is archived (read-only)', where);
  if (project.state === 'draft' && !importing) throw refused(PROJECT_ERRORS.draft, 'the project is a draft the owner has not confirmed', where);
  if (project.state === 'done') throw refused(PROJECT_ERRORS.done, 'the project is done', where);
}

function readable(view, importing = false) {
  if (view.project.state === 'draft' && !importing) {
    throw refused(PROJECT_ERRORS.draft, 'the project is a draft the owner has not confirmed', { projectId: view.project.id });
  }
}

export function findSliceIn(view, ref) {
  const wanted = text(ref);
  const byId = wanted.toLowerCase().startsWith(SLICE_ID_PREFIX);
  for (const milestone of view.milestones) {
    for (const slice of milestone.slices) {
      if (byId ? slice.id.toLowerCase() === wanted.toLowerCase() : slice.key === wanted) return slice;
    }
  }
  throw refused(PROJECT_ERRORS.sliceNotFound, 'no such slice in this project', { slice: wanted });
}

/**
 * An update_slice depends_on list checked against `view` as the service
 * refuses it (too many, not a slice of the project, itself, a cycle), before
 * any step of the call runs: a refused list leaves the slice as it was.
 */
export function checkDependsOnIn(view, slice, refs) {
  if (!Array.isArray(refs)) return [];
  if (refs.length > PROJECT_LIMITS.dependsOn) throw refused(PROJECT_ERRORS.tooLong, `at most ${PROJECT_LIMITS.dependsOn} dependencies`, { field: 'dependsOn' });
  const all = view.milestones.flatMap((milestone) => milestone.slices);
  const ids = [];
  for (const ref of refs) {
    // As the service matches them: an id exactly, a key in any case.
    const wanted = text(ref);
    const byId = wanted.toLowerCase().startsWith(SLICE_ID_PREFIX);
    const row = all.find((other) => (byId ? other.id === wanted : String(other.key).toLowerCase() === wanted.toLowerCase()));
    if (!row) throw refused(PROJECT_ERRORS.sliceNotFound, 'no such slice in this project', { slice: text(ref) });
    if (row.id === slice.id) throw refused(PROJECT_ERRORS.dependency, 'a slice cannot depend on itself', { slice: row.id });
    if (!ids.includes(row.id)) ids.push(row.id);
  }
  const graph = new Map(all.map((other) => [other.id, other.id === slice.id ? ids : other.dependsOn || []]));
  const seen = new Set();
  const stack = [...ids];
  while (stack.length) {
    const next = stack.pop();
    if (next === slice.id) throw refused(PROJECT_ERRORS.dependency, 'the dependencies would make a cycle', { slice: slice.id });
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(graph.get(next) || []));
  }
  return ids;
}

/** A step's rights: its `rights` list, else its one `right` (or none). */
export function stepRights(step) {
  if (Array.isArray(step.rights)) return step.rights.filter(Boolean);
  return step.right ? [step.right] : [];
}

// The steps a paired relay's agent never takes here, whatever rights its
// relay granted: closing a milestone and changing the project's settings
// (its name or goal) stay the owner's. This relay's own agents keep them
// with their rights; parking, a repository proposal and a new project are
// not among them.
export const PEER_OWNER_STEPS = Object.freeze(new Set(['close_milestone', 'update']));

/** The first step of a plan a paired relay's agent may not take, or null. */
export function peerOwnerStep(plan) {
  return plan.steps.find((step) => PEER_OWNER_STEPS.has(step.step)) || null;
}

/** Refuses a plan with such a step (PROJECT_OWNER_ONLY); nothing was done. */
export function refusePeerOwnerStep(plan) {
  const ownerStep = peerOwnerStep(plan);
  if (!ownerStep) return;
  const what = ownerStep.step === 'close_milestone' ? 'closing a milestone' : 'changing the project\'s name or goal';
  throw refused(PROJECT_ERRORS.ownerOnly, `${what} is the owner's alone: an agent of a paired relay never does it on the project's home, whatever rights its relay granted`, { step: ownerStep.step });
}

/**
 * Refuses an agent's move of `slice` to `state` that the owner alone makes,
 * with the service's code and words (PROJECT_OWNER_ONLY); nothing was done.
 */
export function refuseOwnerOnlyMove(slice, state) {
  if (!state || !ownerOnlyMove(slice.state, state)) return;
  throw refused(PROJECT_ERRORS.ownerOnly, OWNER_ONLY_MOVE_TEXT, { sliceId: slice.id, state: slice.state, ...(slice.version !== undefined ? { version: slice.version } : {}) });
}

/** The rights a plan's steps need, in a fixed order: [{ right, detail }]. */
export function neededRights(plan) {
  const byRight = new Map();
  for (const step of plan.steps) {
    for (const right of stepRights(step)) {
      const list = byRight.get(right) || [];
      if (!list.includes(step.what)) list.push(step.what);
      byRight.set(right, list);
    }
  }
  return RIGHT_ORDER
    .filter((right) => byRight.has(right))
    .map((right) => ({ right, detail: clip(`${plan.where}: ${byRight.get(right).join(', ')}`, 200) }));
}

// A rule proposal's text is for the owner: the history agents read keeps
// that there was one, not what it said (an added rule is in the rules).
const RULE_TEXT_HIDDEN = new Set(['rule.propose', 'rule.dismiss']);

function agentHistory(history) {
  return (Array.isArray(history) ? history : []).map((row) => {
    if (!RULE_TEXT_HIDDEN.has(row?.action) || !isPlainObject(row.after)) return row;
    const { text: _text, ...after } = row.after;
    return { ...row, after };
  });
}

/** propose_rule's answer: what was filed, and who decides. */
export function proposeRuleAnswer(answer) {
  return {
    projectId: answer.projectId,
    proposalId: answer.proposalId,
    status: 'pending',
    note: 'The owner decides on it in the Inbox (add, edit or dismiss); read_project shows the rules as they are.',
  };
}

/**
 * A read action's answer from `service`, without `ok` and `relay`.
 * `warnings` (project-warnings.mjs) adds each list row's count and
 * read_project's warnings; `usage` (project-usage.mjs) read_project's usage,
 * with the kept answers of `paired` relays only (their keys, when known);
 * `live` (project-live-activity.mjs) the sessions at work now, as `activity` per
 * slice and milestone and `agentsActive` per milestone; `strip` a paired relay's read.
 */
export function readAction(service, action, args, { importing = '', warnings = null, usage = null, contributors = null, live = null, paired = null, strip = (value) => value } = {}) {
  // Each slice's contributors (project-contributors.mjs), from this relay's
  // records and the paired relays' kept answers (those paired now, when known).
  const withContributors = (view) => strip(live ? live.attach(worked(view)) : worked(view));
  const worked = (view) => {
    if (!contributors) return view;
    let peers = [];
    try {
      peers = (usage?.keptPeers(view.project.id) || [])
        .filter((entry) => !Array.isArray(paired) || paired.includes(entry.relayId))
        .map((entry) => ({ relayId: entry.relayId, sessions: entry.usage.sessions }));
    } catch {
      peers = [];
    }
    return contributors.attach(view, { peers });
  };
  if (action === 'list_projects') {
    const { projects, totals } = service.listProjects();
    return {
      projects: projects.filter((row) => row.state !== 'draft' && !row.archived)
        .map(({ archived: _archived, ...row }) => (warnings ? { ...row, warnings: warnings.countOf(row.id) } : row)),
      totals,
    };
  }
  if (action === 'read_project') {
    if (args.slice) {
      const read = service.readProject(args.project, { historyLimit: 0 });
      readable(read, !!importing && read.project.id === importing);
      return sliceRead(withContributors(warnings ? warnings.attach(read) : read), args.slice);
    }
    const compact = args.view === 'compact';
    const read = service.readProject(args.project, { historyLimit: compact ? 0 : HISTORY_SHOWN, ...(args.milestone ? { milestone: args.milestone } : {}) });
    readable(read, !!importing && read.project.id === importing);
    const view = withContributors(warnings ? warnings.attach(read) : read);
    if (compact) return compactRead(view, { states: args.states });
    // The usage of the whole project, its lines limited to the milestone asked for.
    const whole = args.milestone ? service.readProject(view.project.id, { historyLimit: 0 }) : read;
    const counted = usage?.forRead({ view: whole, homeRelayId: String(service.selfRelayId || ''), milestone: args.milestone ? view.milestones[0]?.id || null : null, pairedRelayIds: paired }) || null;
    return withSizeNote({ ...view, history: agentHistory(view.history), pendingVerifications: strip(service.pendingVerifications(view.project.id).verifications), ...(counted ? { usage: counted } : {}) }, args);
  }
  const found = strip(service.nextSlice(args.project));
  if (found.draft) throw refused(PROJECT_ERRORS.draft, 'the project is a draft the owner has not confirmed', { projectId: found.projectId });
  return { projectId: found.projectId, slice: found.slice, blocked: found.blocked, releaseGroup: found.releaseGroup ?? null };
}

/**
 * A full read longer than a tool result holds says so first (sizeNote),
 * naming the compact view and the read of one milestone. The answer stays
 * whole.
 */
function withSizeNote(answer, args) {
  const limit = REMOTE_RELAY_PROJECT_LIMITS.readFullMaxChars;
  const size = JSON.stringify(answer).length;
  if (size <= limit) return answer;
  const one = args.milestone ? 'a smaller milestone' : 'milestone "<key>" for one milestone in full';
  return {
    sizeNote: `This answer is ${size} characters, over the ${limit} a tool result holds, so it may come cut. `
      + `read_project with view "compact" lists every milestone and slice briefly (states [...] narrows it); ${one}.`,
    ...answer,
  };
}

const COMPACT_CLAIMED_STATES = new Set(['in_progress', 'implemented']);

/**
 * read_project with slice, from a full view (warnings attached): the
 * project's head, the slice's milestone, and that one slice in full (its
 * links, its dependencies with their key and state, its claimer). No other
 * slice, no history, no usage. An unknown slice throws PROJECT_SLICE_NOT_FOUND.
 */
export function sliceRead(view, ref) {
  const slice = findSliceIn(view, ref);
  const milestone = view.milestones.find((item) => item.slices.includes(slice));
  const byId = new Map(view.milestones.flatMap((item) => item.slices).map((item) => [item.id, item]));
  const project = view.project || {};
  const claimed = COMPACT_CLAIMED_STATES.has(slice.state) && isPlainObject(slice.claimed) ? slice.claimed : null;
  return {
    view: 'slice',
    project: {
      id: project.id,
      key: project.key,
      name: project.name,
      state: project.state,
      ...(project.pausedUntil ? { pausedUntil: project.pausedUntil } : {}),
      ...(project.moving ? { moving: true } : {}),
      ...(project.archived ? { archived: true } : {}),
      version: project.version,
    },
    milestone: { id: milestone.id, key: milestone.key, title: milestone.title, state: milestone.state },
    slice: {
      ...slice,
      ...(claimed ? { claimer: { session: claimed.conversationId || null, relay: claimed.relayName || claimed.relayId || null } } : {}),
      dependencies: (Array.isArray(slice.dependsOn) ? slice.dependsOn : []).map((id) => ({ id, key: byId.get(id)?.key ?? null, state: byId.get(id)?.state ?? null })),
      links: (Array.isArray(view.links) ? view.links : []).filter((link) => link.sliceId === slice.id),
    },
  };
}

/**
 * read_project's compact view of a full one (warnings attached): per
 * milestone its id, key, title, state and slice counts by state; per slice
 * its id, key, title, state, claimer (in progress or implemented) and
 * warning kinds. `states` keeps only the slices in those states; the counts
 * count them all. No notes, links, history or usage.
 */
export function compactRead(view, { states = null } = {}) {
  const wanted = Array.isArray(states) && states.length ? new Set(states) : null;
  const kinds = {};
  for (const warning of Array.isArray(view?.warnings) ? view.warnings : []) kinds[warning.kind] = (kinds[warning.kind] || 0) + 1;
  const project = view?.project || {};
  return {
    view: 'compact',
    project: {
      id: project.id,
      key: project.key,
      name: project.name,
      state: project.state,
      ...(project.pausedUntil ? { pausedUntil: project.pausedUntil } : {}),
      ...(project.moving ? { moving: true } : {}),
      version: project.version,
    },
    progress: view?.progress ?? null,
    currentMilestone: view?.currentMilestone ?? null,
    ...(wanted ? { states: [...wanted] } : {}),
    warnings: { count: Object.values(kinds).reduce((sum, n) => sum + n, 0), kinds },
    // Release groups briefly: what holds a close is in the full view's `open`.
    ...(Array.isArray(view?.releaseGroups) && view.releaseGroups.length ? {
      releaseGroups: view.releaseGroups.map((group) => ({
        id: group.id,
        key: group.key,
        title: group.title,
        state: group.state,
        version: group.version,
        merged: group.merged,
        open: Array.isArray(group.open) ? group.open.map((slice) => slice.key) : [],
        ...(group.release ? { release: { releaseVersion: group.release.releaseVersion, commit: group.release.commit, tag: group.release.tag } } : {}),
      })),
    } : {}),
    milestones: (Array.isArray(view?.milestones) ? view.milestones : []).map((milestone) => {
      const slices = Array.isArray(milestone.slices) ? milestone.slices : [];
      const counts = { total: slices.length };
      for (const slice of slices) counts[slice.state] = (counts[slice.state] || 0) + 1;
      return {
        id: milestone.id,
        key: milestone.key,
        title: milestone.title,
        state: milestone.state,
        counts,
        slices: slices.filter((slice) => !wanted || wanted.has(slice.state)).map(compactSlice),
      };
    }),
  };
}

function compactSlice(slice) {
  const claimed = COMPACT_CLAIMED_STATES.has(slice.state) && isPlainObject(slice.claimed) ? slice.claimed : null;
  const warningKinds = [...new Set((Array.isArray(slice.warnings) ? slice.warnings : []).map((warning) => warning.kind))];
  return {
    id: slice.id,
    key: slice.key,
    title: slice.title,
    state: slice.state,
    version: slice.version,
    ...(claimed ? { claimer: { session: claimed.conversationId || null, relay: claimed.relayName || claimed.relayId || null } } : {}),
    ...(warningKinds.length ? { warnings: warningKinds } : {}),
    // How many sessions worked on it (the full view lists them).
    ...(Array.isArray(slice.contributors) && slice.contributors.length ? { contributors: slice.contributors.length } : {}),
    ...(slice.awaitingOwner ? { awaitingOwner: true } : {}),
    ...(slice.updatePending ? { updatePending: true } : {}),
    ...(isPlainObject(slice.merged) ? { merged: { commit: slice.merged.commit, branch: slice.merged.branch, check: slice.merged.check?.result || 'none', ...(slice.merged.external ? { external: slice.merged.external.repo } : {}) } } : {}),
    ...(slice.targetBranch ? { targetBranch: slice.targetBranch } : {}),
    ...(slice.releaseGroupId ? { releaseGroupId: slice.releaseGroupId } : {}),
    // A plan stub: its number and whether the owner answered (the full view has the card's text).
    ...(isPlainObject(slice.stub) ? { stub: { number: slice.stub.number, answered: !!slice.stub.answeredAt } } : {}),
  };
}

/**
 * update_project or update_slice as steps, from `view` (the project as
 * read; null for a new project): { where, steps, state, sliceId, verify }.
 * Each step is { step, right, what, apply(service, actor, opts, extra) };
 * `verify` ({ repo, commit }) when an agent's `verified` needs the commit
 * check of its relay. Throws the ProjectError the service would.
 * `importing`: an import session's write to its own draft; a draft takes no
 * repository proposal, so its repo and branch come back in `ignored`.
 */
export function planProjectWrite(action, args, view, { importing = false, caller = null } = {}) {
  const state = { projectId: view?.project?.id || null };
  const target = () => state.projectId;
  const steps = [];
  if (action === 'update_slice') {
    const project = view.project;
    writable(project, importing);
    // The commit as the service would refuse it, before any commit check runs.
    normalizeCommit(args.commit);
    const slice = findSliceIn(view, args.slice);
    // External evidence (repo): the commit lives in that repository; its
    // check comes as externalCheck and goes to the service as that, never as
    // the project's. A commitCheck given with it is dropped, and an
    // externalCheck given without repo is never taken.
    const external = text(args.repo) ? { repo: args.repo, branch: args.branch, note: args.check_note } : null;
    // The project's own repository is never external: refused before any check runs.
    if (external && isProjectRepo(args.repo, project.repo?.url)) {
      throw refused(PROJECT_ERRORS.invalid, 'repo is this project\'s own repository: book the commit without repo, so the project\'s own check runs', { field: 'repo' });
    }
    const checkAs = ({ commitCheck = null, externalCheck = null }) => {
      if (external) return externalCheck ? { externalCheck } : {};
      return commitCheck ? { commitCheck } : {};
    };
    // `verified` again on a verified slice whose commit check is pending: a
    // re-check of the verified commit, pinned to that verification.
    const recheck = external ? null : recheckOf(args, slice, project);
    // The version the agent read guards the first step that changes the
    // slice; the steps after it see the version that step made.
    let guard = args.version ?? null;
    const versioned = (opts) => {
      const out = guard === null ? opts : { ...opts, version: guard };
      guard = null;
      return out;
    };
    // The slice's own target branch first: a check in the same call runs on
    // the branch it sets ("" or null: the project's again).
    const targetBranch = args.target_branch === undefined ? sliceTargetBranch(slice) || null : normalizeTargetBranch(args.target_branch);
    if (args.target_branch !== undefined) {
      steps.push({ step: 'target_branch', right: PROJECT_RIGHTS.slices, what: 'change its target branch', apply: (service, actor, opts) => service.editSlice(actor, project.id, slice.id, { targetBranch }, versioned(opts)) });
    }
    // The whole list of its dependencies, checked here before any step runs
    // (other projects' slices, itself, a cycle) and set before the state: a
    // `verified` in the same call notes the open dependencies of the new list.
    if (args.depends_on !== undefined) {
      checkDependsOnIn(view, slice, args.depends_on);
      steps.push({ step: 'depends_on', right: PROJECT_RIGHTS.slices, what: 'change its dependencies', apply: (service, actor, opts) => service.editSlice(actor, project.id, slice.id, { dependsOn: args.depends_on }, versioned(opts)) });
    }
    if (args.state) {
      // The right is read from the state seen now; the service checks it
      // again against the state it finds when it writes.
      const rule = args.state === slice.state ? null : sliceTransitionRule(slice.state, args.state);
      const correction = correctsEvidence(args, slice, caller);
      steps.push({
        step: 'state',
        right: rule?.who === 'slices' || correction ? PROJECT_RIGHTS.slices : null,
        what: correction ? 'correct another session\'s implemented commit or branch' : args.state === 'dropped' ? 'drop it' : 'take it back',
        apply: (service, actor, opts, checks = {}) => service.setSliceState(actor, project.id, slice.id, {
          state: args.state,
          note: args.note,
          commit: args.commit,
          branch: args.branch,
          checkNote: args.check_note,
          ...(external ? { external } : {}),
        }, { ...versioned(opts), ...checkAs(checks), ...(recheck ? { recheckOf: recheck.verifiedAt } : {}) }),
      });
    }
    // A merged mark (never with state: the contract refuses both at once).
    const merged = isPlainObject(args.merged) ? args.merged : null;
    if (merged) {
      normalizeCommit(merged.commit);
      steps.push({
        step: 'merged',
        right: PROJECT_RIGHTS.slices,
        what: 'mark it merged',
        apply: (service, actor, opts, checks = {}) => service.markMerged(actor, project.id, slice.id, { commit: merged.commit, ...(external ? { external } : {}) },
          { ...versioned(opts), ...checkAs(checks) }),
      });
    }
    if (args.notes !== undefined) {
      steps.push({ step: 'notes', right: PROJECT_RIGHTS.slices, what: 'change its notes', apply: (service, actor, opts) => service.editSlice(actor, project.id, slice.id, { notes: args.notes }, versioned(opts)) });
    }
    // milestone: the same move_slice step as slices.move, with its rights;
    // the slice's version guards it like the other steps.
    if (args.milestone !== undefined) {
      const [move] = moveSteps({ slices: { move: [{ slice: slice.id, milestone: args.milestone, after: args.after }] } }, view, () => project.id);
      steps.push({ ...move, apply: (service, actor, opts) => move.apply(service, actor, versioned(opts)) });
    }
    if (args.append_note !== undefined) {
      steps.push({ step: 'append_note', right: null, apply: (service, actor, opts) => service.appendSliceNote(actor, project.id, slice.id, args.append_note, opts) });
    }
    if (args.link) {
      steps.push({
        step: 'link',
        right: null,
        apply: (service, actor, opts) => service.addLink(actor, project.id, { kind: args.link.kind, ref: args.link.ref, title: args.link.title, slice: slice.id }, opts),
      });
    }
    const verifies = !external && args.state === 'verified' && slice.state === 'implemented' && !!project.repo && !!text(args.commit);
    // External: checked only on a remote URL with a branch (a name never is).
    const externalRepo = external ? externalCheckRepo(readExternalEvidence(external).value) : null;
    const externalCommit = text(args.state ? args.commit : merged?.commit);
    // Every check of the slice's commit runs on its own target branch when
    // it names one (project-slice-target.mjs), else on the project's.
    const on = { repo: project.repo, targetBranch };
    return {
      where: `slice "${clip(slice.key)}" of project "${clip(project.key)}"`,
      steps,
      state,
      sliceId: slice.id,
      verify: external ? (externalRepo && externalCommit ? { repo: externalRepo, targetBranch: null, commit: externalCommit, external: true } : null)
        : verifies ? { ...on, commit: args.commit }
        : recheck ? { ...on, commit: recheck.commit }
          : merged && project.repo && text(merged.commit) ? { ...on, commit: merged.commit, merged: true }
            : null,
    };
  }
  if (args.propose !== undefined) throw refused(PROJECT_ERRORS.importOnly, 'propose is for an import session, on its own draft');
  let where = `project "${clip(args.project)}"`;
  if (args.create) {
    const key = normalizeProjectKey(text(args.project));
    where = `the new project "${clip(key)}"`;
    steps.push({
      step: 'create',
      right: PROJECT_RIGHTS.projects,
      what: 'create it',
      apply: (service, actor, opts) => {
        const answer = service.createProject(actor, { key, name: args.name, ...(args.goal !== undefined ? { goal: args.goal } : {}) }, opts);
        state.projectId = answer.projectId;
        return answer;
      },
    });
  } else {
    writable(view.project, importing);
    const changes = {
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.goal !== undefined ? { goal: args.goal } : {}),
    };
    if (Object.keys(changes).length) {
      const version = args.version ?? null;
      steps.push({
        step: 'update',
        right: PROJECT_RIGHTS.slices,
        what: 'change its name or goal',
        apply: (service, actor, opts) => service.updateProject(actor, target(), changes, version === null ? opts : { ...opts, version }),
      });
    }
  }
  // A proposed repository line: checked here, before any step, so a bad one
  // leaves no new project behind. It needs no right; the owner confirms it.
  // An import's draft takes none: they are named in `ignored`, as the
  // arguments an action does not take are.
  const ignored = [];
  if (importing) {
    ignored.push(...['branch', 'repo'].filter((name) => args[name] !== undefined));
  } else if (args.repo !== undefined || args.branch !== undefined) {
    const line = normalizeRepo({ url: args.repo, branch: args.branch });
    steps.push({ step: 'propose_repo', right: null, apply: (service, actor, opts) => service.proposeRepo(actor, target(), line, opts) });
  }
  // The adds of one call that the setting puts on top stay one block there,
  // in their given order: each without `after` goes after the block's last
  // (topAfter, which the service reads only when it places on top), and one
  // whose `after` names that last becomes the last. An `after` naming another
  // row places that add there and leaves the block. Slices: one block per
  // milestone, by its id.
  const block = { milestone: null, slices: new Map() };
  const blockAdd = (item, id, tail, set) => {
    const ref = text(item.after).toLowerCase();
    if (!ref || (tail && (ref === tail.id.toLowerCase() || ref === tail.key.toLowerCase()))) set({ id, key: text(item.key) });
  };
  for (const item of args.milestones?.add || []) {
    steps.push({
      step: 'add_milestone',
      right: PROJECT_RIGHTS.slices,
      what: 'add milestones',
      apply: (service, actor, opts) => {
        const answer = service.addMilestone(actor, target(), { key: item.key, title: item.title, goal: item.goal, after: item.after }, { ...opts, topAfter: block.milestone?.id || null });
        if (answer?.milestoneId) blockAdd(item, answer.milestoneId, block.milestone, (next) => { block.milestone = next; });
        return answer;
      },
    });
  }
  for (const item of args.milestones?.update || []) {
    const changes = Object.fromEntries(['key', 'title', 'goal'].filter((name) => item[name] !== undefined).map((name) => [name, item[name]]));
    steps.push({
      step: 'update_milestone',
      right: PROJECT_RIGHTS.slices,
      what: 'change milestones',
      apply: (service, actor, opts) => service.updateMilestone(actor, target(), item.milestone, changes, item.version === undefined ? opts : { ...opts, version: item.version }),
    });
  }
  if (args.milestones?.order) {
    steps.push({ step: 'order_milestones', right: PROJECT_RIGHTS.slices, what: 'reorder its milestones', apply: (service, actor, opts) => service.reorderMilestones(actor, target(), args.milestones.order, opts) });
  }
  for (const [field, step, verb] of [['park', 'park_milestone', 'parkMilestone'], ['unpark', 'unpark_milestone', 'unparkMilestone']]) {
    for (const item of args.milestones?.[field] || []) {
      steps.push({ step, right: PROJECT_RIGHTS.milestones, what: `${field} milestone "${clip(item)}"`, apply: (service, actor, opts) => service[verb](actor, target(), item, opts) });
    }
  }
  for (const item of args.slices?.add || []) {
    steps.push({
      step: 'add_slice',
      right: PROJECT_RIGHTS.slices,
      what: 'add slices',
      apply: (service, actor, opts) => {
        const answer = service.addSlice(actor, target(), {
          milestone: item.milestone,
          key: item.key,
          title: item.title,
          notes: item.notes,
          specRef: item.spec_ref,
          dependsOn: item.depends_on,
          ...(item.target_branch !== undefined ? { targetBranch: item.target_branch } : {}),
          after: item.after,
          state: item.state,
        }, { ...opts, topAfter: (milestoneId) => block.slices.get(milestoneId)?.id || null });
        if (answer?.sliceId) blockAdd(item, answer.sliceId, block.slices.get(answer.milestoneId), (next) => block.slices.set(answer.milestoneId, next));
        return answer;
      },
    });
  }
  // A backfill of shipped slices: one step, filed for the owner's card
  // (project-backfill.mjs). A paired caller's relay checks its merged
  // commits first (plan.backfill) and sends the checks with the call.
  const backfill = args.backfill?.slices ? backfillPlan(args.backfill.slices, view) : null;
  if (backfill) {
    steps.push({
      step: 'backfill',
      right: PROJECT_RIGHTS.slices,
      what: 'backfill slices',
      apply: (service, actor, opts, checks = {}) => service.proposeBackfill(actor, target(), { slices: backfill.slices },
        { ...opts, ...(checks.backfillChecks ? { backfillChecks: checks.backfillChecks } : {}) }),
    });
  }
  steps.push(...moveSteps(args, view, target));
  if (args.slices?.order) {
    steps.push({ step: 'order_slices', right: PROJECT_RIGHTS.slices, what: 'reorder slices', apply: (service, actor, opts) => service.reorderSlices(actor, target(), args.slices.milestone, args.slices.order, opts) });
  }
  if (args.close_milestone) {
    steps.push({ step: 'close_milestone', right: PROJECT_RIGHTS.milestones, what: `close milestone "${clip(args.close_milestone)}"`, apply: (service, actor, opts) => service.closeMilestone(actor, target(), args.close_milestone, opts) });
  }
  steps.push(...releaseSteps(args.releases, target));
  return { where, steps, state, sliceId: null, verify: null, ...(backfill?.checks.length ? { backfill: backfill.checks } : {}), ...(ignored.length ? { ignored } : {}) };
}

/**
 * A backfill's slices as the service takes them, and the commit checks a
 * paired caller's relay runs for its merged ones: [{ index, repo,
 * targetBranch, commit }] (none without a project repository). Refuses
 * verified, a short commit and too many before any check runs.
 */
function backfillPlan(given, view) {
  if (!Array.isArray(given)) throw refused(PROJECT_ERRORS.invalid, 'backfill.slices lists the slices to book', { field: 'backfill' });
  const repo = view?.project?.repo || null;
  const slices = [];
  const checks = [];
  for (const [index, item] of given.entries()) {
    if (text(item?.state) === 'verified') {
      throw refused(PROJECT_ERRORS.invalid, 'a backfill never sets verified: the owner or another session verifies a slice once it is booked', { field: `backfill.slices[${index}].state` });
    }
    const commit = normalizeCommit(item?.commit);
    const targetBranch = item?.target_branch == null ? null : normalizeTargetBranch(item.target_branch);
    slices.push({ milestone: item?.milestone, key: item?.key, title: item?.title, state: item?.state, commit: item?.commit, branch: item?.branch, note: item?.note, ...(targetBranch ? { targetBranch } : {}) });
    if (repo && commit && text(item?.state) === 'merged') checks.push({ index, repo, targetBranch, commit });
  }
  return { slices, checks };
}

/**
 * update_project's `releases` as steps, after everything else of the call
 * (its milestones and slices exist then): add, update, put, remove, delete,
 * then close and the notes. Each needs the right to plan (`slices`); a
 * release is no owner step, so a paired relay's agent with that right may
 * close one. Reopening one stays the owner's (the service refuses agents).
 */
function releaseSteps(releases, target) {
  if (!releases) return [];
  const steps = [];
  const pinned = (item, opts) => (item.version === undefined ? opts : { ...opts, version: item.version });
  const plan = (step, what, apply) => steps.push({ step, right: PROJECT_RIGHTS.slices, what, apply });
  for (const item of releases.add || []) {
    plan('add_release', 'add release groups', (service, actor, opts) => service.addReleaseGroup(actor, target(), { key: item.key, title: item.title, goal: item.goal, after: item.after }, opts));
  }
  for (const item of releases.update || []) {
    const changes = Object.fromEntries(['key', 'title', 'goal', 'after'].filter((name) => item[name] !== undefined).map((name) => [name, item[name]]));
    plan('update_release', 'change release groups', (service, actor, opts) => service.updateReleaseGroup(actor, target(), item.release, changes, pinned(item, opts)));
  }
  for (const [field, part] of [['put', 'add'], ['remove', 'remove']]) {
    for (const item of releases[field] || []) {
      const items = { ...(item.milestones ? { milestones: item.milestones } : {}), ...(item.slices ? { slices: item.slices } : {}) };
      plan(`${field}_release`, field === 'put' ? 'fill release groups' : 'take items out of release groups', (service, actor, opts) => service.setReleaseMembers(actor, target(), item.release, { [part]: items }, pinned(item, opts)));
    }
  }
  for (const ref of releases.delete || []) {
    plan('delete_release', `delete release group "${clip(ref)}"`, (service, actor, opts) => service.deleteReleaseGroup(actor, target(), ref, opts));
  }
  if (releases.close) {
    const item = releases.close;
    const input = {
      ...(item.release_version !== undefined ? { releaseVersion: item.release_version } : {}),
      commit: item.commit,
      ...(item.tag !== undefined ? { tag: item.tag } : {}),
      ...(item.notes !== undefined ? { notes: item.notes } : {}),
    };
    plan('close_release', `close release "${clip(item.release)}"`, (service, actor, opts) => service.closeRelease(actor, target(), item.release, input, pinned(item, opts)));
  }
  if (releases.notes) {
    const item = releases.notes;
    plan('release_notes', `edit the notes of release "${clip(item.release)}"`, (service, actor, opts) => service.setReleaseNotes(actor, target(), item.release, { notes: item.notes }, pinned(item, opts)));
  }
  return steps;
}

// implemented again on an implemented slice with another commit or branch,
// by a session that is not the one on its implemented record: a correction
// of the evidence, which needs the right to plan (the service decides; this
// only asks the right first). `caller` { relayId?, conversationId }; none
// known: no correction is assumed.
function correctsEvidence(args, slice, caller) {
  if (args.state !== 'implemented' || slice.state !== 'implemented' || !text(caller?.conversationId)) return false;
  const before = isPlainObject(slice.implemented) ? slice.implemented : {};
  const commit = text(args.commit).toLowerCase();
  const branch = text(args.branch);
  const changes = (commit && commit !== text(before.commit).toLowerCase()) || (branch && branch !== text(before.branch));
  if (!changes) return false;
  const sameSession = text(before.conversationId) === text(caller.conversationId)
    && (!text(caller.relayId) || text(before.relayId) === text(caller.relayId));
  return !sameSession;
}

// An update_slice `verified` on a verified slice whose commit check is
// pending, for its verified commit (or none given): { commit, verifiedAt }.
// Null otherwise; another commit gets no check (the service says why).
function recheckOf(args, slice, project) {
  const check = slice.verified?.check;
  if (args.state !== 'verified' || slice.state !== 'verified' || !project.repo || slice.commitCheck !== 'pending' || check?.result !== 'pending') return null;
  const commit = text(check.commit).toLowerCase();
  if (!commit || (text(args.commit) && text(args.commit).toLowerCase() !== commit)) return null;
  return { commit, verifiedAt: slice.verified.at ?? null };
}

const FOLDER_CAUSES = Object.freeze({
  not_a_repo: 'The calling session\'s folder is not a git work tree. Set its cwd to a checkout of the repo (update_session cwd, from its own relay), fetch there and',
  no_checkout: 'The calling session has no folder on its relay. Give it a checkout of the repo as its cwd (update_session cwd, from its own relay), fetch there and',
});

/**
 * A commit check as an agent's answer shows it: { result, reason?, ref?,
 * checkedAt, text }. `stored` false: a re-check's result the slice did not
 * take.
 */
export function commitCheckAnswer(check, { stored = true, merged = false } = {}) {
  if (!isPlainObject(check) || !text(check.result)) return null;
  const result = text(check.result);
  const reason = result === 'pending' ? text(check.reason) : '';
  // The check runs in the calling session's folder on its own relay: a
  // folder that is no checkout is named as the cause, with what to do.
  const fetch = FOLDER_CAUSES[reason] || 'Fetch in a checkout of the repo and';
  const words = {
    ok: 'Ok: the commit is on the target branch.',
    pending: merged
      ? `Pending${reason ? ` (${reason})` : ''}: the check has not answered yet, so the mark is stored as pending. ${fetch} mark it merged again to check now.`
      : `Pending${reason ? ` (${reason})` : ''}: the check has not answered yet. The relay of the verifying session runs it again hourly for 7 days; after 2 hours it shows as warning commit_pending and as an Inbox item for the owner. ${fetch} book verified again to check now.`,
    missing: 'Missing: the check did not find the commit.',
    not_on_target: 'Not on target: the commit is not on the target branch.',
  };
  return {
    result,
    ...(reason ? { reason } : {}),
    ...(text(check.ref) ? { ref: check.ref } : {}),
    checkedAt: text(check.checkedAt) || null,
    text: `${words[result] || result}${stored ? '' : ' Not stored.'}`,
  };
}

/**
 * A write's answer with the commit check its relay ran: on the `state`
 * step that took or kept it (else the `merged` step), and at the top. Changes `done` in place.
 */
export function withCommitCheck(answer, done, check) {
  const steps = Array.isArray(done) ? done : [];
  const step = steps.find((item) => item?.step === 'state') || steps.find((item) => item?.step === 'merged');
  // External evidence answers `external` (ok or unchecked) on its step instead.
  if (!step || step.external) return answer;
  const shown = commitCheckAnswer(check, { stored: step.unchanged !== true, merged: step.step === 'merged' });
  if (!shown) return answer;
  step.commitCheck = shown;
  return { ...answer, commitCheck: shown };
}

function findMilestoneOrNull(view, ref) {
  const wanted = text(ref).toLowerCase();
  if (!wanted) return null;
  return (view?.milestones || []).find((milestone) => String(milestone.id).toLowerCase() === wanted || String(milestone.key).toLowerCase() === wanted) || null;
}

// The milestones as this call's earlier steps leave them: the ones it adds
// (open, under a stand-in id) and its renames, so that a later part naming a
// milestone by its new key is placed.
function milestonesAfterEdits(args, view) {
  const milestones = (view?.milestones || []).map((milestone) => ({ id: milestone.id, key: milestone.key, state: milestone.state }));
  for (const item of args.milestones?.add || []) milestones.push({ id: `new:${text(item.key)}`, key: text(item.key), state: 'open' });
  for (const item of args.milestones?.update || []) {
    const found = findMilestoneOrNull({ milestones }, item.milestone);
    if (found && text(item.key)) found.key = text(item.key);
  }
  return { milestones };
}

/**
 * slices.move as steps, one per item, after the slices added and before the
 * order. Every move needs `slices`; one from an open milestone into a parked
 * one `milestones` too, read from the milestones as this call leaves them
 * (its adds, renames, parks and unparks run first) and the slices where its earlier adds
 * and moves put them. A move whose slice or milestone the view cannot
 * place asks `slices` alone; the service checks the rights again when it
 * writes, and refuses what it cannot find.
 */
function moveSteps(args, readView, target) {
  const items = args.slices?.move || [];
  if (!items.length) return [];
  const view = milestonesAfterEdits(args, readView);
  const parked = new Set(view.milestones.filter((milestone) => milestone.state === 'parked').map((milestone) => milestone.id));
  for (const ref of args.milestones?.park || []) {
    const found = findMilestoneOrNull(view, ref);
    if (found) parked.add(found.id);
  }
  for (const ref of args.milestones?.unpark || []) {
    const found = findMilestoneOrNull(view, ref);
    if (found) parked.delete(found.id);
  }
  // A slice's id by its key, lowercased as the store matches keys (a slice
  // this call adds gets a stand-in), and the milestone each slice sits in.
  const idOfKey = new Map();
  const homeOf = new Map();
  for (const milestone of readView?.milestones || []) {
    for (const slice of milestone.slices || []) {
      idOfKey.set(String(slice.key).toLowerCase(), slice.id.toLowerCase());
      homeOf.set(slice.id.toLowerCase(), milestone.id);
    }
  }
  for (const item of args.slices?.add || []) {
    const id = `new:${text(item.key).toLowerCase()}`;
    idOfKey.set(text(item.key).toLowerCase(), id);
    const milestone = findMilestoneOrNull(view, item.milestone);
    if (milestone) homeOf.set(id, milestone.id);
  }
  const sliceIdOf = (ref) => {
    const wanted = text(ref).toLowerCase();
    return wanted.startsWith(SLICE_ID_PREFIX) ? wanted : idOfKey.get(wanted) || null;
  };
  return items.map((item) => {
    const sliceId = sliceIdOf(item.slice);
    const from = sliceId ? homeOf.get(sliceId) || null : null;
    const to = findMilestoneOrNull(view, item.milestone);
    const intoParked = !!from && !!to && from !== to.id && parked.has(to.id) && !parked.has(from);
    if (sliceId && to) homeOf.set(sliceId, to.id);
    return {
      step: 'move_slice',
      rights: intoParked ? [PROJECT_RIGHTS.slices, PROJECT_RIGHTS.milestones] : [PROJECT_RIGHTS.slices],
      what: intoParked ? `move slice "${clip(item.slice)}" into parked milestone "${clip(item.milestone)}"` : 'move slices',
      apply: (service, actor, opts) => service.moveSlice(actor, target(), item.slice, { milestone: item.milestone, after: item.after },
        item.version === undefined ? opts : { ...opts, version: item.version }),
    };
  });
}

/** Runs a plan's steps in order, `writeId`.1, .2, …; each answer goes to `done`. */
export function executeSteps(service, plan, actor, { writeId, commitCheck = null, externalCheck = null, backfillChecks = null }, done) {
  for (const [index, step] of plan.steps.entries()) {
    const { ok: _ok, ...answer } = step.apply(service, actor, { writeId: `${writeId}.${index + 1}` }, { commitCheck, externalCheck, backfillChecks });
    done.push({ step: step.step, ...answer });
  }
}

export function writeAnswer(relayName, action, plan, done) {
  const proposed = done.find((item) => item.step === 'propose_repo');
  const backfilled = done.find((item) => item.step === 'backfill');
  // A verify's note (verified before its dependencies) at the top as well.
  const verified = action === 'update_slice'
    ? done.find((item) => item.step === 'state' && item.state === 'verified' && !item.unchanged && !item.rechecked && text(item.note))
    : null;
  return {
    ok: true,
    relay: relayName,
    projectId: plan.state.projectId,
    ...(action === 'update_slice' ? { sliceId: plan.sliceId } : {}),
    done,
    ...(verified ? { note: verified.note } : {}),
    ...(proposed ? { repoProposal: repoProposalAnswer(proposed) } : {}),
    ...(backfilled ? { backfill: { status: 'pending', backfillId: backfilled.backfillId, count: backfilled.count, note: 'stored, not booked: the slices count once the owner confirms the backfill card in the Inbox' } } : {}),
    ...(plan.ignored ? { ignored: plan.ignored } : {}),
  };
}

/**
 * What an update_project answer says of a repository proposal it filed:
 * pending waits for the owner, unchanged is the one waiting already, current
 * is the project's repository already.
 */
export function repoProposalAnswer(step) {
  const status = text(step.status);
  const note = status === 'current'
    ? 'this is the project\'s repository already'
    : 'stored, not active: the owner confirms it before the commit checks use it';
  return { status, proposalId: step.proposalId || null, note };
}

/** A ProjectError as relay_tool's refusal; a write's `done` steps go with it. */
export function projectRefusal(relayName, error, write, done) {
  const count = done.length;
  const tail = !write ? '' : count
    ? ` The ${count === 1 ? 'step before it stays' : `${count} steps before it stay`} done (details.done); nothing after it was changed.`
    : ' Nothing was changed.';
  const details = { ...(error.details || {}), ...(write ? { done } : {}) };
  return failure(error.status, error.code, `${sentence(error.message)}${tail}`, {
    relay: relayName,
    ...(Object.keys(details).length ? { details } : {}),
  });
}

/**
 * The routes' side. `registry` reads the pairing a key names; `inbound` is
 * the runtime's remoteRelayInbound (the switch); `selfName()` this relay's.
 * `handlers` answers actions beyond the tracker's own (the re-check's), past
 * the same gates, each at its PEER_HANDLER_PERMISSION:
 * `handlers[action]({ relayId, relayName, body, origin, entry })` (entry:
 * the pairing's registry entry) resolves the answer's fields or throws a
 * ProjectError.
 */
export function createProjectPeer({ parts, registry, selfName = async () => '', handlers = {}, logger = console } = {}) {
  function invalid(message, details = {}) {
    return refused(PROJECT_ERRORS.invalid, message, details);
  }

  // The writing session: the key's relay, and the root of the session's
  // lineage when that lineage starts on the key's relay; else the calling
  // session itself, its lineage unknown.
  function actorFor(pairing, origin, rights) {
    const calledAs = text(origin?.conversationId);
    const sent = Array.isArray(origin?.lineage) ? origin.lineage : null;
    const rooted = !!sent?.length && text(sent[0]?.relayId) === pairing.relayId && !!text(sent[0]?.conversationId);
    const lineage = rooted ? ownWalked(sent) : null;
    return {
      kind: 'peer',
      relayId: pairing.relayId,
      conversationId: rooted ? text(sent[0].conversationId) : calledAs,
      calledAs,
      relayName: text(pairing.entry.name),
      rights,
      lineage,
      lineageUnknown: !lineage,
    };
  }

  // A line a paired relay sent, with each entry that names this relay walked
  // here from this relay's own rows: a sent line cannot hide an ancestor this
  // relay recorded. Null (unknown) when this relay cannot read its own id
  // (which entries name it is then not known), when one is not found here,
  // its own walk is unknown, or the whole is longer than LINEAGE_MAX.
  function ownWalked(sent) {
    const line = readLineage(sent);
    if (!line) return null;
    let self = '';
    try {
      self = text(parts?.selfRelayId?.());
    } catch {
      self = '';
    }
    if (!self) return null;
    if (!line.some((entry) => entry.relayId === self)) return line;
    const out = [];
    const add = (entry) => {
      if (out.some((item) => item.relayId === entry.relayId && item.conversationId === entry.conversationId)) return true;
      if (out.length >= LINEAGE_MAX) return false;
      out.push(Object.freeze({ relayId: entry.relayId, conversationId: entry.conversationId }));
      return true;
    };
    for (const entry of line) {
      if (entry.relayId !== self) {
        if (!add(entry)) return null;
        continue;
      }
      let context = null;
      try {
        context = parts.verifier().verifierContext(entry.conversationId);
      } catch {
        context = null;
      }
      if (!context || context.lineageUnknown || !context.lineage.length) return null;
      for (const own of context.lineage) {
        if (!add(own)) return null;
      }
    }
    return Object.freeze(out);
  }

  function writeIdOf(body, pairing, plan) {
    const sent = text(body.writeId);
    if (!PEER_WRITE_ID_RE.test(sent)) throw invalid('a write from a paired relay needs its write id (a UUID or up to 120 printable characters)', { field: 'writeId' });
    // `owner:` marks the owner's writes from a paired relay's page (project-owner-ops.mjs).
    if (sent.startsWith(REMOTE_OWNER_WRITE_ID_MARK)) throw invalid(`a write id from a paired relay's agent may not start with "${REMOTE_OWNER_WRITE_ID_MARK}"`, { field: 'writeId' });
    const writeId = `${pairing.relayId}:${sent}`;
    if (writeId.length + 1 + String(plan.steps.length).length > PROJECT_LIMITS.writeId) throw invalid('the write id is too long', { field: 'writeId' });
    return writeId;
  }

  function grantedRights(body) {
    if (!Array.isArray(body.projectRightsAllowed)) throw invalid('projectRightsAllowed must be a list of agent rights', { field: 'projectRightsAllowed' });
    return RIGHT_ORDER.filter((right) => body.projectRightsAllowed.includes(right));
  }

  /** One call of a paired relay's agent: resolves `{ status, body }`, never throws. */
  async function handle({ action, req, inbound = null } = {}) {
    const pairing = currentPeerPairing(registry, principalOf(req));
    if (!pairing) {
      return failure(403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired,
        'This route takes calls only with the key of a current pairing with this relay. Nothing was read or changed.');
    }
    if (!remoteRelayInboundEnabled(inbound)) return { status: 403, body: { ok: false, ...REMOTE_INBOUND_DISABLED_RESPONSE } };
    // This relay's own permission for that pairing decides the tracker's
    // actions and the others, whatever the calling relay checked on its side.
    const extra = Object.prototype.hasOwnProperty.call(handlers, action) ? handlers[action] : null;
    const permission = normalizeRemoteRelayPermission(pairing.entry?.permission);
    const needed = peerActionPermission(action, !!extra);
    if (needed && !(extra ? permissionCovers(permission, needed) : remoteRelayPermissionAllows(permission, action))) {
      return failure(403, REMOTE_RELAY_ERROR_CODES.forbidden,
        `This relay gives yours the permission "${permission}"; ${action} needs "${needed}". Nothing was read or changed.`,
        { permission, needed });
    }
    const write = isRemoteRelayTrackerWriteAction(action);
    const body = isPlainObject(req.body) ? req.body : {};
    const { origin } = readRemoteRelayRequest(req, inbound || {});
    const { relay: _relay, ...sent } = isPlainObject(body.args) ? body.args : {};
    const validation = validateRemoteRelayToolInput({ ...sent, action });
    let relayName = '';
    const done = [];
    let reply;
    try {
      relayName = text(await selfName());
      if (extra) {
        const answer = await extra({ relayId: pairing.relayId, relayName: text(pairing.entry.name), body, origin, entry: pairing.entry });
        reply = { status: 200, body: { ok: true, relay: relayName, ...answer } };
      } else if (!validation.ok) {
        reply = failure(400, validation.code, validation.error, { relay: relayName });
      } else if (action === 'propose_rule') {
        if (!text(origin?.conversationId)) throw invalid('a rule proposal from a paired relay names its calling session (origin.conversationId)', { field: 'origin' });
        const answer = parts.service().proposeRule(actorFor(pairing, origin, []), validation.args.project, { text: validation.args.text });
        reply = { status: 200, body: { ok: true, relay: relayName, ...proposeRuleAnswer(answer) } };
      } else if (!write) {
        const answer = readAction(parts.service(), action, validation.args, { warnings: parts.warnings?.(), usage: parts.usage?.(), contributors: parts.contributors?.(), live: parts.live?.(), paired: action === 'read_project' ? await pairedRelayKeys(registry) : null, strip: sessionStripper(parts.service().selfRelayId, pairing.relayId, 12).strip });
        // The owner-page ops the asking relay's level allows here, so its
        // projects page shows only those.
        if (action === 'list_projects') answer.remoteAllowed = { ops: ownerOpsFor(pairing.entry) };
        reply = { status: 200, body: { ok: true, relay: relayName, ...answer } };
      } else {
        const args = validation.args;
        if (!text(origin?.conversationId)) throw invalid('a write from a paired relay names its calling session (origin.conversationId)', { field: 'origin' });
        const service = parts.service();
        // A new project is not looked up first: the service answers a key
        // that is taken, and a repeated write id with its first answer.
        const view = action === 'update_project' && args.create ? null : service.readProject(args.project, { historyLimit: 0 });
        const asCaller = actorFor(pairing, origin, []);
        const plan = planProjectWrite(action, args, view, { caller: { relayId: asCaller.relayId, conversationId: asCaller.conversationId } });
        const writeId = writeIdOf(body, pairing, plan);
        const rights = grantedRights(body);
        refusePeerOwnerStep(plan);
        for (const { right } of neededRights(plan)) {
          if (!rights.includes(right)) throw refused(PROJECT_ERRORS.rightRequired, `the calling relay did not grant the agent right "${right}" for this write`, { right });
        }
        const commitCheck = isPlainObject(body.commitCheck) ? body.commitCheck : null;
        // Another repository's check, under its own key: only evidence.
        const externalCheck = isPlainObject(body.externalCheck) ? body.externalCheck : null;
        // A backfill's checks by slice index, run by the calling relay; the service reads each as its relay's.
        const backfillChecks = Array.isArray(body.backfillChecks) ? body.backfillChecks.slice(0, REMOTE_RELAY_PROJECT_LIMITS.addMax) : null;
        executeSteps(service, plan, actorFor(pairing, origin, rights), { writeId, commitCheck, externalCheck, backfillChecks }, done);
        reply = { status: 200, body: writeAnswer(relayName, action, plan, done) };
      }
    } catch (error) {
      if (error instanceof ProjectError) {
        reply = projectRefusal(relayName, sessionStripper(parts.service().selfRelayId, pairing.relayId, 12).refusal(error), write, done);
      } else {
        try {
          logger?.warn?.(`${LOG_PREFIX} peer ${action} failed relay=${shortId(pairing.relayId)}: ${logCode(error)}`);
        } catch {}
        reply = failure(500, REMOTE_RELAY_ERROR_CODES.internal, INTERNAL_TEXT, { relay: relayName, ...(write ? { details: { done } } : {}) });
      }
    }
    // The calling relay's usage of the project the call named, sent along
    // (project-usage-snapshot.mjs): kept under that relay's own id only.
    if (!extra && validation.ok) {
      takeCallSnapshot({ usage: parts.usage?.(), service: parts.service(), relayId: pairing.relayId, args: validation.args, body, reply, ...(typeof parts.now === 'function' ? { now: parts.now } : {}), logger });
    }
    if (write) {
      try {
        logger?.log?.(`${LOG_PREFIX} peer ${action} relay=${shortId(pairing.relayId)} conv=${shortId(origin?.conversationId)} → ${reply.status === 200 ? 'ok' : logCode({ code: reply.body?.code })}`);
      } catch {}
    }
    return reply;
  }

  return { handle };
}

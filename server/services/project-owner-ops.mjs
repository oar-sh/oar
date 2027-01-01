'use strict';

// The owner's writes on a project's page, one op each: the bodies of the
// page's owner routes (project-routes.mjs) and of the two card answers
// (relay-ask-routes.mjs), so the same op runs for this relay's person and
// for the owner on a paired relay's page (project-owner-peer.mjs).
//
// `run(op, actor, projectRef, params, body, { writeId })` answers
// `{ status, body }` as the route sends it (a refusal of the service's
// included); anything else is thrown for the route's own 500.
//
// - Without a write id (this relay's routes) the op runs as the route ran it.
// - With one (the owner path, `<viewer relay>:owner:<sent>`) it is stored:
//   the project ref is resolved first; a write id seen before answers its
//   stored answer (`replayed: true`) and runs nothing, before any of the
//   op's own checks; a synchronous op's write and its stored answer commit
//   in one transaction (project-service.mjs ownerWrite); an async op's
//   answer is stored once it ended. A refusal that says where the project
//   is, or a failure that may pass (a relay that did not answer), is not
//   stored. A resend while the first run is still on shares that run.
//
// What an op tells others (a reopen's notices, the verification's event to
// the asking session, the end of a reopened slice's re-checks) goes out in
// its `after()`, once the write committed, never from inside it.

import { PROJECT_ERRORS, ProjectError, isProjectLocationError, normalizeCommit } from './project-service.mjs';
import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { createProjectReopenNotice } from './project-reopen-notice.mjs';
import { refusalBody as cardRefusal } from './project-owner-card.mjs';
import { createGroupLinkNotices, createRemoteGroupAttach } from './project-group-attach.mjs';

// Where the owner's Reopen takes a verified slice (the service's reopen rows).
export const OWNER_REOPEN_STATES = Object.freeze(['in_progress', 'implemented']);
// The states the slice edit sets (with a note).
export const OWNER_EDIT_STATES = Object.freeze(['planned', 'ready', 'dropped']);
// A "Check again" answer stored on the owner path: a definitive one (a
// pending or unreachable one may change, so a resend asks again).
const DEFINITIVE_RESULTS = new Set(['ok', 'missing', 'not_on_target']);

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const invalid = (message, field) => new ProjectError(PROJECT_ERRORS.invalid, message, { field });

function versionOf(body, field = 'version', what = 'version as shown') {
  if (!Number.isSafeInteger(body[field])) throw invalid(`${field} is the ${what}`, field);
  return body[field];
}

// The text fields a body may carry: a string each, else refused; absent ones left out.
function textFields(body, names) {
  const out = {};
  for (const [field, as = field] of names.map((name) => (Array.isArray(name) ? name : [name]))) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'string') throw invalid(`${field} is text`, field);
    out[as] = body[field];
  }
  return out;
}

function dependsOnOf(body) {
  if (body.dependsOn === undefined) return {};
  if (!Array.isArray(body.dependsOn) || body.dependsOn.some((item) => typeof item !== 'string')) {
    throw invalid('dependsOn is a list of slices (keys or ids)', 'dependsOn');
  }
  return { dependsOn: body.dependsOn };
}

function orderOf(body, what) {
  if (!Array.isArray(body.order) || body.order.some((item) => typeof item !== 'string')) throw invalid(what, 'order');
  return body.order;
}

const okAnswer = (answer) => ({ status: 200, body: { ok: true, ...answer } });
const routeRefusal = (error) => ({ ok: false, error: error.message, code: error.code, details: error.details });

/**
 * `parts` from createProjectParts; `registry` and `client` reach the paired
 * relays (a reopen's notices); `relayName()` names this relay;
 * `groupExists(groupId)` whether this relay has that conversation group.
 */
export function createProjectOwnerOps({ parts, registry = null, client = null, relayName = () => '', groupExists = () => false, logger = console } = {}) {
  const reopenNotice = createProjectReopenNotice({ parts, registry, client, relayName, logger });
  const remoteGroups = createRemoteGroupAttach({ registry, client, relayName });
  const linkNotices = createGroupLinkNotices({ parts, logger });
  let ownerCard = null;
  let ruleCard = null;
  const cards = () => {
    ownerCard ??= parts.ownerCard({ relayName });
    ruleCard ??= parts.ruleCard();
    return { ownerCard, ruleCard };
  };

  // One line per change: the action, the project id's start and the outcome.
  // On a refusal the id may be the ref as sent (a key or any text): only the
  // characters an id or key has are kept, at most 8.
  const logged = (action, projectId, outcome) => {
    try {
      logger?.log?.(`[projects] ${action} project=${toText(projectId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8)} → ${outcome}`);
    } catch {}
  };
  const outcomeOf = (error) => toText(error?.code) || 'error';

  function sliceIn(view, ref) {
    const wanted = toText(ref);
    return view.milestones.flatMap((milestone) => milestone.slices).find((item) => item.id === wanted || item.key === wanted) || null;
  }

  // The group a write names, or a refusal { status, body }. Attaching one of
  // this relay needs the group to exist (one of another relay is checked
  // there first: precheck); detaching asks nothing, so a group deleted since,
  // or one of a relay no longer paired, can still be taken off its projects.
  function groupOf(groupId, relayId, { attach = true } = {}) {
    const self = parts.selfRelayId();
    const relay = toText(relayId) || self;
    const id = toText(groupId);
    if (!id) return { refused: { status: 400, body: { ok: false, error: 'groupId is required.', code: REMOTE_RELAY_ERROR_CODES.invalidInput } } };
    if (attach && relay !== self) {
      return { refused: { status: 400, body: { ok: false, error: 'A group of another relay is checked there first.', code: REMOTE_RELAY_ERROR_CODES.invalidInput } } };
    }
    if (attach && !groupExists(id)) {
      return { refused: { status: 404, body: { ok: false, error: 'There is no such group on this relay.', code: REMOTE_RELAY_ERROR_CODES.notFound } } };
    }
    return { group: { relayId: relay, groupId: id } };
  }

  // The answer of an attach or detach, and its group's relay told after it.
  function groupAnswer(projectRef, group, attached, answer) {
    return {
      status: 200,
      body: answer,
      after: answer?.unchanged ? null : () => {
        linkNotices.changed(projectRef, group, attached);
        return null;
      },
    };
  }

  // One check per slice at a time: a second click, or another tab, waits for it.
  const checking = new Map();

  const milestoneStep = (call, what) => ({
    what,
    run: ({ service, actor, projectRef, params, body }) => okAnswer(call(service)(actor, projectRef, toText(params.milestoneId), { version: versionOf(body, 'version', 'milestone\'s version as shown') })),
  });

  /**
   * Each op: `run(ctx)` answers { status, body, after? } or throws; `async`
   * ops resolve it. `what` names its log line (none: no line). `refusal`
   * is the body of a thrown ProjectError.
   */
  const OPS = Object.freeze({
    'slice.check_again': {
      async: true,
      stores: (outcome) => outcome.status !== 200 || DEFINITIVE_RESULTS.has(outcome.body?.result),
      async run({ service, actor, projectRef, params }) {
        const { project, milestones } = service.readProject(projectRef, { historyLimit: 0 });
        const slice = sliceIn({ milestones }, params.sliceId);
        if (!slice) return { status: 404, body: { ok: false, error: 'There is no such slice in this project.', code: PROJECT_ERRORS.sliceNotFound } };
        const key = `${project.id}:${slice.id}`;
        let running = checking.get(key);
        if (!running) {
          running = (async () => parts.checkAgain(actor, project.id, slice.id))();
          checking.set(key, running);
          running.then(() => {}, () => {}).finally(() => {
            if (checking.get(key) === running) checking.delete(key);
          });
        }
        return okAnswer(await running);
      },
    },

    // The owner's "Reopen" of a verified slice, by the service's own rule.
    // The slice's version pins the state read here; what still runs for the
    // old verify on this relay (its re-check job, its drift watch) ends with
    // it. The sessions that implemented it and booked it verified are told
    // once it is written: `told` lists them, this relay's as told or skipped,
    // a paired relay's as pending (the answer never waits on them).
    'slice.reopen': {
      what: 'reopen',
      run({ service, actor, projectRef, params, body }) {
        const state = toText(body.state);
        if (!OWNER_REOPEN_STATES.includes(state)) throw invalid('state is in_progress or implemented', 'state');
        if (!Number.isSafeInteger(body.version)) throw invalid('version is the slice\'s version as shown', 'version');
        const { project, milestones } = service.readProject(projectRef, { historyLimit: 0 });
        const slice = sliceIn({ milestones }, params.sliceId);
        if (!slice) throw new ProjectError(PROJECT_ERRORS.sliceNotFound, 'There is no such slice in this project.');
        if (slice.state !== 'verified') {
          throw new ProjectError(PROJECT_ERRORS.notVerified, 'only a verified slice is reopened', { sliceId: slice.id, state: slice.state, version: slice.version });
        }
        const answer = service.setSliceState(actor, project.id, slice.id, { state, note: body.note }, { version: body.version });
        let notice = null;
        try {
          notice = reopenNotice.plan({ project, slice, answer, note: body.note });
        } catch (error) {
          logged('reopen', project.id, `not told: ${outcomeOf(error)}`);
        }
        const out = { ok: true, projectId: project.id, ...answer, told: notice ? notice.told : [] };
        return {
          status: 200,
          body: out,
          after: () => {
            try {
              parts.outbox?.()?.endRechecks(parts.selfRelayId(), project.id, slice.id);
            } catch (error) {
              logged('reopen', project.id, `rechecks not ended: ${outcomeOf(error)}`);
            }
            if (!notice) return null;
            try {
              const sent = notice.send();
              sent.done.catch(() => {});
              return { body: { ...out, told: sent.told } };
            } catch (error) {
              logged('reopen', project.id, `not told: ${outcomeOf(error)}`);
              return null;
            }
          },
        };
      },
    },

    // The owner's "Mark verified…" ({ note?, commit?, force?, version }),
    // the service's own rule (project-owner-verify.mjs). On a project with
    // a repo this relay's commit check runs first, in the checkout of the
    // session of this relay that worked on the slice (none: pending
    // no_checkout); the body never brings a check. A failed check is
    // refused unless `force` ("Verify anyway"). The sessions that worked on
    // it are told once it is written, as a reopen tells them.
    'slice.verify': {
      async: true,
      what: 'verify by hand',
      async run({ service, actor, projectRef, params, body }) {
        const version = versionOf(body, 'version', 'slice\'s version as shown');
        if (body.force !== undefined && typeof body.force !== 'boolean') throw invalid('force is true or false', 'force');
        const input = { ...textFields(body, ['note', 'commit']), force: body.force === true };
        const { project, milestones } = service.readProject(projectRef, { historyLimit: 0 });
        const slice = sliceIn({ milestones }, params.sliceId);
        if (!slice) throw new ProjectError(PROJECT_ERRORS.sliceNotFound, 'There is no such slice in this project.');
        const waiting = service.pendingVerifications(project.id).verifications.find((item) => item.sliceId === slice.id) || null;
        const self = parts.selfRelayId();
        const worker = [slice.implemented, slice.claimed, waiting?.requestedBy].find((record) => toText(record?.relayId) === self && toText(record?.conversationId)) || null;
        // A full id as typed (padded, uppercase) is trimmed and lowercased; anything
        // else is refused here, before a check runs on it.
        const commit = normalizeCommit(input.commit) || normalizeCommit(slice.implemented?.commit);
        if (commit) input.commit = commit;
        const commitCheck = project.repo && commit
          ? await parts.verifier().checkForVerify({ conversationId: toText(worker?.conversationId), repo: project.repo, targetBranch: slice.targetBranch, commit })
          : null;
        const answer = service.verifyByOwner(actor, project.id, slice.id, input, { version, commitCheck });
        let notice = null;
        try {
          const before = waiting ? { ...slice, verified: { proposedBy: waiting.requestedBy } } : slice;
          notice = reopenNotice.plan({ project, slice: before, answer, note: input.note, verified: { overridden: answer.overridden ? commitCheck?.result : '', verificationId: answer.verificationId || '' } });
        } catch (error) {
          logged('verify by hand', project.id, `not told: ${outcomeOf(error)}`);
        }
        const out = { ok: true, ...answer, told: notice ? notice.told : [] };
        return {
          status: 200,
          body: out,
          after: () => {
            // Its re-check (pending) or drift watch (ok) runs in that session's checkout.
            if (commitCheck && worker) {
              try {
                parts.noteVerified?.({ home: self, projectId: project.id, sliceId: slice.id, commitCheck, repo: project.repo, targetBranch: slice.targetBranch, conversationId: toText(worker?.conversationId), answer });
              } catch (error) {
                logged('verify by hand', project.id, `re-check not noted: ${outcomeOf(error)}`);
              }
            }
            if (!notice) return null;
            try {
              const sent = notice.send();
              sent.done.catch(() => {});
              return { body: { ...out, told: sent.told } };
            } catch (error) {
              logged('verify by hand', project.id, `not told: ${outcomeOf(error)}`);
              return null;
            }
          },
        };
      },
    },

    // The owner's "Dismiss" / "Mark confirmed" of a commit-check warning
    // ({ kind, mode?, note, commit }), or its "Undo" ({ kind, commit, undo:
    // true }); the service's own rule (project-warning-dismiss.mjs).
    'slice.warning_dismiss': {
      what: 'dismiss warning',
      run({ service, actor, projectRef, params, body }) {
        if (body.undo !== undefined && typeof body.undo !== 'boolean') throw invalid('undo is true or false', 'undo');
        const input = { ...textFields(body, ['kind', 'mode', 'note', 'commit']), undo: body.undo === true };
        return okAnswer(service.dismissWarning(actor, projectRef, toText(params.sliceId), input));
      },
    },

    // "Move to milestone…": after `after`, else at its end. The slice's
    // version and the target milestone's pin what the dialog showed.
    'slice.move': {
      what: 'move slice',
      run({ service, actor, projectRef, params, body }) {
        const milestone = toText(body.milestone);
        if (!milestone) throw invalid('milestone names the milestone it goes to', 'milestone');
        if (body.after != null && typeof body.after !== 'string') throw invalid('after names a slice of that milestone', 'after');
        if (!Number.isSafeInteger(body.version)) throw invalid('version is the slice\'s version as shown', 'version');
        if (!Number.isSafeInteger(body.milestoneVersion)) throw invalid('milestoneVersion is the target milestone\'s version as shown', 'milestoneVersion');
        const after = toText(body.after) || null;
        return okAnswer(service.moveSlice(actor, projectRef, toText(params.sliceId), { milestone, after }, { version: body.version, milestoneVersion: body.milestoneVersion }));
      },
    },

    // A milestone's slices in a new order; a closed milestone keeps its
    // order (409 PROJECT_MILESTONE_CLOSED). The check and the write run in
    // one synchronous step.
    'slices.order': {
      what: 'reorder slices',
      run({ service, actor, projectRef, params, body }) {
        const version = versionOf(body, 'version', 'milestone\'s version as shown');
        const order = orderOf(body, 'order is the milestone\'s full list of slices');
        const milestoneRef = toText(params.milestoneId);
        const [milestone] = service.readProject(projectRef, { historyLimit: 0, milestone: milestoneRef }).milestones;
        if (milestone?.state === 'closed') {
          throw new ProjectError(PROJECT_ERRORS.milestoneClosed, 'the milestone is closed: its slices keep their order', { milestoneId: milestone.id });
        }
        return okAnswer(service.reorderSlices(actor, projectRef, milestoneRef, order, { version }));
      },
    },

    'milestones.order': {
      what: 'reorder milestones',
      run({ service, actor, projectRef, body }) {
        const version = versionOf(body, 'version', 'project\'s version as shown');
        const order = orderOf(body, 'order is the full list of milestones');
        return okAnswer(service.reorderMilestones(actor, projectRef, order, { version }));
      },
    },

    'milestone.add': {
      what: 'add milestone',
      run({ service, actor, projectRef, body }) {
        const version = versionOf(body, 'version', 'project\'s version as shown');
        return okAnswer(service.addMilestone(actor, projectRef, textFields(body, ['key', 'title', 'goal', 'after']), { version }));
      },
    },

    'milestone.change': {
      what: 'change milestone',
      run({ service, actor, projectRef, params, body }) {
        const version = versionOf(body, 'version', 'milestone\'s version as shown');
        const changes = textFields(body, ['key', 'title', 'goal']);
        if (!Object.keys(changes).length) throw invalid('key, title or goal: what to change', 'title');
        return okAnswer(service.updateMilestone(actor, projectRef, toText(params.milestoneId), changes, { version }));
      },
    },

    // A close refused for open slices answers 409 PROJECT_MILESTONE_NOT_DONE
    // with details.open. On this relay's page only (not an owner-path op).
    'milestone.close': milestoneStep((service) => service.closeMilestone, 'close milestone'),
    'milestone.reopen': milestoneStep((service) => service.reopenMilestone, 'reopen milestone'),
    'milestone.park': milestoneStep((service) => service.parkMilestone, 'park milestone'),
    'milestone.unpark': milestoneStep((service) => service.unparkMilestone, 'unpark milestone'),

    // Release groups and the release step (project-release-groups.mjs).
    // A new group pins the project's version; every other op the group's.
    'release.add': {
      what: 'add release group',
      run({ service, actor, projectRef, body }) {
        const version = versionOf(body, 'version', 'project\'s version as shown');
        return okAnswer(service.addReleaseGroup(actor, projectRef, textFields(body, ['key', 'title', 'goal', 'after']), { version }));
      },
    },
    'release.change': {
      what: 'change release group',
      run({ service, actor, projectRef, params, body }) {
        const version = versionOf(body, 'version', 'release group\'s version as shown');
        const changes = textFields(body, ['key', 'title', 'goal', 'after']);
        if (!Object.keys(changes).length) throw invalid('key, title, goal or after: what to change', 'title');
        return okAnswer(service.updateReleaseGroup(actor, projectRef, toText(params.releaseId), changes, { version }));
      },
    },
    // { add?: { milestones?, slices? }, remove?: { milestones?, slices? } }, keys or ids.
    'release.members': {
      what: 'fill release group',
      run({ service, actor, projectRef, params, body }) {
        const version = versionOf(body, 'version', 'release group\'s version as shown');
        const input = {};
        for (const part of ['add', 'remove']) {
          if (body[part] === undefined) continue;
          if (!isPlainObject(body[part])) throw invalid(`${part} is { milestones, slices }`, part);
          input[part] = {};
          for (const field of ['milestones', 'slices']) {
            const list = body[part][field];
            if (list === undefined) continue;
            if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) throw invalid(`${part}.${field} is a list of keys or ids`, `${part}.${field}`);
            input[part][field] = list;
          }
        }
        return okAnswer(service.setReleaseMembers(actor, projectRef, toText(params.releaseId), input, { version }));
      },
    },
    // A close refused for slices neither merged nor dropped answers 409
    // PROJECT_RELEASE_NOT_DONE with details.open.
    'release.close': {
      what: 'close release',
      run({ service, actor, projectRef, params, body }) {
        const version = versionOf(body, 'version', 'release group\'s version as shown');
        const input = textFields(body, ['releaseVersion', 'commit', 'tag', 'notes']);
        return okAnswer(service.closeRelease(actor, projectRef, toText(params.releaseId), input, { version }));
      },
    },
    'release.notes': {
      what: 'edit release notes',
      run({ service, actor, projectRef, params, body }) {
        const version = versionOf(body, 'version', 'release group\'s version as shown');
        return okAnswer(service.setReleaseNotes(actor, projectRef, toText(params.releaseId), textFields(body, ['notes']), { version }));
      },
    },
    'release.reopen': {
      what: 'reopen release',
      run({ service, actor, projectRef, params, body }) {
        const version = versionOf(body, 'version', 'release group\'s version as shown');
        return okAnswer(service.reopenRelease(actor, projectRef, toText(params.releaseId), { version }));
      },
    },
    'release.delete': {
      what: 'delete release group',
      run({ service, actor, projectRef, params, body }) {
        const version = body?.version === undefined ? undefined : versionOf(body, 'version', 'release group\'s version as shown');
        return okAnswer(service.deleteReleaseGroup(actor, projectRef, toText(params.releaseId), { version }));
      },
    },

    'slice.add': {
      what: 'add slice',
      run({ service, actor, projectRef, body }) {
        const version = versionOf(body, 'milestoneVersion', 'milestone\'s version as shown');
        const input = { ...textFields(body, ['milestone', 'key', 'title', 'notes', 'specRef', 'after', 'state']), ...dependsOnOf(body) };
        if (input.state !== undefined && !['planned', 'ready'].includes(input.state)) throw invalid('a new slice is planned or ready', 'state');
        return okAnswer(service.addSlice(actor, projectRef, input, { version }));
      },
    },

    // Its title, notes, spec and dependencies, and its state among planned,
    // ready and dropped (with a note). All of it or nothing: the edit, then
    // the state, in one transaction.
    'slice.change': {
      what: 'change slice',
      run({ service, actor, projectRef, params, body }) {
        const version = versionOf(body, 'version', 'slice\'s version as shown');
        const changes = { ...textFields(body, ['title', 'notes', 'specRef']), ...dependsOnOf(body) };
        const { state, note } = textFields(body, ['state', 'note']);
        if (state !== undefined && !OWNER_EDIT_STATES.includes(state)) throw invalid(`state is one of ${OWNER_EDIT_STATES.join(', ')} here`, 'state');
        if (note !== undefined && state === undefined) throw invalid('note goes with state (the move it explains)', 'note');
        if (!Object.keys(changes).length && state === undefined) throw invalid('title, notes, specRef, dependsOn or state: what to change', 'title');
        const sliceRef = toText(params.sliceId);
        return okAnswer(service.transact(() => {
          const edited = Object.keys(changes).length ? service.editSlice(actor, projectRef, sliceRef, changes, { version }) : null;
          const moved = state !== undefined
            ? service.setSliceState(actor, projectRef, sliceRef, { state, note }, { version: edited ? edited.version : version })
            : null;
          const { unchanged: _unchanged, ...answer } = { ...edited, ...moved };
          return [edited, moved].every((part) => !part || part.unchanged) ? { ...answer, unchanged: true } : answer;
        }));
      },
    },

    // A link is never edited, so it carries no version: one removed since
    // answers 404 PROJECT_LINK_NOT_FOUND.
    'link.remove': {
      what: 'remove link',
      run({ service, actor, projectRef, params }) {
        const linkId = Number(params.linkId);
        if (!Number.isSafeInteger(linkId) || linkId < 1) throw invalid('linkId is a link\'s number', 'linkId');
        return okAnswer(service.removeLink(actor, projectRef, linkId));
      },
    },

    // A group ({ groupId, relayId? }: this relay's when none); the answer is
    // the service's as it is. One of another relay is checked there before
    // the write (precheck: paired both ways, online, level 5, the group
    // there); its refusals are never stored. That relay is told after the
    // write (group_link).
    'group.attach': {
      async precheck({ body }) {
        const relay = toText(body.relayId);
        if (!relay || relay === parts.selfRelayId()) return null;
        if (!toText(body.groupId)) return groupOf(body.groupId, relay);
        return remoteGroups.check(relay, body.groupId);
      },
      run({ service, actor, projectRef, body, checked }) {
        const { group, refused } = checked?.group ? checked : groupOf(body.groupId, body.relayId);
        return refused || groupAnswer(projectRef, group, true, service.attachGroup(actor, projectRef, group));
      },
    },
    'group.detach': {
      run({ service, actor, projectRef, params }) {
        const { group, refused } = groupOf(params.groupId, params.relayId, { attach: false });
        return refused || groupAnswer(projectRef, group, false, service.detachGroup(actor, projectRef, group));
      },
    },

    // The owner's card answers: `{ decision: 'verify' | 'reject', note,
    // version }`; already decided or withdrawn is 409 PROJECT_ALREADY_DECIDED.
    'verification.answer': {
      refusal: cardRefusal,
      run({ actor, projectRef, params, body }) {
        return cards().ownerCard.decide(actor, { projectId: projectRef, verificationId: params.verificationId, decision: body.decision, note: body.note, version: body.version });
      },
    },
    // `{ decision: 'add' | 'edit' | 'dismiss', text }`.
    'rule_proposal.answer': {
      refusal: cardRefusal,
      run({ actor, projectRef, params, body }) {
        return cards().ruleCard.decide(actor, { projectId: projectRef, proposalId: params.proposalId, decision: body.decision, text: body.text });
      },
    },
  });

  // Write id → the run still on: a resend shares it.
  const inFlight = new Map();

  function refusalOf(op, error) {
    return { status: error.status, body: (op.refusal || routeRefusal)(error) };
  }

  // A refusal that is not the service's (the projects not ready yet, 503):
  // answered, never stored; anything else is the route's 500.
  function unavailable(error) {
    if (error?.status === 503) return { status: 503, body: { ok: false, error: error.message, code: error.code } };
    throw error;
  }

  function finish(op, out) {
    let body = out.body;
    if (out.after) {
      try {
        body = out.after()?.body || body;
      } catch (error) {
        logged(op.what || 'owner op', body?.projectId, `after failed: ${outcomeOf(error)}`);
      }
    }
    return { status: out.status, body };
  }

  // An op's check on another relay before its write: a refusal { status,
  // body } (never stored), or what it found for run() (`ctx.checked`).
  async function precheck(op, ctx) {
    if (!op.precheck) return null;
    const checked = await op.precheck(ctx);
    if (checked?.refused) {
      if (op.what) logged(op.what, ctx.projectRef, outcomeOf(checked.refused.body));
      return { refused: checked.refused };
    }
    ctx.checked = checked || null;
    return null;
  }

  async function runHere(op, ctx) {
    let out;
    try {
      const pre = await precheck(op, ctx);
      if (pre) return pre.refused;
      out = op.async ? await op.run(ctx) : op.run(ctx);
    } catch (error) {
      if (op.what) logged(op.what, ctx.projectRef, outcomeOf(error));
      if (error instanceof ProjectError) return refusalOf(op, error);
      return unavailable(error);
    }
    if (op.what) logged(op.what, out.body?.projectId || ctx.projectRef, out.status !== 200 ? outcomeOf(out.body) : out.body?.unchanged ? 'unchanged' : 'ok');
    return finish(op, out);
  }

  async function runStored(op, ctx, writeId) {
    const { service } = ctx;
    const replayed = (outcome) => ({ status: outcome.status, body: { ...outcome.body, replayed: true } });
    try {
      if (op.async) {
        const { projectId, outcome: prior } = service.ownerReplay(ctx.projectRef, writeId);
        if (prior) return replayed(prior);
        let out;
        try {
          out = await op.run({ ...ctx, projectRef: projectId });
        } catch (error) {
          if (!(error instanceof ProjectError)) throw error;
          const refused = refusalOf(op, error);
          if (!isProjectLocationError(error)) service.ownerStore(projectId, writeId, refused);
          throw error;
        }
        const outcome = { status: out.status, body: out.body };
        if (!op.stores || op.stores(outcome)) service.ownerStore(projectId, writeId, outcome);
        if (op.what) logged(op.what, projectId, out.status === 200 ? 'ok' : outcomeOf(out.body));
        return finish(op, out);
      }
      if (op.precheck) {
        // A write id seen before answers before anything is asked again.
        const { projectId, outcome: prior } = service.ownerReplay(ctx.projectRef, writeId);
        if (prior) return replayed(prior);
        const checking = { ...ctx, projectRef: projectId };
        const pre = await precheck(op, checking);
        if (pre) return pre.refused;
        ctx = { ...ctx, checked: checking.checked };
      }
      let after = null;
      const result = service.ownerWrite(ctx.projectRef, writeId, (project) => {
        const out = op.run({ ...ctx, projectRef: project.id });
        after = out.after || null;
        return { status: out.status, body: out.body };
      }, { refused: (error) => refusalOf(op, error) });
      if (result.replayed) return replayed(result.outcome);
      if (op.what) logged(op.what, result.projectId, result.outcome.status !== 200 ? outcomeOf(result.outcome.body) : result.outcome.body?.unchanged ? 'unchanged' : 'ok');
      return finish(op, { ...result.outcome, after });
    } catch (error) {
      if (op.what) logged(op.what, ctx.projectRef, outcomeOf(error));
      if (error instanceof ProjectError) return refusalOf(op, error);
      return unavailable(error);
    }
  }

  /**
   * Runs `name` as `actor` on the project `projectRef` (a key or an id).
   * `params` are the route's ids (sliceId, milestoneId, linkId, groupId,
   * verificationId, proposalId); `body` the request's. `writeId`: the owner
   * path's id, stored (see the top). Resolves { status, body }.
   */
  async function run(name, actor, projectRef, params = {}, body = {}, { writeId = null } = {}) {
    const op = Object.prototype.hasOwnProperty.call(OPS, name) ? OPS[name] : null;
    if (!op) throw new Error(`no owner op ${name}`);
    const ctx = {
      service: null,
      actor,
      projectRef: toText(projectRef),
      params: isPlainObject(params) ? params : {},
      body: isPlainObject(body) ? body : {},
    };
    try {
      ctx.service = parts.service();
    } catch (error) {
      return unavailable(error);
    }
    if (!writeId) return runHere(op, ctx);
    const running = inFlight.get(writeId);
    if (running) return running;
    const started = runStored(op, ctx, writeId);
    inFlight.set(writeId, started);
    started.then(() => {}, () => {}).finally(() => {
      if (inFlight.get(writeId) === started) inFlight.delete(writeId);
    });
    return started;
  }

  return { run, has: (name) => Object.prototype.hasOwnProperty.call(OPS, name), names: () => Object.keys(OPS) };
}

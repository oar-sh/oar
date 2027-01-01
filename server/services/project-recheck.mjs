'use strict';

// The re-check of a commit check that answered `pending` (no checkout, a
// remote-tracking ref not fetched yet, …), on the relay of the session that
// verified, in that session's checkout.
//
// When the project's relay (the home) took such a `verified` (applied, or
// waiting on the owner), this relay keeps a job in its tracker outbox
// (project-outbox.mjs, kind `recheck`): the slice, the commit, the project's
// repo as read (with the slice's own target branch, when it names one), and
// the verifying session's lineage root. Never a path: the
// checkout is found again at each run from this relay's database
// (project-verifier.mjs). The outbox runs it hourly for a week; the first
// definitive result (ok, missing, not_on_target) ends the runs and goes to
// the home under the job's write id, where the first one wins
// (project-service.mjs applyCommitRecheck). A home that is this relay takes
// it directly.
//
// The owner's "Check again" (checkAgain, on the home, the person's alone)
// asks the relay that made the check (`check_commit`); that relay runs the
// check only for a job it holds for the asking home and that slice
// (checkCommitFor), at most once per job in 10 minutes, and answers only the
// result, its time and the ref it ran on.
//
// A check that answered `ok` (at the verify, or delivered by a job) leaves a
// drift watch instead (project-drift-watch.mjs, `watch()`), which delivers
// through deliver() too.

import { REMOTE_OWNER_WRITE_ID_MARK } from '../../shared/remote-relay-contract.mjs';
import { shortId } from './remote-relay-replies.mjs';
import { PROJECT_ERRORS, ProjectError } from './project-service.mjs';
import { RECHECK_ACTION } from './project-outbox.mjs';
import { findSliceIn } from './project-peer.mjs';
import { sliceTargetBranch } from './project-slice-target.mjs';

const LOG_PREFIX = '[remote-relays]';
const PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{1,190}$/;
const SLICE_ID_RE = /^slc_[A-Za-z0-9_-]{1,190}$/;
// A paired relay's write id: a UUID, or short printable text.
const PEER_WRITE_ID_RE = /^[\x21-\x7e]{1,120}$/;
const DEFINITIVE = new Set(['ok', 'missing', 'not_on_target']);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parse(value) {
  try {
    return JSON.parse(String(value ?? '')) || {};
  } catch {
    return {};
  }
}

function noRecheck(message, details = {}) {
  return new ProjectError(PROJECT_ERRORS.noRecheck, message, details);
}

// The fields of a check a job keeps and a delivery sends: no evidence
// sentence, no path, no git output.
function keptCheck(check) {
  return {
    result: check.result,
    ...(check.result === 'pending' && text(check.reason) ? { reason: check.reason } : {}),
    checkedAt: text(check.checkedAt) || null,
    ...(text(check.remote) ? { remote: check.remote } : {}),
    ...(text(check.ref) ? { ref: check.ref } : {}),
  };
}

// The check a slice's verification rests on: its `verified` evidence, or
// that of its verification waiting on the owner. Null otherwise.
function storedCheck(service, view, slice) {
  if (slice.state === 'verified') return { check: slice.verified?.check || null, by: slice.verified?.by || null };
  if (slice.state === 'implemented') {
    const waiting = service.pendingVerifications(view.project.id).verifications.find((item) => item.sliceId === slice.id);
    if (waiting) return { check: waiting.evidence?.check || null, by: waiting.requestedBy || null };
  }
  return null;
}

/**
 * `parts` from createProjectParts; `outbox` the tracker outbox (or null);
 * `remote()` the paired relays' side (deliverRecheck, askCheckCommit), or
 * null; `registry` the pairings; `watch()` the drift watch, or null.
 */
export function createProjectRecheck({ parts, outbox, remote = () => null, registry = null, watch = () => null, randomUUID, logger = console } = {}) {
  function warn(line) {
    try { logger?.warn?.(`${LOG_PREFIX} recheck ${line}`); } catch {}
  }

  /**
   * A `verified` the home took with this relay's commit check: a job when
   * the check is `pending` and the home applied it or keeps it for the
   * owner; an `ok` one (also an agent's re-check the home stored) leaves a
   * drift watch and ends the slice's live job.
   * `answer` is the home's (or this relay's) answer to the write.
   */
  function noteVerified({ home, projectId, sliceId, commitCheck, repo, targetBranch = null, conversationId, answer } = {}) {
    // A `verified` again the home did not take (a re-check that did not
    // count, or a home that knows none) leaves nothing.
    const steps = Array.isArray(answer?.done) ? answer.done : [];
    // A merged mark's check alone verified nothing: no watch, no re-check.
    if (steps.some((item) => item?.step === 'merged') && !steps.some((item) => item?.step === 'state')) return;
    // External evidence is checked once, never watched or re-checked.
    if (steps.some((item) => item?.external) || answer?.external) return;
    const taken = steps.find((item) => item?.step === 'state') || answer;
    if (taken?.unchanged === true) return;
    if (commitCheck?.result === 'ok' && watch()) {
      const root = parts.verifier().verifierContext(text(conversationId)).conversationId || text(conversationId);
      const watched = watch().watchVerified({ home, projectId, sliceId, commitCheck, repo, targetBranch, conversationId, root, writeId: text(randomUUID()), answer });
      // The new verify supersedes a job an older one of the slice left here.
      if (watched) outbox?.endRechecks?.(text(home), text(projectId), text(sliceId), { reason: 'replaced', watches: false });
      return;
    }
    if (!outbox?.available() || commitCheck?.result !== 'pending') return;
    const step = (Array.isArray(answer?.done) ? answer.done : []).find((item) => item?.step === 'state') || answer;
    if (!(step?.state === 'verified' || step?.status === 'awaiting_owner')) return;
    if (!text(home) || !PROJECT_ID_RE.test(text(projectId)) || !SLICE_ID_RE.test(text(sliceId)) || !isPlainObject(repo)) return;
    const root = parts.verifier().verifierContext(text(conversationId)).conversationId || text(conversationId);
    outbox.addRecheck({
      home: text(home),
      projectId: text(projectId),
      sliceId: text(sliceId),
      writeId: text(randomUUID()),
      body: { commit: text(commitCheck.commit).toLowerCase(), repo, ...(text(targetBranch) ? { targetBranch: text(targetBranch) } : {}), conversationId: root },
      conversationId: text(conversationId),
      lineageRoot: root,
    });
  }

  /** One run of a job's check: { check } (kept fields), or { refused: code } when it cannot run any more. */
  async function run(row) {
    const body = parse(row.body_json);
    try {
      const check = await parts.verifier().checkForVerify({ conversationId: text(body.conversationId), repo: body.repo, targetBranch: text(body.targetBranch) || null, commit: text(body.commit) });
      return check ? { check: keptCheck(check) } : { refused: PROJECT_ERRORS.invalid };
    } catch (error) {
      if (error instanceof ProjectError) return { refused: error.code };
      throw error;
    }
  }

  // The project lives here: the result is applied directly, as the
  // verifying session of this relay, with no request (`unsent`).
  function deliverHere(row, check) {
    const body = parse(row.body_json);
    const actor = { kind: 'agent', relayId: parts.selfRelayId(), conversationId: text(body.conversationId), rights: [] };
    try {
      const answer = parts.service().applyCommitRecheck(actor, row.project_id, text(body.sliceId), { commit: text(body.commit), check }, { writeId: row.write_id });
      const superseded = answer?.superseded === true;
      return { applied: !superseded, status: 200, unsent: true, ...(superseded ? { superseded: true } : {}), ...(answer?.duplicate ? { duplicate: true } : {}) };
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      if (error.code === PROJECT_ERRORS.moving) return { stop: 'project', unsent: true };
      // Moved away to a paired relay: the job follows it, and its next
      // delivery goes there past the same gates as any other.
      const movedTo = error.code === PROJECT_ERRORS.moved ? text(error.details?.homeRelayId) : '';
      if (movedTo && movedTo !== parts.selfRelayId()) {
        outbox.retarget(row.home_relay_id, row.project_id, movedTo);
        return { stop: 'project', unsent: true };
      }
      return { applied: false, status: error.status, code: error.code, unsent: true };
    }
  }

  async function deliver(row, check) {
    const sent = keptCheck(check);
    let result;
    if (text(row.home_relay_id) === parts.selfRelayId()) result = deliverHere(row, sent);
    else if (remote()) result = await remote().deliverRecheck(row, sent);
    else result = { stop: 'home' };
    // Only the code: a check time ahead of the home's clock is refused there.
    if (result?.code) warn(`${shortId(row.write_id)} ended: ${result.code}`);
    // A job's `ok` that the home took: its row goes on as a drift watch.
    const watched = result?.applied && !result.superseded ? watch()?.watchOf(sent) : null;
    return watched ? { ...result, watch: watched } : result;
  }

  outbox?.setRechecker({ run, deliver });

  /**
   * check_commit for `home` (the asking relay; this relay for its own
   * projects): runs the check of the job held for that home and slice, as
   * outbox.checkAgain allows. Throws PROJECT_RECHECK_EXPIRED past its week,
   * PROJECT_NO_RECHECK when there is none or it has ended otherwise (a
   * definitive result held, or settled). Answers only the
   * result, its time and the remote and ref it ran on.
   */
  async function checkCommitFor(home, projectId, sliceId) {
    if (!PROJECT_ID_RE.test(text(projectId)) || !SLICE_ID_RE.test(text(sliceId))) {
      throw new ProjectError(PROJECT_ERRORS.invalid, 'check_commit takes the project id and the slice id', { field: 'projectId' });
    }
    const answer = outbox?.available() ? await outbox.checkAgain(text(home), text(projectId), text(sliceId)) : null;
    if (answer?.expired) {
      throw new ProjectError(PROJECT_ERRORS.recheckExpired, 'the re-check of that slice ran its week and ended', { projectId, sliceId });
    }
    if (!answer) throw noRecheck('this relay holds no live re-check of that slice for the asking relay', { projectId, sliceId });
    const { result, checkedAt, remote: checkRemote, ref } = answer.check;
    return { result, checkedAt: checkedAt || null, ...(text(checkRemote) ? { remote: checkRemote } : {}), ...(text(ref) ? { ref } : {}) };
  }

  /**
   * The owner's "Check again" on the home: the person's alone. Asks the
   * relay that made the slice's pending check (this relay included), and
   * applies a definitive answer as the first one wins. Answers
   * { projectId, sliceId, result, checkedAt, applied?, superseded? }.
   */
  async function checkAgain(actor, projectRef, sliceRef) {
    if (actor?.kind !== 'person') {
      throw new ProjectError(PROJECT_ERRORS.ownerOnly, 'checking a commit again is the owner\'s alone', { what: 'check again' });
    }
    const service = parts.service();
    const view = service.readProject(projectRef, { historyLimit: 0 });
    const slice = findSliceIn(view, sliceRef);
    const stored = storedCheck(service, view, slice);
    const check = stored?.check;
    if (!check || check.result !== 'pending' || !text(check.relayId)) {
      throw noRecheck('the slice has no pending commit check to run again', { sliceId: slice.id });
    }
    const self = parts.selfRelayId();
    let entry = null;
    let answer;
    if (check.relayId === self) {
      answer = await checkCommitFor(self, view.project.id, slice.id);
    } else {
      entry = ((await registry?.list?.()) || []).find((item) => text(item?.relayId) === check.relayId && !item.identityHold) || null;
      if (!entry || !remote()) throw noRecheck('the relay that made the check is not paired with this one now', { sliceId: slice.id, relayId: check.relayId });
      try {
        answer = await remote().askCheckCommit(entry, view.project.id, slice.id);
      } catch (error) {
        const code = text(error?.remoteBody?.code);
        if (code && Object.values(PROJECT_ERRORS).includes(code)) throw new ProjectError(code, text(error.remoteBody.error) || code, { sliceId: slice.id });
        throw error;
      }
    }
    const out = { projectId: view.project.id, sliceId: slice.id, result: answer.result, checkedAt: answer.checkedAt };
    if (!DEFINITIVE.has(answer.result)) return out;
    // An older verifier answers no ref and knows no slice target: it checked
    // the project's branch, not this slice's. Nothing is applied, and the
    // answer says so (otherBranch); its job's delivery is superseded too.
    if (!text(answer.ref) && sliceTargetBranch(slice)) return { ...out, applied: false, otherBranch: true };
    const by = isPlainObject(stored.by) ? stored.by : {};
    const applied = service.applyCommitRecheck({
      kind: check.relayId === self ? 'agent' : 'peer',
      relayId: check.relayId,
      conversationId: text(by.conversationId) || RECHECK_ACTION,
      relayName: text(entry?.name),
      rights: [],
    }, view.project.id, slice.id, { commit: check.commit, check: { result: answer.result, checkedAt: answer.checkedAt, ...(text(answer.remote) ? { remote: answer.remote } : {}), ...(text(answer.ref) ? { ref: answer.ref } : {}) } }, { writeId: `${check.relayId}:again-${text(randomUUID())}` });
    return { ...out, applied: applied?.superseded !== true, ...(applied?.superseded ? { superseded: true } : {}) };
  }

  // ─── The peer paths ────────────────────────────────────────────────────────

  const handlers = {
    // On the home: a job's result from the relay that made the check.
    async [RECHECK_ACTION]({ relayId, relayName, body, origin }) {
      const args = isPlainObject(body.args) ? body.args : {};
      const sent = text(body.writeId);
      if (!PEER_WRITE_ID_RE.test(sent)) throw new ProjectError(PROJECT_ERRORS.invalid, 'a re-check result needs its write id', { field: 'writeId' });
      // `owner:` marks the owner's writes from a paired relay's page (project-owner-ops.mjs).
      if (sent.startsWith(REMOTE_OWNER_WRITE_ID_MARK)) {
        throw new ProjectError(PROJECT_ERRORS.invalid, `a re-check result's write id may not start with "${REMOTE_OWNER_WRITE_ID_MARK}"`, { field: 'writeId' });
      }
      if (!PROJECT_ID_RE.test(text(args.project)) || !SLICE_ID_RE.test(text(args.slice))) {
        throw new ProjectError(PROJECT_ERRORS.invalid, 'a re-check result names the project id and the slice id', { field: 'args' });
      }
      const actor = { kind: 'peer', relayId, conversationId: text(origin?.conversationId) || RECHECK_ACTION, calledAs: text(origin?.conversationId), relayName, rights: [] };
      let answer;
      try {
        answer = parts.service().applyCommitRecheck(actor, text(args.project), text(args.slice), { commit: body.commit, check: body.check }, { writeId: `${relayId}:${sent}` });
      } catch (error) {
        // A refused result leaves one line here, its code only.
        try {
          logger?.log?.(`${LOG_PREFIX} peer ${RECHECK_ACTION} relay=${shortId(relayId)} → ${/^[A-Z][A-Z0-9_]{1,60}$/.test(text(error?.code)) ? text(error.code) : 'error'}`);
        } catch {}
        throw error;
      }
      try {
        logger?.log?.(`${LOG_PREFIX} peer ${RECHECK_ACTION} relay=${shortId(relayId)} → ${answer?.superseded ? 'superseded' : (answer?.duplicate ? 'duplicate' : 'ok')}`);
      } catch {}
      return answer;
    },
    // On the verifier: the owner's "Check again" from the job's home.
    async check_commit({ relayId, body }) {
      return checkCommitFor(relayId, body.projectId, body.sliceId);
    },
  };

  return { noteVerified, run, deliver, checkCommitFor, checkAgain, handlers };
}

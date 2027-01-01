'use strict';

// A paired relay's project page, opened here: this relay's
// person reads the page its home answers (`owner_page`) and writes through
// it (`owner_write`). The routes are person-only (project-routes.mjs); this
// module finds the home, checks its tracker level, calls it and passes the
// answer on.
//
// - A home below level 4 (PROJECTS_WITH_OWNER_PAGE), or one that answers
//   404 on the peer path now, is PROJECT_HOME_OUTDATED (409): open it there.
// - A home that refuses this relay's key (PEER_KEY_REQUIRED, 401) is
//   PROJECT_HOME_NOT_PAIRED (403) with the re-add advice; never offline.
// - A home that does not answer is PROJECT_HOME_OFFLINE (503). A write is
//   sent once more under the same write id; still no answer: its outcome is
//   unknown (`outcome: 'unknown'`, the write id) and the page reads again.
// - The home's own refusals pass through, clipped.
// - A read gets this relay's own part fresh: its sessions, cards and usage
//   share go in as the `self` entry, in place of the one the home kept.

import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_PROJECT_PEER_PATHS,
  remoteRelayOneWayAdvice,
  remoteRelayReAddAdvice,
} from '../../shared/remote-relay-contract.mjs';
import { isMissingRemoteRoute, isRemoteRelayError } from './remote-relay-replies.mjs';
import { outboxFailure } from './project-outbox.mjs';
import { PROJECTS_CAPABILITY, PROJECTS_WITH_OWNER_PAGE } from './project-remote.mjs';
import { PROJECT_ERRORS } from './project-service.mjs';
import { cleanActivity } from './project-activity.mjs';
import { uncheckedUsageLinks, usageWarning } from './project-usage-links.mjs';

export const PROJECT_OWNER_PAGE_TIMEOUT_MS = 10_000;
export const PROJECT_OWNER_WRITE_TIMEOUT_MS = 10_000;
// Ops for which the home may call another relay itself (a verifier, the
// group's relay).
export const PROJECT_OWNER_SLOW_OP_TIMEOUT_MS = 30_000;
const SLOW_OPS = new Set(['slice.check_again', 'slice.verify', 'group.attach']);
// The identity read when the stored level is below the page's.
const IDENTITY_TIMEOUT_MS = 5_000;
const IDENTITY_PATH = '/api/relay/identity';
const ERROR_MAX = 500;
const CODE_MAX = 100;
const DETAILS_MAX = 4_000;
const OP_MAX = 60;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(value, max) {
  const said = text(value);
  return said.length > max ? said.slice(0, max) : said;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function refusal(status, code, error, details = null) {
  return { status, body: { ok: false, error, code, ...(details ? { details } : {}) } };
}

// The home's words for a refusal, held to a size a page shows.
function boundedDetails(details) {
  if (!isPlainObject(details)) return null;
  try {
    return JSON.stringify(details).length <= DETAILS_MAX ? details : null;
  } catch {
    return null;
  }
}

function remoteCode(error) {
  return text(error?.remoteBody?.code);
}

// A route the home does not have: a 404 without a code of its own.
function missingRoute(error) {
  return isMissingRemoteRoute(error) && !remoteCode(error);
}

function notPaired(error) {
  const code = text(error?.code);
  return code === REMOTE_RELAY_ERROR_CODES.peerKeyRequired
    || code === REMOTE_RELAY_ERROR_CODES.unauthorized
    || Number(error?.status) === 401;
}

// No answer at all: no connection, a timeout, a 502/503/504 without the
// home's code (a 500 is the home's answer).
const NO_ANSWER_STATUSES = new Set([502, 503, 504]);
function noAnswer(error) {
  if (!isRemoteRelayError(error)) return false;
  if (text(error.code) === REMOTE_RELAY_ERROR_CODES.offline) return true;
  return NO_ANSWER_STATUSES.has(Number(error.status)) && !remoteCode(error);
}

// How a write through the home failed: a 502/503/504 that carries the
// home's own code (503 PROJECT_UNAVAILABLE, ...) is its answer, passed on as
// it is, never an unsure outcome; otherwise as the outbox reads it.
function writeFailure(error) {
  return remoteCode(error) ? null : outboxFailure(error);
}

/**
 * `parts` from createProjectParts; `registry` and `client` reach the paired
 * relays; `selfName()` this relay's name; `randomUUID()` mints write ids.
 */
export function createProjectRemotePage({
  parts,
  registry,
  client,
  selfName = () => '',
  randomUUID,
  logger = console,
} = {}) {
  async function entryOf(relayId) {
    const id = text(relayId);
    if (!id || !registry || !client) return null;
    let entries = [];
    try {
      entries = (await registry.list()) || [];
    } catch {
      entries = [];
    }
    return entries.find((entry) => entry && text(entry.relayId) === id) || null;
  }

  function homeDetails(entry, extra = {}) {
    return {
      homeRelayId: text(entry.relayId) || null,
      relayName: text(entry.name) || null,
      url: text(entry.url) || null,
      lastSeenAt: text(entry.lastSeenAt) || null,
      ...extra,
    };
  }

  function outdated(entry, level) {
    const name = text(entry.name) || 'The home relay';
    return refusal(409, REMOTE_RELAY_ERROR_CODES.projectHomeOutdated,
      `${name} runs an older OAR that does not show its projects' pages to a paired relay (${PROJECTS_CAPABILITY} ${PROJECTS_WITH_OWNER_PAGE}): open the project there.`,
      homeDetails(entry, { capability: PROJECTS_CAPABILITY, level, needed: PROJECTS_WITH_OWNER_PAGE }));
  }

  function notPairedRefusal(entry, { oneWay = false } = {}) {
    const name = text(entry.name) || 'the home relay';
    const advice = oneWay ? remoteRelayOneWayAdvice(name) : remoteRelayReAddAdvice(name);
    return refusal(403, REMOTE_RELAY_ERROR_CODES.projectHomeNotPaired,
      `${name} does not take this relay's calls as a pairing now: ${advice}.`,
      homeDetails(entry));
  }

  function offline(entry, { write = false, writeId = null } = {}) {
    const name = text(entry.name) || 'The home relay';
    const seen = text(entry.lastSeenAt) ? `last seen ${text(entry.lastSeenAt)}` : 'not seen yet';
    const said = writeId
      ? `${name} did not answer after the change was sent (${seen}): the change may have reached ${name}; the page is read again.`
      : `${name}, the project's home, is offline (${seen}). Nothing was ${write ? 'sent or changed' : 'read'}; try again when it is back.`;
    return refusal(503, REMOTE_RELAY_ERROR_CODES.projectHomeOffline, said,
      homeDetails(entry, writeId ? { outcome: 'unknown', writeId } : {}));
  }

  // The home's refusal as it said it; a move back here opens the page here.
  async function passed(entry, error) {
    const body = isPlainObject(error?.remoteBody) ? error.remoteBody : {};
    const status = Number.isInteger(Number(error?.status)) && Number(error.status) >= 400 ? Number(error.status) : 502;
    const code = clip(body.code, CODE_MAX) || text(error?.code) || REMOTE_RELAY_ERROR_CODES.internal;
    const details = { ...(boundedDetails(body.details) || {}), relayName: text(entry.name) || null };
    if (code === PROJECT_ERRORS.moved) {
      const movedTo = text(body.details?.homeRelayId);
      if (movedTo && movedTo === text(parts.selfRelayId?.())) details.here = true;
      else if (movedTo) {
        try { parts.groupLinks?.()?.mirror?.()?.repoint?.(text(entry.relayId), text(body.details?.projectId), movedTo); } catch {}
        const there = await entryOf(movedTo);
        details.relay = there ? { name: text(there.name) || null, url: text(there.url) || null } : null;
      }
    }
    return refusal(status, code, clip(body.error, ERROR_MAX) || clip(error?.message, ERROR_MAX) || 'The home relay refused it.', details);
  }

  // The home's tracker level: the stored one, else its identity read now
  // (the stored copy is as old as the last probe).
  async function levelOf(entry) {
    const stored = Number(entry.projectsLevel) || 0;
    if (stored >= PROJECTS_WITH_OWNER_PAGE) return stored;
    let identity = null;
    try {
      identity = await client.request(entry, 'GET', IDENTITY_PATH, { timeoutMs: IDENTITY_TIMEOUT_MS });
    } catch (error) {
      if (!isMissingRemoteRoute(error)) throw error;
    }
    const level = Number(identity?.remoteRelays?.projects);
    return Number.isFinite(level) ? level : 0;
  }

  // The home, checked: `{ entry }` or `{ out }` (a refusal to answer).
  async function home(relayId, { write = false } = {}) {
    const entry = await entryOf(relayId);
    if (!entry || entry.identityHold || entry.inboundOnly) {
      return {
        out: refusal(409, REMOTE_RELAY_ERROR_CODES.projectHomeUnpaired,
          entry ? `${text(entry.name) || 'That relay'} is not one this relay calls now: open the project there.` : 'That relay is not paired with this one.',
          entry ? homeDetails(entry) : { homeRelayId: text(relayId) || null }),
      };
    }
    if (entry.peerTokenState === 'unlisted') return { out: notPairedRefusal(entry, { oneWay: true }) };
    try {
      const level = await levelOf(entry);
      if (level < PROJECTS_WITH_OWNER_PAGE) return { out: outdated(entry, level) };
    } catch (error) {
      if (notPaired(error)) return { out: notPairedRefusal(entry) };
      if (noAnswer(error)) return { out: offline(entry, { write }) };
      return { out: await passed(entry, error) };
    }
    return { entry };
  }

  // This relay's own part of the page, fresh (in place of the one the home
  // kept from its last ask): `own` its activity entry, `groupNames` its groups' names.
  function ownPart(homeRelayId, page) {
    const projectId = text(page?.project?.id);
    const keys = new Map();
    for (const milestone of Array.isArray(page?.milestones) ? page.milestones : []) {
      for (const slice of Array.isArray(milestone?.slices) ? milestone.slices : []) keys.set(text(slice?.id), text(slice?.key));
    }
    const key = (row) => keys.get(text(row?.sliceId)) || '';
    let filed = { sessions: [], cards: [] };
    try {
      // With the sessions of this relay's groups the home lists as attached.
      const groupIds = (Array.isArray(page?.groups) ? page.groups : []).filter((group) => group?.viewer === true).map((group) => text(group?.groupId));
      filed = parts.filings().ofProject({ homeRelayId, projectId, withActivity: true, ...(groupIds.length ? { groupIds } : {}) });
    } catch (error) {
      logger?.warn?.(`[projects] own part of a remote page failed: ${String(error?.code || error?.name || 'error')}`);
    }
    let share = null;
    try {
      const counter = parts.usage?.() || null;
      const part = counter?.peerAnswer?.({ homeRelayId, projectId }) || null;
      share = counter && part ? counter.partTotals(part) : null;
    } catch {
      share = null;
    }
    const clean = cleanActivity(filed);
    const titleOf = (rows, id) => text((Array.isArray(rows) ? rows : []).find((row) => row?.id === id)?.title) || null;
    // This relay's groups' names, for their rows on the page (the home names only its own).
    const groupNames = isPlainObject(filed.groupNames) ? filed.groupNames : {};
    const entry = {
      id: 'self',
      self: true,
      relayId: text(parts.selfRelayId?.()) || null,
      name: text(selfName()) || null,
      reachable: true,
      sessions: clean.sessions.map((row) => ({ ...row, sliceKey: key(row), title: titleOf(filed.sessions, row.id) })),
      cards: clean.cards.map((row) => ({ ...row, sliceKey: key(row), title: titleOf(filed.cards, row.id) })),
      usage: share,
    };
    return { own: entry, groupNames };
  }

  /**
   * GET: the page, or `historyBefore` its older history; `usage`: with the
   * whole usage block (an older home sends it always). Resolves `{ status, body }`.
   */
  async function read(relayId, projectId, { historyBefore = null, usage = false } = {}) {
    const ref = text(projectId);
    if (!ref) return refusal(400, PROJECT_ERRORS.invalid, 'The project is not named.');
    const older = historyBefore != null && historyBefore !== '';
    const before = Number(historyBefore);
    if (older && (!Number.isSafeInteger(before) || before < 1)) {
      return refusal(400, PROJECT_ERRORS.invalid, 'historyBefore is a change number.', { field: 'historyBefore' });
    }
    const checked = await home(relayId);
    if (checked.out) return checked.out;
    const { entry } = checked;
    const args = { projectId: ref, ...(older ? { historyBefore: before } : (usage === true ? { usage: true } : {})) };
    let body;
    try {
      body = await client.request(entry, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS.owner_page, { body: { args }, hops: 1, timeoutMs: PROJECT_OWNER_PAGE_TIMEOUT_MS });
    } catch (error) {
      if (missingRoute(error)) return outdated(entry, Number(entry.projectsLevel) || 0);
      if (notPaired(error)) return notPairedRefusal(entry);
      if (noAnswer(error)) return offline(entry);
      return passed(entry, error);
    }
    const homeRelayId = text(entry.relayId);
    if (args.historyBefore != null) {
      return { status: 200, body: { ok: true, homeRelayId, projectId: text(body?.projectId) || ref, history: body?.history || null } };
    }
    const page = isPlainObject(body?.page) ? body.page : {};
    const activity = (Array.isArray(page.activity) ? page.activity : []).filter((item) => item?.viewer !== true);
    const { own, groupNames } = ownPart(homeRelayId, page);
    // This relay's usage under links toward the home it has not checked yet.
    let unchecked = null;
    try {
      unchecked = usageWarning(uncheckedUsageLinks(parts?.database?.(), { homeRelayId }));
    } catch {
      unchecked = null;
    }
    const named = (group) => (group?.viewer === true && groupNames[text(group.groupId)] ? { ...group, name: groupNames[text(group.groupId)] } : group);
    return {
      status: 200,
      body: {
        ...page,
        ...(Array.isArray(page.groups) ? { groups: page.groups.map(named) } : {}),
        ...(unchecked ? { warnings: [...(Array.isArray(page.warnings) ? page.warnings : []), unchecked] } : {}),
        activity: [own, ...activity],
        home: { ...(isPlainObject(page.home) ? page.home : {}), self: false, relayId: homeRelayId, url: text(entry.url) || null },
        homeRelayId,
      },
    };
  }

  /** POST: one owner op `{ op, params, body }` on the home. Resolves `{ status, body }`. */
  async function write(relayId, projectId, input = {}) {
    const ref = text(projectId);
    const op = clip(input?.op, OP_MAX);
    if (!ref || !op) return refusal(400, PROJECT_ERRORS.invalid, 'A change names the project and its op.');
    const checked = await home(relayId, { write: true });
    if (checked.out) return checked.out;
    const { entry } = checked;
    const writeId = text(randomUUID());
    const args = {
      op,
      projectId: ref,
      params: isPlainObject(input?.params) ? input.params : {},
      body: isPlainObject(input?.body) ? input.body : {},
      writeId,
    };
    const timeoutMs = SLOW_OPS.has(op) ? PROJECT_OWNER_SLOW_OP_TIMEOUT_MS : PROJECT_OWNER_WRITE_TIMEOUT_MS;
    let unsure = false;
    let lastError = null;
    // Sent once more under the same write id when no answer came: the home
    // answers a write id it ran with its stored answer.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop -- the resend follows the first send
        const body = await client.request(entry, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS.owner_write, { body: { args }, hops: 1, timeoutMs });
        const { relay: _relay, ok: _ok, ...answer } = isPlainObject(body) ? body : {};
        return { status: 200, body: { ok: true, ...answer, homeRelayId: text(entry.relayId) } };
      } catch (error) {
        lastError = error;
        const failed = writeFailure(error);
        if (failed === 'unsure') unsure = true;
        if (failed === 'unsent' || failed === 'unsure') continue;
        break;
      }
    }
    const error = lastError;
    const failed = writeFailure(error);
    if (failed === 'unsent' || failed === 'unsure') {
      return unsure ? offline(entry, { write: true, writeId }) : offline(entry, { write: true });
    }
    // An answer (after a resend too: the home answers a write id it ran
    // with its stored answer).
    if (missingRoute(error)) return outdated(entry, Number(entry.projectsLevel) || 0);
    if (notPaired(error)) return notPairedRefusal(entry);
    return passed(entry, error);
  }

  return { read, write };
}

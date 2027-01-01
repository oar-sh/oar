'use strict';

// The home side of the owner's page on a paired relay: the person who owns
// this relay opens one of its projects on another relay's page, and that
// relay calls here with the key of its pairing (createProjectPeer's gates
// and log lines, project-peer.mjs).
//
// - `owner_page { projectId, historyBefore? }`: the page as this relay's
//   own person sees it, cleaned for the viewer (project-owner-page.mjs). It
//   answers from the paired relays' kept activity and never waits on them;
//   when they are due to be asked again, that runs in the background.
// - `owner_write { op, projectId, params, body, writeId }`: one op of
//   REMOTE_OWNER_WRITE_OPS (project-owner-ops.mjs) as the person, from that
//   relay: actor `{ kind: 'person', viaRelayId, relayName }`, write id
//   `<viewer relay>:owner:<sent>`. Every other owner step (close, settings,
//   the repository proposal, move, import) is the home's alone.
//
// Admission: never a call of an agent (origin.conversationId:
// AUTH_PERSON_REQUIRED). A write needs the op's permission in this relay's
// entry for the caller, a level this relay's owner set (an inbound-only
// entry's default is not: owner_level_not_set).

import {
  REMOTE_OWNER_LEVEL_UNSET,
  REMOTE_OWNER_WRITE_ID_MARK,
  REMOTE_OWNER_WRITE_OPS,
  REMOTE_RELAY_ERROR_CODES,
  normalizeRemoteRelayPermission,
} from '../../shared/remote-relay-contract.mjs';
import { PROJECT_ERRORS, PROJECT_LIMITS, ProjectError } from './project-service.mjs';
import { createProjectPage, pageHistory } from './project-page.mjs';
import { cleanOwnerPage, ownerLevelSet, ownerOpsFor } from './project-owner-page.mjs';

export const OWNER_PAGE_ACTION = 'owner_page';
export const OWNER_WRITE_ACTION = 'owner_write';
export const AUTH_PERSON_REQUIRED = 'AUTH_PERSON_REQUIRED';

// A sent write id: a UUID or up to 120 printable characters (as an agent's).
const SENT_WRITE_ID_RE = /^[\x21-\x7e]{1,120}$/;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const invalid = (message, field) => new ProjectError(PROJECT_ERRORS.invalid, message, { field });

// Kept in project-owner-page.mjs (no imports there), so project-peer.mjs can
// use them too.
export { ownerLevelSet, ownerOpsFor };

// A refusal the op answered as its route does ({ status, body }), thrown as
// the ProjectError createProjectPeer answers with that status.
function refusalOf(out) {
  const body = isPlainObject(out?.body) ? out.body : {};
  const status = Number.isInteger(out?.status) ? out.status : 500;
  const code = text(body.code) || (status >= 500 ? REMOTE_RELAY_ERROR_CODES.internal : PROJECT_ERRORS.invalid);
  const details = { ...(isPlainObject(body.details) ? body.details : {}), ...(body.replayed === true ? { replayed: true } : {}) };
  const error = new ProjectError(code, text(body.error) || 'The change was refused.', details);
  error.status = status;
  return error;
}

/**
 * `parts` from createProjectParts; `registry` the relay registry (names of
 * paired relays); `selfName()` this relay's name. Answers the `handlers`
 * for createProjectPeer.
 */
export function createProjectOwnerPeer({ parts, registry = null, selfName = async () => '' } = {}) {
  let sessionStmt = null;
  const sessionOf = (id) => {
    const db = parts.database?.();
    if (!db || !text(id)) return null;
    sessionStmt ??= db.prepare('SELECT id, title FROM conversations WHERE id = ?');
    return sessionStmt.get(text(id)) || null;
  };
  const relayNameOf = (relayId) => {
    try {
      const entries = registry?.listAll?.() || registry?.list?.() || [];
      return text(entries.find?.((entry) => entry?.relayId === relayId)?.name);
    } catch {
      return '';
    }
  };
  // The paired relays' part of the page: what is kept now; asking them, when
  // due, runs on its own and the next read shows it.
  const gather = async (projectId, { lastState = false } = {}) => {
    const shared = parts.gather?.();
    if (!shared) return [];
    shared.gather(projectId, { ask: true }).catch(() => {});
    return shared.gather(projectId, lastState ? { keptOnly: true, lastState } : { keptOnly: true });
  };
  const page = createProjectPage({
    parts,
    sessionOf,
    relayNameOf,
    gather,
    moveState: (id) => parts.move?.()?.moveState?.(id) ?? null,
  });

  function needPerson(origin, what) {
    if (text(origin?.conversationId)) {
      throw new ProjectError(AUTH_PERSON_REQUIRED, `${what} is for the person who owns this relay, not for an agent`);
    }
  }

  async function home() {
    let name = '';
    try {
      name = text(await selfName());
    } catch {
      name = '';
    }
    return { relayId: parts.selfRelayId(), name };
  }

  async function ownerPage({ relayId, body, origin, entry }) {
    needPerson(origin, 'The owner\'s page');
    const args = isPlainObject(body?.args) ? body.args : {};
    const projectRef = text(args.projectId);
    if (!projectRef) throw invalid('owner_page names the project (projectId)', 'projectId');
    const self = await home();
    if (args.historyBefore != null) {
      const before = Number(args.historyBefore);
      if (!Number.isSafeInteger(before) || before < 1) throw invalid('historyBefore is a change number', 'historyBefore');
      const service = parts.service();
      const projectId = service.readProject(projectRef, { historyLimit: 0 }).project.id;
      return { projectId, history: pageHistory(service, projectId, self.relayId, { before }) };
    }
    // `usage`: the whole usage block too (the page's 📈 modal).
    const read = await page.read(projectRef, { ask: false, ...(args.usage === true ? { usage: true } : {}) });
    return {
      projectId: read.project.id,
      page: cleanOwnerPage(read, {
        home: self,
        viewerRelayId: relayId,
        relayNameOf,
        now: new Date(parts.now?.() ?? Date.now()).toISOString(),
        ops: ownerOpsFor(entry),
      }),
    };
  }

  async function ownerWrite({ relayId, relayName, body, origin, entry }) {
    needPerson(origin, 'A change from the owner\'s page');
    const args = isPlainObject(body?.args) ? body.args : {};
    const op = text(args.op);
    const self = await home();
    const there = self.name || 'the home relay';
    if (!Object.prototype.hasOwnProperty.call(REMOTE_OWNER_WRITE_OPS, op)) {
      throw new ProjectError(PROJECT_ERRORS.ownerOnly, `This is done on ${there} only: do this on ${there}.`, { op: op || null, home: self.name || null });
    }
    const needed = REMOTE_OWNER_WRITE_OPS[op];
    if (!ownerLevelSet(entry)) {
      throw new ProjectError(REMOTE_RELAY_ERROR_CODES.permission,
        `${there}'s owner has not set a level for your relay there: this change needs "${needed}".`,
        { op, permission: needed, reason: REMOTE_OWNER_LEVEL_UNSET });
    }
    if (!ownerOpsFor(entry).includes(op)) {
      throw new ProjectError(REMOTE_RELAY_ERROR_CODES.permission,
        `${there} gives your relay "${normalizeRemoteRelayPermission(entry?.permission)}"; this change needs "${needed}".`,
        { op, permission: needed });
    }
    const projectRef = text(args.projectId);
    if (!projectRef) throw invalid('owner_write names the project (projectId)', 'projectId');
    const sent = text(args.writeId);
    if (!SENT_WRITE_ID_RE.test(sent)) throw invalid('a change from the owner\'s page needs its write id (a UUID or up to 120 printable characters)', 'writeId');
    const writeId = `${relayId}:${REMOTE_OWNER_WRITE_ID_MARK}${sent}`;
    if (writeId.length > PROJECT_LIMITS.writeId) throw invalid('the write id is too long', 'writeId');
    const ops = parts.ownerOps();
    if (!ops.has(op)) throw new ProjectError(PROJECT_ERRORS.ownerOnly, `This is done on ${there} only: do this on ${there}.`, { op });
    const actor = { kind: 'person', viaRelayId: relayId, relayName };
    const out = await ops.run(op, actor, projectRef, isPlainObject(args.params) ? args.params : {}, isPlainObject(args.body) ? args.body : {}, { writeId });
    if (out?.status !== 200) throw refusalOf(out);
    const { ok: _ok, relay: _relay, ...answer } = isPlainObject(out.body) ? out.body : {};
    return { op, ...answer };
  }

  return {
    [OWNER_PAGE_ACTION]: ownerPage,
    [OWNER_WRITE_ACTION]: ownerWrite,
  };
}

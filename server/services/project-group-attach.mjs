'use strict';

// Attaching a group of another relay to a project of this relay (its home).
//
// - The group's relay must be paired both ways (in `registry.list()`, not
//   inbound only, its relay id not held for the owner), answer now, and run
//   tracker level PROJECTS_WITH_GROUP_LINKS or later: its identity is read
//   live (registry.check, which stores what it said, `projectsLevel`
//   included), since a relay from before answers the group list too.
// - Then its group list (GET /api/conversation-groups) is read and the group
//   must be in it.
// - Every refusal here depends on that relay now (paired, online, updated,
//   the group still there): the owner path does not store it, so a resend
//   once it is fixed attaches.
// - Detaching never asks the group's relay: a row of an unpaired or
//   reinstalled relay can always be taken off.

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { GROUPS_PATH } from './remote-relay-group-gate.mjs';
import { PROJECTS_WITH_GROUP_LINKS } from './project-group-links.mjs';

export const GROUP_ATTACH_TIMEOUT_MS = 8_000;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

const refusal = (status, code, error, details = undefined) => ({
  refused: { status, body: { ok: false, error, code, ...(details ? { details } : {}) } },
});

/**
 * `registry` and `client` reach the paired relays; `relayName()` names this
 * relay. `check(relayId, groupId)` resolves `{ group: { relayId, groupId },
 * relayName, groupName }` or `{ refused: { status, body } }`; it never throws.
 */
export function createRemoteGroupAttach({ registry = null, client = null, relayName = () => '', timeoutMs = GROUP_ATTACH_TIMEOUT_MS } = {}) {
  const home = () => text(relayName()) || 'This relay';

  async function entries(read) {
    try {
      return (await read?.()) || [];
    } catch {
      return [];
    }
  }

  // The name a relay id has here, inbound-only entries included; else its id's start.
  async function nameOf(relayId) {
    const all = await entries(() => registry?.listAll?.() ?? registry?.list?.());
    const entry = all.find((item) => text(item?.relayId) === relayId);
    return text(entry?.name) || relayId.slice(0, 8);
  }

  const notPaired = (name) => refusal(409, REMOTE_RELAY_ERROR_CODES.unknown,
    `${home()} cannot reach ${name}: pair it both ways to attach its groups.`);

  async function check(relayIdInput, groupIdInput) {
    const relayId = text(relayIdInput);
    const groupId = text(groupIdInput);
    if (!registry || !client) return notPaired(await nameOf(relayId));
    const entry = (await entries(() => registry.list())).find((item) => text(item?.relayId) === relayId) || null;
    if (!entry || entry.inboundOnly || entry.identityHold) return notPaired(await nameOf(relayId));
    const name = text(entry.name) || relayId.slice(0, 8);

    // Its identity now: online, still this relay id, and its tracker level.
    let now = null;
    try {
      now = await registry.check(entry.id, { timeoutMs });
    } catch {
      now = null;
    }
    const status = text(now?.lastStatus).toLowerCase();
    if (status === 'unauthorized') return notPaired(name);
    if (status !== 'online') {
      const lastSeenAt = text(now?.lastSeenAt) || text(entry.lastSeenAt) || null;
      const seen = lastSeenAt ? `last seen ${lastSeenAt}` : 'not seen yet';
      return refusal(503, REMOTE_RELAY_ERROR_CODES.offline,
        `${name} is offline (${seen}): its groups can be attached when it is back. Nothing was changed.`,
        { relayId, lastSeenAt });
    }
    if (text(now.relayId) !== relayId || now.identityHold) return notPaired(name);
    if ((Number(now.projectsLevel) || 0) < PROJECTS_WITH_GROUP_LINKS) {
      return refusal(409, REMOTE_RELAY_ERROR_CODES.unsupported, `${name} runs an older OAR: update it to attach its groups.`);
    }

    // Its group list: the group must be there.
    let answer;
    try {
      answer = await client.request(registry.get?.(entry.id) || entry, 'GET', GROUPS_PATH, { timeoutMs });
    } catch (error) {
      const code = text(error?.code);
      const failed = Number(error?.status) || 0;
      if (code === REMOTE_RELAY_ERROR_CODES.unauthorized || failed === 401 || failed === 403) return notPaired(name);
      if (code === REMOTE_RELAY_ERROR_CODES.offline || failed === 0 || failed >= 500) {
        return refusal(503, REMOTE_RELAY_ERROR_CODES.offline,
          `${name} did not answer when asked for its groups: try again when it is back. Nothing was changed.`, { relayId });
      }
      return refusal(502, REMOTE_RELAY_ERROR_CODES.unsupported, `${name} could not list its groups. Nothing was changed.`, { relayId });
    }
    const groups = Array.isArray(answer?.groups) ? answer.groups : [];
    const found = groups.find((group) => text(group?.id) === groupId) || null;
    if (!found) return refusal(404, REMOTE_RELAY_ERROR_CODES.notFound, `There is no such group on ${name}.`);
    return { group: { relayId, groupId }, relayName: name, groupName: text(found.name) || null };
  }

  return { check };
}

/**
 * The home's `group_link` notices to a group's relay (best effort, never
 * held: the next `project_activity` call heals one that was lost).
 * `parts` from createProjectParts: its database, this relay's id and the
 * sender (project-group-links.mjs). Neither call throws.
 */
export function createGroupLinkNotices({ parts, logger = console } = {}) {
  const log = (line) => {
    try { logger?.warn?.(`[projects] group link notice: ${line}`); } catch {}
  };

  function send(relayId, args) {
    const sender = parts.groupLinks?.()?.sender?.() || null;
    if (!sender) return false;
    void Promise.resolve(sender.send(relayId, args)).then((result) => {
      if (result?.outcome === 'dropped' && result.reason !== 'too_old') log(`relay ${relayId.slice(0, 8)} not told: ${result.reason}`);
    }, () => {});
    return true;
  }

  /**
   * An attach or detach written here of a group of another relay: that relay
   * is told, at the project's history seq after the write. `projectRef` is
   * the project's id or key.
   */
  function changed(projectRef, { relayId, groupId }, attached) {
    try {
      const relay = text(relayId);
      if (!relay || relay === parts.selfRelayId()) return false;
      const db = parts.database?.() || null;
      if (!db) return false;
      const ref = text(projectRef);
      const project = db.prepare('SELECT id, key, name FROM projects WHERE id = ?').get(ref)
        || db.prepare('SELECT id, key, name FROM projects WHERE key = ?').get(ref);
      if (!project) return false;
      const seq = Number(db.prepare('SELECT MAX(seq) AS seq FROM project_history WHERE project_id = ?').get(project.id)?.seq) || 0;
      if (seq < 1) return false;
      return send(relay, { projectId: project.id, groupId: text(groupId), attached: !!attached, projectKey: project.key, projectName: project.name, seq });
    } catch (error) {
      log(String(error?.code || error?.name || 'error'));
      return false;
    }
  }

  /**
   * A project deleted here (the service's change, with the groups it had):
   * every group of another relay is told `attached: false, reason: 'deleted'`.
   * The history seq is global and never reused, so one past the last seq
   * this relay gave is newer than any the project had.
   */
  function deleted(change) {
    try {
      const self = parts.selfRelayId();
      const rows = (Array.isArray(change?.groups) ? change.groups : []).filter((row) => text(row?.relay_id) && text(row.relay_id) !== self);
      if (!rows.length) return 0;
      const db = parts.database?.() || null;
      if (!db) return 0;
      const last = Number(db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'project_history'`).get()?.seq) || 0;
      const seq = last + 1;
      let told = 0;
      for (const row of rows) {
        const args = { projectId: text(change.projectId), groupId: text(row.group_id), attached: false, reason: 'deleted', projectKey: text(change.projectKey), seq };
        if (send(text(row.relay_id), args)) told += 1;
      }
      return told;
    } catch (error) {
      log(String(error?.code || error?.name || 'error'));
      return 0;
    }
  }

  return { changed, deleted };
}

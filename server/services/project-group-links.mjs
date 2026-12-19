'use strict';

// A group of this relay attached to a project on a paired relay (its home),
// and the notices that keep both sides in step (the peer path `group_link`,
// relay to relay only, at tracker level PROJECTS_WITH_GROUP_LINKS).
//
// - The group's relay keeps a mirror (`project_group_links`, migration
//   0068): one row per (home, project, group) the home said it attached.
//   A notice applies only when its seq is greater than the row's
//   `home_seq` (the home's history seq), so newer wins and crossing notices
//   end right. A detach keeps the row with `attached = 0`, so an older
//   attach cannot bring it back. A group this relay read and does not have
//   is not stored: the answer says `missing`.
// - The home tells the group's relay on attach, detach and project delete
//   (best effort; not held: the home's next `project_activity` call heals).
// - When a group is deleted here, its mirror rows are detached and each home
//   is told `{ attached: false, reason: 'group_deleted' }`. Those notices
//   are held in memory for a home that does not answer, and go out on its
//   next online edge; one lost for good is healed by `missingGroups` in the
//   home's next `project_activity` call. The home detaches through its
//   system method, and only rows whose relay is the caller's own.
// - A project move: the old home mirrors its own groups for the new home, the
//   new home drops its rows of the project and tells the third relays; an
//   attach notice or heal of a home drops other homes' rows of that group.

import { REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_ERRORS, PROJECT_LIMITS, ProjectError } from './project-service.mjs';
import { isMissingRemoteRoute, isTransientRemoteError } from './remote-relay-replies.mjs';
import { GROUP_LINKS_TABLE, hasGroupLinks } from '../migrations/0068-project-group-links.mjs';

export const GROUP_LINK_ACTION = 'group_link';
// The tracker level that takes `group_link` and the group fields of
// `project_activity` (remoteRelays.projects in the identity).
export const PROJECTS_WITH_GROUP_LINKS = 5;
export const GROUP_LINK_TIMEOUT_MS = 5_000;
// Held group-deleted notices: per home, and homes at most.
export const GROUP_LINK_HELD_PER_RELAY = 200;
export const GROUP_LINK_HELD_RELAYS = 50;
// Why a notice was given a reason: the home's project delete, and this relay's group delete.
export const GROUP_LINK_REASONS = Object.freeze(['deleted', 'group_deleted']);
// The mirror rows of a home no longer paired go this long after it was first seen unpaired.
export const GROUP_LINK_UNPAIRED_DROP_MS = 30 * 24 * 3600_000;

const PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{1,190}$/;
const UNREACHABLE_STATES = new Set(['offline', 'unauthorized']);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(value, max) {
  const out = text(value);
  return out.length > max ? out.slice(0, max) : out;
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

const shortId = (value) => text(value).slice(0, 8) || '-';

/**
 * Whether this relay has the group: 'present', 'missing' (the group table
 * was read and the id is not in it) or 'unknown' (no table, or the read
 * failed; nothing is decided from it).
 */
export function groupPresence(db, groupId) {
  try {
    if (!db) return 'unknown';
    const table = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_groups'`).get();
    if (!table) return 'unknown';
    return db.prepare(`SELECT 1 AS one FROM conversation_groups WHERE id = ?`).get(groupId) ? 'present' : 'missing';
  } catch {
    return 'unknown';
  }
}

/** Whether this relay's group table can be read now: 'readable' or 'unknown'. */
export function groupTableState(db) {
  try {
    if (!db) return 'unknown';
    if (!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_groups'`).get()) return 'unknown';
    db.prepare(`SELECT 1 FROM conversation_groups LIMIT 1`).get();
    return 'readable';
  } catch {
    return 'unknown';
  }
}

/**
 * The mirror on the group's relay. `database()` answers the open database
 * (or null); without the 0068 table every call answers `unavailable`.
 */
export function createGroupLinkMirror({ database, now = () => Date.now() } = {}) {
  let prepared = null;
  let preparedFor = null;
  // The last unpaired sweep: what it saw, and when its next drop is due.
  let swept = { key: null, dropAt: Infinity };

  function statements() {
    const db = database?.() || null;
    if (!db || !hasGroupLinks(db)) return null;
    if (prepared && preparedFor === db) return prepared;
    preparedFor = db;
    swept = { key: null, dropAt: Infinity };
    prepared = {
      db,
      row: db.prepare(`SELECT * FROM ${GROUP_LINKS_TABLE} WHERE home_relay_id = ? AND project_id = ? AND group_id = ?`),
      upsert: db.prepare(`
        INSERT INTO ${GROUP_LINKS_TABLE} (home_relay_id, project_id, group_id, project_key, project_name, attached, home_seq, updated_at, unpaired_since)
        VALUES (@home, @project, @group, @key, @name, @attached, @seq, @at, NULL)
        ON CONFLICT(home_relay_id, project_id, group_id) DO UPDATE SET
          project_key = CASE WHEN excluded.project_key <> '' THEN excluded.project_key ELSE project_key END,
          project_name = CASE WHEN excluded.project_name <> '' THEN excluded.project_name ELSE project_name END,
          attached = excluded.attached, home_seq = excluded.home_seq, updated_at = excluded.updated_at, unpaired_since = NULL
        WHERE excluded.home_seq > ${GROUP_LINKS_TABLE}.home_seq
      `),
      attachedOfGroup: db.prepare(`SELECT home_relay_id, project_id FROM ${GROUP_LINKS_TABLE} WHERE group_id = ? AND attached = 1 ORDER BY home_relay_id, project_id`),
      detachGroup: db.prepare(`UPDATE ${GROUP_LINKS_TABLE} SET attached = 0, updated_at = ? WHERE group_id = ? AND attached = 1`),
      attachedOfProject: db.prepare(`SELECT group_id, home_seq FROM ${GROUP_LINKS_TABLE} WHERE home_relay_id = ? AND project_id = ? AND attached = 1`),
      clear: db.prepare(`UPDATE ${GROUP_LINKS_TABLE} SET attached = 0, home_seq = @seq, updated_at = @at
        WHERE home_relay_id = @home AND project_id = @project AND group_id = @group AND home_seq < @seq`),
      homes: db.prepare(`SELECT DISTINCT home_relay_id FROM ${GROUP_LINKS_TABLE}`),
      repaired: db.prepare(`UPDATE ${GROUP_LINKS_TABLE} SET unpaired_since = NULL WHERE home_relay_id = ? AND unpaired_since IS NOT NULL`),
      unpaired: db.prepare(`UPDATE ${GROUP_LINKS_TABLE} SET unpaired_since = ? WHERE home_relay_id = ? AND unpaired_since IS NULL`),
      dropUnpaired: db.prepare(`DELETE FROM ${GROUP_LINKS_TABLE} WHERE home_relay_id = ? AND unpaired_since IS NOT NULL AND unpaired_since <= ?`),
      firstUnpaired: db.prepare(`SELECT MIN(unpaired_since) AS since FROM ${GROUP_LINKS_TABLE} WHERE unpaired_since IS NOT NULL`),
      attachedAll: db.prepare(`SELECT * FROM ${GROUP_LINKS_TABLE} WHERE attached = 1 ORDER BY group_id, project_name, project_id, home_relay_id`),
      dropOthers: db.prepare(`DELETE FROM ${GROUP_LINKS_TABLE} WHERE project_id = ? AND group_id = ? AND home_relay_id <> ?`),
      adopt: db.prepare(`INSERT OR IGNORE INTO ${GROUP_LINKS_TABLE} (home_relay_id, project_id, group_id, project_key, project_name, attached, home_seq, updated_at, unpaired_since)
        VALUES (?, ?, ?, ?, ?, 1, 0, ?, NULL)`),
      forget: db.prepare(`DELETE FROM ${GROUP_LINKS_TABLE} WHERE project_id = ?`),
      repoint: db.prepare(`UPDATE OR IGNORE ${GROUP_LINKS_TABLE} SET home_relay_id = ?, home_seq = 0, updated_at = ?, unpaired_since = NULL WHERE home_relay_id = ? AND project_id = ?`),
      dropHome: db.prepare(`DELETE FROM ${GROUP_LINKS_TABLE} WHERE home_relay_id = ? AND project_id = ?`),
    };
    return prepared;
  }

  const iso = () => new Date(now()).toISOString();

  /**
   * One notice of `homeRelayId` (the caller's relay): { applied, attached,
   * missing?, stale?, unavailable? }. `attached` is the row's state after it.
   */
  function apply(homeRelayId, { projectId, groupId, attached, projectKey = '', projectName = '', seq }) {
    const s = statements();
    if (!s) return { applied: false, attached: false, unavailable: true };
    return s.db.transaction(() => {
      const row = s.row.get(homeRelayId, projectId, groupId) || null;
      if (row && seq <= row.home_seq) return { applied: false, attached: row.attached === 1, stale: true };
      // A group this relay does not have is not stored; a detach of it keeps a row it has.
      if ((attached || !row) && groupPresence(s.db, groupId) === 'missing') {
        return { applied: false, attached: false, missing: true };
      }
      s.upsert.run({
        home: homeRelayId,
        project: projectId,
        group: groupId,
        key: clip(projectKey, PROJECT_LIMITS.key),
        name: clip(projectName, PROJECT_LIMITS.name),
        attached: attached ? 1 : 0,
        seq,
        at: iso(),
      });
      // The caller keeps the project now: another home's row of it (from before a move) goes.
      if (attached) s.dropOthers.run(projectId, groupId, homeRelayId);
      return { applied: true, attached: !!attached };
    })();
  }

  /**
   * The heal of a home's `project_activity` call: `groups` is the full list
   * of this relay's groups the home has attached to the project, at the
   * home's history `seq`. Under the notice's seq rule, and only on the
   * caller's rows: a named group this relay has is set attached (a row made
   * if none); a named group it read and does not have is answered in
   * `missingGroups` and stored nowhere; a row of the caller's not named is
   * set detached. With the group table unreadable, `groupsUnknown` and no
   * change. Answers `{ present, missingGroups, groupsUnknown?, healed }`;
   * `present` are the named groups this relay has.
   */
  function heal(homeRelayId, { projectId, groups, seq, projectKey = '', projectName = '' }) {
    const db = database?.() || null;
    const named = [...new Set(groups)];
    if (groupTableState(db) !== 'readable') return { present: [], missingGroups: [], groupsUnknown: true, healed: false };
    const presence = new Map(named.map((id) => [id, groupPresence(db, id)]));
    if ([...presence.values()].includes('unknown')) return { present: [], missingGroups: [], groupsUnknown: true, healed: false };
    const present = named.filter((id) => presence.get(id) === 'present');
    const missingGroups = named.filter((id) => presence.get(id) === 'missing');
    const s = statements();
    if (!s) return { present, missingGroups, healed: false };
    s.db.transaction(() => {
      const at = iso();
      const key = clip(projectKey, PROJECT_LIMITS.key);
      const name = clip(projectName, PROJECT_LIMITS.name);
      for (const group of present) {
        if (s.upsert.run({ home: homeRelayId, project: projectId, group, key, name, attached: 1, seq, at }).changes) s.dropOthers.run(projectId, group, homeRelayId);
      }
      for (const row of s.attachedOfProject.all(homeRelayId, projectId)) {
        if (!named.includes(row.group_id)) s.clear.run({ home: homeRelayId, project: projectId, group: row.group_id, seq, at });
      }
    })();
    return { present, missingGroups, healed: true };
  }

  /** A group deleted here: its attached rows detached; answers [{ homeRelayId, projectId }]. */
  function groupDeleted(groupId) {
    const s = statements();
    if (!s) return [];
    return s.db.transaction(() => {
      const rows = s.attachedOfGroup.all(groupId);
      if (rows.length) s.detachGroup.run(iso(), groupId);
      return rows.map((row) => ({ homeRelayId: row.home_relay_id, projectId: row.project_id }));
    })();
  }

  /**
   * A project moved. adopt (the old home, in the move's transaction): this
   * relay's own groups the project had get rows of the new home, attached
   * at home_seq 0, so any notice of the new home wins. forget (the new home,
   * in the import's): every row of the project goes, it is kept here now.
   * repoint (a home answered PROJECT_MOVED): its rows of the project go to
   * the new home at home_seq 0; a row the new home has already wins.
   */
  function adopt(newHome, { projectId, groupIds = [], projectKey = '', projectName = '' }) {
    const s = statements();
    if (!s || !newHome) return 0;
    const at = iso();
    let added = 0;
    for (const group of new Set(groupIds)) {
      added += s.adopt.run(newHome, projectId, group, clip(projectKey, PROJECT_LIMITS.key), clip(projectName, PROJECT_LIMITS.name), at).changes;
    }
    return added;
  }

  function forget(projectId) {
    const s = statements();
    return s ? s.forget.run(projectId).changes : 0;
  }

  function repoint(oldHome, projectId, newHome) {
    const s = statements();
    if (!s || !oldHome || !newHome || oldHome === newHome || !PROJECT_ID_RE.test(projectId)) return 0;
    return s.db.transaction(() => {
      const moved = s.repoint.run(newHome, iso(), oldHome, projectId).changes;
      s.dropHome.run(oldHome, projectId);
      return moved;
    })();
  }

  /** A row as stored (tests and the later readers), or null. */
  function read(homeRelayId, projectId, groupId) {
    const s = statements();
    return s ? s.row.get(homeRelayId, projectId, groupId) || null : null;
  }

  /**
   * The attached rows this relay's own project lines show, with the home's
   * name. `paired` is the registry's list: a home not in it is greyed, gets
   * `unpaired_since` once, and its rows are dropped
   * GROUP_LINK_UNPAIRED_DROP_MS after that; a home paired again is cleared.
   * The sweep runs only when the paired set or the mirror's homes changed
   * since the last one, or a drop is due; else a call only reads.
   * Answers [{ homeRelayId, homeName, projectId, projectKey, projectName,
   * groupId, greyed }].
   */
  function selfLinks(paired = []) {
    const s = statements();
    if (!s) return [];
    const names = new Map();
    for (const entry of Array.isArray(paired) ? paired : []) {
      const id = text(entry?.relayId);
      if (id && !names.has(id)) names.set(id, text(entry?.name) || null);
    }
    const sweepKey = () => JSON.stringify([[...names.keys()].sort(), s.homes.all().map((row) => row.home_relay_id).sort()]);
    if (sweepKey() !== swept.key || now() >= swept.dropAt) {
      s.db.transaction(() => {
        const cutoff = new Date(now() - GROUP_LINK_UNPAIRED_DROP_MS).toISOString();
        for (const { home_relay_id: home } of s.homes.all()) {
          if (names.has(home)) {
            s.repaired.run(home);
          } else {
            s.unpaired.run(iso(), home);
            s.dropUnpaired.run(home, cutoff);
          }
        }
      })();
      const since = s.firstUnpaired.get()?.since;
      swept = { key: sweepKey(), dropAt: since ? Date.parse(since) + GROUP_LINK_UNPAIRED_DROP_MS : Infinity };
    }
    return s.attachedAll.all().map((row) => ({
      homeRelayId: row.home_relay_id,
      homeName: names.get(row.home_relay_id) || null,
      projectId: row.project_id,
      projectKey: row.project_key || '',
      projectName: row.project_name || '',
      groupId: row.group_id,
      greyed: !names.has(row.home_relay_id),
    }));
  }

  return { apply, heal, groupDeleted, adopt, forget, repoint, read, selfLinks };
}

/**
 * Sends `group_link` notices to paired relays. `registry` and `client`
 * reach them. Best effort: `send(relayId, args)` answers how it ended and
 * never throws. With `{ hold: true }` a notice that could not go out (the
 * relay unreachable, or a failure that says nothing) is held in memory and
 * sent on that relay's next online edge (`start()` listens for them).
 */
export function createGroupLinkSender({
  registry = null,
  client = null,
  timeoutMs = GROUP_LINK_TIMEOUT_MS,
  maxPerRelay = GROUP_LINK_HELD_PER_RELAY,
  maxRelays = GROUP_LINK_HELD_RELAYS,
  logger = console,
} = {}) {
  // relayId → Map(`${projectId}\n${groupId}` → args), oldest first.
  const held = new Map();
  const flushing = new Set();
  let unsubscribe = null;
  const log = (line) => {
    try { logger?.log?.(`[projects] group link ${line}`); } catch {}
  };

  async function entryOf(relayId) {
    try {
      return ((await registry?.list?.()) || []).find((item) => text(item?.relayId) === relayId) || null;
    } catch {
      return null;
    }
  }

  function hold(relayId, args) {
    if (!relayId) return false;
    if (!held.has(relayId) && held.size >= maxRelays) return false;
    const notices = held.get(relayId) || new Map();
    const key = `${args.projectId}\n${args.groupId}`;
    notices.delete(key);
    notices.set(key, args);
    while (notices.size > maxPerRelay) notices.delete(notices.keys().next().value);
    held.set(relayId, notices);
    return true;
  }

  // One notice: { outcome: 'sent' | 'held' | 'dropped', reason?, answer? }.
  async function send(relayId, args, { hold: keep = false } = {}) {
    const id = text(relayId);
    const kept = (reason) => (keep && hold(id, args) ? { outcome: 'held', reason } : { outcome: 'dropped', reason });
    if (!id || !registry || !client) return { outcome: 'dropped', reason: 'not_paired' };
    const entry = await entryOf(id);
    if (!entry) return kept('not_paired');
    if (entry.identityHold) return { outcome: 'dropped', reason: 'identity_hold' };
    if ((Number(entry.projectsLevel) || 0) < PROJECTS_WITH_GROUP_LINKS) return { outcome: 'dropped', reason: 'too_old' };
    if (UNREACHABLE_STATES.has(text(entry.lastStatus).toLowerCase()) || entry.peerTokenState === 'unlisted') return kept('unreachable');
    try {
      const answer = await client.request(entry, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS[GROUP_LINK_ACTION], { body: { args }, timeoutMs });
      return { outcome: 'sent', answer: asObject(answer) };
    } catch (error) {
      if (isMissingRemoteRoute(error)) return { outcome: 'dropped', reason: 'too_old' };
      if (isTransientRemoteError(error)) return kept('failed');
      return { outcome: 'dropped', reason: text(error?.code) || 'refused' };
    }
  }

  /** Sends what is held for `relayId`, oldest first; a notice that fails again stays held. */
  async function flush(relayId) {
    const id = text(relayId);
    const notices = held.get(id);
    if (!notices?.size || flushing.has(id)) return;
    flushing.add(id);
    held.delete(id);
    try {
      for (const args of notices.values()) {
        const result = await send(id, args, { hold: true });
        log(`relay=${shortId(id)} project=${shortId(args.projectId)} → ${result.outcome}${result.reason ? ` ${result.reason}` : ''}`);
      }
    } finally {
      flushing.delete(id);
    }
  }

  return {
    send,
    flush,
    held: (relayId) => [...(held.get(text(relayId))?.values() || [])].map((args) => ({ ...args })),
    start() {
      if (unsubscribe) return;
      unsubscribe = registry?.onOnline?.((entry) => { void flush(entry?.relayId); }) || null;
    },
    stop() {
      try { unsubscribe?.(); } catch {}
      unsubscribe = null;
    },
  };
}

/**
 * The glue createProjectParts keeps: the mirror, and the group-deleted
 * notices, collected until createProjectTool hands in its sender
 * (`useSender`, the first one; one per relay).
 */
export function createGroupLinkParts({ database, now = () => Date.now(), logger = console } = {}) {
  const mirror = createGroupLinkMirror({ database, now });
  const waiting = [];
  let sender = null;
  const log = (line) => {
    try { logger?.warn?.(`[projects] group delete hook: ${line}`); } catch {}
  };

  function tell(homeRelayId, args) {
    void sender.send(homeRelayId, args, { hold: true }).then((result) => {
      if (result.outcome === 'dropped') log(`home ${shortId(homeRelayId)} not told: ${result.reason}`);
    });
  }

  // After a move landed here: each third relay with a group attached is told
  // once, as the project is now (nothing when the import rolled back).
  const moved = (line) => {
    try { logger?.warn?.(`[projects] group link move: ${line}`); } catch {}
  };
  function announce(projectId, self, from) {
    try {
      const db = database?.() || null;
      const project = db?.prepare('SELECT id, key, name FROM projects WHERE id = ?').get(projectId);
      const seq = project ? Number(db.prepare('SELECT MAX(seq) AS seq FROM project_history WHERE project_id = ?').get(projectId)?.seq) || 0 : 0;
      if (!sender || seq < 1) return;
      for (const row of db.prepare('SELECT relay_id, group_id FROM project_groups WHERE project_id = ?').all(projectId)) {
        if (!row.relay_id || row.relay_id === self || row.relay_id === from) continue;
        const args = { projectId, groupId: row.group_id, attached: true, projectKey: project.key, projectName: project.name, seq };
        void Promise.resolve().then(() => sender.send(row.relay_id, args)).then((result) => {
          if (result?.outcome === 'dropped' && result.reason !== 'too_old') moved(`relay ${shortId(row.relay_id)} not told: ${result.reason}`);
        }, (error) => moved(`relay ${shortId(row.relay_id)} not told: ${String(error?.code || error?.name || 'error')}`));
      }
    } catch (error) {
      moved(String(error?.code || error?.name || 'error'));
    }
  }

  return {
    mirror: () => mirror,
    sender: () => sender,
    /** A group deleted here: its mirror rows detached and their homes told. Never throws. */
    groupDeleted(groupId) {
      try {
        for (const { homeRelayId, projectId } of mirror.groupDeleted(groupId)) {
          const args = { projectId, groupId, attached: false, reason: 'group_deleted' };
          if (sender) tell(homeRelayId, args);
          else waiting.push([homeRelayId, args]);
        }
      } catch (error) {
        log(error?.message || error);
      }
    },
    /**
     * A project moved (project-move.mjs, inside the move's transaction;
     * `self` this relay, `from` the old home, `to` the new one, `groups` the
     * project's group rows). Never throws; the notices go after the commit.
     */
    moved({ project, groups = [], from, to, self } = {}) {
      const projectId = text(project?.id);
      if (!projectId || !self) return;
      try {
        if (self === from) {
          const own = (Array.isArray(groups) ? groups : []).filter((row) => text(row?.relay_id) === self).map((row) => text(row.group_id));
          mirror.adopt(text(to), { projectId, groupIds: own, projectKey: project.key, projectName: project.name });
        }
        if (self !== to) return;
        mirror.forget(projectId);
        setImmediate(() => announce(projectId, self, text(from))).unref?.();
      } catch (error) {
        moved(`project ${shortId(projectId)}: ${String(error?.code || error?.name || 'error')}`);
      }
    },
    useSender(value) {
      if (sender || !value) return false;
      sender = value;
      for (const [homeRelayId, args] of waiting.splice(0)) tell(homeRelayId, args);
      return true;
    },
    waiting: () => waiting.map(([homeRelayId, args]) => ({ homeRelayId, ...args })),
  };
}

/**
 * The peer side: the handler of `group_link`, past project-peer.mjs's gates
 * (a current pairing's key, the inbound switch). The caller's relay is the
 * home for a notice to the mirror, and the group's relay for
 * `reason: 'group_deleted'`; it never writes another relay's rows.
 */
export function createGroupLinkHandlers({ parts } = {}) {
  const invalid = (message, field) => new ProjectError(PROJECT_ERRORS.invalid, message, { field });

  return {
    async [GROUP_LINK_ACTION]({ relayId, relayName, body }) {
      const args = asObject(body?.args);
      const caller = text(relayId);
      const projectId = text(args.projectId);
      const groupId = text(args.groupId);
      const reason = text(args.reason);
      if (!PROJECT_ID_RE.test(projectId)) throw invalid('group_link names the project id', 'projectId');
      if (!groupId || groupId.length > PROJECT_LIMITS.groupId) throw invalid(`group_link names the group id (at most ${PROJECT_LIMITS.groupId} characters)`, 'groupId');
      if (typeof args.attached !== 'boolean') throw invalid('attached is true or false', 'attached');
      if (reason && !GROUP_LINK_REASONS.includes(reason)) throw invalid(`reason is ${GROUP_LINK_REASONS.join(' or ')}`, 'reason');
      if (reason && args.attached) throw invalid('a notice with a reason detaches', 'attached');
      if (args.homeRelayId !== undefined && text(args.homeRelayId) !== caller) {
        throw new ProjectError(PROJECT_ERRORS.ownerOnly, 'a relay tells only of the projects it keeps', { field: 'homeRelayId' });
      }

      // The group's relay deleted its group: this relay is the home.
      if (reason === 'group_deleted') {
        const result = parts.service().detachGroupBySystem(projectId, { relayId: caller, groupId, reason: 'group_deleted', relayName: text(relayName) });
        return { projectId, groupId, detached: !result?.unchanged, ...(result?.projectMissing ? { projectMissing: true } : {}) };
      }

      // The home attached or detached this relay's group, or deleted the project.
      const seq = args.seq;
      if (!Number.isSafeInteger(seq) || seq < 1) throw invalid('seq is the home\'s history seq, a whole number from 1', 'seq');
      const mirror = parts.groupLinks?.()?.mirror?.() || null;
      if (!mirror) return { projectId, groupId, applied: false, attached: false, unavailable: true };
      const result = mirror.apply(caller, {
        projectId,
        groupId,
        attached: args.attached,
        projectKey: args.projectKey,
        projectName: args.projectName,
        seq,
      });
      return { projectId, groupId, ...result };
    },
  };
}

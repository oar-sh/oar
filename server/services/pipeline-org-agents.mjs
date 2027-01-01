'use strict';

// Agents tidying up the pipelines overview (relay_tool organize_pipelines),
// behind the owner's switch `pipeline_agents_may_organize` (app_settings,
// default off). The tool checks the switch, the `pipelines` agent right and
// refuses paired relays; this module does the writes, over the tables of
// 0088, 0089 and 0090 (pipeline-organizer.mjs hands it their parts).
//
// An agent may set and remove tags, move a pipeline into or out of a group,
// make a group (at the top) and rename a group an agent made. Never a group
// the owner made (PIPELINE_ORG_OWNER_GROUP), pins, Quick switches, the pause
// switch, agents may run or the sort: none of those is reachable from here.
//
// Every accepted change writes one row of 0090 in the same transaction, with
// what takes it back (`undo_json`). The owner's Inbox shows the open rows of
// one session within NOTICE_MINUTES of its first as one notice; Undo takes
// back all of that notice's changes, newest first, OK marks them seen. The
// card carries its newest change (`lastChangeId`) and the answer stops there:
// changes made after the card was drawn stay open for a later card. Undo
// leaves an item that is no longer as the agent left it (the owner's edit or
// a later change) and counts it as `skipped`; an agent's group that still
// holds a pipeline or a sub-group then stays. An agent's tags and groups
// carry `byAgent` until OK or the owner's own edit.

import { PIPELINE_ORG_AGENT_CHANGES_TABLE, hasPipelineOrgAgentChanges } from '../migrations/0090-pipeline-org-agent-changes.mjs';
import { PIPELINE_ORG_TAGS_TABLE } from '../migrations/0088-pipeline-organizer.mjs';
import { PIPELINE_ORG_GROUPS_TABLE } from '../migrations/0089-pipeline-org-groups.mjs';

export const PIPELINE_ORG_AGENTS_SETTING = 'pipeline_agents_may_organize';
export const PIPELINE_ORG_AGENT_LIMITS = Object.freeze({ pipelinesPerCall: 20, openChanges: 500 });
export const NOTICE_MINUTES = 10;
const PERSON = JSON.stringify({ kind: 'person' });

const parse = (json) => {
  try {
    return JSON.parse(json) || {};
  } catch {
    return {};
  }
};

/** `tags` checks a wanted tag list (pipeline-organizer.mjs's rules) and the relay's tag limit; `groups` the group store. */
export function createPipelineOrgAgents({ db, iso, randomId, fail, errors, groups, tags }) {
  let sql = null;

  function available() {
    if (sql) return true;
    try {
      if (!hasPipelineOrgAgentChanges(db) || !groups.available()) return false;
    } catch {
      return false;
    }
    const C = PIPELINE_ORG_AGENT_CHANGES_TABLE;
    const T = PIPELINE_ORG_TAGS_TABLE;
    sql = {
      tagRows: db.prepare(`SELECT tag, added_by_json AS byJson FROM ${T} WHERE pipeline_id = ? ORDER BY tag`),
      addTag: db.prepare(`INSERT OR IGNORE INTO ${T} (pipeline_id, tag, added_at, added_by_json) VALUES (?, ?, ?, ?)`),
      dropTag: db.prepare(`DELETE FROM ${T} WHERE pipeline_id = ? AND tag = ?`),
      tagMine: db.prepare(`UPDATE ${T} SET added_by_json = ? WHERE pipeline_id = ? AND tag = ?`),
      groupMine: db.prepare(`UPDATE ${PIPELINE_ORG_GROUPS_TABLE} SET created_by_json = ? WHERE id = ?`),
      live: db.prepare('SELECT key FROM pipelines WHERE id = ? AND deleted_at IS NULL'),
      add: db.prepare(`INSERT INTO ${C} (id, at, actor_json, pipeline_id, group_id, change_json, undo_json) VALUES (?, ?, ?, ?, ?, ?, ?)`),
      open: db.prepare(`SELECT id, at, actor_json AS actorJson, pipeline_id AS pipelineId, group_id AS groupId, change_json AS changeJson, undo_json AS undoJson FROM ${C} WHERE notice_state = 'open' ORDER BY at, rowid`),
      openCount: db.prepare(`SELECT COUNT(*) AS n FROM ${C} WHERE notice_state = 'open'`),
      close: db.prepare(`UPDATE ${C} SET notice_state = ? WHERE id = ? AND notice_state = 'open'`),
    };
    return true;
  }

  function need() {
    if (!available()) fail(errors.unavailable, 'agents cannot organize pipelines on this relay (migration 0090); see the server log', {});
  }

  /** The owner's switch. */
  function mayOrganize() {
    try {
      return db.prepare('SELECT value FROM app_settings WHERE key = ?').get(PIPELINE_ORG_AGENTS_SETTING)?.value === 'on';
    } catch {
      return false;
    }
  }

  function setMayOrganize(on) {
    if (typeof on !== 'boolean') fail(errors.invalid, 'agentsMayOrganize must be true or false', { field: 'agentsMayOrganize' });
    db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(PIPELINE_ORG_AGENTS_SETTING, on ? 'on' : 'off', iso());
    return on;
  }

  /** A group by id, or by its name when one group has it. */
  function findGroup(ref) {
    const wanted = String(ref ?? '').trim();
    const list = groups.list() || [];
    const byId = list.find((entry) => entry.id === wanted);
    if (byId) return byId;
    const named = list.filter((entry) => entry.name.toLowerCase() === wanted.toLowerCase());
    if (named.length !== 1) fail(errors.invalid, named.length ? `several groups are called "${wanted}": name it by id (list_pipelines shows the groups)` : `no group "${wanted}" here (list_pipelines shows the groups)`, { field: 'group' });
    return named[0];
  }

  /**
   * One organize_pipelines call of `actor` (an agent of this relay), in one
   * transaction: `createGroup` (a name), `renameGroup` ({ group, name }),
   * `move` ({ row, group: ref or null }), `tags` ([{ row, tags }], each the
   * pipeline's whole new list). Answers { changes: [...] }.
   */
  function apply(actor, { createGroup, renameGroup, move, tags: tagLists = [] } = {}) {
    if (actor?.kind !== 'agent') fail(errors.ownerOnly, 'organize_pipelines is for this relay\'s agents', {});
    need();
    const by = { kind: 'agent', relayId: actor.relayId || null, conversationId: actor.conversationId || null };
    const byJson = JSON.stringify(by);
    if (tagLists.length > PIPELINE_ORG_AGENT_LIMITS.pipelinesPerCall) fail(errors.limit, `tags names at most ${PIPELINE_ORG_AGENT_LIMITS.pipelinesPerCall} pipelines per call`, { field: 'tags', limit: 'pipelinesPerCall', max: PIPELINE_ORG_AGENT_LIMITS.pipelinesPerCall });
    const wanted = tagLists.map((entry) => ({ row: entry.row, tags: tags.wanted(entry.tags) }));
    const at = iso();
    const changes = [];
    const record = (change, undo, pipelineId = null, groupId = null) => {
      sql.add.run(randomId('pc_'), at, byJson, pipelineId, groupId, JSON.stringify(change), JSON.stringify(undo));
      changes.push(change);
    };
    db.transaction(() => {
      if (sql.openCount.get().n >= PIPELINE_ORG_AGENT_LIMITS.openChanges) {
        fail(errors.limit, `the owner has ${PIPELINE_ORG_AGENT_LIMITS.openChanges} agent changes to look at in the Inbox first`, { field: 'action', limit: 'openChanges', max: PIPELINE_ORG_AGENT_LIMITS.openChanges });
      }
      if (createGroup !== undefined) {
        const id = groups.create({ name: createGroup }, by);
        record({ kind: 'create_group', groupId: id, name: groups.group(id).name }, { deleteGroup: id }, null, id);
      }
      if (renameGroup) {
        const group = findGroup(renameGroup.group);
        if (!groups.group(group.id).byAgent) fail(errors.ownerGroup, `the group "${group.name}" is the owner's: agents rename only groups an agent made`, { field: 'rename_group' });
        groups.rename({ id: group.id, name: renameGroup.name });
        const name = groups.group(group.id).name;
        if (name !== group.name) record({ kind: 'rename_group', groupId: group.id, from: group.name, name }, { renameGroup: { id: group.id, name: group.name } }, null, group.id);
      }
      if (move) {
        const was = groups.groupOf(move.row.id);
        const target = move.group == null ? null : findGroup(move.group).id;
        if (groups.setMember(move.row.id, target)) record({ kind: 'move', pipelineId: move.row.id, key: move.row.key, groupId: target, from: was }, { move: { pipelineId: move.row.id, groupId: was } }, move.row.id, target);
      }
      for (const { row, tags: list } of wanted) {
        tags.relayLimit(row.id, list);
        const had = sql.tagRows.all(row.id);
        const removed = had.filter((entry) => !list.includes(entry.tag));
        const added = list.filter((tag) => !had.some((entry) => entry.tag === tag));
        for (const entry of removed) sql.dropTag.run(row.id, entry.tag);
        for (const tag of added) sql.addTag.run(row.id, tag, at, byJson);
        if (!added.length && !removed.length) continue;
        record({ kind: 'tags', pipelineId: row.id, key: row.key, added, removed: removed.map((entry) => entry.tag) },
          { tags: { pipelineId: row.id, drop: added, add: removed.map((entry) => ({ tag: entry.tag, by: entry.byJson })) } }, row.id);
      }
    }).immediate();
    return { changes };
  }

  // -- the owner's Inbox notices ------------------------------------------------

  /** The open changes as notices: [{ id, conversationId, actor, at, changes: [{ id, ...change }] }], newest first. */
  function notices() {
    if (!available()) return [];
    const out = [];
    const current = new Map();
    for (const row of sql.open.all()) {
      const actor = parse(row.actorJson);
      const who = String(actor.conversationId || '');
      let notice = current.get(who);
      if (!notice || Date.parse(row.at) - Date.parse(notice.firstAt) > NOTICE_MINUTES * 60_000) {
        notice = { id: row.id, conversationId: who, actor, firstAt: row.at, at: row.at, rows: [], changes: [] };
        current.set(who, notice);
        out.push(notice);
      }
      notice.at = row.at;
      notice.rows.push(row);
      notice.changes.push({ id: row.id, ...parse(row.changeJson) });
    }
    return out.reverse();
  }

  /** The open rows of the notice holding change `id`, up to and with `lastChangeId` (the card's newest) when given. */
  function rowsOf(id, lastChangeId) {
    const notice = notices().find((entry) => entry.rows.some((row) => row.id === id));
    if (!notice) fail(errors.stale, 'this notice was answered already (Undo or OK); reload the Inbox', { field: 'id' });
    if (lastChangeId == null) return notice.rows;
    const end = typeof lastChangeId === 'string' ? notice.rows.findIndex((row) => row.id === lastChangeId) : -1;
    if (end < 0) fail(errors.stale, 'this card changed since it was drawn; reload the Inbox', { field: 'lastChangeId' });
    return notice.rows.slice(0, end + 1);
  }

  const hasGroup = (id) => (groups.list() || []).find((entry) => entry.id === id) || null;

  /** Whether the item is still as the agent left it: no owner's edit and no later change since. */
  function asLeft(change) {
    if (change.kind === 'tags') {
      const now = new Map(sql.tagRows.all(change.pipelineId).map((entry) => [entry.tag, parse(entry.byJson).kind]));
      return (change.added || []).every((tag) => now.get(tag) === 'agent') && !(change.removed || []).some((tag) => now.has(tag));
    }
    if (change.kind === 'move') return groups.groupOf(change.pipelineId) === (change.groupId ?? null);
    const list = groups.list() || [];
    const group = list.find((entry) => entry.id === change.groupId);
    if (!group) return true;
    if (group.byAgent !== true) return false;
    if (change.kind === 'rename_group') return group.name === change.name;
    // Undo runs newest first: the card's own moves into the group are back out by now.
    return !group.members?.length && !list.some((entry) => entry.parentId === group.id);
  }

  /** Takes one change back; false when it was left because the item changed since. */
  function undoOne(change, undo) {
    if (!asLeft(change)) return false;
    if (undo.tags) {
      const { pipelineId, drop = [], add = [] } = undo.tags;
      if (!sql.live.get(pipelineId)) return true;
      for (const tag of drop) sql.dropTag.run(pipelineId, tag);
      for (const entry of add) sql.addTag.run(pipelineId, entry.tag, iso(), entry.by || PERSON);
    } else if (undo.move) {
      const { pipelineId, groupId } = undo.move;
      if (!sql.live.get(pipelineId)) return true;
      groups.setMember(pipelineId, groupId && hasGroup(groupId) ? groupId : null);
    } else if (undo.deleteGroup) {
      if (hasGroup(undo.deleteGroup)) groups.remove(undo.deleteGroup);
    } else if (undo.renameGroup) {
      if (hasGroup(undo.renameGroup.id)) groups.rename(undo.renameGroup);
    }
    return true;
  }

  /** Undo of the notice holding change `id` (up to `lastChangeId`), newest first. Answers { undone, skipped }: skipped ones changed since and stay as they are. */
  function undo(id, lastChangeId) {
    need();
    return db.transaction(() => {
      const rows = rowsOf(String(id ?? ''), lastChangeId);
      let skipped = 0;
      for (const row of [...rows].reverse()) {
        if (!undoOne(parse(row.changeJson), parse(row.undoJson))) skipped += 1;
        sql.close.run('undone', row.id);
      }
      return { undone: rows.length - skipped, skipped };
    }).immediate();
  }

  /** OK on the notice holding change `id` (up to `lastChangeId`): seen; its tags and groups lose the agent's mark. */
  function seen(id, lastChangeId) {
    need();
    return db.transaction(() => {
      const rows = rowsOf(String(id ?? ''), lastChangeId);
      for (const row of rows) {
        const change = parse(row.changeJson);
        if (change.kind === 'tags') for (const tag of change.added || []) sql.tagMine.run(PERSON, change.pipelineId, tag);
        if (change.kind === 'create_group') sql.groupMine.run(PERSON, change.groupId);
        sql.close.run('seen', row.id);
      }
      return { seen: rows.length };
    }).immediate();
  }

  /** The owner's own edit of a pipeline's tags or of a group: the agent's mark goes. */
  function ownerEdited({ pipelineId, groupId } = {}) {
    if (!available()) return;
    if (pipelineId) db.prepare(`UPDATE ${PIPELINE_ORG_TAGS_TABLE} SET added_by_json = ? WHERE pipeline_id = ?`).run(PERSON, pipelineId);
    if (groupId) sql.groupMine.run(PERSON, groupId);
  }

  /** Map pipeline id → the tags an agent added (still marked). */
  function agentTags() {
    const out = new Map();
    if (!available()) return out;
    for (const row of db.prepare(`SELECT pipeline_id AS id, tag, added_by_json AS byJson FROM ${PIPELINE_ORG_TAGS_TABLE}`).all()) {
      if (parse(row.byJson).kind !== 'agent') continue;
      if (!out.has(row.id)) out.set(row.id, []);
      out.get(row.id).push(row.tag);
    }
    return out;
  }

  return { available, mayOrganize, setMayOrganize, apply, notices, undo, seen, ownerEdited, agentTags };
}

// -- the Inbox card ---------------------------------------------------------------
// The notices as this relay's own Inbox items (relay-ask-routes.mjs), with Undo
// and OK (POST /api/pipeline-organizer/agent-changes/:id { answer }). Keys, tags
// and group names are text.

export const PIPELINE_ORG_NOTICE_KIND = 'pipeline_org';
const LINES_MAX = 20;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const quoted = (name) => `"${String(name || '?')}"`;

function joined(parts) {
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/** What one notice says: "Tagged 3 pipelines and moved 2 into "Assets"", and one line per change. */
export function pipelineOrgNoticeText(changes, groupName = (id) => id) {
  const of = (kind) => changes.filter((change) => change.kind === kind);
  const parts = [];
  const tagged = new Set(of('tags').map((change) => change.pipelineId)).size;
  if (tagged) parts.push(`tagged ${plural(tagged, 'pipeline')}`);
  const moves = of('move');
  const targets = new Set(moves.map((change) => change.groupId || ''));
  if (moves.length) {
    const [only] = targets;
    parts.push(targets.size > 1 ? `moved ${moves.length} between groups` : only ? `moved ${moves.length} into ${quoted(groupName(only))}` : `took ${moves.length} out of their groups`);
  }
  const made = of('create_group');
  if (made.length) parts.push(`made ${made.length === 1 ? 'the group' : 'the groups'} ${made.map((change) => quoted(change.name)).join(', ')}`);
  for (const change of of('rename_group')) parts.push(`renamed ${quoted(change.from)} to ${quoted(change.name)}`);
  const text = joined(parts);
  const lines = changes.map((change) => {
    if (change.kind === 'tags') return `${change.key}: ${[...change.added.map((tag) => `+${tag}`), ...change.removed.map((tag) => `−${tag}`)].join(' ')}`;
    if (change.kind === 'move') return `${change.key} → ${change.groupId ? quoted(groupName(change.groupId)) : 'no group'}`;
    if (change.kind === 'create_group') return `new group ${quoted(change.name)}`;
    return `${quoted(change.from)} → ${quoted(change.name)}`;
  });
  const more = lines.length - LINES_MAX;
  return {
    question: text.charAt(0).toUpperCase() + text.slice(1),
    lines: more > 0 ? [...lines.slice(0, LINES_MAX), `and ${more} more`] : lines,
  };
}

/** `parts`: the pipeline parts; `sessionOf(conversationId)`: the Inbox's session of a conversation here. */
export function createPipelineOrgCard({ parts, sessionOf = (id) => ({ id: String(id || ''), title: null }), logger = console } = {}) {
  function items() {
    let notices = [];
    let names = new Map();
    try {
      const organizer = parts.service().organizer;
      notices = organizer.agentNotices();
      if (notices.length) names = new Map((organizer.overview()?.groups || []).map((group) => [group.id, group.name]));
    } catch (error) {
      logger?.warn?.(`[pipelines] organizer notices unavailable: ${error?.code || error?.name || 'error'}`);
      return [];
    }
    return notices.map((notice) => ({
      id: notice.id,
      kind: PIPELINE_ORG_NOTICE_KIND,
      status: 'pending',
      session: sessionOf(notice.conversationId),
      ...pipelineOrgNoticeText(notice.changes, (id) => names.get(id) || 'a group gone since'),
      lastChangeId: notice.changes.at(-1)?.id || notice.id,
      createdAt: notice.at,
    }));
  }

  return { items };
}

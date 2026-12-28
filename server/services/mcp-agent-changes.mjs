'use strict';

/**
 * The notices of agent changes to MCP servers, their tools and their secrets
 * (migration 0086): every write an agent makes through relay_tool's MCP
 * family leaves one row, which the Inbox shows the owner
 * (mcp-agent-change-card.mjs) until they dismiss it.
 *
 * A diff never holds a secret value: a server names its secrets
 * ({ secret: NAME }) and the registry keeps no value, so the diff of two
 * server views holds names only. A secret's notice holds its name.
 */

import { randomUUID as nodeRandomUUID } from 'node:crypto';

import { MCP_AGENT_CHANGES_TABLE, hasMcpAgentChanges } from '../migrations/0086-mcp-agent-changes.mjs';

export const MCP_AGENT_CHANGE_KINDS = Object.freeze(['server', 'tools', 'secret']);
export const MCP_AGENT_CHANGE_ACTIONS = Object.freeze([
  'create', 'update', 'delete', 'accept', 'enable', 'disable', 'pipelines_on', 'pipelines_off', 'store', 'replace',
  'pending', 'test',
]);
// The rows kept: older dismissed ones go on the next write.
export const MCP_AGENT_CHANGES_KEPT = 500;

// The server fields a notice compares (the registry's stored fields; no
// timestamps, no tool lists: an accept has its own diff).
export const MCP_SERVER_DIFF_FIELDS = Object.freeze([
  'title', 'transport', 'url', 'allowInsecure', 'command', 'args', 'cwdMode', 'cwd', 'env', 'auth', 'headers',
  'enabled', 'pipelines', 'timeoutMs', 'maxResultBytes',
]);

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** `{ field: { old, new } }` for each server field that differs (`before` or `after` null: a create or a delete). */
export function serverDiff(before, after) {
  const diff = {};
  for (const field of MCP_SERVER_DIFF_FIELDS) {
    const old = before ? before[field] ?? null : null;
    const now = after ? after[field] ?? null : null;
    if (!same(old, now)) diff[field] = { old, new: now };
  }
  return diff;
}

/**
 * The notice's action for an edit: enable or disable, pipelines on or off
 * when that is all it changed, else update.
 */
export function serverUpdateAction(diff) {
  const fields = Object.keys(diff);
  if (fields.length === 1 && fields[0] === 'enabled') return diff.enabled.new ? 'enable' : 'disable';
  if (fields.length === 1 && fields[0] === 'pipelines') return diff.pipelines.new ? 'pipelines_on' : 'pipelines_off';
  return 'update';
}

/** The tool names an accept adds, removes and changes (pinning.mjs compareTools of the server before the accept). */
export function toolsDiff(tools) {
  const names = (list) => (Array.isArray(list) ? list.map((entry) => text(entry?.name ?? entry)).filter(Boolean) : []);
  return { added: names(tools?.added), removed: names(tools?.removed), changed: names(tools?.changed) };
}

function parse(value) {
  if (typeof value !== 'string' || !value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

function fromRow(row) {
  return {
    id: row.id,
    at: row.at,
    kind: row.kind,
    subject: row.subject,
    action: row.action,
    actor: parse(row.actor_json),
    diff: parse(row.diff_json),
    dismissedAt: row.dismissed_at || null,
  };
}

/**
 * @param {object} options
 * @param {object} options.db   better-sqlite3 database (migration 0086)
 */
export function createMcpAgentChanges({ db, now = () => new Date(), randomUUID = nodeRandomUUID } = {}) {
  let sql = null;
  const available = () => !!db && hasMcpAgentChanges(db);

  function statements() {
    if (sql) return sql;
    sql = {
      insert: db.prepare(`INSERT INTO ${MCP_AGENT_CHANGES_TABLE} (id, at, kind, subject, action, actor_json, diff_json)
        VALUES (@id, @at, @kind, @subject, @action, @actor_json, @diff_json)`),
      prune: db.prepare(`DELETE FROM ${MCP_AGENT_CHANGES_TABLE} WHERE dismissed_at IS NOT NULL AND id NOT IN
        (SELECT id FROM ${MCP_AGENT_CHANGES_TABLE} ORDER BY at DESC, rowid DESC LIMIT ${MCP_AGENT_CHANGES_KEPT})`),
      open: db.prepare(`SELECT * FROM ${MCP_AGENT_CHANGES_TABLE} WHERE dismissed_at IS NULL ORDER BY at DESC, rowid DESC LIMIT ?`),
      dismissOne: db.prepare(`UPDATE ${MCP_AGENT_CHANGES_TABLE} SET dismissed_at = ? WHERE id = ? AND dismissed_at IS NULL`),
      dismissAll: db.prepare(`UPDATE ${MCP_AGENT_CHANGES_TABLE} SET dismissed_at = ? WHERE dismissed_at IS NULL`),
    };
    return sql;
  }

  return {
    available,

    /**
     * One notice. `actor`: { conversationId, title, relay }. Throws when the
     * table is missing, so the caller can refuse the change before it is made.
     */
    record({ kind, subject, action, actor = null, diff = null }) {
      if (!MCP_AGENT_CHANGE_KINDS.includes(kind)) throw new Error(`unknown change kind ${kind}`);
      if (!MCP_AGENT_CHANGE_ACTIONS.includes(action)) throw new Error(`unknown change action ${action}`);
      const row = {
        id: `mac_${randomUUID()}`,
        at: now().toISOString(),
        kind,
        subject: text(subject).slice(0, 64),
        action,
        actor_json: actor ? JSON.stringify(actor) : null,
        diff_json: diff ? JSON.stringify(diff) : null,
      };
      const sqlNow = statements();
      db.transaction(() => {
        sqlNow.insert.run(row);
        sqlNow.prune.run();
      })();
      return row.id;
    },

    /** The notices not dismissed yet, newest first. */
    open(limit = 100) {
      if (!available()) return [];
      return statements().open.all(Math.max(1, Math.min(MCP_AGENT_CHANGES_KEPT, Number(limit) || 100))).map(fromRow);
    },

    /** Dismisses `ids` (or every open one with `all`); answers how many. */
    dismiss({ ids = [], all = false } = {}) {
      if (!available()) return 0;
      const at = now().toISOString();
      if (all) return statements().dismissAll.run(at).changes;
      let count = 0;
      for (const id of Array.isArray(ids) ? ids.slice(0, MCP_AGENT_CHANGES_KEPT) : []) {
        if (typeof id === 'string' && id) count += statements().dismissOne.run(at, id).changes;
      }
      return count;
    },
  };
}

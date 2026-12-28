'use strict';

/**
 * Migration: pipeline step sessions made before executor `mcp` (plan §3.6)
 * get no MCP server they were not given.
 *
 * Since executor `mcp` a step's session has on only the servers its executor
 * names, every other registered one off, and a session held to step_result
 * (tools false or decision) that names none has none
 * (server/services/step-mcp-bootstrap.mjs). Sessions made before that took
 * the relay's default-on servers into conversations.tools_json, and a kept
 * one (kind spawned, scope run, a maintainer) goes on being used while its
 * executor's settings hash is unchanged: an executor without `mcp` hashes as
 * before.
 *
 * Once, at the upgrade to schema 91: every `mcp.*` key in tools_json is set
 * to false for
 * - each session a pipeline_sessions row holds other than a maintainer's (a
 *   kept step session), and
 * - each session with a tools policy (conversations.tools_policy not ''):
 *   maintainers with tools false or decision, and fresh step sessions,
 * each followed along compacted_into to the session it goes on in (at most
 * 20). Nothing else is touched: the owner's sessions, a maintainer with all
 * tools, a tools_json that is empty, not a map, or has no `mcp.*` key. No
 * schema change.
 *
 * Runs once: applySchema calls it only for a database stamped below 91
 * (PRAGMA user_version, read before the stamp at its end), so a step session
 * made later with the servers it names keeps them. The function itself is
 * idempotent: a second run finds every key false and writes nothing.
 * Rolling back needs no data change: older code reads the keys the same way.
 *
 * Usage: node server/migrations/0091-step-sessions-mcp-off.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const STEP_SESSIONS_MCP_OFF_VERSION = 91;
const MAX_COMPACTIONS = 20;

const tableExists = (db, name) => !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
const columnsOf = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);

/** True when a database stamped `version` still needs this migration. */
export function needsStepSessionsMcpOff(version) {
  return (Number(version) || 0) < STEP_SESSIONS_MCP_OFF_VERSION;
}

/** The map with every `mcp.*` key false, or null when nothing changes. */
function mcpOff(toolsJson) {
  let tools;
  try { tools = JSON.parse(toolsJson); } catch { return null; }
  if (!tools || typeof tools !== 'object' || Array.isArray(tools)) return null;
  let changed = false;
  for (const key of Object.keys(tools)) {
    if (key.startsWith('mcp.') && tools[key] !== false) {
      tools[key] = false;
      changed = true;
    }
  }
  return changed ? tools : null;
}

/** `{ applied, sessions }`: sessions counts the conversations whose map changed. */
export function migrateStepSessionsMcpOff(db) {
  if (!tableExists(db, 'conversations')) return { applied: false, sessions: 0 };
  const columns = columnsOf(db, 'conversations');
  if (!columns.includes('tools_json')) return { applied: false, sessions: 0 };
  const seeds = [];
  if (tableExists(db, 'pipeline_sessions')) seeds.push(`SELECT conversation_id AS id FROM pipeline_sessions WHERE role != 'maintainer'`);
  if (columns.includes('tools_policy')) seeds.push(`SELECT id FROM conversations WHERE tools_policy != ''`);
  if (!seeds.length) return { applied: false, sessions: 0 };
  const follow = columns.includes('compacted_into')
    ? `UNION SELECT c.compacted_into, chain.depth + 1 FROM conversations c JOIN chain ON c.id = chain.id
         WHERE c.compacted_into IS NOT NULL AND c.compacted_into != '' AND chain.depth < ${MAX_COMPACTIONS}`
    : '';
  let sessions = 0;
  db.transaction(() => {
    const rows = db.prepare(`
      WITH RECURSIVE seeds(id) AS (${seeds.join(' UNION ')}),
      chain(id, depth) AS (SELECT id, 0 FROM seeds ${follow})
      SELECT DISTINCT c.id AS id, c.tools_json AS tools_json
      FROM conversations c JOIN chain ON c.id = chain.id
      WHERE c.tools_json IS NOT NULL AND c.tools_json != ''
    `).all();
    const write = db.prepare('UPDATE conversations SET tools_json = ? WHERE id = ?');
    for (const row of rows) {
      const off = mcpOff(row.tools_json);
      if (!off) continue;
      write.run(JSON.stringify(off), row.id);
      sessions += 1;
    }
  })();
  return { applied: sessions > 0, sessions };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateStepSessionsMcpOff(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0091 on ${dbPath}`);
    console.log(result.applied ? `  step sessions: MCP servers off in ${result.sessions}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0091 failed: ${err?.message || err}`);
    process.exit(1);
  }
}

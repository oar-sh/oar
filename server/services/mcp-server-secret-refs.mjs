'use strict';

// Which relay secrets an MCP server names. A server stores `{secret: NAME}`
// in its auth, its headers and its env, never a value. The registry reads
// them to check that each one is set; the secret store reads them to refuse
// deleting a secret a server uses (SECRET_IN_USE).

import { MCP_SERVERS_TABLE, hasMcpServers } from '../migrations/0082-mcp-servers.mjs';
import { RELAY_SECRETS_TABLE, hasRelaySecrets } from '../migrations/0064-relay-secrets.mjs';
import { hasRelaySecretMakers } from '../migrations/0087-relay-secret-makers.mjs';

function parse(text) {
  if (typeof text !== 'string' || !text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The secret names a stored row (or its parsed parts) refers to, sorted, each once. */
export function mcpServerSecretNames({ auth = null, headers = null, env = null } = {}) {
  const names = new Set();
  if (isMap(auth) && typeof auth.secret === 'string') names.add(auth.secret);
  for (const map of [headers, env]) {
    if (!isMap(map)) continue;
    for (const entry of Object.values(map)) {
      if (isMap(entry) && typeof entry.secret === 'string') names.add(entry.secret);
    }
  }
  return [...names].sort();
}

export function mcpServerRowSecretNames(row) {
  return mcpServerSecretNames({ auth: parse(row?.auth_json), headers: parse(row?.headers_json), env: parse(row?.env_json) });
}

/** The names of the MCP servers that name `secret`, sorted; [] without the table. */
export function mcpServersUsingSecret(db, secret) {
  if (!db || typeof secret !== 'string' || !secret) return [];
  // A read that fails throws: a delete is never let through on a guess.
  if (!hasMcpServers(db)) return [];
  const rows = db.prepare(`SELECT name, auth_json, headers_json, env_json FROM ${MCP_SERVERS_TABLE} ORDER BY name`).all();
  return rows.filter((row) => mcpServerRowSecretNames(row).includes(secret)).map((row) => row.name);
}

/**
 * The values of the secrets an agent may have handled: those an agent stored
 * (migration 0087) or may replace, whether a server names them yet or not.
 * [] without the columns.
 */
function agentSecretValues(db) {
  if (!hasRelaySecretMakers(db)) return [];
  return db.prepare(`SELECT value FROM ${RELAY_SECRETS_TABLE} WHERE created_by_json IS NOT NULL OR agents_may_replace = 1 ORDER BY name`).all()
    .map((row) => row.value)
    .filter((value) => typeof value === 'string' && value);
}

/**
 * The values of the secrets the MCP servers name, enabled servers first, all
 * of them, then those an agent stored or may replace (relay_tool set_secret,
 * from the moment it is stored): the worker post scrub redacts them (it never
 * drops a key of its latest read), so a session that saw an upstream
 * credential cannot post it on. [] without the tables or on a failed read
 * (the scrub keeps what it read before).
 */
export function mcpReferencedSecretValues(db) {
  try {
    if (!db || !hasRelaySecrets(db)) return [];
    if (!hasMcpServers(db)) return agentSecretValues(db);
    const rows = db.prepare(`SELECT auth_json, headers_json, env_json FROM ${MCP_SERVERS_TABLE} ORDER BY enabled DESC, name`).all();
    const names = [];
    for (const row of rows) for (const name of mcpServerRowSecretNames(row)) if (!names.includes(name)) names.push(name);
    const read = db.prepare(`SELECT value FROM ${RELAY_SECRETS_TABLE} WHERE name = ?`);
    const values = [];
    for (const name of names) {
      const value = read.get(name)?.value;
      if (typeof value === 'string' && value) values.push(value);
    }
    for (const value of agentSecretValues(db)) if (!values.includes(value)) values.push(value);
    return values;
  } catch {
    return [];
  }
}

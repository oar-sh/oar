'use strict';

// An MCP server an agent placed, that names a secret the owner made, waits
// for the owner (migration 0092): until they accept it in Settings → MCP
// servers it makes no connection at all, its Test included, so no value of
// theirs goes where an agent pointed it.
//
// - An agent places a server when it adds one, or when its edit changes
//   where the server is (transport, url, command, args, folder), what it
//   hands its child's env or its requests' headers (its auth header and
//   scheme included), or which owner secrets
//   it names. An owner's own edit never does.
// - What the owner accepts is that place, those env and header entries and
//   those owner secrets, as a hash. A later agent change to any of them, or
//   to the value of a secret there that an agent can write, makes the server
//   wait again; the same as accepted does not.
// - Secrets an agent made do not count: a server that names only those
//   connects without the owner.
//
// The gate is read at every connect (the gateway), against what the database
// says then: a secret the owner took over since counts as theirs.

import { createHash } from 'node:crypto';

import { RELAY_SECRETS_TABLE, hasRelaySecrets } from '../migrations/0064-relay-secrets.mjs';
import { hasRelaySecretMakers } from '../migrations/0087-relay-secret-makers.mjs';
import { mcpServerSecretNames } from './mcp-server-secret-refs.mjs';

export const MCP_SERVER_PENDING_OWNER = 'MCP_SERVER_PENDING_OWNER';

const PLACE_FIELDS = Object.freeze(['transport', 'url', 'command', 'args', 'cwdMode', 'cwd']);

/**
 * The secrets `server` names that are the owner's: every one an agent did
 * not make. Without the makers (migration 0087) every one is the owner's.
 */
export function ownerSecretNames(db, server) {
  const names = mcpServerSecretNames(server);
  if (!names.length || !db || !hasRelaySecrets(db) || !hasRelaySecretMakers(db)) return names;
  const made = db.prepare(`SELECT created_by_json AS maker FROM ${RELAY_SECRETS_TABLE} WHERE name = ?`);
  return names.filter((name) => {
    const row = made.get(name);
    return !(row && typeof row.maker === 'string' && row.maker);
  });
}

// Where a server is, the same however it was read (the registry and the
// gateway read rows each their own way; empty reads as unset).
function placeOf(server) {
  const args = Array.isArray(server?.args) ? server.args : [];
  return PLACE_FIELDS.map((field) => {
    if (field === 'args') return args;
    if (field === 'cwdMode') return server?.cwdMode || 'session';
    return server?.[field] || null;
  });
}

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// What a server hands its env (a stdio child) or its headers (an HTTP
// request), sorted by name: a literal by name and value, since it can make
// the child run other code (NODE_OPTIONS, LD_PRELOAD, PATH); a secret by
// name, and one an agent can write (it made it, or may replace it) also by
// when its value was set, since that value is the agent's to change.
function entriesOf(map, writable) {
  if (!isMap(map)) return [];
  return Object.keys(map).sort().map((key) => {
    const entry = map[key];
    if (isMap(entry) && typeof entry.secret === 'string') {
      return writable.has(entry.secret) ? [key, 's', entry.secret, writable.get(entry.secret)] : [key, 's', entry.secret];
    }
    return [key, 'v', isMap(entry) && typeof entry.value === 'string' ? entry.value : null];
  });
}

// Which header carries a server's credential, how (the gateway sends it
// under that name, as bearer or raw) and which secret it is, the same rule
// as the other headers: by name, and one an agent can write also by when.
function authOf(auth, writable) {
  if (!isMap(auth)) return null;
  const secret = typeof auth.secret === 'string' ? auth.secret : null;
  const out = [String(auth.header || 'authorization').toLowerCase(), auth.scheme || 'bearer', secret];
  return secret !== null && writable.has(secret) ? [...out, writable.get(secret)] : out;
}

/**
 * The hash of where `server` is, what it hands its env and headers (its
 * auth header, scheme and secret too), and which owner secrets it names.
 * `writable`: secret name → when its value was set, for the secrets an agent
 * can write.
 */
export function ownerGateHash(server, owners, writable = new Map()) {
  const place = placeOf(server);
  const handed = [entriesOf(server?.env, writable), entriesOf(server?.headers, writable), authOf(server?.auth, writable)];
  return createHash('sha256').update(JSON.stringify([place, [...owners].sort(), handed])).digest('hex');
}

// The secrets `server` names that an agent can write, with when each value
// was set. Without the makers (migration 0087) agents write none.
function writableSecrets(db, server) {
  const names = mcpServerSecretNames(server);
  const out = new Map();
  if (!names.length || !db || !hasRelaySecrets(db) || !hasRelaySecretMakers(db)) return out;
  const read = db.prepare(`SELECT updated_at AS at FROM ${RELAY_SECRETS_TABLE} WHERE name = ? AND (created_by_json IS NOT NULL OR agents_may_replace = 1)`);
  for (const name of names) {
    const row = read.get(name);
    if (row) out.set(name, String(row.at));
  }
  return out;
}

/**
 * The gate of `server` (with agentPlaced and ownerAcceptedHash as stored):
 * { pending, hash, ownerSecrets }. Pending: an agent placed it, it names an
 * owner secret, and its place and owner secrets are not the ones accepted.
 */
export function mcpServerOwnerGate(db, server) {
  const ownerSecrets = ownerSecretNames(db, server);
  const hash = ownerGateHash(server, ownerSecrets, writableSecrets(db, server));
  const pending = server?.agentPlaced === true && ownerSecrets.length > 0 && server.ownerAcceptedHash !== hash;
  return { pending, hash, ownerSecrets };
}

/** The sentence a connect refused by the gate answers. */
export function pendingOwnerRefusal(serverName) {
  return `MCP server ${serverName} waits for the owner: an agent pointed it at a secret of theirs, and it connects once they accept it in Settings → MCP servers. Nothing was sent.`;
}

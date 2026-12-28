'use strict';

// The relay secrets as the gateway uses them: read at each request (so a
// secret set again applies to the next request, and one deleted fails it),
// never cached, never logged. Only this module and the scrub see a value.

import { RELAY_SECRETS_TABLE, hasRelaySecrets } from '../../migrations/0064-relay-secrets.mjs';
import { isSecretName } from '../relay-secret-service.mjs';

// last_used_at is touched at most this often per secret.
export const SECRET_TOUCH_MS = 60_000;

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function createGatewaySecrets({ db, now = () => Date.now() } = {}) {
  let sql = null;
  const touched = new Map();

  function statements() {
    if (sql) return sql;
    if (!db || !hasRelaySecrets(db)) return null;
    sql = {
      value: db.prepare(`SELECT value FROM ${RELAY_SECRETS_TABLE} WHERE name = ?`),
      all: db.prepare(`SELECT name, value FROM ${RELAY_SECRETS_TABLE}`),
      used: db.prepare(`UPDATE ${RELAY_SECRETS_TABLE} SET last_used_at = ? WHERE name = ?`),
    };
    return sql;
  }

  return {
    /** { values: Map(name → value), missing: [name] } for `names`. */
    values(names) {
      const sqlNow = statements();
      const values = new Map();
      const missing = [];
      for (const name of new Set(names)) {
        const row = sqlNow && isSecretName(name) ? sqlNow.value.get(name) : null;
        if (row && typeof row.value === 'string' && row.value) values.set(name, row.value);
        else missing.push(name);
      }
      return { values, missing };
    },

    /** Every secret the relay holds, [{ name, value }], for the scrub of what a server says. */
    all() {
      return statements()?.all.all() || [];
    },

    /** Marks `names` used, each at most once a SECRET_TOUCH_MS. */
    touch(names) {
      const sqlNow = statements();
      if (!sqlNow) return;
      const at = now();
      for (const name of new Set(names)) {
        if (at - (touched.get(name) ?? -Infinity) < SECRET_TOUCH_MS) continue;
        touched.set(name, at);
        try { sqlNow.used.run(new Date(at).toISOString(), name); } catch {}
      }
    },
  };
}

/**
 * The headers a server's requests carry: its extra headers, then its auth
 * header (scheme bearer: `Bearer <value>`), each `{secret}` filled from
 * `values`. A secret not in `values` throws (the caller checked them first).
 */
export function upstreamHeaders(server, values) {
  const out = {};
  const fill = (entry) => {
    if (isMap(entry) && typeof entry.secret === 'string') {
      if (!values.has(entry.secret)) throw new Error(`secret ${entry.secret} is not set`);
      return values.get(entry.secret);
    }
    if (isMap(entry) && typeof entry.value === 'string') return entry.value;
    return typeof entry === 'string' ? entry : '';
  };
  for (const [name, entry] of Object.entries(isMap(server.headers) ? server.headers : {})) {
    out[name.toLowerCase()] = fill(entry);
  }
  if (isMap(server.auth) && typeof server.auth.secret === 'string') {
    const value = fill({ secret: server.auth.secret });
    out[String(server.auth.header || 'Authorization').toLowerCase()] = server.auth.scheme === 'raw' ? value : `Bearer ${value}`;
  }
  return out;
}

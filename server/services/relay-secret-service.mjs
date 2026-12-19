'use strict';

// The relay's secret store (plan S4.7, decision 21). The owner sets,
// replaces and deletes secrets in Settings → Secrets; the list shows names
// and times only. No route, relay_tool action or peer route returns a value:
// an HTTP segment's url, headers and body get `{{secret.NAME}}` filled at
// request time on this relay (pipeline-http-request.mjs), and whatever comes
// back has each value replaced by `[secret NAME]` (redactSecretValues).
//
// Values are kept as they are in the relay's database, as the saved provider
// keys are (Overseer ruling O2).

import { RELAY_SECRETS_TABLE } from '../migrations/0064-relay-secrets.mjs';

export const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
export const SECRET_LIMITS = Object.freeze({ valueMax: 8192, count: 200 });

export const SECRET_ERRORS = Object.freeze({
  invalid: 'SECRET_INVALID',
  notFound: 'SECRET_NOT_FOUND',
  limit: 'SECRET_LIMIT',
  unavailable: 'SECRET_STORE_UNAVAILABLE',
});

export class SecretError extends Error {
  constructor(code, message, status, details = null) {
    super(message);
    this.name = 'SecretError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const isSecretName = (name) => typeof name === 'string' && SECRET_NAME_PATTERN.test(name);

/** What `[secret NAME]` replaces: the value itself and the forms a server may echo it in. */
function echoForms(value) {
  const forms = new Set([value]);
  try { forms.add(encodeURIComponent(value)); } catch {}
  try { forms.add(new URLSearchParams({ v: value }).toString().slice(2)); } catch {}
  // How a URL's href writes it in a query and in a path (a request error
  // names the URL). Only a form that decodes back to the whole value counts:
  // `?`, `#`, `..` or `\` change what the URL keeps, and a part of a value
  // must not be replaced wherever it stands.
  const urlForm = (make) => {
    try {
      const form = make();
      if (decodeURIComponent(form) === value) forms.add(form);
    } catch {}
  };
  urlForm(() => new URL(`http://h/?${value}`).search.slice(1));
  urlForm(() => new URL(`http://h/${value}`).pathname.slice(1));
  forms.add(JSON.stringify(value).slice(1, -1));
  // A URL host is lowercased, and punycoded when it is not ASCII; a request
  // error names that host. Only a value the host takes whole (no delimiter,
  // no %-escape) has a host form; an IPv4 reading of a number does not count.
  forms.add(value.toLowerCase());
  if (!/[\s/\\?#@:%[\]]/.test(value)) {
    try {
      const host = new URL(`http://${value}/`).hostname;
      if (host.length >= 4 && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) forms.add(host);
    } catch {}
  }
  return [...forms].filter((form) => form.length > 0);
}

/**
 * The replacements for resolved secrets, longest form first (a value that
 * holds another one is replaced whole): [{ form, label }].
 */
function replacementsFor(pairs) {
  const list = [];
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    if (!pair || typeof pair.value !== 'string' || !pair.value || !isSecretName(pair.name)) continue;
    for (const form of echoForms(pair.value)) list.push({ form, label: `[secret ${pair.name}]` });
  }
  return list.sort((a, b) => b.form.length - a.form.length);
}

function redactString(text, replacements) {
  let out = text;
  for (const { form, label } of replacements) {
    if (out.includes(form)) out = out.split(form).join(label);
  }
  return out;
}

export const REDACT_DEPTH_MAX = 64;
const TOO_DEEP = '[nested too deep to check for secrets]';

// Past REDACT_DEPTH_MAX a subtree is checked as its JSON text: kept as it is
// when no value is in it, else that text redacted; a marker when it has no
// JSON text (too deep even for that).
function redactTooDeep(value, replacements) {
  let json;
  try { json = JSON.stringify(value); } catch { return TOO_DEEP; }
  if (typeof json !== 'string') return value;
  const redacted = redactString(json, replacements);
  return redacted === json ? value : redacted;
}

function redactDeep(value, replacements, depth) {
  if (typeof value === 'string') return redactString(value, replacements);
  if (!value || typeof value !== 'object') return value;
  if (depth > REDACT_DEPTH_MAX) return redactTooDeep(value, replacements);
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, replacements, depth + 1));
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  // fromEntries defines each property, so a `__proto__` name stays a name.
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redactString(key, replacements), redactDeep(entry, replacements, depth + 1)]));
}

/**
 * `value` (a text, or JSON at any depth, property names too; past 64 levels
 * a subtree that holds a value becomes its redacted JSON text) with each
 * resolved secret, and the forms it may be echoed in (URL-encoded,
 * form-encoded, JSON-escaped, lowercased, as a URL host), replaced by
 * `[secret NAME]`. `pairs` is [{ name, value }].
 */
export function redactSecretValues(value, pairs) {
  const replacements = replacementsFor(pairs);
  if (!replacements.length) return value;
  return redactDeep(value, replacements, 0);
}

/**
 * @param {object} options
 * @param {object} options.db      better-sqlite3 database (migration 0064)
 * @param {Function} [options.now]
 */
export function createRelaySecretService({ db, now = () => new Date() } = {}) {
  let sql = null;
  const iso = () => now().toISOString();

  function statements() {
    if (sql) return sql;
    try {
      sql = {
        list: db.prepare(`SELECT name, created_at, updated_at, last_used_at FROM ${RELAY_SECRETS_TABLE} ORDER BY name`),
        count: db.prepare(`SELECT COUNT(*) AS n FROM ${RELAY_SECRETS_TABLE}`),
        one: db.prepare(`SELECT name, created_at, updated_at, last_used_at FROM ${RELAY_SECRETS_TABLE} WHERE name = ?`),
        value: db.prepare(`SELECT value FROM ${RELAY_SECRETS_TABLE} WHERE name = ?`),
        insert: db.prepare(`INSERT INTO ${RELAY_SECRETS_TABLE} (name, value, created_at, updated_at) VALUES (?, ?, ?, ?)`),
        update: db.prepare(`UPDATE ${RELAY_SECRETS_TABLE} SET value = ?, updated_at = ? WHERE name = ?`),
        remove: db.prepare(`DELETE FROM ${RELAY_SECRETS_TABLE} WHERE name = ?`),
        used: db.prepare(`UPDATE ${RELAY_SECRETS_TABLE} SET last_used_at = ? WHERE name = ?`),
      };
    } catch {
      throw new SecretError(SECRET_ERRORS.unavailable, 'The secret store is not available on this relay (migration 0064 did not run).', 503);
    }
    return sql;
  }

  const view = (row) => ({ name: row.name, createdAt: row.created_at, updatedAt: row.updated_at, lastUsedAt: row.last_used_at || null });

  function checkName(name) {
    if (!isSecretName(name)) {
      throw new SecretError(SECRET_ERRORS.invalid, 'A secret name is a capital letter, then up to 63 capital letters, digits or _.', 400, { field: 'name' });
    }
  }

  return {
    /** Names and times, never a value. */
    listNames() {
      return statements().list.all().map(view);
    },

    /** Sets or replaces a value: { created, secret } (the secret without its value). */
    set(name, value) {
      checkName(name);
      if (typeof value !== 'string' || !value.length || value.length > SECRET_LIMITS.valueMax) {
        throw new SecretError(SECRET_ERRORS.invalid, `A secret value is 1 to ${SECRET_LIMITS.valueMax} characters.`, 400, { field: 'value' });
      }
      const sqlNow = statements();
      const at = iso();
      let created = false;
      db.transaction(() => {
        if (sqlNow.one.get(name)) {
          sqlNow.update.run(value, at, name);
          return;
        }
        if (sqlNow.count.get().n >= SECRET_LIMITS.count) {
          throw new SecretError(SECRET_ERRORS.limit, `A relay keeps at most ${SECRET_LIMITS.count} secrets.`, 409);
        }
        sqlNow.insert.run(name, value, at, at);
        created = true;
      })();
      return { created, secret: view(sqlNow.one.get(name)) };
    },

    remove(name) {
      checkName(name);
      if (!statements().remove.run(name).changes) throw new SecretError(SECRET_ERRORS.notFound, `No secret ${name} is set on this relay.`, 404);
      return true;
    },

    /**
     * The values of `names` for one request: { pairs: [{ name, value }],
     * missing: [name] }. Found ones are marked used now.
     */
    resolve(names) {
      const sqlNow = statements();
      const pairs = [];
      const missing = [];
      const at = iso();
      for (const name of [...new Set(Array.isArray(names) ? names : [])]) {
        const row = isSecretName(name) ? sqlNow.value.get(name) : null;
        if (!row) {
          missing.push(name);
          continue;
        }
        pairs.push({ name, value: row.value });
      }
      if (!missing.length) for (const pair of pairs) sqlNow.used.run(at, pair.name);
      return { pairs, missing };
    },
  };
}

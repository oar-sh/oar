'use strict';

// The relay's secret store. The owner sets,
// replaces and deletes secrets in Settings → Secrets; the list shows names,
// descriptions (migration 0077: the owner's note, plain text) and times. No route, relay_tool action or peer route returns a value:
// an HTTP segment's url, headers and body get `{{secret.NAME}}` filled at
// request time on this relay (pipeline-http-request.mjs), and whatever comes
// back has each value replaced by `[secret NAME]` (redactSecretValues).
//
// Values are kept as they are in the relay's database, as the saved provider
// keys are.
//
// Who made a secret (migration 0087): the owner (created_by_json NULL, every
// secret set in Settings) or an agent session through relay_tool set_secret
// ({ actor }). An agent replaces only a secret an agent made, or one the
// owner lets agents replace (agents_may_replace), and deletes only one an
// agent made (SECRET_OWNER_MADE otherwise). Any agent session may replace or
// delete any agent-made secret, not only its own. The owner's replace takes
// the secret over (it is the owner's from then on); an agent's replace never
// changes who made it.

import { RELAY_SECRETS_TABLE } from '../migrations/0064-relay-secrets.mjs';
import { hasRelaySecretDescription } from '../migrations/0077-relay-secret-description.mjs';
import { hasRelaySecretMakers } from '../migrations/0087-relay-secret-makers.mjs';
import { mcpServersUsingSecret } from './mcp-server-secret-refs.mjs';

export const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
export const SECRET_LIMITS = Object.freeze({ valueMax: 8192, count: 200, descriptionMax: 200 });

export const SECRET_ERRORS = Object.freeze({
  invalid: 'SECRET_INVALID',
  notFound: 'SECRET_NOT_FOUND',
  limit: 'SECRET_LIMIT',
  inUse: 'SECRET_IN_USE',
  unavailable: 'SECRET_STORE_UNAVAILABLE',
  ownerMade: 'SECRET_OWNER_MADE',
  fileRefused: 'SECRET_FILE_REFUSED',
});

/** Who made a secret, as answers name it: { kind: 'owner' } or { kind: 'agent', conversationId, title, relay }. */
export function secretMadeBy(createdByJson) {
  if (typeof createdByJson !== 'string' || !createdByJson) return { kind: 'owner' };
  let actor = null;
  try { actor = JSON.parse(createdByJson); } catch {}
  const field = (value) => (typeof value === 'string' && value ? value : null);
  return { kind: 'agent', conversationId: field(actor?.conversationId), title: field(actor?.title), relay: field(actor?.relay) };
}

/** A set_secret actor as stored: the session, its title and its relay. */
function actorJson(actor) {
  const field = (value) => (typeof value === 'string' && value ? value : null);
  return JSON.stringify({ conversationId: field(actor?.conversationId), title: field(actor?.title), relay: field(actor?.relay) });
}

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

/**
 * A description as stored: one line of plain text, its whitespace runs made
 * one space and trimmed; null when empty (null, '' or blanks clear it).
 */
export function normalizeSecretDescription(description) {
  if (description === null || description === undefined) return null;
  if (typeof description !== 'string') {
    throw new SecretError(SECRET_ERRORS.invalid, 'A secret description is text.', 400, { field: 'description' });
  }
  const text = description.replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (text.length > SECRET_LIMITS.descriptionMax) {
    throw new SecretError(SECRET_ERRORS.invalid, `A secret description is ${SECRET_LIMITS.descriptionMax} characters at most.`, 400, { field: 'description' });
  }
  return text || null;
}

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
 * @param {object} options.db      better-sqlite3 database (migration 0064; 0077 for descriptions)
 * @param {Function} [options.now]
 * @param {Function} [options.usedBy]  name => the MCP servers that name it (a delete is refused while any does)
 */
export function createRelaySecretService({ db, now = () => new Date(), usedBy = (name) => mcpServersUsingSecret(db, name) } = {}) {
  let sql = null;
  const iso = () => now().toISOString();

  function statements() {
    if (sql) return sql;
    try {
      // Without migration 0077 every secret reads no description and a
      // description write is refused; the rest of the store runs.
      const described = hasRelaySecretDescription(db);
      const makers = hasRelaySecretMakers(db);
      const columns = `name, ${described ? 'description' : 'NULL AS description'}, created_at, updated_at, last_used_at, ${makers ? 'created_by_json, agents_may_replace' : 'NULL AS created_by_json, 0 AS agents_may_replace'}`;
      sql = {
        list: db.prepare(`SELECT ${columns} FROM ${RELAY_SECRETS_TABLE} ORDER BY name`),
        count: db.prepare(`SELECT COUNT(*) AS n FROM ${RELAY_SECRETS_TABLE}`),
        one: db.prepare(`SELECT ${columns} FROM ${RELAY_SECRETS_TABLE} WHERE name = ?`),
        value: db.prepare(`SELECT value FROM ${RELAY_SECRETS_TABLE} WHERE name = ?`),
        insert: db.prepare(`INSERT INTO ${RELAY_SECRETS_TABLE} (name, value, created_at, updated_at) VALUES (?, ?, ?, ?)`),
        update: db.prepare(`UPDATE ${RELAY_SECRETS_TABLE} SET value = ?, updated_at = ? WHERE name = ?`),
        remove: db.prepare(`DELETE FROM ${RELAY_SECRETS_TABLE} WHERE name = ?`),
        used: db.prepare(`UPDATE ${RELAY_SECRETS_TABLE} SET last_used_at = ? WHERE name = ?`),
        describe: described ? db.prepare(`UPDATE ${RELAY_SECRETS_TABLE} SET description = ? WHERE name = ?`) : null,
        maker: makers ? db.prepare(`UPDATE ${RELAY_SECRETS_TABLE} SET created_by_json = ? WHERE name = ?`) : null,
        mayReplace: makers ? db.prepare(`UPDATE ${RELAY_SECRETS_TABLE} SET agents_may_replace = ? WHERE name = ?`) : null,
      };
    } catch {
      throw new SecretError(SECRET_ERRORS.unavailable, 'The secret store is not available on this relay (migration 0064 did not run).', 503);
    }
    return sql;
  }

  const view = (row) => ({
    name: row.name,
    description: row.description || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at || null,
    madeBy: secretMadeBy(row.created_by_json),
    agentsMayReplace: row.agents_may_replace === 1,
  });

  function makersStatement(sqlNow) {
    if (!sqlNow.maker) {
      throw new SecretError(SECRET_ERRORS.unavailable, 'Agent-set secrets are not available on this relay (migration 0087 did not run).', 503);
    }
    return sqlNow;
  }

  const ownerMade = (name) => new SecretError(SECRET_ERRORS.ownerMade, `${name} was set by this relay's owner: an agent may not change or delete it unless the owner ticks "agents may replace" in Settings → Secrets. Nothing was changed.`, 403);

  function describeStatement(sqlNow) {
    if (!sqlNow.describe) {
      throw new SecretError(SECRET_ERRORS.unavailable, 'Secret descriptions are not available on this relay (migration 0077 did not run).', 503);
    }
    return sqlNow.describe;
  }

  function checkName(name) {
    if (!isSecretName(name)) {
      throw new SecretError(SECRET_ERRORS.invalid, 'A secret name is a capital letter, then up to 63 capital letters, digits or _.', 400, { field: 'name' });
    }
  }

  return {
    /** Names, descriptions and times, never a value. */
    listNames() {
      return statements().list.all().map(view);
    },

    /**
     * Sets or replaces a value: { created, secret } (the secret without its
     * value). `options.description` left out keeps the description; null or
     * '' clears it. `options.actor` is the agent session that sets it
     * (relay_tool set_secret); without one it is the owner. An agent creates
     * a secret it then made, and replaces only one an agent made or the
     * owner lets agents replace (SECRET_OWNER_MADE).
     */
    set(name, value, { description, actor = null } = {}) {
      checkName(name);
      if (typeof value !== 'string' || !value.length || value.length > SECRET_LIMITS.valueMax) {
        throw new SecretError(SECRET_ERRORS.invalid, `A secret value is 1 to ${SECRET_LIMITS.valueMax} characters.`, 400, { field: 'value' });
      }
      const sqlNow = statements();
      const changeDescription = description !== undefined;
      const text = changeDescription ? normalizeSecretDescription(description) : null;
      if (changeDescription) describeStatement(sqlNow);
      if (actor) makersStatement(sqlNow);
      const at = iso();
      let created = false;
      db.transaction(() => {
        const row = sqlNow.one.get(name);
        if (row) {
          if (actor && !row.created_by_json && row.agents_may_replace !== 1) throw ownerMade(name);
          sqlNow.update.run(value, at, name);
          // The owner's replace takes an agent's secret over; an agent's
          // replace never changes who made it (only ever toward the owner).
          if (!actor && row.created_by_json && sqlNow.maker) sqlNow.maker.run(null, name);
        } else {
          if (sqlNow.count.get().n >= SECRET_LIMITS.count) {
            throw new SecretError(SECRET_ERRORS.limit, `A relay keeps at most ${SECRET_LIMITS.count} secrets.`, 409);
          }
          sqlNow.insert.run(name, value, at, at);
          if (actor) sqlNow.maker.run(actorJson(actor), name);
          created = true;
        }
        if (changeDescription) sqlNow.describe.run(text, name);
      })();
      return { created, secret: view(sqlNow.one.get(name)) };
    },

    /**
     * Changes or clears (null, '') the description of a set secret. Its value
     * and times stay: `updatedAt` is when the value last changed.
     */
    describe(name, description) {
      checkName(name);
      const text = normalizeSecretDescription(description);
      const sqlNow = statements();
      if (!describeStatement(sqlNow).run(text, name).changes) {
        throw new SecretError(SECRET_ERRORS.notFound, `No secret ${name} is set on this relay.`, 404);
      }
      return view(sqlNow.one.get(name));
    },

    /** Lets agents replace (true) or not (false) a secret: the owner's tick in Settings → Secrets. */
    setAgentsMayReplace(name, allowed) {
      checkName(name);
      if (typeof allowed !== 'boolean') {
        throw new SecretError(SECRET_ERRORS.invalid, 'agentsMayReplace is true or false.', 400, { field: 'agentsMayReplace' });
      }
      const sqlNow = makersStatement(statements());
      if (!sqlNow.mayReplace.run(allowed ? 1 : 0, name).changes) {
        throw new SecretError(SECRET_ERRORS.notFound, `No secret ${name} is set on this relay.`, 404);
      }
      return view(sqlNow.one.get(name));
    },

    /** One secret's names and times (never its value), or null. */
    get(name) {
      if (!isSecretName(name)) return null;
      const row = statements().one.get(name);
      return row ? view(row) : null;
    },

    /**
     * Deletes a secret. With `options.actor` (an agent) only one an agent
     * made (SECRET_OWNER_MADE); a secret an MCP server names stays
     * (SECRET_IN_USE) either way.
     */
    remove(name, { actor = null } = {}) {
      checkName(name);
      if (actor) {
        const row = makersStatement(statements()).one.get(name);
        if (!row) throw new SecretError(SECRET_ERRORS.notFound, `No secret ${name} is set on this relay.`, 404);
        if (!row.created_by_json) throw ownerMade(name);
      }
      const servers = usedBy(name);
      if (servers.length) {
        throw new SecretError(SECRET_ERRORS.inUse, `${name} is used by the MCP server${servers.length === 1 ? '' : 's'} ${servers.join(', ')}: change ${servers.length === 1 ? 'it' : 'them'} first.`, 409, { servers });
      }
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

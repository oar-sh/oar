'use strict';

// The relay's MCP server registry: the third-party MCP servers the owner
// adds in Settings → MCP servers (plan docs/plans/mcp-servers-0950 §3.1).
// This module stores and checks them; nothing reaches a server from here
// (the gateway does, from a later slice).
//
// A server names relay secrets (`{secret: NAME}`), never holds a value: its
// view shows the names, and whether each one is set, and that is all. No
// value is read here; a secret is only looked up by name.
//
// Every write goes through normalizeMcpServer(): the name pattern and the
// reserved names, no package runner as the command, absolute paths, the URL
// rule (https, or http for a loopback or private address with
// allowInsecure), the header deny-list, the limits, and that each secret
// named is set.

import path from 'node:path';
import net from 'node:net';

import { MCP_SERVERS_TABLE, hasMcpServers } from '../migrations/0082-mcp-servers.mjs';
import { RELAY_SECRETS_TABLE, hasRelaySecrets } from '../migrations/0064-relay-secrets.mjs';
import { isSecretName } from './relay-secret-service.mjs';
import { mcpServerSecretNames } from './mcp-server-secret-refs.mjs';
import { compareTools, storedFingerprints } from './mcp-gateway/pinning.mjs';
import { MCP_PACKAGE_NOTE_MAX, MCP_PACKAGE_STATES, McpPackageError, checkMcpPackageSpec, samePackage } from './mcp-package-spec.mjs';
import { hasMcpServerOwnerGate } from '../migrations/0092-mcp-server-owner-gate.mjs';
import { MCP_SERVER_PENDING_OWNER, mcpServerOwnerGate } from './mcp-server-owner-gate.mjs';

export const MCP_SERVER_NAME_PATTERN = /^[a-z][a-z0-9_-]{1,23}$/;
// OAR's own MCP servers on some provider, and the selection's own words.
export const MCP_RESERVED_NAMES = Object.freeze(['relay', 'oar', 'oar_step', 'step', 'custom-user-tools', 'mcp', 'builtin']);
export const MCP_TRANSPORTS = Object.freeze(['stdio', 'http', 'sse']);
export const MCP_CWD_MODES = Object.freeze(['session', 'fixed']);
export const MCP_AUTH_SCHEMES = Object.freeze(['bearer', 'raw']);

export const MCP_SERVER_LIMITS = Object.freeze({
  count: 50,
  titleMax: 80,
  urlMax: 2048,
  pathMax: 1024,
  args: 64,
  argMax: 4096,
  env: 64,
  headers: 32,
  headerValueMax: 4096,
  timeoutMin: 5000,
  timeoutMax: 600000,
  timeoutDefault: 120000,
  resultMin: 1024,
  resultMax: 2 * 1024 * 1024,
  resultDefault: 262144,
});

// A package runner fetches code at run time: refused as a command (§3.3).
// Each entry is the program and the arguments that make it a runner.
const RUNNERS = Object.freeze([
  ['npx'], ['bunx'], ['uvx'], ['pnpx'],
  ['pnpm', 'dlx'], ['yarn', 'dlx'], ['bun', 'x'],
  ['npm', 'exec'], ['npm', 'x'],
  ['pipx', 'run'], ['uv', 'tool', 'run'],
]);

// Headers the gateway owns or that must not be forwarded: hop-by-hop ones,
// Host, Cookie, framing, and the MCP protocol's own (Mcp-*).
const DENIED_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'cookie', 'content-length',
]);
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const FIELDS = new Set([
  'name', 'title', 'transport', 'url', 'allowInsecure', 'command', 'args', 'cwdMode', 'cwd',
  'env', 'auth', 'headers', 'enabled', 'pipelines', 'timeoutMs', 'maxResultBytes', 'package',
]);

export const MCP_ERRORS = Object.freeze({
  invalid: 'MCP_SERVER_INVALID',
  reserved: 'MCP_NAME_RESERVED',
  runner: 'MCP_RUNNER_REFUSED',
  secretMissing: 'MCP_SECRET_MISSING',
  exists: 'MCP_SERVER_EXISTS',
  notFound: 'MCP_SERVER_NOT_FOUND',
  limit: 'MCP_SERVER_LIMIT',
  unavailable: 'MCP_REGISTRY_UNAVAILABLE',
  toolsNotSeen: 'MCP_TOOLS_NOT_SEEN',
  toolsChanged: 'MCP_TOOLS_CHANGED',
  toolsNotAccepted: 'MCP_TOOLS_NOT_ACCEPTED',
  packageNotInstalled: 'MCP_PACKAGE_NOT_INSTALLED',
  packageNotConfirmed: 'MCP_PACKAGE_NOT_CONFIRMED',
  packageChanged: 'MCP_PACKAGE_CHANGED',
  pendingOwner: MCP_SERVER_PENDING_OWNER,
  notPending: 'MCP_SERVER_NOT_PENDING',
  ownerChanged: 'MCP_SERVER_OWNER_CHANGED',
});

export class McpServerError extends Error {
  constructor(code, message, status, details = null) {
    super(message);
    this.name = 'McpServerError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (field, message) => new McpServerError(MCP_ERRORS.invalid, message, 400, { field });

export const isMcpServerName = (name) => typeof name === 'string' && MCP_SERVER_NAME_PATTERN.test(name);

// ─── The rules ───────────────────────────────────────────────────────────────

export function checkMcpServerName(name) {
  if (!isMcpServerName(name)) {
    throw invalid('name', 'A server name is a small letter, then 1 to 23 small letters, digits, _ or -.');
  }
  // The CLI names a tool mcp__<server>__<tool>: a server name with __ or a last _ would blur where the server ends.
  if (name.includes('__') || name.endsWith('_')) throw invalid('name', 'A server name has no __ and does not end in _.');
  if (MCP_RESERVED_NAMES.includes(name)) {
    throw new McpServerError(MCP_ERRORS.reserved, `${name} is a name OAR uses itself; pick another.`, 400, { field: 'name' });
  }
}

function oneLine(value, field, max) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw invalid(field, `${field} is text.`);
  const text = value.replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (text.length > max) throw invalid(field, `${field} is ${max} characters at most.`);
  return text || null;
}

function flag(value, field) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw invalid(field, `${field} is true or false.`);
  return value;
}

function integer(value, field, { min, max, fallback }) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(field, `${field} is a whole number from ${min} to ${max}.`);
  return value;
}

function absolutePath(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw invalid(field, `Enter ${field === 'cwd' ? 'a folder' : 'a command'}.`);
  if (value.length > MCP_SERVER_LIMITS.pathMax || /[\u0000-\u001f]/.test(value)) throw invalid(field, `${field} is one line of at most ${MCP_SERVER_LIMITS.pathMax} characters.`);
  if (!path.isAbsolute(value) && !path.win32.isAbsolute(value)) throw invalid(field, `${field} is an absolute path.`);
  return value;
}

/** The program a command runs, as its base name without a Windows suffix, lower case. */
function programOf(command) {
  const base = String(command).split(/[\\/]/).pop() || '';
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

/** The runner `command` + `args` make (['pnpm', 'dlx']), or null. */
export function packageRunnerOf(command, args = []) {
  const words = [programOf(command), ...(Array.isArray(args) ? args : []).map((arg) => String(arg).toLowerCase())];
  return RUNNERS.find((runner) => runner.every((word, index) => words[index] === word)) || null;
}

function checkRunner(command, args) {
  const runner = packageRunnerOf(command, args);
  if (runner) {
    throw new McpServerError(MCP_ERRORS.runner, `${runner.join(' ')} fetches a package each time it runs: use a package source, or install it yourself and give the absolute path.`, 400, { field: 'command', runner: runner.join(' ') });
  }
}

function ipv4Private(host) {
  const [a, b] = host.split('.').map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** A loopback or private address: localhost, an IPv4 or IPv6 literal in a private range. A DNS name is not. */
export function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIPv4(host)) return ipv4Private(host);
  if (net.isIPv6(host)) {
    if (host === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (mapped) return ipv4Private(mapped[1]);
    return /^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]?:/.test(host);
  }
  return false;
}

export function checkMcpServerUrl(value, allowInsecure) {
  if (typeof value !== 'string' || !value.trim()) throw invalid('url', 'Enter the server\'s URL.');
  if (value.length > MCP_SERVER_LIMITS.urlMax) throw invalid('url', `A URL is ${MCP_SERVER_LIMITS.urlMax} characters at most.`);
  let url;
  try { url = new URL(value.trim()); } catch { throw invalid('url', 'That is not a URL.'); }
  if (url.username || url.password) throw invalid('url', 'Put a credential in a secret (Auth), not in the URL.');
  if (url.hash) throw invalid('url', 'A server URL has no #fragment.');
  if (url.protocol === 'https:') return url.href;
  if (url.protocol !== 'http:') throw invalid('url', 'A server URL starts with https://.');
  if (!isPrivateHost(url.hostname)) throw invalid('url', 'http:// is only for a loopback or private address (an IP or localhost); use https://.');
  if (!allowInsecure) throw invalid('allowInsecure', 'http:// sends in the clear: tick "Allow http" to use it for this private address.');
  return url.href;
}

function checkHeaderName(name, field) {
  if (typeof name !== 'string' || !HEADER_NAME_PATTERN.test(name)) throw invalid(field, `${String(name).slice(0, 64)} is not a header name.`);
  const lower = name.toLowerCase();
  if (DENIED_HEADERS.has(lower) || lower.startsWith('mcp-')) throw invalid(field, `OAR does not send ${name} as an extra header.`);
  return name;
}

// A literal value or { secret: NAME }; `secretOnly` refuses a literal (an
// Authorization header). A literal is no secret: it is stored and shown as
// typed, and the worker post scrub does not take it out (it takes the values
// of named secrets). A credential belongs in a secret.
function valueOrSecret(entry, field, { maxLength, secretOnly = false }) {
  if (isMap(entry)) {
    const keys = Object.keys(entry);
    if (keys.length === 1 && keys[0] === 'secret') {
      if (!isSecretName(entry.secret)) throw invalid(field, 'A secret is named by its name in Settings → Secrets.');
      return { secret: entry.secret };
    }
    if (keys.length === 1 && keys[0] === 'value') entry = entry.value;
    else throw invalid(field, 'A value is text, or { secret: NAME }.');
  }
  if (secretOnly) throw invalid(field, 'This value is a credential: pick a secret for it.');
  if (typeof entry !== 'string' || entry.length > maxLength || /[\r\n\u0000]/.test(entry)) {
    throw invalid(field, `A value is one line of at most ${maxLength} characters.`);
  }
  return { value: entry };
}

function checkHeaders(headers, authHeader) {
  if (headers === undefined || headers === null) return null;
  if (!isMap(headers)) throw invalid('headers', 'headers is a map of header names to values.');
  const entries = Object.entries(headers);
  if (entries.length > MCP_SERVER_LIMITS.headers) throw invalid('headers', `At most ${MCP_SERVER_LIMITS.headers} extra headers.`);
  const seen = new Set(authHeader ? [authHeader.toLowerCase()] : []);
  const out = {};
  for (const [name, entry] of entries) {
    checkHeaderName(name, 'headers');
    if (seen.has(name.toLowerCase())) throw invalid('headers', `${name} is set twice.`);
    seen.add(name.toLowerCase());
    out[name] = valueOrSecret(entry, 'headers', { maxLength: MCP_SERVER_LIMITS.headerValueMax, secretOnly: name.toLowerCase() === 'authorization' });
  }
  return entries.length ? out : null;
}

function checkAuth(auth) {
  if (auth === undefined || auth === null) return null;
  if (!isMap(auth)) throw invalid('auth', 'auth is { header, scheme, secret }.');
  for (const key of Object.keys(auth)) if (!['header', 'scheme', 'secret'].includes(key)) throw invalid('auth', `auth has no ${key}.`);
  const header = checkHeaderName(auth.header ?? 'Authorization', 'auth');
  const scheme = auth.scheme ?? 'bearer';
  if (!MCP_AUTH_SCHEMES.includes(scheme)) throw invalid('auth', 'The scheme is bearer or raw.');
  if (!isSecretName(auth.secret)) throw invalid('auth', 'Pick the secret that holds the credential.');
  return { header, scheme, secret: auth.secret };
}

function checkEnv(env) {
  if (env === undefined || env === null) return null;
  if (!isMap(env)) throw invalid('env', 'env is a map of variable names to values.');
  const entries = Object.entries(env);
  if (entries.length > MCP_SERVER_LIMITS.env) throw invalid('env', `At most ${MCP_SERVER_LIMITS.env} variables.`);
  const out = {};
  for (const [name, entry] of entries) {
    if (!ENV_NAME_PATTERN.test(name)) throw invalid('env', `${name.slice(0, 64)} is not a variable name.`);
    out[name] = valueOrSecret(entry, 'env', { maxLength: MCP_SERVER_LIMITS.argMax });
  }
  return entries.length ? out : null;
}

function checkArgs(args) {
  if (args === undefined || args === null) return [];
  if (!Array.isArray(args) || args.length > MCP_SERVER_LIMITS.args) throw invalid('args', `args is a list of at most ${MCP_SERVER_LIMITS.args} texts.`);
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length > MCP_SERVER_LIMITS.argMax || arg.includes('\u0000')) throw invalid('args', `Each argument is a text of at most ${MCP_SERVER_LIMITS.argMax} characters.`);
  }
  return [...args];
}

/**
 * The server as stored, from what the owner sent: every rule checked, the
 * fields of the other transports dropped. `secretIsSet(name)` answers
 * whether a secret is set (by name; no value is read). Throws McpServerError.
 */
export function normalizeMcpServer(input, { secretIsSet = () => false } = {}) {
  if (!isMap(input)) throw invalid('body', 'Send the server as a JSON object.');
  for (const key of Object.keys(input)) if (!FIELDS.has(key)) throw invalid(key, `A server has no field ${key}.`);
  checkMcpServerName(input.name);
  const transport = input.transport;
  if (!MCP_TRANSPORTS.includes(transport)) throw invalid('transport', 'The transport is stdio, http or sse.');
  const server = {
    name: input.name,
    title: oneLine(input.title, 'title', MCP_SERVER_LIMITS.titleMax),
    transport,
    url: null,
    allowInsecure: false,
    command: null,
    args: [],
    cwdMode: 'session',
    cwd: null,
    env: null,
    auth: null,
    headers: null,
    package: null,
    enabled: flag(input.enabled, 'enabled'),
    pipelines: flag(input.pipelines, 'pipelines'),
    timeoutMs: integer(input.timeoutMs, 'timeoutMs', { min: MCP_SERVER_LIMITS.timeoutMin, max: MCP_SERVER_LIMITS.timeoutMax, fallback: MCP_SERVER_LIMITS.timeoutDefault }),
    maxResultBytes: integer(input.maxResultBytes, 'maxResultBytes', { min: MCP_SERVER_LIMITS.resultMin, max: MCP_SERVER_LIMITS.resultMax, fallback: MCP_SERVER_LIMITS.resultDefault }),
  };
  if (transport === 'stdio') {
    const args = checkArgs(input.args);
    if (input.package !== undefined && input.package !== null) {
      // A package's bin runs with this Node: no command of its own.
      if (input.command !== undefined && input.command !== null) throw invalid('command', 'A server runs a package or a command, not both.');
      try {
        server.package = checkMcpPackageSpec(input.package);
      } catch (error) {
        if (error instanceof McpPackageError) throw invalid('package', error.message);
        throw error;
      }
    } else {
      if (typeof input.command === 'string') checkRunner(input.command.trim(), args);
      server.command = absolutePath(input.command, 'command');
    }
    server.args = args;
    server.cwdMode = input.cwdMode ?? 'session';
    if (!MCP_CWD_MODES.includes(server.cwdMode)) throw invalid('cwdMode', 'The folder is the session\'s or a fixed one.');
    if (server.cwdMode === 'fixed') server.cwd = absolutePath(input.cwd, 'cwd');
    server.env = checkEnv(input.env);
  } else {
    if (input.package !== undefined && input.package !== null) throw invalid('package', 'Only a stdio server runs a package.');
    server.allowInsecure = flag(input.allowInsecure, 'allowInsecure');
    server.url = checkMcpServerUrl(input.url, server.allowInsecure);
    server.auth = checkAuth(input.auth);
    server.headers = checkHeaders(input.headers, server.auth?.header);
  }
  const missing = mcpServerSecretNames(server).filter((name) => !secretIsSet(name));
  if (missing.length) {
    throw new McpServerError(MCP_ERRORS.secretMissing, `Not set in Settings → Secrets: ${missing.join(', ')}.`, 400, { field: 'secret', missing });
  }
  return server;
}

// ─── The store ───────────────────────────────────────────────────────────────

const json = (value) => (value === null || value === undefined ? null : JSON.stringify(value));
function parse(text, fallback = null) {
  if (typeof text !== 'string' || !text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function fromRow(row) {
  return {
    name: row.name,
    title: row.title || null,
    transport: row.transport,
    url: row.url || null,
    allowInsecure: row.allow_insecure === 1,
    command: row.command || null,
    args: parse(row.args_json, []),
    cwdMode: row.cwd_mode || 'session',
    cwd: row.cwd || null,
    env: parse(row.env_json),
    auth: parse(row.auth_json),
    headers: parse(row.headers_json),
    enabled: row.enabled === 1,
    pipelines: row.pipelines === 1,
    timeoutMs: row.timeout_ms,
    maxResultBytes: row.max_result_bytes,
    package: parse(row.package_json),
    toolsSeen: parse(row.tools_seen_json),
    toolsAccepted: parse(row.tools_accepted_json),
    agentPlaced: row.agent_placed === 1,
    ownerAcceptedHash: row.owner_accepted_hash || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * What the routes answer: the server, the secret names it uses and which
 * are not set, and its tools: what was seen last against what the owner
 * accepted (pinning.mjs compareTools), and whether it waits for the owner
 * (mcp-server-owner-gate.mjs: { pending, hash, ownerSecrets }).
 */
function view(server, secretIsSet, db) {
  const secrets = mcpServerSecretNames(server);
  return {
    ...server,
    secrets,
    secretsMissing: secrets.filter((name) => !secretIsSet(name)),
    tools: compareTools(server.toolsSeen, server.toolsAccepted),
    ownerGate: mcpServerOwnerGate(db, server),
  };
}

// An edit of these points the server somewhere else: what was seen and
// accepted there no longer counts.
const WHERE_FIELDS = ['transport', 'url', 'command', 'args'];
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/**
 * @param {object} options
 * @param {object} options.db   better-sqlite3 database (migrations 0064 and 0082)
 * @param {Function} [options.now]
 */
export function createMcpServerRegistry({ db, now = () => new Date() } = {}) {
  let sql = null;

  function statements() {
    if (sql) return sql;
    if (!db || !hasMcpServers(db)) {
      throw new McpServerError(MCP_ERRORS.unavailable, 'MCP servers are not available on this relay (migration 0082 did not run).', 503);
    }
    const secretsTable = hasRelaySecrets(db);
    const gateTable = hasMcpServerOwnerGate(db);
    sql = {
      list: db.prepare(`SELECT * FROM ${MCP_SERVERS_TABLE} ORDER BY name`),
      one: db.prepare(`SELECT * FROM ${MCP_SERVERS_TABLE} WHERE name = ?`),
      count: db.prepare(`SELECT COUNT(*) AS n FROM ${MCP_SERVERS_TABLE}`),
      insert: db.prepare(`INSERT INTO ${MCP_SERVERS_TABLE}
        (name, title, transport, url, allow_insecure, command, args_json, cwd_mode, cwd, env_json, auth_json, headers_json,
         enabled, pipelines, timeout_ms, max_result_bytes, package_json, created_at, updated_at)
        VALUES (@name, @title, @transport, @url, @allow_insecure, @command, @args_json, @cwd_mode, @cwd, @env_json, @auth_json, @headers_json,
         @enabled, @pipelines, @timeout_ms, @max_result_bytes, @package_json, @at, @at)`),
      update: db.prepare(`UPDATE ${MCP_SERVERS_TABLE} SET
        title = @title, transport = @transport, url = @url, allow_insecure = @allow_insecure, command = @command, args_json = @args_json,
        cwd_mode = @cwd_mode, cwd = @cwd, env_json = @env_json, auth_json = @auth_json, headers_json = @headers_json,
        enabled = @enabled, pipelines = @pipelines, timeout_ms = @timeout_ms, max_result_bytes = @max_result_bytes,
        package_json = @package_json, updated_at = @at
        WHERE name = @name`),
      // A package installed again runs from a new folder: updated_at ends the sessions.
      packageInstalled: db.prepare(`UPDATE ${MCP_SERVERS_TABLE} SET package_json = ?, updated_at = ? WHERE name = ?`),
      // Confirmed or noted: it runs as before.
      packageNoted: db.prepare(`UPDATE ${MCP_SERVERS_TABLE} SET package_json = ? WHERE name = ?`),
      remove: db.prepare(`DELETE FROM ${MCP_SERVERS_TABLE} WHERE name = ?`),
      // The tool columns change without updated_at: the gateway's upstream sessions stay.
      accept: db.prepare(`UPDATE ${MCP_SERVERS_TABLE} SET tools_accepted_json = tools_seen_json WHERE name = ?`),
      forgetTools: db.prepare(`UPDATE ${MCP_SERVERS_TABLE} SET tools_seen_json = NULL, tools_accepted_json = NULL WHERE name = ?`),
      // By name only: whether it is set. The value column is never read here.
      secretSet: secretsTable ? db.prepare(`SELECT 1 AS set_ FROM ${RELAY_SECRETS_TABLE} WHERE name = ?`) : null,
      // The owner gate (migration 0092); null without its columns.
      place: gateTable ? db.prepare(`UPDATE ${MCP_SERVERS_TABLE} SET agent_placed = 1, owner_accepted_hash = ? WHERE name = ?`) : null,
      acceptOwner: gateTable ? db.prepare(`UPDATE ${MCP_SERVERS_TABLE} SET owner_accepted_hash = ? WHERE name = ?`) : null,
    };
    return sql;
  }

  const secretIsSet = (name) => !!(isSecretName(name) && statements().secretSet?.get(name));

  const params = (server, at) => ({
    name: server.name,
    title: server.title,
    transport: server.transport,
    url: server.url,
    allow_insecure: server.allowInsecure ? 1 : 0,
    command: server.command,
    args_json: server.transport === 'stdio' ? json(server.args) : null,
    cwd_mode: server.cwdMode,
    cwd: server.cwd,
    env_json: json(server.env),
    auth_json: json(server.auth),
    headers_json: json(server.headers),
    enabled: server.enabled ? 1 : 0,
    pipelines: server.pipelines ? 1 : 0,
    timeout_ms: server.timeoutMs,
    max_result_bytes: server.maxResultBytes,
    package_json: json(server.package),
    at,
  });

  // The package as stored after an edit: the record kept while it is the
  // same package, a new unchecked one (not installed) when it is another.
  const packageRecord = (server, before = null) => {
    if (!server.package) return null;
    if (samePackage(before?.package, server.package)) return before.package;
    return { ...server.package, state: MCP_PACKAGE_STATES.unchecked, integrity: null, installedAt: null };
  };

  const notConfirmed = () => new McpServerError(MCP_ERRORS.packageNotConfirmed, 'Install the package and confirm it before you switch the server on.', 409, { field: 'enabled' });

  function packageOf(name) {
    const server = existing(name);
    if (!server.package) throw invalid('package', `MCP server ${name} runs no package.`);
    return server;
  }

  const notAccepted = () => new McpServerError(MCP_ERRORS.toolsNotAccepted, 'Test the server and accept its tools before you switch it on.', 409, { field: 'enabled' });

  /** The owner accepts the tools seen last; `digest` is the set they looked at (view().tools.digest). */
  function acceptTools(server, digest) {
    if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest)) throw invalid('toolsHash', 'Send the toolsHash of the tool set you accept.');
    const seen = compareTools(server.toolsSeen, server.toolsAccepted);
    if (!seen.digest) throw new McpServerError(MCP_ERRORS.toolsNotSeen, 'Test the server first: no tool list was seen yet.', 409, { field: 'toolsHash' });
    if (seen.digest !== digest) {
      throw new McpServerError(MCP_ERRORS.toolsChanged, 'The server\'s tools changed since you looked; look at them again.', 409, { field: 'toolsHash', toolsHash: seen.digest });
    }
    statements().accept.run(server.name);
  }

  const gateOf = (server) => mcpServerOwnerGate(db, server);

  // An agent's write needs the gate: without it an agent could point a server at an owner secret unseen.
  function needGate() {
    if (!statements().place) throw new McpServerError(MCP_ERRORS.unavailable, 'Agents cannot change MCP servers on this relay (migration 0092 did not run). Nothing was changed.', 503);
  }

  // The gate of a server that waits for the owner, checked against the hash they looked at.
  function pendingAsSeen(server, hash) {
    const gate = gateOf(server);
    if (!gate.pending) throw new McpServerError(MCP_ERRORS.notPending, `MCP server ${server.name} does not wait for you.`, 409);
    if (hash !== gate.hash) throw new McpServerError(MCP_ERRORS.ownerChanged, `MCP server ${server.name} changed since you looked; look at it again.`, 409, { field: 'ownerHash', ownerHash: gate.hash });
    return gate;
  }

  function existing(name) {
    const row = isMcpServerName(name) ? statements().one.get(name) : null;
    if (!row) throw new McpServerError(MCP_ERRORS.notFound, `No MCP server ${String(name).slice(0, 24)} on this relay.`, 404);
    return fromRow(row);
  }

  return {
    list() {
      return statements().list.all().map((row) => view(fromRow(row), secretIsSet, db));
    },

    get(name) {
      return view(existing(name), secretIsSet, db);
    },

    /** The person accepts the tools seen last, as they saw them (`digest`: view().tools.digest). */
    acceptTools(name, digest) {
      acceptTools(existing(name), digest);
      return view(existing(name), secretIsSet, db);
    },

    /**
     * A new server; it starts disabled (it is enabled once its tools are
     * accepted). `agent`: an agent adds it, so it waits for the owner while
     * it names an owner secret.
     */
    create(input, { agent = false } = {}) {
      const sqlNow = statements();
      if (agent) needGate();
      const server = normalizeMcpServer(input, { secretIsSet });
      if (server.enabled) throw server.package ? notConfirmed() : notAccepted();
      server.package = packageRecord(server);
      db.transaction(() => {
        if (sqlNow.one.get(server.name)) {
          throw new McpServerError(MCP_ERRORS.exists, `An MCP server ${server.name} exists already. A name never changes: edit that one, or pick another name.`, 409, { field: 'name' });
        }
        if (sqlNow.count.get().n >= MCP_SERVER_LIMITS.count) {
          throw new McpServerError(MCP_ERRORS.limit, `A relay keeps at most ${MCP_SERVER_LIMITS.count} MCP servers.`, 409);
        }
        sqlNow.insert.run(params(server, now().toISOString()));
        if (agent) sqlNow.place.run(null, server.name);
      })();
      return this.get(server.name);
    },

    /**
     * Changes the fields `patch` names; the rest stay. The name never
     * changes (a rename is a new server). The whole result is checked again.
     * `agent`: an agent's edit; one that changes where the server is, its
     * env or headers, or which owner secrets it names places it (it waits for the owner until
     * they accept that). An owner's edit of a server that does not wait
     * keeps it accepted as it is now.
     */
    update(name, patch, { agent = false } = {}) {
      if (!isMap(patch)) throw invalid('body', 'Send the changes as a JSON object.');
      if (agent) needGate();
      const before = existing(name);
      if (Object.hasOwn(patch, 'name') && patch.name !== before.name) {
        throw invalid('name', 'A server name never changes: add a new server under the new name.');
      }
      const merged = {};
      for (const key of FIELDS) if (before[key] !== undefined) merged[key] = before[key];
      Object.assign(merged, patch, { name: before.name });
      // A secret it named before and that went missing (a hand edit of the
      // database) does not block an edit, so it can still be switched off
      // or pointed at another secret; a newly named one must be set.
      const named = new Set(mcpServerSecretNames(before));
      const server = normalizeMcpServer(merged, { secretIsSet: (secret) => named.has(secret) || secretIsSet(secret) });
      const packageMoved = server.package ? !samePackage(before.package, server.package) : !!before.package;
      const moved = packageMoved || WHERE_FIELDS.some((key) => JSON.stringify(server[key] ?? null) !== JSON.stringify(before[key] ?? null));
      server.package = packageRecord(server, before);
      if (server.enabled && server.package && server.package.state !== MCP_PACKAGE_STATES.confirmed) throw notConfirmed();
      // Switching on needs an accepted set; an edit of a server that stays on
      // and stays where it is does not (a server from before tool pinning can
      // still be renamed or given another secret). Its calls stay refused
      // until the owner accepts its tools (acceptedToolNames: none).
      if (server.enabled && (moved || (!before.enabled && !storedFingerprints(before.toolsAccepted)))) throw notAccepted();
      db.transaction(() => {
        const sqlNow = statements();
        const gateBefore = sqlNow.place ? gateOf(before) : null;
        sqlNow.update.run(params(server, now().toISOString()));
        if (moved) sqlNow.forgetTools.run(server.name);
        if (!gateBefore) return;
        const gateAfter = gateOf(existing(server.name));
        if (gateAfter.hash === gateBefore.hash) return;
        if (agent && !before.agentPlaced) sqlNow.place.run(gateBefore.hash, server.name);
        else if (!agent && before.agentPlaced && !gateBefore.pending) sqlNow.acceptOwner.run(gateAfter.hash, server.name);
      })();
      return this.get(server.name);
    },

    /**
     * What the package store installed for this server's package
     * (mcp-package-store.mjs install()): kept unchecked, to be confirmed.
     */
    recordPackageInstall(name, record) {
      const server = packageOf(name);
      if (!samePackage(server.package, record) || typeof record.integrity !== 'string') {
        throw new McpServerError(MCP_ERRORS.packageChanged, 'The server names another package now; install that one.', 409, { field: 'package' });
      }
      const kept = { ...record, state: MCP_PACKAGE_STATES.unchecked, checkNote: null };
      statements().packageInstalled.run(json(kept), now().toISOString(), server.name);
      return this.get(server.name);
    },

    /** The person confirms the package as they saw it (`integrity`: package.integrity). */
    confirmPackage(name, integrity) {
      const server = packageOf(name);
      if (!server.package.installedAt || !server.package.integrity) {
        throw new McpServerError(MCP_ERRORS.packageNotInstalled, 'Install the package first.', 409, { field: 'package' });
      }
      if (typeof integrity !== 'string' || integrity !== server.package.integrity) {
        throw new McpServerError(MCP_ERRORS.packageChanged, 'The package changed since you looked; look at it again.', 409, { field: 'integrity', integrity: server.package.integrity });
      }
      statements().packageNoted.run(json({ ...server.package, state: MCP_PACKAGE_STATES.confirmed }), server.name);
      return this.get(server.name);
    },

    /** The person's note on how the package was checked, as text; null clears it. */
    notePackageCheck(name, note) {
      const server = packageOf(name);
      if (note !== null && (typeof note !== 'string' || note.length > MCP_PACKAGE_NOTE_MAX)) {
        throw invalid('checkNote', `A note is a text of at most ${MCP_PACKAGE_NOTE_MAX} characters.`);
      }
      statements().packageNoted.run(json({ ...server.package, checkNote: note && note.trim() ? note.trim() : null }), server.name);
      return this.get(server.name);
    },

    /**
     * The owner accepts a server that waits for them, as they saw it
     * (`hash`: view().ownerGate.hash): it connects from now on.
     */
    acceptOwner(name, hash) {
      const server = existing(name);
      const gate = pendingAsSeen(server, hash);
      statements().acceptOwner.run(gate.hash, server.name);
      return this.get(server.name);
    },

    /**
     * The owner refuses it, as they saw it: the server is switched off and
     * no longer names their secrets (its other fields stay).
     */
    rejectOwner(name, hash) {
      const server = existing(name);
      const { ownerSecrets } = pendingAsSeen(server, hash);
      const theirs = new Set(ownerSecrets);
      const keep = (map) => {
        if (!isMap(map)) return null;
        const out = Object.fromEntries(Object.entries(map).filter(([, entry]) => !(isMap(entry) && theirs.has(entry.secret))));
        return Object.keys(out).length ? out : null;
      };
      const patch = { enabled: false };
      if (server.transport === 'stdio') patch.env = keep(server.env);
      else {
        patch.headers = keep(server.headers);
        if (server.auth && theirs.has(server.auth.secret)) patch.auth = null;
      }
      return this.update(server.name, patch);
    },

    remove(name) {
      existing(name);
      statements().remove.run(name);
      return true;
    },
  };
}

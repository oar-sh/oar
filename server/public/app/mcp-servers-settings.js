// Settings → MCP servers: the relay's registry of third-party MCP servers
// (mcp-server-registry.mjs on the relay). The list shows each server's
// name, title, transport, an on switch and a health dot; the form adds or
// edits one.
//
// Tools are pinned: Test starts the server, lists its tools and keeps their
// fingerprints. A set that is new or changed since the last Accept shows in
// the accept panel: each tool's name, title, description, parameters and
// hints, what changed, and under "Full schema" the exact schema text the hash
// covers. Accept accepts only the set the panel shows. A tool not accepted
// stays hidden from every session, and a server can be switched on only once
// its tools are accepted. What the server sends is shown as plain text only.
//
// A local (stdio) server runs a command given by its absolute path, or an
// npm package at an exact version that the relay installs with its install
// scripts off. A package is tested, started or switched on only once the
// owner confirmed it, having seen its integrity, publisher, repository and
// the scripts skipped; a refused Test shows its code.
//
// A server names its credentials by secret name (Settings → Security →
// Secrets); this page never holds a value. A server starts off; once it is
// on, sessions reach its accepted tools through the relay's MCP gateway.
//
// Every route is the person's; agents and paired relays are refused by the
// relay.

import { IS_SHARED_VIEW, showTransientRelayNotice } from './store.js';
import { apiFetchOrThrow, errorText } from './api-client.js';
import { SETTINGS_TAB_SHOWN_EVENT, selectSettingsTab } from './settings-tabs.js';
import { sourceFormats, t, tp } from './i18n-core.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ('{a}、{b}'); the English stays RC3's ', ', '; ' and ': '.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');
const sepClauses = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.clauses', '{a}; {b}', { a, b })) : '');
const sepLabel = (label, value) => t('common.sep.label', '{label}: {value}', { label, value });

export const MCP_SERVER_NAME_PATTERN = /^[a-z][a-z0-9_-]{1,23}$/;
export const MCP_RESERVED_NAMES = Object.freeze(['relay', 'oar', 'oar_step', 'step', 'custom-user-tools', 'mcp', 'builtin']);
export const MCP_TIMEOUT_DEFAULT_S = 120;
export const MCP_RESULT_DEFAULT_KIB = 256;

const ROOT_ID = 'mcp-servers-settings-root';

let servers = [];
let secretNames = [];
let loaded = false;
let loadError = '';
let editing = null; // null: no form; '': a new server; else the name being edited
let formStatus = { state: '', text: '' };
const busy = new Set();
const tested = new Map(); // name → the last Test answer ({ ok, tools, hidden, error, … })
const opened = new Set(); // names whose tools panel is open
const refusals = new Map(); // name → why the relay refused switching it on or accepting its tools
let agentAccess = null; // { manage, stdio }: the owner's switches for agents, null until loaded (or an older relay)

const toText = (value) => String(value ?? '').trim();

// ─── Pure helpers (unit-tested) ──────────────────────────────────────────────

/** The form's fields for a server (or a new one). */
export function mcpServerFormFields(server = null) {
  const auth = server?.auth || null;
  const rows = (map) => Object.entries(map || {}).map(([key, entry]) => (entry && typeof entry === 'object' && 'secret' in entry
    ? { key, kind: 'secret', value: entry.secret }
    : { key, kind: 'literal', value: String(entry?.value ?? '') }));
  return {
    name: server?.name || '',
    title: server?.title || '',
    transport: server?.transport || 'http',
    url: server?.url || '',
    allowInsecure: !!server?.allowInsecure,
    authSecret: auth?.secret || '',
    authHeader: auth?.header || 'Authorization',
    authScheme: auth?.scheme || 'bearer',
    headers: rows(server?.headers),
    runs: server?.package ? 'package' : 'command',
    command: server?.command || '',
    packageName: server?.package?.name || '',
    packageVersion: server?.package?.version || '',
    args: Array.isArray(server?.args) ? server.args.join('\n') : '',
    cwdMode: server?.cwdMode || 'session',
    cwd: server?.cwd || '',
    env: rows(server?.env),
    pipelines: !!server?.pipelines,
    timeoutS: server?.timeoutMs ? Math.round(server.timeoutMs / 1000) : MCP_TIMEOUT_DEFAULT_S,
    resultKiB: server?.maxResultBytes ? Math.round(server.maxResultBytes / 1024) : MCP_RESULT_DEFAULT_KIB,
  };
}

/** '' when the form can be sent, else why not (the relay checks the rest). */
export function mcpServerFormProblem(fields, { isNew = true } = {}) {
  const name = toText(fields?.name);
  if (isNew) {
    if (!name) return t('general.mcp.form.enterName', 'Enter a name.');
    if (!MCP_SERVER_NAME_PATTERN.test(name)) return t('general.mcp.form.namePattern', 'A name is a small letter, then 1 to 23 small letters, digits, _ or -.');
    if (name.includes('__') || name.endsWith('_')) return t('general.mcp.form.nameUnderscores', 'A name has no __ and does not end in _.');
    if (MCP_RESERVED_NAMES.includes(name)) return t('general.mcp.form.nameReserved', '{name} is a name OAR uses itself; pick another.', { name });
  }
  if (fields.transport === 'stdio' && fields.runs === 'package') {
    if (!toText(fields.packageName)) return t('general.mcp.form.enterPackage', 'Enter the npm package\'s name.');
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(toText(fields.packageVersion))) return t('general.mcp.form.enterVersion', 'Enter an exact version, e.g. 1.2.3.');
  } else if (fields.transport === 'stdio') {
    if (!toText(fields.command)) return t('general.mcp.form.enterCommand', 'Enter the command, as an absolute path.');
  } else if (!toText(fields.url)) {
    return t('general.mcp.form.enterUrl', 'Enter the server\'s URL.');
  }
  for (const row of [...(fields.headers || []), ...(fields.env || [])]) {
    if (toText(row.key) && row.kind === 'secret' && !toText(row.value)) return t('general.mcp.form.pickSecret', 'Pick a secret for {key}.', { key: toText(row.key) });
  }
  return '';
}

function mapOf(rows) {
  const out = {};
  for (const row of rows || []) {
    const key = toText(row.key);
    if (!key) continue;
    out[key] = row.kind === 'secret' ? { secret: toText(row.value) } : { value: String(row.value ?? '') };
  }
  return Object.keys(out).length ? out : null;
}

/** The body POST or PATCH sends: secret names only, never a value. */
export function mcpServerBody(fields, { isNew = true } = {}) {
  const body = {
    title: toText(fields.title) || null,
    transport: fields.transport,
    pipelines: !!fields.pipelines,
    timeoutMs: Math.round(Number(fields.timeoutS || MCP_TIMEOUT_DEFAULT_S) * 1000),
    maxResultBytes: Math.round(Number(fields.resultKiB || MCP_RESULT_DEFAULT_KIB) * 1024),
  };
  if (isNew) body.name = toText(fields.name);
  if (fields.transport === 'stdio') {
    const isPackage = fields.runs === 'package';
    body.command = isPackage ? null : toText(fields.command);
    body.package = isPackage ? { source: 'npm', name: toText(fields.packageName), version: toText(fields.packageVersion) } : null;
    body.args = String(fields.args || '').split('\n').map((arg) => arg.trim()).filter(Boolean);
    body.cwdMode = fields.cwdMode === 'fixed' ? 'fixed' : 'session';
    if (body.cwdMode === 'fixed') body.cwd = toText(fields.cwd);
    body.env = mapOf(fields.env);
  } else {
    body.url = toText(fields.url);
    body.allowInsecure = !!fields.allowInsecure;
    body.auth = toText(fields.authSecret)
      ? { header: toText(fields.authHeader) || 'Authorization', scheme: fields.authScheme === 'raw' ? 'raw' : 'bearer', secret: toText(fields.authSecret) }
      : null;
    body.headers = mapOf(fields.headers);
  }
  return body;
}

/** The health dot: a secret missing, tools to accept, the gateway's last answer, else on or off. */
export function mcpServerHealth(server) {
  if (Array.isArray(server?.secretsMissing) && server.secretsMissing.length) {
    return { state: 'secret_missing', label: t('general.mcp.health.secretMissing', 'Secret missing: {names}', { names: sepList(server.secretsMissing) }) };
  }
  if (server?.package && server.package.state !== 'confirmed') {
    return { state: 'package_unchecked', label: server.package.installedAt ? t('general.mcp.health.packageNotConfirmed', 'Package not confirmed yet') : t('general.mcp.health.packageNotInstalled', 'Package not installed yet') };
  }
  const tools = server?.tools?.state;
  if (tools === 'changed') return { state: 'tools_changed', label: t('general.mcp.health.toolsChanged', 'Tools changed: accept them again') };
  if (tools === 'not_accepted') return { state: 'tools_changed', label: t('general.mcp.health.toolsNotAccepted', 'Tools not accepted yet') };
  // On, with no tools seen or accepted (a server from before tool pinning): no tool reaches a session yet.
  if (server?.enabled && server?.tools && tools !== 'accepted') return { state: 'tools_changed', label: t('general.mcp.health.toolsNotSeen', 'Tools not seen yet: Test and accept them') };
  const gateway = toText(server?.health?.state);
  if (server?.enabled && gateway && !['ok', 'unknown'].includes(gateway)) {
    // The gateway's state word and the server's own error stay as they came.
    const state = gateway.replace(/_/g, ' ');
    return {
      state: 'down',
      label: server.health.lastError
        ? t('general.mcp.health.lastCallError', 'Last call: {state} ({error})', { state, error: toText(server.health.lastError).slice(0, 120) })
        : t('general.mcp.health.lastCall', 'Last call: {state}', { state }),
    };
  }
  return { state: server?.enabled ? 'on' : 'off', label: server?.enabled ? t('common.choice.on', 'On') : t('common.choice.off', 'Off') };
}

/** One line on the server's tools against what was accepted. */
export function mcpToolsSummary(server) {
  const tools = server?.tools || {};
  const count = (list) => (Array.isArray(list) ? list.length : 0);
  switch (tools.state) {
    case 'not_accepted':
      return tp('general.mcp.tools.toAccept', {
        one: '{count} tool to accept: press Accept tools before you switch it on.',
        other: '{count} tools to accept: press Accept tools before you switch it on.',
      }, { count: count(tools.added) });
    case 'changed': {
      const parts = [];
      if (count(tools.added)) parts.push(t('general.mcp.tools.newNames', 'new: {names}', { names: sepList(tools.added) }));
      if (count(tools.changed)) parts.push(t('general.mcp.tools.changedNames', 'changed: {names}', { names: sepList(tools.changed.map((entry) => entry.name)) }));
      if (count(tools.removed)) parts.push(t('general.mcp.tools.goneNames', 'gone: {names}', { names: sepList(tools.removed) }));
      return t('general.mcp.tools.changedSince', 'Tools changed since you accepted them ({parts}). New and changed tools stay hidden until you accept them.', { parts: sepClauses(parts) });
    }
    case 'accepted':
      return t('general.mcp.tools.accepted', 'Tools accepted as the server lists them.');
    default:
      return t('general.mcp.tools.notSeen', 'Tools not seen yet: press Test.');
  }
}

/**
 * The tools panel's rows: each tool of the set the server's digest stands
 * for (toolsSeen; Accept sends that digest), with its mark (new, changed,
 * accepted), title, description, parameters and hints. Never a Test's own
 * list: what the owner reads is what the accept accepts.
 */
export function mcpToolRows(server) {
  const pinning = server?.tools || {};
  if (!pinning.digest) return [];
  const added = new Set(Array.isArray(pinning.added) ? pinning.added : []);
  const changed = new Map((Array.isArray(pinning.changed) ? pinning.changed : []).map((entry) => [entry.name, entry]));
  const listed = Array.isArray(server?.toolsSeen) ? server.toolsSeen : [];
  return listed.map((tool) => {
    const name = toText(tool?.name);
    const change = changed.get(name) || null;
    const mark = added.has(name) ? 'new' : change ? 'changed' : 'accepted';
    return {
      name,
      title: asText(tool?.title ?? ''),
      description: asText(tool?.description ?? ''),
      params: Array.isArray(tool?.params) ? tool.params : null,
      hints: tool?.hints && typeof tool.hints === 'object' ? tool.hints : null,
      // The whole input schema and hints, as the digest covers them (absent: a set from before OAR kept it).
      fullSchema: tool && typeof tool === 'object' && 'fullSchema' in tool ? tool.fullSchema : undefined,
      mark,
      change,
    };
  });
}

// Mirrors MCP_SCHEMA_DEPTH in server/services/mcp-gateway/pinning.mjs (the
// browser cannot import it). The gateway hides a tool whose input schema
// nests deeper ("schema too deep"), so every level below is shown: the full
// schema is { inputSchema, annotations }, one level more, and its strings
// and numbers one more again.
export const MCP_SCHEMA_DEPTH = 32;

const sortKeys = (value, depth = 0) => {
  if (depth > MCP_SCHEMA_DEPTH + 1) return null;
  if (Array.isArray(value)) return value.map((item) => sortKeys(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => [key, sortKeys(value[key], depth + 1)]));
  }
  return value === undefined ? null : value;
};

// The tool's own texts as the gateway hashed and passes them: not trimmed.
const asText = (value) => (typeof value === 'string' ? value : String(value ?? ''));

/** A tool's full schema as the panel shows it: the JSON the digest covers, keys sorted, indented. */
export function mcpFullSchemaText(fullSchema) {
  if (fullSchema === undefined) return t('general.mcp.schema.notRecordedTest', 'Not recorded: accepted before OAR kept the whole schema. Test the server to see it.');
  return JSON.stringify(sortKeys(fullSchema), null, 2);
}

const paramLine = (param) => {
  const head = `${asText(param?.name ?? '')}${param?.type ? ` (${asText(param.type)})` : ''}${param?.required ? t('general.mcp.schema.required', ', required') : ''}`;
  const [title, description] = [asText(param?.title ?? ''), asText(param?.description ?? '')];
  const text = title && description ? sepLabel(title, description) : title || description;
  return text ? sepLabel(head, text) : head;
};
const hintsLine = (hints) => (hints && typeof hints === 'object' && Object.keys(hints).length
  ? Object.entries(hints).map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join(', ')
  : t('general.mcp.schema.noHints', 'none'));

/** The lines that say how a changed tool's input schema or hints changed. */
export function mcpSchemaChangeLines(change) {
  if (!change?.schema) return [];
  const params = change.params || null;
  const lines = [];
  if (!params || params.unknownBefore) lines.push(t('general.mcp.schema.changedUnknownBefore', 'Its input schema changed. The parameters before were not recorded; all of them now:'));
  if (params) {
    for (const entry of params.added || []) {
      lines.push(params.unknownBefore
        ? t('general.mcp.schema.param', 'Parameter {param}', { param: paramLine(entry) })
        : t('general.mcp.schema.newParam', 'New parameter {param}', { param: paramLine(entry) }));
    }
    for (const entry of params.changed || []) lines.push(t('general.mcp.schema.changedParam', 'Changed parameter {param} (before: {before})', { param: paramLine(entry.now), before: paramLine(entry.before) }));
    for (const name of params.removed || []) lines.push(t('general.mcp.schema.removedParam', 'Removed parameter {name}', { name: toText(name) }));
  }
  const before = hintsLine(change.hints?.before);
  const now = hintsLine(change.hints?.now);
  if (before !== now) lines.push(t('general.mcp.schema.hintsNow', 'Hints now: {now} (before: {before})', { now, before }));
  if (!lines.length) lines.push(t('general.mcp.schema.changedOutside', 'Its input schema changed outside the parameter texts (for example allowed values or defaults): see Full schema.'));
  return lines;
}

/** The package card's lines: what the owner confirms. */
export function mcpPackageFacts(pkg) {
  if (!pkg) return [];
  const facts = [t('general.mcp.package.fromNpm', '{package} from npm', { package: `${toText(pkg.name)}@${toText(pkg.version)}` })];
  if (!pkg.installedAt) return [...facts, t('general.mcp.package.notInstalled', 'Not installed yet: press Install.')];
  const unknown = t('general.mcp.package.unknown', 'unknown');
  facts.push(t('general.mcp.package.integrity', 'Integrity: {value}', { value: toText(pkg.integrity) || unknown }));
  facts.push(t('general.mcp.package.publisher', 'Publisher: {value}', { value: toText(pkg.publisher) || unknown }));
  const scripts = Array.isArray(pkg.skippedScripts) ? pkg.skippedScripts : [];
  facts.push(scripts.length
    ? t('general.mcp.package.scriptsSkipped', 'Install scripts skipped: {scripts}', { scripts: sepList(scripts.map((entry) => `${toText(entry?.name)}${entry?.command ? ` (${toText(entry.command)})` : ''}`)) })
    : t('general.mcp.package.noScripts', 'It has no install scripts.'));
  // The relay's check note stays as the relay wrote it.
  if (pkg.checkNote) facts.push(t('general.mcp.package.checked', 'Checked: {note}', { note: toText(pkg.checkNote) }));
  facts.push(pkg.state === 'confirmed' ? t('general.mcp.package.confirmed', 'Confirmed.') : t('general.mcp.package.notConfirmed', 'Not confirmed: look at it, then press Confirm package.'));
  return facts;
}

/** "http · mcp.example.com" / "stdio · /usr/local/bin/server" / "stdio · npm example-mcp@1.2.3". */
export function describeMcpServer(server) {
  if (server?.transport === 'stdio' && server.package) return `stdio · npm ${toText(server.package.name)}@${toText(server.package.version)}`;
  if (server?.transport === 'stdio') return `stdio · ${toText(server.command)}`;
  let host = toText(server?.url);
  try { host = new URL(host).host; } catch {}
  return `${toText(server?.transport) || 'http'} · ${host}`;
}

// ─── Rendering ───────────────────────────────────────────────────────────────

function node(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'dataset') Object.assign(element.dataset, value);
    else if (key === 'on') for (const [event, fn] of Object.entries(value)) element.addEventListener(event, fn);
    else if (key in element) element[key] = value;
    else element.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined) element.append(child);
  return element;
}

function buildRow(server) {
  const name = toText(server.name);
  const health = mcpServerHealth(server);
  const dot = node('span', { className: 'mcp-server-health', role: 'img', title: health.label, 'aria-label': health.label, dataset: { state: health.state } });
  const info = node('div', { className: 'security-session-info' },
    node('div', { className: 'security-session-name' }, dot, ' ', name, server.title ? ` · ${server.title}` : ''),
    node('div', { className: 'settings-help security-session-meta' }, describeMcpServer(server), server.pipelines ? ` · ${t('general.mcp.row.pipelines', 'pipelines may use it')}` : ''),
    // Kept until the next try: e.g. accept the tools first, or switch it off before pointing it elsewhere.
    refusals.has(name) ? node('div', { className: 'settings-help mcp-server-refusal', role: 'status', dataset: { state: 'error' }, textContent: refusals.get(name) }) : null,
    buildOwnerGate(server));
  const toggle = node('input', {
    type: 'checkbox',
    className: 'mcp-server-enabled',
    checked: !!server.enabled,
    disabled: busy.has(`enable:${name}`),
    'aria-label': t('general.mcp.row.onLabel', '{name} on', { name }),
    on: { change: (event) => void setMcpServerEnabled(name, event.target.checked) },
  });
  const edit = node('button', { type: 'button', className: 'summary-btn mcp-server-edit-btn', textContent: t('common.action.edit', 'Edit'), on: { click: () => openForm(name) } });
  const testButton = node('button', {
    type: 'button',
    className: 'summary-btn mcp-server-test-btn',
    textContent: busy.has(`test:${name}`) ? t('general.mcp.row.testing', 'Testing…') : t('general.mcp.row.test', 'Test'),
    disabled: busy.has(`test:${name}`) || server?.ownerGate?.pending === true,
    on: { click: () => void testMcpServer(name) },
  });
  const remove = node('button', {
    type: 'button',
    className: 'summary-btn mcp-server-delete-btn',
    textContent: busy.has(`delete:${name}`) ? t('general.mcp.row.deleting', 'Deleting…') : t('common.action.delete', 'Delete'),
    disabled: busy.has(`delete:${name}`),
    on: { click: () => void deleteMcpServer(name) },
  });
  const row = node('div', { className: 'push-device-row settings-row security-session-row mcp-server-row', dataset: { mcpServer: name } },
    info, node('label', { className: 'mcp-server-enabled-label' }, toggle, ' ', t('common.choice.on', 'On')), testButton, edit, remove);
  const needsLook = ['changed', 'not_accepted'].includes(server?.tools?.state) || (!!server?.package && server.package.state !== 'confirmed')
    || (!!server?.enabled && !!server?.tools && server.tools.state !== 'accepted');
  if (!opened.has(name) && !needsLook) return row;
  return node('div', { className: 'mcp-server-entry', dataset: { mcpServerEntry: name } }, row, buildToolsPanel(server));
}

function buildPackageCard(server) {
  const name = toText(server.name);
  const pkg = server.package;
  const repo = /^https:\/\//.test(toText(pkg.repository))
    ? node('a', { className: 'mcp-package-repo', href: toText(pkg.repository), target: '_blank', rel: 'noopener noreferrer', textContent: toText(pkg.repository) })
    : null;
  const install = node('button', {
    type: 'button',
    className: 'summary-btn mcp-package-install-btn',
    textContent: busy.has(`install:${name}`) ? t('general.mcp.package.installing', 'Installing…')
      : pkg.installedAt ? t('general.mcp.package.installAgain', 'Install again') : t('common.action.install', 'Install'),
    disabled: busy.has(`install:${name}`),
    on: { click: () => void installMcpPackage(name) },
  });
  const confirm = pkg.installedAt && pkg.state !== 'confirmed'
    ? node('button', {
      type: 'button',
      className: 'summary-btn mcp-package-confirm-btn',
      textContent: busy.has(`confirm:${name}`) ? t('general.mcp.package.confirming', 'Confirming…') : t('general.mcp.package.confirm', 'Confirm package'),
      disabled: busy.has(`confirm:${name}`),
      on: { click: () => void confirmMcpPackage(name) },
    })
    : null;
  return node('div', { className: 'settings-gap mcp-package-card', dataset: { mcpPackage: name, state: toText(pkg.state) } },
    mcpPackageFacts(pkg).map((line) => node('div', { className: 'settings-help mcp-package-fact', textContent: line })),
    repo ? node('div', { className: 'settings-help' }, `${t('general.mcp.package.repository', 'Repository:')} `, repo) : null,
    node('div', { className: 'security-actions' }, install, confirm));
}

// A server an agent pointed at the owner's secrets: what it would send where, Accept and Reject.
function buildOwnerGate(server) {
  if (server?.ownerGate?.pending !== true) return null;
  const name = toText(server.name);
  const secrets = sepList((Array.isArray(server.ownerGate.ownerSecrets) ? server.ownerGate.ownerSecrets : []).map(toText));
  const button = (decision, label) => node('button', {
    type: 'button',
    className: `summary-btn mcp-server-owner-${decision}`,
    textContent: label,
    disabled: busy.has(`owner:${name}`),
    on: { click: () => void decideMcpServerOwner(name, decision) },
  });
  return node('div', { className: 'settings-help mcp-server-owner-gate', role: 'status', dataset: { state: 'pending' } },
    node('div', { textContent: t('general.mcp.owner.waits', 'Waits for you: an agent pointed it at your secrets {secrets} ({server}). It makes no connection until you accept. Reject switches it off and takes your secrets out of it.', { secrets, server: describeMcpServer(server) }) }),
    button('accept', t('general.mcp.owner.accept', 'Accept')), ' ', button('reject', t('general.mcp.owner.reject', 'Reject')));
}

// The mark beside a tool; the row keeps its state word in data-mark.
const toolMarkLabel = (mark) => (mark === 'new' ? t('general.mcp.tools.markNew', '(new)')
  : mark === 'changed' ? t('general.mcp.tools.markChanged', '(changed)') : `(${mark})`);

function buildToolsPanel(server) {
  const name = toText(server.name);
  // A Test answer for another tool set than the server's digest is dropped:
  // its lines (latency, hidden tools) no longer describe what Accept sends.
  if (tested.get(name)?.ok && tested.get(name).toolsHash !== server?.tools?.digest) tested.delete(name);
  const test = tested.get(name) || null;
  const rows = mcpToolRows(server);
  const items = rows.map((tool) => node('li', { className: 'mcp-tool', dataset: { mcpTool: tool.name, mark: tool.mark } },
    node('code', { textContent: tool.name }),
    tool.title ? node('span', { className: 'mcp-tool-title', textContent: ` · ${tool.title}` }) : null,
    tool.mark && tool.mark !== 'accepted' ? node('span', { className: 'mcp-tool-mark', textContent: ` ${toolMarkLabel(tool.mark)}` }) : null,
    tool.description ? node('div', { className: 'settings-help mcp-tool-description', textContent: tool.description }) : null,
    tool.change?.description
      ? node('div', { className: 'settings-help mcp-tool-before', textContent: t('general.mcp.tools.before', 'Before: {text}', { text: [asText(tool.change.before?.title ?? ''), asText(tool.change.before?.description ?? '')].filter(Boolean).join(' · ') || t('general.mcp.tools.beforeNone', '(none)') }) })
      : null,
    tool.params && tool.params.length
      ? node('ul', { className: 'settings-help mcp-tool-params' }, tool.params.map((param) => node('li', { className: 'mcp-tool-param', textContent: paramLine(param) })))
      : null,
    tool.hints ? node('div', { className: 'settings-help mcp-tool-hints', textContent: t('general.mcp.tools.hints', 'Hints: {hints}', { hints: hintsLine(tool.hints) }) }) : null,
    mcpSchemaChangeLines(tool.change).map((line) => node('div', { className: 'settings-help mcp-tool-schema', textContent: line })),
    // All of what the digest covers, collapsed: defaults, allowed values, anyOf, $defs and the rest.
    node('details', { className: 'mcp-tool-full-schema' },
      node('summary', { className: 'settings-help', textContent: t('general.mcp.schema.full', 'Full schema') }),
      node('pre', { className: 'settings-help mcp-tool-full-schema-now', textContent: mcpFullSchemaText(tool.fullSchema) }),
      tool.change?.schema && tool.change.fullSchema
        ? [
          node('div', { className: 'settings-help', textContent: t('general.mcp.schema.before', 'Before:') }),
          node('pre', { className: 'settings-help mcp-tool-full-schema-before', textContent: tool.change.fullSchema.before === null ? t('general.mcp.schema.notRecorded', 'Not recorded: accepted before OAR kept the whole schema.') : mcpFullSchemaText(tool.change.fullSchema.before) }),
        ]
        : null)));
  // The hidden reasons are the gateway's own words and stay as they came.
  const hidden = Array.isArray(test?.hidden) && test.hidden.length
    ? node('div', { className: 'settings-help mcp-tools-hidden', textContent: t('general.mcp.tools.hidden', 'Hidden by OAR: {tools}', { tools: sepList(test.hidden.map((entry) => `${toText(entry.name)} (${toText(entry.reason)})`)) }) })
    : null;
  // A refusal with its code (MCP_PACKAGE_NOT_CONFIRMED: confirm the package first) shows the code beside the words.
  const errorCode = test && !test.ok && typeof test.code === 'string' && /^[A-Z_]{1,64}$/.test(test.code) ? test.code : '';
  const error = test && !test.ok ? node('div', {
    className: 'settings-help mcp-test-error',
    dataset: { state: 'error', ...(errorCode ? { code: errorCode } : {}) },
    textContent: `${toText(test.error) || t('general.mcp.test.failed', 'The test failed.')}${errorCode ? ` (${errorCode})` : ''}`,
  }) : null;
  // What a local server wrote on stderr during a failed Test, as plain text.
  const stderr = test && !test.ok && Array.isArray(test.stderr) && test.stderr.length
    ? node('pre', { className: 'settings-help mcp-test-stderr', textContent: test.stderr.map((line) => String(line ?? '')).join('\n') })
    : null;
  const canAccept = !!server?.tools?.digest && ['changed', 'not_accepted'].includes(server.tools.state);
  const accept = canAccept
    ? node('button', {
      type: 'button',
      className: 'summary-btn mcp-tools-accept-btn',
      textContent: busy.has(`accept:${name}`) ? t('general.mcp.tools.accepting', 'Accepting…') : t('general.mcp.tools.accept', 'Accept tools'),
      disabled: busy.has(`accept:${name}`),
      // The digest of the rows drawn above: a set that changed since is refused.
      on: { click: () => void acceptMcpTools(name, server.tools.digest) },
    })
    : null;
  return node('div', { className: 'settings-gap mcp-tools-panel', dataset: { mcpTools: name, state: toText(server?.tools?.state) } },
    server?.package ? buildPackageCard(server) : null,
    node('div', { className: 'settings-help mcp-tools-summary', textContent: mcpToolsSummary(server) }),
    test?.ok ? node('div', { className: 'settings-help mcp-test-meta', textContent: `${t('general.mcp.test.answeredIn', 'Answered in {ms} ms', { ms: sourceFormats().fmtNumber(Number(test.latencyMs) || 0, { useGrouping: false }) })}${test.protocolVersion ? ` · MCP ${toText(test.protocolVersion)}` : ''}` }) : null,
    error,
    stderr,
    items.length ? node('ul', { className: 'mcp-tools-list' }, items) : null,
    hidden,
    accept);
}

// The owner's switches for agents: "manage" first; "stdio" counts only with it, so it is greyed while manage is off.
function buildAgentAccess() {
  if (!agentAccess) return null;
  const pending = busy.has('agent-access');
  const box = (key, id, label) => node('label', { className: 'settings-row mcp-agent-access' },
    node('input', {
      type: 'checkbox',
      id,
      checked: !!agentAccess[key],
      disabled: pending || (key === 'stdio' && !agentAccess.manage),
      on: { change: (event) => void setMcpAgentAccess({ [key]: event.target.checked }) },
    }),
    ' ', label);
  return node('div', { id: 'mcp-agent-access', className: 'settings-gap' },
    box('manage', 'mcp-agents-may-manage', t('general.mcp.agents.manage', 'Agents may manage MCP servers')),
    box('stdio', 'mcp-agents-may-add-stdio', t('general.mcp.agents.stdio', 'Agents may add local (stdio) servers')),
    node('div', { className: 'settings-help' }, t('general.mcp.agents.help', 'Your sessions may then add, test, switch on, edit and delete servers through relay_tool; each change shows in your Inbox. Agents never see a secret\'s value.')));
}

function secretSelect(value, label, onChange) {
  const select = node('select', { className: 'mcp-secret-select', 'aria-label': label, on: { change: (event) => onChange(event.target.value) } },
    node('option', { value: '', textContent: t('general.mcp.form.pickSecretOption', '— pick a secret —') }),
    secretNames.map((name) => node('option', { value: name, textContent: name, selected: name === value })));
  if (value && !secretNames.includes(value)) select.append(node('option', { value, textContent: t('general.mcp.form.secretNotSet', '{name} (not set)', { name: value }), selected: true }));
  return select;
}

// Header or env rows: a name, literal or secret, and the value or a secret picker.
// `labels`: { label, add } in the page's language (no lower-casing: German nouns keep their capital).
function buildPairRows(fields, key, labels) {
  const { label, add } = labels;
  const box = node('div', { className: 'mcp-pair-rows', dataset: { rows: key } });
  const redraw = () => box.replaceWith(buildPairRows(fields, key, labels));
  fields[key].forEach((row, index) => {
    const params = { label, number: index + 1 };
    box.append(node('div', { className: 'mcp-pair-row settings-row' },
      node('input', { type: 'text', value: row.key, placeholder: label, 'aria-label': t('general.mcp.pair.name', '{label} {number}', params), spellcheck: false, on: { input: (event) => { row.key = event.target.value; } } }),
      node('select', { 'aria-label': t('general.mcp.pair.kind', '{label} {number} kind', params), on: { change: (event) => { row.kind = event.target.value; row.value = ''; redraw(); } } },
        node('option', { value: 'literal', textContent: t('general.mcp.pair.text', 'Text'), selected: row.kind !== 'secret' }),
        node('option', { value: 'secret', textContent: t('general.mcp.pair.secret', 'Secret'), selected: row.kind === 'secret' })),
      row.kind === 'secret'
        ? secretSelect(row.value, t('general.mcp.pair.secretLabel', '{label} {number} secret', params), (value) => { row.value = value; })
        : node('input', { type: 'text', value: row.value, placeholder: t('general.mcp.pair.value', 'Value'), 'aria-label': t('general.mcp.pair.valueLabel', '{label} {number} value', params), spellcheck: false, on: { input: (event) => { row.value = event.target.value; } } }),
      node('button', { type: 'button', className: 'summary-btn', textContent: t('common.action.remove', 'Remove'), on: { click: () => { fields[key].splice(index, 1); redraw(); } } })));
  });
  box.append(node('button', { type: 'button', className: 'summary-btn mcp-add-row-btn', textContent: add, on: { click: () => { fields[key].push({ key: '', kind: 'literal', value: '' }); redraw(); } } }));
  return box;
}

let fields = null;

function field(labelText, input) {
  return node('label', { className: 'settings-row mcp-form-field' }, node('span', { className: 'secrets-field-label' }, labelText), input);
}

function textInput(key, props = {}) {
  return node('input', { type: 'text', value: fields[key], spellcheck: false, autocomplete: 'off', ...props, on: { input: (event) => { fields[key] = event.target.value; } } });
}

function buildForm() {
  const isNew = editing === '';
  const transportLabel = (transport) => (transport === 'http' ? 'HTTP'
    : transport === 'sse' ? t('general.mcp.form.transportSse', 'SSE (legacy)') : t('general.mcp.form.transportStdio', 'Local command (stdio)'));
  const transportRadios = node('div', { className: 'settings-row mcp-transport', role: 'radiogroup', 'aria-label': t('general.mcp.form.transport', 'Transport') },
    ['http', 'sse', 'stdio'].map((transport) => node('label', {},
      node('input', { type: 'radio', name: 'mcp-transport', value: transport, checked: fields.transport === transport, on: { change: () => { fields.transport = transport; renderMcpServers(); } } }),
      ` ${transportLabel(transport)}`)));
  const remote = fields.transport !== 'stdio';
  const newSecret = node('button', { type: 'button', className: 'summary-btn mcp-new-secret-btn', textContent: t('general.mcp.form.newSecret', 'New secret…'), on: { click: () => selectSettingsTab('security') } });
  const parts = [
    isNew
      ? field(t('common.label.name', 'Name'), textInput('name', { id: 'mcp-server-name-input', maxLength: 24, placeholder: 'docs-search' }))
      : node('div', { className: 'settings-help' }, t('general.mcp.form.nameFixed', 'Name: {name} (a name never changes)', { name: editing })),
    field(t('common.label.title', 'Title'), textInput('title', { maxLength: 80, placeholder: t('general.mcp.form.titlePlaceholder', 'Optional label') })),
    transportRadios,
  ];
  if (remote) {
    parts.push(
      field('URL', textInput('url', { id: 'mcp-server-url-input', placeholder: 'https://mcp.example.com/mcp', maxLength: 2048 })),
      node('label', { className: 'settings-row' }, node('input', { type: 'checkbox', checked: fields.allowInsecure, on: { change: (event) => { fields.allowInsecure = event.target.checked; } } }), ` ${t('general.mcp.form.allowInsecure', 'Allow http:// (a loopback or private address only)')}`),
      node('div', { className: 'settings-help' }, t('general.mcp.form.authHelp', 'Auth: the credential comes from a secret; this page never shows its value.')),
      field(t('general.mcp.pair.secret', 'Secret'), secretSelect(fields.authSecret, t('general.mcp.form.authSecret', 'Auth secret'), (value) => { fields.authSecret = value; })),
      newSecret,
      field(t('general.mcp.form.header', 'Header'), textInput('authHeader', { maxLength: 64 })),
      field(t('general.mcp.form.scheme', 'Scheme'), node('select', { on: { change: (event) => { fields.authScheme = event.target.value; } } },
        node('option', { value: 'bearer', textContent: 'Bearer', selected: fields.authScheme !== 'raw' }),
        node('option', { value: 'raw', textContent: t('general.mcp.form.schemeRaw', 'Raw'), selected: fields.authScheme === 'raw' }))),
      node('div', { className: 'settings-help' }, t('general.mcp.form.extraHeaders', 'Extra headers')),
      buildPairRows(fields, 'headers', { label: t('general.mcp.form.header', 'Header'), add: t('general.mcp.form.addHeader', 'Add header') }),
    );
  } else {
    const runs = field(t('general.mcp.form.runs', 'Runs'), node('select', { id: 'mcp-server-runs-select', on: { change: (event) => { fields.runs = event.target.value; renderMcpServers(); } } },
      node('option', { value: 'command', textContent: t('general.mcp.form.runsCommand', 'A command on this machine'), selected: fields.runs !== 'package' }),
      node('option', { value: 'package', textContent: t('general.mcp.form.runsPackage', 'An npm package'), selected: fields.runs === 'package' })));
    const what = fields.runs === 'package'
      ? [
        field(t('general.mcp.form.package', 'Package'), textInput('packageName', { id: 'mcp-server-package-input', placeholder: 'example-mcp', maxLength: 214 })),
        field(t('general.mcp.form.version', 'Version'), textInput('packageVersion', { id: 'mcp-server-version-input', placeholder: '1.2.3', maxLength: 140 })),
        node('div', { className: 'settings-help' }, t('general.mcp.form.packageHelp', 'An exact version. The relay installs it once, without its install scripts; you confirm it before it runs.')),
      ]
      : [
        field(t('general.mcp.form.command', 'Command'), textInput('command', { id: 'mcp-server-command-input', placeholder: '/usr/local/bin/server', maxLength: 1024 })),
        node('div', { className: 'settings-help' }, t('general.mcp.form.commandHelp', 'An absolute path. npx, uvx and other package runners are refused: pick An npm package, or install the server yourself and give its path.')),
      ];
    parts.push(
      runs,
      what,
      field(t('general.mcp.form.arguments', 'Arguments'), node('textarea', { rows: 3, value: fields.args, placeholder: t('general.mcp.form.argumentsPlaceholder', 'One per line'), on: { input: (event) => { fields.args = event.target.value; } } })),
      field(t('general.mcp.form.folder', 'Folder'), node('select', { on: { change: (event) => { fields.cwdMode = event.target.value; renderMcpServers(); } } },
        node('option', { value: 'session', textContent: t('general.mcp.form.folderSession', 'The session\'s folder'), selected: fields.cwdMode !== 'fixed' }),
        node('option', { value: 'fixed', textContent: t('general.mcp.form.folderFixed', 'A fixed folder'), selected: fields.cwdMode === 'fixed' }))),
      fields.cwdMode === 'fixed' ? field(t('general.mcp.form.path', 'Path'), textInput('cwd', { placeholder: '/srv/data', maxLength: 1024 })) : null,
      node('div', { className: 'settings-help' }, t('general.mcp.form.environment', 'Environment')),
      buildPairRows(fields, 'env', { label: t('general.mcp.form.variable', 'Variable'), add: t('general.mcp.form.addVariable', 'Add variable') }),
      newSecret,
    );
  }
  parts.push(
    node('label', { className: 'settings-row' }, node('input', { type: 'checkbox', checked: fields.pipelines, on: { change: (event) => { fields.pipelines = event.target.checked; } } }), ` ${t('general.mcp.form.pipelines', 'Pipelines may use this server')}`),
    node('details', { className: 'mcp-advanced' }, node('summary', {}, t('general.mcp.form.advanced', 'Advanced')),
      field(t('general.mcp.form.timeout', 'Timeout (s)'), node('input', { type: 'number', min: 5, max: 600, value: fields.timeoutS, on: { input: (event) => { fields.timeoutS = event.target.value; } } })),
      field(t('general.mcp.form.maxResult', 'Max result (KiB)'), node('input', { type: 'number', min: 1, max: 2048, value: fields.resultKiB, on: { input: (event) => { fields.resultKiB = event.target.value; } } }))),
  );
  const status = node('div', { id: 'mcp-server-form-status', className: 'settings-help', role: 'status', 'aria-live': 'polite', hidden: !formStatus.text, textContent: formStatus.text });
  if (formStatus.state) status.dataset.state = formStatus.state;
  const save = node('button', { type: 'submit', id: 'mcp-server-save-btn', className: 'summary-btn', textContent: busy.has('save') ? t('common.status.saving', 'Saving…') : t('common.action.save', 'Save'), disabled: busy.has('save') });
  const cancel = node('button', { type: 'button', className: 'summary-btn', textContent: t('common.action.cancel', 'Cancel'), on: { click: () => closeForm() } });
  return node('form', { id: 'mcp-server-form', className: 'settings-gap mcp-server-form', autocomplete: 'off', on: { submit: (event) => { event.preventDefault(); void saveMcpServer(); } } },
    parts, node('div', { className: 'security-actions' }, save, cancel), status);
}

export function renderMcpServers() {
  const root = document.getElementById(ROOT_ID);
  if (!root) return;
  root.textContent = '';
  const statusText = loadError || (!loaded ? t('general.mcp.loading', 'Loading the MCP servers…') : servers.length ? '' : t('general.mcp.none', 'No MCP server is set up.'));
  const status = node('div', { id: 'mcp-servers-status', className: 'settings-help settings-provider-status', role: 'status', 'aria-live': 'polite', textContent: statusText, hidden: !statusText });
  if (loadError) status.dataset.state = 'error';
  root.append(node('section', { className: 'settings-section', id: 'mcp-servers-section', 'aria-labelledby': 'mcp-servers-title' },
    node('h3', { className: 'settings-section-title', id: 'mcp-servers-title' }, t('general.mcp.title', 'MCP servers')),
    node('div', { className: 'settings-help' }, t('general.mcp.intro', 'Third-party MCP servers for your sessions. A server starts off; its credentials come from Security → Secrets by name.')),
    buildAgentAccess(),
    node('div', { id: 'mcp-servers-list', className: 'settings-gap' }, servers.map(buildRow)),
    status,
    editing === null
      ? node('button', { type: 'button', id: 'mcp-server-add-btn', className: 'summary-btn settings-gap', textContent: t('general.mcp.add', 'Add server'), on: { click: () => openForm('') } })
      : buildForm()));
}

// ─── Actions ─────────────────────────────────────────────────────────────────

async function loadMcpServers() {
  try {
    const [list, secretList] = await Promise.all([
      apiFetchOrThrow('/api/settings/mcp-servers'),
      apiFetchOrThrow('/api/settings/secrets').catch(() => null),
    ]);
    if (!list) return;
    servers = (Array.isArray(list.servers) ? list.servers : []).filter((server) => server && toText(server.name));
    agentAccess = list.agentAccess && typeof list.agentAccess === 'object' ? { manage: list.agentAccess.manage === true, stdio: list.agentAccess.stdio === true } : null;
    secretNames = (Array.isArray(secretList?.secrets) ? secretList.secrets : []).map((secret) => toText(secret?.name)).filter(Boolean);
    loaded = true;
    loadError = '';
  } catch (error) {
    loadError = t('general.mcp.loadFailed', 'Could not load the MCP servers: {error}', { error: errorText(error) || t('common.error.unknown', 'unknown error') });
  }
}

function openForm(name) {
  editing = name;
  fields = mcpServerFormFields(name ? servers.find((server) => server.name === name) : null);
  formStatus = { state: '', text: '' };
  renderMcpServers();
}

function closeForm() {
  editing = null;
  fields = null;
  formStatus = { state: '', text: '' };
  renderMcpServers();
}

/** Adds or changes the server in the form. */
export async function saveMcpServer() {
  if (!fields || busy.has('save')) return false;
  const isNew = editing === '';
  const problem = mcpServerFormProblem(fields, { isNew });
  if (problem) {
    formStatus = { state: 'error', text: problem };
    renderMcpServers();
    return false;
  }
  busy.add('save');
  renderMcpServers();
  try {
    const body = mcpServerBody(fields, { isNew });
    const url = isNew ? '/api/settings/mcp-servers' : `/api/settings/mcp-servers/${encodeURIComponent(editing)}`;
    const payload = await apiFetchOrThrow(url, { method: isNew ? 'POST' : 'PATCH', body: JSON.stringify(body) });
    const name = toText(payload?.server?.name) || body.name;
    busy.delete('save');
    closeForm();
    showTransientRelayNotice(isNew ? t('general.mcp.added', '{name} was added (off).', { name }) : t('general.mcp.saved', '{name} was saved.', { name }));
    await loadMcpServers();
    return true;
  } catch (error) {
    formStatus = { state: 'error', text: errorText(error) || t('general.mcp.saveFailed', 'The server could not be saved.') };
    return false;
  } finally {
    busy.delete('save');
    renderMcpServers();
  }
}

/** The owner sets "Agents may manage MCP servers" and/or "… add local servers" (`{ manage?, stdio? }`). */
export async function setMcpAgentAccess(patch) {
  if (busy.has('agent-access')) return false;
  busy.add('agent-access');
  renderMcpServers();
  try {
    const payload = await apiFetchOrThrow('/api/settings/mcp-servers/agent-access', { method: 'PUT', body: JSON.stringify(patch) });
    if (payload?.agentAccess) agentAccess = { manage: payload.agentAccess.manage === true, stdio: payload.agentAccess.stdio === true };
    return true;
  } catch (error) {
    showTransientRelayNotice(errorText(error) || t('general.mcp.agents.saveFailed', 'The switch could not be saved.'), 6000);
    return false;
  } finally {
    busy.delete('agent-access');
    renderMcpServers();
  }
}

export async function setMcpServerEnabled(name, enabled) {
  const key = `enable:${name}`;
  if (busy.has(key)) return false;
  busy.add(key);
  renderMcpServers();
  try {
    const payload = await apiFetchOrThrow(`/api/settings/mcp-servers/${encodeURIComponent(name)}`, { method: 'PATCH', body: JSON.stringify({ enabled: !!enabled }) });
    if (payload?.server) servers = servers.map((server) => (server.name === name ? payload.server : server));
    refusals.delete(name);
    return true;
  } catch (error) {
    const why = errorText(error) || t('general.mcp.switchFailed', 'The server could not be switched.');
    refusals.set(name, why);
    // Not accepted yet: the tools panel shows what to look at and accept.
    if (enabled) opened.add(name);
    showTransientRelayNotice(why);
    return false;
  } finally {
    busy.delete(key);
    renderMcpServers();
  }
}

const replaceServer = (next) => {
  if (next && toText(next.name)) servers = servers.map((server) => (server.name === next.name ? next : server));
};

/** Test: connect, initialize and list the tools (no tool is called); the panel opens with what it found. */
export async function testMcpServer(name) {
  const key = `test:${name}`;
  if (busy.has(key)) return false;
  busy.add(key);
  opened.add(name);
  renderMcpServers();
  try {
    const payload = await apiFetchOrThrow(`/api/settings/mcp-servers/${encodeURIComponent(name)}/test`, { method: 'POST', body: '{}' });
    tested.set(name, payload?.test || null);
    replaceServer(payload?.server);
    return !!payload?.test?.ok;
  } catch (error) {
    tested.set(name, { ok: false, error: errorText(error) || t('general.mcp.test.failed', 'The test failed.') });
    return false;
  } finally {
    busy.delete(key);
    renderMcpServers();
  }
}

/**
 * Accepts the tools as the panel shows them (`shown`: the digest of the
 * rows drawn; default the server's, which the rows are drawn from). A set
 * that changed meanwhile is refused, read again and drawn again; Accept
 * stays disabled until then.
 */
export async function acceptMcpTools(name, shown = undefined) {
  const key = `accept:${name}`;
  const digest = servers.find((server) => server.name === name)?.tools?.digest;
  if (busy.has(key) || !digest) return false;
  if (shown !== undefined && shown !== digest) {
    renderMcpServers();
    return false;
  }
  busy.add(key);
  renderMcpServers();
  try {
    const payload = await apiFetchOrThrow(`/api/settings/mcp-servers/${encodeURIComponent(name)}/accept-tools`, { method: 'POST', body: JSON.stringify({ toolsHash: digest }) });
    replaceServer(payload?.server);
    refusals.delete(name);
    showTransientRelayNotice(t('general.mcp.tools.acceptedNotice', 'The tools of {name} are accepted.', { name }));
    return true;
  } catch (error) {
    const why = errorText(error) || t('general.mcp.tools.acceptFailed', 'The tools could not be accepted.');
    refusals.set(name, why);
    showTransientRelayNotice(why);
    await loadMcpServers();
    return false;
  } finally {
    busy.delete(key);
    renderMcpServers();
  }
}

async function packageAction(name, what, run, done) {
  const key = `${what}:${name}`;
  if (busy.has(key)) return false;
  busy.add(key);
  opened.add(name);
  renderMcpServers();
  try {
    const payload = await run();
    replaceServer(payload?.server);
    refusals.delete(name);
    showTransientRelayNotice(done);
    return true;
  } catch (error) {
    const why = errorText(error) || t('general.mcp.package.changeFailed', 'The package could not be changed.');
    refusals.set(name, why);
    showTransientRelayNotice(why);
    return false;
  } finally {
    busy.delete(key);
    renderMcpServers();
  }
}

/** Accepts or rejects a server that waits for the owner, as the row shows it; one that changed meanwhile is shown again. */
export async function decideMcpServerOwner(name, decision) {
  const key = `owner:${name}`;
  const ownerHash = servers.find((server) => server.name === name)?.ownerGate?.hash;
  if (busy.has(key) || !ownerHash) return false;
  busy.add(key);
  renderMcpServers();
  try {
    const payload = await apiFetchOrThrow(`/api/settings/mcp-servers/${encodeURIComponent(name)}/owner`, { method: 'POST', body: JSON.stringify({ decision, ownerHash }) });
    replaceServer(payload?.server);
    refusals.delete(name);
    showTransientRelayNotice(decision === 'accept'
      ? t('general.mcp.owner.accepted', '{name} is accepted.', { name })
      : t('general.mcp.owner.rejected', '{name} is switched off and no longer names your secrets.', { name }));
    return true;
  } catch (error) {
    const why = errorText(error) || t('general.mcp.owner.saveFailed', 'The decision could not be saved.');
    refusals.set(name, why);
    showTransientRelayNotice(why);
    await loadMcpServers();
    return false;
  } finally {
    busy.delete(key);
    renderMcpServers();
  }
}

/** Installs the server's npm package (scripts off); it stays unconfirmed. */
export function installMcpPackage(name) {
  return packageAction(name, 'install', () => apiFetchOrThrow(`/api/settings/mcp-servers/${encodeURIComponent(name)}/package/install`, { method: 'POST', body: '{}' }),
    t('general.mcp.package.installedNotice', 'The package of {name} is installed; look at it, then confirm it.', { name }));
}

/** Confirms the package as the card shows it; one that changed meanwhile is refused. */
export function confirmMcpPackage(name) {
  const integrity = servers.find((server) => server.name === name)?.package?.integrity;
  if (!integrity) return Promise.resolve(false);
  return packageAction(name, 'confirm', () => apiFetchOrThrow(`/api/settings/mcp-servers/${encodeURIComponent(name)}/package/confirm`, { method: 'POST', body: JSON.stringify({ integrity }) }),
    t('general.mcp.package.confirmedNotice', 'The package of {name} is confirmed.', { name }));
}

export async function deleteMcpServer(name) {
  const key = `delete:${name}`;
  if (busy.has(key)) return false;
  busy.add(key);
  renderMcpServers();
  try {
    await apiFetchOrThrow(`/api/settings/mcp-servers/${encodeURIComponent(name)}`, { method: 'DELETE' });
    servers = servers.filter((server) => server.name !== name);
    if (editing === name) closeForm();
    showTransientRelayNotice(t('general.mcp.deleted', '{name} was deleted.', { name }));
    return true;
  } catch (error) {
    showTransientRelayNotice(errorText(error) || t('general.mcp.deleteFailed', 'The server could not be deleted.'));
    return false;
  } finally {
    busy.delete(key);
    renderMcpServers();
  }
}

/** Called when the MCP servers tab comes into view. */
export async function refreshMcpServersSection() {
  if (IS_SHARED_VIEW) return;
  renderMcpServers();
  await loadMcpServers();
  renderMcpServers();
}

/** Test seam: the module's state as a fresh page has it. */
export function resetMcpServersSettingsForTest() {
  servers = [];
  secretNames = [];
  loaded = false;
  loadError = '';
  editing = null;
  fields = null;
  formStatus = { state: '', text: '' };
  busy.clear();
  tested.clear();
  opened.clear();
  refusals.clear();
  agentAccess = null;
}

/** Test seam: open the form for a new server (''), or for one by name. */
export function openMcpServerFormForTest(name) {
  openForm(name);
  return fields;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab === 'mcp-servers') void refreshMcpServersSection();
  });
}

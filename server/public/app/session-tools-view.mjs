// The tool selection's views (shared/session-tools.mjs): Settings → Tools
// (a matrix on a wide screen, one card per column on a phone), the line on
// each provider tab, the 🧠 modal's 🧰 Tools tab and the composer's count.
// Pure and DOM-free: tools-settings-ui.js and session-tools-tab.js hand in
// the defaults payload (GET /api/settings/tools) and a session's map.

// The page cannot load shared/ (the relay serves server/public only), so the
// keys and what each provider can switch are copied from
// shared/session-tools.mjs here; session-tools-view.test.mjs pins the copy.
export const OAR_TOOL_KEYS = Object.freeze(['relay_tool', 'preview']);
const BUILTIN_TOOL_KEYS = Object.freeze(['builtin.shell', 'builtin.edit', 'builtin.read', 'builtin.web', 'builtin.subagents', 'builtin.skills']);
export const SESSION_TOOL_KEYS = Object.freeze([...OAR_TOOL_KEYS, ...BUILTIN_TOOL_KEYS]);
export const SESSION_TOOL_PROVIDERS = Object.freeze(['claude', 'claude-api', 'deepseek', 'openai-api', 'gemini', 'gemini-plan', 'openai-codex', 'codex-plan', 'github', 'cursor', 'grok']);
const SWITCHABLE = Object.freeze({
  claude: SESSION_TOOL_KEYS,
  'claude-api': SESSION_TOOL_KEYS,
  deepseek: SESSION_TOOL_KEYS,
  'openai-api': SESSION_TOOL_KEYS,
  gemini: SESSION_TOOL_KEYS,
  github: SESSION_TOOL_KEYS,
  cursor: SESSION_TOOL_KEYS.filter((key) => key !== 'builtin.skills'),
  grok: OAR_TOOL_KEYS,
  // agy has no sub-agents or skills to switch.
  'gemini-plan': SESSION_TOOL_KEYS.filter((key) => key !== 'builtin.subagents' && key !== 'builtin.skills'),
  // Codex declines commands and file changes and turns web search and sub-agents off;
  // its reads and skills are not switchable. codex-plan runs the same worker.
  'openai-codex': [...OAR_TOOL_KEYS, 'builtin.shell', 'builtin.edit', 'builtin.web', 'builtin.subagents'],
  'codex-plan': [...OAR_TOOL_KEYS, 'builtin.shell', 'builtin.edit', 'builtin.web', 'builtin.subagents'],
});

/** The keys a provider's sessions can switch, in display order ([] for none). */
export function switchableToolKeys(provider) {
  return [...(SWITCHABLE[String(provider || '').trim().toLowerCase()] || [])];
}

/** Whether a provider's sessions have a tool selection at all. */
export function providerHasSessionTools(provider) {
  return SESSION_TOOL_PROVIDERS.includes(String(provider || '').trim().toLowerCase());
}

/** What the defaults give now: per key the provider's value, else the global one, else on. */
export function defaultTools({ providerDefault, globalDefault } = {}) {
  const tools = {};
  for (const key of SESSION_TOOL_KEYS) {
    const found = [providerDefault, globalDefault].find((map) => typeof map?.[key] === 'boolean');
    tools[key] = found ? found[key] : true;
  }
  return tools;
}

export const TOOLS_TEXT = Object.freeze({
  tabTools: 'Tools',
  matrixTool: 'Tool',
  columnGlobal: 'Global',
  valueOn: 'On',
  valueOff: 'Off',
  valueGlobal: 'Global',
  notSwitchable: '—',
  notSwitchableTitle: 'Built-in tools cannot be switched for this provider.',
  newSessionsNote: 'Changes apply to new sessions.',
  noToolsProviders: 'Claude Cloud and OpenAI image sessions have no OAR tools, so they have no tool selection.',
  applyAll: 'Set all sessions to default',
  applyProvider: (provider) => `Apply to ${provider} sessions`,
  applyTitle: 'Set sessions to default',
  applyConfirm: (count) => `Apply these defaults to ${count} open ${count === 1 ? 'session' : 'sessions'}? Running turns keep their tools until they end.`,
  applyConfirmButton: 'Apply',
  applyNothing: (count) => (count === 1
    ? 'The one open session already has these defaults.'
    : `All ${count} open sessions already have these defaults.`),
  applyNone: 'There are no open sessions to apply the defaults to.',
  applyDone: (changed) => `Applied to ${changed} ${changed === 1 ? 'session' : 'sessions'}.`,
  loading: 'Loading the tool defaults…',
  loadFailed: 'The tool defaults could not be loaded.',
  saveFailed: 'The change could not be saved.',
  providerLinePrefix: 'Tools for new sessions:',
  builtinAllOn: 'built-in tools on',
  builtinSomeOff: (off, total) => `${off} of ${total} built-in kinds off`,
  sessionNote: 'Applies from the next turn. A switched-off tool is hidden from the agent and refused if it is called anyway.',
  sessionNoTools: 'No OAR tools in this session.',
  sessionNoBuiltins: 'Built-in tools cannot be switched for this provider.',
  cursorSubagentsHint: 'Cursor sub-agents keep their own tools unless sub-agents are off too.',
  sessionReset: 'Reset to default',
  differsFromDefault: 'Differs from the default',
  sessionOarGroup: 'OAR tools',
  sessionBuiltinGroup: 'Built-in tools',
  sessionMcpGroup: 'MCP servers',
  mcpNextTurn: 'An MCP server switched on is on from the next turn.',
  mcpNotWired: (provider) => `Unavailable: not wired for ${provider} sessions yet`,
  mcpDisabled: 'disabled in Settings',
  mcpReason: Object.freeze({
    not_served: 'The OAR gateway does not serve its transport yet',
    secret_missing: 'Its secret is missing in Settings',
    tools_unaccepted: 'Its tools are not accepted in Settings',
    package_unchecked: 'Its package is not confirmed in Settings',
    down: 'Server down',
  }),
  mcpAllowList: (count) => `Allow-list: ${count} ${count === 1 ? 'tool' : 'tools'}`,
  mcpMatrixHint: 'MCP server (off unless set on)',
  composerOff: (count) => `🧰 ${count} off`,
  composerOffTitle: (count) => `${count} ${count === 1 ? 'tool' : 'tools'} off in this session`,
});

/** Each key's name and what it covers. */
export const TOOL_LABELS = Object.freeze({
  relay_tool: Object.freeze({ name: 'relay_tool', hint: 'Sessions, projects, pipelines, browser, schedules and asks' }),
  preview: Object.freeze({ name: 'preview', hint: 'Publish previews of apps and folders' }),
  'builtin.shell': Object.freeze({ name: 'Shell', hint: 'Run commands, background shells, monitors' }),
  'builtin.edit': Object.freeze({ name: 'Edit files', hint: 'Write and edit files' }),
  'builtin.read': Object.freeze({ name: 'Read files', hint: 'Read, list and search files' }),
  'builtin.web': Object.freeze({ name: 'Web', hint: 'Fetch pages, web search' }),
  'builtin.subagents': Object.freeze({ name: 'Sub-agents', hint: 'Sub-agents and tasks' }),
  'builtin.skills': Object.freeze({ name: 'Skills', hint: 'Skills and slash commands' }),
});

/** The matrix columns' names, in the matrix order. */
export const TOOLS_PROVIDER_LABELS = Object.freeze({
  claude: 'Claude',
  'claude-api': 'Claude API',
  deepseek: 'DeepSeek',
  'openai-api': 'OpenAI API (Claude Code engine)',
  gemini: 'Gemini API',
  github: 'Copilot',
  cursor: 'Cursor',
  grok: 'Grok',
  'gemini-plan': 'Gemini plan',
  'openai-codex': 'OpenAI API · Codex engine',
  'codex-plan': 'Codex',
});
const MATRIX_PROVIDERS = SESSION_TOOL_PROVIDERS;

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const normalizeProvider = (provider) => String(provider || '').trim().toLowerCase();
// An MCP server's key (mcp.<name>; shared/mcp-wiring.mjs): off unless a layer sets it on.
export const isMcpKey = (key) => typeof key === 'string' && /^mcp\.[a-z][a-z0-9_-]{1,23}$/.test(key);
const labelOf = (key, provider = '') => {
  const label = TOOL_LABELS[key] || (isMcpKey(key) ? { name: key.slice(4), hint: TOOLS_TEXT.mcpMatrixHint } : { name: key, hint: '' });
  return provider === 'cursor' && key === 'builtin.subagents' ? { ...label, hint: `. ${TOOLS_TEXT.cursorSubagentsHint}` } : label;
};
const providerLabel = (provider) => TOOLS_PROVIDER_LABELS[provider] || provider;

/**
 * The providers the matrix shows: those with a tool selection that are set
 * up (`ready`, provider ids; Copilot as `github`), all of them while that is
 * not known.
 */
export function toolsMatrixProviders(ready = null) {
  if (!Array.isArray(ready)) return [...MATRIX_PROVIDERS];
  const on = new Set(ready.map(normalizeProvider));
  return MATRIX_PROVIDERS.filter((provider) => on.has(provider));
}

/** What a new session of `provider` gets from the defaults now (the server's toolsDefault). */
export function toolsDefaultFromPayload(payload, provider) {
  const type = normalizeProvider(provider);
  return defaultTools({
    providerDefault: payload?.providers?.[type] || null,
    globalDefault: payload?.global || null,
  });
}

/** The keys a session of `provider` can switch: the payload's list, else the shared one. */
function switchableFor(payload, provider) {
  const type = normalizeProvider(provider);
  const listed = payload?.switchable?.[type];
  return Array.isArray(listed) ? listed : switchableToolKeys(type);
}

/** How many of the keys `provider` can switch a session's map turns off. */
export function sessionToolsOffCount(tools, provider) {
  if (!tools || !providerHasSessionTools(provider)) return 0;
  return switchableToolKeys(provider).filter((key) => tools[key] === false).length;
}

/** The keys whose value differs from the default map. */
export function toolKeysDifferingFromDefault(tools, toolsDefault, keys = SESSION_TOOL_KEYS) {
  if (!tools || !toolsDefault) return [];
  return keys.filter((key) => typeof tools[key] === 'boolean' && typeof toolsDefault[key] === 'boolean' && tools[key] !== toolsDefault[key]);
}

function selectHtml({ scope, key, value, options, label }) {
  const optionHtml = options
    .map(([optionValue, text]) => `<option value="${optionValue}"${optionValue === value ? ' selected' : ''}>${esc(text)}</option>`)
    .join('');
  return `<select class="tools-select" data-tools-scope="${esc(scope)}" data-tools-key="${esc(key)}" aria-label="${esc(label)}">${optionHtml}</select>`;
}

const GLOBAL_OPTIONS = [['on', TOOLS_TEXT.valueOn], ['off', TOOLS_TEXT.valueOff]];
const PROVIDER_OPTIONS = [['global', TOOLS_TEXT.valueGlobal], ['on', TOOLS_TEXT.valueOn], ['off', TOOLS_TEXT.valueOff]];

/** A stored value as the select's value: 'on' / 'off', or 'global' where the provider does not set it. */
function cellValue(map, key, { global = false } = {}) {
  const value = map?.[key];
  if (value === true) return 'on';
  if (value === false) return 'off';
  if (global) return isMcpKey(key) ? 'off' : 'on';
  return 'global';
}

/** The select's value as the POST body's value: true / false, null for "follow the global value". */
export function toolsCellWriteValue(value) {
  if (value === 'on') return true;
  if (value === 'off') return false;
  return null;
}

function globalCell(payload, key) {
  return selectHtml({
    scope: 'global',
    key,
    value: cellValue(payload?.global, key, { global: true }),
    options: GLOBAL_OPTIONS,
    label: `${labelOf(key).name}: ${TOOLS_TEXT.columnGlobal}`,
  });
}

function providerCell(payload, provider, key) {
  if (!switchableFor(payload, provider).includes(key)) {
    return `<span class="tools-not-switchable" title="${esc(TOOLS_TEXT.notSwitchableTitle)}">${esc(TOOLS_TEXT.notSwitchable)}</span>`;
  }
  return selectHtml({
    scope: provider,
    key,
    value: cellValue(payload?.providers?.[provider], key),
    options: PROVIDER_OPTIONS,
    label: `${labelOf(key).name}: ${providerLabel(provider)}`,
  });
}

function toolNameHtml(key) {
  const { name, hint } = labelOf(key);
  return `<span class="tools-name">${esc(name)}</span>${hint ? `<span class="tools-hint">${esc(hint)}</span>` : ''}`;
}

function applyButtonHtml(provider = '') {
  const label = provider ? TOOLS_TEXT.applyProvider(providerLabel(provider)) : TOOLS_TEXT.applyAll;
  return `<button type="button" class="summary-btn tools-apply-btn" data-tools-apply="${esc(provider)}">${esc(label)}</button>`;
}

/** The wide matrix: tools as rows, Global and each provider as columns, an apply button under each provider. */
export function renderToolsMatrixHtml(payload, providers = MATRIX_PROVIDERS) {
  const keys = Array.isArray(payload?.keys) && payload.keys.length ? payload.keys : SESSION_TOOL_KEYS;
  const head = `<tr><th scope="col">${esc(TOOLS_TEXT.matrixTool)}</th><th scope="col">${esc(TOOLS_TEXT.columnGlobal)}</th>${providers.map((provider) => `<th scope="col">${esc(providerLabel(provider))}</th>`).join('')}</tr>`;
  const rows = keys.map((key) => `<tr data-tools-row="${esc(key)}"><th scope="row">${toolNameHtml(key)}</th><td>${globalCell(payload, key)}</td>${providers.map((provider) => `<td>${providerCell(payload, provider, key)}</td>`).join('')}</tr>`).join('');
  const foot = providers.length
    ? `<tr class="tools-matrix-apply"><td></td><td></td>${providers.map((provider) => `<td>${applyButtonHtml(provider)}</td>`).join('')}</tr>`
    : '';
  return `<div class="tools-matrix-wrap"><table class="tools-matrix"><thead>${head}</thead><tbody>${rows}${foot}</tbody></table></div>`;
}

/** The phone layout: one card for Global and one per provider, the apply buttons at the bottom. */
export function renderToolsCardsHtml(payload, providers = MATRIX_PROVIDERS) {
  const keys = Array.isArray(payload?.keys) && payload.keys.length ? payload.keys : SESSION_TOOL_KEYS;
  const row = (key, cell) => `<div class="tools-card-row"><span class="tools-card-name">${esc(labelOf(key).name)}</span>${cell}</div>`;
  const cards = [
    `<section class="tools-card" data-tools-card="global"><h4 class="tools-card-title">${esc(TOOLS_TEXT.columnGlobal)}</h4>${keys.map((key) => row(key, globalCell(payload, key))).join('')}</section>`,
    ...providers.map((provider) => `<section class="tools-card" data-tools-card="${esc(provider)}"><h4 class="tools-card-title">${esc(providerLabel(provider))}</h4>${keys.map((key) => row(key, providerCell(payload, provider, key))).join('')}</section>`),
  ];
  const buttons = providers.map((provider) => applyButtonHtml(provider)).join('');
  return `<div class="tools-cards">${cards.join('')}${buttons ? `<div class="tools-cards-apply">${buttons}</div>` : ''}</div>`;
}

/** The whole Settings → Tools body: matrix (wide) and cards (phone), the note, "Set all sessions to default". */
export function renderToolsSettingsHtml(payload, providers = MATRIX_PROVIDERS) {
  return `${renderToolsMatrixHtml(payload, providers)}${renderToolsCardsHtml(payload, providers)}`
    + `<div class="settings-help settings-gap-xs">${esc(TOOLS_TEXT.newSessionsNote)} ${esc(TOOLS_TEXT.noToolsProviders)}</div>`
    + `<div class="security-actions settings-gap">${applyButtonHtml('')}</div>`;
}

/**
 * The line on a provider's tab: "Tools for new sessions: relay_tool on ·
 * preview off · built-in tools on", or '' for a provider without a selection.
 */
export function providerToolsLineText(payload, provider) {
  const type = normalizeProvider(provider);
  if (!providerHasSessionTools(type)) return '';
  const tools = toolsDefaultFromPayload(payload, type);
  const switchable = switchableFor(payload, type);
  const parts = OAR_TOOL_KEYS.filter((key) => switchable.includes(key))
    .map((key) => `${labelOf(key).name} ${tools[key] ? 'on' : 'off'}`);
  const builtins = switchable.filter((key) => !OAR_TOOL_KEYS.includes(key));
  if (builtins.length) {
    const off = builtins.filter((key) => tools[key] === false).length;
    parts.push(off ? TOOLS_TEXT.builtinSomeOff(off, builtins.length) : TOOLS_TEXT.builtinAllOn);
  }
  return `${TOOLS_TEXT.providerLinePrefix} ${parts.join(' · ')}`;
}

/**
 * What the apply button's dialog says, from the dry run's answer:
 * { ask: true, text } to confirm, or { ask: false, text } when nothing would change.
 */
export function applyConfirmMessage({ changed = 0, unchanged = 0 } = {}) {
  const total = Number(changed || 0) + Number(unchanged || 0);
  if (!total) return { ask: false, text: TOOLS_TEXT.applyNone };
  if (!Number(changed)) return { ask: false, text: TOOLS_TEXT.applyNothing(total) };
  return { ask: true, text: TOOLS_TEXT.applyConfirm(total) };
}

function switchHtml({ conversationId, key, on, differs, disabled = false, provider = '' }) {
  const { name, hint } = labelOf(key, provider);
  const id = `ctx-tool-${key.replace(/[^a-z0-9_-]/gi, '-')}`;
  const dot = differs ? `<span class="tools-differs-dot" role="img" aria-label="${esc(TOOLS_TEXT.differsFromDefault)}" title="${esc(TOOLS_TEXT.differsFromDefault)}"></span>` : '';
  return `<div class="ctx-tools-row" data-tools-row="${esc(key)}">`
    + `<label for="${esc(id)}"><span class="tools-name">${esc(name)}${dot}</span>${hint ? `<span class="tools-hint">${esc(hint)}</span>` : ''}</label>`
    + `<input type="checkbox" id="${esc(id)}" data-session-tool="${esc(key)}" data-conversation-id="${esc(conversationId)}"${on ? ' checked' : ''}${disabled ? ' disabled' : ''}>`
    + '</div>';
}

/**
 * The 🧠 modal's 🧰 Tools tab: one switch per tool, a dot where it differs
 * from the default (when the defaults are known), "Reset to default". A
 * provider without OAR tools says so; one that cannot switch built-ins shows
 * them greyed out.
 */
/**
 * The tab's "MCP servers" group: a switch per server the session could use
 * (`mcp`, read_session's rows from the conversation payload): greyed out
 * where its provider is not wired, struck through when disabled in Settings,
 * with why a server is unavailable. '' when there is none.
 */
export function renderSessionMcpGroupHtml({ conversationId = '', provider = '', mcp = null } = {}) {
  const rows = Array.isArray(mcp) ? mcp.filter((row) => row && typeof row.name === 'string') : [];
  if (!rows.length) return '';
  const body = rows.map((row) => {
    const key = `mcp.${row.name}`;
    const id = `ctx-tool-mcp-${row.name.replace(/[^a-z0-9_-]/gi, '-')}`;
    const notes = [];
    if (row.reason === 'not_wired') notes.push(TOOLS_TEXT.mcpNotWired(providerLabel(provider)));
    else if (row.reason === 'disabled') notes.push(TOOLS_TEXT.mcpDisabled);
    else if (TOOLS_TEXT.mcpReason[row.reason]) notes.push(TOOLS_TEXT.mcpReason[row.reason]);
    if (Array.isArray(row.tools) && row.tools.length) notes.push(TOOLS_TEXT.mcpAllowList(row.tools.length));
    const name = row.reason === 'disabled' ? `<s>${esc(row.name)}</s>` : esc(row.name);
    // Switching off is always allowed; on only where the server can serve the session.
    const disabled = !row.on && (row.reason === 'not_wired' || row.reason === 'disabled' || row.reason === 'not_served');
    return `<div class="ctx-tools-row" data-tools-row="${esc(key)}">`
      + `<label for="${esc(id)}"><span class="tools-name">${name}</span>${notes.length ? `<span class="tools-hint">${esc(notes.join(' · '))}</span>` : ''}</label>`
      + `<input type="checkbox" id="${esc(id)}" data-session-tool="${esc(key)}" data-conversation-id="${esc(conversationId)}"${row.on ? ' checked' : ''}${disabled ? ' disabled' : ''}>`
      + '</div>';
  }).join('');
  return `<h4 class="ctx-tools-group">${esc(TOOLS_TEXT.sessionMcpGroup)}</h4>${body}<p class="settings-help">${esc(TOOLS_TEXT.mcpNextTurn)}</p>`;
}

export function renderSessionToolsTabHtml({ conversationId = '', provider = '', tools = null, toolsDefault = null, mcp = null } = {}) {
  const type = normalizeProvider(provider);
  if (!providerHasSessionTools(type)) {
    return `<div class="ctx-tools"><p class="settings-help">${esc(TOOLS_TEXT.sessionNoTools)}</p></div>`;
  }
  const map = tools || {};
  const switchable = switchableToolKeys(type);
  const differing = new Set(toolKeysDifferingFromDefault(map, toolsDefault, switchable));
  const row = (key, disabled = false) => switchHtml({
    conversationId,
    key,
    on: map[key] !== false,
    differs: differing.has(key),
    disabled,
    provider: type,
  });
  const builtinKeys = SESSION_TOOL_KEYS.filter((key) => !OAR_TOOL_KEYS.includes(key));
  const builtinsSwitchable = builtinKeys.some((key) => switchable.includes(key));
  return '<div class="ctx-tools">'
    + `<h4 class="ctx-tools-group">${esc(TOOLS_TEXT.sessionOarGroup)}</h4>${OAR_TOOL_KEYS.map((key) => row(key)).join('')}`
    + `<h4 class="ctx-tools-group">${esc(TOOLS_TEXT.sessionBuiltinGroup)}</h4>`
    + (builtinsSwitchable ? '' : `<p class="settings-help">${esc(TOOLS_TEXT.sessionNoBuiltins)}</p>`)
    + builtinKeys.map((key) => row(key, !switchable.includes(key))).join('')
    + renderSessionMcpGroupHtml({ conversationId, provider: type, mcp })
    + `<p class="settings-help">${esc(TOOLS_TEXT.sessionNote)}</p>`
    + `<div class="summary-modal-actions"><button type="button" class="chat-title-action-btn" data-session-tools-reset data-conversation-id="${esc(conversationId)}">${esc(TOOLS_TEXT.sessionReset)}</button></div>`
    + '</div>';
}


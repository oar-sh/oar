// A session's tool selection: which of OAR's tools and which kinds of the
// CLI's built-in tools its agent gets.
//
// The stored shape is a map { <key>: true | false }. A session's map is
// resolved once, when the session is made, key by key from the first layer
// that sets it: what the creator asked for, the provider's default, the
// global default, the built-in default (on). From then on the session keeps
// that map; a later change of a default reaches only new sessions, unless the
// owner applies the defaults to the open sessions.
//
// Reading a session's map: '' (a session from before the selection) is every
// tool on; a key the map lacks (one added later) is on; a key this version
// does not know is kept in storage and ignored.
//
// An MCP server's key `mcp.<name>` (shared/mcp-wiring.mjs) is the one
// exception to "on unless a layer says": it is off unless a layer sets it,
// and the maps hold it only where it is on. Its shape is checked here; the
// relay checks the name against its registry.

import { MCP_TOOL_KEY_DEFAULT, isMcpToolKey } from './mcp-wiring.mjs';

/** The keys a selection may hold, in display order. */
export const OAR_TOOL_KEYS = Object.freeze(['relay_tool', 'preview']);
export const BUILTIN_TOOL_CATEGORIES = Object.freeze(['shell', 'edit', 'read', 'web', 'subagents', 'skills']);
export const BUILTIN_TOOL_PREFIX = 'builtin.';
export const SESSION_TOOL_KEYS = Object.freeze([
  ...OAR_TOOL_KEYS,
  ...BUILTIN_TOOL_CATEGORIES.map((category) => `${BUILTIN_TOOL_PREFIX}${category}`),
]);

/** Every key's value when no layer sets it. */
export const BUILTIN_TOOL_DEFAULT = true;

/** The code the relay refuses a switched-off tool's call with (403). */
export const SESSION_TOOL_DISABLED_CODE = 'TOOL_DISABLED';

/** The environment variable a session's worker reads its map from (JSON). */
export const SESSION_TOOLS_ENV = 'OAR_SESSION_TOOLS';

// The built-in tool names behind each category, per provider family. A
// category a family lacks has no entry there and cannot be switched. Claude's
// map keeps names older CLIs used; a test sorts every name the pinned SDK
// exports into a category or a stays-on list.
const CLAUDE_BUILTINS = Object.freeze({
  shell: Object.freeze(['Bash', 'BashOutput', 'KillShell', 'Monitor', 'PowerShell']),
  edit: Object.freeze(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'EnterWorktree', 'ExitWorktree']),
  read: Object.freeze(['Read', 'Glob', 'Grep', 'NotebookRead', 'LSP']),
  web: Object.freeze(['WebFetch', 'WebSearch']),
  subagents: Object.freeze(['Agent', 'Task', 'Workflow', 'SendMessage', 'ListAgents', 'SubagentHandback', 'RemoteTrigger']),
  skills: Object.freeze(['Skill', 'SlashCommand', 'propose_skills']),
});
// Copilot's names as the runtime 1.0.117 (win32) lists them in its built-in
// tool descriptors: powershell, read_powershell, stop_powershell,
// list_powershell; create, edit, apply_patch, str_replace_editor; view, grep,
// glob, semantic_code_search; web_fetch, fetch_copilot_cli_documentation;
// task, read_agent, write_agent, list_agents, run_dynamic_workflow,
// dynamic_workflows_manage, send_inbox, read_inbox; skill. Listed there only
// for safety, as that runtime did not list them: write_powershell, lsp, and
// the bash names (bash, read_bash, write_bash, stop_bash, list_bash) of other
// platforms. A test sorts every name of that list into a category or a
// stays-on list (server/copilot-worker/copilot-session-tools.test.mjs).
const COPILOT_BUILTINS = Object.freeze({
  shell: Object.freeze([
    'bash', 'powershell', 'read_bash', 'write_bash', 'stop_bash', 'list_bash',
    'read_powershell', 'write_powershell', 'stop_powershell', 'list_powershell',
  ]),
  edit: Object.freeze(['create', 'edit', 'str_replace_editor', 'apply_patch']),
  read: Object.freeze(['view', 'grep', 'glob', 'semantic_code_search', 'lsp']),
  web: Object.freeze(['web_fetch', 'fetch_copilot_cli_documentation']),
  subagents: Object.freeze([
    'task', 'read_agent', 'write_agent', 'list_agents', 'run_dynamic_workflow', 'dynamic_workflows_manage',
    'send_inbox', 'read_inbox',
  ]),
  skills: Object.freeze(['skill']),
});

// The Cursor SDK's ToolName values (pinned 1.3.1), passed as disallowedTools.
// `fetch` is a protocol tool name outside that list which the SDK also takes:
// a second web-fetch path. "mcp" carries OAR's own tools and stays on; the SDK has no skills tool.
// Sub-agents started by "task" keep their own tools. "generateImage" writes
// its picture into the workspace, so it goes with edit.
const CURSOR_BUILTINS = Object.freeze({
  shell: Object.freeze(['shell']),
  edit: Object.freeze(['edit', 'delete', 'applyAgentDiff', 'generateImage']),
  read: Object.freeze(['read', 'grep', 'glob', 'ls', 'semSearch', 'readLints']),
  web: Object.freeze(['webSearch', 'webFetch', 'fetch']),
  subagents: Object.freeze(['task']),
});

// agy (Gemini on the Google AI plan) runs its own tools and asks per call;
// the gemini-plan worker matches a call by its ACP tool kind (a browser tool
// also by name), so the "names" of each category are those kinds. No
// sub-agents and no skills to switch.
export const GEMINI_PLAN_BUILTINS = Object.freeze({
  shell: Object.freeze(['execute']),
  edit: Object.freeze(['edit', 'delete', 'move']),
  read: Object.freeze(['read', 'search']),
  web: Object.freeze(['fetch', 'browser']),
});

// Codex (openai-codex) asks per command and per file change on app-server's
// approval requests; the worker declines them by category, so its "names"
// are those item types. Web search and sub-agents are no approval: the worker
// sets Codex's web_search config per builtin.web and its agents config per
// builtin.subagents. Its reads and skills are not switchable.
const OPENAI_CODEX_BUILTINS = Object.freeze({
  shell: Object.freeze(['commandExecution']),
  edit: Object.freeze(['fileChange']),
  web: Object.freeze(['webSearch']),
  subagents: Object.freeze(['collabAgentToolCall']),
});

export const BUILTIN_TOOL_NAMES = Object.freeze({
  claude: CLAUDE_BUILTINS,
  'claude-api': CLAUDE_BUILTINS,
  deepseek: CLAUDE_BUILTINS,
  'openai-api': CLAUDE_BUILTINS,
  gemini: CLAUDE_BUILTINS,
  github: COPILOT_BUILTINS,
  cursor: CURSOR_BUILTINS,
  'gemini-plan': GEMINI_PLAN_BUILTINS,
  'openai-codex': OPENAI_CODEX_BUILTINS,
  'codex-plan': OPENAI_CODEX_BUILTINS,
});

// The providers whose sessions run OAR's tools. Claude Cloud runs in
// Anthropic's sandbox and OpenAI sessions make images: neither has any.
const OAR_TOOL_PROVIDERS = Object.freeze(['claude', 'claude-api', 'deepseek', 'openai-api', 'gemini', 'gemini-plan', 'openai-codex', 'codex-plan', 'github', 'cursor', 'grok']);
export const SESSION_TOOL_PROVIDERS = OAR_TOOL_PROVIDERS;

const normalizeProvider = (provider) => String(provider || '').trim().toLowerCase();

/** The keys a provider's sessions can switch, in display order ([] for none). */
export function switchableToolKeys(provider) {
  const type = normalizeProvider(provider);
  if (!OAR_TOOL_PROVIDERS.includes(type)) return [];
  const builtins = BUILTIN_TOOL_NAMES[type] || {};
  return SESSION_TOOL_KEYS.filter((key) => !key.startsWith(BUILTIN_TOOL_PREFIX) || Object.hasOwn(builtins, key.slice(BUILTIN_TOOL_PREFIX.length)));
}

/** Whether a provider's sessions have a tool selection at all. */
export function providerHasSessionTools(provider) {
  return OAR_TOOL_PROVIDERS.includes(normalizeProvider(provider));
}

/** The built-in names a map turns off for a provider (for its worker). */
export function builtinToolNamesOff(provider, tools) {
  const builtins = BUILTIN_TOOL_NAMES[normalizeProvider(provider)] || {};
  return BUILTIN_TOOL_CATEGORIES
    .filter((category) => tools?.[`${BUILTIN_TOOL_PREFIX}${category}`] === false && Object.hasOwn(builtins, category))
    .flatMap((category) => builtins[category]);
}

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/**
 * Checks a map someone writes: known keys only, booleans only, and `null`
 * as well where `allowNull` (a default map, where null deletes the key).
 * Answers { ok: true, tools } with a fresh copy, or { ok: false, error }.
 */
export function validateToolsInput(value, { allowNull = false } = {}) {
  if (!isPlainObject(value)) return { ok: false, error: 'tools must be an object of tool keys' };
  const tools = {};
  for (const [key, flag] of Object.entries(value)) {
    if (!SESSION_TOOL_KEYS.includes(key) && !isMcpToolKey(key)) {
      return { ok: false, error: `unknown tool key "${key}"; known keys: ${SESSION_TOOL_KEYS.join(', ')}, and mcp.<name> for an MCP server` };
    }
    if (flag === null && allowNull) {
      tools[key] = null;
      continue;
    }
    if (typeof flag !== 'boolean') {
      return { ok: false, error: `tools.${key} must be true or false${allowNull ? ' (or null to clear it)' : ''}` };
    }
    tools[key] = flag;
  }
  return { ok: true, tools };
}

/**
 * A stored map as it is: its boolean entries, the keys of later versions
 * included. '' , bad JSON or anything else that is not a map reads {}.
 */
export function parseStoredTools(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return {};
    try { value = JSON.parse(raw); } catch { return {}; }
  }
  if (!isPlainObject(value)) return {};
  const out = {};
  for (const [key, flag] of Object.entries(value)) {
    if (typeof flag === 'boolean') out[key] = flag;
  }
  return out;
}

/** A session's write into its stored map: the keys named replace theirs, the others stay. */
export function mergeSessionTools(stored, patch) {
  return { ...parseStoredTools(stored), ...parseStoredTools(patch) };
}

/** A default map's write: true/false set a key, null deletes it (back to the next layer). */
export function mergeDefaultTools(stored, patch) {
  const next = parseStoredTools(stored);
  for (const [key, flag] of Object.entries(patch || {})) {
    if (flag === null) delete next[key];
    else if (typeof flag === 'boolean') next[key] = flag;
  }
  return next;
}

/** The `mcp.*` keys any of the maps names, sorted. */
const mcpKeysOf = (maps) => [...new Set(maps.flatMap((map) => (map ? Object.keys(map).filter(isMcpToolKey) : [])))].sort();

/** Each key's value and the layer it came from; an `mcp.*` key only where a layer turns it on. */
function resolveLayers(layers) {
  const tools = {};
  const sources = {};
  for (const key of SESSION_TOOL_KEYS) {
    const found = layers.find(({ map }) => typeof map?.[key] === 'boolean');
    tools[key] = found ? found.map[key] : BUILTIN_TOOL_DEFAULT;
    sources[key] = found ? found.source : 'builtin';
  }
  for (const key of mcpKeysOf(layers.map(({ map }) => map))) {
    const found = layers.find(({ map }) => typeof map?.[key] === 'boolean');
    if ((found ? found.map[key] : MCP_TOOL_KEY_DEFAULT) !== true) continue;
    tools[key] = true;
    sources[key] = found.source;
  }
  return { tools, sources };
}

const layersOf = ({ asked, providerDefault, globalDefault } = {}) => [
  { source: 'asked', map: asked ? parseStoredTools(asked) : null },
  { source: 'provider', map: providerDefault ? parseStoredTools(providerDefault) : null },
  { source: 'global', map: globalDefault ? parseStoredTools(globalDefault) : null },
];

/** The full map a new session is made with. */
export function resolveCreationTools(layers = {}) {
  return resolveLayers(layersOf(layers)).tools;
}

/** Which layer gave each key of resolveCreationTools: asked, provider, global or builtin. */
export function resolveCreationToolSources(layers = {}) {
  return resolveLayers(layersOf(layers)).sources;
}

/** What the defaults give now (no creator's choice): the ceiling and the UI's "differs from default". */
export function defaultTools({ providerDefault, globalDefault } = {}) {
  return resolveCreationTools({ providerDefault, globalDefault });
}

/** A session's effective map from its stored value: every known key, on where the map does not say; the `mcp.*` keys that are on. */
export function readSessionTools(toolsJson) {
  const stored = parseStoredTools(toolsJson);
  const tools = {};
  for (const key of SESSION_TOOL_KEYS) tools[key] = typeof stored[key] === 'boolean' ? stored[key] : BUILTIN_TOOL_DEFAULT;
  for (const key of mcpKeysOf([stored])) if (stored[key] === true) tools[key] = true;
  return tools;
}

/** Whether two maps give the same tools, the `mcp.*` keys included (null = every tool on, no server). */
export function sameToolsMap(a, b) {
  const left = readSessionTools(a ?? '');
  const right = readSessionTools(b ?? '');
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => left[key] === right[key]);
}

/** The keys a map turns off, in display order. */
export function toolKeysOff(tools) {
  return SESSION_TOOL_KEYS.filter((key) => tools?.[key] === false);
}

// ─── Agents: create_session / update_session `tools` ────────────────────────

/** The code an agent's selection above the target relay's defaults is refused with (403). */
export const TOOL_ABOVE_DEFAULT_CODE = 'TOOL_ABOVE_DEFAULT';

/** The code of an agent's `tools` that is not a selection (400). */
export const TOOLS_INVALID_CODE = 'TOOLS_INVALID';

/** An agent's `tools` value that makes a session's map what the defaults give now. */
export const SESSION_TOOLS_DEFAULT = 'default';

/**
 * An agent's `tools` argument: "default", or a map of known keys to true,
 * false or null (null: that key as the defaults give it). Answers
 * { ok: true, tools } ("default" or a fresh map) or { ok: false, error }.
 */
export function readAgentToolsArgument(value) {
  if (typeof value === 'string' && value.trim().toLowerCase() === SESSION_TOOLS_DEFAULT) return { ok: true, tools: SESSION_TOOLS_DEFAULT };
  if (!isPlainObject(value)) {
    return { ok: false, error: `tools must be "${SESSION_TOOLS_DEFAULT}" or an object of tool keys (${SESSION_TOOL_KEYS.join(', ')}) set to true, false or null (the default), and mcp.<name> for an MCP server` };
  }
  return validateToolsInput(value, { allowNull: true });
}

/**
 * The ceiling: the keys an agent's selection turns on where the target
 * relay's defaults (`defaults`, a full map) give off. "default" and null
 * never go above them, false never does.
 */
export function toolKeysAboveDefault(tools, defaults) {
  if (!isPlainObject(tools)) return [];
  return [
    ...SESSION_TOOL_KEYS.filter((key) => tools[key] === true && defaults?.[key] !== true),
    ...Object.keys(tools).filter((key) => isMcpToolKey(key) && tools[key] === true && defaults?.[key] !== true).sort(),
  ];
}

/** A session's map after an agent's write: "default" the defaults, null a key's default, true or false as named. */
export function applyAgentTools(stored, tools, defaults) {
  const next = parseStoredTools(stored);
  if (tools === SESSION_TOOLS_DEFAULT) {
    // An MCP server the defaults do not turn on is off again.
    for (const key of Object.keys(next)) if (isMcpToolKey(key)) delete next[key];
    return { ...next, ...parseStoredTools(defaults) };
  }
  for (const [key, flag] of Object.entries(tools || {})) {
    if (flag === null) next[key] = isMcpToolKey(key) ? defaults?.[key] === true : defaults?.[key] !== false;
    else if (typeof flag === 'boolean') next[key] = flag;
  }
  return next;
}

/** The keys an agent named that a provider's sessions cannot switch (stored, but they change nothing there). */
export function toolKeysIgnored(provider, tools) {
  if (!isPlainObject(tools)) return [];
  const switchable = switchableToolKeys(provider);
  return SESSION_TOOL_KEYS.filter((key) => Object.hasOwn(tools, key) && !switchable.includes(key));
}

// Who set a session's map last, when an agent did: kept in the stored map
// under this entry, which is no tool key and no boolean, so every reader of
// the map passes it over and the owner's next write drops it.
export const SESSION_TOOLS_SET_BY_FIELD = '@setBy';
const SET_BY_TEXT_MAX = 200;

/** `{ title, session, relay?, at }` from what an agent's request states, or null. */
export function toolsSetByEntry({ title, session, relay = '', at = new Date().toISOString() } = {}) {
  const clip = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, SET_BY_TEXT_MAX);
  if (!clip(title) && !clip(session)) return null;
  return { title: clip(title) || null, session: clip(session) || null, ...(clip(relay) ? { relay: clip(relay) } : {}), at: clip(at) };
}

/** Who set a stored map, or null (the owner, the defaults, or nobody yet). */
export function readToolsSetBy(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try { value = JSON.parse(raw); } catch { return null; }
  }
  const entry = isPlainObject(value) ? value[SESSION_TOOLS_SET_BY_FIELD] : null;
  return isPlainObject(entry) ? toolsSetByEntry(entry) : null;
}

/** The stored text of a map, with who set it when an agent did. */
export function storedToolsJson(tools, setBy = null) {
  return JSON.stringify({ ...parseStoredTools(tools), ...(setBy ? { [SESSION_TOOLS_SET_BY_FIELD]: setBy } : {}) });
}

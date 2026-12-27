// The config.toml OAR writes into a conversation's CODEX_HOME before each
// spawn: the whole file, never merged with anything, and app-server runs with
// --strict-config, so a key this Codex version does not know stops it instead
// of being ignored. Every key below was checked against the pinned 0.174.0
// (`app-server --strict-config --print-startup-config`).
//
// What it fixes, besides the model provider:
//   - Codex's only provider is OAR's loopback tap (`oar`); the OpenAI key
//     never reaches Codex. The tap token is not in this file and not in
//     Codex's env: the worker sends it in thread/start's and thread/resume's
//     config (codexThreadConfig), which Codex keeps in memory only (proved
//     with the pinned build: no file of the home holds it afterwards). No
//     ChatGPT login: the credential store is ephemeral (no auth.json), MCP
//     OAuth credentials go to a file, never the keyring. (Key mode; plan
//     mode, the ChatGPT sign-in in the shared plan home, is buildCodexConfig's
//     `mode: 'plan'`.)
//   - Off: analytics, feedback, otel export, the update check, plugins, apps,
//     image generation, the in-app voice, browser, dictation and update
//     features, browser and computer use, the background daemon and its
//     updates, remote and shared plugins, skill dependency installs, hooks,
//     memories, the guardian (Codex's own reviewer would otherwise answer
//     approvals that OAR's policy must answer), unbounded connection retries
//     and request compression (the tap reads the request).
//   - History persistence none; the shell environment of the agent's own
//     commands keeps the defaults' exclusion of *KEY*, *TOKEN*, *SECRET* and
//     drops OAR_*, OPENAI_* and CODEX_* on top.
//   - Web search only when the session's builtin.web key is on, sub-agents
//     ([agents] enabled) only with builtin.subagents.

// The env name Codex would read the token from with `tokenVia: 'env'` (the
// fallback; by default the token travels in the thread config instead).
export const CODEX_TAP_TOKEN_ENV = 'OAR_CODEX_TAP_TOKEN';
export const CODEX_TAP_TOKEN_CONFIG_KEY = 'model_providers.oar.experimental_bearer_token';
export const CODEX_PROVIDER_NAME = 'oar';
// OpenAI prices a request above 272K input tokens at the long-context rate;
// auto-compaction stays below that.
export const CODEX_AUTO_COMPACT_CAP = 260_000;

export const CODEX_FEATURES_OFF = Object.freeze([
  'plugins', 'apps', 'image_generation',
  'in_app_updates', 'in_app_voice', 'in_app_dictation', 'in_app_browser', 'in_app_chat', 'in_app_local_automation',
  'browser_use', 'browser_use_external', 'computer_use',
  'daemon_auto_start', 'daemon_updates', 'remote_plugin', 'plugin_sharing', 'recommended_plugins',
  'skill_mcp_dependency_install', 'guardian_approval', 'hooks', 'memories',
  'unbounded_connection_retries', 'enable_request_compression',
]);

export const CODEX_SHELL_EXCLUDES = Object.freeze(['OAR_*', 'OPENAI_*', 'CODEX_*']);

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/** A TOML basic string: quotes, backslashes and control characters escaped. */
export function tomlString(value) {
  let out = '"';
  for (const ch of String(value)) {
    const code = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

function tomlKey(key) {
  return BARE_KEY.test(key) ? key : tomlString(key);
}

function tomlValue(value) {
  if (typeof value === 'string') return tomlString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('codex config: a number must be finite');
    return Number.isInteger(value) ? String(value) : String(value);
  }
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(', ')}]`;
  throw new Error(`codex config: no TOML form for ${typeof value}`);
}

const isTable = (value) => value && typeof value === 'object' && !Array.isArray(value);

/**
 * TOML for a plain object: scalars and arrays first, then each nested object
 * as a [table] (dotted headers for nesting). Keys keep their order.
 */
export function toToml(object) {
  const lines = [];
  const emit = (table, prefix) => {
    const scalars = Object.entries(table).filter(([, value]) => value !== undefined && !isTable(value));
    const tables = Object.entries(table).filter(([, value]) => isTable(value));
    if (prefix.length && (scalars.length || !tables.length)) {
      if (lines.length) lines.push('');
      lines.push(`[${prefix.map(tomlKey).join('.')}]`);
    }
    for (const [key, value] of scalars) lines.push(`${tomlKey(key)} = ${tomlValue(value)}`);
    for (const [key, value] of tables) emit(value, [...prefix, key]);
  };
  emit(object, []);
  return `${lines.join('\n')}\n`;
}

/**
 * The config object for one conversation's app-server.
 * @param {object} opts
 * @param {number} opts.tapPort the worker's tap port on 127.0.0.1
 * @param {string} [opts.model] default model (each turn names its own)
 * @param {boolean} [opts.webSearch] builtin.web
 * @param {boolean} [opts.subagents] builtin.subagents
 * @param {number} [opts.autoCompactTokens] OAR's auto-compact window for the chat (capped)
 * @param {'config'|'env'} [opts.tokenVia] where Codex takes the tap token from
 * @param {'key'|'plan'} [opts.mode] 'key' (default): the `oar` tap provider,
 *   no login. 'plan' (the ChatGPT plan's shared home, codex-account.mjs):
 *   Codex's built-in `openai` provider (no model_provider key, no tap, no
 *   port), the ChatGPT sign-in in auth.json (file store: no keyring on
 *   servers, no DPAPI user key under Windows S4U) and only that sign-in
 *   (forced_login_method). Everything else as in key mode; per-chat values
 *   travel in thread/start's config because the file is shared.
 */
export function buildCodexConfig({
  tapPort,
  model = '',
  webSearch = false,
  subagents = false,
  autoCompactTokens = 0,
  tokenVia = 'config',
  mode = 'key',
} = {}) {
  if (mode !== 'key' && mode !== 'plan') throw new Error('codex config: mode must be key or plan');
  const plan = mode === 'plan';
  const port = Number(tapPort);
  if (!plan && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('codex config: a tap port is required');
  const compact = Number(autoCompactTokens) > 0 ? Math.min(Math.floor(Number(autoCompactTokens)), CODEX_AUTO_COMPACT_CAP) : CODEX_AUTO_COMPACT_CAP;
  const features = Object.fromEntries(CODEX_FEATURES_OFF.map((name) => [name, false]));
  return {
    ...(model ? { model: String(model) } : {}),
    ...(plan
      ? { cli_auth_credentials_store: 'file', forced_login_method: 'chatgpt' }
      : { model_provider: CODEX_PROVIDER_NAME, cli_auth_credentials_store: 'ephemeral' }),
    mcp_oauth_credentials_store: 'file',
    check_for_update_on_startup: false,
    // Approvals go to OAR (the client), never to Codex's own reviewer.
    approvals_reviewer: 'user',
    web_search: webSearch === true ? 'live' : 'disabled',
    model_auto_compact_token_limit: compact,
    history: { persistence: 'none' },
    analytics: { enabled: false },
    feedback: { enabled: false },
    otel: { exporter: 'none', trace_exporter: 'none', metrics_exporter: 'none', log_user_prompt: false },
    features,
    agents: { enabled: subagents === true },
    shell_environment_policy: {
      inherit: 'core',
      ignore_default_excludes: false,
      exclude: [...CODEX_SHELL_EXCLUDES],
    },
    ...(plan ? {} : { model_providers: {
      [CODEX_PROVIDER_NAME]: {
        name: 'OAR',
        base_url: `http://127.0.0.1:${port}/v1`,
        wire_api: 'responses',
        ...(tokenVia === 'env' ? { env_key: CODEX_TAP_TOKEN_ENV } : {}),
        requires_openai_auth: false,
        supports_websockets: false,
        request_max_retries: 2,
        stream_max_retries: 2,
        capabilities: { remote_compaction: 'v2' },
      },
    } }),
  };
}

/** The config.toml text for buildCodexConfig's options. */
export function codexConfigToml(options) {
  const whose = options?.mode === 'plan' ? 'the ChatGPT plan\'s Codex (account host and plan chats)' : 'this chat\'s Codex';
  return `# Written by OAR before each start of ${whose}; changes are overwritten.\n${toToml(buildCodexConfig(options))}`;
}

/**
 * The per-thread config the worker sends with thread/start and thread/resume:
 * the tap token (in Codex's memory only) and what else belongs to one thread
 * (MCP servers, C2). Never written to a file. `mode` 'plan': no token
 * (codex-plan has no tap); the per-chat values the shared plan config.toml
 * cannot hold (web search, sub-agents) travel here instead.
 */
export function codexThreadConfig({ tapToken, extra = {}, mode = 'key' } = {}) {
  if (mode === 'plan') {
    const { [CODEX_TAP_TOKEN_CONFIG_KEY]: _dropped, ...rest } = extra || {};
    return rest;
  }
  const token = String(tapToken || '');
  if (token.length < 16) throw new Error('codex config: a tap token is required');
  return { ...extra, [CODEX_TAP_TOKEN_CONFIG_KEY]: token };
}

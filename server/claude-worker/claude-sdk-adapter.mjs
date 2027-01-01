import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { loadAgentSdk } from '../agent-sdk-loader.mjs';

import { formatClaudeBackgroundCommandLimitLabel } from '../../shared/claude-background-command-limit.mjs';
import { safeFolderForDelete } from '../../shared/claude-safe-folders.mjs';
import { parseThinkingDisplay } from '../../shared/claude-thinking.mjs';
import { DEFAULT_QUESTION_TIMEOUT_MS } from '../../shared/question-timeout.mjs';
import { PERSON_ONLY_QUESTION_SOURCE, SENSITIVE_FILE_QUESTION_KIND } from '../../shared/relay-asks.mjs';
import { withAgentTokenEnv } from '../../shared/relay-credentials.mjs';
import { MATH_INSTRUCTION_TEXT } from '../../shared/math-instructions.mjs';
import { MEDIA_EMBED_INSTRUCTION_TEXT } from '../../shared/media-embed-instructions.mjs';
import { REMOTE_RELAY_TOOL_CALL_TIMEOUT_MS } from '../../shared/remote-relay-tool-core.mjs';
import {
  IMPORT_GIT_CONFIG_OVERRIDES,
  IMPORT_SESSION_REASON,
  importGitEnv,
  importToolDecision,
} from '../../shared/import-session-guard.mjs';
import { createPreviewToolDefinition } from './claude-preview-tool.mjs';
import { createRemoteRelayToolDefinition } from './claude-remote-relay-tool.mjs';
import { createStepMcpServer, decisionSessionOptions } from './claude-decision-tools.mjs';
import { claudeToolSelection, guardCanUseTool } from './claude-session-tools.mjs';
import { claudeGatewayMcpServers, guardGatewayServersOff, withGatewayMcpServers } from './claude-mcp-servers.mjs';
import { mcpServersOn } from '../../shared/mcp-wiring.mjs';
import { watchCliChild } from './claude-cli-process.mjs';
import { CLAUDE_LIVE_FLAG_SETTINGS_CODE, CLAUDE_LIVE_FLAG_SETTINGS_GUIDANCE } from './claude-turn-failure.mjs';

// The SDK the relay installed for this worker (agent-sdk-loader.mjs).
const { createSdkMcpServer, query } = await loadAgentSdk('claude');

export { CLAUDE_LIVE_FLAG_SETTINGS_CODE };

// The name the in-process MCP server is registered under; it prefixes every
// tool it carries on the wire (`mcp__relay__preview`, `mcp__relay__relay_tool`).
export const RELAY_MCP_SERVER_NAME = 'relay';

// The per-server tool-call timeout the CLI applies to the relay's tools.
// Measured against CLI 2.1.283: an SDK server's calls are bounded by this
// value, else by the MCP_TOOL_TIMEOUT environment variable, else by 1e8 ms —
// and SDK servers are exempt from the idle timeout. Pinning it here keeps a
// host-wide MCP_TOOL_TIMEOUT (set for some other server) from cutting off a
// relay_tool wait: those run up to wait_seconds (≤ 600 s) plus however long
// an approval card sits unanswered.
export const RELAY_MCP_TOOL_TIMEOUT_MS = REMOTE_RELAY_TOOL_CALL_TIMEOUT_MS;

const MODE_SYSTEM_PROMPT_APPEND = {
  ask: 'Prioritize clarification questions (AskUserQuestion) before implementation work; do not make broad assumptions when a question would materially change the result.',
  autopilot: 'Keep moving unless user input is truly blocking; avoid unnecessary questions.',
};

const CLAUDE_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

// Relay sentinel for the SDK's session-scoped `ultracode` settings flag
// (xhigh effort plus standing workflow orchestration). It arrives on the same
// `reasoningEffort` wire field as real effort levels but must never be sent
// as an `effort`/`effortLevel` value — the CLI's schema silently discards
// unknown levels. `claudeUltracodeFlagSettings` is the translation.
export const CLAUDE_ULTRACODE_EFFORT = 'ultracode';

export function normalizeClaudeEffort(value) {
  const effort = String(value || '').trim().toLowerCase();
  if (effort === CLAUDE_ULTRACODE_EFFORT) return effort;
  return CLAUDE_EFFORT_LEVELS.has(effort) ? effort : '';
}

/**
 * The flag-settings payload that moves a live session into or out of
 * ultracode. `enableWorkflows` is explicit because the worker loads no
 * filesystem settings, so nothing else would switch the feature on; the
 * effort is pinned to xhigh (what the flag implies) rather than left to the
 * flag layer's previous `effortLevel`, so enabling ultracode always lands on
 * the same tier regardless of adapt history. Leaving ultracode clears both
 * flags back to their defaults alongside the newly requested effort.
 */
export function claudeUltracodeFlagSettings(effort) {
  if (effort === CLAUDE_ULTRACODE_EFFORT) {
    return { ultracode: true, enableWorkflows: true, effortLevel: 'xhigh' };
  }
  return { ultracode: null, enableWorkflows: null, effortLevel: effort || null };
}

/**
 * The flag-settings payload that pins (or clears) `alwaysThinkingEnabled` on a
 * live session.
 *
 * Probed 2026-08-26 (CLI 2.1.226): the CLI honors this key at SPAWN in both
 * directions, and mid-session only in the ENABLING direction — a mid-session
 * `false` is accepted and **silently ignored**; thinking keeps running and
 * stays visible. `adaptProcess` therefore only calls this for `true`, and
 * leaves a disable for the next spawn to apply. Do not "fix" that guard:
 * calling this with `false` doesn't fail, it lies.
 */
export function claudeThinkingFlagSettings(thinkingEnabled) {
  return { alwaysThinkingEnabled: strictThinkingEnabled(thinkingEnabled) };
}

/**
 * true / false / null(=say nothing), with NO relay default applied.
 *
 * The adapter stays mechanical on purpose: the "unset means on" policy lives
 * in `shared/claude-thinking.mjs` and is resolved by the relay before the
 * value ever gets here. If this used `parseThinkingEnabled` instead, its
 * default would fire for a caller that passed nothing and pin
 * `alwaysThinkingEnabled` on every spawn — including the ones that mean to
 * leave the key out entirely.
 */
function strictThinkingEnabled(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

/** A token count, or null for Auto. Junk is Auto, never a pinned window. */
export function normalizeAutoCompactWindow(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.round(numeric);
}

/**
 * The single `settings` object a spawn gets. Both the ultracode flags and the
 * auto-compact window live in `Settings`, so they must be merged here — two
 * spreads of `settings` in the options literal would silently clobber each
 * other. Returns null when nothing needs to be set.
 */
export function claudeSpawnSettings({ ultracode = false, autoCompactWindow = null, thinkingEnabled = null, attribution = null } = {}) {
  const window = normalizeAutoCompactWindow(autoCompactWindow);
  const thinking = strictThinkingEnabled(thinkingEnabled);
  const settings = {
    ...(ultracode ? { ultracode: true, enableWorkflows: true } : {}),
    ...(window !== null ? { autoCompactWindow: window } : {}),
    // null means OMIT the key. The relay always resolves to true/false
    // before spawning (its default is on), so in practice the key is always
    // present; the omit path exists for direct callers that mean to say
    // nothing.
    ...(thinking !== null ? { alwaysThinkingEnabled: thinking } : {}),
    // What commits and PRs say (shared/claude-attribution.mjs). null is
    // vanilla: the key is left out and the CLI uses its own.
    ...(attribution && typeof attribution === 'object' ? { attribution } : {}),
  };
  return Object.keys(settings).length ? settings : null;
}

/**
 * The spawn's `settings` with a backend's flag settings on top: null when
 * neither has anything, the relay's object untouched when the backend has
 * nothing to add. `env` is merged by name, so neither side drops the other's
 * variables.
 */
export function mergeSpawnSettings(spawnSettings, backendSettings) {
  const own = spawnSettings && typeof spawnSettings === 'object' ? spawnSettings : null;
  const extra = backendSettings && typeof backendSettings === 'object' && Object.keys(backendSettings).length
    ? backendSettings
    : null;
  if (!extra) return own;
  const merged = { ...(own || {}), ...extra };
  if (own?.env || extra.env) merged.env = { ...(own?.env || {}), ...(extra.env || {}) };
  return merged;
}

/**
 * Live twin of the attribution spawn setting, for a value (OAR or off). A
 * running CLI takes a new text through the flag layer (it arrives as a fresh
 * system-reminder on the next user turn) but cannot UNSET a value it was
 * spawned with — `{}`, `null` and `true` all leave the spawn-time text in
 * force (wire-logged probe, 2026-10-01). Back to vanilla therefore means a
 * fresh process without the key; the session runner does that.
 */
export function claudeAttributionFlagSettings(attribution) {
  return { attribution: attribution && typeof attribution === 'object' ? attribution : { commit: '', pr: '', sessionUrl: false } };
}

export function permissionModeForRelayMode(relayMode) {
  const mode = String(relayMode || 'agent').trim().toLowerCase();
  if (mode === 'plan') return 'plan';
  return 'default';
}

// Bash timeouts the CLI reads from its environment (measured against CLI
// 2.1.292). BASH_DEFAULT_TIMEOUT_MS is the only lever on the background
// default (`max(30 min, BASH_DEFAULT_TIMEOUT_MS)`), but it also becomes the
// foreground default; CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS therefore caps a
// main-agent foreground command at 2 min and then moves it to the background
// instead of letting it block the turn. BASH_MAX_TIMEOUT_MS lifts the ceiling
// an explicit `timeout` may ask for (foreground and background) to 8 h.
// Commands that start with `sleep` are never moved to the background by the
// CLI, and subagents get no auto-background; both run in the foreground for
// up to the default.
export const CLAUDE_BASH_MAX_TIMEOUT_MS = 8 * 3_600_000;
export const CLAUDE_AUTO_BACKGROUND_TIMEOUT_MS = 120_000;

/**
 * The environment a Claude CLI spawn gets, or null to inherit the worker's
 * own. `env` REPLACES the subprocess environment in the SDK, so the base is
 * spread in.
 */
export function claudeSpawnEnv({ backgroundCommandLimitMs = null, baseEnv = process.env } = {}) {
  const limit = Number(backgroundCommandLimitMs);
  if (backgroundCommandLimitMs === null || !Number.isFinite(limit) || limit <= 0) return null;
  return {
    ...baseEnv,
    BASH_DEFAULT_TIMEOUT_MS: String(Math.round(limit)),
    BASH_MAX_TIMEOUT_MS: String(Math.max(CLAUDE_BASH_MAX_TIMEOUT_MS, Math.round(limit))),
    CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS: String(CLAUDE_AUTO_BACKGROUND_TIMEOUT_MS),
  };
}

/** How to run long commands, with the session's limit when it is known. */
export function longCommandInstructionText(backgroundCommandLimitMs = null) {
  const limit = Number(backgroundCommandLimitMs);
  const known = backgroundCommandLimitMs !== null && Number.isFinite(limit) && limit > 0;
  const limitClause = known
    ? `Background Bash commands are stopped after ${formatClaudeBackgroundCommandLimitLabel(limit / 60_000)} unless you pass a longer timeout (up to 8 h); `
    : 'For long background Bash commands, ';
  return `${limitClause}write the full output to a log file instead of piping it into tail or head, `
    + 'since the pipe holds the output back and loses it if the command is stopped. '
    + 'Start runs that must survive a session restart detached with nohup and a log file.';
}

export function systemPromptForRelayMode(relayMode, { backgroundCommandLimitMs = null } = {}) {
  const mode = String(relayMode || 'agent').trim().toLowerCase();
  // The media-embed capability rides every session — unlike the mode nudges it
  // is renderer knowledge the model cannot discover any other way; so is the
  // notation the web app renders formulas from. The long command note rides
  // every session too: the limit is the relay's setting.
  const append = [
    MEDIA_EMBED_INSTRUCTION_TEXT,
    MATH_INSTRUCTION_TEXT,
    longCommandInstructionText(backgroundCommandLimitMs),
    MODE_SYSTEM_PROMPT_APPEND[mode],
  ]
    .filter(Boolean)
    .join('\n\n');
  return {
    type: 'preset',
    preset: 'claude_code',
    append,
  };
}

/**
 * The in-process MCP server carrying the relay's own tools, running inside the
 * worker rather than as a child process. It is registered on every session:
 * the worker cannot see whether the relay's preview lane is enabled, and a
 * disabled lane answers the tool call with a refusal the model can relay,
 * which beats inventing a capability flag to plumb through the delivery
 * payload. `getConversationId` is called per tool call because a process
 * outlives the turn it was spawned for.
 *
 * `relay_tool` is registered on every session too: the relay refuses what
 * this relay's pairings and settings do not allow, call by call, so the tool
 * list never depends on an answer the relay gave when the CLI started.
 *
 * `tools` names the ones the session's tool selection leaves on
 * (claude-session-tools.mjs); with none there is no server (null).
 */
export function createRelayMcpServer({ api, getConversationId, dbg, tools = ['preview', 'relay_tool'] } = {}) {
  const definitions = [
    tools.includes('preview') ? createPreviewToolDefinition({ api, getConversationId, dbg }) : null,
    tools.includes('relay_tool') ? createRemoteRelayToolDefinition({ api, getConversationId, dbg }) : null,
  ].filter(Boolean);
  if (!definitions.length) return null;
  return createSdkMcpServer({
    name: RELAY_MCP_SERVER_NAME,
    timeout: RELAY_MCP_TOOL_TIMEOUT_MS,
    tools: definitions,
  });
}

/**
 * A user-message stream the session process feeds for the whole life of the
 * CLI process: each `push(content)` becomes one user turn, and the stream
 * only ends on `end()` — which is what lets the CLI exit. The CLI begins
 * shutting down as soon as the input stream ends and the pending result is
 * emitted, which also closes the control transport (canUseTool, context
 * usage), so the session process keeps this open while background tasks or
 * queued continuations still need the process alive.
 *
 * `held`: nothing is sent until `release()` (the messages pushed meanwhile
 * wait in order). `fail(error)` instead makes the stream throw it, which the
 * SDK answers by aborting the query; nothing held is ever sent, and neither
 * is it when the stream ends while still held.
 */
function createPushableUserMessageStream({ held = false } = {}) {
  const queued = [];
  let wake = null;
  let ended = false;
  let holding = held;
  let failure = null;
  async function* stream() {
    for (;;) {
      if (failure) throw failure;
      if (!holding) {
        while (queued.length && !failure) yield queued.shift();
        if (failure) continue;
      }
      if (ended) return;
      await new Promise((resolve) => { wake = resolve; });
      wake = null;
    }
  }
  return {
    stream: stream(),
    push(content) {
      if (ended) throw new Error('user message stream already ended');
      queued.push({
        type: 'user',
        message: { role: 'user', content },
        parent_tool_use_id: null,
      });
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    release() {
      holding = false;
      wake?.();
    },
    fail(error) {
      failure = error;
      wake?.();
    },
  };
}

/** Every string in a settings object, for taking them out of a text. */
function settingsStrings(value, found = []) {
  if (typeof value === 'string') {
    if (value) found.push(value);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) settingsStrings(item, found);
  }
  return found;
}

/**
 * The blanked keys of a backend's live flag settings (top-level and `env`
 * values that are ''), for the spawn's `settings` too: an empty value holds
 * no secret, and the CLI acts on some settings at startup, before the live
 * ones land (it runs a folder's apiKeyHelper then; CLI 2.1.304,
 * scripts/deepseek-cli-proof.mjs). Null when there is none.
 */
function liveSettingsBlanks(live) {
  if (!live) return null;
  const blanks = {};
  for (const [key, value] of Object.entries(live)) {
    if (value === '') blanks[key] = '';
  }
  const env = Object.entries(live.env && typeof live.env === 'object' ? live.env : {}).filter(([, value]) => value === '');
  if (env.length) blanks.env = Object.fromEntries(env);
  return Object.keys(blanks).length ? blanks : null;
}

/**
 * A backend's flag settings for an import spawn: without the backend's
 * `disableAllHooks`, which would drop the import hold's own PreToolUse hook.
 * The ban guards against the user's and the folder's hooks, and an import
 * spawn loads no settings file (settingSources: []), so none of those load.
 */
function withImportHooks(settings, importSpawn) {
  if (!importSpawn || !settings || typeof settings !== 'object' || !('disableAllHooks' in settings)) return settings;
  const kept = { ...settings };
  delete kept.disableAllHooks;
  return kept;
}

/** The spawn's `settings` with the live settings' blanks on top. */
function withLiveSettingsBlanks(spawnSettings, live) {
  const blanks = liveSettingsBlanks(live);
  if (!blanks) return spawnSettings;
  const settings = { ...(spawnSettings || {}), ...blanks };
  if (spawnSettings?.env || blanks.env) settings.env = { ...(spawnSettings?.env || {}), ...(blanks.env || {}) };
  return settings;
}

/**
 * How long the CLI may take to answer a backend's live flag settings (ms).
 * It answers in well under a second (CLI 2.1.304); one that never does fails
 * the turn like a refusal, and the held message is never sent.
 */
export const LIVE_FLAG_SETTINGS_TIMEOUT_MS = 60_000;

/**
 * The Error a spawn fails with when the CLI refused its live flag settings.
 * The message names no value; `detail` is the CLI's own words with every
 * value of the settings taken out.
 */
function liveFlagSettingsError(cause, settings, label = '') {
  const error = new Error(
    `Claude Code did not take the ${label ? `${label} ` : ''}connection settings before the first message, so nothing was sent.`,
  );
  error.code = CLAUDE_LIVE_FLAG_SETTINGS_CODE;
  error.guidance = CLAUDE_LIVE_FLAG_SETTINGS_GUIDANCE;
  let detail = String(cause?.message || cause || '');
  for (const value of settingsStrings(settings).sort((a, b) => b.length - a.length)) {
    detail = detail.split(value).join('[redacted]');
  }
  error.detail = detail.slice(0, 200);
  return error;
}

/**
 * The only module that imports `@anthropic-ai/claude-agent-sdk`.
 *
 * Starts one persistent streaming-input `query()` — the CLI process that
 * carries a whole relay session: the first user turn, any user turns pushed
 * later, and the background-task continuation turns the CLI dequeues on its
 * own. Returns the SDK `Query` async iterable with two extra methods:
 * `pushUserMessage(content)` to feed another turn and `endInput()` to let the
 * process exit once its current work drains.
 */
export function startClaudeSession({
  content,
  cwd,
  model = '',
  resume = '',
  relayMode = 'agent',
  reasoningEffort = '',
  autoCompactWindow = null,
  thinkingEnabled = null,
  attribution = null,
  // How long a backgrounded Bash command may run without its own timeout
  // (ms, the relay's setting); null leaves the CLI's defaults and the
  // worker's environment alone.
  backgroundCommandLimitMs = null,
  thinkingDisplay = '',
  abortController,
  canUseTool,
  pathToClaudeCodeExecutable = '',
  api = null,
  getConversationId = () => '',
  // Whether the session is a read-only import right now (the latest delivery
  // says so); read on every tool call by the PreToolUse hook. Null: no hook.
  readOnlyImport = null,
  // Another endpoint for the CLI (null = Anthropic through the host's Claude
  // login): it builds the CLI's environment and maps model and effort into
  // its terms (../deepseek-worker/deepseek-claude-backend.mjs).
  backend = null,
  // A step_result-only session (claude-decision-tools.mjs): 'decision'
  // or 'none', and the API client on its step token (null: no tool at all).
  toolsPolicy = '',
  stepApi = null,
  // The session's tool selection (claude-session-tools.mjs; null: every
  // tool on). A policy session ignores it.
  sessionTools = null,
  // The MCP servers it has on, through the relay's gateway ({ url, token,
  // servers } or null; claude-mcp-servers.mjs), and the selection as it is
  // now (a server switched off before the respawn is refused at once).
  mcpGateway = null,
  getLiveSessionTools = null,
  liveFlagSettingsTimeoutMs = LIVE_FLAG_SETTINGS_TIMEOUT_MS,
  queryImpl = query,
  // Windows only: which child process the CLI is (claude-cli-process.mjs).
  platform = process.platform,
  watchCliChildImpl = watchCliChild,
  dbg = () => {},
} = {}) {
  const normalizedModel = String(model || '').trim().toLowerCase();
  // The first delivery sets the import flag before it spawns (claude-session-process).
  const importSpawn = typeof readOnlyImport === 'function' && readOnlyImport() === true;
  // A backend on Claude's own models (the Claude API backend) takes the
  // model and the effort exactly as Claude does; only another provider's
  // backend maps them into its terms.
  const modelBackend = backend && backend.claudeModels !== true ? backend : null;
  const effort = modelBackend ? '' : normalizeClaudeEffort(reasoningEffort);
  const ultracode = effort === CLAUDE_ULTRACODE_EFFORT;
  const effortOption = modelBackend ? modelBackend.effortOption(reasoningEffort) : (ultracode ? 'xhigh' : effort);
  const cliModel = modelBackend ? modelBackend.cliModel(model) : String(model || '').trim();
  // Spawn-time twin of the flag-settings helpers: the settings layer is the
  // only way to hand a fresh CLI the session-scoped ultracode flag, the
  // auto-compact window and the thinking pin, and all three share one
  // `settings` object. A backend's own pins (no hooks for both, the Claude
  // API backend's endpoint and blanked credentials) join them; theirs win a
  // clash.
  const spawnSettings = mergeSpawnSettings(
    claudeSpawnSettings({ ultracode, autoCompactWindow, thinkingEnabled, attribution }),
    withImportHooks(typeof backend?.flagSettings === 'function' ? backend.flagSettings() : null, importSpawn),
  );
  // Relay tools need the worker's authenticated API helper; a caller that
  // passes none (tests, probes) gets a session without them.
  // A policy session's options replace all three below (decisionSessionOptions).
  const selection = claudeToolSelection(sessionTools, { serverName: RELAY_MCP_SERVER_NAME });
  const relayMcpServer = typeof api === 'function' && !toolsPolicy
    ? createRelayMcpServer({ api, getConversationId, dbg, tools: selection.oarTools })
    : null;
  // Gateway entries for the servers on in the selection; none in a policy session (its own wiring).
  const mcpOn = new Set(mcpServersOn(sessionTools));
  const gatewayServers = !toolsPolicy && mcpGateway && mcpOn.size
    ? claudeGatewayMcpServers({ url: mcpGateway.url, token: mcpGateway.token, servers: (mcpGateway.servers || []).filter((server) => mcpOn.has(server.name)) })
    : {};
  const guardedCanUseTool = guardGatewayServersOff(guardCanUseTool(canUseTool, selection.refused), Object.keys(gatewayServers), getLiveSessionTools);
  // A backend's CLI always gets an environment of its own: the worker's
  // carries the backend's secret and maybe the host's Anthropic settings.
  // The model goes in as well: the backend pins Claude Code's model aliases to
  // it, so a sub-agent asked for as "opus" runs on the session's model. The
  // Bash limits go on top: the backend drops a host session's Bash cap, not
  // the relay's own.
  const backendEnv = backend ? backend.spawnEnv(process.env, { effort: reasoningEffort, model }) : null;
  const limitEnv = claudeSpawnEnv({ backgroundCommandLimitMs, baseEnv: backendEnv || process.env });
  // The session's agent token: a backend's environment leaves out the
  // relay's OAR_* variables, the token among them, and gets it back here.
  const env = withAgentTokenEnv(limitEnv || backendEnv, process.env);
  // A backend's pins that may not go on the command line (a key): `settings`
  // below is the CLI's `--settings` argument, which other users of the host
  // can read. These go into the same flag layer over the control channel
  // (stdin), and no user message is sent before the CLI has taken them: the
  // first API request of the process comes after (measured on CLI 2.1.304,
  // the CLI proofs in scripts/). The layer outranks the user's, the
  // project's and the local settings and holds through their reloads and
  // through later applyFlagSettings calls of other keys. A refusal ends the
  // process before anything is sent (CLAUDE_LIVE_FLAG_SETTINGS_CODE), and so
  // does no answer within liveFlagSettingsTimeoutMs. Their blanks go on the
  // command line as well, for what the CLI does at startup. They are built
  // from the CLI's environment: a pin holds the value the CLI starts with.
  const liveSettings = withImportHooks(
    typeof backend?.liveFlagSettings === 'function' ? backend.liveFlagSettings(env || process.env) : null,
    importSpawn,
  );
  const live = liveSettings && typeof liveSettings === 'object' && Object.keys(liveSettings).length ? liveSettings : null;
  const settings = withLiveSettingsBlanks(spawnSettings, live);
  const sessionOptions = {
    cwd,
    permissionMode: permissionModeForRelayMode(relayMode),
    systemPrompt: systemPromptForRelayMode(relayMode, { backgroundCommandLimitMs: limitEnv ? backgroundCommandLimitMs : null }),
    includePartialMessages: true,
    forwardSubagentText: true,
    ...(effortOption ? { effort: effortOption } : {}),
    ...(settings ? { settings } : {}),
    // The flag settings go on the command line, as they always have: SDK
    // 0.3.354 warns once per process when this is unset beside
    // pathToClaudeCodeExecutable, and a later release defaults to
    // 'initialize', which makes every Query request wait for the CLI's
    // confirmation and ends the session without one.
    settingsDelivery: 'argv',
    ...(env ? { env } : {}),
    ...(normalizedModel && normalizedModel !== 'auto' && cliModel ? { model: cliModel } : {}),
    ...(String(resume || '').trim() ? { resume: String(resume).trim() } : {}),
    ...(abortController ? { abortController } : {}),
    ...(typeof guardedCanUseTool === 'function' ? { canUseTool: guardedCanUseTool } : {}),
    // The built-in categories the selection turns off: hidden from the model.
    ...(selection.disallowedTools.length ? { disallowedTools: selection.disallowedTools } : {}),
    ...(typeof readOnlyImport === 'function'
      ? { hooks: { PreToolUse: [{ hooks: [createImportPreToolUseHook(readOnlyImport, { root: cwd, dbg })] }] } }
      : {}),
    // An import session's CLI loads no settings file: no allow rule, no
    // hooks and no disableAllHooks from the user or the imported folder.
    ...(importSpawn ? { settingSources: [] } : {}),
    ...(relayMcpServer || Object.keys(gatewayServers).length
      ? { mcpServers: withGatewayMcpServers({ mcpServers: relayMcpServer ? { [RELAY_MCP_SERVER_NAME]: relayMcpServer } : {} }, gatewayServers).mcpServers }
      : {}),
    ...(String(pathToClaudeCodeExecutable || '').trim()
      ? { pathToClaudeCodeExecutable: String(pathToClaudeCodeExecutable).trim() }
      : {}),
  };
  // A policy session: step_result alone, whatever the relay mode, the
  // backend or the host's settings say.
  const options = toolsPolicy
    ? decisionSessionOptions(sessionOptions, { stepMcpServer: typeof stepApi === 'function' ? createStepMcpServer({ stepApi, getConversationId, dbg }) : null, mcpGateway })
    : sessionOptions;
  const { stream, push, end, release, fail } = createPushableUserMessageStream({ held: Boolean(live) });
  // Asked before the SDK starts the CLI, so the child it announces is this one.
  const cliChild = platform === 'win32' ? watchCliChildImpl() : null;
  const turn = queryImpl({ prompt: stream, options });
  // Its mode stays dontAsk: a relay mode change does not reach it.
  if (toolsPolicy && typeof turn?.setPermissionMode === 'function') turn.setPermissionMode = async () => {};
  // The CLI's pid while it runs: the session process ends its process tree
  // with it when it stops the CLI (the SDK's abort ends claude.exe alone).
  if (cliChild) turn.cliPid = () => cliChild.pid();
  if (live) {
    // The wait ends with the answer, the timeout or the session's abort,
    // whichever comes first; each one clears the others.
    const signal = abortController?.signal || null;
    let timer = null;
    let onAbort = null;
    const settled = () => {
      clearTimeout(timer);
      timer = null;
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      onAbort = null;
    };
    const unanswered = new Promise((resolve, reject) => {
      const waitMs = Math.max(0, Number(liveFlagSettingsTimeoutMs) || 0);
      timer = setTimeout(() => {
        timer = null;
        reject(new Error(`no answer within ${Math.ceil(waitMs / 1000)} s`));
      }, waitMs);
      timer.unref?.();
      if (signal) {
        onAbort = settled;
        if (signal.aborted) settled();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    turn.liveFlagSettingsApplied = Promise.race([
      Promise.resolve().then(() => {
        if (typeof turn.applyFlagSettings !== 'function') throw new Error('applyFlagSettings is not available');
        return turn.applyFlagSettings(live);
      }),
      unanswered,
    ])
      .finally(settled)
      .then(() => {
        release();
        return true;
      }, (error) => {
        const refused = liveFlagSettingsError(error, live, backend?.label || '');
        turn.liveFlagSettingsError = refused;
        dbg('live flag settings refused', refused.detail);
        fail(refused);
        return false;
      });
  }
  applyThinkingDisplay(turn, thinkingDisplay, { dbg });
  turn.pushUserMessage = push;
  // The session process MUST call this on every teardown path or the CLI
  // process lingers waiting for more input.
  turn.endInput = end;
  if (content !== undefined && content !== null) push(content);
  return turn;
}

/**
 * Set the session's thinking display mode, without changing how much Claude
 * thinks.
 *
 * No `thinking` option is passed to `query()` on purpose: every variant of
 * that option forces a `type`, which would override the host's configuration
 * — the on/off axis goes through `Settings.alwaysThinkingEnabled` instead
 * (spawn settings / `claudeThinkingFlagSettings`). `setMaxThinkingTokens` is
 * deprecated on its FIRST argument only; the second (`thinkingDisplay`) has
 * no replacement on a live session and is the sole live lever for display.
 * Measured 2026-08-26: without this call the API default hides thinking text
 * (blocks arrive with empty `thinking`), so the spawn-time call is
 * load-bearing — it is what makes thought bubbles exist at all.
 *
 * `display` is a relay state ('summarized' | 'omitted' | 'host'); 'host'
 * maps to the wire's `null`, an ACTIVE instruction that clears the session
 * display mode back to the API default — not a skip.
 *
 * The budget argument is positional and re-sent on every call: hardcoding
 * `null` while a budget pin existed would silently clear it, so the caller's
 * tracked budget (always null today — the relay pins none) is threaded
 * through rather than assumed.
 *
 * Best-effort: the method can be missing on older CLIs. When the call fails,
 * complete assistant messages still carry whatever thinking the session's
 * settings allow.
 */
export function applyThinkingDisplay(turn, display, { budget = null, dbg = () => {} } = {}) {
  if (typeof turn?.setMaxThinkingTokens !== 'function') return Promise.resolve();
  const mode = parseThinkingDisplay(display);
  const wireDisplay = mode === 'host' ? null : mode;
  return Promise.resolve()
    .then(() => turn.setMaxThinkingTokens(budget ?? null, wireDisplay))
    .catch((error) => {
      dbg('thinking display request failed', error?.message || String(error));
    });
}

/**
 * Read the session's live context-window breakdown (the data behind `/context`).
 *
 * Must be called while the turn's `Query` is still open: the control request
 * travels over the same transport as the message stream, which the SDK tears
 * down once the async iterator returns. In practice that means calling this
 * from inside the `for await` loop, when the `result` message arrives.
 *
 * Best-effort like `applyThinkingDisplay`: the control request is
 * unavailable on older CLIs, and losing a context snapshot must never fail the
 * turn that produced it.
 */
export async function readContextUsage(turn, dbg = () => {}, { timeoutMs = 10000 } = {}) {
  if (typeof turn?.getContextUsage !== 'function') return null;
  let timer = null;
  try {
    // The input gate is still closed while this runs, so a CLI that never
    // answers would otherwise stall the turn indefinitely.
    return await Promise.race([
      turn.getContextUsage(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`context usage timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } catch (error) {
    dbg('context usage request failed', error?.message || String(error));
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Read the session's structured `/usage` data: plan rate-limit windows plus
 * session cost/token totals — the same data Claude Code's `/usage` dialog
 * renders.
 *
 * Same transport constraint as `readContextUsage`: the control request only
 * works while the turn's `Query` is open, so this is called from the same
 * finalize step, before the input gate releases.
 *
 * The SDK marks this API EXPERIMENTAL and says the method name will change
 * when it stabilizes, so the call is feature-detected and every failure is
 * swallowed — plan limits are a nice-to-have, never a reason to fail a turn.
 *
 * The answer's `behaviors` section comes from a scan of every local
 * transcript of the last seven days, and that scan is what makes the call
 * slow: 17-19 s on a host with 1.8 GB of recent transcripts, where the plan
 * limits alone answer in milliseconds. While it runs, the CLI answers no
 * other control request (a usage or context read sent meanwhile waits for
 * it). So a turn's read always asks with `skipBehaviors`, and the scan runs
 * in a Claude Code process of its own (`scanPlanBehaviors`), never in a
 * session's: a worker starts it only when the relay hands it the scan
 * (`behaviorsDue` in the reply to its plan usage report).
 */
const CLAUDE_USAGE_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET';
export const PLAN_BEHAVIORS_TIMEOUT_MS = 120_000;

function withTimeout(request, timeoutMs, label) {
  let timer = null;
  // The race leaves the losing promise unobserved on timeout; swallow its
  // rejection so it cannot surface as an unhandledRejection.
  request.catch?.(() => {});
  return Promise.race([
    request,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function readPlanUsage(turn, dbg = () => {}, { timeoutMs = 10000 } = {}) {
  if (typeof turn?.[CLAUDE_USAGE_METHOD] !== 'function') return null;
  try {
    return await withTimeout(turn[CLAUDE_USAGE_METHOD]({ skipBehaviors: true }), timeoutMs, 'plan usage');
  } catch (error) {
    dbg('plan usage request failed', error?.message || String(error));
    return null;
  }
}

// One transcript scan per worker process at a time.
let planScanRunning = false;

/**
 * The full `/usage` answer, transcript scan included, or null, read in a
 * Claude Code process started for it alone: the worker's own environment
 * (so the same login and config dir as its sessions) and Claude Code
 * executable, no settings sources, no MCP servers, and a prompt that never
 * yields, so no model turn runs. The SDK's request takes no abort signal, so
 * after `timeoutMs` this only stops waiting; the process is closed in every
 * case, which ends the scan with it.
 */
export async function scanPlanBehaviors(dbg = () => {}, {
  timeoutMs = PLAN_BEHAVIORS_TIMEOUT_MS,
  queryImpl = query,
  env = process.env,
  cwd = os.tmpdir(),
  pathToClaudeCodeExecutable = String(process.env.CLAUDE_CODE_EXECUTABLE || '').trim(),
} = {}) {
  if (planScanRunning) return null;
  planScanRunning = true;
  let releasePrompt = () => {};
  const promptDone = new Promise((resolve) => { releasePrompt = resolve; });
  async function* noPrompt() {
    await promptDone;
  }
  let scanQuery = null;
  try {
    scanQuery = queryImpl({
      prompt: noPrompt(),
      options: {
        cwd,
        env,
        settingSources: [],
        permissionMode: 'default',
        ...(pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable } : {}),
      },
    });
    if (typeof scanQuery?.[CLAUDE_USAGE_METHOD] !== 'function') return null;
    const answer = Promise.resolve().then(async () => {
      await scanQuery.initializationResult?.();
      return scanQuery[CLAUDE_USAGE_METHOD]();
    });
    return await withTimeout(answer, timeoutMs, 'usage transcript scan');
  } catch (error) {
    dbg('usage transcript scan failed', error?.message || String(error));
    return null;
  } finally {
    releasePrompt();
    try {
      scanQuery?.close?.();
    } catch (error) {
      dbg('usage transcript scan close failed', error?.message || String(error));
    }
    planScanRunning = false;
  }
}

// Asks Claude Code marks as person-only: a removal of a workspace or system
// directory, a target it cannot resolve. No rule, mode or automatic approval
// may answer them, so allow-all parity stops here. The SDK does not forward
// the wire's `classifier_approvable`, so the safety-check kinds count only
// together with `suppressAlwaysAllowRule`; a sensitive-file safety check
// (an edit under .git/ or .claude/) carries no such flag and gets the
// sensitive-file card instead (isSensitiveFileAsk).
// A user's `permissions.ask` rule (`matchedAskRule`) changes nothing: the
// flags decide, and an ask that rule forced without them stays allowed.
const PERSON_ONLY_REASON_TYPES = new Set(['safetyCheck', 'subcommandResults']);
export const PERSON_ONLY_ALLOW_CHOICE = 'Allow once';
export const PERSON_ONLY_DENY_CHOICE = 'Deny';
export { PERSON_ONLY_QUESTION_SOURCE };
// The card's first line is fixed text: the relay's console log prints the
// first 60 characters of a question, and the command must not reach it.
const PERSON_ONLY_QUESTION_LEAD = 'Claude Code marks this as person-only: no rule or automatic approval may allow it. Allow it once?';
const PERSON_ONLY_RATIONALE = 'Claude Code needs a person to approve this before it runs. Nothing runs until you choose.';
// The card shows the whole command or nothing: a cut could hide the removal.
export const PERSON_ONLY_COMMAND_MAX = 8000;
export const PERSON_ONLY_TOO_LONG_MESSAGE = 'Not run: too long to show for approval; issue the removal as a short command of its own.';
const PERSON_ONLY_REASON_MAX = 400;
const PERSON_ONLY_TYPED_ANSWER_MAX = 500;

export function isPersonOnlyAsk(options) {
  if (!options || typeof options !== 'object') return false;
  if (options.defaultToNo === true) return true;
  return PERSON_ONLY_REASON_TYPES.has(options.decisionReasonType)
    && options.suppressAlwaysAllowRule === true;
}

// Characters that hide or reorder text: C0 and C1 controls, the soft hyphen,
// the combining grapheme joiner (U+034F), the Hangul fillers (U+115F,
// U+1160, U+3164, U+FFA0), the Mongolian vowel separator (U+180E), bidi
// controls, zero-width characters, the Unicode line separators, the
// invisible operators (U+2060-U+2064), the braille pattern blank (U+2800),
// the variation selectors (U+FE00-U+FE0F, U+E0100-U+E01EF) and the tag
// characters (U+E0000-U+E007F). The astral ranges need the `u` flag, which
// matches each as one code point. On the card each one shows as a visible
// \u{XXXX} escape (the body is pre-wrap plain text). This also escapes the
// emoji presentation selector U+FE0F in a command; on a Safety check card,
// seeing every hidden code point matters more than how an emoji looks.
const INVISIBLE_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

function escapeInvisible(text) {
  return String(text ?? '').replace(INVISIBLE_CHARACTERS, (char) => (
    `\\u{${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}}`
  ));
}

// The CLI's reason may carry ANSI colour (sdk.d.ts): drop well-formed
// sequences, then escape what is left, newlines included (one line).
function reasonLine(value) {
  const text = String(value ?? '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .trim();
  return capText(escapeInvisible(text), PERSON_ONLY_REASON_MAX);
}

function capText(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… (${text.length - max} more characters)`;
}

function personOnlySubject(input) {
  if (typeof input?.command === 'string') return { label: 'command', text: input.command };
  for (const key of ['file_path', 'notebook_path', 'path']) {
    if (typeof input?.[key] === 'string') return { label: 'path', text: input[key] };
  }
  let json = '';
  try { json = JSON.stringify(input ?? {}); } catch { json = ''; }
  return { label: 'input', text: json };
}

// Each line escaped and behind "│ ", each line break marked "⏎", so no line
// of the command can pass for the card's own text.
function subjectLines(text) {
  return String(text ?? '').split('\n').map(escapeInvisible);
}

function subjectTooLong(input) {
  return subjectLines(personOnlySubject(input).text).join('\n').length > PERSON_ONLY_COMMAND_MAX;
}

export function personOnlyQuestionText(toolName, input, decisionReason) {
  const subject = personOnlySubject(input);
  const lines = subjectLines(subject.text);
  const parts = [PERSON_ONLY_QUESTION_LEAD];
  const reason = reasonLine(decisionReason);
  if (reason) parts.push(`Reason: ${reason}`);
  const count = lines.length > 1 ? `, ${lines.length} lines` : '';
  parts.push(`${escapeInvisible(toolName || 'Tool')} ${subject.label}${count}:\n│ ${lines.join(' ⏎\n│ ')}`);
  return parts.join('\n\n');
}

// A card nobody answered in time: the agent is told how to write the command
// so it needs no card, or to skip it, rather than not to work around it.
const PERSON_ONLY_TIMED_OUT_ADVICE = 'Write a less dangerous command, not through a script or another tool, so the relay can see which folder it acts on: '
  + 'one command, no cd in it, a literal absolute path inside your working folder (for a variable, use "${VAR:?}"). '
  + 'If it can\'t be written that way, skip it and go on, and mention it in your reply.';

function personOnlyDenyMessage(decisionReason, why, outcome) {
  const reason = reasonLine(decisionReason);
  return `Not run: Claude Code marks this as person-only${reason ? ` (${reason})` : ''}, and ${why}. `
    + (outcome === 'timed-out'
      ? PERSON_ONLY_TIMED_OUT_ADVICE
      : 'Do not work around it by splitting, scripting or re-issuing it through another tool.');
}

// The card's wait as the agent reads it: "10 min"; none given is the 8 h of any question.
function safetyCheckWaitText(timeoutMs) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_QUESTION_TIMEOUT_MS;
  return `${Math.max(1, Math.round(ms / 60_000))} min`;
}

// Allow/Deny card over the question bridge, no typed replies. Only the exact
// "Allow once" allows, and never with `updatedPermissions`: the next such ask
// asks again. `deny(why, outcome)` words the refusal for the card's kind.
// `timeoutMs` is the Safety check timeout setting (none: the bridge's 8 h).
async function askSafetyCheckCard({ askUserBridge, question, rationale, kind, input, signal, deny, onAllowed, dbg, dbgLabel, timeoutMs }) {
  if (!askUserBridge) return deny('the relay could not show the question', 'no-bridge');
  let result;
  try {
    result = await askUserBridge.handleAskUserQuestion({
      questions: [{
        question,
        header: 'Safety check',
        options: [{ label: PERSON_ONLY_ALLOW_CHOICE }, { label: PERSON_ONLY_DENY_CHOICE }],
      }],
    }, {
      signal,
      source: PERSON_ONLY_QUESTION_SOURCE,
      rationale,
      allowFreeform: false,
      personOnly: true,
      ...(kind ? { kind } : {}),
      ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
    });
  } catch (error) {
    if (signal?.aborted) return deny('the turn was stopped', 'aborted');
    dbg(`${dbgLabel} bridge failed`, error?.message || String(error));
    return deny('the relay could not show the question', 'bridge-failed');
  }
  if (signal?.aborted) return deny('the turn was stopped', 'aborted');
  if (result?.timedOut) return deny(`no answer came within ${safetyCheckWaitText(timeoutMs)}`, 'timed-out');
  const answer = String(result?.answers?.[question] ?? '').trim();
  if (answer === PERSON_ONLY_ALLOW_CHOICE) {
    onAllowed();
    return { behavior: 'allow', updatedInput: input };
  }
  if (!answer || answer === PERSON_ONLY_DENY_CHOICE) return deny('the user denied it', 'denied');
  return deny(`the user denied it: ${capText(escapeInvisible(answer), PERSON_ONLY_TYPED_ANSWER_MAX)}`, 'denied-other');
}

async function askPersonOnly({ askUserBridge, toolName, input, options, signal, dbg, timeoutMs }) {
  const reason = options?.decisionReason;
  const kind = options?.decisionReasonType || 'defaultToNo';
  const deny = (why, outcome) => {
    dbg('person-only ask', toolName, kind, outcome);
    return { behavior: 'deny', message: personOnlyDenyMessage(reason, why, outcome) };
  };
  if (signal?.aborted) return deny('the turn was stopped', 'aborted');
  if (subjectTooLong(input)) {
    dbg('person-only ask', toolName, kind, 'too-long');
    return { behavior: 'deny', message: PERSON_ONLY_TOO_LONG_MESSAGE };
  }
  return askSafetyCheckCard({
    askUserBridge,
    question: personOnlyQuestionText(toolName, input, reason),
    rationale: PERSON_ONLY_RATIONALE,
    input,
    signal,
    deny,
    onAllowed: () => dbg('person-only ask', toolName, kind, 'allowed'),
    dbg,
    dbgLabel: 'person-only ask',
    timeoutMs,
  });
}

// A sensitive-file Safety check: a `safetyCheck` ask without the person-only
// flag, which Claude Code raises for an edit to a file that can change how
// git, a shell or a tool behaves (.git/, .claude/, .bashrc, .npmrc, …; the
// set is the pinned CLI's, see docs/security.md). The relay keeps no path
// list of its own: the reason type is the trigger, in every relay mode. The
// card is the person's to answer (`personOnly`), allows once and never
// offers "always allow"; the CLI's suggestions (setMode, addRules) are
// ignored. A plan-mode plan file under ~/.claude/plans never reaches here:
// the CLI allows the session's plan file before its sensitive-path check.
export const SENSITIVE_FILE_CONTEXT_KIND = SENSITIVE_FILE_QUESTION_KIND;
const SENSITIVE_FILE_QUESTION_LEAD = 'Claude Code marks this file as sensitive: a change here can alter how git, your shell or your tools behave. Allow this edit once?';
const SENSITIVE_FILE_RATIONALE = 'Claude Code needs a person to approve a change to a sensitive file. Nothing changes until you choose.';
export const SENSITIVE_FILE_TOO_LONG_MESSAGE = 'Not changed: too large to show for approval; make the change in smaller edits.';
const SENSITIVE_FILE_PATH_IN_MESSAGE_MAX = 400;

export function isSensitiveFileAsk(options) {
  return !!options && typeof options === 'object'
    && options.decisionReasonType === 'safetyCheck'
    && !isPersonOnlyAsk(options);
}

function sensitiveFilePath(input, options) {
  for (const value of [options?.blockedPath, input?.file_path, input?.notebook_path, input?.path]) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

// The change as one or more labelled blocks of new text: Write's `content`,
// Edit's `new_string`, each MultiEdit `edits[].new_string`, NotebookEdit's
// `new_source`. A shell command the CLI flagged shows its command, as on the
// person-only card. Any other tool shows its whole input as JSON, path or
// not, so no payload of a tool the card does not know can hide behind the
// File line; the same 8000-character limit applies.
function sensitiveFileChangeBlocks(toolName, input) {
  const tool = toolName || 'Tool';
  if (typeof input?.content === 'string' && tool === 'Write') return [{ label: 'Change', text: input.content }];
  if (typeof input?.new_string === 'string' && tool === 'Edit') return [{ label: 'Change', text: input.new_string }];
  if (Array.isArray(input?.edits) && tool === 'MultiEdit') {
    const edits = input.edits.map((edit) => (typeof edit?.new_string === 'string' ? edit.new_string : ''));
    return edits.map((text, index) => ({ label: edits.length > 1 ? `Change ${index + 1} of ${edits.length}` : 'Change', text }));
  }
  if (typeof input?.new_source === 'string' && tool === 'NotebookEdit') return [{ label: 'Change', text: input.new_source }];
  if (typeof input?.command === 'string') return [{ label: `${escapeInvisible(tool)} command`, text: input.command }];
  let json = '';
  try { json = JSON.stringify(input ?? {}); } catch { json = ''; }
  return [{ label: `${escapeInvisible(tool)} input`, text: json }];
}

function sensitiveFileBlockText({ label, text }) {
  if (text === '') return `${label}: (no new text)`;
  const lines = subjectLines(text);
  const count = `, ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`;
  return `${label}${count}:\n│ ${lines.join(' ⏎\n│ ')}`;
}

function sensitiveFileTooLarge(toolName, input, options) {
  const shown = escapeInvisible(sensitiveFilePath(input, options)).length
    + sensitiveFileChangeBlocks(toolName, input)
      .reduce((total, block) => total + subjectLines(block.text).join('\n').length, 0);
  return shown > PERSON_ONLY_COMMAND_MAX;
}

export function sensitiveFileQuestionText(toolName, input, options) {
  const parts = [SENSITIVE_FILE_QUESTION_LEAD];
  const reason = reasonLine(options?.decisionReason);
  if (reason) parts.push(`Reason: ${reason}`);
  const filePath = sensitiveFilePath(input, options);
  if (filePath) parts.push(`File: ${escapeInvisible(filePath)}`);
  for (const block of sensitiveFileChangeBlocks(toolName, input)) parts.push(sensitiveFileBlockText(block));
  return parts.join('\n\n');
}

function sensitiveFileDenyMessage(input, options, why, outcome) {
  const filePath = sensitiveFilePath(input, options);
  const subject = filePath ? capText(escapeInvisible(filePath), SENSITIVE_FILE_PATH_IN_MESSAGE_MAX) : 'this file';
  return `Not changed: Claude Code marks ${subject} as a sensitive file and ${why}. `
    + 'Do not work around it (no shell redirection, no other tool); ask the user.'
    + (outcome === 'timed-out' ? ' Say in your reply what you needed.' : '');
}

async function askSensitiveEdit({ askUserBridge, toolName, input, options, signal, dbg, timeoutMs }) {
  const deny = (why, outcome) => {
    dbg('sensitive-file ask', toolName, outcome);
    return { behavior: 'deny', message: sensitiveFileDenyMessage(input, options, why, outcome) };
  };
  if (signal?.aborted) return deny('the turn was stopped', 'aborted');
  if (sensitiveFileTooLarge(toolName, input, options)) {
    dbg('sensitive-file ask', toolName, 'too-large');
    return { behavior: 'deny', message: SENSITIVE_FILE_TOO_LONG_MESSAGE };
  }
  return askSafetyCheckCard({
    askUserBridge,
    question: sensitiveFileQuestionText(toolName, input, options),
    rationale: SENSITIVE_FILE_RATIONALE,
    kind: SENSITIVE_FILE_CONTEXT_KIND,
    input,
    signal,
    deny,
    onAllowed: () => dbg('sensitive-file ask', toolName, 'allowed'),
    dbg,
    dbgLabel: 'sensitive-file ask',
    timeoutMs,
  });
}

// The realpath an import session's reads are resolved with.
const realpathNative = (target) => fs.realpathSync.native(target);

// Where an import session's folder lies in its git repo, for its git
// commands (importToolDecision's `gitPrefix`): `''` when the folder is the
// repo's top, null when that is not known (not inside a working tree, no
// git, a timeout), which holds git to the rules of a subfolder. A prefix
// found is kept per folder; after a failed probe the next Bash call probes
// again, at most once a minute.
const GIT_PREFIX_RETRY_MS = 60_000;
const GIT_PREFIX_TIMEOUT_MS = 5_000;

function probeGitPrefix(dir) {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...IMPORT_GIT_CONFIG_OVERRIDES, 'rev-parse', '--is-inside-work-tree', '--show-prefix'],
      { cwd: dir, env: importGitEnv(process.env), timeout: GIT_PREFIX_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        const [inside, prefix = ''] = String(stdout || '').split(/\r?\n/);
        resolve(!error && inside === 'true' ? prefix : null);
      },
    );
  });
}

export function createImportGitPrefixProbe({ probe = probeGitPrefix, now = Date.now } = {}) {
  const found = new Map();
  const failedAt = new Map();
  return async function importGitPrefix(dir) {
    if (typeof dir !== 'string' || !dir) return null;
    if (found.has(dir)) return found.get(dir);
    if (failedAt.has(dir) && now() - failedAt.get(dir) < GIT_PREFIX_RETRY_MS) return null;
    const prefix = await Promise.resolve().then(() => probe(dir)).catch(() => null);
    if (typeof prefix !== 'string') {
      failedAt.set(dir, now());
      return null;
    }
    found.set(dir, prefix);
    failedAt.delete(dir);
    return prefix;
  };
}

const importGitPrefixNative = createImportGitPrefixProbe();

// The refs of the repo an import session's folder lies in, read again for
// each git command in a subfolder (importToolDecision's `gitRefs`): there a
// revision may name only these. Null when they cannot be read.
function probeGitRefs(dir) {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...IMPORT_GIT_CONFIG_OVERRIDES, 'for-each-ref', '--format=%(refname)'],
      { cwd: dir, env: importGitEnv(process.env), timeout: GIT_PREFIX_TIMEOUT_MS, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : String(stdout || '').split(/\r?\n/).filter(Boolean)),
    );
  });
}

// The `where` of a Bash call: the folder's place in its repo and, in a
// subfolder, the repo's refs.
async function importGitWhere(toolName, root, gitPrefix, gitRefs) {
  if (toolName !== 'Bash') return { gitPrefix: null };
  const prefix = await gitPrefix(root);
  if (prefix === '') return { gitPrefix: prefix };
  const refs = typeof root === 'string' && root ? await Promise.resolve().then(() => gitRefs(root)).catch(() => null) : null;
  return { gitPrefix: prefix, gitRefs: Array.isArray(refs) ? refs : null };
}

/**
 * The PreToolUse hook of every Claude session the worker starts. It runs on
 * every tool call, sub-agents' included and calls the CLI would allow without
 * asking canUseTool. Outside an import session it changes nothing (`{}`).
 * In one, it denies what importToolDecision denies, allows Bash with the
 * rewritten git command, and leaves the other allowed tools to the normal
 * flow. A failure while importing denies the call.
 *
 * `root` is the folder the CLI was spawned in: reads stay inside it. The
 * hook's own `cwd` input only resolves relative paths, as the CLI does; it
 * never widens the root, so the hook and canUseTool (which gets no cwd)
 * hold the same folder. A Bash call also asks where `root` lies in its git
 * repo (`gitPrefix`, see createImportGitPrefixProbe) and, in a subfolder,
 * the repo's refs (`gitRefs`, see probeGitRefs).
 */
export function createImportPreToolUseHook(readOnlyImport, {
  root = '',
  realpath = realpathNative,
  gitPrefix = importGitPrefixNative,
  gitRefs = probeGitRefs,
  dbg = () => {},
} = {}) {
  const denied = (reason) => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
  return async function importPreToolUse(input) {
    if (readOnlyImport() !== true) return {};
    try {
      const toolName = input?.tool_name;
      const git = await importGitWhere(String(toolName || '').trim(), root, gitPrefix, gitRefs);
      const decision = importToolDecision(toolName, input?.tool_input, { root, cwd: input?.cwd, realpath, ...git });
      if (!decision.allow) return denied(decision.reason);
      if (!decision.updatedInput) return {};
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput: decision.updatedInput,
        },
      };
    } catch (error) {
      dbg('import hook failed', error?.message || String(error));
      return denied(IMPORT_SESSION_REASON);
    }
  };
}

/**
 * Build the `canUseTool` callback for one turn. Everything is auto-allowed
 * (parity with the Copilot workers' `--allow-all` posture) except the asks
 * Claude Code marks as person-only and its other safety checks (an
 * Allow/Deny relay card, see isPersonOnlyAsk and isSensitiveFileAsk); the
 * other interceptions are AskUserQuestion (bridged to relay question cards)
 * and ExitPlanMode (surfaces the plan_ready board).
 *
 * ExitPlanMode is DENIED after the board is posted: allowing it tells the CLI
 * the user approved the plan, and the same turn rolls straight into
 * implementation while the board is still waiting for a choice (verified
 * against the live SDK). Denying with a review note ends the turn cleanly —
 * the board action then starts the next turn in the chosen mode via resume,
 * which matches direct Claude Code UX.
 */
const EXIT_PLAN_DENY_MESSAGE = 'Plan received — it is shown to the user in the relay for review. '
  + 'End the turn now with a short closing message and do not start implementing; '
  + 'the user\'s decision will arrive as a new message.';
// When the handler could not surface a board (no plan text reached it), the
// model must restate the plan as its final message: after a hand-over without
// a card, the turn's reply is posted as the plan (publishCompletedTurn), so
// the user still gets the review UI.
const EXIT_PLAN_DENY_NO_BOARD_MESSAGE = 'Plan received, but it could not be shown for review. '
  + 'Restate the complete plan as your final message, then end the turn without implementing; '
  + 'the user\'s decision will arrive as a new message.';
export function createCanUseTool({
  askUserBridge,
  onExitPlanMode,
  // Whether the session is a read-only import right now: its tool calls are
  // held to importToolDecision before anything else, reads to `importRoot`
  // (the folder the CLI was spawned in; none: no reads).
  readOnlyImport = () => false,
  importRoot = '',
  realpath = realpathNative,
  gitPrefix = importGitPrefixNative,
  gitRefs = probeGitRefs,
  // The relay's safe folders as last delivered ({folders, homeDir, dataDir,
  // configDir}; shared/claude-safe-folders.mjs), read at each ask so a folder
  // the owner removed stops counting at the next delivery.
  getSafeFolders = () => null,
  // The Safety check timeout as last delivered (ms; shared/question-timeout.mjs),
  // read at each ask; null keeps the bridge's own 8 h.
  getSafetyCheckTimeoutMs = () => null,
  platform = process.platform,
  dbg = () => {},
} = {}) {
  // A person-only delete whose every path lies below a safe folder runs
  // without the card; anything else, or anything unsure, keeps it.
  const safeFolderFor = (toolName, input) => {
    const safe = getSafeFolders();
    if (!safe?.folders?.length) return null;
    try {
      return safeFolderForDelete(toolName, input, {
        folders: safe.folders,
        homeDirs: [safe.homeDir, os.homedir()].filter(Boolean),
        dataDir: safe.dataDir,
        configDir: safe.configDir,
        platform,
        realpath,
      });
    } catch (error) {
      dbg('safe folder check failed', error?.message || String(error));
      return null;
    }
  };
  return async function canUseTool(toolName, input, options = {}) {
    const signal = options?.signal;
    const normalizedToolName = String(toolName || '').trim();
    if (readOnlyImport() === true) {
      const git = await importGitWhere(normalizedToolName, importRoot, gitPrefix, gitRefs);
      const decision = importToolDecision(normalizedToolName, input, { root: importRoot, realpath, ...git });
      if (!decision.allow) return { behavior: 'deny', message: decision.reason };
      if (decision.updatedInput) return { behavior: 'allow', updatedInput: decision.updatedInput };
    }
    if (isPersonOnlyAsk(options)) {
      const folder = safeFolderFor(normalizedToolName, input);
      if (folder) {
        dbg('person-only ask', normalizedToolName, options?.decisionReasonType || 'defaultToNo', `allowed by safe folder ${folder.label || folder.path}`);
        return { behavior: 'allow', updatedInput: input };
      }
      return askPersonOnly({ askUserBridge, toolName: normalizedToolName, input, options, signal, dbg, timeoutMs: getSafetyCheckTimeoutMs() });
    }
    if (isSensitiveFileAsk(options)) {
      return askSensitiveEdit({ askUserBridge, toolName: normalizedToolName, input, options, signal, dbg, timeoutMs: getSafetyCheckTimeoutMs() });
    }
    try {
      if (normalizedToolName === 'AskUserQuestion' && askUserBridge) {
        const { answers } = await askUserBridge.handleAskUserQuestion(input, { signal });
        return {
          behavior: 'allow',
          updatedInput: { ...input, answers },
        };
      }
      if (normalizedToolName === 'ExitPlanMode' && typeof onExitPlanMode === 'function') {
        // The handler reports whether a review board was actually surfaced;
        // treat a bare undefined (legacy handlers) as posted.
        const posted = await onExitPlanMode(input);
        return {
          behavior: 'deny',
          message: posted === false ? EXIT_PLAN_DENY_NO_BOARD_MESSAGE : EXIT_PLAN_DENY_MESSAGE,
        };
      }
    } catch (error) {
      dbg('canUseTool bridge failed', normalizedToolName, error?.message || String(error));
      return {
        behavior: 'deny',
        message: `Relay bridge failed for ${normalizedToolName}: ${error?.message || error}`,
      };
    }
    return { behavior: 'allow', updatedInput: input };
  };
}

/**
 * The answers to agy's session/request_permission (plan §6.2). The user is
 * never asked per tool (the parity of Claude and Grok sessions): OAR's policy
 * answers, and only ever with a one-shot option, never "always".
 *
 * - The call → session tool key: first the ACP tool kind through
 *   GEMINI_PLAN_BUILTIN_KINDS (execute → shell; edit, delete, move → edit;
 *   read, search → read; fetch, browser → web), whatever the name or title;
 *   `think` needs no key (unless it carries an MCP name: denied). Only kind
 *   other or none: OAR's MCP tools by name (both agy shapes,
 *   gemini-plan-tools.mjs; the title never counts), then a browser tool by
 *   name → web, then `other`
 *   only for a name in GEMINI_PLAN_KNOWN_OTHER_TOOLS (none until the live
 *   check lists agy's). A tool of a registry MCP server the session has on
 *   (the OAR gateway's, through oar-mcp-bridge.mjs) maps to its mcp.<server>
 *   key, by the same two name shapes. Anything else is denied: an MCP tool OAR does not serve, an MCP
 *   shape that does not parse, a name that looks like an MCP call
 *   (`server/tool`, `server__tool`), an unknown name of kind other, an
 *   unknown kind.
 * - A key the session has off → deny.
 * - Modes: plan denies shell and edit (execute, edit, delete, move); ask,
 *   agent and autopilot allow what the keys allow.
 * - A step_result-only session (tools policy `decision` / `none`) allows
 *   relay_tool with action step_result to this relay, and the tools of the
 *   gateway servers its step names (on in its selection, delivered, within
 *   their allow-lists), and nothing else, not `think` or `other` either.
 * - Replay and cancel are answered `cancelled` by the agent itself
 *   (gemini-plan-agent.mjs) before any policy runs.
 */
import { BUILTIN_TOOL_PREFIX, GEMINI_PLAN_BUILTINS } from '../../shared/session-tools.mjs';
import { REMOTE_RELAY_TOOL_NAME, geminiPlanGatewayToolOf, geminiPlanMcpToolOf, isStepOnlyPolicy } from './gemini-plan-tools.mjs';

// The ACP tool kinds of each session tool category: the shared table
// (BUILTIN_TOOL_NAMES['gemini-plan'] in shared/session-tools.mjs).
export const GEMINI_PLAN_BUILTIN_KINDS = GEMINI_PLAN_BUILTINS;

const KIND_TO_KEY = Object.freeze(Object.fromEntries(
  Object.entries(GEMINI_PLAN_BUILTIN_KINDS).flatMap(([category, kinds]) => kinds.map((kind) => [kind, `${BUILTIN_TOOL_PREFIX}${category}`])),
));
// Tools agy reports with kind `other` that need no key. Empty until the live
// check (G6) names them: an `other` tool is denied until then.
export const GEMINI_PLAN_KNOWN_OTHER_TOOLS = Object.freeze([]);
// A name shaped like another host's MCP call: `server/tool`, `server__tool`.
const MCP_LIKE_NAME = /^[\w.-]+(?:\/|__)[\w.-]+$/;
const PLAN_DENIED_KEYS = Object.freeze(['builtin.shell', 'builtin.edit']);
const BROWSER = /browser/i;
const STEP_RELAYS = Object.freeze(['', 'this', 'self']);

/**
 * What a tool call is: `{ key }` (a session tool key, or null for a free
 * kind), with `input` for MCP calls, or `{ unknown: reason }`.
 */
export function classifyAgyToolCall(toolCall = {}, { tools = null } = {}) {
  const name = String(toolCall?.name || toolCall?.toolName || '').trim();
  const kind = String(toolCall?.kind || '').trim().toLowerCase();
  const input = toolCall?.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : {};
  // A built-in kind decides first: a name never gets a call more than its
  // kind gives ("browser" of kind execute is a command), and a built-in kind
  // with an MCP call's name is denied, never OAR's tool. The title (it can
  // come from model text) never decides anything.
  const mcpShaped = Boolean(geminiPlanMcpToolOf(name, input)) || MCP_LIKE_NAME.test(name);
  if (Object.hasOwn(KIND_TO_KEY, kind) || kind === 'think') {
    if (mcpShaped) return { unknown: `the tool ${name} of kind ${kind} looks like an MCP call` };
    return { key: kind === 'think' ? null : KIND_TO_KEY[kind] };
  }
  if (kind && kind !== 'other') return { unknown: `the tool kind ${kind} is not known` };
  // Kind other or none: OAR's MCP tools by exact name (both agy shapes;
  // call_mcp_tool by the server and tool in its input: exactly the server id
  // OAR sent in session/new and a tool on OAR's list, else denied).
  // A gateway server the selection has on (read per call: one switched off
  // since agy started is denied at once).
  const gateway = geminiPlanGatewayToolOf(name, input, tools);
  if (gateway) return { key: gateway.key, server: gateway.server, tool: gateway.tool };
  const mcp = geminiPlanMcpToolOf(name, input);
  if (mcp) {
    if (mcp.unknown) return { unknown: 'an MCP tool call of a shape OAR does not know' };
    if (!mcp.key) return { unknown: `the MCP tool ${mcp.server}/${mcp.tool} is not OAR's` };
    return { key: mcp.key, input: mcp.input };
  }
  if (MCP_LIKE_NAME.test(name)) return { unknown: `the tool ${name} looks like an MCP call of a shape OAR does not know` };
  if (BROWSER.test(name)) return { key: 'builtin.web' };
  if (kind === 'other') {
    return GEMINI_PLAN_KNOWN_OTHER_TOOLS.includes(name) ? { key: null } : { unknown: `the tool ${name || '(unnamed)'} of kind other is not known` };
  }
  return { unknown: `the tool kind ${kind || '(none)'} is not known` };
}

/**
 * The decision for one permission request: `{ allow, reason }`.
 * `context`: `{ mode, tools, toolsPolicy, gateway }` (mode the relay's: plan,
 * ask, agent, autopilot; tools the session's selection or null; gateway the
 * delivery's MCP gateway, { servers: [{ name, tools? }] } or null).
 */
export function decideGeminiPlanPermission(params = {}, { mode = 'agent', tools = null, toolsPolicy = '', gateway = null } = {}) {
  const call = classifyAgyToolCall(params?.toolCall || {}, { tools });
  if (isStepOnlyPolicy(toolsPolicy)) {
    if (stepGatewayCall(call, tools, gateway)) return { allow: true, reason: call.key };
    const relay = String(call.input?.relay ?? '').trim().toLowerCase();
    const step = call.key === REMOTE_RELAY_TOOL_NAME
      && String(call.input?.action || '').trim() === 'step_result'
      && STEP_RELAYS.includes(relay);
    return step ? { allow: true, reason: 'step_result' } : { allow: false, reason: 'this session may call step_result and nothing else' };
  }
  if (call.unknown) return { allow: false, reason: call.unknown };
  if (String(mode || '').trim().toLowerCase() === 'plan' && PLAN_DENIED_KEYS.includes(call.key)) {
    return { allow: false, reason: 'plan mode: no commands and no edits' };
  }
  if (call.key && tools?.[call.key] === false) return { allow: false, reason: `${call.key} is off for this session` };
  if (call.key?.startsWith('mcp.') && tools?.[call.key] !== true) return { allow: false, reason: `${call.key} is off for this session` };
  return { allow: true, reason: call.key || 'free kind' };
}

/**
 * A step session's call to a gateway server its step names: on in the
 * selection, in the delivery, and the tool in that server's allow-list (no
 * list: every tool the gateway shows it).
 */
function stepGatewayCall(call, tools, gateway) {
  if (!call?.server || !call.tool || tools?.[call.key] !== true) return false;
  const entry = (Array.isArray(gateway?.servers) ? gateway.servers : []).find((server) => server?.name === call.server);
  if (!entry) return false;
  return !Array.isArray(entry.tools) || entry.tools.includes(call.tool);
}

const ALLOW_WORDS = Object.freeze(['allow', 'approve', 'accept']);
const REJECT_WORDS = Object.freeze(['reject', 'deny', 'decline']);
// Words that make an option outlast the one call (or negate it).
const LASTING_WORDS = Object.freeze(['always', 'session', 'forever', 'permanent', 'persist', 'persistent', 'remember', 'all', 'never', 'disallow', 'not']);

function optionIdOf(option) {
  return String(option?.optionId || option?.id || '').trim();
}

/** A kind-less option's id, by whole words: a one-time allow / reject, or ''. */
function oneTimeById(option, words, against) {
  const id = optionIdOf(option);
  const tokens = id.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!tokens.length || tokens.some((token) => LASTING_WORDS.includes(token))) return '';
  if (!tokens.some((token) => words.includes(token)) || tokens.some((token) => against.includes(token))) return '';
  return id;
}

function oneTime(list, allow) {
  const kind = allow ? 'allow_once' : 'reject_once';
  const byKind = list.find((option) => String(option?.kind || '').trim().toLowerCase() === kind && optionIdOf(option));
  if (byKind) return optionIdOf(byKind);
  // By id only for options that carry no kind at all.
  for (const option of list) {
    if (String(option?.kind || '').trim()) continue;
    const id = oneTimeById(option, allow ? ALLOW_WORDS : REJECT_WORDS, allow ? REJECT_WORDS : ALLOW_WORDS);
    if (id) return id;
  }
  return '';
}

/**
 * The one-time option of a request: allow_once or reject_once by kind, else,
 * for an option without a kind, by the whole words of its id; never an
 * option that lasts (always, session, …). An allow with no one-time allow on
 * offer rejects once instead; null when there is no one-time option at all
 * (the request is then answered `cancelled`, which agy treats as no).
 */
export function pickOneShotOption(options, allow) {
  const list = Array.isArray(options) ? options : [];
  if (allow) {
    const allowed = oneTime(list, true);
    if (allowed) return allowed;
  }
  return oneTime(list, false) || null;
}

/**
 * The runner's `permissionPolicy(params, {sessionId})`: the option id to
 * answer with, or null for `cancelled`. `getContext()` gives the turn's
 * `{ mode, tools, toolsPolicy }` (a request outside a turn takes the last).
 */
export function createGeminiPlanPermissionPolicy({ getContext = () => ({}), dbg = () => {} } = {}) {
  return function permissionPolicy(params = {}) {
    const decision = decideGeminiPlanPermission(params, getContext() || {});
    const optionId = pickOneShotOption(params?.options, decision.allow);
    const name = String(params?.toolCall?.name || params?.toolCall?.title || params?.toolCall?.kind || 'tool');
    dbg('agy permission', name.slice(0, 80), decision.allow ? 'allow' : 'deny', decision.reason, optionId || 'cancelled');
    return optionId;
  };
}

/** The agy mode for a relay mode: plan → `plan`, else `default` (when agy lists it). */
export function agyModeFor(relayMode, availableModeIds = []) {
  const wanted = String(relayMode || '').trim().toLowerCase() === 'plan' ? 'plan' : 'default';
  return Array.isArray(availableModeIds) && availableModeIds.includes(wanted) ? wanted : '';
}

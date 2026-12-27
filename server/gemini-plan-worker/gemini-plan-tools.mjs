/**
 * The relay's tools for a gemini-plan session (plan §6.1): OAR's MCP server
 * (`relay_tool`, `preview`) as one stdio entry in session/new and
 * session/load, the tool names agy gives MCP tools, the one-time prompt note
 * that names them, and the prompt's image blocks.
 *
 * - The entry is OAR's own MCP server for this conversation, with `--tools`
 *   per the session's tool selection; none when no OAR tool is on, or when
 *   the operator switched the server off (OAR_MCP_SERVER=0). Its env holds
 *   only the relay-locating variables and the caller kind: no relay
 *   credential crosses ACP into agy. The server derives its conversation's
 *   token from the relay's secrets file, as it does for Grok.
 * - The caller kind `gemini-plan` caps relay_tool's wait_seconds at 150 in
 *   the server (agy ends an MCP call after 180 s): a longer wait is the
 *   "running → call wait again" path.
 * - A step_result-only session (OAR_TOOLS_POLICY) gets relay_tool alone; the
 *   permission policy then allows nothing but its step_result action, and
 *   the server runs step-only (OAR_MCP_STEP_ONLY): it calls the relay with
 *   the conversation's step token, never its agent token, and refuses every
 *   other action itself.
 * - Tool names: agy 1.5.24 calls an MCP tool `mcp_<server>_<tool>`, 1.5.26+
 *   goes through `call_mcp_tool` with the server and tool in its input. Both
 *   map back to the session tool key; any other server, tool or shape is
 *   unknown (null) and the policy denies it.
 * - Images: agy declares promptCapabilities.image, but no image has gone
 *   through it yet (G6 checks one live). Until then GEMINI_PLAN_ACCEPTS_IMAGES
 *   is false and attachments reach agy as file paths in the text.
 */
import {
  OAR_MCP_SERVER_NAME,
  OAR_MCP_TOOL_NAMES,
  buildOarMcpServerLaunch,
  isOarMcpServerDisabled,
  withOarMcpTools,
} from '../mcp/oar-mcp-server.mjs';
import { toAcpStdioMcpServer } from '../grok-worker/acp-client.mjs';
import { REMOTE_RELAY_TOOL_NAME } from '../../shared/remote-relay-tool-core.mjs';
import { PREVIEW_TOOL_NAME } from '../../shared/preview-tool-core.mjs';
import { agyMcpToolOf } from './gemini-plan-normalizer.mjs';
import { GEMINI_PLAN_PROVIDER_ID } from './agy-host-interface.mjs';

/** Whether this provider takes image attachments as ACP image blocks (G6 decides). */
export const GEMINI_PLAN_ACCEPTS_IMAGES = false;

const LAZY_MCP_TOOL = 'call_mcp_tool';
const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

/** Whether a session runs under a step_result-only tools policy. */
export function isStepOnlyPolicy(toolsPolicy) {
  return ['decision', 'none'].includes(String(toolsPolicy || '').trim());
}

/** The OAR tools a selection leaves on (null = every tool), in the server's order. */
export function oarToolsOn(tools, { toolsPolicy = '' } = {}) {
  if (isStepOnlyPolicy(toolsPolicy)) return [REMOTE_RELAY_TOOL_NAME];
  return OAR_MCP_TOOL_NAMES.filter((name) => tools?.[name] !== false);
}

/**
 * `mcpServersFor(tools)` for the turn runner: the ACP mcpServers entries of
 * one conversation. `launch` overrides the server launch (tests); null means
 * no server.
 */
export function createGeminiPlanMcpServers({
  conversationId,
  env = process.env,
  nodePath = process.execPath,
  toolsPolicy = '',
  launch = undefined,
  dbg = () => {},
} = {}) {
  const base = launch !== undefined
    ? (launch || null)
    : (() => {
      if (isOarMcpServerDisabled(env)) return null;
      try {
        return buildOarMcpServerLaunch({ nodePath, conversationId, env, callerKind: GEMINI_PLAN_PROVIDER_ID, stepOnly: isStepOnlyPolicy(toolsPolicy) });
      } catch (error) {
        dbg('oar mcp server unavailable', error?.message || String(error));
        return null;
      }
    })();
  return function mcpServersFor(tools) {
    if (!base) return [];
    const on = oarToolsOn(tools, { toolsPolicy });
    if (!on.length) return [];
    return [toAcpStdioMcpServer(withOarMcpTools(base, on), OAR_MCP_SERVER_NAME)];
  };
}

/**
 * An agy tool call's MCP identity: `{ server, tool, key, input }`, where key
 * is the session tool key (`relay_tool`, `preview`) or null for a tool OAR
 * does not serve, and input the tool's own arguments. `null` when the call is
 * no MCP call at all; `{ unknown: true }` when it looks like one but its
 * shape does not parse (denied).
 */
export function geminiPlanMcpToolOf(name, input = null) {
  const value = String(name || '').trim();
  const looksMcp = value === LAZY_MCP_TOOL || value.startsWith('mcp_');
  if (!looksMcp) return null;
  const parsed = agyMcpToolOf(value, input);
  if (!parsed) return { unknown: true };
  const ours = parsed.server === OAR_MCP_SERVER_NAME && OAR_MCP_TOOL_NAMES.includes(parsed.tool);
  let args = input;
  if (value === LAZY_MCP_TOOL) {
    const inner = input?.arguments ?? input?.args ?? input?.input;
    args = inner && typeof inner === 'object' ? inner : {};
  }
  return { server: parsed.server, tool: parsed.tool, key: ours ? parsed.tool : null, input: args && typeof args === 'object' ? args : {} };
}

/** The prompt note that names the relay's tools the way agy lists them. */
export function geminiPlanToolNamesNote(on) {
  const names = (Array.isArray(on) ? on : []).filter((name) => OAR_MCP_TOOL_NAMES.includes(name));
  if (!names.length) return '';
  const qualified = names.map((name) => `\`mcp_${OAR_MCP_SERVER_NAME}_${name}\``).join(' and ');
  const which = names.length === 1 ? 'tool is' : 'tools are';
  const cap = names.includes(REMOTE_RELAY_TOOL_NAME)
    ? ` One ${REMOTE_RELAY_TOOL_NAME} call waits at most 150 seconds: when it answers status "running", call its wait action again.`
    : '';
  return `The relay's ${which} on the MCP server \`${OAR_MCP_SERVER_NAME}\`: ${qualified}.${cap}`;
}

/**
 * The tool note once per agy process (a restart after a selection change
 * tells it again): `promptPrefix(message, {agent})` gives it until
 * `promptDelivered({agent})` reports that agy answered a prompt that carried
 * it.
 */
export function createGeminiPlanPromptPrefix({ getSessionTools = () => null, toolsPolicy = '' } = {}) {
  const told = new WeakSet();
  const offered = new WeakSet();
  function promptPrefix(_message, { agent } = {}) {
    if (!agent || told.has(agent)) return '';
    const note = geminiPlanToolNamesNote(oarToolsOn(getSessionTools() || null, { toolsPolicy }));
    if (note) offered.add(agent);
    return note;
  }
  function promptDelivered({ agent } = {}) {
    if (agent && offered.has(agent)) told.add(agent);
  }
  promptPrefix.promptDelivered = promptDelivered;
  return promptPrefix;
}

/** Whether a prompt may carry image blocks: OAR's switch and agy's capability. */
export function geminiPlanImagesAccepted({ acceptsImages = GEMINI_PLAN_ACCEPTS_IMAGES, promptCapabilities = {} } = {}) {
  return acceptsImages === true && promptCapabilities?.image === true;
}

/**
 * The prompt blocks of a turn: the text, then one ACP image block per image
 * attachment that carries its data inline (a data URL), when images are
 * accepted. Attachments known only by path stay in the text as paths; no
 * file is read here.
 */
export function buildGeminiPlanPromptBlocks(text, attachments = [], { acceptsImages = GEMINI_PLAN_ACCEPTS_IMAGES, promptCapabilities = {} } = {}) {
  const blocks = [{ type: 'text', text: String(text || '') }];
  if (!geminiPlanImagesAccepted({ acceptsImages, promptCapabilities })) return blocks;
  for (const attachment of Array.isArray(attachments) ? attachments : []) {
    const match = IMAGE_DATA_URL.exec(String(attachment?.dataUrl || '').trim());
    if (!match) continue;
    blocks.push({ type: 'image', mimeType: match[1].toLowerCase(), data: match[2].replace(/\s+/g, '') });
  }
  return blocks;
}

/** `promptBlocks(text, message, {agent})` for the turn runner. */
export function createGeminiPlanPromptBlocks({ acceptsImages = GEMINI_PLAN_ACCEPTS_IMAGES } = {}) {
  return function promptBlocks(text, message, { agent } = {}) {
    return buildGeminiPlanPromptBlocks(text, message?.attachments, { acceptsImages, promptCapabilities: agent?.promptCapabilities || {} });
  };
}

export { PREVIEW_TOOL_NAME, REMOTE_RELAY_TOOL_NAME };

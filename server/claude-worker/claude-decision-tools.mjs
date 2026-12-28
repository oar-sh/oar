/**
 * A step_result-only session (pipeline executors with
 * `tools: decision` or `tools: false`): the CLI gets one tool, step_result,
 * and nothing else.
 *
 * The relay sets the policy on the conversation (conversations.tools_policy)
 * and hands it to the worker at every launch as OAR_TOOLS_POLICY, with a
 * step token (OAR_STEP_TOKEN, `oart1_`) that opens step_result for this
 * conversation alone. The worker builds the step tool on that token and
 * the adapter puts decisionSessionOptions over the session's options:
 *
 *   - no built-in tool (`tools: []`, and every one named in disallowedTools);
 *   - one MCP server, this one, and no other (`strictMcpConfig`): not the
 *     relay's relay_tool or preview, not a server from a settings file;
 *   - no settings file (`settingSources: []`): no allow rule, hook, skill
 *     or MCP server of the user's or the folder's;
 *   - `dontAsk`: what is not allowed is refused, never asked and never
 *     bypassed; canUseTool refuses everything but step_result as well;
 *   - no hooks of the relay's either, and a CLI environment without the
 *     agent token or the step token: the CLI holds no relay credential.
 *
 * A step that names MCP servers (executor `mcp`, plan §3.6) also gets
 * those servers' gateway entries, the session's gateway token in each
 * entry's header (never in the env), and their tools: each tool of its
 * allow-list, or every tool of the server when it has none. Nothing else.
 */

import { loadAgentSdk } from '../agent-sdk-loader.mjs';
import { CLAUDE_OWN_MCP_SERVERS, claudeGatewayMcpServers, mcpToolServer } from './claude-mcp-servers.mjs';
import { AGENT_TOKEN_ENV, STEP_TOKEN_ENV, TOOLS_POLICY_ENV } from '../../shared/relay-credentials.mjs';
import { REMOTE_RELAY_STEP_RESULT_STATUSES } from '../../shared/remote-relay-pipeline-args.mjs';
import {
  REMOTE_RELAY_CALL_FAILED,
  executeRemoteRelayTool,
  formatRemoteRelayToolResult,
} from '../../shared/remote-relay-tool-core.mjs';

const { createSdkMcpServer, z } = await loadAgentSdk('claude');

export const STEP_MCP_SERVER_NAME = 'oar_step';
export const STEP_RESULT_TOOL_NAME = 'step_result';
export const STEP_RESULT_TOOL = `mcp__${STEP_MCP_SERVER_NAME}__${STEP_RESULT_TOOL_NAME}`;
export const DECISION_TOOLS_POLICIES = Object.freeze(['decision', 'none']);
const STEP_TOOL_TIMEOUT_MS = 120_000;

// The CLI's built-in tools, refused by name on top of `tools: []`.
export const CLAUDE_BUILTIN_TOOLS = Object.freeze([
  'Agent', 'Task', 'Bash', 'BashOutput', 'KillShell', 'Edit', 'MultiEdit', 'Write', 'Read', 'Glob', 'Grep',
  'NotebookEdit', 'NotebookRead', 'WebFetch', 'WebSearch', 'TodoWrite', 'ExitPlanMode', 'EnterPlanMode',
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'SlashCommand', 'Skill', 'AskUserQuestion', 'Monitor',
]);

/** The worker's policy from its environment: 'decision', 'none' or ''. */
export function toolsPolicyFromEnv(env = process.env) {
  const value = String(env?.[TOOLS_POLICY_ENV] || '').trim();
  return DECISION_TOOLS_POLICIES.includes(value) ? value : '';
}

const STEP_RESULT_DESCRIPTION = 'Report this pipeline step\'s result: its outputs, or status "failed" with a note when it cannot be done. '
  + 'This is the only way to answer; a reply in text is no result.';

/** step_result's input: the run, the step, the outputs, a status and a note. */
export const STEP_RESULT_ZOD_SCHEMA = z.object({
  run: z.string().describe('The run id the step prompt names.'),
  step: z.string().describe('The step id the step prompt names.'),
  outputs: z.record(z.string(), z.unknown()).optional().describe('The step\'s outputs, by name.'),
  status: z.enum(REMOTE_RELAY_STEP_RESULT_STATUSES).optional().describe('"failed" when the step cannot be done (with a note); "ok" otherwise.'),
  note: z.string().optional().describe('Why it failed, or a short remark.'),
});

/**
 * The step_result tool on the step token's API client: it reports to this
 * relay ('this') for this conversation, whatever relay the model names.
 */
export function createStepResultToolDefinition({ stepApi, getConversationId = () => '', dbg = () => {} } = {}) {
  return {
    name: STEP_RESULT_TOOL_NAME,
    description: STEP_RESULT_DESCRIPTION,
    inputSchema: STEP_RESULT_ZOD_SCHEMA,
    handler: async (args, extra) => {
      let result;
      try {
        const { run, step, outputs, status, note } = args || {};
        result = await executeRemoteRelayTool(
          { action: 'step_result', relay: 'this', run, step, ...(outputs ? { outputs } : {}), ...(status ? { status } : {}), ...(note ? { note } : {}) },
          { api: stepApi, conversationId: String(getConversationId() || ''), signal: extra?.signal || null },
        );
      } catch (error) {
        const message = error?.message || String(error);
        dbg('step_result failed', message);
        result = { ok: false, code: REMOTE_RELAY_CALL_FAILED, error: message };
      }
      return { content: [{ type: 'text', text: formatRemoteRelayToolResult(result) }] };
    },
  };
}

export function createStepMcpServer({ stepApi, getConversationId, dbg } = {}) {
  return createSdkMcpServer({
    name: STEP_MCP_SERVER_NAME,
    timeout: STEP_TOOL_TIMEOUT_MS,
    tools: [createStepResultToolDefinition({ stepApi, getConversationId, dbg })],
  });
}

/** Refuses every tool but step_result (the CLI asks for none it was not given; this holds if it did). */
export async function decisionCanUseTool(toolName, input) {
  if (toolName === STEP_RESULT_TOOL) return { behavior: 'allow', updatedInput: input };
  return { behavior: 'deny', message: 'This session may call step_result and nothing else.' };
}

/**
 * The step's gateway servers as delivered ({ url, token, servers: [{ name,
 * timeoutMs, tools? }] }): a map name -> allow-list (null: every tool of it).
 * OAR's own server names are never a gateway server's.
 */
export function stepGatewayServers(mcpGateway) {
  const out = new Map();
  for (const server of Array.isArray(mcpGateway?.servers) ? mcpGateway.servers : []) {
    const name = typeof server?.name === 'string' ? server.name : '';
    if (!name || CLAUDE_OWN_MCP_SERVERS.includes(name) || name.includes('__')) continue;
    const tools = Array.isArray(server.tools) ? server.tools.filter((tool) => typeof tool === 'string' && tool) : [];
    out.set(name, tools.length ? [...new Set(tools)].sort() : null);
  }
  return out;
}

/** allowedTools for those servers: `mcp__<server>__<tool>` per listed tool, `mcp__<server>__*` for a server without a list. */
export function stepGatewayAllowedTools(servers) {
  const out = [];
  for (const [name, tools] of servers) {
    if (tools) for (const tool of tools) out.push('mcp__' + name + '__' + tool);
    else out.push('mcp__' + name + '__*');
  }
  return out;
}

/** canUseTool: step_result, and exactly the step's servers' tools (within their allow-lists). */
export function stepCanUseTool(servers) {
  return async function canUseStepTool(toolName, input) {
    if (toolName === STEP_RESULT_TOOL) return { behavior: 'allow', updatedInput: input };
    const name = String(toolName || '');
    const server = mcpToolServer(name);
    if (server && servers.has(server)) {
      const tool = name.slice(('mcp__' + server + '__').length);
      const tools = servers.get(server);
      if (tool && (!tools || tools.includes(tool))) return { behavior: 'allow', updatedInput: input };
    }
    return { behavior: 'deny', message: 'This session may call step_result and the tools of the MCP servers its step names, nothing else.' };
  };
}

/** The CLI's environment: no relay credential, no policy variables. */
export function decisionSpawnEnv(env) {
  const next = { ...(env || process.env) };
  delete next[AGENT_TOKEN_ENV];
  delete next[STEP_TOKEN_ENV];
  delete next[TOOLS_POLICY_ENV];
  return next;
}

/**
 * A session's options with the policy over them. `stepMcpServer` null: the
 * worker has no step token, and the session gets no tool at all (no MCP
 * server either). `mcpGateway`: the delivery's gateway, whose servers are
 * the ones the step names (the relay turned every other off at the bootstrap).
 */
export function decisionSessionOptions(options, { stepMcpServer = null, mcpGateway = null } = {}) {
  const next = { ...options };
  delete next.hooks;
  delete next.allowDangerouslySkipPermissions;
  delete next.mcpServersDelivery;
  const settings = next.settings && typeof next.settings === 'object' ? next.settings : {};
  const servers = stepMcpServer ? stepGatewayServers(mcpGateway) : new Map();
  const gatewayEntries = servers.size
    ? claudeGatewayMcpServers({ url: mcpGateway.url, token: mcpGateway.token, servers: mcpGateway.servers.filter((server) => servers.has(server?.name)) })
    : {};
  return {
    ...next,
    // The flag layer outranks every settings file: no allow rule, and no default mode (bypass) of anyone's.
    settings: { ...settings, permissions: { defaultMode: 'dontAsk' } },
    tools: [],
    disallowedTools: [...CLAUDE_BUILTIN_TOOLS],
    allowedTools: stepMcpServer ? [STEP_RESULT_TOOL, ...stepGatewayAllowedTools(servers)] : [],
    mcpServers: stepMcpServer ? { ...gatewayEntries, [STEP_MCP_SERVER_NAME]: stepMcpServer } : {},
    strictMcpConfig: true,
    settingSources: [],
    permissionMode: 'dontAsk',
    canUseTool: servers.size ? stepCanUseTool(servers) : decisionCanUseTool,
    env: decisionSpawnEnv(options?.env),
  };
}

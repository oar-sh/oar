/**
 * OAR's answers to Codex's approval requests, and the sandbox and approval
 * settings of each turn (plan §3.1). The user is never asked per call (the
 * parity of Claude, Grok and gemini-plan sessions): this policy answers, and
 * only ever one-shot (`accept` / `decline`), never `acceptForSession`, an
 * exec-policy or network amendment, or a lasting MCP approval.
 *
 * Settings (codexTurnSettings):
 *
 * | OAR                              | sandbox            | approvalPolicy | collaborationMode |
 * |----------------------------------|--------------------|----------------|-------------------|
 * | plan, sandbox proven             | read-only          | on-request     | plan              |
 * | plan, win32 or self-test not ok  | read-only          | untrusted      | plan              |
 * | ask, agent, autopilot            | danger-full-access | on-request     | default           |
 * | any mode, builtin.shell/edit off | as the row         | untrusted      | as the row        |
 * | step_result-only (decision/none) | read-only          | untrusted      | default           |
 *
 * Codex's sandbox is never the only boundary for a command OAR accepts (6b
 * condition 4, as restated for option B in 0.9.51). Under `on-request`, Codex
 * asks OAR about every command whose program OAR's rules file names
 * (`<CODEX_HOME>/rules/oar.rules`, codex-rules.mjs: the plan allow-list's
 * programs, the shells, and wrappers and interpreters), and a command OAR
 * accepts still runs inside the turn's sandbox. In plan mode that is
 * read-only with no network, under OAR's allow-list (codex-plan-commands.mjs).
 * A program no rule names runs without asking OAR, inside that sandbox only.
 * The rules file is the same in every mode; in ask, agent and autopilot OAR
 * accepts each request once, so those modes run as before (no sandbox,
 * nothing refused). Under `never`, a prompt rule would reject the command
 * without asking, so no mode uses it.
 *
 * Under `untrusted` (the gated and step-only rows), Codex asks about every
 * command it does not trust, every file change and every MCP tool call
 * (`mcpServer/elicitation/request`, `_meta.codex_approval_kind`
 * `mcp_tool_call`); a command OAR accepts there may run outside the sandbox.
 *
 * Fail closed: on Windows (no sandbox), and until the sandbox self-test at
 * worker start has passed (`sandboxAvailable` in the context: false or
 * null), a plan turn runs under `untrusted` and declines every command. Only
 * plan mode: a user who picks ask, agent or autopilot gets that mode.
 *
 * Answers (decideCodexServerRequest):
 * - any request of a turn that has ended (its turnId among the settled
 *   ones): declined.
 * - a command: declined when the step policy is on or builtin.shell is off.
 *   In a plan turn it is also declined when:
 *   - the platform is win32, or the sandbox self-test failed or has not run;
 *   - it is stdin for a running process (`writeStdin`) or a human checkpoint
 *     (`humanCommand`);
 *   - it asks for more permissions or network;
 *   - it is not on the allow-list (planCommandRefusal), git diff/log/show
 *     included without --no-ext-diff and --no-textconv;
 *   - it is a git read of the working tree in a repository whose tracked
 *     files carry a filter driver (codex-plan-git-probe.mjs).
 *   Accepted once otherwise.
 * - a file change: declined in plan, under the step policy, or with
 *   builtin.edit off; accepted once otherwise.
 * - an MCP tool call: only OAR's own server (`oar`) and its tools; the step
 *   policy allows relay_tool's step_result to this relay and nothing else; a
 *   tool the session has off is declined. Any other elicitation is declined.
 * - extra permissions: none granted. request_user_input: no answers. A
 *   dynamic tool call: fails (OAR registers none). Auth refresh, attestation
 *   and anything unknown: a JSON-RPC error.
 */
import { OAR_MCP_SERVER_NAME, OAR_MCP_TOOL_NAMES } from '../mcp/oar-mcp-server.mjs';
import { REMOTE_RELAY_TOOL_NAME } from '../../shared/remote-relay-tool-core.mjs';
import { commandWords, planCommandRefusal } from './codex-plan-commands.mjs';
import { defaultGitFilterProbe, planGitFilterRefusal } from './codex-plan-git-probe.mjs';

export const CODEX_SHELL_KEY = 'builtin.shell';
export const CODEX_EDIT_KEY = 'builtin.edit';
export const CODEX_WEB_KEY = 'builtin.web';
export const STEP_ONLY_POLICIES = Object.freeze(['decision', 'none']);
const STEP_RELAYS = Object.freeze(['', 'this', 'self']);
const RELAY_MODES = Object.freeze(['plan', 'ask', 'agent', 'autopilot']);

export const CODEX_COMMAND_REQUESTS = Object.freeze(['item/commandExecution/requestApproval', 'execCommandApproval']);
export const CODEX_FILE_REQUESTS = Object.freeze(['item/fileChange/requestApproval', 'applyPatchApproval']);
const LEGACY_REQUESTS = new Set(['execCommandApproval', 'applyPatchApproval']);

function normalizedMode(mode) {
  const value = String(mode || 'agent').trim().toLowerCase();
  return RELAY_MODES.includes(value) ? value : 'agent';
}

export function isStepOnlyPolicy(toolsPolicy) {
  return STEP_ONLY_POLICIES.includes(String(toolsPolicy || '').trim());
}

function keyOff(tools, key) {
  return Boolean(tools) && tools[key] === false;
}

/**
 * Codex's sandbox is proven for plan mode: not win32, and the self-test at
 * worker start passed (`true`; `false` failed, `null` not run yet).
 */
export function planSandboxProven({ platform = process.platform, sandboxAvailable = null } = {}) {
  return String(platform || process.platform) !== 'win32' && sandboxAvailable === true;
}

/**
 * The sandbox, approval policy and collaboration mode of a turn.
 * `context`: `{ mode, tools, toolsPolicy, platform, sandboxAvailable }`.
 */
export function codexTurnSettings({ mode = 'agent', tools = null, toolsPolicy = '', platform = process.platform, sandboxAvailable = null } = {}) {
  const relayMode = normalizedMode(mode);
  if (isStepOnlyPolicy(toolsPolicy)) {
    return { sandbox: 'read-only', approvalPolicy: 'untrusted', collaborationMode: 'default', sandboxPolicy: { type: 'readOnly', networkAccess: false } };
  }
  const gated = keyOff(tools, CODEX_SHELL_KEY) || keyOff(tools, CODEX_EDIT_KEY);
  if (relayMode === 'plan') {
    // builtin.edit off changes nothing in plan (no edits at all). builtin.shell
    // off, or a sandbox not proven (win32, a failed or not yet run self-test),
    // keeps a plan turn on `untrusted`: Codex asks about every command, and
    // commandDecision declines each.
    const shellOff = keyOff(tools, CODEX_SHELL_KEY);
    const asked = shellOff || !planSandboxProven({ platform, sandboxAvailable });
    return { sandbox: 'read-only', approvalPolicy: asked ? 'untrusted' : 'on-request', collaborationMode: 'plan', sandboxPolicy: { type: 'readOnly', networkAccess: false } };
  }
  return {
    sandbox: 'danger-full-access',
    approvalPolicy: gated ? 'untrusted' : 'on-request',
    collaborationMode: 'default',
    sandboxPolicy: { type: 'dangerFullAccess' },
  };
}

export { isPlanReadOnlyCommand } from './codex-plan-commands.mjs';

const PLAN_DECLINED_KINDS = Object.freeze(['writeStdin', 'humanCommand']);

function commandDecision(params, context) {
  if (isStepOnlyPolicy(context.toolsPolicy)) return { allow: false, reason: 'this session may call step_result and nothing else' };
  if (keyOff(context.tools, CODEX_SHELL_KEY)) return { allow: false, reason: `${CODEX_SHELL_KEY} is off for this session` };
  if (normalizedMode(context.mode) === 'plan') {
    if (String(context.platform || process.platform) === 'win32') return { allow: false, reason: 'plan mode on Windows: no commands (Codex has no sandbox there)' };
    if (context.sandboxAvailable !== true) {
      return { allow: false, reason: context.sandboxAvailable === false ? 'plan mode without Codex\'s sandbox: no commands' : 'plan mode before Codex\'s sandbox self-test passed: no commands' };
    }
    if (PLAN_DECLINED_KINDS.includes(String(params?.kind || 'command'))) return { allow: false, reason: `plan mode: no ${params.kind}` };
    if (params?.additionalPermissions || params?.networkApprovalContext || params?.proposedNetworkPolicyAmendments?.length) {
      return { allow: false, reason: 'plan mode: no extra permissions' };
    }
    const refusal = planCommandRefusal(params);
    if (refusal) return { allow: false, reason: refusal };
    const filtered = planGitFilterRefusal(commandWords(params?.command), {
      cwd: String(params?.cwd || context.cwd || ''),
      probe: context.gitFilterProbe || defaultGitFilterProbe,
    });
    if (filtered) return { allow: false, reason: filtered };
  }
  return { allow: true, reason: 'command' };
}

/** A request that names a turn that has ended: nothing of it is decided under the running turn. */
function endedTurnOf(params, context) {
  const turnId = String(params?.turnId || '');
  const settled = context.settledTurnIds;
  return Boolean(turnId && settled && typeof settled.has === 'function' && settled.has(turnId));
}

function fileDecision(_params, context) {
  if (isStepOnlyPolicy(context.toolsPolicy)) return { allow: false, reason: 'this session may call step_result and nothing else' };
  if (normalizedMode(context.mode) === 'plan') return { allow: false, reason: 'plan mode: no edits' };
  if (keyOff(context.tools, CODEX_EDIT_KEY)) return { allow: false, reason: `${CODEX_EDIT_KEY} is off for this session` };
  return { allow: true, reason: 'file change' };
}

/** An MCP elicitation that is a tool-call approval: `{ server, tool, input }`, else null. */
export function mcpToolApprovalOf(params = {}) {
  const meta = params?._meta;
  if (!meta || typeof meta !== 'object' || meta.codex_approval_kind !== 'mcp_tool_call') return null;
  return {
    server: String(params.serverName || ''),
    tool: String(meta.tool_name || ''),
    input: meta.tool_params && typeof meta.tool_params === 'object' ? meta.tool_params : {},
  };
}

function mcpDecision(params, context) {
  const call = mcpToolApprovalOf(params);
  if (!call) return { allow: false, reason: 'an MCP elicitation that is no tool approval' };
  if (call.server !== OAR_MCP_SERVER_NAME || !OAR_MCP_TOOL_NAMES.includes(call.tool)) {
    return { allow: false, reason: `the MCP tool ${call.server}/${call.tool} is not OAR's` };
  }
  if (isStepOnlyPolicy(context.toolsPolicy)) {
    const relay = String(call.input?.relay ?? '').trim().toLowerCase();
    const step = call.tool === REMOTE_RELAY_TOOL_NAME
      && String(call.input?.action || '').trim() === 'step_result'
      && STEP_RELAYS.includes(relay);
    return step ? { allow: true, reason: 'step_result' } : { allow: false, reason: 'this session may call step_result and nothing else' };
  }
  if (keyOff(context.tools, call.tool)) return { allow: false, reason: `${call.tool} is off for this session` };
  return { allow: true, reason: call.tool };
}

export class CodexRequestRefused extends Error {
  constructor(message, code = -32000) {
    super(message);
    this.code = code;
  }
}

/**
 * The response to one server request: `{ result, allow, reason }`.
 * `context`: `{ mode, tools, toolsPolicy, platform, sandboxAvailable, settledTurnIds }`.
 * Throws CodexRequestRefused for a request OAR answers with an error.
 */
export function decideCodexServerRequest(method, params = {}, context = {}) {
  const ended = endedTurnOf(params, context);
  if (CODEX_COMMAND_REQUESTS.includes(method) || CODEX_FILE_REQUESTS.includes(method)) {
    const decision = ended
      ? { allow: false, reason: 'a request of a turn that has ended' }
      : CODEX_COMMAND_REQUESTS.includes(method) ? commandDecision(params, context) : fileDecision(params, context);
    const result = LEGACY_REQUESTS.has(method)
      ? { decision: decision.allow ? 'approved' : 'denied' }
      : { decision: decision.allow ? 'accept' : 'decline' };
    return { result, ...decision };
  }
  switch (method) {
    case 'mcpServer/elicitation/request': {
      const decision = ended ? { allow: false, reason: 'a request of a turn that has ended' } : mcpDecision(params, context);
      // One call only: no `_meta.persist`, so nothing is remembered.
      return { result: decision.allow ? { action: 'accept', content: {} } : { action: 'decline' }, ...decision };
    }
    case 'item/permissions/requestApproval':
      return { result: { permissions: {}, scope: 'turn' }, allow: false, reason: 'no extra permissions' };
    case 'item/tool/requestUserInput':
      return { result: { answers: {} }, allow: false, reason: 'no user input from a Codex tool; ask in the reply' };
    case 'item/tool/call':
      return { result: { success: false, errorMessage: 'OAR registers no dynamic tools' }, allow: false, reason: 'dynamic tool' };
    default:
      throw new CodexRequestRefused(`OAR does not answer ${method || 'this request'}`);
  }
}

/**
 * The runner's request handler over a live context: `getContext()` →
 * `{ mode, tools, toolsPolicy, platform, sandboxAvailable, settledTurnIds }`.
 */
export function createCodexApprovalPolicy({ getContext = () => ({}), dbg = () => {} } = {}) {
  return function onServerRequest(method, params = {}) {
    let decided;
    try {
      decided = decideCodexServerRequest(method, params, getContext() || {});
    } catch (error) {
      dbg('codex request refused', method, error?.message || String(error));
      throw error;
    }
    const what = String(params?.command || mcpToolApprovalOf(params)?.tool || params?.itemId || '').slice(0, 80);
    dbg('codex approval', method, what, decided.allow ? 'accept' : 'decline', decided.reason);
    return decided.result;
  };
}

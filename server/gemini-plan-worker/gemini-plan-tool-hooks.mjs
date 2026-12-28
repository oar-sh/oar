/**
 * The G3 hooks of the gemini-plan turn runner in one place, for the session
 * worker: mcpServersFor, permissionPolicy, prepareTurn, promptPrefix and
 * promptBlocks over one shared turn context.
 *
 * prepareTurn records the turn's relay mode and selection for the policy
 * (a request outside a turn keeps the last), and puts agy in its `plan` mode
 * for a plan turn and back in `default` after, when agy lists those modes.
 */
import { agyModeFor, createGeminiPlanPermissionPolicy } from './gemini-plan-permissions.mjs';
import { STEP_TOKEN_ENV, TOOLS_POLICY_ENV } from '../../shared/relay-credentials.mjs';
import {
  GEMINI_PLAN_ACCEPTS_IMAGES,
  createGeminiPlanMcpServers,
  createGeminiPlanPromptBlocks,
  createGeminiPlanPromptPrefix,
} from './gemini-plan-tools.mjs';

export function createGeminiPlanToolHooks({
  conversationId,
  env = process.env,
  nodePath = process.execPath,
  getSessionTools = () => null,
  getMcpGateway = () => null,
  toolsPolicy = '',
  mcpLaunch = undefined,
  acceptsImages = GEMINI_PLAN_ACCEPTS_IMAGES,
  dbg = () => {},
} = {}) {
  const context = { mode: 'agent', tools: getSessionTools() || null, toolsPolicy };
  const mcpServersFor = createGeminiPlanMcpServers({
    conversationId, env, nodePath, toolsPolicy, getMcpGateway, ...(mcpLaunch !== undefined ? { launch: mcpLaunch } : {}), dbg,
  });
  const permissionPolicy = createGeminiPlanPermissionPolicy({
    getContext: () => ({ ...context, tools: getSessionTools() || context.tools, gateway: getMcpGateway() || null }),
    dbg,
  });

  async function prepareTurn({ message, agent } = {}) {
    context.mode = String(message?.relayMode || 'agent').trim().toLowerCase() || 'agent';
    context.tools = getSessionTools() || null;
    const modeId = agyModeFor(context.mode, agent?.availableModeIds);
    if (modeId && agent?.setMode && modeId !== agent.currentModeId) {
      const switched = await agent.setMode(modeId);
      if (!switched?.ok) dbg('agy mode not switched', modeId, switched?.reason || '');
    }
  }

  const promptPrefix = createGeminiPlanPromptPrefix({ getSessionTools, toolsPolicy });
  const runnerOptions = Object.freeze({
    mcpServersFor,
    permissionPolicy,
    prepareTurn,
    promptPrefix,
    promptBlocks: createGeminiPlanPromptBlocks({ acceptsImages }),
    promptDelivered: promptPrefix.promptDelivered,
  });
  return { context, ...runnerOptions, runnerOptions };
}

/**
 * The step_result-only policy from a worker's environment ('decision',
 * 'none' or ''), and the step token taken out of that environment: agy never
 * sees it (its env is built from this process's).
 */
export function takeGeminiPlanToolsPolicy(env = process.env) {
  const raw = String(env?.[TOOLS_POLICY_ENV] || '').trim();
  delete env[STEP_TOKEN_ENV];
  return ['decision', 'none'].includes(raw) ? raw : '';
}

/**
 * The session worker's start: the tools policy, and the environment agy's
 * launch and the MCP entry are built from, with the step token gone from it
 * and from `env` itself (the policy variable too: agy has no use for it).
 */
export function prepareGeminiPlanWorkerEnv(env = process.env) {
  const toolsPolicy = takeGeminiPlanToolsPolicy(env);
  const launchEnv = { ...env };
  delete launchEnv[STEP_TOKEN_ENV];
  delete launchEnv[TOOLS_POLICY_ENV];
  return { toolsPolicy, launchEnv };
}

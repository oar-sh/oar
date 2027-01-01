/**
 * The environment a session worker is launched with.
 *
 * buildSessionWorkerLaunchEnv() is the relay's base, built once at its start
 * from its own environment: no inherited agent token, the user's own temp
 * folder (not the data folder's tmp/ the relay points SQLite at), and the package root,
 * server folder, config file, relay tools and log folder filled in where the
 * environment names none.
 *
 * createSessionWorkerLaunchEnv(deps) binds the per-session environments over
 * that base: every provider's variables cleared, then the session's provider
 * bound with the chat's own model (and its key, folder or SDK), and the
 * session's agent token. It reads deps at each call and keeps no state.
 */

import path from 'node:path';

import { AGENT_TOKEN_ENV, STEP_TOKEN_ENV, TOOLS_POLICY_ENV } from '../../shared/relay-credentials.mjs';
import { toolsPolicyLaunchRefusal } from './conversation-tools-policy.mjs';
import { SESSION_TOOLS_ENV, readSessionTools } from '../../shared/session-tools.mjs';
import { REMOTE_RELAY_NOTIFY_ENV } from '../../shared/remote-relay-notify.mjs';
import { restoreSqliteTempEnv } from './database-file.mjs';
import { resolveCopilotSdkLaunchPath } from '../copilot-sdk-runtime.mjs';
import { modelBridgeClaudeConfigDir } from '../model-bridge/bridge-paths.mjs';
import { isModelBridgeProviderType } from '../../shared/model-bridge-providers.mjs';
import { applyModelBridgeProviderEnvironment, modelBridgeDisabledMessage } from './model-bridge-launch.mjs';
import { createModelBridgeSettingsService } from './model-bridge-settings-service.mjs';
import { applyGeminiPlanProviderEnvironment, geminiPlanDisabledMessage } from './gemini-plan-launch.mjs';
import { geminiPlanLaunchSettings } from '../gemini-plan/gemini-plan-provider.mjs';
import { GEMINI_PLAN_PROVIDER_ID } from '../../shared/gemini-plan.mjs';
import { applyCodexPlanLaunch, applyCodexPlanProviderEnvironment, applyOpenAICodexLaunch, applyOpenAICodexProviderEnvironment } from '../openai-codex/codex-worker-launch.mjs';
import { CODEX_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID } from '../../shared/openai-codex.mjs';
import { codexBillingResumeThread } from './codex-billing-switch-service.mjs';
import { createQwenSettingsService } from './qwen-provider-settings.mjs';
import { QWEN_PROVIDER_TYPE } from '../../shared/qwen-image.mjs';
import { applyClaudeApiProviderEnvironment, applyClaudeCloudProviderEnvironment, applyClaudeProviderEnvironment, applyCopilotSdkProviderEnvironment, applyCursorProviderEnvironment, applyDeepSeekProviderEnvironment, applyGrokProviderEnvironment, applyImageWorkerEnvironment, applyOpenAIProviderEnvironment } from './session-worker-launch-service.mjs';

/**
 * @param {object} paths
 * @param {string} paths.repoRoot the package root (COPILOT_WEB_RELAY_ROOT)
 * @param {string} paths.serverDir the relay's server folder (COPILOT_WEB_RELAY_SERVER_DIR)
 * @param {string} paths.configPath the relay's config file (COPILOT_WEB_RELAY_CONFIG)
 */
export function buildSessionWorkerLaunchEnv({ repoRoot, serverDir, configPath }) {
  // Workers and the CLIs they start keep the user's TEMP/TMP (SQLITE_TMPDIR):
  // only the relay's own SQLite writes into the data folder's tmp/.
  const next = restoreSqliteTempEnv({ ...process.env });
  // Each session gets its own agent token (buildSessionWorkerLaunchEnvWithAgentToken);
  // one this relay inherited (started from an agent's shell) is never passed on.
  delete next[AGENT_TOKEN_ENV];
  delete next[STEP_TOKEN_ENV];
  delete next[TOOLS_POLICY_ENV];
  if (!String(next.COPILOT_WEB_RELAY_ROOT || '').trim()) {
    next.COPILOT_WEB_RELAY_ROOT = repoRoot;
  }
  if (!String(next.COPILOT_WEB_RELAY_SERVER_DIR || '').trim()) {
    next.COPILOT_WEB_RELAY_SERVER_DIR = serverDir;
  }
  if (!String(next.COPILOT_WEB_RELAY_CONFIG || '').trim()) {
    next.COPILOT_WEB_RELAY_CONFIG = configPath;
  }
  if (!String(next.COPILOT_WEB_RELAY_TOOLS || '').trim()) {
    next.COPILOT_WEB_RELAY_TOOLS = path.join(serverDir, 'relay-tools.md');
  }
  if (!String(next.COPILOT_WEB_RELAY_LOG_DIR || '').trim()) {
    next.COPILOT_WEB_RELAY_LOG_DIR = path.join(serverDir, 'logs');
  }
  return next;
}

/**
 * @param {object} deps
 * @param {object} deps.stmts the relay's prepared statements
 * @param {object} deps.config the relay's config (a getter: the runtime's `config` binding)
 * @param {object} deps.sessionWorkerLaunchEnv the relay's one base environment (buildSessionWorkerLaunchEnv)
 * @param {string} deps.dataDir the relay's resolved data folder
 * @param {string} deps.deepseekClaudeConfigDir where DeepSeek workers keep their Claude Code state
 * @param {() => object} deps.getCursorProviderSettings
 * @param {() => object} deps.getDeepSeekProviderSettings
 * @param {() => object} deps.getClaudeApiProviderSettings
 * @param {() => string} deps.readGrokApiKey
 * @param {() => object} deps.getOpenAIProviderSettings
 * @param {(id: string) => string} deps.agentTokenForConversation the agent token of a session's conversation
 * @param {(id: string) => string} deps.readToolsPolicy the tools policy on a conversation's row ('' for none)
 * @param {(id: string) => string} deps.mintStepToken the step token of a conversation
 * @param {() => boolean} [deps.hasTelegramBot] Telegram is set up here: agents are offered relay_tool notify
 */
export function createSessionWorkerLaunchEnv(deps) {
  // No stand-in for either: a relay that cannot read the policy must not
  // launch its sessions as if they had none.
  for (const name of ['readToolsPolicy', 'mintStepToken']) {
    if (typeof deps?.[name] !== 'function') throw new Error(`createSessionWorkerLaunchEnv requires ${name}`);
  }
  return {
    buildSessionWorkerLaunchEnvForSession: (targetSessionId) => buildSessionWorkerLaunchEnvForSession(deps, targetSessionId),
    buildSessionWorkerLaunchEnvWithAgentToken: (targetSessionId) => buildSessionWorkerLaunchEnvWithAgentToken(deps, targetSessionId),
  };
}

function buildSessionWorkerLaunchEnvForSession(deps, targetSessionId) {
  const { stmts, config, sessionWorkerLaunchEnv, dataDir, deepseekClaudeConfigDir, getCursorProviderSettings, getDeepSeekProviderSettings, getClaudeApiProviderSettings, readGrokApiKey, getOpenAIProviderSettings } = deps;
  const normalizedTargetSessionId = String(targetSessionId || '').trim();
  const runtimeSession = stmts.getRuntimeSessionBySdkSessionId.get(normalizedTargetSessionId)
    || stmts.getRuntimeSessionByConversation.get(normalizedTargetSessionId)
    || null;
  const providerType = String(runtimeSession?.provider_type || 'github').trim().toLowerCase();
  // Clear every provider's variables first (the appliers' kind-guarded deletes
  // keep the chained clears order-independent), then apply only the bound one.
  const cleared = applyImageWorkerEnvironment(applyCodexPlanProviderEnvironment(applyOpenAICodexProviderEnvironment(applyGeminiPlanProviderEnvironment(applyModelBridgeProviderEnvironment(applyClaudeApiProviderEnvironment(applyDeepSeekProviderEnvironment(applyClaudeCloudProviderEnvironment(applyCopilotSdkProviderEnvironment(applyGrokProviderEnvironment(applyCursorProviderEnvironment(applyClaudeProviderEnvironment(applyOpenAIProviderEnvironment(sessionWorkerLaunchEnv)))))))))))));
  // A Claude Cloud conversation gets its own worker and nothing else: it must
  // never reach the Copilot fall-through at the end of this function. The
  // environment names the worker and the model, no credential. Every
  // provider's model is the chat's own: no settings model stands in (a turn
  // without one fails at the claim, modelRequiredFence).
  if (providerType === 'claude-cloud') {
    const cloudModel = String(runtimeSession?.provider_model || runtimeSession?.model || '').trim();
    return applyClaudeCloudProviderEnvironment(cleared, {
      enabled: true,
      model: cloudModel,
    });
  }
  if (providerType === 'claude') {
    const claudeModel = String(runtimeSession?.provider_model || runtimeSession?.model || '').trim();
    return applyClaudeProviderEnvironment(cleared, {
      enabled: true,
      model: claudeModel,
    });
  }
  if (providerType === 'cursor') {
    const cursorSettings = getCursorProviderSettings();
    const cursorModel = String(runtimeSession?.provider_model || runtimeSession?.model || '').trim();
    return applyCursorProviderEnvironment(cleared, {
      enabled: true,
      model: cursorModel,
      apiKey: cursorSettings.apiKey,
      dataDir,
    });
  }
  // A DeepSeek conversation gets its own worker and must never reach the
  // Copilot fall-through below. Without a key the applier throws, and the
  // conversation gets the launch note.
  if (providerType === 'deepseek') {
    const deepseekSettings = getDeepSeekProviderSettings();
    return applyDeepSeekProviderEnvironment(cleared, {
      enabled: true,
      model: String(runtimeSession?.provider_model || runtimeSession?.model || '').trim(),
      apiKey: deepseekSettings.apiKey,
      baseUrl: deepseekSettings.baseUrl,
      configDir: deepseekClaudeConfigDir,
    });
  }
  // A Claude API conversation gets its own worker, never the Copilot
  // fall-through below nor a Claude one on the host's subscription login.
  // Without a key the applier throws, and the conversation gets the launch
  // note. No config dir of its own: the chat is a Claude chat in the host's
  // Claude Code state, billed to the key.
  if (providerType === 'claude-api') {
    const claudeApiSettings = getClaudeApiProviderSettings();
    return applyClaudeApiProviderEnvironment(cleared, {
      enabled: true,
      model: String(runtimeSession?.provider_model || runtimeSession?.model || '').trim(),
      apiKey: claudeApiSettings.apiKey,
    });
  }
  // An OpenAI API or Gemini conversation: the bridge worker, with the key from
  // the provider's settings (readAppSettingValue). Without a key, or with the
  // provider switched off in Settings, no worker starts and the conversation
  // gets the launch note.
  if (isModelBridgeProviderType(providerType)) {
    const bridgeSettings = createModelBridgeSettingsService({ readSetting: deps.readAppSettingValue || (() => '') }).getSettings(providerType);
    if (bridgeSettings.configured && !bridgeSettings.enabled) throw new Error(modelBridgeDisabledMessage(providerType));
    return applyModelBridgeProviderEnvironment(cleared, {
      kind: providerType,
      enabled: true,
      model: String(runtimeSession?.provider_model || runtimeSession?.model || '').trim(),
      apiKey: bridgeSettings.apiKey,
      baseUrl: bridgeSettings.baseUrl,
      configDir: modelBridgeClaudeConfigDir(dataDir, providerType),
      levers: bridgeSettings.levers,
    });
  }
  // A gemini-plan conversation: its own worker, which runs the user's agy
  // over ACP; no key. Switched off in Settings, no worker starts and the
  // conversation gets the launch note. The data dir is the relay's own,
  // resolved one, as for Cursor: the worker refuses to start agy without it.
  if (providerType === GEMINI_PLAN_PROVIDER_ID) {
    const geminiPlanSettings = geminiPlanLaunchSettings(deps.readAppSettingValue);
    if (!geminiPlanSettings.enabled) throw new Error(geminiPlanDisabledMessage());
    return applyGeminiPlanProviderEnvironment(cleared, {
      enabled: true,
      model: String(runtimeSession?.provider_model || runtimeSession?.model || '').trim(),
      agyPath: geminiPlanSettings.agyPath,
      pinCopy: geminiPlanSettings.pinCopy,
      dataDir,
    });
  }
  // An OpenAI API (Codex engine) conversation: its own worker, which runs the pinned
  // Codex against its loopback tap, on the OpenAI provider's key and switch
  // (openai-codex/codex-worker-launch.mjs). Without a key, or with OpenAI
  // switched off, no worker starts and the conversation gets the launch note.
  if (providerType === OPENAI_CODEX_PROVIDER_ID) {
    return applyOpenAICodexLaunch(cleared, {
      readSetting: deps.readAppSettingValue || (() => ''),
      model: String(runtimeSession?.provider_model || runtimeSession?.model || '').trim(),
      dataDir,
      billingResume: codexBillingResumeThread(stmts, runtimeSession),
    });
  }
  // A Codex (ChatGPT plan) conversation: the same worker in plan mode, on
  // the plan home's sign-in; no key. Switched off, or nobody signed in, no
  // worker starts and the conversation gets the launch note.
  if (providerType === CODEX_PLAN_PROVIDER_ID) {
    return applyCodexPlanLaunch(cleared, {
      readSetting: deps.readAppSettingValue || (() => ''),
      model: String(runtimeSession?.provider_model || runtimeSession?.model || '').trim(),
      dataDir,
      billingResume: codexBillingResumeThread(stmts, runtimeSession),
    });
  }
  if (providerType === 'grok') {
    const grokModel = String(runtimeSession?.provider_model || runtimeSession?.model || '').trim();
    return applyGrokProviderEnvironment(cleared, {
      enabled: true,
      model: grokModel,
      // Re-thread the host-level CLI override: the clear chain above deletes
      // GROK_CLI_COMMAND from the launch env, so without this the worker
      // could never see it.
      command: String(process.env.GROK_CLI_COMMAND || process.env.GROK_COMMAND || '').trim(),
      apiKey: readGrokApiKey(),
    });
  }
  // A Qwen Image conversation: the image-only worker (server/image-worker/),
  // never the Copilot fall-through below. It names no key: the relay holds
  // the key and makes the call itself. Qwen switched off or not set up: no
  // worker starts, and the conversation gets the launch note.
  if (providerType === QWEN_PROVIDER_TYPE) {
    const qwen = createQwenSettingsService({ readSetting: deps.readAppSettingValue || (() => '') }).resolveImageSettings();
    if (!qwen.ok) throw new Error(qwen.error);
    return applyImageWorkerEnvironment(cleared, { enabled: true });
  }
  // Only the two providers the Copilot SDK worker serves get this far: github
  // (and any unknown provider, which binds to github) and openai. The SDK is
  // the one inside the Copilot CLI's newest version folder, looked up on
  // every launch: a CLI installed or updated since the relay started is
  // found, and a version folder that is gone is not used. With none the
  // lookup throws, and the conversation gets the launch note.
  const sdkPath = resolveCopilotSdkLaunchPath({ config, env: sessionWorkerLaunchEnv });
  if (providerType !== 'openai') {
    return applyCopilotSdkProviderEnvironment(cleared, {
      enabled: true,
      model: String(runtimeSession?.provider_model || runtimeSession?.model || '').trim(),
      sdkPath,
    });
  }
  const settings = getOpenAIProviderSettings();
  const model = String(runtimeSession?.provider_model || runtimeSession?.model || '').trim();
  // BYOK first, worker kind second: the OpenAI applier owns the
  // COPILOT_PROVIDER_* family (the SDK worker re-expresses it as the session's
  // inference.providers because the runtime ignores it for SDK-created
  // sessions), and the SDK applier adds the worker kind on top.
  const openAiEnv = applyOpenAIProviderEnvironment(cleared, {
    enabled: true,
    apiKey: settings.apiKey,
    model,
    baseUrl: settings.baseUrl,
  });
  return applyCopilotSdkProviderEnvironment(openAiEnv, { enabled: true, model, sdkPath });
}
// The session's environment plus its agent token: OAR_AGENT_TOKEN is what the
// worker, its CLI, the CLI's tools and MCP servers authenticate with. It opens
// only the routes agents may use (shared/relay-route-policy.mjs).
// A conversation with a tools policy (read from its row at every
// launch) gets OAR_TOOLS_POLICY and its step token as well: its worker gives
// the CLI step_result alone. Under a provider that cannot enforce that the
// launch throws (no worker, a launch note without any token in it).
// Every launch also gets OAR_SESSION_TOOLS, the session's tool selection as
// its worker applies it (shared/session-tools.mjs; not a secret), and
// OAR_TELEGRAM_NOTIFY=1 only while a bot has a linked chat
// (shared/remote-relay-notify.mjs).
function buildSessionWorkerLaunchEnvWithAgentToken(deps, targetSessionId) {
  const { stmts, agentTokenForConversation, readToolsPolicy, mintStepToken } = deps;
  const env = buildSessionWorkerLaunchEnvForSession(deps, targetSessionId);
  const normalizedTargetSessionId = String(targetSessionId || '').trim();
  const runtimeSession = stmts.getRuntimeSessionBySdkSessionId.get(normalizedTargetSessionId)
    || stmts.getRuntimeSessionByConversation.get(normalizedTargetSessionId)
    || null;
  const conversationId = runtimeSession?.conversation_id || normalizedTargetSessionId;
  const agentToken = agentTokenForConversation(conversationId);
  const next = { ...env };
  delete next[AGENT_TOKEN_ENV];
  delete next[STEP_TOKEN_ENV];
  delete next[TOOLS_POLICY_ENV];
  if (agentToken) next[AGENT_TOKEN_ENV] = agentToken;
  next[SESSION_TOOLS_ENV] = JSON.stringify(readSessionTools(stmts.getConvAnyStatus?.get?.(conversationId)?.tools_json));
  delete next[REMOTE_RELAY_NOTIFY_ENV];
  let telegram = false;
  try { telegram = deps.hasTelegramBot?.() === true; } catch { telegram = false; }
  if (telegram) next[REMOTE_RELAY_NOTIFY_ENV] = '1';
  const policy = readToolsPolicy(conversationId);
  if (!policy) return next;
  const refusal = toolsPolicyLaunchRefusal(policy, String(runtimeSession?.provider_type || 'github').trim().toLowerCase());
  if (refusal) throw new Error(refusal);
  let stepToken = '';
  try { stepToken = mintStepToken(conversationId); } catch { stepToken = ''; }
  if (!stepToken) throw new Error('this session may use step_result alone, and the relay could not make its step token; it is not started');
  next[TOOLS_POLICY_ENV] = policy;
  next[STEP_TOKEN_ENV] = stepToken;
  return next;
}

'use strict';

// POST /api/conversation/bootstrap: a new conversation with its provider,
// model, mode, workspace root and group, registered by registerSessionsRoutes.
import { randomUUID } from 'crypto';
import { persistConversationPreferences } from '../services/conversation-preferences-service.mjs';
import { copilotOffCreateRefusal, isCopilotCatalogModel } from '../services/copilot-settings-service.mjs';
import {
  checkRequestedProviderModel,
  isAutoModelId,
  isProviderModelAvailable,
  resolveProviderModelSelection,
  unknownProviderModelText,
} from '../services/provider-model-selection.mjs';
import {
  resolveProviderReasoningEffort,
  supportedReasoningEffortsForProviderModel,
} from '../services/provider-reasoning-effort.mjs';
import {
  CLAUDE_API_PROVIDER_LABEL,
  CLAUDE_API_PROVIDER_TYPE,
} from '../services/claude-api-settings-service.mjs';
import {
  DEEPSEEK_PROVIDER_TYPE,
  DEFAULT_DEEPSEEK_REASONING_EFFORT,
  deepseekReasoningEffortFor,
} from '../../shared/deepseek-models.mjs';
import {
  readWorkspaceRootPathFromBody,
  validateRequestedWorkspaceRoot } from '../services/workspace-root-path-policy.mjs';
import { parseRemoteRelayOriginJson } from '../repositories/remote-relay-repository.mjs';
import { admitRemoteRelayRequest, isDirectAgentRequest, remoteOriginAnswerFields } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { createSessionProjectRefs, projectRefAnswer, projectRefRefusal, requestedProjectRef, settledProjectRef } from '../services/session-project-ref.mjs';
import { ProjectError } from '../services/project-service.mjs';
import { pausedBootstrapRefusal, settledRefTrust } from '../services/project-pause-hold.mjs';
import { createImportStart, importStartRefusal, readImportRequest, relayToolOffered } from '../services/project-import-start.mjs';
import { queueIntoConversation } from '../repositories/queue-insert.mjs';
import { createPipelineSessionRepository } from '../repositories/pipeline-session-repository.mjs';
import { peerPipelineRef } from '../services/remote-relay-session-create.mjs';
import { peerEntryOf, stepLinkAtBootstrap } from '../services/pipeline-step-link.mjs';
import { bootstrapToolsPolicy, writeToolsPolicy } from '../services/conversation-tools-policy.mjs';
import { bootstrapStepMcp, withStepMcpKeys, writeStepMcpAllowLists } from '../services/step-mcp-bootstrap.mjs';
import { newSessionTools, requestedSessionTools, toolsSetByOrigin, writeConversationTools } from '../services/session-tools-service.mjs';
import { GROUP_NAME_MAX } from '../repositories/conversation-group-repository.mjs';
import { agentGroupCreateDecision, agentGroupRefusal, newGroupName, useGroupTicket } from '../services/remote-relay-group-gate.mjs';
import { AUTH_ERROR_CODES, AUTH_RELAY_TOOL_REQUIRED_MESSAGE } from '../../shared/relay-route-policy.mjs';
import {
  CLAUDE_LONG_CONTEXT_SUFFIX_PATTERN,
} from '../../shared/model-id.mjs';
import {
  isOpenAIImageModelId,
} from '../../shared/openai-image-options.mjs';
import { stripModelTierSuffix } from '../../shared/claude-cloud/repo-url.mjs';
import { QWEN_IMAGE_MODELS, isQwenImageModelId } from '../../shared/qwen-image-options.mjs';
import { QWEN_PROVIDER_TYPE } from '../../shared/qwen-image.mjs';
import { qwenBootstrapRefusal, qwenImageModelRequiredRefusal } from './messages-intake-image.mjs';
import { MODEL_BRIDGE_PROVIDER_TYPES, isModelBridgeProviderType, modelBridgeProvider } from '../../shared/model-bridge-providers.mjs';
import { modelBridgeDefaultEffort, modelBridgeOfferedModels } from '../../shared/model-bridge-catalogs.mjs';
import { CODEX_PLAN_BOOTSTRAP_PROVIDER, OPENAI_CODEX_BOOTSTRAP_PROVIDER, isCodexPlanProviderType, isOpenAICodexProviderType, openAIBridgeChatRefusal, openAICodexBootstrapSettings, openAICodexDefaultEffort, openAICodexOfferedModels } from '../openai-codex/codex-provider.mjs';
import { GEMINI_PLAN_BOOTSTRAP_PROVIDER, GEMINI_PLAN_DEFAULT_EFFORT, geminiPlanBootstrapSettings, geminiPlanOfferedModels, isGeminiPlanProviderType } from '../gemini-plan/gemini-plan-provider.mjs';
import {
  resolveSessionGroupReference,
} from '../../shared/remote-relay-contract.mjs';
import {
  buildCloudSourceRecord,
  buildConversationCloudPayload,
  validateCloudSourceRequest,
} from '../services/claude-cloud-session-service.mjs';
import {
  bootstrapGroupRefusal,
  copilotImageModelRefusal,
  createConversationGroupHelpers,
  modelRequiredRefusal,
  normalizeRelayModePreference,
} from './sessions-helpers.mjs';

/** The catalogue's id of the model a Copilot bootstrap names, or '' when the catalogue does not list it: no current or default model stands in. */
export function resolveBootstrapModelSelection({
  requestedModel = '',
  modelState = null,
} = {}) {
  const availableModels = Array.isArray(modelState?.models)
    ? modelState.models.map((value) => String(value || '').trim()).filter(Boolean)
    : [];
  const requested = String(requestedModel || '').trim();
  return requested && availableModels.includes(requested) ? requested : '';
}

/** Copilot's own models of the merged catalogue: listed for it, or for no provider in particular. */
function copilotOwnModels(modelState = null) {
  const providersByModel = modelState?.providersByModel && typeof modelState.providersByModel === 'object'
    ? modelState.providersByModel
    : {};
  return (Array.isArray(modelState?.models) ? modelState.models : []).filter((modelId) => {
    const providers = providersByModel[String(modelId || '').trim().toLowerCase()];
    return !Array.isArray(providers) || providers.length === 0
      || providers.some((provider) => String(provider || '').trim().toLowerCase() === 'github-copilot');
  });
}

// OPENAI_API for openai-api: the stem of a bridge provider's refusal codes.
function bridgeProviderCode(provider) {
  return provider.id.toUpperCase().replace(/-/g, '_');
}

function normalizeRequestedProviderType(value = '') {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'openai' || normalized === 'openai-byok') return 'openai';
  if (normalized === 'openai-image' || normalized === 'openai-image-byok') return 'openai-image';
  if (normalized === 'claude' || normalized === 'claude-agent-sdk' || normalized === 'anthropic') return 'claude';
  // Its own provider, never read as `claude`: a cloud chat is asked for by name.
  if (normalized === 'claude-cloud') return 'claude-cloud';
  if (normalized === 'cursor') return 'cursor';
  if (normalized === 'grok' || normalized === 'xai' || normalized === 'xai-grok') return 'grok';
  if (normalized === 'deepseek') return 'deepseek';
  // Its own provider, never read as `claude`.
  if (normalized === 'claude-api') return 'claude-api';
  // A bridge provider (openai-api) is its own, asked for by its id.
  if (isModelBridgeProviderType(normalized)) return normalized;
  // Gemini on the Google AI plan, its own provider, asked for by its id.
  if (isGeminiPlanProviderType(normalized)) return normalized;
  // OpenAI on Codex, its own provider, asked for by its id.
  if (isOpenAICodexProviderType(normalized)) return normalized;
  // Codex on the ChatGPT plan, its own provider: never openai-codex or openai.
  if (isCodexPlanProviderType(normalized)) return normalized;
  // Qwen Image, its own provider (an image chat), asked for by name.
  if (normalized === 'qwen' || normalized === 'qwen-image') return 'qwen';
  // `copilot` is the tab's and the CLI's name for the provider `github`.
  if (normalized === 'github' || normalized === 'github-copilot' || normalized === 'copilot') return 'github';
  return '';
}

/**
 * The bootstrap body's auto-compact window as a preference: { autoCompactWindow }
 * for a positive one on a provider that applies it (the Claude CLI family, as
 * pipeline-executors.mjs asks it, also when it names no provider), else {}.
 */
export function bootstrapWindowPreference(body, providerType) {
  const window = Number(body?.autoCompactWindow);
  return window > 0 && BOOTSTRAP_WINDOW_PROVIDERS.includes(providerType) ? { autoCompactWindow: window } : {};
}
export const BOOTSTRAP_WINDOW_PROVIDERS = Object.freeze(['claude', CLAUDE_API_PROVIDER_TYPE, 'deepseek', ...MODEL_BRIDGE_PROVIDER_TYPES]);

export function registerConversationBootstrapRoutes(app, deps, shared) {
  const {
    auth,
    io,
    db,
    stmts,
    queueCounts,
    workspaceRootPayload,
    updateConversationConfiguredWorkspaceRoot,
    ensureSessionId,
    ensureRuntimeSessionBinding,
    SUPPORTED_RELAY_MODES,
    DEFAULT_RELAY_MODE,
    sessionWorkerSupervisor,
    sessionWorkerRegistry,
    // The Copilot catalogue's resolution of a requested id (the first send's).
    resolveRequestedModel = null,
  } = deps;
  const {
    getOpenAIProviderSettings,
    getClaudeProviderSettings,
    getCursorProviderSettings,
    getGrokProviderSettings,
    getClaudeApiCapState,
    claudeCloudSettingsService,
    conversationGroups,
    remoteRelayInbound,
    workspaceRootAllowList,
    getModelCatalogState,
    getDeepSeekProviderSettings,
    getClaudeApiProviderSettings,
    buildModelCatalogWithProviders,
    consumeWorkspaceRootRateLimit,
    isCopilotEnabled = () => true,
    // A bridge provider's stored settings (model-bridge-provider.mjs).
    getModelBridgeSettings = null,
    // gemini-plan's settings service (gemini-plan/gemini-plan-settings-service.mjs).
    geminiPlanSettingsService = null,
    // openai-codex's state and the bridge-chats flag (openai-codex/codex-provider.mjs).
    openAICodexProvider = null,
    // Qwen Image's settings (qwen-provider-settings.mjs): switched on, key and workspace saved.
    qwenSettingsService = null,
  } = shared;
  const { emitGroupChanged, listGroupsForAgents, conversationGroupField } = createConversationGroupHelpers({ io, conversationGroups });
  const projectRefs = db ? createSessionProjectRefs({ db, selfRelayId: () => remoteRelayInbound?.instanceId?.() }) : null;

  app.post('/api/conversation/bootstrap', auth, async (req, res) => {
    // An agent of this relay starts sessions through relay_tool only: the
    // dispatcher's rules (may this session start sessions, the cap, the
    // owner's Allow) run there, and its loopback request is let through.
    if (isDirectAgentRequest(req)) {
      return res.status(403).json({ ok: false, code: AUTH_ERROR_CODES.relayToolRequired, error: AUTH_RELAY_TOOL_REQUIRED_MESSAGE });
    }
    // Another relay's agent starting a session: refused while the inbound
    // switch is off, otherwise the conversation keeps its provenance.
    const remoteRequest = admitRemoteRelayRequest(req, res, remoteRelayInbound);
    if (!remoteRequest) return;
    const clientSessionId = String(ensureSessionId(req, res) || '').trim();
    const now = new Date().toISOString();
    let conversationId = '';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const candidate = randomUUID();
      if (!stmts.getConvAnyStatus.get(candidate)) {
        conversationId = candidate;
        break;
      }
    }
    if (!conversationId) {
      return res.status(500).json({ ok: false, error: 'Failed to allocate conversation id' });
    }

    // A project import (person only): its draft, its session and its prompt.
    const projectImport = readImportRequest(req.body);
    if (projectImport?.refusal) return res.status(projectImport.refusal.status).json(projectImport.refusal.body);
    const importPerson = !!projectImport && !notPerson(req, remoteRequest);
    const importStart = importPerson && projectRefs?.available?.() && remoteRelayInbound?.instanceId?.()
      ? createImportStart({ db, io, selfRelayId: remoteRelayInbound.instanceId(), projectRefs })
      : null;
    const requestedTitle = String(req.body?.title || '').trim();
    const title = (importStart ? importStart.title(String(projectImport.request.key || '').trim()) : requestedTitle || 'New Conversation').slice(0, 80);
    const openAISettings = getOpenAIProviderSettings();
    const requestedProviderType = normalizeRequestedProviderType(req.body?.providerType || req.body?.provider);
    // Claude Cloud is asked for by name only: its model ids are the Claude
    // provider's own, so a model never selects it. Refused before anything
    // else is looked at while the provider is off, so a relay that has not
    // switched it on answers every such request the same way.
    const useClaudeCloudProvider = requestedProviderType === 'claude-cloud';
    const claudeCloudSettings = useClaudeCloudProvider
      ? (claudeCloudSettingsService?.getSettings?.() || null)
      : null;
    let bootstrapCloudSource = null;
    if (useClaudeCloudProvider) {
      const refuseCloud = (code, error) => res.status(400).json({ ok: false, error, code });
      if (claudeCloudSettings?.enabled !== true) {
        return refuseCloud('claude_cloud_disabled', 'Claude Cloud is not enabled on this relay');
      }
      const validatedSource = validateCloudSourceRequest(req.body?.cloudSource);
      if (!validatedSource.ok) return refuseCloud(validatedSource.code, validatedSource.error);
      // The stored environment, else the account's first active one (which
      // is then stored). Nothing is created at Anthropic here.
      let cloudEnvironmentId = String(claudeCloudSettings.environmentId || '').trim();
      if (!cloudEnvironmentId) {
        try {
          cloudEnvironmentId = String(await claudeCloudSettingsService.resolveEnvironmentId?.() || '').trim();
        } catch {
          cloudEnvironmentId = '';
        }
      }
      if (!cloudEnvironmentId) {
        return refuseCloud(
          'claude_cloud_environment_missing',
          'No cloud environment is set. Pick one on Settings → Providers → Claude Cloud (opening claude.ai/code once creates the default one).',
        );
      }
      if (typeof stmts.updateConvCloudSource?.run !== 'function') {
        return res.status(500).json({ ok: false, error: 'Claude Cloud storage is unavailable' });
      }
      bootstrapCloudSource = buildCloudSourceRecord({
        repoUrl: validatedSource.repoUrl,
        branch: validatedSource.branch,
        environmentId: cloudEnvironmentId,
      });
    }
    // Claude API is asked for by name only, like Claude Cloud: its model ids
    // are the Claude provider's own, so a model never selects it. Refused
    // first while it has no key or is switched off.
    const useClaudeApiProvider = requestedProviderType === CLAUDE_API_PROVIDER_TYPE;
    const claudeApiSettings = useClaudeApiProvider ? getClaudeApiProviderSettings() : null;
    if (useClaudeApiProvider && claudeApiSettings?.enabled !== true) {
      return res.status(400).json({
        ok: false,
        error: claudeApiSettings?.configured === true
          ? 'Claude API is switched off for new conversations.'
          : 'Claude API key is not configured.',
        code: 'CLAUDE_API_NOT_CONFIGURED',
      });
    }
    // This month's cap: no new Claude API chat while it is
    // reached, for New Chat and an agent's create_session alike. A cap that
    // cannot be read counts as reached.
    if (useClaudeApiProvider) {
      let cap = null;
      try { cap = getClaudeApiCapState() || null; } catch { cap = { reached: true }; }
      if (cap?.reached === true) {
        return res.status(409).json({
          ok: false,
          // The remedy names the place, so the reason does not.
          error: `${String(cap.reason || cap.error || '').trim() || 'This month\'s Claude API spend has reached its cap.'} No Claude API chat was started; start it on the Claude subscription, or raise the cap in Settings → Providers → Claude API.`,
          code: 'CLAUDE_API_CAP_REACHED',
        });
      }
    }
    // Qwen Image is asked for by name only (an image chat on its own key and
    // cap), placed before the Claude, Cursor, Grok, DeepSeek and Copilot
    // chain so it is never read as a Copilot chat. Refused while it is
    // switched off or has no key or workspace.
    const useQwenProvider = requestedProviderType === 'qwen';
    if (useQwenProvider) {
      const refusal = qwenBootstrapRefusal(qwenSettingsService);
      if (refusal) return res.status(400).json(refusal);
    }
    // A bridge provider (openai-api) is asked for by its id only, like
    // Claude API: refused while it has no key or is switched off. gemini-plan
    // takes the same path (named by its id, refused while it is switched off
    // or agy is not found and verified); it has no key.
    // openai-codex too: its key and switch are openai-api's, its codes its own.
    // A new openai-api chat needs the Features flag openai_bridge_chats.
    const useGeminiPlanProvider = isGeminiPlanProviderType(requestedProviderType);
    const useOpenAICodexProvider = isOpenAICodexProviderType(requestedProviderType);
    // codex-plan: refused while signed out or switched off (its codes its own).
    const useCodexPlanProvider = isCodexPlanProviderType(requestedProviderType);
    if (requestedProviderType === 'openai-api') {
      let bridgeChats = false;
      try { bridgeChats = openAICodexProvider?.bridgeChatsEnabled?.() === true; } catch {}
      const refused = openAIBridgeChatRefusal(bridgeChats);
      if (refused) return res.status(409).json(refused);
    }
    const bridgeProvider = useGeminiPlanProvider ? GEMINI_PLAN_BOOTSTRAP_PROVIDER
      : useOpenAICodexProvider ? OPENAI_CODEX_BOOTSTRAP_PROVIDER
      : useCodexPlanProvider ? CODEX_PLAN_BOOTSTRAP_PROVIDER : modelBridgeProvider(requestedProviderType);
    const useBridgeProvider = !!bridgeProvider;
    let bridgeSettings = null;
    if (useBridgeProvider) {
      try {
        bridgeSettings = useGeminiPlanProvider ? geminiPlanBootstrapSettings(geminiPlanSettingsService)
          : useOpenAICodexProvider ? openAICodexBootstrapSettings(getModelBridgeSettings)
          : useCodexPlanProvider ? (openAICodexProvider?.plan?.bootstrapSettings?.() || { enabled: false, refusal: 'Codex is unavailable on this relay.' })
          : (getModelBridgeSettings?.(bridgeProvider.id) || null);
      } catch { bridgeSettings = null; }
      if (bridgeSettings?.enabled !== true) {
        return res.status(400).json({
          ok: false,
          error: (useGeminiPlanProvider || useOpenAICodexProvider || useCodexPlanProvider) && bridgeSettings?.refusal ? bridgeSettings.refusal
            : bridgeSettings?.configured === true
            ? `${bridgeProvider.label} is switched off for new conversations in ${bridgeProvider.settingsPath}.`
            : `${bridgeProvider.label.replace(/ API$/, '')} API key is not configured (${bridgeProvider.settingsPath}).`,
          code: ((useOpenAICodexProvider || useCodexPlanProvider) && bridgeSettings?.code) || `${bridgeProviderCode(bridgeProvider)}_NOT_CONFIGURED`,
        });
      }
    }
    const bridgeModelCatalog = !useBridgeProvider ? []
      : useGeminiPlanProvider ? geminiPlanOfferedModels(bridgeSettings)
      : useOpenAICodexProvider ? openAICodexOfferedModels(bridgeSettings)
      : useCodexPlanProvider ? (Array.isArray(bridgeSettings?.availableModels) ? bridgeSettings.availableModels : []) : modelBridgeOfferedModels(bridgeProvider.id, bridgeSettings?.models);
    const modelState = buildModelCatalogWithProviders(
      getModelCatalogState(),
      openAISettings,
    );
    const catalogSelectedModel = resolveBootstrapModelSelection({
      requestedModel: req.body?.model,
      modelState,
    });
    const requestedBootstrapModel = String(req.body?.model || '').trim();
    const availableOpenAIModels = new Set((Array.isArray(openAISettings?.models) ? openAISettings.models : [])
      .map((value) => String(value || '').trim()).filter(Boolean));
    const claudeSettings = getClaudeProviderSettings();
    // Include base ids of "[1m]" long-context variants: the composer and the
    // new-conversation modal only ever offer base ids (the 1M tier is picked
    // via the context-size dropdown).
    const availableClaudeModels = new Set([
      String(claudeSettings?.model || '').trim(),
      ...(Array.isArray(claudeSettings?.models) ? claudeSettings.models : []),
    ].map((value) => String(value || '').trim()).filter(Boolean)
      .flatMap((value) => [value, value.replace(CLAUDE_LONG_CONTEXT_SUFFIX_PATTERN, '')])
      .filter(Boolean));
    const cursorSettings = getCursorProviderSettings();
    // Kept in the provider's own casing: the canonical id is what gets bound,
    // persisted and echoed back, so a "Grok-4.5" request cannot drift into a
    // different string than the one the worker later sends to the SDK.
    const cursorModelCatalog = [
      String(cursorSettings?.model || '').trim(),
      ...(Array.isArray(cursorSettings?.models) ? cursorSettings.models : []),
    ].map((value) => String(value || '').trim()).filter(Boolean);
    const availableCursorModels = new Set(cursorModelCatalog.map((value) => value.toLowerCase()));
    const grokSettings = getGrokProviderSettings();
    const grokModelCatalog = [
      String(grokSettings?.model || '').trim(),
      ...(Array.isArray(grokSettings?.models) ? grokSettings.models : []),
    ].map((value) => String(value || '').trim()).filter(Boolean);
    const availableGrokModels = new Set(grokModelCatalog.map((value) => value.toLowerCase()));
    const deepseekSettings = getDeepSeekProviderSettings();
    const deepseekModelCatalog = [
      String(deepseekSettings?.model || '').trim(),
      ...(Array.isArray(deepseekSettings?.models) ? deepseekSettings.models : []),
    ].map((value) => String(value || '').trim()).filter(Boolean);
    const availableDeepSeekModels = new Set(deepseekModelCatalog.map((value) => value.toLowerCase()));
    // Base ids of "[1m]" variants count too, as for the Claude provider.
    const availableClaudeApiModels = new Set((useClaudeApiProvider ? [
      String(claudeApiSettings?.model || '').trim(),
      ...(Array.isArray(claudeApiSettings?.models) ? claudeApiSettings.models : []),
    ] : []).map((value) => String(value || '').trim()).filter(Boolean)
      .flatMap((value) => [value, value.replace(CLAUDE_LONG_CONTEXT_SUFFIX_PATTERN, '')])
      .filter(Boolean));
    const useOpenAIProvider = requestedProviderType === 'openai'
      || requestedProviderType === 'openai-image'
      || (
        requestedProviderType === ''
        && requestedBootstrapModel
        && requestedBootstrapModel.toLowerCase() !== 'auto'
        && isProviderModelAvailable(requestedBootstrapModel, availableOpenAIModels)
      );
    const useClaudeProvider = !useOpenAIProvider && (
      requestedProviderType === 'claude'
      || (
        requestedProviderType === ''
        && requestedBootstrapModel
        && requestedBootstrapModel.toLowerCase() !== 'auto'
        && isProviderModelAvailable(requestedBootstrapModel, availableClaudeModels)
      )
    );
    const useCursorProvider = !useOpenAIProvider && !useClaudeProvider && (
      requestedProviderType === 'cursor'
      || (
        requestedProviderType === ''
        && requestedBootstrapModel
        && requestedBootstrapModel.toLowerCase() !== 'auto'
        && availableCursorModels.has(requestedBootstrapModel.toLowerCase())
      )
    );
    const useGrokProvider = !useOpenAIProvider && !useClaudeProvider && !useCursorProvider && (
      requestedProviderType === 'grok'
      || (
        requestedProviderType === ''
        && requestedBootstrapModel
        && requestedBootstrapModel.toLowerCase() !== 'auto'
        && availableGrokModels.has(requestedBootstrapModel.toLowerCase())
      )
    );
    const useDeepSeekProvider = !useOpenAIProvider && !useClaudeProvider && !useCursorProvider && !useGrokProvider && (
      requestedProviderType === 'deepseek'
      || (
        requestedProviderType === ''
        && requestedBootstrapModel
        && requestedBootstrapModel.toLowerCase() !== 'auto'
        && availableDeepSeekModels.has(requestedBootstrapModel.toLowerCase())
      )
    );
    // A chat starts only on a model the request names: no provider, settings
    // or catalogue default stands in. Refused with the models on offer, so a
    // caller that left it out recovers in one retry. Claude, Claude API and
    // DeepSeek have no auto model: "auto" names none there.
    const autoNamesNoModel = isAutoModelId(requestedBootstrapModel)
      && (useClaudeProvider || useClaudeApiProvider || useDeepSeekProvider || useBridgeProvider || useQwenProvider);
    if (!requestedBootstrapModel || autoNamesNoModel) {
      const namesCopilot = !useClaudeCloudProvider && !useOpenAIProvider && !useClaudeProvider && !useCursorProvider
        && !useGrokProvider && !useDeepSeekProvider && !useClaudeApiProvider && !useBridgeProvider && !useQwenProvider;
      if (namesCopilot && !isCopilotEnabled()) {
        return res.status(400).json(copilotOffCreateRefusal({ named: requestedProviderType === 'github' }));
      }
      return res.status(400).json(modelRequiredRefusal(useClaudeCloudProvider ? claudeCloudSettings.models
        : useQwenProvider ? [...QWEN_IMAGE_MODELS]
        : useClaudeApiProvider ? claudeApiSettings.models
        : useBridgeProvider ? bridgeModelCatalog
        : requestedProviderType === 'openai-image' ? [...availableOpenAIModels].filter(isOpenAIImageModelId)
        : useOpenAIProvider ? [...availableOpenAIModels]
        : useClaudeProvider ? claudeSettings.models
        : useCursorProvider ? cursorModelCatalog
        : useGrokProvider ? grokModelCatalog
        : useDeepSeekProvider ? deepseekModelCatalog
        // Copilot named: its own models; nothing named: every model on offer.
        : requestedProviderType === 'github' ? copilotOwnModels(modelState)
        : modelState?.models));
    }
    // Managed providers resolve the request against their own catalog only.
    // Routing it through the merged Copilot catalog first (resolveBootstrapModelSelection)
    // silently substituted that catalog's current model whenever the requested
    // id was missing from it, which is how a Cursor/Grok pick could come back
    // bound to Opus. The request always names its model (refused above).
    // A Qwen chat makes images with a Qwen image model only: any other model
    // is refused (the twin of OPENAI_IMAGE_MODEL_REQUIRED).
    if (useQwenProvider && !isQwenImageModelId(requestedBootstrapModel)) {
      return res.status(400).json({ ok: false, ...qwenImageModelRequiredRefusal(requestedBootstrapModel), error: `Qwen Image provider requires a Qwen image model (received "${requestedBootstrapModel}"); use ${QWEN_IMAGE_MODELS.join(', ')}` });
    }
    const providerModelSelection = useQwenProvider
      ? resolveProviderModelSelection({ requestedModel: requestedBootstrapModel, availableModels: QWEN_IMAGE_MODELS })
      : useClaudeCloudProvider
      // The cloud takes plain ids.
      ? resolveProviderModelSelection({
          requestedModel: stripModelTierSuffix(requestedBootstrapModel),
          availableModels: Array.isArray(claudeCloudSettings.models) ? claudeCloudSettings.models : [],
        })
      : useClaudeApiProvider
      ? resolveProviderModelSelection({
          requestedModel: requestedBootstrapModel,
          availableModels: availableClaudeApiModels,
        })
      // agy has not listed its models yet (no status check since sign-in):
      // the id is taken as asked, and agy answers for it.
      : useGeminiPlanProvider && !bridgeModelCatalog.length
      ? { ok: true, model: stripModelTierSuffix(requestedBootstrapModel) }
      // The bridge takes the plain id; its 1M window is the model's own.
      : useBridgeProvider
      ? resolveProviderModelSelection({
          requestedModel: stripModelTierSuffix(requestedBootstrapModel),
          availableModels: bridgeModelCatalog,
        })
      : useOpenAIProvider
      ? resolveProviderModelSelection({
          requestedModel: requestedBootstrapModel,
          availableModels: availableOpenAIModels,
        })
      : (useClaudeProvider
        ? resolveProviderModelSelection({
            requestedModel: requestedBootstrapModel,
            availableModels: availableClaudeModels,
          })
        : (useCursorProvider
          ? resolveProviderModelSelection({
              requestedModel: requestedBootstrapModel,
              availableModels: cursorModelCatalog,
            })
          : (useGrokProvider
            ? resolveProviderModelSelection({
                requestedModel: requestedBootstrapModel,
                availableModels: grokModelCatalog,
              })
            : (useDeepSeekProvider
              ? resolveProviderModelSelection({
                  requestedModel: requestedBootstrapModel,
                  availableModels: deepseekModelCatalog,
                })
              : null))));
    // The single rejection for "this provider does not offer that model".
    // Per-provider pre-checks used to duplicate it and had drifted apart in
    // wording, casing rules and whether they listed the alternatives.
    if (providerModelSelection && !providerModelSelection.ok) {
      const providerLabel = useClaudeCloudProvider
        ? 'Claude Cloud'
        : useClaudeApiProvider
        ? CLAUDE_API_PROVIDER_LABEL
        : useBridgeProvider
        ? bridgeProvider.label
        : (useOpenAIProvider
          ? 'OpenAI'
          : (useClaudeProvider ? 'Claude' : (useCursorProvider ? 'Cursor' : (useGrokProvider ? 'Grok' : 'DeepSeek'))));
      const providerCode = useClaudeCloudProvider
        ? 'CLAUDE_CLOUD_MODEL_UNAVAILABLE'
        : useClaudeApiProvider
        ? 'CLAUDE_API_MODEL_UNAVAILABLE'
        : useBridgeProvider
        ? `${bridgeProviderCode(bridgeProvider)}_MODEL_UNAVAILABLE`
        : (useOpenAIProvider
          ? 'OPENAI_MODEL_UNAVAILABLE'
          : (useClaudeProvider
            ? 'CLAUDE_MODEL_UNAVAILABLE'
            : (useCursorProvider
              ? 'CURSOR_MODEL_UNAVAILABLE'
              : (useGrokProvider ? 'GROK_MODEL_UNAVAILABLE' : 'DEEPSEEK_MODEL_UNAVAILABLE'))));
      return res.status(400).json({
        ok: false,
        error: `${providerLabel} model "${providerModelSelection.requestedModel}" is not available`,
        code: providerCode,
        supportedModels: providerModelSelection.availableModels || [],
      });
    }
    const useCopilotProvider = !useClaudeCloudProvider && !useOpenAIProvider && !useClaudeProvider && !useCursorProvider
      && !useGrokProvider && !useDeepSeekProvider && !useClaudeApiProvider && !useBridgeProvider && !useQwenProvider;
    // Copilot switched off: a chat that would be Copilot's is refused, never
    // given to another provider.
    if (useCopilotProvider && !isCopilotEnabled()) {
      // A Copilot model names Copilot, resolved as the first send resolves it
      // (resolveRequestedModel: a listed id, or one with its effort,
      // "gpt-5.4-mini-high").
      const named = requestedProviderType === 'github'
        || isCopilotCatalogModel(requestedBootstrapModel, getModelCatalogState())
        || (!!requestedBootstrapModel && resolveRequestedModel?.(requestedBootstrapModel)?.ok === true);
      return res.status(400).json(copilotOffCreateRefusal({ named }));
    }
    // A Copilot chat on an image id would reach the Copilot runtime, which
    // cannot serve it: refused before anything is written.
    const copilotImageRefusal = useCopilotProvider ? copilotImageModelRefusal(requestedBootstrapModel || catalogSelectedModel) : null;
    if (copilotImageRefusal) return res.status(400).json(copilotImageRefusal);
    // A Copilot chat starts on the id it names, never on the catalogue's
    // current model: a mistyped id ("gpt-5-4") is refused with the close
    // matches, from an agent or a person. A listed id is bound in the list's
    // casing, and one with its effort ("gpt-5.4-high") as the listed id plus
    // that effort. Before discovery (no list) the id is taken as asked.
    let copilotBoundModel = '';
    let copilotVariantEffort = '';
    let copilotRefusal = null;
    if (useCopilotProvider) {
      const mergedModels = Array.isArray(modelState?.models) ? modelState.models : [];
      const copilotModels = copilotOwnModels(modelState);
      const reasoningByModel = modelState?.reasoningByModel && typeof modelState.reasoningByModel === 'object'
        ? modelState.reasoningByModel
        : {};
      const copilotCheck = checkRequestedProviderModel({
        requestedModel: requestedBootstrapModel,
        provider: 'github',
        models: copilotModels,
        effortsFor: (base) => reasoningByModel[base] || reasoningByModel[String(base).toLowerCase()] || null,
      });
      // Another provider's model is answered by the checks below ("requires
      // the Claude provider"), not as an unknown one. One that several other
      // providers list ("claude-opus-5-5": Claude and Cursor) passes those
      // checks and is refused as unknown after them.
      const otherProviders = mergedModels.some((modelId) => String(modelId || '').trim().toLowerCase() === requestedBootstrapModel.toLowerCase());
      if ((copilotCheck.status === 'known' || copilotCheck.status === 'unchecked') && copilotCheck.model) {
        copilotBoundModel = copilotCheck.base || copilotCheck.model;
        copilotVariantEffort = copilotCheck.effort || '';
      }
      if (copilotCheck.status === 'unknown') {
        copilotRefusal = {
          ok: false,
          error: unknownProviderModelText({ model: copilotCheck.model, provider: 'github', suggestions: copilotCheck.suggestions, models: copilotCheck.models }),
          code: 'COPILOT_MODEL_UNAVAILABLE',
          supportedModels: copilotCheck.models,
          ...(copilotCheck.suggestions.length ? { suggestedModels: copilotCheck.suggestions } : {}),
        };
        if (!otherProviders) return res.status(400).json(copilotRefusal);
      }
    }
    if (useOpenAIProvider && openAISettings?.configured !== true) {
      return res.status(400).json({
        ok: false,
        error: 'OpenAI API key is not configured',
        code: 'OPENAI_NOT_CONFIGURED',
      });
    }
    if (useClaudeProvider && claudeSettings?.enabled !== true) {
      return res.status(400).json({
        ok: false,
        error: 'Claude provider is not enabled',
        code: 'CLAUDE_NOT_CONFIGURED',
      });
    }
    if (useCursorProvider && cursorSettings?.configured !== true) {
      return res.status(400).json({
        ok: false,
        error: 'Cursor API key is not configured',
        code: 'CURSOR_NOT_CONFIGURED',
      });
    }
    if (useGrokProvider && grokSettings?.enabled !== true) {
      return res.status(400).json({
        ok: false,
        error: 'Grok provider is not enabled',
        code: 'GROK_NOT_CONFIGURED',
      });
    }
    if (useDeepSeekProvider && deepseekSettings?.enabled !== true) {
      return res.status(400).json({
        ok: false,
        error: deepseekSettings?.configured === true
          ? 'DeepSeek is switched off for new conversations'
          : 'DeepSeek API key is not configured',
        code: 'DEEPSEEK_NOT_CONFIGURED',
      });
    }

    // The session group an agent's create_session names (an id or an exact
    // name): resolved before anything is written. It wins over the creator's
    // group. Only the row created here is ever placed; the group routes stay
    // the owner's. A name that is not a group here is made, marked as an
    // agent's, when the owner's `groups` right allows it
    // (agentGroupCreateDecision): an agent of this relay without it is
    // refused, nothing created; an "Allow once" ticket is used up only when
    // the group is made, after every check. A caller that states no leave (an older OAR)
    // starts its session in no group and the answer says so; the person's
    // request is refused, nothing created.
    const rawGroup = req.body?.group;
    if (rawGroup !== undefined && rawGroup !== null && typeof rawGroup !== 'string') {
      return res.status(400).json({ ok: false, code: 'SESSION_GROUP_INVALID', error: 'group must be text: a group id or name' });
    }
    const requestedGroup = String(rawGroup || '').trim();
    let bootstrapGroupId = '';
    let bootstrapGroupNote = '';
    let bootstrapGroupCreate = null;
    if (requestedGroup) {
      if (!conversationGroups?.enabled) {
        return res.status(503).json({
          ok: false,
          code: 'SESSION_GROUPS_UNAVAILABLE',
          error: 'Session groups are not available on this relay (its storage for them is missing). No conversation was created.',
        });
      }
      const groups = listGroupsForAgents();
      const found = resolveSessionGroupReference(groups, requestedGroup);
      if (found.status === 'found') {
        bootstrapGroupId = found.group.id;
      } else if (found.status === 'unknown' && notPerson(req, remoteRequest)) {
        const name = newGroupName(requestedGroup);
        const decision = /^grp_/i.test(name) || name.length > GROUP_NAME_MAX ? 'older' : agentGroupCreateDecision(req, req.body, remoteRelayInbound?.agentRights, name);
        if (decision === 'refused') return res.status(403).json(agentGroupRefusal(name, 'No conversation was created.'));
        if (decision === 'allowed' || decision === 'ticket') bootstrapGroupCreate = { name, ticket: decision === 'ticket' };
        else bootstrapGroupNote = `No session group "${requestedGroup.replace(/["\r\n]+/g, ' ').slice(0, 80)}" here, and only the person makes groups: the session was started in no group.`;
      } else {
        return res.status(400).json(bootstrapGroupRefusal(found, requestedGroup, groups));
      }
    }

    // Optional launch CWD from the New Chat modal. Validated before insertConv
    // so a rejected path never leaves an orphaned conversation behind.
    const requestedWorkspaceRootPath = readWorkspaceRootPathFromBody(req.body);
    let bootstrapWorkspaceRootPath = '';
    if (requestedWorkspaceRootPath) {
      const validatedRoot = validateRequestedWorkspaceRoot(requestedWorkspaceRootPath, {
        allowList: workspaceRootAllowList,
      });
      if (!validatedRoot.ok) {
        return res.status(validatedRoot.code === 'root-path-not-allowed' ? 403 : 400)
          .json({ ok: false, code: validatedRoot.code, error: validatedRoot.error });
      }
      // Keyed on the browser session: there is no conversation id yet.
      const rateLimited = consumeWorkspaceRootRateLimit(clientSessionId || 'bootstrap', req);
      if (!rateLimited.ok) {
        res.set?.('Retry-After', String(rateLimited.retryAfterSeconds));
        return res.status(429).json({ ok: false, code: 'rate-limited', error: 'Too many CWD updates. Try again shortly.' });
      }
      bootstrapWorkspaceRootPath = validatedRoot.realPath;
    }

    const selectedModel = providerModelSelection ? providerModelSelection.model : (copilotBoundModel || catalogSelectedModel);
    if (requestedProviderType === 'openai-image' && !isOpenAIImageModelId(selectedModel)) {
      return res.status(400).json({
        ok: false,
        error: `OpenAI image provider requires an image model (received "${selectedModel}")`,
        code: 'OPENAI_IMAGE_MODEL_REQUIRED',
      });
    }
    if (useCopilotProvider) {
      const selectedProviders = Array.isArray(modelState?.providersByModel?.[String(selectedModel || '').trim().toLowerCase()])
        ? modelState.providersByModel[String(selectedModel || '').trim().toLowerCase()]
        : [];
      const openAIOnlySelection = selectedProviders.length > 0
        && selectedProviders.every((provider) => String(provider || '').trim().toLowerCase() === 'openai-byok');
      if (openAIOnlySelection) {
        return res.status(400).json({
          ok: false,
          error: `Model "${selectedModel}" requires the OpenAI provider`,
          code: 'OPENAI_PROVIDER_REQUIRED',
        });
      }
      // Claude API serves the Claude provider's ids: a model both list is
      // still Claude's, and one only Claude API lists names that provider.
      const selectedProviderIds = selectedProviders.map((provider) => String(provider || '').trim().toLowerCase());
      const claudeOnlySelection = selectedProviderIds.length > 0
        && selectedProviderIds.includes('claude')
        && selectedProviderIds.every((provider) => provider === 'claude' || provider === CLAUDE_API_PROVIDER_TYPE);
      if (claudeOnlySelection) {
        return res.status(400).json({
          ok: false,
          error: `Model "${selectedModel}" requires the Claude provider`,
          code: 'CLAUDE_PROVIDER_REQUIRED',
        });
      }
      const claudeApiOnlySelection = selectedProviderIds.length > 0
        && selectedProviderIds.every((provider) => provider === CLAUDE_API_PROVIDER_TYPE);
      if (claudeApiOnlySelection) {
        return res.status(400).json({
          ok: false,
          error: `Model "${selectedModel}" requires the Claude API provider`,
          code: 'CLAUDE_API_PROVIDER_REQUIRED',
        });
      }
      const cursorOnlySelection = selectedProviders.length > 0
        && selectedProviders.every((provider) => String(provider || '').trim().toLowerCase() === 'cursor');
      if (cursorOnlySelection) {
        return res.status(400).json({
          ok: false,
          error: `Model "${selectedModel}" requires the Cursor provider`,
          code: 'CURSOR_PROVIDER_REQUIRED',
        });
      }
      const grokOnlySelection = selectedProviders.length > 0
        && selectedProviders.every((provider) => String(provider || '').trim().toLowerCase() === 'grok');
      if (grokOnlySelection) {
        return res.status(400).json({
          ok: false,
          error: `Model "${selectedModel}" requires the Grok provider`,
          code: 'GROK_PROVIDER_REQUIRED',
        });
      }
      const deepseekOnlySelection = selectedProviders.length > 0
        && selectedProviders.every((provider) => String(provider || '').trim().toLowerCase() === DEEPSEEK_PROVIDER_TYPE);
      if (deepseekOnlySelection) {
        return res.status(400).json({
          ok: false,
          error: `Model "${selectedModel}" requires the DeepSeek provider`,
          code: 'DEEPSEEK_PROVIDER_REQUIRED',
        });
      }
    }
    // No single other provider claims it: a Copilot session with a model
    // Copilot does not list would be refused at its first send.
    if (copilotRefusal) return res.status(400).json(copilotRefusal);

    const bootstrapProviderType = useQwenProvider
      ? QWEN_PROVIDER_TYPE
      : useClaudeCloudProvider
      ? 'claude-cloud'
      : useClaudeApiProvider
      ? CLAUDE_API_PROVIDER_TYPE
      : useBridgeProvider
      ? bridgeProvider.id
      : (useOpenAIProvider
        ? 'openai'
        : (useClaudeProvider
          ? 'claude'
          : (useCursorProvider
            ? 'cursor'
            : (useGrokProvider ? 'grok' : (useDeepSeekProvider ? 'deepseek' : 'github')))));
    // Preferences are written in the same transaction as the conversation, so
    // the caller's current mode has to arrive with the request: without it every
    // new chat would be stored as the default one and reset the composer. An
    // omitted or unknown mode still falls back to the default rather than 400,
    // because a new chat is worth starting either way.
    // Plan-only: a session that starts locked in plan mode. With no
    // mode named it starts in plan; a mode that is not plan is refused.
    // The import's relay_tool is checked below, once its tool selection is known.
    const importRefusal = (offered) => projectImport && importStartRefusal({
      person: importPerson,
      available: !!importStart,
      providerType: bootstrapProviderType,
      imageModel: requestedProviderType === 'openai-image' || useQwenProvider,
      folder: bootstrapWorkspaceRootPath,
      offered,
    });
    const refusedImport = importRefusal(true);
    if (refusedImport) return res.status(refusedImport.status).json(refusedImport.body);
    // An import starts in agent mode, not plan only, whatever the composer's
    // mode: it writes its draft through relay_tool, its guard holds it to reading.
    const bootstrapPlanOnly = importStart ? undefined : Object.prototype.hasOwnProperty.call(req.body || {}, 'planOnly') ? req.body.planOnly : undefined;
    if (bootstrapPlanOnly !== undefined && typeof bootstrapPlanOnly !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'planOnly must be true or false', code: 'PLAN_ONLY_INVALID' });
    }
    const namedBootstrapMode = req.body?.relayMode ?? req.body?.preferredRelayMode;
    if (bootstrapPlanOnly === true) {
      if (!stmts.conversationsHavePlanOnly) {
        return res.status(503).json({ ok: false, error: 'planOnly is unavailable until the relay restarts (its storage is missing). No conversation was created.', code: 'PLAN_ONLY_UNAVAILABLE' });
      }
      const namedMode = String(namedBootstrapMode ?? '').trim();
      if (namedMode && namedMode.toLowerCase() !== 'plan') {
        return res.status(400).json({ ok: false, error: `planOnly keeps a session in plan mode; it cannot start in ${String(namedBootstrapMode).trim()} mode. No conversation was created.`, code: 'PLAN_ONLY_MODE' });
      }
    }
    const bootstrapRelayMode = importStart ? 'agent' : bootstrapPlanOnly === true
      ? 'plan'
      : normalizeRelayModePreference(namedBootstrapMode, {
        supportedRelayModes: SUPPORTED_RELAY_MODES,
        fallbackMode: DEFAULT_RELAY_MODE,
      });
    // The New Chat modal's reasoning choice is validated with the same rules the
    // first send would apply, so the composer can restore it from the server
    // instead of guessing from localStorage.
    const bootstrapReasoning = resolveProviderReasoningEffort({
      requestedEffort: req.body?.reasoningEffort || copilotVariantEffort,
      strict: bootstrapProviderType === 'openai',
      ...(bootstrapProviderType === 'deepseek'
        ? { defaultEffort: DEFAULT_DEEPSEEK_REASONING_EFFORT, aliasFor: deepseekReasoningEffortFor }
        : useGeminiPlanProvider ? { defaultEffort: GEMINI_PLAN_DEFAULT_EFFORT }
        : useOpenAICodexProvider ? { defaultEffort: openAICodexDefaultEffort(selectedModel) }
        : useCodexPlanProvider ? { defaultEffort: openAICodexProvider?.plan?.defaultEffort?.(selectedModel) || openAICodexDefaultEffort(selectedModel) }
        : useBridgeProvider ? { defaultEffort: modelBridgeDefaultEffort(bridgeProvider.id, selectedModel) } : {}),
      supportedEfforts: supportedReasoningEffortsForProviderModel({
        providerType: bootstrapProviderType,
        model: selectedModel,
        cursorSettings,
        claudeSettings,
        claudeApiSettings,
        grokSettings,
        geminiPlanSettings: useGeminiPlanProvider ? bridgeSettings : null,
        reasoningByModel: modelState?.reasoningByModel || null,
      }),
    });
    if (!bootstrapReasoning.ok) {
      return res.status(400).json({
        ok: false,
        error: bootstrapReasoning.error || 'Unsupported reasoning effort',
        code: 'REASONING_EFFORT_UNSUPPORTED',
        supportedReasoningEfforts: bootstrapReasoning.supported,
      });
    }
    // The project (and slice) of this relay the session works on: one that
    // cannot take it is refused before anything is created. A paired
    // relay's project comes settled from this relay's own relay_tool, or
    // from that relay itself for a project it keeps.
    // A paired relay's pipeline step this session works for (its executor;
    // pipeline-executors.mjs): its step_result goes back to that pairing.
    const pipelineRef = peerPipelineRef(remoteRequest, req.body, remoteRelayInbound);
    // The link a step's bootstrap sends is the one of its run, from the relay
    // that runs it, or nothing is created; a pairing that shares no projects
    // here gets its session without one (pipeline-step-link.mjs).
    const stepLink = stepLinkAtBootstrap({
      body: req.body,
      peer: remoteRequest?.peer === true,
      callerRelayId: settledRefTrust(req),
      entry: peerEntryOf(remoteRequest, remoteRelayInbound),
      pipelineRef,
    });
    if (stepLink.refusal) return res.status(stepLink.refusal.status).json(stepLink.refusal.body);
    const settledProject = projectRefs?.available?.() && !(stepLink.step && !stepLink.take) ? settledProjectRef(req.body, settledRefTrust(req)) : null;
    const requestedProject = settledProject ? { ref: settledProject } : requestedProjectRef(projectRefs, req.body, 'No conversation was created.');
    if (requestedProject.refusal) return res.status(requestedProject.refusal.status).json(requestedProject.refusal.body);
    // A paused project holds an agent's new session until the owner allows it.
    const pausedHold = pausedBootstrapRefusal(req, remoteRequest, requestedProject.ref, { settled: !!settledProject });
    if (pausedHold) return res.status(pausedHold.status).json(pausedHold.body);
    // step_result alone, asked by this relay's pipelines for a provider that enforces it.
    const toolsPolicy = bootstrapToolsPolicy(req, req.body, bootstrapProviderType);
    if (toolsPolicy.refusal) return res.status(toolsPolicy.refusal.status).json(toolsPolicy.refusal.body);
    // The tool selection, resolved once from what an agent asked for (never
    // above this relay's defaults) and the defaults, and fixed from now on.
    const askedTools = requestedSessionTools(db, req.body?.tools, { providerType: bootstrapProviderType, outcome: 'No conversation was created.' });
    if (askedTools.refusal) return res.status(askedTools.refusal.status).json(askedTools.refusal.body);
    const sessionTools = newSessionTools(db, { providerType: bootstrapProviderType, asked: askedTools.asked });
    if (sessionTools.refusal) return res.status(sessionTools.refusal.status).json(sessionTools.refusal.body);
    // A pipeline step's MCP servers, the only ones its session has on (this relay's own call only);
    // a session held to step_result that names none has none.
    const stepMcp = bootstrapStepMcp(db, req, req.body, { providerType: bootstrapProviderType, tools: sessionTools.tools, toolsPolicy: toolsPolicy.policy });
    if (stepMcp.refusal) return res.status(stepMcp.refusal.status).json(stepMcp.refusal.body);
    sessionTools.tools = withStepMcpKeys(sessionTools.tools, stepMcp);
    const noRelayTool = importRefusal(relayToolOffered(sessionTools.tools));
    if (noRelayTool) return res.status(noRelayTool.status).json(noRelayTool.body);

    try {
      // One transaction so a conversation can never exist without its runtime
      // binding and preferences: every later reader treats these three as a
      // single canonical tuple.
      let attachedGroupId = null;
      let attachedGroupIds = [];
      const commitBootstrapState = db.transaction(() => {
        stmts.insertConv.run(conversationId, title, now, now);
        if (remoteRequest.origin) remoteRelayInbound?.repository?.setConversationOrigin?.(conversationId, remoteRequest.origin);
        if (pipelineRef) createPipelineSessionRepository(db).setRef(conversationId, pipelineRef);
        writeToolsPolicy(db, conversationId, toolsPolicy.policy);
        if (sessionTools.tools) writeConversationTools(db, conversationId, sessionTools.tools, askedTools.asked ? toolsSetByOrigin(remoteRequest.origin) : null);
        writeStepMcpAllowLists(db, conversationId, stepMcp);
        if (requestedProject.ref) projectRefs.writeChecked(conversationId, requestedProject.ref);
        if (bootstrapGroupId) {
          // The group named in the request. Dissolved since it was looked up:
          // the whole bootstrap rolls back, and the caller hears it as unknown.
          const placed = conversationGroups.setMembership(conversationId, bootstrapGroupId, now);
          if (!placed?.ok) throw Object.assign(new Error('session group gone'), { bootstrapGroupRefused: { status: 'unknown' } });
          attachedGroupId = bootstrapGroupId;
          attachedGroupIds = [conversationId];
        } else if (bootstrapGroupCreate) {
          // Made here, marked as an agent's (it goes once empty); a call
          // beside this one that made it meanwhile is joined instead, and
          // several of that name by now are refused as the lookup refuses.
          // The ticket goes only now: gone already, nothing is created.
          const { name, ticket } = bootstrapGroupCreate;
          const again = resolveSessionGroupReference(listGroupsForAgents(), name);
          if (again.status === 'ambiguous') throw Object.assign(new Error('session group ambiguous'), { bootstrapGroupRefused: again });
          if (again.status === 'found') attachedGroupId = conversationGroups.setMembership(conversationId, again.group.id, now)?.ok ? again.group.id : null;
          else if (ticket && !useGroupTicket(req, remoteRelayInbound?.agentRights, name)) throw Object.assign(new Error('group ticket gone'), { bootstrapGroupTicketGone: true });
          else attachedGroupId = conversationGroups.createGroup({ name, conversationIds: [conversationId], agentMade: true }, now)?.id || null;
          attachedGroupIds = [conversationId];
        } else if (!bootstrapGroupNote && remoteRequest.origin?.local === true && remoteRequest.origin.conversationId) {
          // A session an agent of this relay created joins its creator's group
          // (or starts one with the creator as head). A creator on a paired
          // relay has no local flag and groups nothing.
          attachedGroupId = conversationGroups?.attachCreatedConversation?.(conversationId, remoteRequest.origin.conversationId, now) || null;
          attachedGroupIds = [conversationId, remoteRequest.origin.conversationId];
        }
        const boundRuntimeSession = ensureRuntimeSessionBinding(
          conversationId,
          selectedModel,
          now,
          conversationId,
          {
            assignConfiguredProvider: true,
            providerType: bootstrapProviderType,
            providerModel: (
              useClaudeCloudProvider || useOpenAIProvider || useClaudeProvider || useCursorProvider || useGrokProvider
              || useDeepSeekProvider || useClaudeApiProvider || useBridgeProvider || useQwenProvider
            ) ? selectedModel : null,
          },
        );
        // What the cloud session will clone, stored with the conversation so
        // a cloud conversation never exists without its repository.
        if (bootstrapCloudSource) {
          stmts.updateConvCloudSource.run(JSON.stringify(bootstrapCloudSource), conversationId);
        }
        const preferences = persistConversationPreferences({
          db,
          stmts,
          conversationId,
          preferredRelayMode: bootstrapRelayMode,
          preferredModel: selectedModel,
          preferredReasoningEffort: bootstrapReasoning.effort,
          ...(bootstrapPlanOnly === true ? { planOnly: true } : {}),
          // The auto-compact window a pipeline executor asks for; the
          // first prompt's delivery reads it back from the conversation.
          ...bootstrapWindowPreference(req.body, bootstrapProviderType),
          updatedAt: now,
        });
        // The import's draft and marker, and its prompt (worded for the
        // provider) as the first message with the session's model, effort and mode.
        const imported = importStart?.write(conversationId, projectImport.request, ({ prompt }) => {
          const queueArgs = [randomUUID(), conversationId, boundRuntimeSession?.id || null, 0, selectedModel, selectedModel, bootstrapReasoning.effort || null, null, bootstrapRelayMode, prompt, null, now, null, null, null, null];
          if (stmts.queueHasImageOperationId) queueArgs.push(null);
          stmts.insertMsg.run(queueArgs[0], conversationId, 'user', prompt, selectedModel, bootstrapRelayMode, null, now, selectedModel, null, isAutoModelId(selectedModel) ? 'auto' : 'manual');
          queueIntoConversation(db, stmts, queueArgs);
        }, { providerType: bootstrapProviderType }) || null;
        return { boundRuntimeSession, preferences, imported };
      });
      const { boundRuntimeSession, preferences, imported } = importStart ? importStart.service.transact(commitBootstrapState) : commitBootstrapState();
      if (attachedGroupId) emitGroupChanged(attachedGroupId, attachedGroupIds);
      const runtimeSession = boundRuntimeSession;
      const preferredRelayMode = preferences?.preferredRelayMode || bootstrapRelayMode;
      const preferredModel = preferences?.preferredModel || selectedModel;
      const preferredReasoningEffort = preferences?.preferredReasoningEffort || bootstrapReasoning.effort || '';
      // Seed the configured root before ensureWorker so the very first launch
      // already happens in the requested directory (resolveLaunchWorkspaceRootForSession
      // prefers it over the relay default).
      let workspaceRootState = null;
      let workspaceRootWarning = null;
      if (bootstrapWorkspaceRootPath) {
        const workspaceRootResult = typeof updateConversationConfiguredWorkspaceRoot === 'function'
          ? updateConversationConfiguredWorkspaceRoot({ conversationId, rootPath: bootstrapWorkspaceRootPath })
          : null;
        if (workspaceRootResult?.ok) {
          workspaceRootState = workspaceRootResult.state || null;
          const workspaceHints = workspaceRootPayload();
          io.emit('conversation_workspace_root_updated', {
            conversationId,
            sdkSessionId: workspaceRootState?.sdkSessionId || null,
            configuredWorkspaceRootPath: workspaceRootState?.configuredWorkspaceRootPath || null,
            configuredWorkspaceRootName: workspaceRootState?.configuredWorkspaceRootName || null,
            runtimeWorkspaceRootPath: workspaceRootState?.runtimeWorkspaceRootPath || null,
            runtimeWorkspaceRootName: workspaceRootState?.runtimeWorkspaceRootName || null,
            currentWorkspaceRootPath: workspaceRootState?.currentWorkspaceRootPath || null,
            currentWorkspaceRootName: workspaceRootState?.currentWorkspaceRootName || null,
            recentWorkspaceRoots: Array.isArray(workspaceHints?.recentWorkspaceRoots) ? workspaceHints.recentWorkspaceRoots : [],
          });
        } else {
          // The directory passed validation moments ago, so a failure here is a
          // race (deleted or unmounted since). Start the chat anyway and say so.
          workspaceRootWarning = `The chat was created, but its working directory could not be set: ${workspaceRootResult?.error || 'unknown error'}. It starts in the default directory.`;
        }
      }
      const ownerSessionId = conversationId;
      if (typeof sessionWorkerSupervisor?.ensureWorker === 'function') {
        sessionWorkerSupervisor?.clearRestartSchedule?.(ownerSessionId, { resetKilledMarker: true });
        const ensureResult = await sessionWorkerSupervisor.ensureWorker(ownerSessionId);
        if (!ensureResult?.ok) {
          // The conversation is already committed with its provider selection,
          // so the failure payload carries enough for the client to open and
          // retry it instead of leaving an unreachable row in the sidebar.
          return res.status(409).json({
            ok: false,
            error: ensureResult?.error || 'worker-bootstrap-failed',
            conversationId,
            runtimeSessionId: runtimeSession?.id || null,
            ownerSessionId,
            worker: ensureResult?.worker || null,
            lifecycle: ensureResult?.lifecycle || null,
            conversationCreated: true,
            selectedModel,
            selectedProviderType: bootstrapProviderType,
            preferredRelayMode,
            preferredModel,
            preferredReasoningEffort,
            ...workspaceRootPayload(),
          });
        }
        const workerState = ensureResult.worker || sessionWorkerSupervisor?.getWorkerState?.(ownerSessionId) || null;
        sessionWorkerRegistry?.upsertWorker?.({
          ...(workerState || {}),
          sdkSessionId: ownerSessionId,
          conversationId,
          runtimeSessionId: runtimeSession?.id || null,
          status: workerState?.status || 'ready',
        });
        // A deferred start (the agent SDK still installs) has no worker to
        // call idle: it launches when the install ends.
        if (!ensureResult.deferred) {
          const pendingDepth = Number(queueCounts?.().pendingCount || 0);
          sessionWorkerSupervisor?.markIdle?.(ownerSessionId, pendingDepth);
        }
      } else {
        // Same state as the 409 above: the conversation is committed, only the
        // worker is missing, so the client gets what it needs to open it.
        return res.status(500).json({
          ok: false,
          error: 'session-worker-launcher-unavailable',
          conversationId,
          runtimeSessionId: runtimeSession?.id || null,
          ownerSessionId,
          conversationCreated: true,
          selectedModel,
          selectedProviderType: bootstrapProviderType,
          preferredRelayMode,
          preferredModel,
          preferredReasoningEffort,
          ...workspaceRootPayload(),
        });
      }

      const conversation = stmts.getConvAnyStatus.get(conversationId) || null;
      const ownerWorker = sessionWorkerSupervisor?.getWorkerState?.(ownerSessionId) || sessionWorkerRegistry?.getWorker?.(ownerSessionId) || null;
      return res.json({
        ok: true,
        ...remoteOriginAnswerFields(remoteRequest),
        conversationId,
        // The row's raw origin_json holds the creator's line; `origin` is its served form.
        conversation: conversation && { ...conversation, origin_json: undefined },
        origin: parseRemoteRelayOriginJson(conversation?.origin_json),
        cloud: bootstrapCloudSource
          ? buildConversationCloudPayload({ cloudSourceJson: bootstrapCloudSource })
          : null,
        // Always present (null outside a group): a caller that asked for a
        // group tells this relay from one that predates it by the key.
        group: conversationGroupField(conversationId),
        ...(bootstrapGroupNote ? { groupNote: bootstrapGroupNote } : {}),
        runtimeSessionId: runtimeSession?.id || null,
        ownerSessionId,
        worker: ownerWorker,
        lifecycle: sessionWorkerSupervisor?.getLifecycleState?.(ownerSessionId) || null,
        selectedModel,
        selectedProviderType: bootstrapProviderType,
        preferredRelayMode,
        preferredModel,
        preferredReasoningEffort,
        // Echoed so the calling relay can tell this relay knows the flag.
        planOnly: preferences?.planOnly === true,
        // The map an agent's tools resolved to, and what its provider cannot switch.
        ...(askedTools.asked && sessionTools.tools ? { tools: sessionTools.tools } : {}),
        ...(askedTools.ignored.length ? { toolsIgnored: askedTools.ignored } : {}),
        // Always present (null for none), like group.
        projectRef: projectRefAnswer(requestedProject.ref),
        ...(imported ? { projectImport: imported } : {}),
        configuredWorkspaceRootPath: workspaceRootState?.configuredWorkspaceRootPath || null,
        configuredWorkspaceRootName: workspaceRootState?.configuredWorkspaceRootName || null,
        currentWorkspaceRootPath: workspaceRootState?.currentWorkspaceRootPath || null,
        currentWorkspaceRootName: workspaceRootState?.currentWorkspaceRootName || null,
        workspaceRootWarning,
        ...workspaceRootPayload(),
      });
    } catch (error) {
      if (error?.bootstrapGroupRefused) return res.status(400).json(bootstrapGroupRefusal(error.bootstrapGroupRefused, requestedGroup, listGroupsForAgents()));
      if (error?.bootstrapGroupTicketGone) return res.status(403).json(agentGroupRefusal(bootstrapGroupCreate.name, 'No conversation was created.'));
      if (error instanceof ProjectError) {
        const refusal = projectRefRefusal(error, 'No conversation was created.');
        return res.status(refusal.status).json(refusal.body);
      }
      console.warn(`[bootstrap] conversation bootstrap failed: ${error?.message || error}`);
      return res.status(500).json({
        ok: false,
        error: 'Failed to bootstrap conversation session',
      });
    }
  });
}

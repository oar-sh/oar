'use strict';

import {
  REMOTE_RELAY_CLOUD_PROVIDER,
  REMOTE_RELAY_EFFORT_PATTERN,
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_PROVIDERS,
  remoteConversationUrl,
} from '../../shared/remote-relay-contract.mjs';
import { MODEL_BRIDGE_PROVIDER_TYPES } from '../../shared/model-bridge-providers.mjs';
import { isOpenAIImageModelId } from '../../shared/openai-image-options.mjs';
import { QWEN_IMAGE_LIMITS, QWEN_IMAGE_MODELS } from '../../shared/qwen-image-options.mjs';
import { REMOTE_RELAY_QWEN_PROVIDER, remoteRelayImagesMax } from '../../shared/remote-relay-image-contract.mjs';
import { OPENAI_IMAGE_PRESETS_PATH } from '../../shared/openai-image-spend.mjs';
import { publicStorageHold } from './storage-hold-signals.mjs';
import { publicMaintenanceHold } from './relay-maintenance-hold.mjs';

// relay_info for remote-relay-dispatcher.mjs, and the reading of a target's
// catalogue it shares with create_session, send and the model checks: which
// providers the target has switched on, their models and the efforts those
// take. The small text helpers here are the dispatcher's too.

// The provider settings routes a relay serves; github (Copilot) has none with
// models — its catalogue is /api/models.
const SETTINGS_PROVIDERS = Object.freeze(['claude', 'cursor', 'grok', 'openai', 'claude-cloud', 'deepseek', 'claude-api', ...MODEL_BRIDGE_PROVIDER_TYPES, 'gemini-plan', 'openai-codex', 'codex-plan', 'qwen']);
const CLOUD_PROVIDER = REMOTE_RELAY_CLOUD_PROVIDER;
// What relay_info tells an agent about a Claude Cloud session.
const CLOUD_CREATE_NOTE = 'create_session needs repo (https://github.com/owner/repo or owner/repo) and takes branch instead of cwd. The session works on a fresh clone in a sandbox at Anthropic: write a self-contained prompt and name the branch to work on and to push.';
// How /api/models `providersByModel` names each provider.
const CATALOG_PROVIDER_LABELS = Object.freeze({
  github: 'github-copilot',
  openai: 'openai-byok',
  claude: 'claude',
  cursor: 'cursor',
  grok: 'grok',
  'claude-cloud': 'claude-cloud',
  deepseek: 'deepseek',
  'claude-api': 'claude-api',
  // The bridge kinds tag their models with their own ids.
  ...Object.fromEntries(MODEL_BRIDGE_PROVIDER_TYPES.map((kind) => [kind, kind])),
  'gemini-plan': 'gemini-plan',
  'openai-codex': 'openai-codex',
  'codex-plan': 'codex-plan',
});
/** The settings providers relay_info reads and the catalog labels (the parity test's view). */
export function relayInfoProviderLists() {
  return { settingsProviders: [...SETTINGS_PROVIDERS], catalogLabels: { ...CATALOG_PROVIDER_LABELS } };
}
const CLAUDE_LONG_CONTEXT_SUFFIX = /\[1m\]$/i;
// relay_info: efforts per provider, as groups of models that take the same ones.
const EFFORT_LEVELS_MAX = 12;
const EFFORT_GROUPS_MAX = 8;
const EFFORT_GROUP_MODELS_MAX = 40;
// relay_info's summary: what it lists of the groups and recent workspaces
// unless the call asks for everything (verbose).
const RELAY_INFO_SUMMARY_GROUPS = 15;
const RELAY_INFO_SUMMARY_WORKSPACES = 8;
const RELAY_INFO_HINT = 'Pass provider "<name>" for that provider\'s models and efforts, verbose true for the full lists.';

export function toText(value) {
  return String(value ?? '').trim();
}

export function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function nonNegativeInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}

export function clipLine(value, max) {
  const text = toText(value).replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// relay_tool usage (the dispatcher's action): plan usage as the agent may see it: an allow-list of fields, so a field
// the relay adds later never leaks. No account names, links or raw
// payloads; an address or a token-shaped string in a text is masked.
const USAGE_TEXT_MAX = 300;

function usageText(value, max = USAGE_TEXT_MAX) {
  const text = clipLine(value, max);
  if (!text) return null;
  return text
    .replace(/[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[A-Za-z]{2,}/g, '[address]')
    .replace(/\b[A-Za-z0-9_\-]{32,}\b/g, '[hidden]');
}

export function usageNumber(value) {
  const number = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(number) ? number : null;
}

function usageMeter(meter) {
  if (!isPlainObject(meter)) return null;
  const label = usageText(meter.label, 80);
  if (!label) return null;
  return {
    label,
    unit: toText(meter.unit) || null,
    ...(meter.unlimited === true ? { unlimited: true } : {}),
    ...(meter.estimated === true ? { estimated: true } : {}),
    used: usageNumber(meter.used),
    allowance: usageNumber(meter.allowance),
    remaining: usageNumber(meter.remaining),
    utilization: usageNumber(meter.utilization),
    resetAt: toText(meter.resetAt) || null,
    ...(toText(meter.resetKind) ? { resetKind: toText(meter.resetKind) } : {}),
    ...(toText(meter.severity) ? { severity: toText(meter.severity) } : {}),
    ...(usageText(meter.note) ? { note: usageText(meter.note) } : {}),
  };
}

const USAGE_ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const usageIsoTime = (value) => (USAGE_ISO_TIME_RE.test(toText(value)) ? toText(value) : null);

// A card's peak or off-peak state (the DeepSeek card): the period, the next
// switch as an ISO time with its zone, the wait until it, the peak windows
// of the UTC day, and the sentence that says the same.
function usagePeak(peak) {
  if (!isPlainObject(peak) || !['peak', 'off-peak'].includes(toText(peak.period))) return null;
  const windows = (Array.isArray(peak.peakWindowsUtc) ? peak.peakWindowsUtc : []).slice(0, 8)
    .map((window) => ({ from: usageIsoTime(window?.from), to: usageIsoTime(window?.to) }))
    .filter((window) => window.from && window.to);
  return {
    period: toText(peak.period),
    nextSwitchAt: usageIsoTime(peak.nextSwitchAt),
    untilMinutes: usageNumber(peak.untilMinutes),
    until: usageText(peak.until, 40),
    utcDay: /^\d{4}-\d{2}-\d{2}$/.test(toText(peak.utcDay)) ? toText(peak.utcDay) : null,
    peakWindowsUtc: windows,
    text: usageText(peak.text),
  };
}

export function usageCard(card) {
  if (!isPlainObject(card) || !toText(card.provider)) return null;
  const meters = (Array.isArray(card.meters) ? card.meters : []).slice(0, 12).map(usageMeter).filter(Boolean);
  const details = (Array.isArray(card.details) ? card.details : []).slice(0, 8).map((section) => {
    const rows = (Array.isArray(section?.rows) ? section.rows : []).slice(0, 12)
      .map((row) => ({ label: usageText(row?.label, 80), value: usageText(row?.value, 120) }))
      .filter((row) => row.label && row.value);
    return rows.length ? { label: usageText(section.label, 80), rows } : null;
  }).filter(Boolean);
  const notes = (Array.isArray(card.notes) ? card.notes : []).slice(0, 6).map((note) => usageText(note?.text)).filter(Boolean);
  const peak = usagePeak(card.peak);
  return {
    provider: toText(card.provider),
    label: usageText(card.label, 60) || toText(card.provider),
    status: toText(card.status) || 'unavailable',
    ...(usageText(card.planName, 80) ? { plan: usageText(card.planName, 80) } : {}),
    ...(usageText(card.message) ? { message: usageText(card.message) } : {}),
    source: toText(card.source) || null,
    capturedAt: toText(card.capturedAt) || null,
    ...(card.stale === true ? { stale: true } : {}),
    meters,
    ...(peak ? { peak } : {}),
    ...(details.length ? { details } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

// The Claude usage-limit state of a relay (GET /api/usage-limit): the account
// window and the sessions paused at a limit.
export function usageLimitState(payload) {
  const account = isPlainObject(payload?.account) ? payload.account : null;
  return {
    account: account ? {
      status: toText(account.status) || null,
      window: toText(account.label) || toText(account.rateLimitType) || null,
      utilization: usageNumber(account.utilization),
      resetsAt: toText(account.resetsAt) || null,
      ...(account.isUsingOverage === true ? { usingOverage: true } : {}),
      observedAt: toText(account.observedAt) || null,
    } : null,
    pauses: (Array.isArray(payload?.pauses) ? payload.pauses : []).slice(0, 20).filter(isPlainObject).map((pause) => ({
      session: toText(pause.conversationId) || null,
      window: toText(pause.label) || toText(pause.rateLimitType) || null,
      resetsAt: toText(pause.resetsAt) || null,
      resumeAt: toText(pause.resumeAt) || null,
      auto: pause.auto === true,
    })),
  };
}

function uniqueTexts(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const text = toText(value);
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
  }
  return out;
}

/** The providers /api/models lists for a model id (keys may keep their casing). */
function catalogProvidersFor(providersByModel, model) {
  if (!isPlainObject(providersByModel)) return [];
  const direct = providersByModel[model] || providersByModel[String(model).toLowerCase()];
  const list = Array.isArray(direct)
    ? direct
    : (Object.entries(providersByModel).find(([key]) => key.toLowerCase() === String(model).toLowerCase())?.[1] || []);
  return Array.isArray(list) ? list.map((entry) => toText(entry).toLowerCase()).filter(Boolean) : [];
}

/**
 * The remote's own id for `candidate` among `offered`: a case-insensitive
 * match, or the same Claude model without / with its "[1m]" long-context
 * suffix. '' when the remote does not offer it.
 */
export function matchOfferedModel(candidate, offered = []) {
  const wanted = toText(candidate).toLowerCase();
  if (!wanted) return '';
  const exact = offered.find((model) => model.toLowerCase() === wanted);
  if (exact) return exact;
  const wantedBase = wanted.replace(CLAUDE_LONG_CONTEXT_SUFFIX, '');
  return offered.find((model) => model.toLowerCase().replace(CLAUDE_LONG_CONTEXT_SUFFIX, '') === wantedBase) || '';
}

/** The models /api/models lists for a provider label ("openai-byok"). */
function catalogModelsLabelled(catalog, label) {
  const providersByModel = isPlainObject(catalog?.models?.providersByModel) ? catalog.models.providersByModel : {};
  return Object.entries(providersByModel)
    .filter(([, providers]) => Array.isArray(providers) && providers.some((entry) => toText(entry).toLowerCase() === label))
    .map(([model]) => model);
}

/**
 * Copilot's catalogue: every model of /api/models no other provider claims
 * alone, without image ids (a relay that predates their filter lists them;
 * the Copilot runtime cannot serve them).
 */
function catalogGithubModels(catalog) {
  const models = catalog?.models || {};
  const providersByModel = isPlainObject(models.providersByModel) ? models.providersByModel : {};
  const catalogModels = Array.isArray(models.models) ? models.models.map(toText).filter(Boolean) : [];
  return catalogModels.filter((model) => {
    if (isOpenAIImageModelId(model)) return false;
    const providers = catalogProvidersFor(providersByModel, model);
    return providers.length === 0 || providers.includes(CATALOG_PROVIDER_LABELS.github);
  });
}

/**
 * The models a provider's New Chat list offers on the target, which its
 * bootstrap and message routes accept, or null when the target has no list
 * for it yet (discovery has not run or failed, the route did not answer):
 * then a requested model cannot be checked here.
 */
export function offeredModelList(catalog, provider) {
  if (provider === 'github') {
    const listed = catalogGithubModels(catalog);
    return listed.length ? listed : null;
  }
  if (provider === 'openai') {
    const listed = catalogModelsLabelled(catalog, CATALOG_PROVIDER_LABELS.openai);
    return listed.length ? listed : null;
  }
  const settings = catalog?.settings?.[provider];
  // gemini-plan's route lists agy's models as objects; what a chat may name is offeredModels.
  const offered = provider === 'gemini-plan' && Array.isArray(settings?.offeredModels) ? settings.offeredModels : settings?.models;
  const listed = Array.isArray(offered) ? offered.map(toText).filter(Boolean) : [];
  return listed.length ? listed : null;
}

/** A reasoning effort as the relays write it, or '' when the value is not one. */
export function normalizeEffort(value) {
  const effort = toText(value).toLowerCase();
  return REMOTE_RELAY_EFFORT_PATTERN.test(effort) ? effort : '';
}

export function effortLevels(values) {
  return uniqueTexts((Array.isArray(values) ? values : []).map(normalizeEffort)).slice(0, EFFORT_LEVELS_MAX);
}

/**
 * The efforts /api/models lists for a provider's model, or null when the
 * remote does not say. `reasoningByProvider` is the provider's own view;
 * `reasoningByModel` is keyed by model id alone, which providers share, so it
 * only decides where the provider has no entry of its own.
 */
export function catalogEffortsFor(models, provider, model) {
  const key = toText(model).toLowerCase();
  if (!key || !isPlainObject(models)) return null;
  const keys = uniqueTexts([key, key.replace(CLAUDE_LONG_CONTEXT_SUFFIX, '')]);
  // A Codex chat takes the openai-api table's efforts (codex-provider.mjs).
  const own = provider === 'openai-codex' ? 'openai-api' : provider;
  const maps = [
    isPlainObject(models.reasoningByProvider) ? models.reasoningByProvider[own] : null,
    models.reasoningByModel,
  ];
  for (const map of maps) {
    if (!isPlainObject(map)) continue;
    for (const candidate of keys) {
      const levels = effortLevels(map[candidate]);
      if (levels.length) return levels;
    }
  }
  return null;
}

/** `[{ efforts, models }]`: the models of a provider grouped by the efforts they take. */
function groupEffortsByModel(models, provider, offered = []) {
  const groups = new Map();
  for (const model of offered) {
    const levels = catalogEffortsFor(models, provider, model);
    if (!levels) continue;
    const id = levels.join(' ');
    if (!groups.has(id)) groups.set(id, { efforts: levels, models: [] });
    groups.get(id).models.push(model);
  }
  return [...groups.values()]
    .sort((a, b) => b.models.length - a.models.length)
    .slice(0, EFFORT_GROUPS_MAX)
    .map((group) => (group.models.length > EFFORT_GROUP_MODELS_MAX
      ? { efforts: group.efforts, models: group.models.slice(0, EFFORT_GROUP_MODELS_MAX), more: group.models.length - EFFORT_GROUP_MODELS_MAX }
      : group));
}

/**
 * `[{ provider, configured, models }]` in contract order, with
 * `efforts` where the remote lists the reasoning efforts of those models.
 */
export function buildProviders(catalog) {
  return listProviders(catalog).map((entry) => {
    // A cloud session takes no effort; without this its models would be
    // listed with the Claude provider's efforts (the ids are the same).
    if (entry.provider === CLOUD_PROVIDER) return entry;
    const efforts = groupEffortsByModel(catalog.models, entry.provider, entry.models);
    return efforts.length ? { ...entry, efforts } : entry;
  });
}

/**
 * relay_info's Qwen Image entry: on when the target's settings say so (its
 * key and workspace saved, the switch on), with the models, how many images
 * a turn takes and its limits; an OAR without Qwen answers 404 (not set up).
 */
function qwenProviderEntry(settings) {
  const configured = settings?.enabled === true;
  return {
    provider: REMOTE_RELAY_QWEN_PROVIDER,
    configured,
    models: configured ? [...QWEN_IMAGE_MODELS] : [],
    imagesMax: remoteRelayImagesMax(REMOTE_RELAY_QWEN_PROVIDER),
    limits: {
      countMax: QWEN_IMAGE_LIMITS.countMax,
      inputImageMb: QWEN_IMAGE_LIMITS.inputImageBytesMax / (1024 * 1024),
      outputSize: '512x512 to 2048x2048 pixels in area, aspect 1:8 to 8:1',
      options: 'size, count, background, prompt_extend_mode (direct, agent), seed; no quality, PNG only',
    },
  };
}

export function listProviders(catalog) {
  return REMOTE_RELAY_PROVIDERS.map((provider) => {
    if (provider === 'github') {
      const configured = catalog.copilot?.enabled !== false; // Copilot's switch; an older relay sends none: on
      return {
        provider,
        configured,
        models: configured ? uniqueTexts(catalogGithubModels(catalog)) : [],
        ...(toText(catalog.copilot?.engine) ? { engine: toText(catalog.copilot.engine) } : {}),
      };
    }
    const settings = catalog.settings[provider];
    if (!settings) return { provider, configured: false, models: [] };
    // No default model: an older relay's settings still name one (model,
    // defaultModel), which is neither listed nor offered unless its list has it.
    if (provider === CLOUD_PROVIDER) {
      // Its settings route has its own shape: a switch and the model list.
      // A relay that predates the provider answers 404 and lands above.
      const enabled = settings.enabled === true;
      return {
        provider,
        configured: enabled,
        models: enabled ? uniqueTexts(Array.isArray(settings.models) ? settings.models : []) : [],
        ...(enabled ? { note: CLOUD_CREATE_NOTE } : {}),
      };
    }
    // Qwen Image (GET /api/settings/qwen): on with its key and workspace; its models, images and limits are the contract's.
    if (provider === REMOTE_RELAY_QWEN_PROVIDER) return qwenProviderEntry(settings);
    // What POST /api/conversation/bootstrap requires, plus "not switched off".
    // openai-codex's state has `enabled` only with the key set and switched
    // on; a new openai-api chat also needs the Features flag in that state
    // (a relay without openai-codex has no flag and takes it).
    const codex = catalog.settings['openai-codex'];
    // codex-plan's state: `enabled` is its switch, `signedIn` the sign-in.
    const configured = settings.enabled === true
      && (provider === 'codex-plan' ? settings.signedIn === true
        : provider === 'claude' || provider === 'grok' || provider === 'openai-codex' || settings.configured === true)
      && (provider !== 'openai-api' || !codex || codex.bridgeChats === true);
    // A model-bridge kind's route names what discovery stored in `models`
    // (empty until a discovery ran) and what it offers in `offeredModels`.
    const listed = provider === 'openai'
      ? catalogModelsLabelled(catalog, CATALOG_PROVIDER_LABELS.openai)
      : (Array.isArray(settings.offeredModels) ? settings.offeredModels
        : (Array.isArray(settings.models) ? settings.models : []));
    return {
      provider,
      configured,
      models: configured ? uniqueTexts(listed) : [],
    };
  });
}

/**
 * A provider entry as relay_info's summary lists it: the model count and the
 * efforts its models take instead of the lists, which `provider` or
 * `verbose` ask for.
 */
function summaryProviderEntry(catalog, entry) {
  // Only the small fields that are no lists stay (engine, note).
  const { provider, configured, models, efforts: _grouped, ...extra } = entry;
  const efforts = configured && provider !== CLOUD_PROVIDER && Array.isArray(models)
    ? effortLevels(models.flatMap((model) => catalogEffortsFor(catalog.models, provider, model) || []))
    : [];
  return {
    provider,
    configured,
    modelCount: Array.isArray(models) ? models.length : 0,
    ...(efforts.length ? { efforts } : {}),
    ...extra,
  };
}

/** relay_info's groups in the summary: the latest few and how many more there are. */
function summaryGroups(groups) {
  if (!Array.isArray(groups.groups)) return groups;
  const { groupsTotal, ...rest } = groups;
  const total = Math.max(Number(groupsTotal) || 0, groups.groups.length);
  return {
    ...rest,
    groups: groups.groups.slice(0, RELAY_INFO_SUMMARY_GROUPS),
    ...(total > RELAY_INFO_SUMMARY_GROUPS ? { moreGroups: total - RELAY_INFO_SUMMARY_GROUPS } : {}),
  };
}

/** A target's image presets as relay_info lists them: name, the values, builtIn. */
function relayImagePresets(list) {
  return list.slice(0, 40).filter(isPlainObject).map((preset) => {
    const name = toText(preset.name).slice(0, 40);
    if (!name) return null;
    const values = {};
    for (const key of ['size', 'quality', 'count', 'output_format', 'background']) {
      const value = preset[key];
      if (key === 'count' ? Number.isInteger(value) : (typeof value === 'string' && value.trim())) values[key] = key === 'count' ? value : value.trim().slice(0, 40);
    }
    return { name, ...values, builtIn: preset.builtIn === true };
  }).filter(Boolean);
}

/**
 * The parts that read the target: loadCatalog, which create_session, send and
 * the model checks use too, and relay_info itself. `relayGroups` is the
 * dispatcher's read of the target's session groups; `refuse` makes its
 * DispatchFailure.
 */
// `browser()`: this relay's linked browsers as counts (browser-link-tool.mjs summary), or null.
export function createRemoteRelayInfo({ call, relayGroups, refuse, browser = () => null }) {
  async function loadCatalog(ctx) {
    const [status, models, copilot, ...settings] = await Promise.allSettled([
      call(ctx, 'GET', '/api/status'),
      call(ctx, 'GET', '/api/models'),
      call(ctx, 'GET', '/api/settings/copilot'),
      ...SETTINGS_PROVIDERS.map((provider) => call(ctx, 'GET', `/api/settings/${provider}`)),
    ]);
    if (status.status === 'rejected') throw status.reason;
    const value = (result) => (result.status === 'fulfilled' && isPlainObject(result.value) ? result.value : null);
    return {
      status: value(status) || {},
      models: value(models),
      copilot: value(copilot),
      settings: Object.fromEntries(SETTINGS_PROVIDERS.map((provider, index) => [provider, value(settings[index])])),
    };
  }

  /**
   * relay_info: a summary by default, small enough for a provider CLI that
   * cuts long tool results; `provider` lists that one provider in full and
   * `verbose` everything in full. All of it is shaped here from the
   * catalogue calls, so a paired relay of an older version answers it too.
   */
  async function relayInfo(ctx, args = {}) {
    const only = toText(args.provider).toLowerCase();
    if (only && !REMOTE_RELAY_PROVIDERS.includes(only)) {
      throw refuse(400, REMOTE_RELAY_ERROR_CODES.invalidInput,
        `provider "${clipLine(only, 40)}" is not a provider relay_info knows; pass one of: ${REMOTE_RELAY_PROVIDERS.join(', ')}, or leave it out for all of them.`,
        { providers: [...REMOTE_RELAY_PROVIDERS] });
    }
    const verbose = args.verbose === true;
    const [identity, catalog, groups, presets] = await Promise.all([
      call(ctx, 'GET', '/api/relay/identity').catch(() => null),
      loadCatalog(ctx),
      relayGroups(ctx),
      // The image presets a send or create_session may name; an OAR from
      // before them has no route, and then no list.
      call(ctx, 'GET', OPENAI_IMAGE_PRESETS_PATH).catch(() => null),
    ]);
    const imagePresets = Array.isArray(presets?.presets) ? relayImagePresets(presets.presets) : null;
    const status = catalog.status;
    const allProviders = buildProviders(catalog);
    const providers = only
      ? allProviders.filter((entry) => entry.provider === only)
      : (verbose ? allProviders : allProviders.map((entry) => summaryProviderEntry(catalog, entry)));
    const recent = Array.isArray(status.recentWorkspaceRoots) ? status.recentWorkspaceRoots.map(toText).filter(Boolean) : [];
    const remoteRelays = isPlainObject(identity?.remoteRelays) ? identity.remoteRelays : null;
    const configured = allProviders.filter((entry) => entry.configured).map((entry) => entry.provider);
    const version = toText(status.version) || toText(identity?.version) || null;
    return {
      summary: `relay_info → ${ctx.relay.name}: OAR ${version || '?'}, providers ${configured.join(', ') || 'none'}`,
      name: toText(identity?.name) || ctx.relay.name,
      ...(ctx.relay.local ? { self: true } : {}),
      url: ctx.relay.url,
      openUrl: remoteConversationUrl(ctx.relay.url, '') || null,
      version,
      platform: toText(status.platform) || toText(identity?.platform) || null,
      protocol: remoteRelays ? nonNegativeInt(remoteRelays.protocol) : 0,
      // The inbound switch is about other relays' agents; this relay's own are
      // let in by the agent-sessions setting, which is on or this would not run.
      acceptsAgentPrompts: ctx.relay.local ? true : (remoteRelays ? remoteRelays.inbound !== false : null),
      // Whether send and create_session may carry images and image there.
      imageInputs: ctx.relay.local ? true : remoteRelays?.imageInputs === true,
      // null, or the relay's storage hold: send, create_session and the like answer RELAY_STORAGE_HOLD until it resumes.
      storageHold: publicStorageHold(status.storageHold),
      // null, or the relay's maintenance hold (a pipeline holds it until idle for planned host maintenance): prompts stay queued and no pipeline step, run or schedule starts until it ends.
      maintenanceHold: publicMaintenanceHold(status.maintenanceHold),
      ...(ctx.relay.local ? {
        sessionRules: `create_session: at most ${REMOTE_RELAY_LIMITS.localActiveSessions} sessions you started may work at the same time; a session an agent created cannot create sessions unless the owner allowed it for that session (mayCreateSessions); sessions run on this relay's accounts. update_session: sessions you started freely, any other (the owner's, another agent's, your creator's) after the owner's Allow (once per conversation).`,
      } : {}),
      providers,
      ...(verbose ? {} : { hint: RELAY_INFO_HINT }),
      workspaces: {
        default: toText(status.defaultSessionWorkspaceRootPath) || toText(status.workspaceRootPath) || null,
        current: toText(status.workspaceRootPath) || null,
        recent: verbose ? recent : recent.slice(0, RELAY_INFO_SUMMARY_WORKSPACES),
      },
      relayModes: Array.isArray(status.supportedRelayModes) ? status.supportedRelayModes : [],
      defaultRelayMode: toText(status.defaultRelayMode) || null,
      // The keys create_session and update_session take in tools; none: an older OAR, which takes no tools.
      ...(Array.isArray(status.toolKeys) ? { toolKeys: status.toolKeys.map(toText).filter(Boolean).slice(0, 50) } : {}),
      // The MCP servers its sessions may switch on (mcp.<name>); none: an older OAR, which refuses mcp.* keys.
      ...(Array.isArray(status.mcpServers) ? { mcpServers: status.mcpServers.filter(isPlainObject).slice(0, 50).map((server) => ({
        name: toText(server.name),
        title: toText(server.title) || null,
        transport: toText(server.transport),
        defaultOn: {
          global: server.defaultOn?.global === true,
          providers: Array.isArray(server.defaultOn?.providers) ? server.defaultOn.providers.map(toText).filter(Boolean).slice(0, 20) : [],
        },
        wired: Array.isArray(server.wired) ? server.wired.map(toText).filter(Boolean).slice(0, 20) : [],
      })) } : {}),
      // Whether the owner lets agents manage the MCP servers (list_mcp_servers …) and add local ones; none: an older OAR.
      ...(isPlainObject(status.mcpAgents) ? { mcpAgents: { agentsMayManage: status.mcpAgents.manage === true, agentsMayAddStdio: status.mcpAgents.manage === true && status.mcpAgents.stdio === true } } : {}),
      // The session groups a create_session there may name (`group`).
      ...(verbose ? groups : summaryGroups(groups)),
      ...(imagePresets ? { imagePresets } : {}),
      ...(ctx.relay.local && browser() ? { browser: browser() } : {}),
    };
  }

  return { loadCatalog, relayInfo };
}

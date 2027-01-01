import {
  defaultSessionWorkspaceRootPath,
  defaultSessionWorkspaceRootWarning,
  serverPlatform,
  showTransientRelayNotice,
} from './store.js';
import {
  apiFetch,
  loadClaudeSettings,
  loadCursorSettings,
  loadCursorAllowanceSettings,
  updateCursorAllowanceSettings,
  loadCursorDashboardTokenSettings,
  updateCursorDashboardTokenSettings,
  loadGrokAllowanceSettings,
  updateGrokAllowanceSettings,
  loadGrokSettings,
  loadOpenAISettings,
  updateClaudeSettings,
  updateCursorSettings,
  updateGrokSettings,
  updateDefaultSessionWorkspaceRoot,
  updateOpenAISettings,
  loadWindowsAutostartSetting,
  updateWindowsAutostartSetting,
  loadTurnCeilingSetting,
  updateTurnCeilingSetting as requestTurnCeilingSetting,
  loadBackgroundTaskTimeoutSetting,
  updateBackgroundTaskTimeoutSetting as requestBackgroundTaskTimeoutSetting,
  loadTaskStallMinutesSetting,
  updateTaskStallMinutesSetting as requestTaskStallMinutesSetting,
  loadPreviewMaxLiveSetting,
  updatePreviewMaxLiveSetting as requestPreviewMaxLiveSetting,
  loadRestartResumeSetting,
  updateRestartResumeSetting as requestRestartResumeSetting,
  loadSubagentRecordRetentionSetting,
  updateSubagentRecordRetentionSetting as requestSubagentRecordRetentionSetting,
  loadModelRefreshSettings,
  updateModelRefreshSettings as requestModelRefreshSettings,
} from './api-client.js';
import {
  formatModelRefreshIntervalLabel,
  formatModelRefreshLastChecked,
  nextModelRefreshExcluded,
  normalizeModelRefreshSettings,
} from './model-refresh-ui.mjs';
import { DEFAULT_BACKGROUND_TASK_TIMEOUT_MINUTES } from './background-task-timeout-options.mjs';
import {
  DEFAULT_CLAUDE_BACKGROUND_COMMAND_LIMIT_MINUTES,
  formatClaudeBackgroundCommandLimitLabel,
} from './claude-background-command-limit-options.mjs';
import { DEFAULT_TASK_STALL_MINUTES } from './task-console-render.mjs';
import { setTaskStallThreshold } from './background-tasks-view.mjs';
import {
  refreshIdleWorkerStopSetting, refreshWorkerStopGraceSetting, syncIdleWorkerStopSlider, syncWorkerStopGraceSlider,
} from './idle-worker-stop-settings-ui.mjs';
import { refreshRelayRestartMaxWaitSetting } from './relay-restart-ui.js';
import { syncFontScaleSelect } from './font-scaling.js';
import { syncInstalledAppUiState, syncPwaAppNameInput } from './pwa-install.js';
import { normalizeKnownCwdPath } from './cwd-picker.js';
import { refreshPushSettingsSection } from './push-settings.js';
import { revealSettingsTabs, selectSettingsTab } from './settings-tabs.js';
import { refreshClaudeAuthSection } from './claude-auth-ui.js';
import { refreshGrokAuthSection } from './grok-auth-ui.js';
import { syncDeepSeekSettingsInputs } from './deepseek-settings-ui.js';
import { syncClaudeApiSettingsInputs } from './claude-api-settings-ui.js';
import { closeGeminiPlanSection, refreshGeminiPlanSection } from './gemini-plan-settings-ui.js';
import { onOpenAIApiKeySaved, refreshOpenAIApiSettingsState, runOpenAIApiCta, syncOpenAIApiSettingsInputs } from './openai-api-settings-ui.js';
import { refreshGeminiApiSettingsState, runGeminiApiCta, syncGeminiApiSettingsInputs } from './gemini-api-settings-ui.js';
import { refreshQwenImageSettingsState, syncQwenImageSettingsInputs } from './qwen-image-settings-ui.js';
import { applyOpenAIImageSpendSettings, syncOpenAIImageSpendSettings } from './openai-image-cost-ui.js';
import { applyOpenAIAudioCapSettings } from './openai-audio-cap-ui.js';
import { openAIKeyStateLine } from './openai-key-state.mjs';
import { t, tp } from './i18n-core.mjs';

export {
  applyDeepSeekSettingsState,
  importDeepSeekUsageExport,
  refreshDeepSeekSettingsState,
  removeDeepSeekSettings,
  saveDeepSeekSettings,
  toggleDeepSeekProvider,
} from './deepseek-settings-ui.js';
export {
  applyClaudeApiSettingsState,
  openClaudeTabFromClaudeApi,
  refreshClaudeApiModels,
  refreshClaudeApiSettingsState,
  removeClaudeApiSettings,
  saveClaudeApiSettings,
  toggleClaudeApiProvider,
} from './claude-api-settings-ui.js';
export {
  applyOpenAIApiSettingsState,
  refreshOpenAIApiModels,
  refreshOpenAIApiSettingsState,
  resetOpenAIApiLevers,
  saveOpenAIApiSettings,
  testOpenAIApiSettings,
  toggleOpenAIApiProvider,
} from './openai-api-settings-ui.js';
import { openClaudeCloudSettingsSection } from './claude-cloud-settings-ui.js';
import { refreshOpenAICodexSettingsState } from './openai-codex-settings-ui.js';

/** The bridge providers' failure buttons (native OpenAI, the Gemini API): their sections, billing and limits pages. */
export function runModelBridgeCta(cta) {
  return runOpenAIApiCta(cta) || runGeminiApiCta(cta);
}

/** Reads every bridge provider's settings (each read feeds provider readiness). */
export function refreshModelBridgeSettingsStates() {
  return Promise.all([refreshOpenAIApiSettingsState(), refreshGeminiApiSettingsState(), refreshOpenAICodexSettingsState(), refreshQwenImageSettingsState()]);
}
import { refreshCliInstallSections } from './cli-install-ui.js';
import { refreshCopilotSettingsState } from './copilot-settings-ui.js';
import { refreshAgentSdkRows } from './agent-sdk-ui.js';
import { refreshUpdateSection } from './update-ui.js';
import { refreshRemoteRelaysSection } from './remote-relays-settings.js';
import { hideSigninQr, refreshSecuritySection } from './security-settings.js';
import { refreshSecretsSection } from './secrets-settings.js';
import './mcp-servers-settings.js';
import { refreshPipelineFolderSection } from './pipeline-folder-settings.js';
import { refreshCliDirectSendSection } from './cli-direct-send-settings.js';
import { refreshProjectPlacementSection } from './project-placement-settings.js';
import { refreshPipelineAgentsSection } from './pipeline-agent-settings.js';
import { clearPairingCode, refreshBrowserLinkSection } from './browser-link-settings.js';
import { clearBotStartCodes, refreshBotsSection } from './bots-settings.js';
import { refreshAgentSessionsSection } from './agent-sessions-settings-ui.js';
import { refreshToolsSettingsSection } from './tools-settings-ui.js';
import { refreshSharedConversationsSection } from './shared-conversations-settings.js';
import { syncScrollOnSendToggle } from './transcript-jump-bottom.mjs';
import { syncThoughtsExpandedToggle } from './thoughts-preference.mjs';
import { syncLiveActivityCapSlider } from './live-activity-cap.mjs';
import { syncStreamViewToggle } from './stream-view-preference.mjs';
import { syncWindowRetentionSlider } from './conversation-window-retention.mjs';
import {
  getPreviews,
  renderPreviewRowsInto,
  setPreviews,
  subscribePreviews,
} from './preview-cards.mjs';

const THEME_STORAGE_KEY = 'copilot_theme';
const SHOW_SUSPEND_HOST_STORAGE_KEY = 'copilot_show_suspend_host';

const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';
let defaultSessionWorkspaceRootUpdateInFlight = false;
let openAISettingsUpdateInFlight = false;
let openAISettingsState = {
  configured: false,
  enabled: false,
  baseUrl: OPENAI_DEFAULT_BASE_URL,
};
let openAISettingsInputsDirty = false;

function ensureOpenAISettingsInputTracking() {
  for (const id of ['openai-api-key-input', 'openai-base-url-input']) {
    const input = document.getElementById(id);
    if (!input || input.dataset.openaiDirtyTracking === '1') continue;
    input.dataset.openaiDirtyTracking = '1';
    input.addEventListener('input', () => {
      openAISettingsInputsDirty = true;
    });
  }
}
let windowsAutostartUpdateInFlight = false;
let windowsAutostartState = null;
let windowsAutostartPollTimer = null;

// Mirrors shared/turn-ceiling.mjs, which the browser cannot import — only
// server/public is served. The authoritative bounds come from the API response;
// these are just the pre-response defaults.
let turnCeilingMinutes = 60;
let turnCeilingUpdateInFlight = false;

function formatTurnCeilingLabel(minutes) {
  const value = Math.max(0, Math.round(Number(minutes) || 0));
  if (value === 0) return t('settings.duration.noLimit', 'No limit');
  if (value < 60) return tp('settings.duration.minutes', { other: '{count} min' }, { count: value });
  const hours = Math.floor(value / 60);
  const remainder = value % 60;
  return remainder
    ? t('settings.duration.hoursMinutes', '{hours} h {minutes} min', { hours, minutes: remainder })
    : tp('settings.duration.hours', { other: '{count} h' }, { count: hours });
}

function syncTurnCeilingSlider() {
  const slider = document.getElementById('turn-ceiling-slider');
  const label = document.getElementById('turn-ceiling-value');
  if (slider instanceof HTMLInputElement) {
    slider.value = String(turnCeilingMinutes);
    slider.disabled = turnCeilingUpdateInFlight;
  }
  if (label) label.textContent = formatTurnCeilingLabel(turnCeilingMinutes);
}

/** Live label feedback while dragging; nothing is persisted until change fires. */
export function previewTurnCeilingSetting(value) {
  const label = document.getElementById('turn-ceiling-value');
  if (label) label.textContent = formatTurnCeilingLabel(value);
}

export async function refreshTurnCeilingSetting() {
  syncTurnCeilingSlider();
  try {
    const result = await loadTurnCeilingSetting();
    if (!result || !Number.isFinite(Number(result.ceilingMinutes))) return;
    turnCeilingMinutes = Number(result.ceilingMinutes);
    const slider = document.getElementById('turn-ceiling-slider');
    if (slider instanceof HTMLInputElement) {
      if (Number.isFinite(Number(result.minMinutes))) slider.min = String(result.minMinutes);
      if (Number.isFinite(Number(result.maxMinutes))) slider.max = String(result.maxMinutes);
      if (Number.isFinite(Number(result.stepMinutes))) slider.step = String(result.stepMinutes);
    }
  } catch {
    // Leave the slider at its last known value; the setting is not critical.
  } finally {
    syncTurnCeilingSlider();
  }
}

export async function updateTurnCeilingSetting(value) {
  if (turnCeilingUpdateInFlight) {
    syncTurnCeilingSlider();
    return;
  }
  const requested = Math.max(0, Math.round(Number(value) || 0));
  turnCeilingUpdateInFlight = true;
  syncTurnCeilingSlider();
  try {
    const result = await requestTurnCeilingSetting(requested);
    turnCeilingMinutes = Number.isFinite(Number(result?.ceilingMinutes))
      ? Number(result.ceilingMinutes)
      : requested;
    showTransientRelayNotice(
      turnCeilingMinutes === 0
        ? t('settings.turnCeiling.noLimit', 'Turns will run without a time limit.')
        : t('settings.turnCeiling.set', 'Max turn duration set to {duration}.', { duration: formatTurnCeilingLabel(turnCeilingMinutes) }),
    );
  } catch (error) {
    alert(error?.message || t('settings.turnCeiling.failed', 'Failed to update the max turn duration.'));
  } finally {
    turnCeilingUpdateInFlight = false;
    syncTurnCeilingSlider();
  }
}

// Starts at the default the relay enforces, so the slider tells the truth while
// the settings request is in flight or after it failed. Bounds come from the
// API response.
let backgroundTaskTimeoutMinutes = DEFAULT_BACKGROUND_TASK_TIMEOUT_MINUTES;
let backgroundTaskTimeoutUpdateInFlight = false;

function syncBackgroundTaskTimeoutSlider() {
  const slider = document.getElementById('background-task-timeout-slider');
  const label = document.getElementById('background-task-timeout-value');
  if (slider instanceof HTMLInputElement) {
    slider.value = String(backgroundTaskTimeoutMinutes);
    slider.disabled = backgroundTaskTimeoutUpdateInFlight;
  }
  if (label) label.textContent = formatTurnCeilingLabel(backgroundTaskTimeoutMinutes);
}

/** Live label feedback while dragging; nothing is persisted until change fires. */
export function previewBackgroundTaskTimeoutSetting(value) {
  const label = document.getElementById('background-task-timeout-value');
  if (label) label.textContent = formatTurnCeilingLabel(value);
}

export async function refreshBackgroundTaskTimeoutSetting() {
  syncBackgroundTaskTimeoutSlider();
  try {
    const result = await loadBackgroundTaskTimeoutSetting();
    if (!result || !Number.isFinite(Number(result.timeoutMinutes))) return;
    backgroundTaskTimeoutMinutes = Number(result.timeoutMinutes);
    const slider = document.getElementById('background-task-timeout-slider');
    if (slider instanceof HTMLInputElement) {
      if (Number.isFinite(Number(result.minMinutes))) slider.min = String(result.minMinutes);
      if (Number.isFinite(Number(result.maxMinutes))) slider.max = String(result.maxMinutes);
      if (Number.isFinite(Number(result.stepMinutes))) slider.step = String(result.stepMinutes);
    }
  } catch {
    // Leave the slider at its last known value; the setting is not critical.
  } finally {
    syncBackgroundTaskTimeoutSlider();
  }
}

// Minutes without output after which a background task's row turns amber.
// Starts at the relay's default; bounds come from the API response.
let taskStallMinutes = DEFAULT_TASK_STALL_MINUTES;
let taskStallMinutesUpdateInFlight = false;

export function formatTaskStallMinutesLabel(value) {
  const minutes = Math.max(1, Math.round(Number(value) || DEFAULT_TASK_STALL_MINUTES));
  return tp('settings.duration.minutes', { other: '{count} min' }, { count: minutes });
}

function syncTaskStallMinutesSlider() {
  const slider = document.getElementById('task-stall-minutes-slider');
  const label = document.getElementById('task-stall-minutes-value');
  if (slider instanceof HTMLInputElement) {
    slider.value = String(taskStallMinutes);
    slider.disabled = taskStallMinutesUpdateInFlight;
  }
  if (label) label.textContent = formatTaskStallMinutesLabel(taskStallMinutes);
}

/** Live label feedback while dragging; nothing is persisted until change fires. */
export function previewTaskStallMinutesSetting(value) {
  const label = document.getElementById('task-stall-minutes-value');
  if (label) label.textContent = formatTaskStallMinutesLabel(value);
}

export async function refreshTaskStallMinutesSetting() {
  syncTaskStallMinutesSlider();
  try {
    const result = await loadTaskStallMinutesSetting();
    if (!result || !Number.isFinite(Number(result.minutes))) return;
    taskStallMinutes = Number(result.minutes);
    setTaskStallThreshold(taskStallMinutes);
    const slider = document.getElementById('task-stall-minutes-slider');
    if (slider instanceof HTMLInputElement) {
      if (Number.isFinite(Number(result.min))) slider.min = String(result.min);
      if (Number.isFinite(Number(result.max))) slider.max = String(result.max);
    }
  } catch {
    // Keep the last known value; the setting is not critical.
  } finally {
    syncTaskStallMinutesSlider();
  }
}

export async function updateTaskStallMinutesSetting(value) {
  if (taskStallMinutesUpdateInFlight) {
    syncTaskStallMinutesSlider();
    return;
  }
  const requested = Math.max(1, Math.round(Number(value) || DEFAULT_TASK_STALL_MINUTES));
  taskStallMinutesUpdateInFlight = true;
  syncTaskStallMinutesSlider();
  try {
    const result = await requestTaskStallMinutesSetting(requested);
    if (!result) throw new Error(t('settings.taskStall.failed', 'Failed to update when a background task counts as quiet.'));
    taskStallMinutes = Number.isFinite(Number(result.minutes)) ? Number(result.minutes) : requested;
    // The open conversation's rows follow at once, not on the next load.
    setTaskStallThreshold(taskStallMinutes);
    showTransientRelayNotice(t('settings.taskStall.set', 'Background tasks are marked as quiet after {duration} without output.', { duration: formatTaskStallMinutesLabel(taskStallMinutes) }));
  } catch (error) {
    alert(error?.message || t('settings.taskStall.failed', 'Failed to update when a background task counts as quiet.'));
  } finally {
    taskStallMinutesUpdateInFlight = false;
    syncTaskStallMinutesSlider();
  }
}

// "Maximum live previews" in Settings › Previews: a relay setting the relay
// enforces on every new preview. Starts at the relay's default; the value in
// force and the bounds come from the API response.
const DEFAULT_PREVIEW_MAX_LIVE = 8;
let previewMaxLive = DEFAULT_PREVIEW_MAX_LIVE;
let previewMaxLiveUpdateInFlight = false;

export function formatPreviewMaxLiveLabel(value) {
  const number = Number(value);
  const count = Number.isFinite(number) ? Math.max(0, Math.round(number)) : DEFAULT_PREVIEW_MAX_LIVE;
  return count === 0 ? t('settings.previews.maxLiveNone', '0: no new previews') : String(count);
}

function syncPreviewMaxLiveSlider() {
  const slider = document.getElementById('preview-max-live-slider');
  const label = document.getElementById('preview-max-live-value');
  if (slider instanceof HTMLInputElement) {
    slider.value = String(previewMaxLive);
    slider.disabled = previewMaxLiveUpdateInFlight;
  }
  if (label) label.textContent = formatPreviewMaxLiveLabel(previewMaxLive);
}

/** Live label feedback while dragging; nothing is persisted until change fires. */
export function previewPreviewMaxLiveSetting(value) {
  const label = document.getElementById('preview-max-live-value');
  if (label) label.textContent = formatPreviewMaxLiveLabel(value);
}

export async function refreshPreviewMaxLiveSetting() {
  syncPreviewMaxLiveSlider();
  try {
    const result = await loadPreviewMaxLiveSetting();
    if (!result || !Number.isFinite(Number(result.maxLive))) return;
    const slider = document.getElementById('preview-max-live-slider');
    if (slider instanceof HTMLInputElement) {
      if (Number.isFinite(Number(result.min))) slider.min = String(result.min);
      if (Number.isFinite(Number(result.max))) slider.max = String(result.max);
    }
    previewMaxLive = Number(result.maxLive);
  } catch {
    // Keep the last known value; the relay enforces its own.
  } finally {
    syncPreviewMaxLiveSlider();
  }
}

export async function updatePreviewMaxLiveSetting(value) {
  if (previewMaxLiveUpdateInFlight) {
    syncPreviewMaxLiveSlider();
    return;
  }
  const number = Number(value);
  const requested = Number.isFinite(number) ? Math.max(0, Math.round(number)) : DEFAULT_PREVIEW_MAX_LIVE;
  previewMaxLiveUpdateInFlight = true;
  syncPreviewMaxLiveSlider();
  try {
    const result = await requestPreviewMaxLiveSetting(requested);
    if (!result) throw new Error(t('settings.previews.maxLiveFailed', 'Failed to update the maximum number of live previews.'));
    previewMaxLive = Number.isFinite(Number(result.maxLive)) ? Number(result.maxLive) : requested;
    showTransientRelayNotice(previewMaxLive === 0
      ? t('settings.previews.maxLiveZero', 'No new previews can be published.')
      : tp('settings.previews.maxLiveSet', { other: 'Up to {count} previews can be live at once.' }, { count: previewMaxLive }));
  } catch (error) {
    alert(error?.message || t('settings.previews.maxLiveFailed', 'Failed to update the maximum number of live previews.'));
  } finally {
    previewMaxLiveUpdateInFlight = false;
    syncPreviewMaxLiveSlider();
  }
}

// The slider's inline handlers (bootstrap.js is at its size ceiling).
window.previewPreviewMaxLiveSetting = previewPreviewMaxLiveSetting;
window.updatePreviewMaxLiveSetting = updatePreviewMaxLiveSetting;

// "After a relay restart, tell interrupted sessions to carry on": a relay
// setting, off by default (server/services/restart-resume-service.mjs).
let restartResumeEnabled = false;
let restartResumeUpdateInFlight = false;

function syncRestartResumeToggle() {
  const toggle = document.getElementById('restart-resume-toggle');
  if (!(toggle instanceof HTMLInputElement)) return;
  toggle.checked = restartResumeEnabled;
  toggle.disabled = restartResumeUpdateInFlight;
}

export async function refreshRestartResumeSetting() {
  syncRestartResumeToggle();
  try {
    const result = await loadRestartResumeSetting();
    if (result && typeof result.enabled === 'boolean') restartResumeEnabled = result.enabled;
  } catch {
    // Keep the last known value; the toggle shows it.
  } finally {
    syncRestartResumeToggle();
  }
}

export async function updateRestartResumeSettingFromToggle(checked) {
  if (restartResumeUpdateInFlight) {
    syncRestartResumeToggle();
    return;
  }
  restartResumeUpdateInFlight = true;
  syncRestartResumeToggle();
  try {
    const result = await requestRestartResumeSetting(checked === true);
    if (!result || typeof result.enabled !== 'boolean') throw new Error(t('settings.restartResume.failed', 'Failed to update the restart setting.'));
    restartResumeEnabled = result.enabled;
    showTransientRelayNotice(restartResumeEnabled
      ? t('settings.restartResume.on', 'After a relay restart, sessions whose turn it cut off are told to carry on.')
      : t('settings.restartResume.off', 'After a relay restart, interrupted sessions are left as they are.'));
  } catch (error) {
    alert(error?.message || t('settings.restartResume.failed', 'Failed to update the restart setting.'));
  } finally {
    restartResumeUpdateInFlight = false;
    syncRestartResumeToggle();
  }
}

// Mirrors shared/subagent-record-retention.mjs (the browser cannot import it):
// the select starts at the relay's default until the relay's value loads.
const DEFAULT_SUBAGENT_RECORD_RETENTION_DAYS = 90;
let subagentRecordRetentionDays = DEFAULT_SUBAGENT_RECORD_RETENTION_DAYS;
let subagentRecordRetentionUpdateInFlight = false;

function syncSubagentRecordRetentionSelect() {
  const select = document.getElementById('subagent-record-retention-select');
  if (!select || select.tagName !== 'SELECT') return;
  select.value = String(subagentRecordRetentionDays);
  select.disabled = subagentRecordRetentionUpdateInFlight;
}

export async function refreshSubagentRecordRetentionSetting() {
  syncSubagentRecordRetentionSelect();
  try {
    const result = await loadSubagentRecordRetentionSetting();
    if (result && Number.isFinite(Number(result.retentionDays))) subagentRecordRetentionDays = Number(result.retentionDays);
  } catch {
    // Keep the last known value; the setting is not critical.
  } finally {
    syncSubagentRecordRetentionSelect();
  }
}

export async function updateSubagentRecordRetentionSetting(value) {
  if (subagentRecordRetentionUpdateInFlight) {
    syncSubagentRecordRetentionSelect();
    return;
  }
  subagentRecordRetentionUpdateInFlight = true;
  syncSubagentRecordRetentionSelect();
  try {
    const result = await requestSubagentRecordRetentionSetting(Number(value));
    if (result && Number.isFinite(Number(result.retentionDays))) subagentRecordRetentionDays = Number(result.retentionDays);
    showTransientRelayNotice(
      subagentRecordRetentionDays === 0
        ? t('settings.subagentRetention.forever', 'Sub-agent tool output is kept for good.')
        : tp('settings.subagentRetention.days', { other: 'Sub-agent tool output is removed after {count} days.' }, { count: subagentRecordRetentionDays }),
    );
  } catch (error) {
    alert(error?.message || t('settings.subagentRetention.failed', 'Failed to update how long sub-agent tool output is kept.'));
  } finally {
    subagentRecordRetentionUpdateInFlight = false;
    syncSubagentRecordRetentionSelect();
  }
}

// "Check for new models" (Settings › General › Models): a relay setting, on
// every 24 h by default, with one checkbox per enabled provider to leave it
// out (server/services/model-refresh-scheduler.mjs). Starts at the relay's
// defaults until its answer loads.
let modelRefreshSettings = normalizeModelRefreshSettings(null);
let modelRefreshUpdateInFlight = false;
// The provider list waits for the relay's answer: "Loading…" until one
// arrived, the reason while the last read failed.
let modelRefreshProvidersLoaded = false;
let modelRefreshLoadError = '';

function syncModelRefreshIntervalOptions(select) {
  const { intervalChoices, intervalHours } = modelRefreshSettings;
  // A stored value outside today's choices still shows as itself.
  const choices = intervalChoices.includes(intervalHours)
    ? intervalChoices
    : [...intervalChoices, intervalHours].sort((a, b) => a - b);
  const current = Array.from(select.options).map((option) => option.value).join(',');
  if (current === choices.join(',')) return;
  select.replaceChildren(...choices.map((hours) => {
    const option = document.createElement('option');
    option.value = String(hours);
    option.textContent = formatModelRefreshIntervalLabel(hours);
    return option;
  }));
}

function renderModelRefreshProviderRows(list) {
  const excluded = new Set(modelRefreshSettings.excluded);
  const disabled = modelRefreshUpdateInFlight || !modelRefreshSettings.auto;
  const now = Date.now();
  const status = (text, className) => {
    const line = document.createElement('div');
    line.className = className;
    line.textContent = text;
    return line;
  };
  let statusLine = null;
  if (modelRefreshLoadError) {
    statusLine = status(t('settings.modelRefresh.loadFailed', 'Could not load the providers: {error}', { error: modelRefreshLoadError }), 'settings-help model-refresh-providers-error');
  } else if (!modelRefreshProvidersLoaded) {
    statusLine = status(t('common.status.loading', 'Loading…'), 'settings-help model-refresh-providers-loading');
  } else if (!modelRefreshSettings.providers.length) {
    statusLine = status(t('settings.modelRefresh.noProvider', 'No provider is switched on.'), 'settings-help');
  }
  // After a failed read, the providers of an earlier answer stay below it.
  const providers = modelRefreshProvidersLoaded ? modelRefreshSettings.providers : [];
  list.replaceChildren(...(statusLine ? [statusLine] : []), ...providers.map((provider) => {
    const inputId = `model-refresh-provider-${provider.id.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
    const row = document.createElement('div');
    row.className = 'settings-row model-refresh-provider-row';
    const label = document.createElement('label');
    label.htmlFor = inputId;
    const name = document.createElement('span');
    name.textContent = t('settings.modelRefresh.checkProvider', 'Check {provider}', { provider: provider.label });
    const last = document.createElement('span');
    last.className = 'model-refresh-provider-last';
    // An enabled provider without its key or CLI is not checked until it is.
    last.textContent = provider.setUp ? formatModelRefreshLastChecked(provider.last, now) : t('settings.modelRefresh.notSetUp', 'Not set up');
    label.append(name, last);
    const input = document.createElement('input');
    input.id = inputId;
    input.type = 'checkbox';
    input.dataset.modelRefreshProvider = provider.id;
    input.setAttribute('aria-label', t('settings.modelRefresh.checkProviderAria', 'Check {provider} for new models', { provider: provider.label }));
    input.checked = !excluded.has(provider.id);
    input.disabled = disabled;
    input.addEventListener('change', () => {
      void updateModelRefreshProviderSetting(provider.id, input.checked);
    });
    row.append(label, input);
    return row;
  }));
}

function syncModelRefreshSection() {
  const toggle = document.getElementById('model-refresh-auto-toggle');
  if (toggle instanceof HTMLInputElement) {
    toggle.checked = modelRefreshSettings.auto;
    toggle.disabled = modelRefreshUpdateInFlight;
  }
  const select = document.getElementById('model-refresh-interval-select');
  if (select && select.tagName === 'SELECT') {
    syncModelRefreshIntervalOptions(select);
    select.value = String(modelRefreshSettings.intervalHours);
    // Nothing to time while the check is off.
    select.disabled = modelRefreshUpdateInFlight || !modelRefreshSettings.auto;
  }
  const list = document.getElementById('model-refresh-providers');
  if (list) renderModelRefreshProviderRows(list);
}

export async function refreshModelRefreshSettings() {
  // A new read: "Loading…" again until it answers, or the earlier list.
  modelRefreshLoadError = '';
  syncModelRefreshSection();
  try {
    const result = await loadModelRefreshSettings();
    if (!result || typeof result !== 'object') throw new Error(t('settings.modelRefresh.noAnswer', 'The relay did not answer.'));
    modelRefreshSettings = normalizeModelRefreshSettings(result);
    modelRefreshProvidersLoaded = true;
    modelRefreshLoadError = '';
  } catch (error) {
    // Keep the last known value; the setting is not critical.
    modelRefreshLoadError = String(error?.message || '').trim() || t('settings.modelRefresh.noAnswer', 'The relay did not answer.');
  } finally {
    syncModelRefreshSection();
  }
}

async function saveModelRefreshSettings(patch, describe) {
  if (modelRefreshUpdateInFlight) {
    syncModelRefreshSection();
    return;
  }
  modelRefreshUpdateInFlight = true;
  syncModelRefreshSection();
  try {
    const result = await requestModelRefreshSettings(patch);
    if (!result) throw new Error(t('settings.modelRefresh.failed', 'Failed to update the check for new models.'));
    modelRefreshSettings = normalizeModelRefreshSettings(result);
    modelRefreshProvidersLoaded = true;
    modelRefreshLoadError = '';
    showTransientRelayNotice(describe(modelRefreshSettings));
  } catch (error) {
    alert(error?.message || t('settings.modelRefresh.failed', 'Failed to update the check for new models.'));
  } finally {
    modelRefreshUpdateInFlight = false;
    syncModelRefreshSection();
  }
}

export function updateModelRefreshAutoSetting(checked) {
  return saveModelRefreshSettings({ auto: checked === true }, (settings) => (settings.auto
    ? t('settings.modelRefresh.autoOn', 'The relay checks for new models {interval}.', { interval: formatModelRefreshIntervalLabel(settings.intervalHours).toLowerCase() })
    : t('settings.modelRefresh.autoOff', 'The relay no longer checks for new models by itself.')));
}

export function updateModelRefreshIntervalSetting(value) {
  return saveModelRefreshSettings({ intervalHours: Math.round(Number(value)) }, (settings) => (
    t('settings.modelRefresh.autoOn', 'The relay checks for new models {interval}.', { interval: formatModelRefreshIntervalLabel(settings.intervalHours).toLowerCase() })
  ));
}

export function updateModelRefreshProviderSetting(providerId, checked) {
  const id = String(providerId || '').trim();
  const label = modelRefreshSettings.providers.find((provider) => provider.id === id)?.label || id;
  return saveModelRefreshSettings(
    { excluded: nextModelRefreshExcluded(modelRefreshSettings.excluded, id, checked === true) },
    (settings) => (settings.excluded.includes(id)
      ? t('settings.modelRefresh.providerOff', '{provider} is no longer checked for new models.', { provider: label })
      : t('settings.modelRefresh.providerOn', '{provider} is checked for new models.', { provider: label })),
  );
}

export async function updateBackgroundTaskTimeoutSetting(value) {
  if (backgroundTaskTimeoutUpdateInFlight) {
    syncBackgroundTaskTimeoutSlider();
    return;
  }
  const requested = Math.max(0, Math.round(Number(value) || 0));
  backgroundTaskTimeoutUpdateInFlight = true;
  syncBackgroundTaskTimeoutSlider();
  try {
    const result = await requestBackgroundTaskTimeoutSetting(requested);
    backgroundTaskTimeoutMinutes = Number.isFinite(Number(result?.timeoutMinutes))
      ? Number(result.timeoutMinutes)
      : requested;
    showTransientRelayNotice(
      backgroundTaskTimeoutMinutes === 0
        ? t('settings.backgroundTimeout.noLimit', 'Background tasks will run without a time limit.')
        : t('settings.backgroundTimeout.set', 'Background task timeout set to {duration}.', { duration: formatTurnCeilingLabel(backgroundTaskTimeoutMinutes) }),
    );
  } catch (error) {
    alert(error?.message || t('settings.backgroundTimeout.failed', 'Failed to update the background task timeout.'));
  } finally {
    backgroundTaskTimeoutUpdateInFlight = false;
    syncBackgroundTaskTimeoutSlider();
  }
}

function readLocalStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorage(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function closeChatActionsMenu() {
  const menu = document.getElementById('chat-actions-menu');
  const trigger = document.getElementById('chat-actions-menu-btn');
  const backdrop = document.getElementById('chat-actions-menu-backdrop');
  if (menu) menu.hidden = true;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
  if (backdrop && !window.__chatActionsMenuShieldTimer) backdrop.classList.remove('visible');
}

export function syncDefaultSessionWorkspaceRootInput() {
  const input = document.getElementById('default-session-workspace-root-input');
  if (!input) return;
  input.value = normalizeKnownCwdPath(defaultSessionWorkspaceRootPath || '');
  if (defaultSessionWorkspaceRootWarning) {
    input.title = defaultSessionWorkspaceRootWarning;
  } else {
    input.removeAttribute('title');
  }
}

function setOpenAISettingsControlsDisabled(disabled) {
  for (const id of [
    'openai-api-key-input',
    'openai-base-url-input',
    'openai-enabled-toggle',
    'openai-save-btn',
    'openai-remove-btn',
  ]) {
    const element = document.getElementById(id);
    if (element) element.disabled = disabled;
  }
}

export function applyOpenAISettingsState(settings = {}, { resetInputs = false } = {}) {
  ensureOpenAISettingsInputTracking();
  // The daily image cap, when the answer names it (openai-image-cost-ui.js).
  if (typeof document !== 'undefined') {
    applyOpenAIImageSpendSettings(settings || {});
    applyOpenAIAudioCapSettings(settings || {});
  }
  openAISettingsState = {
    configured: settings?.configured === true,
    enabled: settings?.configured === true && settings?.enabled === true,
    baseUrl: String(settings?.baseUrl || openAISettingsState.baseUrl || OPENAI_DEFAULT_BASE_URL).trim() || OPENAI_DEFAULT_BASE_URL,
    // The last real call with the key (openai-key-state.mjs); kept when an answer names none.
    lastCall: settings?.lastCall || (settings?.configured === true ? openAISettingsState.lastCall || null : null),
  };
  const keyInput = document.getElementById('openai-api-key-input');
  const baseUrlInput = document.getElementById('openai-base-url-input');
  const toggle = document.getElementById('openai-enabled-toggle');
  const removeButton = document.getElementById('openai-remove-btn');
  const status = document.getElementById('openai-settings-status');
  if (keyInput && (!openAISettingsInputsDirty || resetInputs)) {
    keyInput.value = '';
    keyInput.placeholder = openAISettingsState.configured ? t('settings.apiKey.savedPlaceholder', 'Saved API key (enter to replace)') : 'sk-...';
  }
  if (baseUrlInput && (!openAISettingsInputsDirty || resetInputs)) {
    baseUrlInput.value = openAISettingsState.baseUrl === OPENAI_DEFAULT_BASE_URL ? '' : openAISettingsState.baseUrl;
    baseUrlInput.placeholder = OPENAI_DEFAULT_BASE_URL;
  }
  if (resetInputs) openAISettingsInputsDirty = false;
  if (toggle) {
    toggle.checked = openAISettingsState.enabled;
    toggle.disabled = openAISettingsUpdateInFlight || !openAISettingsState.configured;
  }
  if (removeButton) {
    removeButton.disabled = openAISettingsUpdateInFlight || !openAISettingsState.configured;
  }
  if (status) {
    status.textContent = openAISettingsState.enabled
      ? t('settings.openai.statusOn', 'OpenAI image and text models are on. Select OpenAI or OpenAI Image in New Chat to use them.')
      : (openAISettingsState.configured
          ? t('settings.openai.statusSaved', 'API key saved but currently disabled. Enable it to allow OpenAI selection in New Chat.')
          : t('settings.notConfigured', 'Not configured.'));
    // Saved is not working: the key's last real call, or "not tested yet".
    const keyLine = openAISettingsState.configured ? openAIKeyStateLine(openAISettingsState.lastCall) : null;
    if (keyLine) status.textContent += ` ${keyLine.text}`;
    status.dataset.state = keyLine?.state === 'failed'
      ? 'error'
      : (openAISettingsState.enabled ? 'active' : (openAISettingsState.configured ? 'saved' : 'unconfigured'));
  }
  window.syncAutoModelAvailability?.();
  return openAISettingsState;
}

export async function refreshOpenAISettingsState() {
  const settings = await loadOpenAISettings();
  if (!settings) return null;
  return applyOpenAISettingsState(settings);
}

// A key saved in the native OpenAI section is this tab's key too.
onOpenAIApiKeySaved(() => { void refreshOpenAISettingsState(); });

let claudeSettingsUpdateInFlight = false;
let claudeSettingsState = {
  configured: false,
  enabled: false,
  models: [],
  backgroundCommandLimitMinutes: DEFAULT_CLAUDE_BACKGROUND_COMMAND_LIMIT_MINUTES,
};
let claudeSettingsInputsDirty = false;

function setClaudeSettingsControlsDisabled(disabled) {
  for (const id of ['claude-enabled-toggle', 'claude-attribution-select', 'claude-background-command-limit-slider', 'claude-save-btn']) {
    const element = document.getElementById(id);
    if (element) element.disabled = disabled;
  }
}

export function applyClaudeSettingsState(settings = {}, { resetInputs = false } = {}) {
  claudeSettingsState = {
    configured: settings?.enabled === true,
    enabled: settings?.enabled === true,
    models: Array.isArray(settings?.models) ? settings.models : claudeSettingsState.models,
    attributionMode: ['oar', 'vanilla', 'off'].includes(settings?.attributionMode) ? settings.attributionMode : (claudeSettingsState.attributionMode || 'oar'),
    attributionExample: String(settings?.attributionExample || claudeSettingsState.attributionExample || '').trim(),
    backgroundCommandLimitMinutes: Number(settings?.backgroundCommandLimitMinutes) > 0
      ? Number(settings.backgroundCommandLimitMinutes)
      : (claudeSettingsState.backgroundCommandLimitMinutes || DEFAULT_CLAUDE_BACKGROUND_COMMAND_LIMIT_MINUTES),
  };
  const toggle = document.getElementById('claude-enabled-toggle');
  const status = document.getElementById('claude-settings-status');
  const attributionSelect = document.getElementById('claude-attribution-select');
  if (attributionSelect && (!claudeSettingsInputsDirty || resetInputs)) attributionSelect.value = claudeSettingsState.attributionMode;
  renderClaudeAttributionExample(attributionSelect?.value || claudeSettingsState.attributionMode);
  const limitSlider = document.getElementById('claude-background-command-limit-slider');
  if (limitSlider instanceof HTMLInputElement) {
    // Bounds come from the relay; the markup's are only the pre-load copy.
    for (const [attribute, field] of [['min', 'backgroundCommandLimitMinMinutes'], ['max', 'backgroundCommandLimitMaxMinutes'], ['step', 'backgroundCommandLimitStepMinutes']]) {
      if (Number(settings?.[field]) > 0) limitSlider[attribute] = String(settings[field]);
    }
    if (!claudeSettingsInputsDirty || resetInputs) limitSlider.value = String(claudeSettingsState.backgroundCommandLimitMinutes);
  }
  renderClaudeBackgroundCommandLimitLabel(limitSlider?.value || claudeSettingsState.backgroundCommandLimitMinutes);
  if (resetInputs) claudeSettingsInputsDirty = false;
  if (toggle) {
    toggle.checked = claudeSettingsState.enabled;
    toggle.disabled = claudeSettingsUpdateInFlight;
  }
  if (status) {
    status.textContent = claudeSettingsState.enabled
      ? t('settings.claude.statusOn', "Claude is enabled. Select Claude in New Chat to use it. Uses the host machine's logged-in Claude credentials.")
      : t('settings.claude.statusOff', 'Not enabled. Enable to allow Claude selection in New Chat (requires a logged-in Claude Code CLI on the relay host).');
    status.dataset.state = claudeSettingsState.enabled ? 'active' : 'unconfigured';
  }
  window.syncAutoModelAvailability?.();
  return claudeSettingsState;
}

export async function refreshClaudeSettingsState() {
  const settings = await loadClaudeSettings();
  if (!settings) return null;
  return applyClaudeSettingsState(settings);
}

async function syncClaudeSettingsInputs() {
  const status = document.getElementById('claude-settings-status');
  if (!status) return;
  const settings = await refreshClaudeSettingsState();
  if (!settings) {
    status.textContent = t('settings.claude.loadFailed', 'Unable to load Claude settings.');
    status.dataset.state = 'error';
  }
}

// What commits will carry for the chosen mode: the example trailer the relay
// rendered for the default model, Claude Code's own line, or nothing.
export function claudeAttributionExampleText(mode, example = '') {
  if (mode === 'vanilla') return t('settings.claude.attributionVanilla', 'Commits keep Claude Code\'s own attribution (Co-Authored-By: Claude … <noreply@anthropic.com>).');
  if (mode === 'off') return t('settings.claude.attributionOff', 'Commits and pull requests carry no attribution line.');
  const trailer = String(example || '').trim();
  return trailer
    ? t('settings.claude.attributionTrailer', 'Commits end with: {trailer}', { trailer })
    : t('settings.claude.attributionDefault', 'Commits end with: Co-authored-by: Open Agent Relay (<model>) <no-reply@oar.sh>');
}

function renderClaudeAttributionExample(mode) {
  const example = document.getElementById('claude-attribution-example');
  if (!example) return;
  example.textContent = claudeAttributionExampleText(mode, claudeSettingsState.attributionExample);
}

function renderClaudeBackgroundCommandLimitLabel(minutes) {
  const label = document.getElementById('claude-background-command-limit-value');
  if (label) label.textContent = formatClaudeBackgroundCommandLimitLabel(minutes);
}

/** Live label feedback while dragging; saved with the other Claude settings. */
export function previewClaudeBackgroundCommandLimit(value) {
  claudeSettingsInputsDirty = true;
  renderClaudeBackgroundCommandLimitLabel(value);
}

window.previewClaudeBackgroundCommandLimit = previewClaudeBackgroundCommandLimit;

window.previewClaudeAttribution = (mode) => {
  claudeSettingsInputsDirty = true;
  renderClaudeAttributionExample(mode);
};

export async function saveClaudeSettings() {
  if (claudeSettingsUpdateInFlight) return;
  const attributionSelect = document.getElementById('claude-attribution-select');
  const attributionMode = ['oar', 'vanilla', 'off'].includes(attributionSelect?.value) ? attributionSelect.value : undefined;
  const limitSlider = document.getElementById('claude-background-command-limit-slider');
  const backgroundCommandLimitMinutes = Number(limitSlider?.value) > 0 ? Number(limitSlider.value) : undefined;
  claudeSettingsUpdateInFlight = true;
  setClaudeSettingsControlsDisabled(true);
  try {
    const result = await updateClaudeSettings({ attributionMode, backgroundCommandLimitMinutes });
    if (!result) throw new Error(t('settings.claude.saveFailed', 'Failed to save Claude settings.'));
    applyClaudeSettingsState(result, { resetInputs: true });
    showTransientRelayNotice(
      result.warning
        ? t('settings.claude.savedWarning', 'Claude settings saved. {warning}', { warning: result.warning })
        : t('settings.claude.saved', 'Claude settings saved.'),
      result.warning ? 8000 : 4000,
    );
  } catch (error) {
    alert(error?.message || t('settings.claude.saveFailed', 'Failed to save Claude settings.'));
  } finally {
    claudeSettingsUpdateInFlight = false;
    setClaudeSettingsControlsDisabled(false);
    applyClaudeSettingsState(claudeSettingsState);
  }
}

export async function toggleClaudeProvider(enabled) {
  if (claudeSettingsUpdateInFlight) return;
  claudeSettingsUpdateInFlight = true;
  setClaudeSettingsControlsDisabled(true);
  try {
    const result = await updateClaudeSettings({ enabled: enabled === true });
    if (!result) throw new Error(t('settings.claude.toggleFailed', 'Failed to update the Claude provider.'));
    applyClaudeSettingsState(result);
    const providerLabel = result.enabled
      ? t('settings.claude.enabled', 'Claude provider enabled.')
      : t('settings.claude.disabled', 'Claude provider disabled.');
    showTransientRelayNotice(
      `${providerLabel}${result.warning ? ` ${result.warning}` : ''}`,
      result.warning ? 8000 : 4500,
    );
  } catch (error) {
    applyClaudeSettingsState(claudeSettingsState);
    alert(error?.message || t('settings.claude.toggleFailed', 'Failed to update the Claude provider.'));
  } finally {
    claudeSettingsUpdateInFlight = false;
    setClaudeSettingsControlsDisabled(false);
    applyClaudeSettingsState(claudeSettingsState);
  }
}

let grokSettingsUpdateInFlight = false;
let grokSettingsState = {
  configured: false,
  enabled: false,
  models: [],
  // Whether an xAI API key is saved (never the key), and which credential a
  // Grok worker uses: 'saved', 'env' (XAI_API_KEY on the relay), 'login'
  // (the host's `grok login`) or null.
  apiKeyConfigured: false,
  credentialSource: null,
};
// Functions: the line is read in the language shown when it renders.
const GROK_CREDENTIAL_SOURCE_TEXT = {
  saved: () => t('settings.grok.sourceSaved', 'In use: the saved xAI API key.'),
  env: () => t('settings.grok.sourceEnv', "In use: XAI_API_KEY in the relay's environment."),
  // The relay cannot see a key a tmux worker's shell has (the tmux server's
  // environment or ~/.profile), so the line says that one comes first.
  login: () => t('settings.grok.sourceLogin', "In use: the host's grok login (under tmux, an XAI_API_KEY in ~/.profile or the tmux server's environment comes first)."),
};

function bindGrokApiKeyButtons() {
  // The xAI key's buttons, bound here once rather than through window globals.
  for (const [id, handler] of [['grok-api-key-save-btn', saveGrokApiKey], ['grok-api-key-remove-btn', removeGrokApiKey]]) {
    const button = document.getElementById(id);
    if (!button || button.dataset.grokKeyBound === '1') continue;
    button.dataset.grokKeyBound = '1';
    button.addEventListener('click', () => { handler(); });
  }
}

function setGrokSettingsControlsDisabled(disabled) {
  for (const id of ['grok-enabled-toggle', 'grok-api-key-input', 'grok-api-key-save-btn', 'grok-api-key-remove-btn']) {
    const element = document.getElementById(id);
    if (element) element.disabled = disabled;
  }
}

export function applyGrokSettingsState(settings = {}) {
  bindGrokApiKeyButtons();
  grokSettingsState = {
    configured: settings?.enabled === true,
    enabled: settings?.enabled === true,
    models: Array.isArray(settings?.models) ? settings.models : grokSettingsState.models,
    apiKeyConfigured: typeof settings?.apiKeyConfigured === 'boolean'
      ? settings.apiKeyConfigured
      : grokSettingsState.apiKeyConfigured,
    credentialSource: settings && Object.prototype.hasOwnProperty.call(settings, 'credentialSource')
      ? (GROK_CREDENTIAL_SOURCE_TEXT[settings.credentialSource] ? settings.credentialSource : null)
      : grokSettingsState.credentialSource,
  };
  const toggle = document.getElementById('grok-enabled-toggle');
  const status = document.getElementById('grok-settings-status');
  const keyInput = document.getElementById('grok-api-key-input');
  const keyStatus = document.getElementById('grok-api-key-status');
  const keyRemove = document.getElementById('grok-api-key-remove-btn');
  if (keyInput) {
    keyInput.placeholder = grokSettingsState.apiKeyConfigured
      ? t('settings.grok.keySavedPlaceholder', 'Key saved — paste a new one to replace it')
      : t('settings.grok.keyPlaceholder', 'xAI API key (xai-…)');
  }
  if (keyRemove) keyRemove.hidden = !grokSettingsState.apiKeyConfigured;
  if (keyStatus) {
    const saved = grokSettingsState.apiKeyConfigured
      ? t('settings.grok.keySaved', 'An xAI API key is saved.')
      : t('settings.grok.noKey', 'No xAI API key saved.');
    const inUse = GROK_CREDENTIAL_SOURCE_TEXT[grokSettingsState.credentialSource]?.()
      || t('settings.grok.noCredential', "No Grok credential found on the relay: save a key, set XAI_API_KEY for the relay, or sign in above (under tmux, a worker also takes an XAI_API_KEY from ~/.profile or the tmux server's environment).");
    keyStatus.textContent = `${saved} ${inUse}`;
    keyStatus.dataset.state = grokSettingsState.credentialSource ? 'active' : 'unconfigured';
  }
  if (toggle) {
    toggle.checked = grokSettingsState.enabled;
    toggle.disabled = grokSettingsUpdateInFlight;
  }
  if (status) {
    status.textContent = grokSettingsState.enabled
      ? t('settings.grok.statusOn', 'Grok is enabled. Select Grok in New Chat to use it.')
      : t('settings.grok.statusOff', 'Not enabled. Enable to allow Grok selection in New Chat (requires an xAI API key, XAI_API_KEY on the relay or the host\'s grok login).');
    status.dataset.state = grokSettingsState.enabled ? 'active' : 'unconfigured';
  }
  window.syncAutoModelAvailability?.();
  return grokSettingsState;
}

export async function refreshGrokSettingsState() {
  const settings = await loadGrokSettings();
  if (!settings) return null;
  return applyGrokSettingsState(settings);
}

async function syncGrokSettingsInputs() {
  const status = document.getElementById('grok-settings-status');
  if (!status) return;
  const settings = await refreshGrokSettingsState();
  if (!settings) {
    status.textContent = t('settings.grok.loadFailed', 'Unable to load Grok settings.');
    status.dataset.state = 'error';
  }
}

export async function saveGrokApiKey() {
  if (grokSettingsUpdateInFlight) return;
  const input = document.getElementById('grok-api-key-input');
  const apiKey = String(input?.value || '').trim();
  if (!apiKey) {
    alert(t('settings.grok.pasteKey', 'Paste an xAI API key first.'));
    return;
  }
  grokSettingsUpdateInFlight = true;
  setGrokSettingsControlsDisabled(true);
  try {
    const result = await updateGrokSettings({ apiKey });
    if (!result) throw new Error(t('settings.grok.saveFailed', 'Failed to save the xAI API key.'));
    if (input) input.value = '';
    applyGrokSettingsState(result);
    showTransientRelayNotice(
      `${t('settings.grok.keySavedNotice', 'xAI API key saved.')}${result.warning ? ` ${result.warning}` : ''}`,
      result.warning ? 8000 : 4500,
    );
  } catch (error) {
    alert(error?.message || t('settings.grok.saveFailed', 'Failed to save the xAI API key.'));
  } finally {
    grokSettingsUpdateInFlight = false;
    setGrokSettingsControlsDisabled(false);
    applyGrokSettingsState(grokSettingsState);
  }
}

export async function removeGrokApiKey() {
  if (grokSettingsUpdateInFlight) return;
  if (!confirm(t('settings.grok.removeConfirm', 'Remove the saved xAI API key? Grok then uses XAI_API_KEY in the relay\'s environment or the host\'s grok login, if there is one. Running Grok chats restart on it with their next message.'))) return;
  grokSettingsUpdateInFlight = true;
  setGrokSettingsControlsDisabled(true);
  try {
    const result = await updateGrokSettings({ remove: true });
    if (!result) throw new Error(t('settings.grok.removeFailed', 'Failed to remove the xAI API key.'));
    applyGrokSettingsState(result);
    showTransientRelayNotice(t('settings.grok.removed', 'xAI API key removed.'), 4500);
  } catch (error) {
    alert(error?.message || t('settings.grok.removeFailed', 'Failed to remove the xAI API key.'));
  } finally {
    grokSettingsUpdateInFlight = false;
    setGrokSettingsControlsDisabled(false);
    applyGrokSettingsState(grokSettingsState);
  }
}

export async function toggleGrokProvider(enabled) {
  if (grokSettingsUpdateInFlight) return;
  grokSettingsUpdateInFlight = true;
  setGrokSettingsControlsDisabled(true);
  try {
    const result = await updateGrokSettings({ enabled: enabled === true });
    if (!result) throw new Error(t('settings.grok.toggleFailed', 'Failed to update the Grok provider.'));
    applyGrokSettingsState(result);
    const providerLabel = result.enabled
      ? t('settings.grok.enabled', 'Grok provider enabled.')
      : t('settings.grok.disabled', 'Grok provider disabled.');
    showTransientRelayNotice(
      `${providerLabel}${result.warning ? ` ${result.warning}` : ''}`,
      result.warning ? 8000 : 4500,
    );
  } catch (error) {
    applyGrokSettingsState(grokSettingsState);
    alert(error?.message || t('settings.grok.toggleFailed', 'Failed to update the Grok provider.'));
  } finally {
    grokSettingsUpdateInFlight = false;
    setGrokSettingsControlsDisabled(false);
    applyGrokSettingsState(grokSettingsState);
  }
}

let cursorSettingsUpdateInFlight = false;
let cursorSettingsState = {
  configured: false,
  enabled: false,
};
let cursorSettingsInputsDirty = false;

function ensureCursorSettingsInputTracking() {
  const input = document.getElementById('cursor-api-key-input');
  if (!input || input.dataset.cursorDirtyTracking === '1') return;
  input.dataset.cursorDirtyTracking = '1';
  input.addEventListener('input', () => {
    cursorSettingsInputsDirty = true;
  });
}

function setCursorSettingsControlsDisabled(disabled) {
  for (const id of [
    'cursor-api-key-input',
    'cursor-enabled-toggle',
    'cursor-save-btn',
    'cursor-remove-btn',
  ]) {
    const element = document.getElementById(id);
    if (element) element.disabled = disabled;
  }
}

export function applyCursorSettingsState(settings = {}, { resetInputs = false } = {}) {
  ensureCursorSettingsInputTracking();
  cursorSettingsState = {
    configured: settings?.configured === true,
    enabled: settings?.configured === true && settings?.enabled === true,
  };
  const keyInput = document.getElementById('cursor-api-key-input');
  const toggle = document.getElementById('cursor-enabled-toggle');
  const removeButton = document.getElementById('cursor-remove-btn');
  const status = document.getElementById('cursor-settings-status');
  if (keyInput && (!cursorSettingsInputsDirty || resetInputs)) {
    keyInput.value = '';
    keyInput.placeholder = cursorSettingsState.configured ? t('settings.apiKey.savedPlaceholder', 'Saved API key (enter to replace)') : t('settings.cursor.keyPlaceholder', 'Cursor API key…');
  }
  if (resetInputs) cursorSettingsInputsDirty = false;
  if (toggle) {
    toggle.checked = cursorSettingsState.enabled;
    toggle.disabled = cursorSettingsUpdateInFlight || !cursorSettingsState.configured;
  }
  if (removeButton) {
    removeButton.disabled = cursorSettingsUpdateInFlight || !cursorSettingsState.configured;
  }
  if (status) {
    status.textContent = cursorSettingsState.enabled
      ? t('settings.cursor.statusOn', 'Cursor is enabled. Select Cursor in New Chat to use it.')
      : (cursorSettingsState.configured
          ? t('settings.cursor.statusSaved', 'API key saved but currently disabled. Enable it to allow Cursor selection in New Chat.')
          : t('settings.notConfigured', 'Not configured.'));
    status.dataset.state = cursorSettingsState.enabled
      ? 'active'
      : (cursorSettingsState.configured ? 'saved' : 'unconfigured');
  }
  window.syncAutoModelAvailability?.();
  return cursorSettingsState;
}

export async function refreshCursorSettingsState() {
  const settings = await loadCursorSettings();
  if (!settings) return null;
  return applyCursorSettingsState(settings);
}

// ── Cursor manual plan allowances ──
// Cursor's SDK reports spend but not the included-pool balance, so these
// user-entered numbers are what the plan-usage card measures spend against.
let cursorAllowanceUpdateInFlight = false;

function setCursorAllowanceControlsDisabled(disabled) {
  for (const id of [
    'cursor-allowance-cursor-models-input',
    'cursor-allowance-other-models-input',
    'cursor-allowance-reset-day-input',
    'cursor-allowance-save-btn',
    'cursor-allowance-reset-btn',
  ]) {
    const element = document.getElementById(id);
    if (element) element.disabled = disabled;
  }
}

export function applyCursorAllowanceState(settings = {}) {
  const cursorModels = document.getElementById('cursor-allowance-cursor-models-input');
  const otherModels = document.getElementById('cursor-allowance-other-models-input');
  const resetDay = document.getElementById('cursor-allowance-reset-day-input');
  const status = document.getElementById('cursor-allowance-status');
  if (cursorModels) {
    cursorModels.value = settings?.cursorModelsUsd === null || settings?.cursorModelsUsd === undefined
      ? ''
      : String(settings.cursorModelsUsd);
  }
  if (otherModels) {
    otherModels.value = settings?.otherModelsUsd === null || settings?.otherModelsUsd === undefined
      ? ''
      : String(settings.otherModelsUsd);
  }
  if (resetDay) resetDay.value = String(settings?.resetDay ?? 1);
  if (status) {
    const configured = settings?.cursorModelsUsd != null || settings?.otherModelsUsd != null;
    status.textContent = configured
      ? t('settings.cursorAllowance.tracking', 'Tracking spend against your allowances; resets on day {day} of each month.', { day: settings?.resetDay ?? 1 })
      : t('settings.cursorAllowance.none', 'No allowance set — the usage card shows Cursor spend without a remaining balance.');
    status.dataset.state = configured ? 'active' : 'unconfigured';
  }
  setCursorAllowanceControlsDisabled(cursorAllowanceUpdateInFlight);
  return settings;
}

export async function refreshCursorAllowanceState() {
  try {
    const settings = await loadCursorAllowanceSettings();
    if (!settings) return null;
    return applyCursorAllowanceState(settings);
  } catch {
    const status = document.getElementById('cursor-allowance-status');
    if (status) {
      status.textContent = t('settings.cursorAllowance.loadFailed', 'Unable to load Cursor allowances.');
      status.dataset.state = 'error';
    }
    return null;
  }
}

/**
 * Read one allowance field.
 *
 * A `type="number"` input reports an empty `value` for text the browser could
 * not parse, so `validity.badInput` is the only way to tell a deliberately
 * cleared field from "12,50" typed in a comma-decimal locale. Without that
 * check the second case silently posts `null` and wipes the allowance.
 *
 * @returns {number|null|undefined} the amount, null to clear, undefined when
 *   the control is absent (leave the stored value alone)
 * @throws {Error} when the field holds something that is not a valid amount
 */
function readAllowanceInput(id, label) {
  const input = document.getElementById(id);
  if (!input) return undefined;
  if (input.validity?.badInput) throw new Error(t('settings.allowance.notANumber', '{label} must be a number, for example 20 or 20.00.', { label }));
  const raw = String(input.value ?? '').trim();
  // An emptied field clears the allowance rather than leaving the old value.
  if (raw === '') return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(t('settings.allowance.notPositive', '{label} must be zero or a positive amount.', { label }));
  return parsed;
}

function readResetDayInput() {
  const input = document.getElementById('cursor-allowance-reset-day-input');
  if (!input) return undefined;
  if (input.validity?.badInput) throw new Error(t('settings.allowance.resetDayWhole', 'Billing reset day must be a whole number between 1 and 31.'));
  const raw = String(input.value ?? '').trim();
  if (raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 31) {
    throw new Error(t('settings.allowance.resetDayRange', 'Billing reset day must be between 1 and 31.'));
  }
  return Math.round(parsed);
}

export async function saveCursorAllowanceSettings({ resetAccounting = false } = {}) {
  if (cursorAllowanceUpdateInFlight) return;
  let payload;
  try {
    const resetDay = readResetDayInput();
    payload = {
      cursorModelsUsd: readAllowanceInput('cursor-allowance-cursor-models-input', t('settings.cursorAllowance.cursorModels', 'Cursor Models allowance')),
      otherModelsUsd: readAllowanceInput('cursor-allowance-other-models-input', t('settings.cursorAllowance.otherModels', 'Other Models allowance')),
      ...(resetDay === undefined ? {} : { resetDay }),
      ...(resetAccounting ? { resetAccounting: true } : {}),
    };
  } catch (error) {
    alert(error?.message || t('settings.cursorAllowance.checkValues', 'Please check the Cursor allowance values.'));
    return;
  }
  cursorAllowanceUpdateInFlight = true;
  setCursorAllowanceControlsDisabled(true);
  try {
    const result = await updateCursorAllowanceSettings(payload);
    cursorAllowanceUpdateInFlight = false;
    applyCursorAllowanceState(result);
    showTransientRelayNotice(resetAccounting
      ? t('settings.cursorAllowance.savedReset', 'Cursor allowances saved and tracked spend reset.')
      : t('settings.cursorAllowance.saved', 'Cursor allowances saved.'));
  } catch (error) {
    cursorAllowanceUpdateInFlight = false;
    setCursorAllowanceControlsDisabled(false);
    alert(error?.message || t('settings.cursorAllowance.failed', 'Failed to update Cursor allowances.'));
  }
}

export async function resetCursorAllowanceAccounting() {
  if (!confirm(t('settings.cursorAllowance.resetConfirm', 'Reset the tracked Cursor spend for the current billing cycle?'))) return;
  await saveCursorAllowanceSettings({ resetAccounting: true });
}

// ── Cursor dashboard session token ──
// Unlocks the live plan-quota bars on the Check Usage card. Only a
// configured/not-configured flag ever comes back from the server.
let cursorDashboardTokenUpdateInFlight = false;

function setCursorDashboardTokenControlsDisabled(disabled) {
  for (const id of [
    'cursor-dashboard-token-input',
    'cursor-dashboard-token-save-btn',
    'cursor-dashboard-token-remove-btn',
  ]) {
    const element = document.getElementById(id);
    if (element) element.disabled = disabled;
  }
}

export function applyCursorDashboardTokenState(settings = {}) {
  const status = document.getElementById('cursor-dashboard-token-status');
  const input = document.getElementById('cursor-dashboard-token-input');
  const configured = settings?.configured === true;
  const source = String(settings?.source || '');
  if (input) input.value = '';
  if (input) {
    input.placeholder = source === 'manual'
      ? t('settings.cursorDashboard.savedPlaceholder', 'Token saved — paste a new one to replace it')
      : t('settings.cursorDashboard.placeholder', 'WorkosCursorSessionToken cookie value');
  }
  if (status) {
    const STATUS_TEXT = {
      ide: t('settings.cursorDashboard.sourceIde', "Using this machine's Cursor IDE login automatically — nothing to configure. Paste a token only to override it."),
      env: t('settings.cursorDashboard.sourceEnv', 'Using the CURSOR_SESSION_TOKEN environment variable on the relay. Paste a token only to override it.'),
    };
    status.textContent = STATUS_TEXT[source]
      || (configured
        ? t('settings.cursorDashboard.saved', 'Dashboard token saved. The usage card shows live plan bars while it stays valid.')
        : t('settings.cursorDashboard.none', 'No Cursor IDE login found on the relay host and no token pasted — the usage card shows local spend estimates only.'));
    status.dataset.state = configured ? 'active' : 'unconfigured';
  }
  setCursorDashboardTokenControlsDisabled(cursorDashboardTokenUpdateInFlight);
  return settings;
}

export async function refreshCursorDashboardTokenState() {
  try {
    const settings = await loadCursorDashboardTokenSettings();
    if (!settings) return null;
    return applyCursorDashboardTokenState(settings);
  } catch {
    const status = document.getElementById('cursor-dashboard-token-status');
    if (status) {
      status.textContent = t('settings.cursorDashboard.loadFailed', 'Unable to load the Cursor dashboard token state.');
      status.dataset.state = 'error';
    }
    return null;
  }
}

export async function saveCursorDashboardToken() {
  if (cursorDashboardTokenUpdateInFlight) return;
  const input = document.getElementById('cursor-dashboard-token-input');
  const sessionToken = String(input?.value || '').trim();
  if (!sessionToken) {
    alert(t('settings.cursorDashboard.pasteFirst', 'Paste the WorkosCursorSessionToken cookie value first.'));
    return;
  }
  cursorDashboardTokenUpdateInFlight = true;
  setCursorDashboardTokenControlsDisabled(true);
  try {
    const result = await updateCursorDashboardTokenSettings({ sessionToken });
    cursorDashboardTokenUpdateInFlight = false;
    applyCursorDashboardTokenState(result);
  } catch (error) {
    cursorDashboardTokenUpdateInFlight = false;
    setCursorDashboardTokenControlsDisabled(false);
    alert(error?.message || t('settings.cursorDashboard.saveFailed', 'Failed to save the Cursor dashboard token.'));
  }
}

export async function removeCursorDashboardToken() {
  if (cursorDashboardTokenUpdateInFlight) return;
  if (!confirm(t('settings.cursorDashboard.removeConfirm', 'Remove the stored Cursor dashboard token?'))) return;
  cursorDashboardTokenUpdateInFlight = true;
  setCursorDashboardTokenControlsDisabled(true);
  try {
    const result = await updateCursorDashboardTokenSettings({ remove: true });
    cursorDashboardTokenUpdateInFlight = false;
    applyCursorDashboardTokenState(result);
  } catch (error) {
    cursorDashboardTokenUpdateInFlight = false;
    setCursorDashboardTokenControlsDisabled(false);
    alert(error?.message || t('settings.cursorDashboard.removeFailed', 'Failed to remove the Cursor dashboard token.'));
  }
}

// ── Grok manual plan allowance ──
// Grok ACP reports per-turn cost/tokens but no remaining plan credits.
let grokAllowanceUpdateInFlight = false;

function setGrokAllowanceControlsDisabled(disabled) {
  for (const id of [
    'grok-allowance-monthly-input',
    'grok-allowance-reset-day-input',
    'grok-allowance-save-btn',
    'grok-allowance-reset-btn',
  ]) {
    const element = document.getElementById(id);
    if (element) element.disabled = disabled;
  }
}

export function applyGrokAllowanceState(settings = {}) {
  const monthly = document.getElementById('grok-allowance-monthly-input');
  const resetDay = document.getElementById('grok-allowance-reset-day-input');
  const status = document.getElementById('grok-allowance-status');
  if (monthly) {
    monthly.value = settings?.monthlyUsd === null || settings?.monthlyUsd === undefined
      ? ''
      : String(settings.monthlyUsd);
  }
  if (resetDay) resetDay.value = String(settings?.resetDay ?? 1);
  if (status) {
    const configured = settings?.monthlyUsd != null;
    status.textContent = configured
      ? t('settings.grokAllowance.tracking', 'Tracking estimated spend against ${amount}/mo; resets on day {day}.', { amount: settings.monthlyUsd, day: settings?.resetDay ?? 1 })
      : t('settings.grokAllowance.none', 'No allowance set — Check Usage shows last-turn Grok cost/tokens without a remaining-budget meter.');
    status.dataset.state = configured ? 'active' : 'unconfigured';
  }
  setGrokAllowanceControlsDisabled(grokAllowanceUpdateInFlight);
  return settings;
}

export async function refreshGrokAllowanceState() {
  try {
    const settings = await loadGrokAllowanceSettings();
    if (!settings) return null;
    return applyGrokAllowanceState(settings);
  } catch {
    const status = document.getElementById('grok-allowance-status');
    if (status) {
      status.textContent = t('settings.grokAllowance.loadFailed', 'Unable to load Grok allowances.');
      status.dataset.state = 'error';
    }
    return null;
  }
}

function readGrokResetDayInput() {
  const input = document.getElementById('grok-allowance-reset-day-input');
  if (!input) return undefined;
  if (input.validity?.badInput) throw new Error(t('settings.allowance.resetDayWhole', 'Billing reset day must be a whole number between 1 and 31.'));
  const raw = String(input.value ?? '').trim();
  if (raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 31) {
    throw new Error(t('settings.allowance.resetDayRange', 'Billing reset day must be between 1 and 31.'));
  }
  return Math.round(parsed);
}

export async function saveGrokAllowanceSettings({ resetAccounting = false } = {}) {
  if (grokAllowanceUpdateInFlight) return;
  let payload;
  try {
    const resetDay = readGrokResetDayInput();
    payload = {
      monthlyUsd: readAllowanceInput('grok-allowance-monthly-input', t('settings.grokAllowance.monthly', 'Grok monthly allowance')),
      ...(resetDay === undefined ? {} : { resetDay }),
      ...(resetAccounting ? { resetAccounting: true } : {}),
    };
  } catch (error) {
    alert(error?.message || t('settings.grokAllowance.checkValues', 'Please check the Grok allowance values.'));
    return;
  }
  grokAllowanceUpdateInFlight = true;
  setGrokAllowanceControlsDisabled(true);
  try {
    const result = await updateGrokAllowanceSettings(payload);
    grokAllowanceUpdateInFlight = false;
    applyGrokAllowanceState(result);
    showTransientRelayNotice(resetAccounting
      ? t('settings.grokAllowance.savedReset', 'Grok allowances saved and tracked spend reset.')
      : t('settings.grokAllowance.saved', 'Grok allowances saved.'));
  } catch (error) {
    grokAllowanceUpdateInFlight = false;
    setGrokAllowanceControlsDisabled(false);
    alert(error?.message || t('settings.grokAllowance.failed', 'Failed to update Grok allowances.'));
  }
}

export async function resetGrokAllowanceAccounting() {
  if (!confirm(t('settings.grokAllowance.resetConfirm', 'Reset the tracked Grok spend for the current billing cycle?'))) return;
  await saveGrokAllowanceSettings({ resetAccounting: true });
}

async function syncCursorSettingsInputs() {
  const keyInput = document.getElementById('cursor-api-key-input');
  const status = document.getElementById('cursor-settings-status');
  if (!keyInput || !status) return;
  const settings = await refreshCursorSettingsState();
  if (!settings) {
    status.textContent = t('settings.cursor.loadFailed', 'Unable to load Cursor settings.');
    status.dataset.state = 'error';
    return;
  }
}

export async function saveCursorSettings() {
  if (cursorSettingsUpdateInFlight) return;
  const keyInput = document.getElementById('cursor-api-key-input');
  const apiKey = String(keyInput?.value || '').trim();
  if (!apiKey && !cursorSettingsState.configured) {
    alert(t('settings.cursor.enterKey', 'Enter a Cursor API key.'));
    return;
  }
  cursorSettingsUpdateInFlight = true;
  setCursorSettingsControlsDisabled(true);
  try {
    const result = await updateCursorSettings({
      apiKey,
      enabled: cursorSettingsState.configured ? cursorSettingsState.enabled : true,
    });
    if (!result) throw new Error(t('settings.cursor.saveFailed', 'Failed to save Cursor settings.'));
    applyCursorSettingsState(result, { resetInputs: true });
    showTransientRelayNotice(
      result.warning
        ? t('settings.cursor.savedWarning', 'Cursor settings saved. {warning}', { warning: result.warning })
        : t('settings.cursor.saved', 'Cursor settings saved.'),
      result.warning ? 8000 : 4000,
    );
  } catch (error) {
    alert(error?.message || t('settings.cursor.saveFailed', 'Failed to save Cursor settings.'));
  } finally {
    cursorSettingsUpdateInFlight = false;
    setCursorSettingsControlsDisabled(false);
    applyCursorSettingsState(cursorSettingsState);
  }
}

export async function toggleCursorProvider(enabled) {
  if (cursorSettingsUpdateInFlight) return;
  if (enabled && !cursorSettingsState.configured) {
    applyCursorSettingsState(cursorSettingsState);
    alert(t('settings.cursor.saveKeyFirst', 'Save a Cursor API key before enabling Cursor.'));
    return;
  }
  cursorSettingsUpdateInFlight = true;
  setCursorSettingsControlsDisabled(true);
  try {
    const result = await updateCursorSettings({ enabled: enabled === true });
    if (!result) throw new Error(t('settings.cursor.toggleFailed', 'Failed to update the Cursor provider.'));
    applyCursorSettingsState(result);
    const providerLabel = result.enabled
      ? t('settings.cursor.keyEnabled', 'Cursor API key enabled.')
      : t('settings.cursor.keyDisabled', 'Cursor API key disabled.');
    showTransientRelayNotice(
      `${providerLabel}${result.warning ? ` ${result.warning}` : ''}`,
      result.warning ? 8000 : 4500,
    );
  } catch (error) {
    applyCursorSettingsState(cursorSettingsState);
    alert(error?.message || t('settings.cursor.toggleFailed', 'Failed to update the Cursor provider.'));
  } finally {
    cursorSettingsUpdateInFlight = false;
    setCursorSettingsControlsDisabled(false);
    applyCursorSettingsState(cursorSettingsState);
  }
}

export async function removeCursorSettings() {
  if (cursorSettingsUpdateInFlight) return;
  if (!cursorSettingsState.configured) return;
  if (!confirm(t('settings.cursor.removeConfirm', 'Remove the saved Cursor API key?'))) return;
  cursorSettingsUpdateInFlight = true;
  setCursorSettingsControlsDisabled(true);
  try {
    const result = await updateCursorSettings({ remove: true });
    if (!result) throw new Error(t('settings.cursor.removeFailed', 'Failed to remove Cursor settings.'));
    applyCursorSettingsState(result, { resetInputs: true });
    showTransientRelayNotice(t('settings.cursor.removed', 'Cursor API key removed.'));
  } catch (error) {
    // A 409 'cursor-key-removal-blocked' rejection carries the active
    // conversation counts inside the server's error message.
    alert(error?.message || t('settings.cursor.removeFailed', 'Failed to remove Cursor settings.'));
  } finally {
    cursorSettingsUpdateInFlight = false;
    setCursorSettingsControlsDisabled(false);
    applyCursorSettingsState(cursorSettingsState);
  }
}

async function syncOpenAISettingsInputs() {
  const keyInput = document.getElementById('openai-api-key-input');
  const status = document.getElementById('openai-settings-status');
  if (!keyInput || !status) return;
  const settings = await refreshOpenAISettingsState();
  if (!settings) {
    status.textContent = t('settings.openai.loadFailed', 'Unable to load OpenAI settings.');
    status.dataset.state = 'error';
    return;
  }
}

export async function saveOpenAISettings() {
  if (openAISettingsUpdateInFlight) return;
  const keyInput = document.getElementById('openai-api-key-input');
  const baseUrlInput = document.getElementById('openai-base-url-input');
  const apiKey = String(keyInput?.value || '').trim();
  const baseUrl = String(baseUrlInput?.value || '').trim() || OPENAI_DEFAULT_BASE_URL;
  if (!apiKey && !openAISettingsState.configured) {
    alert(t('settings.openai.enterKey', 'Enter an OpenAI API key.'));
    return;
  }
  openAISettingsUpdateInFlight = true;
  setOpenAISettingsControlsDisabled(true);
  try {
    const result = await updateOpenAISettings({
      apiKey,
      baseUrl,
      enabled: openAISettingsState.configured ? openAISettingsState.enabled : true,
    });
    if (!result) throw new Error(t('settings.openai.saveFailed', 'Failed to save OpenAI settings.'));
    applyOpenAISettingsState(result, { resetInputs: true });
    // The Claude Code engine and Codex sections use this key: they follow.
    void refreshOpenAIApiSettingsState();
    void refreshOpenAICodexSettingsState();
    showTransientRelayNotice(
      result.warning
        ? t('settings.openai.savedWarning', 'OpenAI settings saved. {warning}', { warning: result.warning })
        : t('settings.openai.saved', 'OpenAI settings saved.'),
      result.warning ? 8000 : 4000,
    );
  } catch (error) {
    alert(error?.message || t('settings.openai.saveFailed', 'Failed to save OpenAI settings.'));
  } finally {
    openAISettingsUpdateInFlight = false;
    setOpenAISettingsControlsDisabled(false);
    applyOpenAISettingsState(openAISettingsState);
  }
}

export async function toggleOpenAIProvider(enabled) {
  if (openAISettingsUpdateInFlight) return;
  if (enabled && !openAISettingsState.configured) {
    applyOpenAISettingsState(openAISettingsState);
    alert(t('settings.openai.saveKeyFirst', 'Save an OpenAI API key before enabling OpenAI.'));
    return;
  }
  openAISettingsUpdateInFlight = true;
  setOpenAISettingsControlsDisabled(true);
  try {
    const result = await updateOpenAISettings({
      baseUrl: openAISettingsState.baseUrl,
      enabled: enabled === true,
    });
    if (!result) throw new Error(t('settings.openai.toggleFailed', 'Failed to update OpenAI provider.'));
    applyOpenAISettingsState(result);
    const providerLabel = result.enabled
      ? t('settings.openai.keyEnabled', 'OpenAI API key enabled.')
      : t('settings.openai.keyDisabled', 'OpenAI API key disabled.');
    showTransientRelayNotice(
      `${providerLabel}${result.warning ? ` ${result.warning}` : ''}`,
      result.warning ? 8000 : 4500,
    );
  } catch (error) {
    applyOpenAISettingsState(openAISettingsState);
    alert(error?.message || t('settings.openai.toggleFailed', 'Failed to update OpenAI provider.'));
  } finally {
    openAISettingsUpdateInFlight = false;
    setOpenAISettingsControlsDisabled(false);
    applyOpenAISettingsState(openAISettingsState);
  }
}

export async function removeOpenAISettings() {
  if (openAISettingsUpdateInFlight) return;
  if (!openAISettingsState.configured) return;
  if (!confirm(t('settings.openai.removeConfirm', 'Remove the saved OpenAI API key?'))) return;
  openAISettingsUpdateInFlight = true;
  setOpenAISettingsControlsDisabled(true);
  try {
    const result = await updateOpenAISettings({ remove: true });
    if (!result) throw new Error(t('settings.openai.removeFailed', 'Failed to remove OpenAI settings.'));
    applyOpenAISettingsState(result, { resetInputs: true });
    // The Claude Code engine and Codex sections use this key: they follow.
    void refreshOpenAIApiSettingsState();
    void refreshOpenAICodexSettingsState();
    showTransientRelayNotice(t('settings.openai.removed', 'OpenAI API key removed.'));
  } catch (error) {
    alert(error?.message || t('settings.openai.removeFailed', 'Failed to remove OpenAI settings.'));
  } finally {
    openAISettingsUpdateInFlight = false;
    setOpenAISettingsControlsDisabled(false);
    applyOpenAISettingsState(openAISettingsState);
  }
}

// Functions: the words are read in the language shown when the status renders.
const WINDOWS_BOOT_CUSTOMISATION_LABELS = Object.freeze({
  action: () => t('settings.windows.part.action', 'what it runs'),
  'working-directory': () => t('settings.windows.part.workingDirectory', 'working folder'),
  'logon-type': () => t('settings.windows.part.logonType', 'logon type'),
  trigger: () => t('settings.windows.part.trigger', 'trigger'),
  'boot-delay': () => t('settings.windows.part.bootDelay', 'boot delay'),
  launcher: () => t('settings.windows.part.launcher', 'launcher edited or from an older OAR'),
  'launcher-missing': () => t('settings.windows.part.launcherMissing', 'launcher missing'),
  user: () => t('settings.windows.part.user', 'account'),
  'run-level': () => t('settings.windows.part.runLevel', 'run level'),
  settings: () => t('settings.windows.part.settings', 'settings'),
  other: () => t('settings.windows.part.other', 'other parts'),
  unreadable: () => t('settings.windows.part.unreadable', 'unreadable'),
});

function windowsAutostartStatusText() {
  const boot = windowsAutostartState?.boot;
  if (boot?.pendingElevation) {
    return t('settings.windows.confirmAdmin', 'Confirm the admin prompt on the PC… (it only appears on the physical desktop)');
  }
  if (boot?.lastError) return boot.lastError;
  if (boot?.readError) return t('settings.windows.readError', 'The boot task could not be read: {error}', { error: boot.readError });
  const [startupEntry] = windowsAutostartState?.signinHandMade || [];
  if (startupEntry) {
    return startupEntry.otherInstall
      ? t('settings.windows.foreignStartupOtherInstall', 'A Startup entry OAR did not make is there: {path} (it starts the OAR install in {install}). OAR leaves it as it is; to replace it, keeping a copy: oar autostart signin --replace.', { path: startupEntry.path, install: startupEntry.otherInstall })
      : t('settings.windows.foreignStartup', 'A Startup entry OAR did not make is there: {path}. OAR leaves it as it is; to replace it, keeping a copy: oar autostart signin --replace.', { path: startupEntry.path });
  }
  if (windowsAutostartState?.mode === 'boot' && windowsAutostartState?.signinEnabled) {
    return t('settings.windows.doubleStart', 'A sign-in Startup entry also exists and can double-start the relay. Re-select "At system startup" to clean it up.');
  }
  // OAR never deletes or writes over an entry it did not make (as `oar autostart`).
  const hint = t('settings.windows.replaceHint', 'OAR leaves it as it is; to replace it, keeping a copy: oar autostart boot --replace');
  if (windowsAutostartState?.mode === 'boot' && boot?.customised) {
    const parts = (boot.customisations || [])
      .map((name) => (Object.hasOwn(WINDOWS_BOOT_CUSTOMISATION_LABELS, name) ? WINDOWS_BOOT_CUSTOMISATION_LABELS[name]() : name))
      .join(', ');
    return boot.handMade?.length
      ? t('settings.windows.handChanged', 'The boot task or its launcher was changed by hand ({parts}). {hint}.', { parts, hint })
      : t('settings.windows.differs', 'The boot task or its launcher differs from what OAR generates ({parts}). Re-selecting "At system startup" regenerates it.', { parts });
  }
  if (windowsAutostartState?.mode === 'boot' && boot?.launcherBackupPath) {
    return t('settings.windows.launcherKept', 'The previous launcher was replaced and kept as {path}.', { path: boot.launcherBackupPath });
  }
  if (boot?.taskStatus === 'foreign') {
    return t('settings.windows.foreignTask', 'A task named "{name}" exists but was not created by OAR. {hint}.', { name: boot.taskName, hint });
  }
  if (boot?.legacyTaskPresent && windowsAutostartState?.mode !== 'boot') {
    return t('settings.windows.legacyTask', 'A pre-rebrand boot task exists. {hint}.', { hint });
  }
  return '';
}

function syncWindowsAutostartSetting() {
  const container = document.getElementById('windows-autostart-setting');
  const supported = serverPlatform === 'win32';
  if (container) container.hidden = !supported;
  const mode = windowsAutostartState?.mode || 'off';
  const pending = !!windowsAutostartState?.boot?.pendingElevation;
  for (const radio of document.querySelectorAll('input[name="windows-autostart-mode"]')) {
    radio.checked = radio.value === mode;
    radio.disabled = !supported || windowsAutostartUpdateInFlight || pending;
  }
  const status = document.getElementById('windows-autostart-status');
  if (status) {
    const text = windowsAutostartStatusText();
    status.hidden = !text;
    status.textContent = text;
  }
  const manual = document.getElementById('windows-autostart-manual');
  const manualCommand = document.getElementById('windows-autostart-manual-command');
  const showManual = !!windowsAutostartState?.boot?.lastError && !!windowsAutostartState?.boot?.manualCommand;
  if (manual) manual.hidden = !showManual;
  if (manualCommand && showManual) manualCommand.textContent = windowsAutostartState.boot.manualCommand;
}

function stopWindowsAutostartPoll() {
  if (windowsAutostartPollTimer) {
    clearTimeout(windowsAutostartPollTimer);
    windowsAutostartPollTimer = null;
  }
}

/**
 * The UAC prompt renders on the PC's own desktop, so a remote browser can
 * only wait: poll until the elevation resolves either way, bounded to the
 * service's own 120s timeout.
 */
function pollWindowsAutostartWhilePending(deadline) {
  stopWindowsAutostartPoll();
  if (!windowsAutostartState?.boot?.pendingElevation || Date.now() > deadline) return;
  windowsAutostartPollTimer = setTimeout(async () => {
    try {
      windowsAutostartState = await loadWindowsAutostartSetting();
    } catch {
      // transient; the next tick retries
    }
    syncWindowsAutostartSetting();
    if (windowsAutostartState?.boot?.pendingElevation) {
      pollWindowsAutostartWhilePending(deadline);
    } else if (!windowsAutostartState?.boot?.lastError) {
      showTransientRelayNotice(
        windowsAutostartState?.mode === 'boot'
          ? t('settings.windows.bootEnabled', 'System-startup autostart enabled.')
          : t('settings.windows.bootRemoved', 'Boot task removed.'),
      );
    }
  }, 2_000);
}

export async function refreshWindowsAutostartSetting() {
  syncWindowsAutostartSetting();
  if (serverPlatform !== 'win32' || windowsAutostartUpdateInFlight) return;
  windowsAutostartUpdateInFlight = true;
  syncWindowsAutostartSetting();
  try {
    const result = await loadWindowsAutostartSetting();
    if (!result?.supported) {
      alert(t('settings.windows.readFailed', 'Failed to read the Windows autostart setting.'));
      return;
    }
    windowsAutostartState = result;
  } catch (error) {
    alert(error?.message
      ? t('settings.windows.readFailedWith', 'Failed to read the Windows autostart setting: {error}', { error: error.message })
      : t('settings.windows.readFailed', 'Failed to read the Windows autostart setting.'));
  } finally {
    windowsAutostartUpdateInFlight = false;
    syncWindowsAutostartSetting();
    if (windowsAutostartState?.boot?.pendingElevation) {
      pollWindowsAutostartWhilePending(Date.now() + 120_000);
    }
  }
}

export async function updateWindowsAutostartMode(mode) {
  if (serverPlatform !== 'win32' || windowsAutostartUpdateInFlight) {
    syncWindowsAutostartSetting();
    return;
  }
  windowsAutostartUpdateInFlight = true;
  syncWindowsAutostartSetting();
  try {
    const result = await updateWindowsAutostartSetting(String(mode));
    if (!result?.supported) {
      alert(t('settings.windows.updateFailed', 'Failed to update the Windows autostart setting.'));
      return;
    }
    windowsAutostartState = result;
    if (result?.boot?.pendingElevation) {
      pollWindowsAutostartWhilePending(Date.now() + 120_000);
    } else if (!result?.boot?.lastError) {
      showTransientRelayNotice(
        result.mode === 'signin' ? t('settings.windows.signinEnabled', 'Sign-in autostart enabled.')
          : result.mode === 'off' ? t('settings.windows.disabled', 'Windows autostart disabled.')
            : t('settings.windows.updated', 'Windows autostart updated.'),
      );
    }
  } catch (error) {
    alert(error?.message
      ? t('settings.windows.updateFailedWith', 'Failed to update the Windows autostart setting: {error}', { error: error.message })
      : t('settings.windows.updateFailed', 'Failed to update the Windows autostart setting.'));
  } finally {
    windowsAutostartUpdateInFlight = false;
    syncWindowsAutostartSetting();
  }
}

function readShowSuspendHostSetting() {
  const stored = String(readLocalStorage(SHOW_SUSPEND_HOST_STORAGE_KEY) || '').trim().toLowerCase();
  if (!stored) return true;
  return stored !== '0' && stored !== 'false';
}

function setShowSuspendHostSetting(show, { persist = true } = {}) {
  const next = !!show;
  if (persist) writeLocalStorage(SHOW_SUSPEND_HOST_STORAGE_KEY, next ? '1' : '0');
  return next;
}

export function isSuspendHostActionVisible() {
  return readShowSuspendHostSetting();
}

export function syncSuspendHostVisibility() {
  const show = isSuspendHostActionVisible();
  const menuBtn = document.getElementById('chat-menu-suspend-host');
  const checkbox = document.getElementById('show-suspend-host-toggle');
  if (menuBtn) {
    menuBtn.hidden = !show;
    menuBtn.disabled = !show;
    menuBtn.tabIndex = show ? 0 : -1;
    menuBtn.setAttribute('aria-hidden', show ? 'false' : 'true');
  }
  if (checkbox instanceof HTMLInputElement) {
    checkbox.checked = show;
  }
}

export function initTheme() {
  const saved = readLocalStorage(THEME_STORAGE_KEY);
  if (saved === 'light') {
    document.documentElement.setAttribute('data-theme', 'light');
  } else {
    document.documentElement.removeAttribute('data-theme');
  }
}

export function updateTheme(theme) {
  if (theme === 'light') {
    document.documentElement.setAttribute('data-theme', 'light');
    writeLocalStorage(THEME_STORAGE_KEY, 'light');
  } else {
    document.documentElement.removeAttribute('data-theme');
    writeLocalStorage(THEME_STORAGE_KEY, 'dark');
  }
  // The installed app's manifest, the tab icons and the toolbar colour follow.
  window.__applyThemeAssets?.(theme === 'light' ? 'light' : 'dark');
  syncInstalledAppUiState();
}

export function updateShowSuspendHostSetting(next) {
  setShowSuspendHostSetting(next, { persist: true });
  syncSuspendHostVisibility();
}

export async function updateDefaultSessionWorkspaceRootSetting(rawValue) {
  if (defaultSessionWorkspaceRootUpdateInFlight) {
    syncDefaultSessionWorkspaceRootInput();
    return;
  }
  const normalizedPath = normalizeKnownCwdPath(rawValue);
  defaultSessionWorkspaceRootUpdateInFlight = true;
  try {
    const result = await updateDefaultSessionWorkspaceRoot(normalizedPath, {
      clear: !normalizedPath,
    });
    if (!result) {
      alert(t('settings.defaultCwd.failed', 'Failed to update the default CWD for new sessions.'));
      syncDefaultSessionWorkspaceRootInput();
      return;
    }
    syncDefaultSessionWorkspaceRootInput();
    if (result.defaultSessionWorkspaceRootWarning) {
      showTransientRelayNotice(String(result.defaultSessionWorkspaceRootWarning), 7000);
    }
    if (normalizedPath) {
      const savedPath = String(result.defaultSessionWorkspaceRootPath || normalizedPath).trim();
      showTransientRelayNotice(t('settings.defaultCwd.saved', 'Default CWD for new sessions saved as {path}.', { path: savedPath }));
    } else {
      showTransientRelayNotice(t('settings.defaultCwd.reset', 'Default CWD reset. New sessions will use relay workspace root.'));
    }
  } catch (error) {
    alert(error?.message || t('settings.defaultCwd.failed', 'Failed to update the default CWD for new sessions.'));
    syncDefaultSessionWorkspaceRootInput();
  } finally {
    defaultSessionWorkspaceRootUpdateInFlight = false;
  }
}

// "Live previews": every preview across every session, not just this
// conversation's. Previews never expire and survive a relay restart, so this
// list is the one place that can close a link left behind in a conversation
// you have moved on from; age and last use show which ones are stale.
export function renderPreviewsSection() {
  const list = document.getElementById('settings-previews-list');
  const empty = document.getElementById('settings-previews-empty');
  if (!list) return;
  const previews = getPreviews();
  renderPreviewRowsInto(list, previews, { withConversation: true, withAge: true });
  if (empty) {
    empty.hidden = previews.length > 0;
    empty.textContent = t('settings.previews.none', 'No previews are published right now.');
  }
}

export async function refreshPreviewsSection() {
  try {
    // The socket keeps the store live, but a modal opened right after a reload
    // may not have seen an event yet.
    const response = await apiFetch('/api/previews');
    setPreviews(response?.previews || []);
  } catch {
    renderPreviewsSection();
  }
}

subscribePreviews(() => {
  const modal = document.getElementById('settings-modal');
  if (!modal?.classList.contains('visible')) return;
  renderPreviewsSection();
});

// `tab` / `providerTab` are optional deep links (e.g. openSettingsModal('providers', 'claude')
// or openSettingsModal('relays')); omitting them restores the last tab the user was on.
export function openSettingsModal(tab, providerTab) {
  closeChatActionsMenu();
  const modal = document.getElementById('settings-modal');
  selectSettingsTab(tab, providerTab);
  const themeSelect = document.getElementById('theme-select');
  if (themeSelect) {
    themeSelect.value = readLocalStorage(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark';
  }
  syncSuspendHostVisibility();
  syncScrollOnSendToggle();
  syncThoughtsExpandedToggle();
  syncLiveActivityCapSlider();
  syncStreamViewToggle();
  syncWindowRetentionSlider();
  syncFontScaleSelect();
  syncPwaAppNameInput();
  syncDefaultSessionWorkspaceRootInput();
  openAISettingsInputsDirty = false;
  ensureOpenAISettingsInputTracking();
  void syncOpenAISettingsInputs();
  void syncOpenAIImageSpendSettings();
  claudeSettingsInputsDirty = false;
  void syncClaudeSettingsInputs();
  void refreshClaudeAuthSection();
  void openClaudeCloudSettingsSection();
  void refreshGrokAuthSection();
  void refreshCopilotSettingsState();
  // Forced: the cached rows can be 30s stale, and a CLI installed from a shell
  // in the meantime should show up the moment the panel opens. Sockets keep it
  // current from here on.
  void refreshCliInstallSections({ force: true });
  // The agent SDK rows: a read of the store's state, nothing spawned.
  void refreshAgentSdkRows();
  bindGrokApiKeyButtons();
  void syncGrokSettingsInputs();
  cursorSettingsInputsDirty = false;
  ensureCursorSettingsInputTracking();
  void syncCursorSettingsInputs();
  void syncDeepSeekSettingsInputs();
  void syncClaudeApiSettingsInputs();
  void refreshGeminiPlanSection();
  void syncOpenAIApiSettingsInputs();
  // Codex's switch follows the key, which may have been saved since the last read.
  void refreshOpenAICodexSettingsState();
  void syncGeminiApiSettingsInputs();
  void syncQwenImageSettingsInputs();
  void refreshCursorAllowanceState();
  void refreshCursorDashboardTokenState();
  void refreshGrokAllowanceState();
  syncWindowsAutostartSetting();
  void refreshWindowsAutostartSetting();
  syncTurnCeilingSlider();
  void refreshTurnCeilingSetting();
  syncBackgroundTaskTimeoutSlider();
  void refreshBackgroundTaskTimeoutSetting();
  syncTaskStallMinutesSlider();
  void refreshTaskStallMinutesSetting();
  syncIdleWorkerStopSlider();
  void refreshIdleWorkerStopSetting();
  syncWorkerStopGraceSlider();
  void refreshWorkerStopGraceSetting();
  syncRestartResumeToggle();
  void refreshRestartResumeSetting();
  syncSubagentRecordRetentionSelect();
  void refreshSubagentRecordRetentionSetting();
  void refreshProjectPlacementSection();
  void refreshPipelineAgentsSection();
  void refreshModelRefreshSettings();
  void refreshRelayRestartMaxWaitSetting();
  void refreshPushSettingsSection();
  syncPreviewMaxLiveSlider();
  void refreshPreviewMaxLiveSetting();
  void refreshPreviewsSection();
  void refreshSharedConversationsSection();
  void refreshRemoteRelaysSection();
  void refreshSecuritySection();
  void refreshSecretsSection();
  void refreshPipelineFolderSection();
  void refreshCliDirectSendSection();
  void refreshBrowserLinkSection();
  void refreshBotsSection();
  void refreshAgentSessionsSection();
  void refreshToolsSettingsSection();
  void refreshUpdateSection();
  const wasOpen = !!modal?.classList.contains('visible');
  modal?.classList.add('visible');
  modal?.setAttribute('aria-hidden', 'false');
  // Laid out now: the selected tabs scroll into view, clear of the fades.
  revealSettingsTabs();
  if (modal && !wasOpen) focusSettingsOnOpen(modal);
}

export function closeSettingsModal() {
  const modal = document.getElementById('settings-modal');
  const wasOpen = !!modal?.classList.contains('visible');
  const focusWasInside = !!modal?.contains(document.activeElement);
  modal?.classList.remove('visible');
  modal?.setAttribute('aria-hidden', 'true');
  // A sign-in link's QR code is up only while Settings → Security is.
  hideSigninQr();
  // So is a browser pairing code, and a bot's start code.
  clearPairingCode();
  clearBotStartCodes();
  // The Google sign-in box stops polling and forgets a half-typed code.
  closeGeminiPlanSection();
  const back = settingsFocusBefore;
  settingsFocusBefore = null;
  // Focus goes back where it was (︙, the gear) when it was in the dialog;
  // elsewhere (Back, an action that moved on) it stays where it is.
  if (wasOpen && focusWasInside && back?.isConnected && !modal?.contains(back)) {
    try { back.focus({ preventScroll: true }); } catch {}
  }
}

// What had the focus when Settings opened, to give it back on close.
let settingsFocusBefore = null;
let settingsEscapeBound = false;

// The dialog takes the focus: its selected tab, so the arrows walk the tabs
// and Escape reaches the dialog from the first key on.
function focusSettingsOnOpen(modal) {
  ensureSettingsEscape();
  let active = document.activeElement;
  // An entry of ︙ closes with its menu: the focus goes back to ︙.
  if (active?.closest?.('#chat-actions-menu')) active = document.getElementById('chat-actions-menu-btn');
  settingsFocusBefore = active && active !== document.body && !modal.contains(active) ? active : null;
  const target = modal.querySelector('[data-settings-tab][aria-selected="true"]')
    || modal.querySelector('[role="dialog"]');
  if (!target) return;
  if (target.getAttribute('role') === 'dialog' && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
  try { target.focus({ preventScroll: true }); } catch {}
}

// True while nothing is drawn over the Settings dialog: a confirmation, the
// explorer or a preview opened from it takes Escape first.
function settingsDialogOnTop(modal) {
  const dialog = modal.querySelector('[role="dialog"]') || modal;
  const rect = dialog.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(rect.height / 2, 24));
  return !top || modal.contains(top);
}

// Escape closes Settings wherever the focus is, and only Settings: window,
// capture phase, so the document's Escape handlers for what lies underneath
// (the ︙ menu, the chips' lists, the composer's panel) never see that key.
function ensureSettingsEscape() {
  if (settingsEscapeBound) return;
  settingsEscapeBound = true;
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    const modal = document.getElementById('settings-modal');
    if (!modal?.classList.contains('visible') || !settingsDialogOnTop(modal)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    closeSettingsModal();
  }, true);
}

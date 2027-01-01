// Settings → Providers → Gemini → API key: Claude Code on Google's Gemini API
// through the relay's local bridge (provider `gemini`). Its own key, kept by
// the relay and never read back: the section only says whether one is saved.
// A new key replaces it; Remove key deletes it and switches the provider off.
//
// Below the switch: the base URL, the models the relay offers (read only,
// from its table or the key's model list), the cost levers, a test of the
// saved key and a model refresh. The controls are bound here (bindControls),
// not by inline handlers.

import { loadGeminiApiSettings, testGeminiApiKey, updateGeminiApiSettings } from './api-client.js';
import { modelRowText, normalizeOpenAIApiSettings, openAIApiModelRows, parseOpenAIApiLevers } from './openai-api-settings-ui.js';
import { updateProviderReadinessInputs } from './provider-readiness.mjs';
import { showTransientRelayNotice } from './store.js';
import { t, tp } from './i18n-core.mjs';

export const GEMINI_API_PROVIDER_TYPE = 'gemini';
// Mirrors shared/model-bridge-providers.mjs (the browser cannot import it).
export const GEMINI_API_BILLING_URL = 'https://aistudio.google.com/usage';
const BOOLEAN_LEVERS = Object.freeze(['explorePlanAgents', 'simpleSystemPrompt', 'relayTool', 'preview']);

let state = normalizeOpenAIApiSettings({});
let loaded = false;
let updateInFlight = false;
let inputsDirty = false;

const CONTROL_IDS = [
  'gemini-api-key-input',
  'gemini-api-base-url-input',
  'gemini-api-enabled-toggle',
  'gemini-api-save-btn',
  'gemini-api-test-btn',
  'gemini-api-refresh-btn',
  'gemini-api-remove-btn',
  'gemini-api-levers-reset-btn',
  'gemini-api-subagent-select',
  'gemini-api-compact-input',
  ...BOOLEAN_LEVERS.map((key) => `gemini-api-lever-${key}`),
];

function element(id) {
  return typeof document === 'undefined' ? null : document.getElementById(id);
}

/** "A key is saved", or what to do without one. */
export function geminiApiKeyNoteText(settings = state) {
  if (!settings?.configured) return t('providers.geminiApi.keyNoteMissing', 'No Gemini API key is saved yet. Create one in Google AI Studio and paste it here.');
  return t('providers.geminiApi.keyNoteSaved', 'A key is saved. Leave the field empty to keep it, or paste a new one to replace it.');
}

/** The section's status line: `{ text, state }`. */
export function geminiApiSettingsStatus(settings = state) {
  if (settings?.enabled) return { text: t('providers.geminiApi.statusOn', 'Gemini API is on: pick "Gemini API" in New Chat.'), state: 'active' };
  if (settings?.configured) return { text: t('providers.geminiApi.statusOff', 'Off. Switch it on to offer it in New Chat.'), state: 'saved' };
  return { text: t('providers.geminiApi.statusUnconfigured', 'Not configured: it needs a Gemini API key.'), state: 'unconfigured' };
}

export function geminiApiSettingsState() {
  return state;
}

function setControlsDisabled(disabled) {
  for (const id of CONTROL_IDS) {
    const control = element(id);
    if (control) control.disabled = disabled;
  }
}

function renderModels() {
  const list = element('gemini-api-models-list');
  if (!list) return;
  list.replaceChildren(...openAIApiModelRows(state).map((row) => {
    const item = document.createElement('li');
    item.textContent = modelRowText(row);
    item.title = row.id;
    return item;
  }));
}

function renderInputs() {
  const { levers } = state;
  const subagent = element('gemini-api-subagent-select');
  if (subagent) subagent.value = levers.subagentModel;
  const helperOption = subagent?.querySelector?.('option[value="helper"]');
  if (helperOption) helperOption.textContent = state.helperModel ? t('providers.geminiApi.helperModelNamed', 'Cheapest model ({model})', { model: state.helperModel }) : t('common.label.cheapestModel', 'Cheapest model');
  const compact = element('gemini-api-compact-input');
  if (compact) compact.value = levers.autoCompactWindow === null ? '' : String(levers.autoCompactWindow);
  for (const key of BOOLEAN_LEVERS) {
    const box = element(`gemini-api-lever-${key}`);
    if (box) box.checked = levers[key] === true;
  }
  const baseUrl = element('gemini-api-base-url-input');
  if (baseUrl) baseUrl.value = state.baseUrl && state.baseUrl !== state.defaultBaseUrl ? state.baseUrl : '';
}

export function applyGeminiApiSettingsState(settings = {}, { resetInputs = false } = {}) {
  state = { ...normalizeOpenAIApiSettings(settings), defaultBaseUrl: String(settings?.defaultBaseUrl || '').trim() };
  loaded = true;
  updateProviderReadinessInputs({ geminiApi: state });
  if (typeof document === 'undefined') return state;
  bindControls();
  const keepInputs = inputsDirty && !resetInputs;
  const note = element('gemini-api-key-note');
  if (note) note.textContent = geminiApiKeyNoteText(state);
  const keyInput = element('gemini-api-key-input');
  // Never filled from the relay.
  if (keyInput && !keepInputs) keyInput.value = '';
  if (!keepInputs) renderInputs();
  if (resetInputs) inputsDirty = false;
  renderModels();
  const toggle = element('gemini-api-enabled-toggle');
  if (toggle) {
    toggle.checked = state.enabled;
    toggle.disabled = updateInFlight || !state.configured;
  }
  for (const id of ['gemini-api-test-btn', 'gemini-api-refresh-btn', 'gemini-api-remove-btn']) {
    const button = element(id);
    if (button) button.disabled = updateInFlight || !state.configured;
  }
  const status = element('gemini-api-settings-status');
  if (status) {
    const { text, state: statusState } = geminiApiSettingsStatus(state);
    status.textContent = text;
    status.dataset.state = statusState;
  }
  return state;
}

/** Reads the settings; a relay without the provider answers null (not offered). */
export async function refreshGeminiApiSettingsState() {
  let settings = null;
  try { settings = await loadGeminiApiSettings(); } catch { settings = null; }
  if (!settings) {
    if (!loaded) updateProviderReadinessInputs({ geminiApi: null });
    return null;
  }
  return applyGeminiApiSettingsState(settings);
}

/** Called when the Settings modal opens. */
export async function syncGeminiApiSettingsInputs() {
  inputsDirty = false;
  bindControls();
  const settings = await refreshGeminiApiSettingsState();
  const status = element('gemini-api-settings-status');
  if (!settings && status) {
    status.textContent = t('providers.geminiApi.loadFailed', 'Unable to load the Gemini API settings.');
    status.dataset.state = 'error';
  }
}

/** A `model_bridge_settings_updated` event: only this provider's. */
export function applyGeminiApiSettingsEvent(payload = {}) {
  if (String(payload?.provider || '').trim().toLowerCase() !== GEMINI_API_PROVIDER_TYPE) return null;
  return payload.settings && typeof payload.settings === 'object' ? applyGeminiApiSettingsState(payload.settings) : null;
}

async function runUpdate(payload, { successText, failureText, resetInputs = false }) {
  if (updateInFlight) return null;
  updateInFlight = true;
  setControlsDisabled(true);
  try {
    const result = await updateGeminiApiSettings(payload);
    if (!result) throw new Error(failureText);
    applyGeminiApiSettingsState(result, { resetInputs });
    const text = typeof successText === 'function' ? successText(result) : successText;
    showTransientRelayNotice(result.warning ? `${text} ${result.warning}` : text, result.warning ? 8000 : 4000);
    return result;
  } catch (error) {
    // A key of the wrong shape is refused with the relay's reason, which
    // never quotes the key.
    alert(error?.message || failureText);
    return null;
  } finally {
    updateInFlight = false;
    setControlsDisabled(false);
    applyGeminiApiSettingsState(state);
  }
}

function readLeverFields() {
  const flags = {};
  for (const key of BOOLEAN_LEVERS) flags[key] = element(`gemini-api-lever-${key}`)?.checked === true;
  return parseOpenAIApiLevers({
    subagentModel: element('gemini-api-subagent-select')?.value,
    compactText: element('gemini-api-compact-input')?.value,
    flags,
  });
}

export async function saveGeminiApiSettings() {
  const apiKey = String(element('gemini-api-key-input')?.value || '').trim();
  if (!apiKey && !state.configured) {
    alert(t('providers.geminiApi.keyRequired', 'Enter a Gemini API key.'));
    return null;
  }
  const parsed = readLeverFields();
  if (!parsed.ok) {
    alert(parsed.error);
    element('gemini-api-compact-input')?.focus?.();
    return null;
  }
  const baseUrl = String(element('gemini-api-base-url-input')?.value || '').trim();
  return runUpdate({
    ...(apiKey ? { apiKey } : {}),
    baseUrl: baseUrl || null,
    levers: parsed.levers,
    enabled: state.configured && !apiKey ? state.enabled : true,
  }, {
    successText: t('providers.geminiApi.saved', 'Gemini API settings saved.'),
    failureText: t('providers.geminiApi.saveFailed', 'Failed to save the Gemini API settings.'),
    resetInputs: true,
  });
}

export async function toggleGeminiApiProvider(enabled) {
  if (enabled && !state.configured) {
    applyGeminiApiSettingsState(state);
    alert(t('providers.geminiApi.keyBeforeOn', 'Save a Gemini API key before switching the Gemini API on.'));
    return null;
  }
  return runUpdate({ enabled: enabled === true }, {
    successText: (result) => (result.enabled ? t('providers.geminiApi.switchedOn', 'Gemini API switched on.') : t('providers.geminiApi.switchedOff', 'Gemini API switched off.')),
    failureText: t('providers.geminiApi.toggleFailed', 'Failed to update the Gemini API provider.'),
  });
}

export async function removeGeminiApiKey() {
  if (!state.configured) return null;
  if (!confirm(t('providers.geminiApi.removeConfirm', 'Remove the saved Gemini API key? Gemini API chats stop until a key is saved again.'))) return null;
  return runUpdate({ remove: true }, {
    successText: t('providers.geminiApi.removed', 'Gemini API key removed.'),
    failureText: t('providers.geminiApi.removeFailed', 'Failed to remove the Gemini API key.'),
    resetInputs: true,
  });
}

export async function resetGeminiApiLevers() {
  return runUpdate({ levers: null }, {
    successText: t('providers.geminiApi.leversReset', 'Cost levers back to their defaults.'),
    failureText: t('providers.geminiApi.leversResetFailed', 'Failed to reset the cost levers.'),
    resetInputs: true,
  });
}

/** Asks Google for the key's models again. */
export async function refreshGeminiApiModels() {
  if (!state.configured) return null;
  return runUpdate({ discover: true }, {
    successText: t('providers.geminiApi.modelsRefreshed', 'Gemini models refreshed.'),
    failureText: t('providers.geminiApi.modelsRefreshFailed', 'Failed to refresh the Gemini models.'),
  });
}

/** Tries the saved key against Google's model list; nothing is saved. */
export async function testGeminiApiSettings() {
  if (updateInFlight || !state.configured) return null;
  const status = element('gemini-api-settings-status');
  updateInFlight = true;
  setControlsDisabled(true);
  try {
    const result = await testGeminiApiKey({});
    const text = result?.ok
      ? tp('providers.geminiApi.testAccepted', { other: 'Google accepted the key ({count} models).' }, { count: Number(result.modelCount) || 0 })
      : t('providers.geminiApi.testRefused', 'Google refused the key: {error}', { error: result?.error || t('providers.geminiApi.testNoAnswer', 'no answer') });
    if (status) {
      status.textContent = text;
      status.dataset.state = result?.ok ? 'active' : 'error';
    }
    return result;
  } catch (error) {
    if (status) {
      status.textContent = error?.message || t('providers.geminiApi.testFailed', 'The key test failed.');
      status.dataset.state = 'error';
    }
    return null;
  } finally {
    updateInFlight = false;
    setControlsDisabled(false);
    // Not applyGeminiApiSettingsState: it would overwrite the test's line.
    for (const id of ['gemini-api-enabled-toggle', 'gemini-api-test-btn', 'gemini-api-refresh-btn', 'gemini-api-remove-btn']) {
      const control = element(id);
      if (control) control.disabled = !state.configured;
    }
  }
}

function bindControls() {
  if (typeof document === 'undefined') return;
  const bind = (id, event, handler) => {
    const control = element(id);
    if (!control || control.dataset.geminiApiBound === '1') return;
    control.dataset.geminiApiBound = '1';
    control.addEventListener(event, handler);
  };
  bind('gemini-api-enabled-toggle', 'change', (event) => { void toggleGeminiApiProvider(event.target.checked); });
  bind('gemini-api-save-btn', 'click', () => { void saveGeminiApiSettings(); });
  bind('gemini-api-test-btn', 'click', () => { void testGeminiApiSettings(); });
  bind('gemini-api-refresh-btn', 'click', () => { void refreshGeminiApiModels(); });
  bind('gemini-api-remove-btn', 'click', () => { void removeGeminiApiKey(); });
  bind('gemini-api-levers-reset-btn', 'click', () => { void resetGeminiApiLevers(); });
  for (const id of ['gemini-api-key-input', 'gemini-api-base-url-input', 'gemini-api-compact-input']) bind(id, 'input', () => { inputsDirty = true; });
  for (const id of ['gemini-api-subagent-select', ...BOOLEAN_LEVERS.map((key) => `gemini-api-lever-${key}`)]) bind(id, 'change', () => { inputsDirty = true; });
}

/** A failure's "Gemini API settings" button: the section, in view. */
export function focusGeminiApiSettingsSection() {
  const section = element('gemini-api-section');
  if (!section) return;
  section.scrollIntoView?.({ block: 'start' });
  (element('gemini-api-key-input') || section).focus?.();
}

/**
 * The transcript's and New Chat's buttons for a Gemini API failure
 * (relay-error-ctas.mjs); the caller has opened the Gemini tab for the
 * settings one. True when the action was this module's.
 */
export function runGeminiApiCta(cta) {
  if (cta === 'open-gemini-api-settings') {
    focusGeminiApiSettingsSection();
    return true;
  }
  if (cta === 'open-gemini-api-billing') {
    window.open(GEMINI_API_BILLING_URL, '_blank', 'noopener');
    return true;
  }
  return false;
}

export function __resetGeminiApiSettingsUiForTests() {
  state = normalizeOpenAIApiSettings({});
  loaded = false;
  updateInFlight = false;
  inputsDirty = false;
}

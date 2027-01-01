// Settings → Providers → OpenAI API, the collapsed "Claude Code engine (beta)"
// group: Claude Code on OpenAI's own Responses API through the relay's local
// bridge (provider `openai-api`). It sits in the OpenAI API tab because it uses
// that tab's key and base URL: the relay keeps one OpenAI key, and saving it in
// either place changes both. So the group shows the masked hint of the saved key
// ("…abcd") and asks for a key only while none is saved; a key is never read back.
//
// In the group: the switch, the models the relay offers (read only, from its
// table) and the cost levers. Outside it, on the tab: the monthly spend cap (for
// OpenAI API chats and Claude Code engine chats together, its own Save), and the
// key's Test and Refresh models buttons. Removing the key is the tab's own
// button: here "off" is only the switch.

import { loadOpenAIApiSettings, testOpenAIApiKey, updateOpenAIApiSettings } from './api-client.js';
import { updateProviderReadinessInputs } from './provider-readiness.mjs';
import { showTransientRelayNotice } from './store.js';
import { t, tp } from './i18n-core.mjs';

export const OPENAI_API_PROVIDER_TYPE = 'openai-api';
// Mirrors shared/model-bridge-providers.mjs (the browser cannot import it).
export const OPENAI_API_BILLING_URL = 'https://platform.openai.com/settings/organization/billing';
export const OPENAI_API_LIMITS_URL = 'https://platform.openai.com/settings/organization/limits';
// Mirrors server/model-bridge/bridge-levers.mjs DEFAULT_BRIDGE_LEVERS; the
// relay's payload (`defaultLevers`) wins when it carries them.
export const OPENAI_API_DEFAULT_LEVERS = Object.freeze({
  subagentModel: 'helper',
  explorePlanAgents: false,
  simpleSystemPrompt: false,
  autoCompactWindow: 250000,
  relayTool: true,
  preview: true,
});
const MIN_COMPACT_WINDOW = 50000;
const MAX_COMPACT_WINDOW = 1000000;
const BOOLEAN_LEVERS = Object.freeze(['explorePlanAgents', 'simpleSystemPrompt', 'relayTool', 'preview']);
// Mirrors MAX_MONTHLY_CAP_USD in model-bridge-settings-service.mjs.
const MAX_MONTHLY_CAP_USD = 1000000;

const EMPTY_STATE = Object.freeze({
  configured: false,
  enabled: false,
  baseUrl: '',
  models: [],
  offeredModels: [],
  modelTable: [],
  defaultModel: '',
  helperModel: '',
  levers: OPENAI_API_DEFAULT_LEVERS,
  defaultLevers: OPENAI_API_DEFAULT_LEVERS,
  monthlyCapUsd: null,
  monthlyCapBroken: false,
});

let state = { ...EMPTY_STATE };
let loaded = false;
let updateInFlight = false;
let inputsDirty = false;
// The cap field was typed in since it was last filled from the relay.
let capEdited = false;
// Told when a key is saved here: the OpenAI tab's own key line above shows it
// too (settings-modal.js registers its refresh).
let keySavedListener = null;

const CONTROL_IDS = [
  'openai-native-key-input',
  'openai-native-enabled-toggle',
  'openai-native-save-btn',
  'openai-native-test-btn',
  'openai-native-refresh-btn',
  'openai-native-levers-reset-btn',
  'openai-native-subagent-select',
  'openai-native-compact-input',
  'openai-native-cap-input',
  'openai-native-cap-save-btn',
  ...BOOLEAN_LEVERS.map((key) => `openai-native-lever-${key}`),
];

function element(id) {
  return typeof document === 'undefined' ? null : document.getElementById(id);
}

const textList = (value) => (Array.isArray(value) ? value.map((entry) => String(entry || '').trim()).filter(Boolean) : []);

function leversFrom(value, defaults) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const levers = { ...defaults };
  if (source.subagentModel === 'helper' || source.subagentModel === 'session') levers.subagentModel = source.subagentModel;
  for (const key of BOOLEAN_LEVERS) if (typeof source[key] === 'boolean') levers[key] = source[key];
  if (source.autoCompactWindow === null) levers.autoCompactWindow = null;
  else if (Number.isInteger(source.autoCompactWindow)) levers.autoCompactWindow = source.autoCompactWindow;
  return levers;
}

/** The relay's payload as the section keeps it. */
export function normalizeOpenAIApiSettings(settings = {}) {
  const configured = settings?.configured === true;
  const defaultLevers = leversFrom(settings?.defaultLevers, OPENAI_API_DEFAULT_LEVERS);
  return {
    configured,
    enabled: configured && settings?.enabled === true,
    baseUrl: String(settings?.baseUrl || settings?.defaultBaseUrl || '').trim(),
    models: textList(settings?.models),
    offeredModels: textList(settings?.offeredModels),
    modelTable: Array.isArray(settings?.modelTable) ? settings.modelTable.filter((row) => row && typeof row.id === 'string') : [],
    defaultModel: String(settings?.defaultModel || '').trim(),
    helperModel: String(settings?.helperModel || '').trim(),
    levers: leversFrom(settings?.levers, defaultLevers),
    defaultLevers,
    monthlyCapUsd: Number.isFinite(settings?.monthlyCapUsd) && settings.monthlyCapUsd > 0 ? settings.monthlyCapUsd : null,
    // A stored cap that does not read: the relay refuses the calls; Save leaves it until the field is typed in.
    monthlyCapBroken: settings?.monthlyCapBroken === true,
  };
}

/**
 * The cap field as the relay takes it: `{ ok: true, monthlyCapUsd }` (null
 * when empty or 0: no cap), else `{ ok: false, error }`.
 */
export function parseOpenAIApiCap(text) {
  const value = String(text ?? '').trim().replace(/^\$/, '').replace(/[\s_,]/g, '');
  if (!value) return { ok: true, monthlyCapUsd: null };
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > MAX_MONTHLY_CAP_USD) {
    return { ok: false, error: t('images.api.capInvalid', 'The monthly spend cap must be an amount in USD from 0 to {max}, or empty for no cap.', { max: MAX_MONTHLY_CAP_USD }) };
  }
  const cents = Math.round(number * 100) / 100;
  return { ok: true, monthlyCapUsd: cents > 0 ? cents : null };
}

/** "Uses the OpenAI key above", or what to do without one. */
export function openAIApiKeyNoteText(settings = state) {
  if (!settings?.configured) return t('images.api.noKey', 'No OpenAI key is saved yet: enter one here or in the OpenAI API key field above (it is the same key).');
  return t('images.api.usesKey', 'Uses the OpenAI key above.');
}

/** The section's status line: `{ text, state }`. */
export function openAIApiSettingsStatus(settings = state) {
  if (settings?.monthlyCapBroken) {
    return { text: t('images.api.capBroken', 'The stored monthly spend cap does not read as an amount, so OAR refuses these chats\' calls to OpenAI. Enter a cap and save, or 0 for no cap.'), state: 'error' };
  }
  if (settings?.enabled) return { text: t('images.api.statusOn', 'Claude Code engine chats are on: pick "OpenAI API (Claude Code engine)" in New Chat.'), state: 'active' };
  if (settings?.configured) return { text: t('images.api.statusOff', 'Off. Switch it on to offer it in New Chat.'), state: 'saved' };
  return { text: t('images.api.statusUnconfigured', 'Not configured: it needs an OpenAI key.'), state: 'unconfigured' };
}

/** The offered models as the section lists them: [{ id, label, notes }]; notes are the words 'default' and 'sub-agents' (modelRowText shows them). */
export function openAIApiModelRows(settings = state) {
  const table = new Map((settings?.modelTable || []).map((row) => [String(row.id).toLowerCase(), row]));
  const ids = settings?.offeredModels?.length ? settings.offeredModels : [...table.keys()];
  return ids.map((id) => {
    const row = table.get(id.toLowerCase());
    const notes = [];
    if (id === settings?.defaultModel) notes.push('default');
    if (id === settings?.helperModel) notes.push('sub-agents');
    return { id, label: String(row?.label || id), notes };
  });
}

/**
 * The lever fields as the relay takes them: `{ ok: true, levers }`, else
 * `{ ok: false, error }`. `compactText` empty is no lowering (null).
 */
export function parseOpenAIApiLevers({ subagentModel, compactText, flags = {} } = {}) {
  const levers = { subagentModel: subagentModel === 'session' ? 'session' : 'helper' };
  for (const key of BOOLEAN_LEVERS) levers[key] = flags[key] === true;
  const text = String(compactText ?? '').trim().replace(/[\s_,]/g, '');
  if (!text) {
    levers.autoCompactWindow = null;
  } else {
    const value = Number(text);
    if (!Number.isInteger(value) || value < MIN_COMPACT_WINDOW || value > MAX_COMPACT_WINDOW) {
      return { ok: false, error: t('images.api.compactInvalid', 'Compact at must be a whole number of tokens from {min} to {max}, or empty.', { min: MIN_COMPACT_WINDOW, max: MAX_COMPACT_WINDOW }) };
    }
    levers.autoCompactWindow = value;
  }
  return { ok: true, levers };
}

export function onOpenAIApiKeySaved(listener) {
  keySavedListener = typeof listener === 'function' ? listener : null;
}

export function openAIApiSettingsState() {
  return state;
}

function ensureInputTracking() {
  const capSave = element('openai-native-cap-save-btn');
  if (capSave && capSave.dataset.bound !== '1') {
    capSave.dataset.bound = '1';
    capSave.addEventListener('click', () => { void saveOpenAIApiCap(); });
  }
  const ids = ['openai-native-key-input', 'openai-native-subagent-select', 'openai-native-compact-input', 'openai-native-cap-input', ...BOOLEAN_LEVERS.map((key) => `openai-native-lever-${key}`)];
  for (const id of ids) {
    const input = element(id);
    if (!input || input.dataset.openaiNativeDirtyTracking === '1') continue;
    input.dataset.openaiNativeDirtyTracking = '1';
    input.addEventListener(input.tagName === 'INPUT' && input.type !== 'checkbox' ? 'input' : 'change', () => {
      inputsDirty = true;
      if (id === 'openai-native-cap-input') capEdited = true;
    });
  }
}

function setControlsDisabled(disabled) {
  for (const id of CONTROL_IDS) {
    const control = element(id);
    if (control) control.disabled = disabled;
  }
}

/** A model row as the list shows it: "gpt-x (default, sub-agents)". */
export function modelRowText(row) {
  const isDefault = row.notes.includes('default');
  const helper = row.notes.includes('sub-agents');
  if (isDefault && helper) return t('images.api.model.rowBoth', '{label} (default, sub-agents)', { label: row.label });
  if (isDefault) return t('images.api.model.rowDefault', '{label} (default)', { label: row.label });
  if (helper) return t('images.api.model.rowHelper', '{label} (sub-agents)', { label: row.label });
  return row.label;
}

function renderModels() {
  const list = element('openai-native-models-list');
  if (!list) return;
  list.replaceChildren(...openAIApiModelRows(state).map((row) => {
    const item = document.createElement('li');
    item.textContent = modelRowText(row);
    item.title = row.id;
    return item;
  }));
}

function renderLevers() {
  const { levers } = state;
  const subagent = element('openai-native-subagent-select');
  if (subagent) subagent.value = levers.subagentModel;
  const helperOption = subagent?.querySelector?.('option[value="helper"]');
  if (helperOption) helperOption.textContent = state.helperModel
    ? t('images.api.cheapestNamed', 'Cheapest model ({model})', { model: state.helperModel })
    : t('common.label.cheapestModel', 'Cheapest model');
  const compact = element('openai-native-compact-input');
  if (compact) compact.value = levers.autoCompactWindow === null ? '' : String(levers.autoCompactWindow);
  for (const key of BOOLEAN_LEVERS) {
    const box = element(`openai-native-lever-${key}`);
    if (box) box.checked = levers[key] === true;
  }
  const cap = element('openai-native-cap-input');
  if (cap) {
    cap.value = state.monthlyCapUsd === null ? '' : String(state.monthlyCapUsd);
    cap.placeholder = state.monthlyCapBroken ? t('images.api.capUnreadable', 'Unreadable: enter a cap') : t('common.choice.noCap', 'No cap');
    capEdited = false;
  }
}

export function applyOpenAIApiSettingsState(settings = {}, { resetInputs = false } = {}) {
  state = normalizeOpenAIApiSettings(settings);
  loaded = true;
  updateProviderReadinessInputs({ openaiApi: state });
  if (typeof document === 'undefined') return state;
  ensureInputTracking();
  const keepInputs = inputsDirty && !resetInputs;
  const note = element('openai-native-key-note');
  if (note) note.textContent = openAIApiKeyNoteText(state);
  const keyInput = element('openai-native-key-input');
  if (keyInput) {
    // Only without a saved key; never filled from the relay.
    keyInput.hidden = state.configured;
    if (!keepInputs || state.configured) keyInput.value = '';
  }
  if (!keepInputs) renderLevers();
  if (resetInputs) inputsDirty = false;
  renderModels();
  const toggle = element('openai-native-enabled-toggle');
  if (toggle) {
    toggle.checked = state.enabled;
    toggle.disabled = updateInFlight || !state.configured;
  }
  for (const id of ['openai-native-test-btn', 'openai-native-refresh-btn', 'openai-native-cap-save-btn']) {
    const button = element(id);
    if (button) button.disabled = updateInFlight || !state.configured;
  }
  const status = element('openai-native-settings-status');
  if (status) {
    const { text, state: statusState } = openAIApiSettingsStatus(state);
    status.textContent = text;
    status.dataset.state = statusState;
  }
  window.syncAutoModelAvailability?.();
  return state;
}

/** Reads the settings; a relay without the provider answers null (not offered). */
export async function refreshOpenAIApiSettingsState() {
  let settings = null;
  try { settings = await loadOpenAIApiSettings(); } catch { settings = null; }
  if (!settings) {
    if (!loaded) updateProviderReadinessInputs({ openaiApi: null });
    return null;
  }
  return applyOpenAIApiSettingsState(settings);
}

/** Called when the Settings modal opens. */
export async function syncOpenAIApiSettingsInputs() {
  inputsDirty = false;
  ensureInputTracking();
  const settings = await refreshOpenAIApiSettingsState();
  const status = element('openai-native-settings-status');
  if (!settings && status) {
    status.textContent = t('images.api.loadFailed', 'Unable to load the Claude Code engine settings.');
    status.dataset.state = 'error';
  }
}

/** A `model_bridge_settings_updated` event: only this provider's. */
export function applyModelBridgeSettingsEvent(payload = {}) {
  if (String(payload?.provider || '').trim().toLowerCase() !== OPENAI_API_PROVIDER_TYPE) return null;
  return payload.settings && typeof payload.settings === 'object' ? applyOpenAIApiSettingsState(payload.settings) : null;
}

async function runUpdate(payload, { successText, failureText, resetInputs = false }) {
  if (updateInFlight) return null;
  updateInFlight = true;
  setControlsDisabled(true);
  try {
    const result = await updateOpenAIApiSettings(payload);
    if (!result) throw new Error(failureText);
    applyOpenAIApiSettingsState(result, { resetInputs });
    const text = typeof successText === 'function' ? successText(result) : successText;
    showTransientRelayNotice(result.warning ? `${text} ${result.warning}` : text, result.warning ? 8000 : 4000);
    // The key is the OpenAI tab's too: its line above says so.
    if (payload.apiKey) {
      try { keySavedListener?.(); } catch {}
    }
    return result;
  } catch (error) {
    // A key of the wrong shape is refused with the relay's reason, which
    // never quotes the key.
    alert(error?.message || failureText);
    return null;
  } finally {
    updateInFlight = false;
    setControlsDisabled(false);
    applyOpenAIApiSettingsState(state);
  }
}

function readLeverFields() {
  const flags = {};
  for (const key of BOOLEAN_LEVERS) flags[key] = element(`openai-native-lever-${key}`)?.checked === true;
  return parseOpenAIApiLevers({
    subagentModel: element('openai-native-subagent-select')?.value,
    compactText: element('openai-native-compact-input')?.value,
    flags,
  });
}

/** The cap field, read; a refusal is alerted and the field focused. */
function readCapField() {
  // A number field with text it cannot read reads as empty: refused, not "no cap".
  const capInput = element('openai-native-cap-input');
  const cap = capInput?.validity?.badInput ? parseOpenAIApiCap('?') : parseOpenAIApiCap(capInput?.value);
  if (!cap.ok) {
    alert(cap.error);
    capInput?.focus?.();
  }
  return cap;
}

export async function saveOpenAIApiSettings() {
  const apiKey = state.configured ? '' : String(element('openai-native-key-input')?.value || '').trim();
  if (!apiKey && !state.configured) {
    alert(t('images.api.enterKey', 'Enter an OpenAI API key.'));
    return null;
  }
  const parsed = readLeverFields();
  if (!parsed.ok) {
    alert(parsed.error);
    element('openai-native-compact-input')?.focus?.();
    return null;
  }
  const cap = readCapField();
  if (!cap.ok) return null;
  // A broken stored cap stays as it is (refusing) until the person types a cap or clears the field.
  const keepBrokenCap = state.monthlyCapBroken && !capEdited;
  return runUpdate({
    ...(apiKey ? { apiKey } : {}),
    levers: parsed.levers,
    ...(keepBrokenCap ? {} : { monthlyCapUsd: cap.monthlyCapUsd }),
    enabled: state.configured ? state.enabled : true,
  }, {
    successText: t('images.api.saved', 'Claude Code engine settings saved.'),
    failureText: t('images.api.saveFailed', 'Failed to save the Claude Code engine settings.'),
    resetInputs: true,
  });
}

/** The tab's "Save cap": only the monthly spend cap (the levers' edits stay). */
export async function saveOpenAIApiCap() {
  if (!state.configured) {
    alert(t('images.api.saveKeyFirst', 'Save an OpenAI API key first.'));
    return null;
  }
  const cap = readCapField();
  if (!cap.ok) return null;
  const result = await runUpdate({ monthlyCapUsd: cap.monthlyCapUsd }, {
    successText: (saved) => (saved.monthlyCapUsd
      ? t('images.api.capSaved', 'Monthly spend cap saved: ${amount}.', { amount: saved.monthlyCapUsd })
      : t('images.api.capRemoved', 'Monthly spend cap removed.')),
    failureText: t('images.api.capSaveFailed', 'Failed to save the monthly spend cap.'),
  });
  const field = element('openai-native-cap-input');
  if (result && field) field.value = state.monthlyCapUsd === null ? '' : String(state.monthlyCapUsd);
  return result;
}

export async function toggleOpenAIApiProvider(enabled) {
  if (enabled && !state.configured) {
    applyOpenAIApiSettingsState(state);
    alert(t('images.api.keyBeforeOn', 'Save an OpenAI API key before switching Claude Code engine chats on.'));
    return null;
  }
  return runUpdate({ enabled: enabled === true }, {
    successText: (result) => (result.enabled
      ? t('images.api.switchedOn', 'Claude Code engine chats switched on.')
      : t('images.api.switchedOff', 'Claude Code engine chats switched off.')),
    failureText: t('images.api.switchFailed', 'Failed to update the Claude Code engine switch.'),
  });
}

export async function resetOpenAIApiLevers() {
  return runUpdate({ levers: null }, {
    successText: t('images.api.leversReset', 'Cost levers back to their defaults.'),
    failureText: t('images.api.leversResetFailed', 'Failed to reset the cost levers.'),
    resetInputs: true,
  });
}

/** Asks OpenAI for the key's models again. */
export async function refreshOpenAIApiModels() {
  if (!state.configured) return null;
  return runUpdate({ discover: true }, {
    successText: t('images.api.modelsRefreshed', 'OpenAI models refreshed.'),
    failureText: t('images.api.modelsRefreshFailed', 'Failed to refresh the OpenAI models.'),
  });
}

/** Tries the saved key against OpenAI's model list; nothing is saved. */
export async function testOpenAIApiSettings() {
  if (updateInFlight || !state.configured) return null;
  // The key's own line at the top of the tab (the Test key button sits there).
  const status = element('openai-key-test-status');
  if (status) status.hidden = false;
  updateInFlight = true;
  setControlsDisabled(true);
  try {
    const result = await testOpenAIApiKey({});
    const text = result?.ok
      ? tp('images.api.keyAccepted', { other: 'OpenAI accepted the key ({count} models).' }, { count: Number(result.modelCount) || 0 })
      : t('images.api.keyRefused', 'OpenAI refused the key: {error}', { error: result?.error || t('images.api.noAnswer', 'no answer') });
    if (status) {
      status.textContent = text;
      status.dataset.state = result?.ok ? 'active' : 'error';
    }
    return result;
  } catch (error) {
    if (status) {
      status.textContent = error?.message || t('images.api.keyTestFailed', 'The key test failed.');
      status.dataset.state = 'error';
    }
    return null;
  } finally {
    updateInFlight = false;
    setControlsDisabled(false);
    // Not applyOpenAIApiSettingsState: it would overwrite the test's line.
    const toggle = element('openai-native-enabled-toggle');
    if (toggle) toggle.disabled = !state.configured;
  }
}

/** A failure's "OpenAI settings" button: the group, opened and in view. */
export function focusOpenAIApiSettingsSection() {
  const section = element('openai-native-section');
  if (!section) return;
  if ('open' in section) section.open = true;
  section.scrollIntoView?.({ block: 'start' });
  (element('openai-native-enabled-toggle') || section).focus?.();
}

/**
 * The transcript's and New Chat's buttons for a native OpenAI failure
 * (relay-error-ctas.mjs); the caller has opened the OpenAI tab for the
 * settings one. True when the action was this module's.
 */
export function runOpenAIApiCta(cta) {
  if (cta === 'open-openai-api-settings') {
    focusOpenAIApiSettingsSection();
    return true;
  }
  const url = { 'open-openai-api-billing': OPENAI_API_BILLING_URL, 'open-openai-api-limits': OPENAI_API_LIMITS_URL }[cta];
  if (url) window.open(url, '_blank', 'noopener');
  return !!url;
}

export function __resetOpenAIApiSettingsUiForTests() {
  state = { ...EMPTY_STATE };
  loaded = false;
  updateInFlight = false;
  inputsDirty = false;
  capEdited = false;
  keySavedListener = null;
}

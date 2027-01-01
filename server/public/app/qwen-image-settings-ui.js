// Settings → Providers → Qwen Image (provider `qwen`): Alibaba Cloud Model
// Studio's image models on the owner's own API key. The key is kept by the
// relay and never read back: the card only says whether one is saved. A new
// key replaces it; Remove key deletes it and switches Qwen Image off.
//
// The card holds the key, the workspace id, the region, the price scope, the
// switch and Test key; below it Qwen's own daily image cap and "allow for
// today" (QWEN-5's keys), built like OpenAI's (openai-image-cost-ui.js) and
// with its wording (openai-image-spend.mjs). The controls are bound here
// (bindControls), not by inline handlers.

import { errorText, loadQwenImageSettings, testQwenImageKey, updateQwenImageSettings } from './api-client.js';
import { showTransientRelayNotice } from './store.js';
import { updateProviderReadinessInputs } from './provider-readiness.mjs';
import {
  formatOpenAIImageUsd,
  imageCapInputText,
  imageSpendOverrideButtons,
  imageSpendSettingsLine,
  normalizeImageSpendState,
  parseImageCapInput,
} from './openai-image-spend.mjs';
import { currentOpenAIImageSpendState, onOpenAIImageSpendChange, refreshOpenAIImageSpendState } from './openai-image-cost-ui.js';
import { t } from './i18n-core.mjs';

export const QWEN_IMAGE_PROVIDER_TYPE = 'qwen';
// Mirrors shared/qwen-image.mjs (the browser cannot import it). The relay
// sends the same sentence and the same region and scope names in English:
// the card shows its own words for the ids it knows, the relay's otherwise.
export const QWEN_FRANKFURT_NOTE = t('settingsPickers.qwen.frankfurtNote', 'Frankfurt runs under the Global scope; it is not an EU-only option.');
const FALLBACK_REGIONS = Object.freeze([
  { id: 'ap-southeast-1', scopes: ['international', 'global'] },
  { id: 'us-east-1', scopes: ['global'] },
  { id: 'cn-beijing', scopes: ['china'] },
  { id: 'cn-hongkong', scopes: ['global'] },
  { id: 'eu-central-1', scopes: ['global'] },
  { id: 'ap-northeast-1', scopes: ['global'] },
]);
const FALLBACK_SCOPES = Object.freeze([{ id: 'international' }, { id: 'global' }, { id: 'china' }]);

function knownRegionLabel(id) {
  switch (id) {
    case 'ap-southeast-1': return t('settingsPickers.qwen.region.singapore', 'Singapore');
    case 'us-east-1': return t('settingsPickers.qwen.region.virginia', 'US (Virginia)');
    case 'cn-beijing': return t('settingsPickers.qwen.region.beijing', 'China (Beijing)');
    case 'cn-hongkong': return t('settingsPickers.qwen.region.hongKong', 'Hong Kong (China)');
    case 'eu-central-1': return t('settingsPickers.qwen.region.frankfurt', 'Germany (Frankfurt)');
    case 'ap-northeast-1': return t('settingsPickers.qwen.region.tokyo', 'Japan (Tokyo)');
    default: return '';
  }
}

function knownScopeLabel(id) {
  switch (id) {
    case 'international': return t('settingsPickers.qwen.scope.international', 'International');
    case 'global': return t('settingsPickers.qwen.scope.global', 'Global');
    case 'china': return t('settingsPickers.qwen.scope.china', 'China Elastic Zone');
    default: return '';
  }
}

const labelled = (entries, knownLabel) => entries.map((entry) => ({ ...entry, label: knownLabel(entry.id) || String(entry.label || entry.id) }));

const CONTROL_IDS = [
  'qwen-image-key-input',
  'qwen-image-workspace-input',
  'qwen-image-region-select',
  'qwen-image-scope-select',
  'qwen-image-enabled-toggle',
  'qwen-image-save-btn',
  'qwen-image-test-btn',
  'qwen-image-remove-btn',
];

/** The relay's answer as the card uses it; never a key. */
export function normalizeQwenImageSettings(raw = {}) {
  const regions = labelled(Array.isArray(raw?.regions) && raw.regions.length ? raw.regions : FALLBACK_REGIONS, knownRegionLabel);
  const scopes = labelled(Array.isArray(raw?.scopes) && raw.scopes.length ? raw.scopes : FALLBACK_SCOPES, knownScopeLabel);
  const region = regions.some((entry) => entry.id === raw?.region) ? raw.region : (raw?.defaultRegion || regions[0].id);
  return {
    configured: raw?.configured === true,
    enabled: raw?.enabled === true,
    ready: raw?.ready === true,
    workspaceId: String(raw?.workspaceId || ''),
    region,
    scope: String(raw?.scope || raw?.defaultScope || 'international'),
    regions,
    scopes,
    frankfurtNote: QWEN_FRANKFURT_NOTE,
    // The cap fields; undefined when the answer names none (an older relay).
    ...(Object.hasOwn(raw || {}, 'imageDailyCapUsd') ? {
      imageDailyCapUsd: raw.imageDailyCapUsd,
      imagesAllowedToday: raw.imagesAllowedToday === true,
      imagesAllowedAt: raw.imagesAllowedAt || null,
    } : {}),
  };
}

let state = normalizeQwenImageSettings({});
let updateInFlight = false;
let inputsDirty = false;
let capInputDirty = false;
let capInFlight = false;
let spendListening = false;

function element(id) {
  return typeof document === 'undefined' ? null : document.getElementById(id);
}

/** "A key is saved", or where to get one. */
export function qwenImageKeyNoteText(settings = state) {
  if (!settings?.configured) return t('settingsPickers.qwen.key.none', 'No Qwen API key is saved yet. Create one in Alibaba Cloud Model Studio, in the same region as the workspace, and paste it here.');
  return t('settingsPickers.qwen.key.saved', 'A key is saved. Leave the field empty to keep it, or paste a new one to replace it.');
}

/** The card's status line: `{ text, state }`. */
export function qwenImageSettingsStatus(settings = state) {
  if (settings?.enabled) return { text: t('settingsPickers.qwen.status.on', 'Qwen Image is on. New Chat offers Qwen Image chats.'), state: 'active' };
  if (settings?.configured && settings?.workspaceId) return { text: t('settingsPickers.qwen.status.off', 'Off. The key and workspace are saved.'), state: 'saved' };
  if (settings?.configured) return { text: t('settingsPickers.qwen.status.needsWorkspace', 'Not ready: it needs the Model Studio workspace id.'), state: 'unconfigured' };
  return { text: t('settingsPickers.qwen.status.notConfigured', 'Not configured: it needs a Qwen API key and the workspace id.'), state: 'unconfigured' };
}

/** The scopes the region offers, as `{ id, label }`. */
export function qwenImageScopeOptions(regionId, settings = state) {
  const region = settings.regions.find((entry) => entry.id === regionId) || settings.regions[0];
  const labels = new Map(settings.scopes.map((scope) => [scope.id, scope.label]));
  return (region?.scopes || []).map((id) => ({ id, label: labels.get(id) || id }));
}

export function qwenImageSettingsState() {
  return state;
}

function setControlsDisabled(disabled) {
  for (const id of CONTROL_IDS) {
    const control = element(id);
    if (control) control.disabled = disabled;
  }
}

function fillOptions(select, options, value) {
  if (!select) return;
  select.replaceChildren(...options.map((option) => {
    const item = document.createElement('option');
    item.value = option.id;
    item.textContent = option.label;
    return item;
  }));
  select.value = options.some((option) => option.id === value) ? value : (options[0]?.id || '');
}

function renderScopes(regionId, scope) {
  fillOptions(element('qwen-image-scope-select'), qwenImageScopeOptions(regionId), scope);
}

function renderInputs() {
  fillOptions(element('qwen-image-region-select'), state.regions.map((region) => ({ id: region.id, label: t('settingsPickers.qwen.regionOption', '{region} ({id})', { region: region.label, id: region.id }) })), state.region);
  renderScopes(state.region, state.scope);
  const workspace = element('qwen-image-workspace-input');
  if (workspace) workspace.value = state.workspaceId;
}

export function applyQwenImageSettingsState(settings = {}, { resetInputs = false } = {}) {
  state = normalizeQwenImageSettings(settings);
  // On with its key and workspace saved: a relay with only Qwen Image is not "setup required".
  updateProviderReadinessInputs({ qwen: state });
  if (typeof document === 'undefined') return state;
  bindControls();
  const keepInputs = inputsDirty && !resetInputs;
  const note = element('qwen-image-key-note');
  if (note) note.textContent = qwenImageKeyNoteText(state);
  const keyInput = element('qwen-image-key-input');
  // Never filled from the relay.
  if (keyInput && !keepInputs) keyInput.value = '';
  if (!keepInputs) renderInputs();
  if (resetInputs) inputsDirty = false;
  const frankfurt = element('qwen-image-frankfurt-note');
  if (frankfurt) frankfurt.textContent = state.frankfurtNote;
  const toggle = element('qwen-image-enabled-toggle');
  if (toggle) {
    toggle.checked = state.enabled;
    toggle.disabled = updateInFlight || !state.configured || !state.workspaceId;
  }
  for (const id of ['qwen-image-test-btn', 'qwen-image-remove-btn']) {
    const button = element(id);
    if (button) button.disabled = updateInFlight || !state.configured;
  }
  const status = element('qwen-image-settings-status');
  if (status) {
    const { text, state: statusState } = qwenImageSettingsStatus(state);
    status.textContent = text;
    status.dataset.state = statusState;
  }
  renderCap();
  return state;
}

// ---- The daily cap -----------------------------------------------------------

/** Today's Qwen spend state: the relay's (GET /api/image-usage `qwen`), else the cap the settings named. */
export function qwenImageSpendForSettings(settings = state, spend = currentOpenAIImageSpendState()?.qwen || null) {
  if (spend) return spend;
  if (!settings || settings.imageDailyCapUsd === undefined) return null;
  return normalizeImageSpendState({
    capUsd: settings.imageDailyCapUsd,
    allowedToday: settings.imagesAllowedToday === true,
    allowedAt: settings.imagesAllowedAt || null,
  });
}

function showCapError(text) {
  const error = element('qwen-image-spend-error');
  const input = element('qwen-image-cap-input');
  const message = String(text || '');
  if (error) {
    error.textContent = message;
    error.hidden = !message;
  }
  if (input) {
    if (message && input.dataset.invalid === '1') input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
}

function renderCap({ forceInput = false } = {}) {
  if (typeof document === 'undefined') return;
  const spend = currentOpenAIImageSpendState()?.qwen || null;
  const line = element('qwen-image-spend-line');
  if (line) {
    line.textContent = spend ? imageSpendSettingsLine(spend) : t('settingsPickers.qwen.spend.unknown', "Today's Qwen image spend is not known yet.");
    line.dataset.state = spend?.reached && !spend?.allowedToday ? 'error' : (spend?.warning ? 'warning' : 'saved');
  }
  const buttons = imageSpendOverrideButtons(qwenImageSpendForSettings(state, spend));
  const allow = element('qwen-image-allow-today-btn');
  if (allow) {
    allow.hidden = !buttons.allow.shown;
    if (buttons.allow.label) allow.textContent = buttons.allow.label;
  }
  const stop = element('qwen-image-stop-allowing-btn');
  if (stop) stop.hidden = !buttons.stop.shown;
  const input = element('qwen-image-cap-input');
  if (input && (forceInput || (!capInputDirty && state.imageDailyCapUsd !== undefined))) {
    input.value = imageCapInputText(state.imageDailyCapUsd);
    input.dataset.invalid = '';
    capInputDirty = false;
  }
}

async function runCapUpdate(patch, successText) {
  if (capInFlight) return null;
  capInFlight = true;
  for (const id of ['qwen-image-cap-input', 'qwen-image-cap-save-btn', 'qwen-image-allow-today-btn', 'qwen-image-stop-allowing-btn']) {
    const control = element(id);
    if (control) control.disabled = true;
  }
  showCapError('');
  try {
    const result = await updateQwenImageSettings(patch);
    if (!result) throw new Error(t('settingsPickers.qwen.cap.failed', 'Could not update the Qwen image cap.'));
    capInputDirty = false;
    applyQwenImageSettingsState(result);
    // The relay sends the new spend state to every owner page; this one reads it too.
    await refreshOpenAIImageSpendState().catch(() => null);
    showTransientRelayNotice(successText, 4000);
    return result;
  } catch (error) {
    showCapError(errorText(error) || t('settingsPickers.qwen.cap.failed', 'Could not update the Qwen image cap.'));
    return null;
  } finally {
    capInFlight = false;
    for (const id of ['qwen-image-cap-input', 'qwen-image-cap-save-btn', 'qwen-image-allow-today-btn', 'qwen-image-stop-allowing-btn']) {
      const control = element(id);
      if (control) control.disabled = false;
    }
    renderCap();
  }
}

export async function saveQwenImageCap() {
  const input = element('qwen-image-cap-input');
  // A number field reads '' for text it cannot parse.
  const parsed = input?.validity?.badInput ? parseImageCapInput('not a number') : parseImageCapInput(input?.value);
  if (!parsed.ok) {
    if (input) input.dataset.invalid = '1';
    showCapError(parsed.error);
    input?.focus?.();
    return null;
  }
  if (input) input.dataset.invalid = '';
  return runCapUpdate(
    { imageDailyCapUsd: parsed.capUsd },
    parsed.capUsd > 0
      ? t('settingsPickers.qwen.cap.saved', 'Daily Qwen image cap saved: {amount}.', { amount: formatOpenAIImageUsd(parsed.capUsd) })
      : t('settingsPickers.qwen.cap.off', 'Daily Qwen image cap off: Qwen image turns are not stopped by spend.'),
  );
}

export async function setQwenImagesAllowedToday(allowed) {
  return runCapUpdate(
    { allowImagesToday: allowed === true },
    allowed === true
      ? t('settingsPickers.qwen.cap.allowedToday', "Qwen image turns are allowed past the cap until the end of the relay's day.")
      : t('settingsPickers.qwen.cap.stopAgain', 'Qwen image turns stop at the cap again.'),
  );
}

/** Reads the settings; a relay without the provider answers null. */
export async function refreshQwenImageSettingsState() {
  let settings = null;
  try { settings = await loadQwenImageSettings(); } catch { settings = null; }
  return settings ? applyQwenImageSettingsState(settings) : null;
}

/** Called when the Settings modal opens. */
export async function syncQwenImageSettingsInputs() {
  inputsDirty = false;
  capInputDirty = false;
  bindControls();
  showCapError('');
  void refreshOpenAIImageSpendState().catch(() => null);
  const settings = await refreshQwenImageSettingsState();
  const status = element('qwen-image-settings-status');
  if (!settings && status) {
    status.textContent = t('settingsPickers.qwen.loadFailed', 'Unable to load the Qwen Image settings.');
    status.dataset.state = 'error';
  }
}

async function runUpdate(payload, { successText, failureText, resetInputs = false }) {
  if (updateInFlight) return null;
  updateInFlight = true;
  setControlsDisabled(true);
  try {
    const result = await updateQwenImageSettings(payload);
    if (!result) throw new Error(failureText);
    applyQwenImageSettingsState(result, { resetInputs });
    showTransientRelayNotice(typeof successText === 'function' ? successText(result) : successText, 4000);
    return result;
  } catch (error) {
    // The relay's reason (an unknown region names the six) never quotes the key.
    alert(errorText(error) || failureText);
    return null;
  } finally {
    updateInFlight = false;
    setControlsDisabled(false);
    applyQwenImageSettingsState(state);
  }
}

export async function saveQwenImageSettings() {
  const apiKey = String(element('qwen-image-key-input')?.value || '').trim();
  if (!apiKey && !state.configured) {
    alert(t('settingsPickers.qwen.key.enter', 'Enter a Qwen API key.'));
    return null;
  }
  const workspaceId = String(element('qwen-image-workspace-input')?.value || '').trim();
  const region = String(element('qwen-image-region-select')?.value || state.region);
  const scope = String(element('qwen-image-scope-select')?.value || state.scope);
  return runUpdate({
    ...(apiKey ? { apiKey } : {}),
    workspaceId: workspaceId || null,
    region,
    scope,
  }, {
    successText: t('settingsPickers.qwen.saved', 'Qwen Image settings saved.'),
    failureText: t('settingsPickers.qwen.saveFailed', 'Failed to save the Qwen Image settings.'),
    resetInputs: true,
  });
}

export async function toggleQwenImageProvider(enabled) {
  if (enabled && (!state.configured || !state.workspaceId)) {
    applyQwenImageSettingsState(state);
    alert(t('settingsPickers.qwen.switch.needsKey', 'Save a Qwen API key and the workspace id before switching Qwen Image on.'));
    return null;
  }
  return runUpdate({ enabled: enabled === true }, {
    successText: (result) => (result.enabled ? t('settingsPickers.qwen.switch.on', 'Qwen Image switched on.') : t('settingsPickers.qwen.switch.off', 'Qwen Image switched off.')),
    failureText: t('settingsPickers.qwen.switch.failed', 'Failed to update Qwen Image.'),
  });
}

export async function removeQwenImageKey() {
  if (!state.configured) return null;
  if (!confirm(t('settingsPickers.qwen.key.removeConfirm', 'Remove the saved Qwen API key? Qwen Image is switched off until a key is saved again.'))) return null;
  return runUpdate({ remove: true }, {
    successText: t('settingsPickers.qwen.key.removed', 'Qwen API key removed.'),
    failureText: t('settingsPickers.qwen.key.removeFailed', 'Failed to remove the Qwen API key.'),
    resetInputs: true,
  });
}

/** The status line a key test answer gives. */
export function qwenImageTestText(result) {
  // The probe's reading is unconfirmed until a first live check.
  if (result?.ok) return t('settingsPickers.qwen.test.ok', 'Model Studio accepted the key for this workspace and region (unconfirmed probe).');
  if (result?.verdict === 'unclear') return t('settingsPickers.qwen.test.unclear', 'The key test was unclear: {reason}', { reason: result?.error || t('settingsPickers.qwen.test.noUsableAnswer', 'no usable answer') });
  return t('settingsPickers.qwen.test.failedWith', 'The key test failed: {reason}', { reason: result?.error || t('settingsPickers.qwen.test.noAnswer', 'no answer') });
}

/** Tries the saved key, workspace and region; nothing is saved and nothing is billed. */
export async function testQwenImageSettings() {
  if (updateInFlight || !state.configured) return null;
  const status = element('qwen-image-settings-status');
  updateInFlight = true;
  setControlsDisabled(true);
  try {
    const result = await testQwenImageKey();
    if (status) {
      status.textContent = qwenImageTestText(result);
      status.dataset.state = result?.ok ? 'active' : 'error';
    }
    return result;
  } catch (error) {
    if (status) {
      status.textContent = errorText(error) || t('settingsPickers.qwen.test.failed', 'The key test failed.');
      status.dataset.state = 'error';
    }
    return null;
  } finally {
    updateInFlight = false;
    setControlsDisabled(false);
    // Not applyQwenImageSettingsState: it would overwrite the test's line.
    const toggle = element('qwen-image-enabled-toggle');
    if (toggle) toggle.disabled = !state.configured || !state.workspaceId;
    for (const id of ['qwen-image-test-btn', 'qwen-image-remove-btn']) {
      const control = element(id);
      if (control) control.disabled = !state.configured;
    }
  }
}

function bindControls() {
  if (typeof document === 'undefined') return;
  const bind = (id, event, handler) => {
    const control = element(id);
    if (!control || control.dataset.qwenImageBound === '1') return;
    control.dataset.qwenImageBound = '1';
    control.addEventListener(event, handler);
  };
  bind('qwen-image-enabled-toggle', 'change', (event) => { void toggleQwenImageProvider(event.target.checked); });
  bind('qwen-image-save-btn', 'click', () => { void saveQwenImageSettings(); });
  bind('qwen-image-test-btn', 'click', () => { void testQwenImageSettings(); });
  bind('qwen-image-remove-btn', 'click', () => { void removeQwenImageKey(); });
  // A new region offers its own scopes; the scope kept when it is one of them.
  bind('qwen-image-region-select', 'change', (event) => {
    inputsDirty = true;
    renderScopes(event.target.value, element('qwen-image-scope-select')?.value);
  });
  bind('qwen-image-scope-select', 'change', () => { inputsDirty = true; });
  for (const id of ['qwen-image-key-input', 'qwen-image-workspace-input']) bind(id, 'input', () => { inputsDirty = true; });
  const capInput = element('qwen-image-cap-input');
  if (capInput && capInput.dataset.qwenImageBound !== '1') {
    capInput.dataset.qwenImageBound = '1';
    capInput.addEventListener('input', () => {
      capInputDirty = true;
      capInput.dataset.invalid = '';
      showCapError('');
    });
    capInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      void saveQwenImageCap();
    });
  }
  bind('qwen-image-cap-save-btn', 'click', () => { void saveQwenImageCap(); });
  bind('qwen-image-allow-today-btn', 'click', () => { void setQwenImagesAllowedToday(true); });
  bind('qwen-image-stop-allowing-btn', 'click', () => { void setQwenImagesAllowedToday(false); });
  // Every new spend state (a booking, the other tab's change) redraws the line.
  if (!spendListening) {
    spendListening = true;
    onOpenAIImageSpendChange(() => renderCap());
  }
}

export function __resetQwenImageSettingsUiForTests() {
  state = normalizeQwenImageSettings({});
  updateInFlight = false;
  inputsDirty = false;
  capInputDirty = false;
  capInFlight = false;
  spendListening = false;
}

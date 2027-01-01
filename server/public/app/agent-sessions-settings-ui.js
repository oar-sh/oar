// Settings → Relays → Agent sessions: the switch that lets agents start and use
// sessions on this relay through the relay_tool, the slider for the
// longest wait of one tool call, the loop guard (its limit, and the
// sessions it is off for, each with Revoke), and the agent rights (each
// right's Ask / Always allow, and the sessions it is allowed for, each with
// Revoke). The decisions live in
// agent-sessions-settings.mjs; this file only moves them into the markup in
// index.html. The switch and the slider use inline handlers that bootstrap.js
// exposes on window; the loop guard's and the rights' controls are bound here.
//
// The section ships hidden. It shows once the relay answered with settings and
// stays hidden on a relay that does not know the route (404).

import { loadAgentSessionsSettings, updateAgentSessionsSettings } from './api-client.js';
import {
  agentRightLevelSavedText,
  agentRightRevokedText,
  agentSessionsSavedText,
  agentSessionsViewModel,
  clampAgentPrompts,
  clampWaitSeconds,
  classifyAgentSessionsLoad,
  formatWaitMinutesLabel,
  normalizeAgentSessionsSettings,
} from './agent-sessions-settings.mjs';
import { t } from './i18n-core.mjs';

// null until the first successful read: "never answered" is not "off".
let settingsState = null;
let unsupported = false;
let loadFailed = false;
let saveInFlight = false;
// Counts the payloads applied, so a read can tell an event landed meanwhile.
let appliedCount = 0;
// What is being saved, drawn over the stored state until the relay answers so
// the switch and the thumb stay where the user put them.
let pendingChange = null;
// A right's level being saved ({ right, level }), drawn over whatever the
// relay last said, a socket event in between included.
let pendingRight = null;
// A value from elsewhere arrived while the slider had focus; drawn on blur.
let sliderRenderDeferred = false;
let sliderBlurBound = false;
let loopGuardBound = false;
let rightsBound = false;

function el(id) {
  return document.getElementById(id);
}

export function getAgentSessionsSettings() {
  return settingsState;
}

function setStatusLine(state, text) {
  const line = el('agent-sessions-status');
  if (!line) return;
  line.textContent = text || '';
  line.hidden = !text;
  if (state) line.dataset.state = state;
  else delete line.dataset.state;
}

function setSliderLabel(text) {
  const label = el('agent-sessions-max-wait-value');
  if (label) label.textContent = text;
  // The value is in seconds; a screen reader hears the minutes.
  el('agent-sessions-max-wait-slider')?.setAttribute('aria-valuetext', text);
}

function bindSliderBlur(slider) {
  if (sliderBlurBound) return;
  sliderBlurBound = true;
  slider.addEventListener('blur', () => {
    if (sliderRenderDeferred) renderAgentSessionsSection({ forceSlider: true });
  });
}

// The loop guard's number saves on change; Revoke is one delegated click.
function bindLoopGuard() {
  if (loopGuardBound) return;
  const input = el('agent-sessions-loop-guard-input');
  const list = el('agent-sessions-loop-guard-off');
  if (!input || !list) return;
  loopGuardBound = true;
  input.addEventListener('change', () => { void saveAgentSessionsAgentPrompts(input.value); });
  list.addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-loop-guard-revoke]');
    if (button) void revokeLoopGuardOff(button.dataset.loopGuardRevoke);
  });
}

// A level saves when its radio is picked; Revoke is one delegated click.
function bindRights() {
  if (rightsBound) return;
  const levels = el('agent-sessions-rights-levels');
  const grants = el('agent-sessions-rights-grants');
  if (!levels || !grants) return;
  rightsBound = true;
  levels.addEventListener('change', (event) => {
    const input = event.target;
    if (input?.dataset?.agentRight && input.checked) void saveAgentRightLevel(input.dataset.agentRight, input.value);
  });
  grants.addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-agent-right-revoke]');
    if (button) void revokeAgentRight(button.dataset.agentRightRevoke, button.dataset.agentRightRevokeRight);
  });
}

/** What the section draws: the stored state with the change being saved over it. */
function shownSettings() {
  if (!settingsState) return settingsState;
  const shown = pendingChange ? { ...settingsState, ...pendingChange } : settingsState;
  const rights = shown.rights;
  if (!pendingRight || !rights?.levels || !Object.hasOwn(rights.levels, pendingRight.right)) return shown;
  return { ...shown, rights: { ...rights, levels: { ...rights.levels, [pendingRight.right]: pendingRight.level } } };
}

function renderRights(view) {
  bindRights();
  const wrap = el('agent-sessions-rights');
  if (wrap) wrap.hidden = view.hidden;
  const levels = el('agent-sessions-rights-levels');
  if (levels) {
    if (levels.dataset.signature !== view.signature) {
      levels.innerHTML = view.levelsHtml;
      levels.dataset.signature = view.signature;
    } else {
      // The same rights: move the controls, keep them (and the focus).
      for (const { right, level } of view.levels) {
        for (const input of levels.querySelectorAll('input[data-agent-right]')) {
          if (input.dataset.agentRight !== right) continue;
          input.checked = input.value === level;
          input.disabled = view.disabled;
        }
      }
    }
  }
  const grants = el('agent-sessions-rights-grants');
  if (grants) {
    grants.innerHTML = view.grantsHtml;
    grants.hidden = view.grantsHidden;
  }
}

/**
 * Idempotent. A value that came from elsewhere (socket, refresh) never moves
 * the thumb under the user's finger: it waits until focus leaves the slider.
 * `forceSlider` is for this page's own saves.
 */
export function renderAgentSessionsSection({ forceSlider = false } = {}) {
  const section = el('agent-sessions-section');
  if (!section) return;
  const view = agentSessionsViewModel({
    settings: shownSettings(),
    unsupported,
    loadFailed,
    saving: saveInFlight,
  });
  section.hidden = view.hidden;

  const toggle = el('agent-sessions-enabled-toggle');
  if (toggle) {
    toggle.checked = view.toggle.checked;
    toggle.disabled = view.toggle.disabled;
  }

  const slider = el('agent-sessions-max-wait-slider');
  if (slider) {
    bindSliderBlur(slider);
    slider.disabled = view.slider.disabled;
    const held = !forceSlider && !view.slider.disabled && document.activeElement === slider;
    sliderRenderDeferred = held;
    if (!held) {
      // Range first: a value outside the old range would be clamped by the input.
      slider.min = String(view.slider.min);
      slider.max = String(view.slider.max);
      slider.step = String(view.slider.step);
      slider.value = String(view.slider.value);
      setSliderLabel(view.slider.label);
    }
  }

  const cap = el('agent-sessions-cap');
  if (cap) {
    cap.textContent = view.capText;
    cap.hidden = !view.capText;
  }

  bindLoopGuard();
  const prompts = el('agent-sessions-loop-guard-input');
  if (prompts) {
    prompts.disabled = view.agentPrompts.disabled;
    prompts.min = String(view.agentPrompts.min);
    prompts.max = String(view.agentPrompts.max);
    prompts.step = String(view.agentPrompts.step);
    // Not under the user's typing.
    if (forceSlider || document.activeElement !== prompts) prompts.value = String(view.agentPrompts.value);
  }
  const promptsLabel = el('agent-sessions-loop-guard-value');
  if (promptsLabel) promptsLabel.textContent = view.agentPrompts.label;
  const offList = el('agent-sessions-loop-guard-off');
  if (offList) {
    offList.innerHTML = view.loopGuardOff.html;
    offList.hidden = view.loopGuardOff.hidden;
  }
  renderRights(view.rights);
}

// Single entry point for every payload (GET, POST answer, socket event).
export function applyAgentSessionsSettingsState(payload, { forceSlider = false } = {}) {
  if (!payload || typeof payload !== 'object') return settingsState;
  settingsState = normalizeAgentSessionsSettings(payload, settingsState);
  appliedCount += 1;
  unsupported = false;
  loadFailed = false;
  renderAgentSessionsSection({ forceSlider });
  return settingsState;
}

/** Called when the settings modal opens, and for a socket event without a body. */
export async function refreshAgentSessionsSection() {
  if (!saveInFlight) setStatusLine('', '');
  renderAgentSessionsSection();
  const result = await loadAgentSessionsSettings();
  const outcome = classifyAgentSessionsLoad(result);
  if (outcome === 'loaded') return applyAgentSessionsSettingsState(result);
  if (outcome === 'unsupported') {
    unsupported = true;
    settingsState = null;
  } else if (!settingsState) {
    // Keep what an earlier read said: one failed refresh is not "gone".
    loadFailed = true;
    setStatusLine('error', t('claude.sessions.loadFailed', 'Could not load the agent session settings from this relay.'));
  }
  renderAgentSessionsSection();
  return settingsState;
}

/**
 * On socket connect: an event sent while this page had no socket (before its
 * first connect, or while it was down) is lost, so a page that has shown the
 * section reads it again. A save running, or an event that lands during the
 * read, is newer than its answer; a failed read keeps what is shown.
 */
export async function resyncAgentSessionsSection() {
  if (!settingsState || saveInFlight) return settingsState;
  const before = appliedCount;
  const result = await loadAgentSessionsSettings();
  if (saveInFlight || appliedCount !== before || classifyAgentSessionsLoad(result) !== 'loaded') return settingsState;
  return applyAgentSessionsSettingsState(result);
}

// `pending`: what is drawn while it saves (the patch itself, or null when it
// is no state, as a rights patch); `savedText()`: the status line after.
async function saveAgentSessionsChange(change, patch, failureText, { pending = patch, savedText = null } = {}) {
  saveInFlight = true;
  pendingChange = pending;
  setStatusLine('saved', t('claude.sessions.saving', 'Saving…'));
  renderAgentSessionsSection({ forceSlider: true });
  let result = null;
  try {
    result = await updateAgentSessionsSettings(patch);
  } finally {
    saveInFlight = false;
    pendingChange = null;
    pendingRight = null;
  }
  if (result?.ok) {
    // The relay's answer is the truth (it may have clamped the wait).
    applyAgentSessionsSettingsState({ ...patch, ...result }, { forceSlider: true });
    setStatusLine('active', savedText ? savedText() : agentSessionsSavedText(change, settingsState));
  } else {
    // Back to what the relay has; the line says why.
    setStatusLine('error', result?.error || failureText);
    renderAgentSessionsSection({ forceSlider: true });
  }
}

export async function toggleAgentSessions(checked) {
  if (saveInFlight || !settingsState) {
    renderAgentSessionsSection();
    return;
  }
  await saveAgentSessionsChange('enabled', { enabled: checked === true }, t('claude.sessions.toggleFailed', 'Failed to update the setting.'));
}

/** Live label feedback while dragging; nothing is saved until change fires. */
export function previewAgentSessionsMaxWait(value) {
  const seconds = clampWaitSeconds(value, settingsState?.limits, settingsState?.maxWaitSeconds);
  setSliderLabel(formatWaitMinutesLabel(seconds));
}

export async function saveAgentSessionsMaxWait(value) {
  if (saveInFlight || !settingsState) {
    renderAgentSessionsSection({ forceSlider: true });
    return;
  }
  const seconds = clampWaitSeconds(value, settingsState.limits, settingsState.maxWaitSeconds);
  if (seconds === settingsState.maxWaitSeconds) {
    renderAgentSessionsSection({ forceSlider: true });
    return;
  }
  await saveAgentSessionsChange('maxWaitSeconds', { maxWaitSeconds: seconds }, t('claude.wait.failed', 'Failed to save the longest wait.'));
}

/** The loop guard's limit: 0 (never ask), or 10–500 in steps of 10. */
export async function saveAgentSessionsAgentPrompts(value) {
  if (saveInFlight || !settingsState) {
    renderAgentSessionsSection({ forceSlider: true });
    return;
  }
  const prompts = clampAgentPrompts(value, settingsState.limits, settingsState.agentPromptsBeforeAsking);
  if (prompts === settingsState.agentPromptsBeforeAsking) {
    renderAgentSessionsSection({ forceSlider: true });
    return;
  }
  await saveAgentSessionsChange('agentPromptsBeforeAsking', { agentPromptsBeforeAsking: prompts }, t('claude.loopGuard.failed', 'Failed to save the loop guard limit.'));
}

/** Revoke an "Allow for this session": the loop guard asks in it again. */
export async function revokeLoopGuardOff(conversationId) {
  const id = String(conversationId || '').trim();
  if (saveInFlight || !settingsState || !id) return;
  await saveAgentSessionsChange('loopGuardOff', { loopGuardOff: { revoke: [id] } }, t('claude.sessions.revokeFailed', 'Failed to revoke it.'));
}

/** A right's level from Settings: 'ask' or 'always'. */
export async function saveAgentRightLevel(right, level) {
  const levels = settingsState?.rights?.levels;
  if (saveInFlight || !levels || !Object.hasOwn(levels, right) || !['ask', 'always'].includes(level)) {
    renderAgentSessionsSection({ forceSlider: true });
    return;
  }
  if (levels[right] === level) {
    renderAgentSessionsSection({ forceSlider: true });
    return;
  }
  pendingRight = { right, level };
  await saveAgentSessionsChange('rights', { rights: { levels: { [right]: level } } }, t('claude.right.failed', 'Failed to save the agent right.'), {
    pending: null,
    savedText: () => agentRightLevelSavedText(right, settingsState?.rights?.levels?.[right] ?? level),
  });
}

/** Revoke an "Allow for this session" of a right: that session asks again. */
export async function revokeAgentRight(conversationId, right) {
  const id = String(conversationId || '').trim();
  const name = String(right || '').trim();
  if (saveInFlight || !settingsState?.rights || !id || !name) return;
  // The list redraws from the relay's answer.
  await saveAgentSessionsChange('rights', { rights: { revoke: [{ conversationId: id, right: name }] } }, t('claude.sessions.revokeFailed', 'Failed to revoke it.'), {
    pending: null,
    savedText: () => agentRightRevokedText(name),
  });
}

/** Test hook. */
export function resetAgentSessionsSettingsForTests() {
  settingsState = null;
  unsupported = false;
  loadFailed = false;
  saveInFlight = false;
  pendingChange = null;
  pendingRight = null;
  sliderRenderDeferred = false;
}

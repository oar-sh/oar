// Settings → Tools: the defaults a new session's tool selection is resolved
// from (GET/POST /api/settings/tools), "Set all sessions to default" and the
// per-provider apply buttons (a dry run first, for the confirm dialog's
// count), and the "Tools for new sessions" line on each provider tab.
//
// The defaults payload is kept here for the 🧠 modal's Tools tab as well: it
// works out a session's "differs from default" from it, and hears when the
// defaults change (another page, the tools_defaults_updated event).

import { IS_SHARED_VIEW, closeSummaryModal, escHtml, openSummaryModal } from './store.js';
import { apiFetchOrThrow } from './api-client.js';
import { getProviderReadiness } from './provider-readiness.mjs';
import { selectSettingsTab } from './settings-tabs.js';
import { t } from './i18n-core.mjs';
import {
  TOOLS_TEXT,
  applyConfirmMessage,
  providerToolsLineText,
  renderToolsSettingsHtml,
  toolsCellWriteValue,
  toolsDefaultFromPayload,
  toolsMatrixProviders,
} from './session-tools-view.mjs';

let payload = null;
let loading = null;
let bound = false;
let deps = { fetchJson: (url, opts) => apiFetchOrThrow(url, opts) };
const listeners = new Set();

function el(id) {
  return typeof document === 'undefined' ? null : document.getElementById(id);
}

function setStatus(text) {
  const line = el('tools-settings-status');
  if (!line) return;
  line.textContent = text || '';
  line.hidden = !text;
}

/** The providers set up on this relay, as the matrix shows them (all while unknown). */
function readyProviders() {
  const readiness = getProviderReadiness();
  if (!readiness?.known) return null;
  const ready = [...(readiness.ready || [])];
  if (readiness.copilot !== 'off') ready.push('github');
  return ready;
}

function renderSection() {
  const root = el('tools-settings-body');
  if (!root) return;
  if (!payload) {
    root.innerHTML = '';
    return;
  }
  root.innerHTML = renderToolsSettingsHtml(payload, toolsMatrixProviders(readyProviders()));
}

function renderProviderLines() {
  if (typeof document === 'undefined') return;
  for (const line of document.querySelectorAll('[data-tools-provider-line]')) {
    const text = payload ? providerToolsLineText(payload, line.dataset.toolsProviderLine) : '';
    const label = line.querySelector('[data-tools-provider-line-text]');
    if (label) label.textContent = text;
    line.hidden = !text;
  }
}

function setPayload(next) {
  if (!next || typeof next !== 'object') return;
  payload = next;
  renderSection();
  renderProviderLines();
  for (const listener of Array.from(listeners)) {
    try { listener(payload); } catch {}
  }
}

/** The defaults as last read (null before the first load). */
export function getToolsDefaults() {
  return payload;
}

/** What a new session of `provider` gets from the defaults now, or null before they are read. */
export function toolsDefaultForProvider(provider) {
  return payload ? toolsDefaultFromPayload(payload, provider) : null;
}

/** Called with the payload whenever the defaults change; answers the unsubscribe. */
export function subscribeToolsDefaults(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Reads the defaults (once at a time); the owner's only, so a shared view never asks. */
export function loadToolsDefaults() {
  if (IS_SHARED_VIEW) return Promise.resolve(null);
  if (loading) return loading;
  loading = Promise.resolve(deps.fetchJson('/api/settings/tools'))
    .then((next) => {
      if (next) setPayload(next);
      return payload;
    })
    .catch(() => {
      if (!payload) setStatus(TOOLS_TEXT.loadFailed);
      return payload;
    })
    .finally(() => { loading = null; });
  return loading;
}

/** The tools_defaults_updated event: another page (or this one) changed the defaults. */
export function applyToolsDefaultsUpdate(next) {
  setPayload(next);
}

async function writeCell(select) {
  const scope = String(select.dataset.toolsScope || '');
  const key = String(select.dataset.toolsKey || '');
  if (!scope || !key) return;
  const value = toolsCellWriteValue(select.value);
  const body = scope === 'global'
    ? { global: { [key]: value } }
    : { providers: { [scope]: { [key]: value } } };
  select.disabled = true;
  try {
    const next = await deps.fetchJson('/api/settings/tools', { method: 'POST', body: JSON.stringify(body) });
    setStatus('');
    if (next) setPayload(next);
  } catch (error) {
    setStatus(`${TOOLS_TEXT.saveFailed} ${error?.message || ''}`.trim());
    renderSection();
  } finally {
    if (select.isConnected) select.disabled = false;
  }
}

function openApplyDialog(text, run) {
  openSummaryModal({
    title: TOOLS_TEXT.applyTitle,
    kind: 'tools-apply',
    bodyHtml: `<p>${escHtml(text)}</p>`
      + '<div class="summary-modal-actions">'
      + `<button id="tools-apply-confirm-btn" class="chat-title-action-btn" type="button">${escHtml(TOOLS_TEXT.applyConfirmButton)}</button>`
      + `<button id="tools-apply-cancel-btn" class="chat-title-action-btn" type="button">${escHtml(t('common.action.cancel', 'Cancel'))}</button>`
      + '</div>',
  });
  el('tools-apply-cancel-btn')?.addEventListener('click', () => closeSummaryModal());
  const confirm = el('tools-apply-confirm-btn');
  confirm?.addEventListener('click', async () => {
    if (confirm.disabled) return;
    confirm.disabled = true;
    try {
      await run();
    } finally {
      closeSummaryModal();
    }
  });
  confirm?.focus?.();
}

/**
 * An apply button: a dry run for the count, then the dialog. With nothing to
 * change it says so instead of asking. `provider` '' is every session.
 */
export async function applyToolsDefaults(provider = '') {
  const scope = provider ? { provider } : {};
  try {
    const dry = await deps.fetchJson('/api/settings/tools/apply-to-sessions', { method: 'POST', body: JSON.stringify({ ...scope, dryRun: true }) });
    if (!dry) return;
    const message = applyConfirmMessage(dry);
    if (!message.ask) {
      setStatus(message.text);
      return;
    }
    openApplyDialog(message.text, async () => {
      try {
        const done = await deps.fetchJson('/api/settings/tools/apply-to-sessions', { method: 'POST', body: JSON.stringify(scope) });
        if (done) setStatus(TOOLS_TEXT.applyDone(Number(done.changed) || 0));
      } catch (error) {
        setStatus(`${TOOLS_TEXT.saveFailed} ${error?.message || ''}`.trim());
      }
    });
  } catch (error) {
    setStatus(`${TOOLS_TEXT.saveFailed} ${error?.message || ''}`.trim());
  }
}

function bindEvents() {
  if (bound || typeof document === 'undefined') return;
  const panel = el('settings-panel-tools');
  const modal = el('settings-modal');
  if (!panel || !modal) return;
  bound = true;
  panel.addEventListener('change', (event) => {
    const select = event.target instanceof Element ? event.target.closest('select[data-tools-scope]') : null;
    if (select) void writeCell(select);
  });
  panel.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-tools-apply]') : null;
    if (button) void applyToolsDefaults(button.dataset.toolsApply || '');
  });
  // The provider tabs' "change in Settings → Tools" links.
  modal.addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('[data-tools-settings-link]') : null;
    if (!link) return;
    event.preventDefault();
    selectSettingsTab('tools');
  });
}

/** Settings opened: bind once, show what is known, read the defaults again. */
export async function refreshToolsSettingsSection() {
  bindEvents();
  if (!payload) setStatus(TOOLS_TEXT.loading);
  renderSection();
  renderProviderLines();
  const next = await loadToolsDefaults();
  if (next) setStatus('');
}

/** Tests only (the panel's listeners stay bound: the page binds them once). */
export function __resetToolsSettingsForTests(overrides = {}) {
  payload = null;
  loading = null;
  listeners.clear();
  deps = { fetchJson: (url, opts) => apiFetchOrThrow(url, opts), ...overrides };
}

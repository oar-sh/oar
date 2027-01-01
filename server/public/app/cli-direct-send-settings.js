// Settings → Security → Direct prompts from host scripts: whether a script
// with the CLI token (`oar agent-token`) may prompt a session with
// POST /api/message itself (docs/security.md). Off by default. The route is
// the person's; agents and paired relays are refused by the relay.

import { IS_SHARED_VIEW } from './store.js';
import { apiFetchOrThrow } from './api-client.js';
import { SETTINGS_TAB_SHOWN_EVENT } from './settings-tabs.js';
import { t } from './i18n-core.mjs';

const ROUTE = '/api/settings/cli-direct-send';

let enabled = false;
let loaded = false;
let saving = false;
let statusText = '';
let controlsBound = false;

function el(id) {
  return document.getElementById(id);
}

export function renderCliDirectSend() {
  const toggle = el('cli-direct-send-toggle');
  if (toggle) {
    toggle.checked = enabled;
    toggle.disabled = !loaded || saving;
  }
  const status = el('cli-direct-send-status');
  if (status) {
    status.textContent = statusText;
    status.hidden = !statusText;
    if (statusText) status.dataset.state = 'error';
    else delete status.dataset.state;
  }
}

async function loadCliDirectSend() {
  try {
    const payload = await apiFetchOrThrow(ROUTE);
    if (!payload) return;
    enabled = payload.enabled === true;
    loaded = true;
    statusText = '';
  } catch (error) {
    // i18n-todo(S0-HOT): the relay's error by code, once api-client.js maps it.
    statusText = t('common.error.settingNotLoaded', 'Could not load the setting: {error}', {
      error: error?.message || t('common.error.unknown', 'unknown error'),
    });
  }
}

/** Saves the switch; answers the stored value, or null when it failed. */
export async function setCliDirectSend(value) {
  if (saving || !loaded) return null;
  // The box shows what was asked for while it saves, and goes back on a failure.
  const before = enabled;
  enabled = value === true;
  saving = true;
  renderCliDirectSend();
  try {
    const payload = await apiFetchOrThrow(ROUTE, { method: 'POST', body: JSON.stringify({ enabled: value === true }) });
    enabled = payload?.enabled === true;
    statusText = '';
    return enabled;
  } catch (error) {
    enabled = before;
    // i18n-todo(S0-HOT): the relay's error by code, once api-client.js maps it.
    statusText = error?.message || t('common.error.settingNotSaved', 'The setting could not be saved.');
    return null;
  } finally {
    saving = false;
    renderCliDirectSend();
  }
}

function bindControls() {
  if (controlsBound) return;
  const toggle = el('cli-direct-send-toggle');
  if (!toggle) return;
  controlsBound = true;
  if (toggle.dataset.bound === 'true') return;
  toggle.dataset.bound = 'true';
  toggle.addEventListener('change', () => { void setCliDirectSend(toggle.checked); });
}

/** Called when Settings opens and when the Security tab comes into view. */
export async function refreshCliDirectSendSection() {
  if (IS_SHARED_VIEW) return;
  bindControls();
  renderCliDirectSend();
  await loadCliDirectSend();
  renderCliDirectSend();
}

/** Test seam: the module's state as a fresh page has it. */
export function resetCliDirectSendSettingsForTest() {
  enabled = false;
  loaded = false;
  saving = false;
  statusText = '';
  controlsBound = false;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab === 'security') void refreshCliDirectSendSection();
  });
}

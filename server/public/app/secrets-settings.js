// Settings → Security → Secrets (plan S4.7): the relay's write-only secret
// store, which an http pipeline segment reads as {{ secret.NAME }}.
//
// The list shows names and times only; no route answers a value, and this
// page never shows one. A value is typed into a password field, sent once
// with PUT, and the field is emptied at once, whether the save worked or not.
// Every route is the person's; agents and paired relays are refused by the
// relay.

import { IS_SHARED_VIEW, showTransientRelayNotice } from './store.js';
import { apiFetchOrThrow } from './api-client.js';
import { SETTINGS_TAB_SHOWN_EVENT } from './settings-tabs.js';
import { formatRelativeTime } from './remote-relays-settings.js';

export const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
export const SECRET_VALUE_MAX = 8192;

let secrets = [];
let loaded = false;
let loadError = '';
const busy = new Set();
let controlsBound = false;

function el(id) {
  return document.getElementById(id);
}

function toText(value) {
  return String(value ?? '').trim();
}

// ─── Pure helpers (unit-tested) ──────────────────────────────────────────────

/** '' when the name and value can be sent, else why not. */
export function secretFormProblem(name, value) {
  const key = toText(name);
  if (!key) return 'Enter a name.';
  if (!SECRET_NAME_PATTERN.test(key)) return 'A name is a capital letter, then up to 63 capital letters, digits or _.';
  const text = String(value ?? '');
  if (!text) return 'Enter a value.';
  if (text.length > SECRET_VALUE_MAX) return `A value is ${SECRET_VALUE_MAX} characters at most.`;
  return '';
}

/** "set 2 h ago · changed 5 min ago · last used 1 min ago" (never a value). */
export function describeSecret(secret, now = Date.now()) {
  const parts = [`set ${formatRelativeTime(secret?.createdAt, now)}`];
  if (secret?.updatedAt && secret.updatedAt !== secret.createdAt) parts.push(`changed ${formatRelativeTime(secret.updatedAt, now)}`);
  parts.push(secret?.lastUsedAt ? `last used ${formatRelativeTime(secret.lastUsedAt, now)}` : 'not used yet');
  return parts.join(' · ');
}

// ─── Rendering ───────────────────────────────────────────────────────────────

function setStatus(id, state, text) {
  const line = el(id);
  if (!line) return;
  line.textContent = text || '';
  line.hidden = !text;
  if (state) line.dataset.state = state;
  else delete line.dataset.state;
}

function buildRow(secret, now) {
  const name = toText(secret.name);
  const row = document.createElement('div');
  row.className = 'push-device-row settings-row security-session-row secret-row';
  row.dataset.secretName = name;
  const info = document.createElement('div');
  info.className = 'security-session-info';
  const title = document.createElement('div');
  title.className = 'security-session-name';
  title.textContent = name;
  const line = document.createElement('div');
  line.className = 'settings-help security-session-meta';
  line.textContent = describeSecret(secret, now);
  info.append(title, line);
  const key = `delete:${name}`;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'summary-btn secret-delete-btn';
  button.textContent = busy.has(key) ? 'Deleting…' : 'Delete';
  button.disabled = busy.has(key);
  button.addEventListener('click', (event) => {
    event.preventDefault();
    void deleteSecret(name);
  });
  row.append(info, button);
  return row;
}

export function renderSecrets(now = Date.now()) {
  const list = el('secrets-list');
  if (list) {
    list.textContent = '';
    for (const secret of secrets) list.append(buildRow(secret, now));
  }
  if (loadError) setStatus('secrets-status', 'error', loadError);
  else if (!loaded) setStatus('secrets-status', '', 'Loading the secrets…');
  else if (!secrets.length) setStatus('secrets-status', '', 'No secret is set.');
  else setStatus('secrets-status', '', '');
  const save = el('secrets-save-btn');
  if (save) {
    save.disabled = busy.has('save');
    save.textContent = busy.has('save') ? 'Saving…' : 'Save';
  }
}

// ─── Actions ─────────────────────────────────────────────────────────────────

async function loadSecrets() {
  try {
    const payload = await apiFetchOrThrow('/api/settings/secrets');
    if (!payload) return;
    secrets = (Array.isArray(payload.secrets) ? payload.secrets : [])
      .filter((secret) => secret && toText(secret.name))
      .map(({ name, createdAt, updatedAt, lastUsedAt }) => ({ name: toText(name), createdAt, updatedAt, lastUsedAt }));
    loaded = true;
    loadError = '';
  } catch (error) {
    loadError = `Could not load the secrets: ${error?.message || 'unknown error'}`;
  }
}

/** Sets or replaces one secret; the value field is emptied either way. */
export async function saveSecret(name, value) {
  const valueInput = el('secrets-value-input');
  if (valueInput) valueInput.value = '';
  const key = toText(name);
  const problem = secretFormProblem(key, value);
  if (problem) {
    setStatus('secrets-form-status', 'error', problem);
    return false;
  }
  if (busy.has('save')) return false;
  busy.add('save');
  renderSecrets();
  try {
    const payload = await apiFetchOrThrow(`/api/settings/secrets/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ value: String(value) }),
    });
    const nameInput = el('secrets-name-input');
    if (nameInput) nameInput.value = '';
    setStatus('secrets-form-status', '', payload?.created === false ? `${key} was replaced.` : `${key} was set.`);
    await loadSecrets();
    return true;
  } catch (error) {
    setStatus('secrets-form-status', 'error', error?.message || 'The secret could not be saved.');
    return false;
  } finally {
    busy.delete('save');
    renderSecrets();
  }
}

export async function deleteSecret(name) {
  const key = toText(name);
  const busyKey = `delete:${key}`;
  if (!key || busy.has(busyKey)) return false;
  busy.add(busyKey);
  renderSecrets();
  try {
    await apiFetchOrThrow(`/api/settings/secrets/${encodeURIComponent(key)}`, { method: 'DELETE' });
    secrets = secrets.filter((secret) => secret.name !== key);
    showTransientRelayNotice(`${key} was deleted.`);
    return true;
  } catch (error) {
    showTransientRelayNotice(error?.message || 'The secret could not be deleted.');
    return false;
  } finally {
    busy.delete(busyKey);
    renderSecrets();
  }
}

// ─── The section ─────────────────────────────────────────────────────────────

function bindControls() {
  if (controlsBound) return;
  const form = el('secrets-form');
  if (!form) return;
  controlsBound = true;
  // Once per page, also when a test resets the module's state.
  if (form.dataset.bound === 'true') return;
  form.dataset.bound = 'true';
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveSecret(el('secrets-name-input')?.value, el('secrets-value-input')?.value);
  });
}

/** Called when Settings opens and when the Security tab comes into view. */
export async function refreshSecretsSection() {
  if (IS_SHARED_VIEW) return;
  bindControls();
  renderSecrets();
  await loadSecrets();
  renderSecrets();
}

/** Test seam: the module's state as a fresh page has it. */
export function resetSecretsSettingsForTest() {
  secrets = [];
  loaded = false;
  loadError = '';
  busy.clear();
  controlsBound = false;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab === 'security') void refreshSecretsSection();
  });
}

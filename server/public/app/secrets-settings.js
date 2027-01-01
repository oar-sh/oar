// Settings → Security → Secrets: the relay's write-only secret
// store, which an http pipeline segment reads as {{ secret.NAME }}.
//
// The list shows names, descriptions (the owner's note: which bot, which
// platform; edited in place) and times; no route answers a value, and this
// page never shows one. A value is typed into a password field, sent once
// with PUT, and the field is emptied at once, whether the save worked or not.
// Every route is the person's; agents and paired relays are refused by the
// relay.
//
// A secret one of this relay's agents stored (relay_tool set_secret, while
// "Agents may manage MCP servers" is on) reads 'made by agent "<title>"'.
// One the owner set has an "agents may replace" tick: on, agents may
// replace its value (never read it, never delete it).

import { IS_SHARED_VIEW, showTransientRelayNotice } from './store.js';
import { apiFetchOrThrow } from './api-client.js';
import { SETTINGS_TAB_SHOWN_EVENT } from './settings-tabs.js';
import { fmtAgo, t } from './i18n-core.mjs';

export const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
export const SECRET_VALUE_MAX = 8192;
export const SECRET_DESCRIPTION_MAX = 200;

let secrets = [];
let loaded = false;
let loadError = '';
const busy = new Set();
let editing = '';
let controlsBound = false;

function el(id) {
  return document.getElementById(id);
}

function toText(value) {
  return String(value ?? '').trim();
}

// ─── Pure helpers (unit-tested) ──────────────────────────────────────────────

/** "5 min ago", "never" for no stamp, "unknown" for one that does not read. */
function ago(value, now) {
  return fmtAgo(value, 'round', { now });
}

/** '' when the name and value can be sent, else why not. */
export function secretFormProblem(name, value) {
  const key = toText(name);
  if (!key) return t('security.secrets.enterName', 'Enter a name.');
  if (!SECRET_NAME_PATTERN.test(key)) return t('security.secrets.namePattern', 'A name is a capital letter, then up to 63 capital letters, digits or _.');
  const text = String(value ?? '');
  if (!text) return t('security.secrets.enterValue', 'Enter a value.');
  if (text.length > SECRET_VALUE_MAX) return t('security.secrets.valueTooLong', 'A value is {max} characters at most.', { max: SECRET_VALUE_MAX });
  return '';
}

/** '' when the description can be sent, else why not. */
export function secretDescriptionProblem(description) {
  if (toText(description).length > SECRET_DESCRIPTION_MAX) return t('security.secrets.descriptionTooLong', 'A description is {max} characters at most.', { max: SECRET_DESCRIPTION_MAX });
  return '';
}

/** "set 2 h ago · changed 5 min ago · last used 1 min ago" (never a value). */
export function describeSecret(secret, now = Date.now()) {
  const parts = [t('security.secrets.set', 'set {when}', { when: ago(secret?.createdAt, now) })];
  if (secret?.updatedAt && secret.updatedAt !== secret.createdAt) parts.push(t('security.secrets.changed', 'changed {when}', { when: ago(secret.updatedAt, now) }));
  parts.push(secret?.lastUsedAt
    ? t('security.secrets.lastUsed', 'last used {when}', { when: ago(secret.lastUsedAt, now) })
    : t('security.secrets.notUsed', 'not used yet'));
  return parts.join(' · ');
}

/** 'made by agent "<title>"' for a secret an agent stored; '' for the owner's. */
export function describeSecretMaker(secret) {
  if (secret?.madeBy?.kind !== 'agent') return '';
  const title = toText(secret.madeBy.title);
  return title ? t('security.secrets.madeByAgent', 'made by agent "{title}"', { title }) : t('security.secrets.madeByAgentSession', 'made by an agent session');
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
  line.textContent = [describeSecretMaker(secret), describeSecret(secret, now)].filter(Boolean).join(' · ');
  info.append(title, buildDescription(secret), line);
  if (secret.madeBy?.kind !== 'agent') info.append(buildReplaceTick(secret));
  const key = `delete:${name}`;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'summary-btn secret-delete-btn';
  button.textContent = busy.has(key) ? t('security.secrets.deleting', 'Deleting…') : t('common.action.delete', 'Delete');
  button.disabled = busy.has(key);
  button.addEventListener('click', (event) => {
    event.preventDefault();
    void deleteSecret(name);
  });
  row.append(info, button);
  return row;
}

// The owner's "agents may replace" tick on a secret the owner set.
function buildReplaceTick(secret) {
  const name = secret.name;
  const label = document.createElement('label');
  label.className = 'settings-help secret-replace';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.className = 'secret-replace-input';
  box.checked = secret.agentsMayReplace === true;
  box.disabled = busy.has(`replace:${name}`);
  box.addEventListener('change', () => { void saveAgentsMayReplace(name, box.checked); });
  label.append(box, document.createTextNode(' '), document.createTextNode(t('security.secrets.agentsMayReplace', 'agents may replace')));
  return label;
}

// The description under the name: a button that turns into a field. Enter or
// leaving the field saves, Escape keeps what was there; empty clears it.
function buildDescription(secret) {
  const name = secret.name;
  const text = toText(secret.description);
  if (editing === name) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'secret-description-input';
    input.maxLength = SECRET_DESCRIPTION_MAX;
    input.value = text;
    input.placeholder = t('security.secrets.descriptionPlaceholder', 'Which bot, which platform');
    input.setAttribute('aria-label', t('security.secrets.descriptionOf', 'Description of {name}', { name }));
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      editing = '';
      if (save && toText(input.value) !== text) void saveDescription(name, input.value);
      else renderSecrets();
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    queueMicrotask(() => input.focus());
    return input;
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secret-description';
  button.dataset.empty = text ? 'false' : 'true';
  button.textContent = busy.has(`describe:${name}`) ? t('common.status.saving', 'Saving…') : text || '—';
  button.title = t('security.secrets.editDescription', 'Edit the description');
  button.setAttribute('aria-label', text
    ? t('security.secrets.descriptionEdit', 'Description of {name}: {text}. Edit', { name, text })
    : t('security.secrets.addDescription', 'Add a description to {name}', { name }));
  button.disabled = busy.has(`describe:${name}`);
  button.addEventListener('click', (event) => {
    event.preventDefault();
    editing = name;
    renderSecrets();
  });
  return button;
}

export function renderSecrets(now = Date.now()) {
  const list = el('secrets-list');
  if (list) {
    list.textContent = '';
    for (const secret of secrets) list.append(buildRow(secret, now));
  }
  if (loadError) setStatus('secrets-status', 'error', loadError);
  else if (!loaded) setStatus('secrets-status', '', t('security.secrets.loading', 'Loading the secrets…'));
  else if (!secrets.length) setStatus('secrets-status', '', t('security.secrets.none', 'No secret is set.'));
  else setStatus('secrets-status', '', '');
  const save = el('secrets-save-btn');
  if (save) {
    save.disabled = busy.has('save');
    save.textContent = busy.has('save') ? t('common.status.saving', 'Saving…') : t('common.action.save', 'Save');
  }
}

// ─── Actions ─────────────────────────────────────────────────────────────────

async function loadSecrets() {
  try {
    const payload = await apiFetchOrThrow('/api/settings/secrets');
    if (!payload) return;
    secrets = (Array.isArray(payload.secrets) ? payload.secrets : [])
      .filter((secret) => secret && toText(secret.name))
      .map(({ name, description, createdAt, updatedAt, lastUsedAt, madeBy = null, agentsMayReplace = false }) => ({
        name: toText(name), description: toText(description), createdAt, updatedAt, lastUsedAt,
        madeBy: madeBy?.kind === 'agent' ? { kind: 'agent', title: toText(madeBy.title) } : { kind: 'owner' },
        agentsMayReplace: agentsMayReplace === true,
      }));
    loaded = true;
    loadError = '';
  } catch (error) {
    loadError = t('security.secrets.loadFailed', 'Could not load the secrets: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') });
  }
}

/**
 * Sets or replaces one secret; the value field is emptied either way. A
 * description is sent only when one was typed, so replacing a value keeps
 * the description it has.
 */
export async function saveSecret(name, value, description = '') {
  const valueInput = el('secrets-value-input');
  if (valueInput) valueInput.value = '';
  const key = toText(name);
  const note = toText(description);
  const problem = secretFormProblem(key, value) || secretDescriptionProblem(note);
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
      body: JSON.stringify(note ? { value: String(value), description: note } : { value: String(value) }),
    });
    const nameInput = el('secrets-name-input');
    if (nameInput) nameInput.value = '';
    const descriptionInput = el('secrets-description-input');
    if (descriptionInput) descriptionInput.value = '';
    setStatus('secrets-form-status', '', payload?.created === false
      ? t('security.secrets.replaced', '{name} was replaced.', { name: key })
      : t('security.secrets.wasSet', '{name} was set.', { name: key }));
    await loadSecrets();
    return true;
  } catch (error) {
    setStatus('secrets-form-status', 'error', error?.message || t('security.secrets.saveFailed', 'The secret could not be saved.'));
    return false;
  } finally {
    busy.delete('save');
    renderSecrets();
  }
}

/** Changes or clears (empty) one secret's description; its value is not sent. */
export async function saveDescription(name, description) {
  const key = toText(name);
  const note = toText(description);
  const busyKey = `describe:${key}`;
  const problem = secretDescriptionProblem(note);
  if (problem) {
    showTransientRelayNotice(problem);
    renderSecrets();
    return false;
  }
  if (!key || busy.has(busyKey)) return false;
  busy.add(busyKey);
  renderSecrets();
  try {
    const payload = await apiFetchOrThrow(`/api/settings/secrets/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ description: note || null }),
    });
    const saved = toText(payload?.secret?.description);
    secrets = secrets.map((secret) => (secret.name === key ? { ...secret, description: saved } : secret));
    return true;
  } catch (error) {
    showTransientRelayNotice(error?.message || t('security.secrets.descriptionSaveFailed', 'The description could not be saved.'));
    return false;
  } finally {
    busy.delete(busyKey);
    renderSecrets();
  }
}

/** The owner's "agents may replace" tick; its value is not sent. */
export async function saveAgentsMayReplace(name, allowed) {
  const key = toText(name);
  const busyKey = `replace:${key}`;
  if (!key || busy.has(busyKey)) return false;
  busy.add(busyKey);
  renderSecrets();
  try {
    const payload = await apiFetchOrThrow(`/api/settings/secrets/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ agentsMayReplace: allowed === true }),
    });
    const saved = payload?.secret?.agentsMayReplace === true;
    secrets = secrets.map((secret) => (secret.name === key ? { ...secret, agentsMayReplace: saved } : secret));
    return true;
  } catch (error) {
    showTransientRelayNotice(error?.message || t('security.secrets.changeFailed', 'The change could not be saved.'));
    return false;
  } finally {
    busy.delete(busyKey);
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
    showTransientRelayNotice(t('security.secrets.deleted', '{name} was deleted.', { name: key }));
    return true;
  } catch (error) {
    showTransientRelayNotice(error?.message || t('security.secrets.deleteFailed', 'The secret could not be deleted.'));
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
    void saveSecret(el('secrets-name-input')?.value, el('secrets-value-input')?.value, el('secrets-description-input')?.value);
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
  editing = '';
  controlsBound = false;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab === 'security') void refreshSecretsSection();
  });
}

// Settings → Security → Pipeline folder: the folder pipeline script steps,
// executor cwds with placeholders and mirrors are confined to on this relay
// (docs/pipelines.md, "Pipeline folder"). Empty: the workspace root, as
// before. Set by the environment (COPILOT_PIPELINE_ROOT), it is shown read
// only. The routes are the person's; agents and paired relays are refused by
// the relay.

import { IS_SHARED_VIEW } from './store.js';
import { apiFetchOrThrow } from './api-client.js';
import { SETTINGS_TAB_SHOWN_EVENT } from './settings-tabs.js';
import { t } from './i18n-core.mjs';

const ROUTE = '/api/settings/pipeline-root';

let state = null;
let loadError = '';
let saving = false;
let controlsBound = false;

function el(id) {
  return document.getElementById(id);
}

function toText(value) {
  return String(value ?? '').trim();
}

// ─── Pure helpers (unit-tested) ──────────────────────────────────────────────

/** The status line under the field for a GET answer. */
export function describePipelineFolder(payload) {
  const value = toText(payload?.value);
  const workspace = toText(payload?.workspaceRoot);
  const problem = toText(payload?.problem);
  const lines = [];
  if (payload?.source === 'env') lines.push(t('pipelines.folder.fromEnv', 'Set by the environment ({name}); change it there and restart the relay.', { name: toText(payload?.envName) || 'COPILOT_PIPELINE_ROOT' }));
  if (value) lines.push(t('pipelines.folder.inside', 'Pipeline steps work inside {folder}.', { folder: value }));
  else lines.push(workspace ? t('pipelines.folder.unsetWorkspace', 'Not set: pipeline steps work inside the workspace root ({folder}).', { folder: workspace }) : t('pipelines.folder.unsetNoWorkspace', 'Not set, and this relay has no workspace root: it runs no pipeline scripts.'));
  if (problem) lines.push(`${problem} ${t('pipelines.folder.problemFails', 'Pipeline steps that need it fail until it is fixed.')}`);
  return lines.join(' ');
}

// ─── Rendering ───────────────────────────────────────────────────────────────

export function renderPipelineFolder() {
  const input = el('pipeline-folder-input');
  const save = el('pipeline-folder-save-btn');
  const status = el('pipeline-folder-status');
  const fromEnv = state?.source === 'env';
  if (input) {
    if (state && document.activeElement !== input) input.value = toText(state.value);
    input.readOnly = fromEnv;
    input.disabled = !state || saving;
  }
  if (save) {
    save.hidden = fromEnv;
    save.disabled = !state || saving;
    save.textContent = saving ? t('common.status.saving', 'Saving…') : t('common.action.save', 'Save');
  }
  if (status) {
    status.textContent = loadError || (state ? describePipelineFolder(state) : t('common.status.loading', 'Loading…'));
    if (loadError || state?.problem) status.dataset.state = 'error';
    else delete status.dataset.state;
  }
}

function setFormStatus(kind, text) {
  const line = el('pipeline-folder-form-status');
  if (!line) return;
  line.textContent = text || '';
  line.hidden = !text;
  if (kind) line.dataset.state = kind;
  else delete line.dataset.state;
}

// ─── Actions ─────────────────────────────────────────────────────────────────

async function loadPipelineFolder() {
  try {
    const payload = await apiFetchOrThrow(ROUTE);
    if (!payload) return;
    state = payload;
    loadError = '';
  } catch (error) {
    loadError = t('pipelines.folder.loadFailed', 'Could not load the pipeline folder: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') });
  }
}

/** Saves the folder ('' clears it); the relay checks that it is an existing absolute folder. */
export async function savePipelineFolder(value) {
  if (saving || state?.source === 'env') return false;
  saving = true;
  setFormStatus('', '');
  renderPipelineFolder();
  try {
    const payload = await apiFetchOrThrow(ROUTE, { method: 'PUT', body: JSON.stringify({ value: toText(value) }) });
    if (payload) state = payload;
    setFormStatus('', toText(payload?.value) ? t('pipelines.folder.saved', 'Saved. Steps that start from now on use it.') : t('pipelines.folder.cleared', 'Cleared. Steps that start from now on use the workspace root.'));
    return true;
  } catch (error) {
    setFormStatus('error', error?.message || t('pipelines.folder.saveFailed', 'The pipeline folder could not be saved.'));
    return false;
  } finally {
    saving = false;
    renderPipelineFolder();
  }
}

// ─── The section ─────────────────────────────────────────────────────────────

function bindControls() {
  if (controlsBound) return;
  const form = el('pipeline-folder-form');
  if (!form) return;
  controlsBound = true;
  if (form.dataset.bound === 'true') return;
  form.dataset.bound = 'true';
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void savePipelineFolder(el('pipeline-folder-input')?.value);
  });
}

/** Called when Settings opens and when the Security tab comes into view. */
export async function refreshPipelineFolderSection() {
  if (IS_SHARED_VIEW) return;
  bindControls();
  renderPipelineFolder();
  await loadPipelineFolder();
  renderPipelineFolder();
}

/** Test seam: the module's state as a fresh page has it. */
export function resetPipelineFolderSettingsForTest() {
  state = null;
  loadError = '';
  saving = false;
  controlsBound = false;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab === 'security') void refreshPipelineFolderSection();
  });
}

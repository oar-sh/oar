// Settings → General → Projects: where a new milestone or slice goes in its
// list when it is added without a place, Bottom (the default) or Top. A
// setting of this relay (server/services/project-placement.mjs); the relay
// reads it at each add, so open project pages follow it at once. The route
// is the person's to change; agents only read it.

import { IS_SHARED_VIEW } from './store.js';
import { apiFetchOrThrow } from './api-client.js';
import { SETTINGS_TAB_SHOWN_EVENT } from './settings-tabs.js';

const ROUTE = '/api/settings/project-placement';
const KINDS = Object.freeze(['milestones', 'slices']);
const SAVED_TEXT = Object.freeze({
  milestones: { top: 'New milestones go on top.', bottom: 'New milestones go to the bottom.' },
  slices: { top: 'New slices go on top of their milestone.', bottom: 'New slices go to the bottom of their milestone.' },
});

let state = null;
let saving = false;

const selectOf = (kind) => document.getElementById(`project-new-${kind}-select`);

function setStatus(kind, text) {
  const line = document.getElementById('project-placement-status');
  if (!line) return;
  line.textContent = text || '';
  line.hidden = !text;
  if (kind) line.dataset.state = kind;
  else delete line.dataset.state;
}

/** A GET or POST answer as the two choices, each 'bottom' unless it says 'top'. */
export function placementOf(payload) {
  return Object.fromEntries(KINDS.map((kind) => [kind, payload?.[kind] === 'top' ? 'top' : 'bottom']));
}

export function renderProjectPlacement() {
  const shown = placementOf(state);
  for (const kind of KINDS) {
    const select = selectOf(kind);
    if (!select) continue;
    select.value = shown[kind];
    select.disabled = !state || saving;
  }
}

/** Saves one choice; the select shows the relay's answer, or the old value on a refusal. */
export async function saveProjectPlacement(kind, value) {
  if (saving || !KINDS.includes(kind)) return false;
  saving = true;
  setStatus('', '');
  renderProjectPlacement();
  try {
    const payload = await apiFetchOrThrow(ROUTE, { method: 'POST', body: JSON.stringify({ [kind]: value }) });
    if (payload) state = payload;
    setStatus('', SAVED_TEXT[kind][placementOf(state)[kind]]);
    return true;
  } catch (error) {
    setStatus('error', error?.message || 'The setting could not be saved.');
    return false;
  } finally {
    saving = false;
    renderProjectPlacement();
  }
}

function bindControls() {
  for (const kind of KINDS) {
    const select = selectOf(kind);
    if (!select || select.dataset.bound === 'true') continue;
    select.dataset.bound = 'true';
    select.addEventListener('change', () => { void saveProjectPlacement(kind, select.value); });
  }
}

/** Called when Settings opens and when the General tab comes into view. */
export async function refreshProjectPlacementSection() {
  if (IS_SHARED_VIEW) return;
  bindControls();
  renderProjectPlacement();
  try {
    const payload = await apiFetchOrThrow(ROUTE);
    if (payload) state = payload;
  } catch (error) {
    setStatus('error', `Could not load the setting: ${error?.message || 'unknown error'}`);
  }
  renderProjectPlacement();
}

/** Test seam: the module's state as a fresh page has it. */
export function resetProjectPlacementSettingsForTest() {
  state = null;
  saving = false;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab === 'general') void refreshProjectPlacementSection();
  });
}

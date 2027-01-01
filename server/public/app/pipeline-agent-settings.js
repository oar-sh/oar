// Settings → General → Pipelines: whether agents may tag pipelines and sort
// them into groups (server/services/pipeline-org-agents.mjs). Off by default;
// each change of theirs shows in the Inbox with Undo. The owner's alone.

import { IS_SHARED_VIEW } from './store.js';
import { apiFetchOrThrow } from './api-client.js';
import { t } from './i18n-core.mjs';

const ROUTE = '/api/pipeline-organizer/settings';

function parts() {
  return { box: document.getElementById('pipeline-agents-organize-toggle'), line: document.getElementById('pipeline-agents-organize-status') };
}

function show(on, note = '', error = false) {
  const { box, line } = parts();
  if (box) {
    box.checked = on === true;
    box.disabled = on === null;
  }
  if (!line) return;
  line.textContent = note;
  line.hidden = !note;
  if (error) line.dataset.state = 'error';
  else delete line.dataset.state;
}

/** Saves the switch; the box shows the relay's answer, or the old value on a refusal. */
export async function savePipelineAgentsOrganize(on) {
  show(null);
  try {
    const answer = await apiFetchOrThrow(ROUTE, { method: 'POST', body: JSON.stringify({ agentsMayOrganize: on === true }) });
    show(answer?.agentsMayOrganize === true, answer?.agentsMayOrganize
      ? t('pipelineEditor.organize.agentsMay', 'Agents may tag and group pipelines.')
      : t('pipelineEditor.organize.onlyYou', 'Only you tag and group pipelines.'));
  } catch (error) {
    show(on !== true, error?.message || t('common.error.settingNotSaved', 'The setting could not be saved.'), true);
  }
}

/** Called when Settings opens. */
export async function refreshPipelineAgentsSection() {
  const { box } = parts();
  if (IS_SHARED_VIEW || !box) return;
  if (box.dataset.bound !== 'true') {
    box.dataset.bound = 'true';
    box.addEventListener('change', () => { void savePipelineAgentsOrganize(box.checked); });
  }
  show(null);
  try {
    show((await apiFetchOrThrow(ROUTE))?.agentsMayOrganize === true);
  } catch (error) {
    show(null, t('common.error.settingNotLoaded', 'Could not load the setting: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }), true);
  }
}

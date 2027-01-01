// The header's ✕ (#view-close-btn): shown while Projects, the Inbox, Status
// or Media fills the transcript's place, before ︙, labelled for that view. A
// tap closes the view as the phone's Back does (session-history-ui.js
// closeTranscriptView): back to the conversation it was opened from, or to
// the empty screen. The header's fit reserves its width like ︙'s; a change
// of what it shows asks the fit for a new pass.

import { t } from './i18n-core.mjs';
import { notifyHeaderActionsChanged } from './header-priority-actions.mjs';

export const VIEW_CLOSE_BUTTON_ID = 'view-close-btn';

/** The views it closes, by the <body> class each sets while it is open. */
export const VIEW_CLOSE_VIEWS = Object.freeze([
  Object.freeze({ view: 'projects', bodyClass: 'projects-view-active', get label() { return t('tasks.close.projects', 'Close Projects'); } }),
  Object.freeze({ view: 'pipelines', bodyClass: 'pipelines-view-active', get label() { return t('tasks.close.pipelines', 'Close Pipelines'); } }),
  Object.freeze({ view: 'inbox', bodyClass: 'inbox-view-active', get label() { return t('tasks.close.inbox', 'Close Inbox'); } }),
  Object.freeze({ view: 'status', bodyClass: 'status-view-active', get label() { return t('tasks.close.status', 'Close Status'); } }),
  Object.freeze({ view: 'media', bodyClass: 'media-view-active', get label() { return t('tasks.close.media', 'Close Media'); } }),
]);

/** The view in the transcript's place, from <body>'s classes, or null. */
export function viewInTranscriptPlace(classList) {
  if (!classList || typeof classList.contains !== 'function') return null;
  return VIEW_CLOSE_VIEWS.find((entry) => classList.contains(entry.bodyClass)) || null;
}

/** Shows, hides and labels the ✕; true when that changed what it shows. */
export function syncViewCloseButton(doc = document) {
  const button = doc.getElementById(VIEW_CLOSE_BUTTON_ID);
  if (!button) return false;
  const entry = viewInTranscriptPlace(doc.body?.classList);
  const label = entry?.label || t('common.action.close', 'Close');
  const changed = button.hidden !== !entry || button.dataset.view !== (entry?.view || '');
  button.hidden = !entry;
  button.dataset.view = entry?.view || '';
  if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
  if (button.title !== label) button.title = label;
  return changed;
}

/**
 * Boot: binds the ✕ once and follows <body>'s classes. `close(view)` closes
 * that view (its name in VIEW_CLOSE_VIEWS).
 */
export function startViewCloseButton({ doc = document, close = () => {} } = {}) {
  const button = doc.getElementById(VIEW_CLOSE_BUTTON_ID);
  if (!button || button.dataset.viewCloseBound === '1') return;
  button.dataset.viewCloseBound = '1';
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const entry = viewInTranscriptPlace(doc.body?.classList);
    if (entry) close(entry.view);
  });
  const sync = () => { if (syncViewCloseButton(doc)) notifyHeaderActionsChanged(); };
  sync();
  const Observer = doc.defaultView?.MutationObserver;
  if (typeof Observer === 'function' && doc.body) new Observer(sync).observe(doc.body, { attributes: true, attributeFilter: ['class'] });
}

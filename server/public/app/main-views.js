// The views that take the transcript's place: Status, the Inbox, the global
// Media view and Projects. Opening one leaves others; opening a transcript
// leaves them all.

import { leaveInboxView } from './inbox-ui.js';
import { leaveMediaView } from './media-view.js';
import { isStatusViewActive, leaveStatusView } from './status-view.mjs';
import {
  closeProjectPageView,
  closeProjectsView,
  leaveProjectsView,
  openProjectFromAddress,
  scrollToProjectSlice,
  startProjects,
  toggleProjectsView,
} from './projects-ui.js';
import { openSliceReopen } from './project-page-ui.js';
import { closeTranscriptView, sessionHistoryConversation } from './session-history-ui.js';
import { startViewCloseButton } from './view-close-button.mjs';

export { closeProjectsView, openProjectFromAddress };

// One per name in store.js's TRANSCRIPT_VIEWS (projects-ui.resume.test.mjs).
const LEAVE = {
  inbox: leaveInboxView,
  media: leaveMediaView,
  status: leaveStatusView,
  projects: leaveProjectsView,
};

/** Leaves the named views ('inbox', 'media', 'status', 'projects'), in the order given. */
export function leaveViews(...names) {
  for (const name of names) LEAVE[name]();
}

/** Opening a transcript: true when one of the views was open (and is left now). */
export function leaveViewsForTranscript() {
  const didLeaveMediaView = leaveMediaView();
  const didLeaveInboxView = leaveInboxView() || didLeaveMediaView;
  const didLeaveStatusView = leaveStatusView() || didLeaveInboxView;
  return leaveProjectsView() || didLeaveStatusView;
}

/**
 * Boot: the header's Projects button and its ︙ twin (it leaves the other
 * views first; closed, it goes back to the session history stands on), the
 * project lines under the groups, and the header's ✕ that closes any of
 * these views as Back does.
 */
export function startProjectsView() {
  window.toggleProjectsView = ({ focus = '', slice = '' } = {}) => {
    leaveViews('inbox', 'media');
    // Leaving Status when it is not open would show the composer again.
    if (isStatusViewActive()) leaveViews('status');
    return toggleProjectsView({ returnTo: sessionHistoryConversation(), focus, slice });
  };
  // Back on a project's page (session-history-ui.js): the list first.
  window.closeProjectPageView = closeProjectPageView;
  // The Inbox's Reopen of a slice whose commit check stays pending, once its
  // page is open; the page shows that slice, not where it was left, whether
  // the dialog opened or not (a slice that changed meanwhile).
  window.openProjectSliceReopen = (sliceId) => {
    const shown = openSliceReopen(sliceId);
    scrollToProjectSlice(sliceId);
    return shown;
  };
  startProjects();
  startViewCloseButton({ close: closeTranscriptView });
}

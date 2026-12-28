// The views that take the transcript's place: Status, the Inbox, the global
// Media view, Projects and Pipelines. Opening one leaves others; opening a transcript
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
import {
  closePipelineEditor,
  closePipelinesView,
  isPipelinesViewActive,
  leavePipelinesView,
  mayLeavePipelinesView,
  openPipelineFromAddress,
  startPipelines,
  toggleQuickSwitchesMenu,
  togglePipelinesView,
} from './pipelines-ui.js';
import { closeTranscriptView, sessionHistoryConversation } from './session-history-ui.js';
import { startViewCloseButton } from './view-close-button.mjs';
import { openPipelineFromPill } from './pipeline-active-pill.mjs';

export { closePipelinesView, closeProjectsView, openPipelineFromAddress, openProjectFromAddress };

// One per name in store.js's TRANSCRIPT_VIEWS (projects-ui.resume.test.mjs).
const LEAVE = {
  inbox: leaveInboxView,
  media: leaveMediaView,
  status: leaveStatusView,
  projects: leaveProjectsView,
  pipelines: leavePipelinesView,
};

/**
 * Leaves the named views ('inbox', 'media', 'status', 'projects', 'pipelines'),
 * in the order given; false (none left) when the owner keeps a pipeline
 * editor's unsaved changes.
 */
export function leaveViews(...names) {
  if (names.includes('pipelines') && !mayLeavePipelinesView()) return false;
  for (const name of names) LEAVE[name]();
  return true;
}

/**
 * Opening a transcript: true when one of the views was open (and is left
 * now); null, and nothing left, when the owner keeps a pipeline editor's
 * unsaved changes.
 */
export function leaveViewsForTranscript() {
  if (!mayLeavePipelinesView()) return null;
  const didLeaveMediaView = leaveMediaView();
  const didLeaveInboxView = leaveInboxView() || didLeaveMediaView;
  const didLeaveStatusView = leaveStatusView() || didLeaveInboxView;
  const didLeaveProjectsView = leaveProjectsView() || didLeaveStatusView;
  return leavePipelinesView() || didLeaveProjectsView;
}

/**
 * Boot: the header's Projects button and its ︙ twin (it leaves the other
 * views first; closed, it goes back to the session history stands on), the
 * project lines under the groups, and the header's ✕ that closes any of
 * these views as Back does.
 */
export function startProjectsView() {
  window.toggleProjectsView = ({ focus = '', slice = '', relay = '', relayName = '' } = {}) => {
    if (!leaveViews('inbox', 'media', 'pipelines')) return null;
    // Leaving Status when it is not open would show the composer again.
    if (isStatusViewActive()) leaveViews('status');
    return toggleProjectsView({ returnTo: sessionHistoryConversation(), focus, slice, relay, relayName });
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

/**
 * Boot: the header's Pipelines button and its ︙ twin, as Projects' (it
 * leaves the other views first), and Back on a pipeline's editor.
 */
export function startPipelinesView() {
  window.togglePipelinesView = ({ focus = '', run = '', rev = null, script = '', scriptRev = null } = {}) => {
    // Asked before anything changes: a cancelled prompt leaves every view as it was.
    if (isPipelinesViewActive() && !mayLeavePipelinesView()) return null;
    leaveViews('inbox', 'media', 'projects');
    if (isStatusViewActive()) leaveViews('status');
    return togglePipelinesView({ returnTo: sessionHistoryConversation(), focus, run, rev, script, scriptRev });
  };
  // A session's pipeline pill (pipeline-active-pill.mjs): that pipeline's
  // run, and nothing under the pill (a list row would open its session).
  window.toggleQuickSwitches = toggleQuickSwitchesMenu;
  window.openPipelineFromPill = (event, node) => openPipelineFromPill(event, node, { open: window.togglePipelinesView });
  window.closePipelineEditorView = closePipelineEditor;
  startPipelines();
}

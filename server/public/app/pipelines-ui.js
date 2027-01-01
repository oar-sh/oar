// The Pipelines view in the page : the list of this
// relay's pipelines in the transcript's place, and a pipeline's editor with
// three tabs: the canvas (palette, SVG canvas, properties panel), the text
// (the Markdown file with its errors at their lines) and the history
// (revisions with their diffs, Revert). pipelines-view.mjs, pipeline-canvas.mjs
// and pipeline-properties-panel.mjs build the DOM; pipeline-model-edit.mjs
// changes the model; this module loads, keeps and saves.
//
// Canvas, properties and text stay in sync through the model: a change on
// the canvas or in the panel changes the model at once and asks the relay
// to write it over the text it came from (POST /api/pipelines/check), which
// answers the new text with its errors and problems; an edit of the text is
// checked the same way after a short pause and answers the model. Nothing is
// saved until Save: PATCH with the text and the revision it was read at. A
// pipeline changed elsewhere meanwhile (the socket's pipelines_changed, or
// a 409 on Save) shows a banner to load theirs or keep editing.
//
// The socket also carries the engine's run edges as pipelines_changed with
// action 'run'; those never count as a new revision.
//
// Narrow screens get a read-only editor (open point 9): pan, zoom and
// select on the canvas, the text and the history to read.
//
// The Runs tab is the run viewer (pipeline-run-viewer-ui.mjs): it gets
// the requests, the clicks, the canvas picks and the run edges.
//
// The Scripts tab is the pipeline's own scripts (pipeline-script-editor.mjs),
// each with its own Save, unsaved mark and conflict banner; leaving the
// editor asks when a script's code or the pipeline's text is unsaved.

import {
  apiFetch,
  loadClaudeApiSettings,
  loadClaudeCloudSettings,
  loadClaudeSettings,
  loadCopilotSettings,
  loadCursorSettings,
  loadDeepSeekSettings,
  loadGrokSettings,
  loadModelCatalog,
  loadOpenAIApiSettings,
  loadGeminiApiSettings,
  loadOpenAISettings,
  readableServerError,
} from './api-client.js';
import { currentConvId, IS_SHARED_VIEW, setCurrentConv, showTransientRelayNotice } from './store.js';
import { arrangeAgain, bindCanvas, bindHoverCard, fitView, nodeSize, PIPELINE_CANVAS_CSS, renderCanvas, renderPalette, segmentCardFacts } from './pipeline-canvas.mjs';
import {
  addSegment,
  checkWire,
  connectWire,
  disconnectWire,
  layoutOf,
  moveNode,
  removeControl,
  removeSegment,
  renameControl,
  renameSegment,
  setAt,
  withAutoLayout,
} from './pipeline-model-edit.mjs';
import { PIPELINE_PROPERTIES_CSS, renderPropertiesPanel } from './pipeline-properties-panel.mjs';
import { createScriptEditor, PIPELINE_SCRIPTS_CSS, scriptSegmentStart } from './pipeline-script-editor.mjs';
import { createPickerSourceHold } from './provider-model-picker.mjs';
import { createPipelineTriggerActions } from './pipeline-triggers-ui.mjs';
import { PIPELINE_TRIGGERS_CSS } from './pipeline-triggers-view.mjs';
import { PIPELINE_RUN_VIEWER_CSS } from './pipeline-run-viewer.mjs';
import { createRunViewer } from './pipeline-run-viewer-ui.mjs';
import { createOrganizerActions, paintQuickBar, PIPELINE_ORG_CSS, renderQuickBar } from './pipeline-org-view.mjs';
import { notifyHeaderActionsChanged } from './header-priority-actions.mjs';
import {
  canvasWindowName,
  conflictText,
  createCanvasLink,
  createControlFlips,
  isNewRevision,
  lineRange,
  paintControlSwitches,
  PIPELINES_CSS,
  PIPELINES_NARROW_QUERY,
  PIPELINE_TABS,
  pipelineCanvasLink,
  popoutHears,
  readPipelineDeepLink,
  renderCanvasTab,
  renderEditorFrame,
  renderHistory,
  renderPipelineList,
  renderTextView,
} from './pipelines-view.mjs';
import { fmtList, t, tp } from './i18n-core.mjs';

const TEXT_CHECK_MS = 450;
const CHANGE_DEBOUNCE_MS = 300;
const leaveEditorText = () => t('pipelines.editor.confirmLeave', 'Leave the editor? Your unsaved changes are lost.');
// The refusals that say the pipeline is not there: their own line (codes stay as the relay sends them).
const NOT_HERE = Object.freeze({
  PIPELINE_NOT_FOUND: () => t('pipelines.editor.notOnRelay', 'That pipeline is not on this relay.'),
  PIPELINE_DELETED: () => t('pipelines.editor.wasDeleted', 'That pipeline was deleted.'),
});
const notHereText = (code) => (Object.hasOwn(NOT_HERE, code) ? NOT_HERE[code]() : '');
const noAnswerText = () => t('pipelines.common.noAnswer', 'no answer from this relay');
const refusedText = () => t('pipelines.editor.refused', 'the relay refused it');

let active = false;
let started = false;
let hostBound = false;
let previousConversationId = '';
let pipelines = [];
// The list's organizer facts (Quick switches, sort, tag counts), or null without migration 0088.
let organizerData = null;
let loaded = false;
let failed = '';
let creating = null;
let createError = '';
let schema = null;
// The Executor box's provider / model / effort lists: what New Chat loads (provider-model-picker.mjs).
let pickerSource = null;
let editor = null;
let textTimer = null;
let changeTimer = null;
let narrowQuery = null;

export function isPipelinesViewActive() {
  return active;
}

function isNarrow() {
  return !!narrowQuery?.matches;
}

function viewShown() {
  return !!document.getElementById('messages')?.querySelector(':scope > .pipelines-view, :scope > .pipeline-editor');
}

function syncButton() {
  const button = document.getElementById('pipelines-btn');
  const pressed = active && viewShown() ? 'true' : 'false';
  if (button && button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
}

function addStyle() {
  if (document.getElementById('pipelines-style')) return;
  const style = document.createElement('style');
  style.id = 'pipelines-style';
  style.textContent = `${PIPELINES_CSS}\n${PIPELINE_CANVAS_CSS}\n${PIPELINE_PROPERTIES_CSS}\n${PIPELINE_TRIGGERS_CSS}\n${PIPELINE_RUN_VIEWER_CSS}\n${PIPELINE_SCRIPTS_CSS}\n${PIPELINE_ORG_CSS}`;
  document.head.append(style);
}

/** One request: { ok: true, body } or { ok: false, status, code, error, details }. */
async function request(method, url, body = undefined) {
  let refusal = null;
  const answer = await apiFetch(url, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    onErrorResponse: async (res) => {
      let parsed = null;
      try {
        parsed = await res.json();
      } catch {}
      refusal = { status: res.status, code: String(parsed?.code || ''), error: readableServerError(parsed?.error || `HTTP ${res.status}`), details: parsed?.details || null };
    },
  });
  if (answer) return { ok: true, body: answer };
  return { ok: false, ...(refusal || { status: 0, code: '', error: noAnswerText(), details: null }) };
}

const pipelineUrl = (id, rest = '') => `/api/pipelines/${encodeURIComponent(id)}${rest}`;
// Run… and the Triggers tab: state on the editor, calls to the person's routes.
const triggerActions = createPipelineTriggerActions({ request, pipelineUrl, editor: () => editor, renderNow: () => renderNow() });
// The switches in the list and the editor's head: a tap flips one.
const flips = createControlFlips({
  request,
  pipelineUrl,
  // The open editor's pipeline first: its switches are the ones on the page.
  pipelines: () => [editor?.pipeline, ...pipelines],
  // In place: the nodes stay, so a switch flipped from the keyboard keeps focus and a drag keeps its nodes.
  // A full repaint only when the switches on the page no longer match (it waits while a drag or typing holds).
  show: (pipeline) => {
    paintQuickBar(document, pipelines);
    if (paintControlSwitches(document.getElementById('messages'), pipeline)) return;
    if (!pointerHeld && !typingInPanel()) renderNow();
  },
  notice: (text) => showTransientRelayNotice(text, 6000),
});
// The overview's search, chips, sort, pins, Quick switches and row tools (pipeline-org-view.mjs).
const organizer = createOrganizerActions({
  request,
  pipelineUrl,
  pipelines: () => pipelines,
  organizer: () => organizerData,
  reload: () => loadList(),
  renderNow: () => renderNow(),
  notice: (text) => showTransientRelayNotice(text, 6000),
  flip: (id, key) => flips.flip(id, key),
});
const runs = createRunViewer({
  request,
  pipelineUrl,
  repaint: () => renderNow(),
  // A parent or child run of another pipeline: its editor, asked as Back asks.
  openPipelineRun: (id, run) => { if (!unsaved() || globalThis.confirm?.(leaveEditorText())) void openPipeline(id, { run }); },
});
const scripts = createScriptEditor({
  request,
  pipelineUrl,
  editor: () => editor,
  renderNow: () => renderNow(),
  ownWrite: (run) => scriptWrite(run),
  scriptsChanged: (change) => scriptsChanged(change),
  assignScript: (segment, name) => {
    if (editor?.model?.segments?.[segment]) changeModel(setAt(editor.model, ['segments', segment, 'script'], name));
  },
  narrow: () => isNarrow(),
});

/** Whether the open editor holds anything unsaved: the pipeline's text or a script's code. */
function unsaved() {
  return !!editor && (editor.dirty || scripts.dirty());
}

// ─── Painting ────────────────────────────────────────────────────────────────

function counts() {
  return { errors: editor?.errors.length || 0, problems: editor?.problems.length || 0 };
}

function canvasState() {
  return {
    view: editor.view,
    readOnly: editor.tab === 'runs' || isNarrow() || editor.errors.length > 0 || !editor.model || (!!popout && !linked()),
    positionOf: (node) => layoutOf(editor.model || {}, schema).positions.get(node) || null,
  };
}

function editorBody() {
  const readOnly = isNarrow();
  if (editor.tab === 'text') {
    return renderTextView(document, { text: editor.text, errors: editor.errors, problems: editor.problems, readOnly, checking: editor.checking });
  }
  if (editor.tab === 'runs') return runs.body(document, { pipeline: editor.pipeline, schema, view: editor.view, narrow: readOnly, windowTool: popout ? '' : 'popout' });
  if (editor.tab === 'history') {
    return renderHistory(document, { ...editor.history, version: editor.pipeline.version, readOnly: readOnly || editor.dirty });
  }
  if (editor.tab === 'triggers') return triggerActions.body({ readOnly });
  if (editor.tab === 'scripts') return scripts.body({ readOnly });
  const textBroken = editor.errors.length > 0 || !editor.model;
  // A pop-out whose editor's tab is gone shows the saved revision, read-only.
  const unlinked = !!popout && !linked();
  const mainLocked = !!popout && linked() && editor.mainReadOnly;
  const canvas = renderCanvas(document, {
    model: editor.model || {},
    schema,
    view: editor.view,
    selection: editor.selection,
    problems: editor.problems,
    readOnly: readOnly || textBroken || unlinked || mainLocked,
    arrange: true,
    readOnlyNote: textBroken ? t('pipelines.editor.readOnlyTextErrors', 'The text has errors: fix them in the Text tab to edit the canvas.')
      : (readOnly ? t('pipelines.editor.readOnlyNarrow', 'Read-only on a narrow screen.') : (unlinked ? t('pipelines.editor.readOnlyUnlinked', 'The saved revision, read-only: open this pipeline in the main window to edit it here.')
        : (mainLocked ? t('pipelines.editor.readOnlyMainNarrow', 'Read-only: the main window is too narrow to edit; widen it to edit here.') : ''))),
    windowTool: popout ? '' : (isNarrow() ? (fullCanvas ? 'close' : 'full') : 'popout'),
  });
  const panel = schema && editor.model ? renderPropertiesPanel(document, {
    model: editor.model,
    schema,
    selection: editor.selection?.segment ? { segment: editor.selection.segment } : null,
    problems: editor.problems,
    readOnly: readOnly || textBroken || mainLocked,
    picker: pickerSource,
    onChange: (path, value) => changeModel(setAt(editor.model, path, value)),
    onRename: (key) => renameSelected(key),
    onDelete: () => deleteSelected(),
    onRenameControl: (from, to) => changeModel(renameControl(editor.model, from, to)),
    onRemoveControl: (key) => removeControlAsked(key),
    scripts: scripts.list(),
    scriptPrograms: editor.scriptPrograms,
    scriptPlatform: editor.scriptPlatform,
    onNewScript: (segment) => {
      editor.tab = 'scripts';
      scripts.startNew({ segment });
    },
    onEditScript: (name) => {
      editor.tab = 'scripts';
      renderNow();
      void scripts.edit(name);
    },
  }) : null;
  const palette = readOnly || textBroken || unlinked || mainLocked ? null : renderPalette(document, schema);
  return renderCanvasTab(document, { palette, canvas, panel });
}

// The panel's focused control and what is typed in it, not committed yet
// (a field commits on change): kept across a repaint, as the textarea is.
function focusedPanelControl(host) {
  const control = document.activeElement;
  const field = control && host.contains(control) && control.closest?.('.pipeline-props') ? control.closest('[data-path]') : null;
  if (!field) return null;
  const index = [...field.querySelectorAll('input, textarea, select')].indexOf(control);
  return index < 0 ? null : { path: field.dataset.path, index, tag: control.tagName, value: control.value, start: control.selectionStart ?? null, end: control.selectionEnd ?? null };
}

function restorePanelControl(host, kept) {
  if (!kept) return;
  const field = [...host.querySelectorAll('.pipeline-props [data-path]')].find((item) => item.dataset.path === kept.path);
  const control = field?.querySelectorAll('input, textarea, select')[kept.index];
  if (!control || control.disabled || control.readOnly) return;
  // A text box that became a list (the Executor box once its lists load) keeps the list's value.
  if (control.tagName === kept.tag && control.value !== kept.value) control.value = kept.value;
  control.focus();
  try {
    if (kept.start !== null) control.setSelectionRange(kept.start, kept.end);
  } catch {}
}

// The switch that has focus (a flip from the keyboard), found again after a
// repaint that replaced the nodes: the list's run facts, a new revision.
function focusedSwitch(host) {
  const node = document.activeElement;
  if (!(node instanceof Element) || !host.contains(node) || !node.matches('[data-pipeline-control-of][data-pipeline-control]')) return null;
  return { of: node.dataset.pipelineControlOf, key: node.dataset.pipelineControl, inList: !!node.closest('.pipeline-row') };
}

function restoreSwitch(host, kept) {
  if (!kept) return;
  const same = [...host.querySelectorAll('[data-pipeline-control-of][data-pipeline-control]')]
    .filter((node) => node.dataset.pipelineControlOf === kept.of && node.dataset.pipelineControl === kept.key);
  const node = same.find((entry) => !!entry.closest('.pipeline-row') === kept.inList) || same[0];
  if (node && document.activeElement !== node) node.focus({ preventScroll: true });
}

function renderNow() {
  renderView();
  syncOverlayInert();
}

// What the pop-out's or full screen's canvas covers takes no focus nor clicks
// (inert) while it is shown; dialogs and the hover card stay as they are.
let inerted = [];
const KEEP_LIVE = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], .pipeline-hover-card';

function syncOverlayInert() {
  for (const node of inerted) node.removeAttribute('inert');
  inerted = [];
  const host = document.getElementById('messages');
  const overlay = active && editor?.pipeline && (popout || fullCanvas)
    ? host?.querySelector('.pipeline-tab-body.is-canvas .pipeline-canvas-tab, .pipeline-tab-body.is-runs .pipeline-canvas')
    : null;
  if (!overlay) return;
  for (let node = overlay; node.parentElement && node !== document.body; node = node.parentElement) {
    for (const other of node.parentElement.children) {
      if (other === node || other.hasAttribute('inert') || other.matches(KEEP_LIVE)) continue;
      other.setAttribute('inert', '');
      inerted.push(other);
    }
  }
}

function renderView() {
  // Back's entry for a pipeline's editor (session-history-ui.js) follows this class.
  document.body.classList.toggle('pipeline-editor-open', active && !!editor);
  canvasLinkFollows();
  if (fullCanvas && !(active && editor && editor.tab === 'canvas' && isNarrow())) leaveFullCanvas();
  if (!active) return;
  const host = document.getElementById('messages');
  if (!host) return;
  const top = host.scrollTop;
  const title = document.getElementById('chat-title');
  if (title) title.textContent = t('pipelines.page.title', 'Pipelines');
  if (popout && editor?.pipeline) document.title = t('pipelines.page.popoutTitle', '{name} · canvas', { name: editor.pipeline.title || editor.pipeline.key || t('pipelines.page.untitled', 'Pipeline') });
  const flipped = focusedSwitch(host);
  if (!editor) {
    const keptOrg = organizer.focused(host);
    const org = organizerData ? { ...organizer.state(), organizer: organizerData } : null;
    host.replaceChildren(renderPipelineList(document, { pipelines, loading: !loaded && !failed, failed, creating, createError, narrow: isNarrow(), org }));
    host.scrollTop = top;
    if (creating) host.querySelector('.pipelines-new-form input[name="key"]')?.focus?.();
    else if (keptOrg || org?.tagEditor || org?.groupEdit) organizer.refocus(host, keptOrg);
    else restoreSwitch(host, flipped);
    return;
  }
  if (!editor.pipeline) {
    host.replaceChildren(renderPipelineList(document, { pipelines, loading: true }));
    return;
  }
  takePendingPicker();
  // The text view's textarea stays the same element across a repaint (its
  // caret, scroll and undo history); only the gutter and findings are new.
  const area = editor.tab === 'text' ? host.querySelector('[data-pipeline-text]') : null;
  const caret = area && document.activeElement === area ? { start: area.selectionStart, end: area.selectionEnd, scroll: area.parentElement?.scrollTop || 0 } : null;
  const typing = editor.tab === 'canvas' ? focusedPanelControl(host) : null;
  // The Scripts tab's code field stays the same element too.
  const code = editor.tab === 'scripts' ? scripts.keep(host) : null;
  const next = renderEditorFrame(document, {
    pipeline: editor.pipeline,
    tab: editor.tab,
    dirty: editor.dirty,
    saving: editor.saving,
    readOnly: isNarrow(),
    narrow: isNarrow(),
    draftState: editor.state,
    counts: counts(),
    notice: editor.notice,
    conflict: editor.conflict,
    mirror: editor.pipeline.mirror,
    runForm: triggerActions.runForm(),
    body: editorBody(),
    agentAccessBusy: !!editor.agentAccessBusy,
    // Shown until the list says the organizer is missing (a deep link opens before the list answers).
    organizer: !loaded || !!organizerData,
  });
  // Around the kept code field, which never leaves the page (its undo stays).
  if (!scripts.repaint(host, next, code)) host.replaceChildren(next);
  host.scrollTop = top;
  restorePanelControl(host, typing);
  scripts.restore(host, code);
  restoreSwitch(host, flipped);
  runs.restoreFocus();
  sendCanvasState();
  const fresh = area ? host.querySelector('[data-pipeline-text]') : null;
  if (fresh && area.value === editor.text) {
    area.readOnly = fresh.readOnly;
    area.rows = fresh.rows;
    fresh.replaceWith(area);
    if (caret) {
      area.focus();
      area.setSelectionRange(caret.start, caret.end);
      if (area.parentElement) area.parentElement.scrollTop = caret.scroll;
    }
  }
}

// ─── The canvas in a window of its own, and full screen ─────────────────────

// This window is a pop-out (`&canvas=1`): { run } when it shows a run (no
// link), else its canvas follows the editor's tab of the same pipeline: that
// tab holds the draft, checks and saves it; the pop-out's edits go to it and
// its state comes back. Without that tab, the saved revision, read-only.
let popout = null;
let canvasLink = null;
let canvasLinkOf = '';
let popLink = { main: '', sent: 0 };
// A state that came while the pointer was held (a drag): heard again on let go.
let heldState = null;
// The editor's tab: each pop-out that greeted it, with the last edit of it answered.
const listeners = new Map();
// The editor's tab: each pop-out's draft number right after its last edit was taken.
const listenerDraft = new Map();
let sentKey = '';
// A phone: the canvas over the whole screen (and the browser's full screen when it allows).
let fullCanvas = false;
let wentFull = false;

function linked() {
  return !!popout && !popout.run && !!popLink.main;
}

// The link follows the open editor: a new pipeline, the list or a closed view ends the old one.
function canvasLinkFollows() {
  const id = active && editor?.pipeline && !popout?.run ? editor.id : '';
  if (canvasLinkOf === id) return;
  dropCanvasLink();
  if (!id) return;
  canvasLink = createCanvasLink({ role: popout ? 'popout' : 'main', pipelineId: id, onMessage: popout ? popoutHeard : mainHeard });
  canvasLinkOf = id;
  canvasLink?.post(popout ? 'hello' : 'here');
}

function dropCanvasLink() {
  if (canvasLink) {
    canvasLink.post('bye');
    canvasLink.close();
  }
  canvasLink = null;
  canvasLinkOf = '';
  popLink = { main: '', sent: 0 };
  heldState = null;
  listeners.clear();
  listenerDraft.clear();
  sentKey = '';
}

// The editor's tab: its draft to every pop-out, when it changed (or asked for).
function sendCanvasState(force = false) {
  if (popout || !canvasLink || !listeners.size || !editor?.pipeline) return;
  const state = {
    pipelineId: editor.id,
    model: editor.model,
    errors: editor.errors,
    problems: editor.problems,
    selection: editor.selection,
    dirty: editor.dirty,
    version: editor.pipeline.version,
    draft: editor.draft,
    readOnly: isNarrow(),
    ack: Object.fromEntries(listeners),
  };
  const key = JSON.stringify(state);
  if (!force && key === sentKey) return;
  sentKey = key;
  canvasLink.post('state', state);
}

function mainHeard(message) {
  if (popout || !editor?.pipeline) return;
  const from = String(message.from || '');
  if (message.kind === 'bye') {
    listeners.delete(from);
    return;
  }
  if (!listeners.has(from)) listeners.set(from, 0);
  if (message.kind === 'hello') {
    sendCanvasState(true);
  } else if (message.kind === 'select') {
    editor.selection = message.selection || null;
    renderNow();
  } else if (message.kind === 'edit') {
    listeners.set(from, Math.max(listeners.get(from), Number(message.seq) || 0));
    // The text broke here meanwhile, this tab is read-only (narrow), or the
    // draft changed since the one the edit was made on (not by this pop-out's
    // own last edit): the pop-out gets the state back instead.
    const base = Number(message.base);
    const fresh = base === editor.draft || listenerDraft.get(from) === editor.draft;
    if (!message.model || typeof message.model !== 'object' || editor.errors.length || !editor.model || isNarrow() || !fresh) {
      sendCanvasState(true);
    } else {
      changeModel(message.model, { selection: message.selection ?? null });
      listenerDraft.set(from, editor.draft);
    }
  }
}

function popoutHeard(message) {
  if (!editor?.pipeline || !canvasLink) return;
  const { link, act } = popoutHears(popLink, message, canvasLink.me);
  popLink = link;
  if (act === 'hello') {
    canvasLink.post('hello');
  } else if (act === 'unlink') {
    // Its editor's tab closed or left the pipeline: the saved revision, and another tab may answer.
    heldState = null;
    canvasLink.post('hello');
    void reload();
  } else if ((act === 'take' || act === 'link') && message.pipelineId === editor.id) {
    if (pointerHeld) {
      heldState = message;
      return;
    }
    editor.model = message.model && typeof message.model === 'object' ? message.model : null;
    editor.errors = Array.isArray(message.errors) ? message.errors : [];
    editor.problems = Array.isArray(message.problems) ? message.problems : [];
    editor.selection = message.selection || null;
    editor.dirty = !!message.dirty;
    editor.draft = Number(message.draft) || 0;
    editor.mainReadOnly = !!message.readOnly;
    renderNow();
  }
}

// The pop-out's own edit: shown now, sent to the editor's tab (it checks it and answers with the state).
function popoutEdit(next, selection) {
  if (!linked() || !canvasLink || editor.mainReadOnly) return;
  editor.model = next;
  if (selection !== undefined) editor.selection = selection;
  popLink = { ...popLink, sent: popLink.sent + 1 };
  canvasLink.post('edit', { model: next, selection: editor.selection, seq: popLink.sent, base: editor.draft }, popLink.main);
  renderNow();
}

function openCanvasWindow() {
  if (!editor?.pipeline) return;
  const run = editor.tab === 'runs' ? runs.openRunId() : '';
  const base = String(globalThis.location?.href || '').split('#')[0];
  const opened = globalThis.open?.(pipelineCanvasLink(base, editor.id, run), canvasWindowName(editor.id, run), 'popup,width=1200,height=800');
  if (opened) opened.focus?.();
  else showTransientRelayNotice(t('pipelines.editor.popupBlocked', 'The browser did not open the window: allow pop-ups for this page.'), 6000);
}

function leaveFullCanvas() {
  fullCanvas = false;
  wentFull = false;
  document.body.classList.remove('pipeline-canvas-full');
  if (document.fullscreenElement) Promise.resolve(document.exitFullscreen?.()).catch(() => {});
}

function setFullCanvas(on) {
  const want = !!on && active && !!editor && editor.tab === 'canvas';
  if (want === fullCanvas) return;
  if (want) {
    fullCanvas = true;
    document.body.classList.add('pipeline-canvas-full');
    Promise.resolve(document.documentElement.requestFullscreen?.()).catch(() => {});
  } else {
    leaveFullCanvas();
  }
  renderNow();
  fitToCanvas();
}

// ─── The list ────────────────────────────────────────────────────────────────

async function loadList() {
  const answer = await request('GET', '/api/pipelines');
  const had = !loaded || !!organizerData;
  if (answer.ok && Array.isArray(answer.body.pipelines)) {
    pipelines = answer.body.pipelines;
    organizerData = answer.body.organizer && typeof answer.body.organizer === 'object' ? answer.body.organizer : null;
    loaded = true;
    failed = '';
  } else if (!loaded) {
    failed = answer.error || noAnswerText();
  }
  // An open page repaints when the organizer's presence flips (its Paused switch).
  if (!editor || had !== (!loaded || !!organizerData)) renderNow();
  syncQuickHeader();
}

// ─── ⚡ in the header: the Quick switches outside the view ─────────────────────
// header-priority-actions.mjs shows ⚡ (or its ︙ twin) while the bar has
// entries; the menu is the bar, and its taps go where the bar's go.
let quickMenu = null;

function syncQuickHeader() {
  const button = document.getElementById('quick-switches-btn');
  const bar = renderQuickBar(document, { organizer: organizerData, pipelines, menu: true });
  const count = String(bar?.querySelectorAll('[data-pipeline-quick-entry]').length || 0);
  if (button && button.dataset.count !== count) {
    button.dataset.count = count;
    notifyHeaderActionsChanged();
  }
  if (quickMenu && bar) quickMenu.replaceChildren(bar);
  else if (quickMenu) closeQuickMenu();
}

function closeQuickMenu() {
  quickMenu?.remove();
  quickMenu = null;
  document.getElementById('quick-switches-btn')?.setAttribute('aria-expanded', 'false');
}

/** ⚡: opens the Quick switches under `anchor` (⚡ itself, or ︙ for its twin), or closes them. */
export function toggleQuickSwitchesMenu({ anchor = 'quick-switches-btn' } = {}) {
  if (quickMenu) return closeQuickMenu();
  addStyle();
  quickMenu = document.createElement('div');
  quickMenu.className = 'pipelines-quick-menu';
  quickMenu.setAttribute('role', 'dialog');
  quickMenu.setAttribute('aria-label', t('common.label.quickSwitches', 'Quick switches'));
  const at = document.getElementById(anchor)?.getBoundingClientRect();
  if (at) Object.assign(quickMenu.style, { top: `${Math.round(at.bottom + 4)}px`, right: `${Math.max(8, Math.round(window.innerWidth - at.right))}px` });
  quickMenu.addEventListener('click', (event) => {
    if (event.target instanceof Element) organizer.click(event.target);
  });
  document.body.append(quickMenu);
  document.getElementById('quick-switches-btn')?.setAttribute('aria-expanded', 'true');
  syncQuickHeader();
  quickMenu?.querySelector('button:not([disabled])')?.focus();
  // What it shows now, then the relay's current values.
  void loadList();
}

async function loadSchema() {
  if (schema) return schema;
  const answer = await request('GET', '/api/pipelines/schema');
  if (answer.ok) schema = answer.body;
  return schema;
}

// Loaded again with every editor open, as New Chat loads them with every open.
// Only the newest load counts, and only when it brought a catalog: a failed
// one keeps the lists an earlier one gave. Answers the new lists, or null.
let pickerLoads = 0;
async function loadPickerSource() {
  const mine = (pickerLoads += 1);
  const [catalog, copilot, openai, claude, claudeApi, claudeCloud, cursor, grok, deepseek, openaiApi, geminiApi] = await Promise.all([
    loadModelCatalog(), loadCopilotSettings(), loadOpenAISettings(), loadClaudeSettings(), loadClaudeApiSettings(),
    loadClaudeCloudSettings(), loadCursorSettings(), loadGrokSettings(), loadDeepSeekSettings(), loadOpenAIApiSettings(), loadGeminiApiSettings(),
  ].map((loading) => Promise.resolve(loading).catch(() => null)));
  if (mine !== pickerLoads) return null;
  // No catalog: the fields stay as they are (text boxes the first time).
  if (!catalog || !Array.isArray(catalog.models)) return null;
  return { catalog, settings: { copilot, openai, claude, claudeApi, claudeCloud, cursor, grok, deepseek, openaiApi, geminiApi } };
}

// A text box of the panel the person types in: the lists that arrive meanwhile
// are taken once it loses focus (a field commits on change, which comes
// first), so no repaint turns it into a list under the typing.
function typingInPanel() {
  const control = document.activeElement;
  return !!control && (control.tagName === 'INPUT' || control.tagName === 'TEXTAREA') && !!control.closest?.('.pipeline-props');
}

// Lists that came while someone typed in the panel or held the pointer on
// the canvas (a drag; a repaint would take the nodes from under it): taken
// by the next repaint when neither holds.
const pendingPicker = createPickerSourceHold();
let pointerHeld = false;

function takePendingPicker() {
  const source = pendingPicker.take({ latest: pickerLoads, busy: typingInPanel() || pointerHeld });
  if (source) pickerSource = source;
  return !!source;
}

async function createPipeline(key, title) {
  createError = '';
  const open = editor;
  const answer = await request('POST', '/api/pipelines', { key, ...(title ? { title } : {}) });
  if (!answer.ok) {
    createError = answer.error;
    renderNow();
    return;
  }
  creating = null;
  await loadList();
  // A pipeline opened meanwhile stays: the new one is in the list.
  if (editor !== open) return;
  await openPipeline(answer.body.pipelineId);
}

// ─── The editor ──────────────────────────────────────────────────────────────

function freshEditor(id) {
  return {
    id,
    pipeline: null,
    text: '',
    model: null,
    errors: [],
    problems: [],
    state: null,
    dirty: false,
    // What changed last: 'model' (canvas, panel) or 'text'; Save checks that one.
    lastEdit: null,
    saving: false,
    checking: false,
    checkSeq: 0,
    tab: 'canvas',
    selection: null,
    view: null,
    notice: '',
    conflict: null,
    history: { revisions: [], nextBefore: null, loading: false, failed: '', open: null },
    // The Scripts tab (pipeline-script-editor.mjs), and what this relay finds of each program (null: unknown).
    scripts: null,
    scriptPrograms: null,
    scriptPlatform: '',
    scriptWrites: 0,
    heardVersion: 0,
    // Counts each new draft model (a pop-out's edit names the one it was made on).
    draft: 0,
    // A pop-out: its editor's tab is read-only (a narrow screen).
    mainReadOnly: false,
  };
}

function takePipeline(pipeline) {
  editor.pipeline = pipeline;
  editor.text = pipeline.text;
  editor.model = pipeline.model ? withAutoLayout(pipeline.model, schema) : null;
  editor.draft += 1;
  editor.errors = pipeline.errors || [];
  editor.problems = pipeline.problems || [];
  editor.state = pipeline.state;
  editor.dirty = false;
  editor.conflict = null;
  if (editor.selection?.segment && !editor.model?.segments?.[editor.selection.segment]) editor.selection = null;
}

/** Opens a pipeline's editor (by id or key): the read's answer, or a refusal. */
export async function openPipeline(id, { tab = 'canvas', run = '', rev = null, baseRev = null, script = '', scriptRev = null } = {}) {
  const open = editor = freshEditor(String(id));
  // `rev`: History at that revision's diff (from `baseRev` when given); `script`: the Scripts tab at that script (and `scriptRev`).
  const revision = Number(rev) > 0 ? Number(rev) : null;
  const scriptId = String(script || '').trim();
  if (scriptId) tab = 'scripts';
  else if (revision) tab = 'history';
  editor.tab = run ? 'runs' : (PIPELINE_TABS.includes(tab) ? tab : 'canvas');
  renderNow();
  const [answer] = await Promise.all([request('GET', pipelineUrl(id)), loadSchema()]);
  if (editor !== open) return answer;
  if (!answer.ok) {
    editor = null;
    showTransientRelayNotice(notHereText(answer.code) || t('pipelines.editor.openFailed', 'The pipeline could not be opened: {error}', { error: answer.error }), 6000);
    renderNow();
    return answer;
  }
  editor.id = answer.body.pipeline.id;
  takePipeline(answer.body.pipeline);
  editor.view = initialView();
  renderNow();
  fitToCanvas();
  if (editor.tab === 'history') void loadHistory();
  if (editor.tab === 'history' && revision && !run) void openRevision(revision, { from: baseRev });
  if (editor.tab === 'triggers') void triggerActions.load();
  if (editor.tab === 'scripts') void scripts.load();
  if (editor.tab === 'scripts' && scriptId && !run) void scripts.openAt({ id: scriptId, rev: Number(scriptRev) > 0 ? Number(scriptRev) : null });
  void loadScriptPrograms();
  runs.reset(editor.id);
  if (run) runs.openRun(run, editor.pipeline);
  if (editor.tab === 'runs') runs.show(editor.pipeline);
  const opened = editor.id;
  const load = pickerLoads + 1;
  void loadPickerSource().then((source) => {
    if (!source) return;
    pendingPicker.hold(source, load);
    const take = () => {
      if (!pendingPicker.holds(load)) return;
      if (takePendingPicker()) {
        if (editor && editor.id === opened && editor.tab === 'canvas') renderNow();
        return;
      }
      if (!pendingPicker.holds(load)) return;
      // Taken when the typing or the drag ends, else by the next repaint
      // (a box taken away without a blur).
      const retry = () => setTimeout(take, 0);
      if (typingInPanel()) document.activeElement.addEventListener('blur', retry, { once: true });
      else if (pointerHeld) {
        globalThis.addEventListener('pointerup', retry, { once: true });
        globalThis.addEventListener('pointercancel', retry, { once: true });
      }
    };
    take();
  });
  return answer;
}

// What this relay finds of each program, for the panel's "Automatic (python3)";
// a relay without the route (404) or a failed call leaves plain "Automatic".
async function loadScriptPrograms() {
  const open = editor;
  const answer = await request('GET', '/api/pipelines/script-programs');
  if (editor !== open || !editor) return;
  editor.scriptPrograms = answer.ok && answer.body?.programs && typeof answer.body.programs === 'object' ? answer.body.programs : null;
  editor.scriptPlatform = answer.ok && typeof answer.body?.platform === 'string' ? answer.body.platform : '';
  if (editor.scriptPrograms && editor.tab === 'canvas' && !typingInPanel() && !pointerHeld) renderNow();
}

function initialView() {
  const host = document.getElementById('messages');
  const width = Math.max(320, (host?.clientWidth || 800) * (isNarrow() ? 1 : 0.62));
  const height = Math.max(320, Math.min(640, (globalThis.innerHeight || 800) * 0.7));
  return fitView(boxes(), width, height, { tools: toolsRoom() || TOOLS_GUESS });
}

// The canvas's tool buttons (top right): the corner they take from the
// drawing, so Fit keeps the graph clear of them. Null when not on screen.
const TOOLS_GUESS = { width: 200, height: 48 };
function toolsRoom() {
  const svg = document.querySelector('#messages .pipeline-canvas-svg')?.getBoundingClientRect?.();
  const tools = document.querySelector('#messages .pipeline-canvas-tools')?.getBoundingClientRect?.();
  if (!svg?.width || !tools?.width) return null;
  return { width: Math.max(0, svg.right - tools.left + 4), height: Math.max(0, tools.bottom - svg.top + 4) };
}

function boxes() {
  const model = (editor?.tab === 'runs' && runs.canvasModel()) || editor?.model;
  if (!model) return [];
  return [...layoutOf(model, schema).positions].map(([node, [x, y]]) => ({ x, y, ...nodeSize(model, schema, node) }));
}

// The view that shows every node, for the canvas as it is on the screen now.
function fitToCanvas() {
  const surface = document.querySelector('#messages .pipeline-canvas-svg');
  const rect = surface?.getBoundingClientRect?.();
  if (!editor || !rect?.width || !rect?.height) return;
  editor.view = fitView(boxes(), rect.width, rect.height, { tools: toolsRoom() });
  renderNow();
}

function backToList() {
  if (unsaved() && !globalThis.confirm?.(leaveEditorText())) return;
  editor = null;
  clearTimeout(textTimer);
  renderNow();
  void loadList();
}

/** Back on a pipeline's editor: the list; the view stays open. */
export function closePipelineEditor() {
  if (active && editor) backToList();
}

export function isPipelineEditorOpen() {
  return !!(active && editor);
}

// The canvas or the panel changed the model: show it now, write it as text.
function changeModel(next, { selection } = {}) {
  if (!editor || !next) return;
  if (popout) return popoutEdit(next, selection);
  editor.model = next;
  editor.draft += 1;
  editor.dirty = true;
  editor.lastEdit = 'model';
  if (selection !== undefined) editor.selection = selection;
  renderNow();
  void checkDraft({ model: next, base: editor.text });
}

// True when the check answered (its text, model and errors are the editor's now).
// A late answer acts only on the editor that asked: another pipeline, or the
// same one opened again meanwhile, is a new editor (`editor !== open`).
async function checkDraft(payload) {
  const open = editor;
  const seq = ++editor.checkSeq;
  editor.checking = true;
  // Checked against this pipeline's scripts (an unknown or empty one is a problem).
  const answer = await request('POST', '/api/pipelines/check', { ...payload, pipeline: open.id });
  if (editor !== open || seq !== editor.checkSeq) return false;
  editor.checking = false;
  if (!answer.ok) {
    editor.notice = t('pipelines.editor.checkFailed', 'The change could not be checked: {error}', { error: answer.error });
    renderNow();
    return false;
  }
  const result = answer.body;
  editor.notice = '';
  // From a model: its text. From the text: never written back (newer typing may be there).
  if (payload.model !== undefined && typeof result.text === 'string') editor.text = result.text;
  editor.errors = result.errors || [];
  editor.problems = result.problems || [];
  // From the text: its model (the canvas follows); a text that does not read keeps the last good one.
  if (payload.text !== undefined && result.model) {
    editor.model = withAutoLayout(result.model, schema);
    editor.draft += 1;
  }
  if (payload.model !== undefined && result.model) editor.model = result.model;
  if (editor.selection?.segment && !editor.model?.segments?.[editor.selection.segment]) editor.selection = null;
  renderNow();
  return true;
}

function textEdited(value) {
  if (!editor || isNarrow()) return;
  editor.text = value;
  editor.dirty = true;
  editor.lastEdit = 'text';
  clearTimeout(textTimer);
  textTimer = setTimeout(() => { if (editor) void checkDraft({ text: editor.text }); }, TEXT_CHECK_MS);
}

async function save({ state = editor.state } = {}) {
  if (!editor || editor.saving) return;
  const open = editor;
  clearTimeout(textTimer);
  // The text as it is now, checked: a check still out is overtaken by this one.
  // Unchecked, a canvas or panel change has no text yet: nothing is saved.
  const checked = !editor.dirty || await checkDraft(editor.lastEdit === 'model' && editor.model ? { model: editor.model, base: editor.text } : { text: editor.text });
  if (editor !== open) return;
  if (!checked) {
    editor.notice = t('pipelines.editor.notSavedBecause', 'Not saved. {reason}', { reason: editor.notice || t('pipelines.editor.newerCheck', 'A newer change is being checked; save again.') });
    renderNow();
    return;
  }
  if (editor.errors.length) return;
  editor.saving = true;
  renderNow();
  const id = editor.id;
  const answer = await request('PATCH', pipelineUrl(id), { text: editor.text, state, version: editor.pipeline.version });
  if (editor !== open) return;
  editor.saving = false;
  if (!answer.ok) {
    if (answer.code === 'PIPELINE_CONFLICT') editor.conflict = { text: conflictText(answer.details), keep: true };
    else editor.notice = t('pipelines.editor.notSaved', 'Not saved: {error}', { error: answer.error });
    renderNow();
    settleRefusal(editor, answer);
    return;
  }
  // Our own revision: its socket event is no conflict.
  editor.pipeline = { ...editor.pipeline, version: answer.body.version, state: answer.body.state };
  editor.dirty = false;
  editor.notice = answer.body.unchanged ? t('pipelines.editor.nothingToSave', 'Nothing to save.') : t('pipelines.editor.saved', 'Saved as revision {version}.', { version: answer.body.version });
  await reload({ keepNotice: true });
}

// A script write of the Scripts tab: its own socket event is no change from
// elsewhere (a rename makes a pipeline revision too). A revision heard while
// it runs waits for its answer: one past the rename's own is from elsewhere.
async function scriptWrite(run) {
  const open = editor;
  if (!open) return run();
  open.scriptWrites += 1;
  let answer = null;
  try {
    answer = await run();
    return answer;
  } finally {
    open.scriptWrites -= 1;
    const own = Number(answer?.body?.pipelineRev);
    if (editor === open && open.pipeline && own > Number(open.pipeline.version)) open.pipeline = { ...open.pipeline, version: own };
    // The pipeline's own Save still out: its event is among the heard ones, weighed once it answers.
    if (!open.scriptWrites && !open.saving) settleHeardRevision(open);
  }
}

function settleHeardRevision(open) {
  const heard = Number(open.heardVersion);
  open.heardVersion = 0;
  if (editor !== open || !open.pipeline || !(heard > Number(open.pipeline.version))) return;
  // A banner already up (a refusal's) stays, with its Keep mine or without; it names the newer revision.
  if (open.conflict) {
    open.conflict = { ...open.conflict, text: conflictText({ version: heard, by: null }) };
    renderNow();
  } else if (open.dirty) {
    open.conflict = { text: conflictText({ version: heard, by: null }), keep: true };
    renderNow();
  } else {
    void reload();
  }
}

// A refused write of this editor weighs what it heard while it was out. A
// conflict's banner names the server's revision: one heard up to it is that
// one, dropped; one heard after it, or after another refusal, is weighed
// once no script write is out.
function settleRefusal(open, answer) {
  if (answer.code === 'PIPELINE_CONFLICT' && !(open.heardVersion > Number(answer.details?.version))) open.heardVersion = 0;
  if (!open.scriptWrites) settleHeardRevision(open);
}

// A script was made, saved, renamed, deleted or restored: the pipeline's
// problems change with it, and a rename rewrote its text (its new revision
// is ours). Unsaved text is checked again instead of read again.
function scriptsChanged({ pipelineVersion = null } = {}) {
  if (!editor?.pipeline) return;
  if (Number(pipelineVersion) > Number(editor.pipeline.version)) editor.pipeline = { ...editor.pipeline, version: Number(pipelineVersion) };
  if (!editor.dirty) {
    void reload({ keepNotice: true });
    return;
  }
  void checkDraft(editor.lastEdit === 'model' && editor.model ? { model: editor.model, base: editor.text } : { text: editor.text });
}

async function reload({ keepNotice = false } = {}) {
  if (!editor) return;
  const open = editor;
  const answer = await request('GET', pipelineUrl(open.id));
  if (editor !== open) return;
  // A pop-out linked again meanwhile: that tab's draft is newer than the saved revision.
  if (linked()) return;
  if (!answer.ok) {
    editor.notice = notHereText(answer.code) || t('pipelines.editor.reloadFailed', 'Could not load it again: {error}', { error: answer.error });
    renderNow();
    return;
  }
  const notice = keepNotice ? editor.notice : '';
  takePipeline(answer.body.pipeline);
  editor.notice = notice;
  if (editor.tab === 'history') await loadHistory();
  renderNow();
}

// A write of this editor: its own socket event may come before the answer,
// and is no change from elsewhere (notePipelinesChanged parks what it hears
// while it runs; a refusal weighs it, an answer reads the pipeline again).
async function ownWrite(run) {
  const open = editor;
  open.saving = true;
  renderNow();
  try {
    return await run();
  } finally {
    open.saving = false;
  }
}

// The owner's "Agents may run and control": the relay's answer is what shows.
async function setAgentsMayRun(id) {
  if (!editor?.pipeline || editor.pipeline.id !== id || editor.agentAccessBusy) return;
  const on = editor.pipeline.agentsMayRun !== true;
  const open = editor;
  editor.agentAccessBusy = true;
  renderNow();
  const answer = await request('POST', pipelineUrl(id, '/agents-may-run'), { on });
  if (editor !== open) return;
  editor.agentAccessBusy = false;
  if (answer.ok) takeAgentAccess(answer.body);
  else editor.notice = on ? t('pipelines.editor.agentsMayRunStaysOff', 'Agents may run and control stays off: {error}', { error: answer.error || refusedText() }) : t('pipelines.editor.agentsMayRunStaysOn', 'Agents may run and control stays on: {error}', { error: answer.error || refusedText() });
  renderNow();
}

// The owner's "Agent edits keep agents may run": the relay's answer is what shows.
async function setAgentEditsKeep(id) {
  if (!editor?.pipeline || editor.pipeline.id !== id || editor.agentAccessBusy) return;
  const on = editor.pipeline.agentEditsKeep !== true;
  const open = editor;
  editor.agentAccessBusy = true;
  renderNow();
  const answer = await request('POST', pipelineUrl(id, '/agent-edits-keep'), { on });
  if (editor !== open) return;
  editor.agentAccessBusy = false;
  if (answer.ok) takeAgentAccess(answer.body);
  else editor.notice = on ? t('pipelines.editor.agentEditsKeepStaysOff', 'Agent edits keep agents may run stays off: {error}', { error: answer.error || refusedText() }) : t('pipelines.editor.agentEditsKeepStaysOn', 'Agent edits keep agents may run stays on: {error}', { error: answer.error || refusedText() });
  renderNow();
}

// The owner's pause switch on the pipeline's page: no revision; the relay's answer is what shows.
async function setOwnerPause(id) {
  if (!editor?.pipeline || editor.pipeline.id !== id || editor.agentAccessBusy) return;
  const on = !(Array.isArray(editor.pipeline.pausedBy) && editor.pipeline.pausedBy.includes('switch'));
  const open = editor;
  editor.agentAccessBusy = true;
  renderNow();
  const answer = await request('POST', pipelineUrl(id, '/pause'), { on });
  if (editor !== open) return;
  editor.agentAccessBusy = false;
  if (answer.ok) takePause(answer.body);
  else editor.notice = on ? t('pipelines.editor.notPaused', 'Not paused: {error}', { error: answer.error || refusedText() }) : t('pipelines.editor.stillPaused', 'Still paused: {error}', { error: answer.error || refusedText() });
  renderNow();
}

function takePause(detail) {
  if (!editor?.pipeline || detail?.pipelineId !== editor.pipeline.id || typeof detail.paused !== 'boolean') return;
  editor.pipeline = { ...editor.pipeline, paused: detail.paused, pausedBy: Array.isArray(detail.pausedBy) ? detail.pausedBy : [] };
}

// An answer or a socket event of either owner switch: what it carries is what shows.
function takeAgentAccess(detail) {
  if (!editor?.pipeline || detail?.pipelineId !== editor.pipeline.id) return;
  const access = typeof detail.agentsMayRun === 'boolean';
  const keep = typeof detail.agentEditsKeep === 'boolean';
  if (!access && !keep) return;
  const next = { ...editor.pipeline };
  if (access) {
    next.agentsMayRun = detail.agentsMayRun;
    if (detail.agentsMayRunChange) next.agentsMayRunChange = detail.agentsMayRunChange;
  }
  if (keep) {
    next.agentEditsKeep = detail.agentEditsKeep;
    if (detail.agentEditsKeepChange) next.agentEditsKeepChange = detail.agentEditsKeepChange;
  }
  // A socket event carries the whole state: no card flag means the card is gone.
  if (access && keep) {
    if (detail.agentsMayRunCard === true) next.agentsMayRunCard = true;
    else delete next.agentsMayRunCard;
  } else if (access && detail.agentsMayRun === true) {
    delete next.agentsMayRunCard;
  }
  editor.pipeline = next;
}

async function deletePipeline() {
  if (!editor) return;
  const name = editor.pipeline?.key || editor.id;
  if (!globalThis.confirm?.(t('pipelines.editor.confirmDelete', 'Delete pipeline {name}? It is kept with its history, and its key is free again.', { name }))) return;
  const open = editor;
  const id = editor.id;
  const answer = await ownWrite(() => request('DELETE', pipelineUrl(id, `?version=${encodeURIComponent(editor.pipeline.version)}`)));
  // Another pipeline opened meanwhile keeps its editor: only the notice and the list.
  // The deleted one opened again closes: it is gone.
  const still = editor?.id === id;
  if (!answer.ok) {
    if (editor !== open) return;
    if (answer.code === 'PIPELINE_CONFLICT') editor.conflict = { text: conflictText(answer.details), keep: true };
    else editor.notice = t('pipelines.editor.notDeleted', 'Not deleted: {error}', { error: answer.error });
    renderNow();
    settleRefusal(editor, answer);
    return;
  }
  if (still) editor = null;
  showTransientRelayNotice(t('pipelines.editor.deleted', 'Pipeline {name} was deleted.', { name }), 5000);
  await loadList();
}

async function mirrorAction(kind) {
  if (!editor || editor.dirty && !globalThis.confirm?.(t('pipelines.editor.confirmLoseChanges', 'Your unsaved changes are lost. Go on?'))) return;
  const open = editor;
  const answer = await ownWrite(() => request('POST', pipelineUrl(open.id, `/mirror/${kind}`), { version: editor.pipeline.version }));
  if (editor !== open) return;
  if (!answer.ok) {
    if (answer.code === 'PIPELINE_CONFLICT') editor.conflict = { text: conflictText(answer.details), keep: false };
    else editor.notice = t('pipelines.editor.mirrorFailed', 'The mirror file: {error}', { error: answer.error });
    renderNow();
    settleRefusal(editor, answer);
    return;
  }
  if (Number(answer.body.version) > Number(editor.pipeline.version)) editor.pipeline = { ...editor.pipeline, version: answer.body.version };
  editor.notice = kind === 'import' ? t('pipelines.editor.mirrorImported', 'Imported from the mirror file.') : t('pipelines.editor.mirrorWritten', 'The mirror file was overwritten.');
  await reload({ keepNotice: true });
}

function renameSelected(key) {
  const from = editor?.selection?.segment;
  if (!from) return;
  try {
    changeModel(renameSegment(editor.model, from, key), { selection: { segment: key } });
  } catch (error) {
    showTransientRelayNotice(error.message, 5000);
  }
}

const wiresText = (count) => tp('pipelines.editor.wires', { one: '{count} wire', other: '{count} wires' }, { count });

function deleteSelected() {
  const key = editor?.selection?.segment;
  if (!key) return;
  const { model, wires, routes } = removeSegment(editor.model, key);
  const extra = fmtList([wires ? wiresText(wires) : '', routes ? tp('pipelines.editor.routes', { one: '{count} route', other: '{count} routes' }, { count: routes }) : ''].filter(Boolean));
  const ask = extra
    ? t('pipelines.editor.confirmDeleteSegmentWith', 'Delete segment {key} with {extra} to it?', { key, extra })
    : t('pipelines.editor.confirmDeleteSegment', 'Delete segment {key}?', { key });
  if (!globalThis.confirm?.(ask)) return;
  changeModel(model, { selection: null });
}

// Remove on a control: when wires or gates go with it, asked first, as a segment's delete is.
function removeControlAsked(key) {
  const { model, wires, gates } = removeControl(editor.model, key);
  const extra = fmtList([wires ? wiresText(wires) : '', gates ? tp('pipelines.editor.gates', { one: '{count} wait_control gate', other: '{count} wait_control gates' }, { count: gates }) : ''].filter(Boolean));
  const ask = gates
    ? t('pipelines.editor.confirmRemoveControlGates', 'Remove control {key} with {extra} on it? The gates are left without a control until you pick one.', { key, extra })
    : t('pipelines.editor.confirmRemoveControl', 'Remove control {key} with {extra} on it?', { key, extra });
  if (extra && !globalThis.confirm?.(ask)) return;
  changeModel(model);
}

// ─── The history ─────────────────────────────────────────────────────────────

async function loadHistory({ before = null } = {}) {
  if (!editor) return;
  const open = editor;
  editor.history.loading = true;
  renderNow();
  const answer = await request('GET', pipelineUrl(open.id, `/revisions${before ? `?before=${encodeURIComponent(before)}` : ''}`));
  if (editor !== open) return;
  editor.history.loading = false;
  if (!answer.ok) {
    editor.history.failed = answer.error;
  } else {
    editor.history.failed = '';
    editor.history.revisions = before ? [...editor.history.revisions, ...answer.body.revisions] : answer.body.revisions;
    editor.history.nextBefore = answer.body.nextBefore;
  }
  renderNow();
}

async function openRevision(rev, { from = null } = {}) {
  if (!editor) return;
  if (editor.history.open?.rev === rev) {
    editor.history.open = null;
    renderNow();
    return;
  }
  const open = editor;
  editor.history.open = { rev, loading: true };
  renderNow();
  const since = Number(from) > 0 ? `?from=${Number(from)}` : '';
  const answer = await request('GET', pipelineUrl(open.id, `/revisions/${encodeURIComponent(rev)}${since}`));
  if (editor !== open || editor.history.open?.rev !== rev) return;
  editor.history.open = answer.ok ? { rev, diff: answer.body.revision.diff, text: answer.body.revision.text, from: answer.body.revision.from || null } : { rev, failed: answer.error };
  renderNow();
}

async function revertTo(rev) {
  if (!editor || !globalThis.confirm?.(t('pipelines.editor.confirmRevert', 'Revert to revision {rev}? This makes a new revision with its text.', { rev }))) return;
  const open = editor;
  const answer = await ownWrite(() => request('POST', pipelineUrl(open.id, '/revert'), { rev, version: editor.pipeline.version }));
  if (editor !== open) return;
  if (!answer.ok) {
    if (answer.code === 'PIPELINE_CONFLICT') editor.conflict = { text: conflictText(answer.details), keep: false };
    else editor.notice = t('pipelines.editor.notReverted', 'Not reverted: {error}', { error: answer.error });
    renderNow();
    settleRefusal(editor, answer);
    return;
  }
  // Our own revision: its socket event is no change from elsewhere.
  editor.pipeline = { ...editor.pipeline, version: answer.body.version };
  editor.notice = t('pipelines.editor.reverted', 'Reverted to revision {rev} (now revision {version}).', { rev, version: answer.body.version });
  editor.history.open = null;
  await reload({ keepNotice: true });
}

// ─── Opening and leaving ─────────────────────────────────────────────────────

/**
 * Before another view or a transcript takes the view's place: false when the
 * owner keeps an editor with unsaved changes (asked as Back asks).
 */
export function mayLeavePipelinesView() {
  if (!active || !unsaved()) return true;
  if (!globalThis.confirm?.(leaveEditorText())) return false;
  // Asked once: the leave that follows (the transcript opened on the way) does not ask again.
  editor.dirty = false;
  if (editor.scripts?.current) editor.scripts.current.dirty = false;
  return true;
}

export function leavePipelinesView() {
  if (!active) return false;
  active = false;
  editor = null;
  creating = null;
  runs.reset('');
  clearTimeout(textTimer);
  syncOverlayInert();
  document.body.classList.remove('pipelines-view-active', 'pipeline-editor-open');
  document.getElementById('input-area')?.removeAttribute('hidden');
  document.getElementById('pending-question-banner')?.removeAttribute('hidden');
  syncButton();
  window.renderConvList?.();
  return true;
}

async function showNothingOpen() {
  const { clearOpenConversation } = await import('./journal-view.js');
  clearOpenConversation({ history: false });
}

/**
 * Opens the Pipelines view, or leaves it for the conversation it was opened
 * from (else `returnTo`). `focus` (a pipeline's id or key) opens its editor.
 */
export async function togglePipelinesView({ returnTo = '', focus = '', run = '', rev = null, baseRev = null, script = '', scriptRev = null } = {}) {
  const focusId = String(focus || '').trim();
  // With focus and rev (or script): that revision's diff (an Inbox card's Show diff), from baseRev when given.
  const at = { rev, baseRev, script, scriptRev };
  // With focus: that run of it, in the Runs tab (a session's pipeline pill).
  const runId = String(run || '').trim();
  let cameFrom = '';
  closeQuickMenu();
  if (active && !viewShown()) {
    cameFrom = previousConversationId;
    leavePipelinesView();
  }
  if (active && focusId) {
    // Another pipeline (or run) replaces the editor: its unsaved changes are asked about first.
    if (!mayLeavePipelinesView()) return null;
    return openPipeline(focusId, { run: runId, ...at });
  }
  if (active) {
    if (!mayLeavePipelinesView()) return null;
    const restoreId = previousConversationId || String(returnTo || '').trim();
    previousConversationId = '';
    const opening = restoreId ? window.openConversation?.(restoreId, { restoreScroll: true }) : null;
    leavePipelinesView();
    await opening;
    if (!restoreId) await showNothingOpen();
    return null;
  }
  addStyle();
  previousConversationId = String(currentConvId || '').trim() || cameFrom;
  active = true;
  setCurrentConv(null);
  window.renderConvList?.();
  if (previousConversationId) localStorage.setItem('copilot_last_conv', previousConversationId);
  document.body.classList.add('pipelines-view-active');
  document.getElementById('pending-question-banner')?.setAttribute('hidden', '');
  document.getElementById('input-area')?.setAttribute('hidden', '');
  for (const id of ['chat-title-cwd', 'chat-title-session-usage']) {
    const node = document.getElementById(id);
    if (node) {
      node.textContent = '';
      node.hidden = true;
    }
  }
  syncButton();
  const host = document.getElementById('messages');
  if (host) host.scrollTop = 0;
  document.getElementById('sidebar')?.classList.remove('open');
  document.getElementById('sidebar-overlay')?.classList.remove('visible');
  renderNow();
  void loadSchema();
  if (focusId) {
    void loadList();
    return openPipeline(focusId, { run: runId, ...at });
  }
  await loadList();
  return null;
}

/** Back, Escape and the other closers: leave it if it is open. */
export function closePipelinesView({ returnTo = '' } = {}) {
  if (active) void togglePipelinesView({ returnTo });
}

/** Boot, last: `?pipeline=<id or key>` opens that pipeline's editor; the parameter leaves the address first. */
export async function openPipelineFromAddress({ location = window.location, history = window.history } = {}) {
  const { pipelineId, runId, canvas, cleanedPath } = readPipelineDeepLink(location?.href);
  // A pop-out keeps its address: loaded again, it is the pop-out again.
  if (cleanedPath !== null && !canvas) history?.replaceState?.(history?.state ?? null, document.title, cleanedPath);
  if (!pipelineId || IS_SHARED_VIEW || !window.togglePipelinesView) return false;
  if (canvas) {
    popout = { run: runId };
    document.body.classList.add('pipeline-popout');
  }
  await window.togglePipelinesView({ focus: pipelineId });
  // `&run=`: that run, in the Runs tab of the editor just opened.
  if (runId && editor?.pipeline) {
    editor.tab = 'runs';
    runs.openRun(runId, editor.pipeline);
  }
  return true;
}

/**
 * Socket (pipelines_changed): a pipeline of this relay changed. The list
 * reloads; an open editor with nothing unsaved loads the new revision, one
 * with unsaved changes shows the conflict banner. The engine's run edges
 * (action 'run') are not revisions; they reload the list for its run facts.
 */
export function notePipelinesChanged(detail) {
  if (!active) return;
  flips.noteChange(detail);
  scripts.noteChange(detail);
  // A write of this editor out (a script write, Save, Revert, the mirror, Delete): weighed once it answers.
  if (editor?.pipeline && (editor.scriptWrites || editor.saving) && isNewRevision(detail, editor.pipeline)) {
    editor.heardVersion = Math.max(Number(editor.heardVersion) || 0, Number(detail.version));
  } else if (editor?.pipeline && isNewRevision(detail, editor.pipeline) && !linked()) {
    if (editor.dirty) {
      editor.conflict = { text: conflictText({ version: detail.version, by: null }), keep: true };
      renderNow();
    } else {
      void reload();
    }
  }
  if (editor?.pipeline) runs.noteChange(detail, editor.pipeline);
  if ((detail?.action === 'pause' || detail?.action === 'resume') && editor?.pipeline && !editor.agentAccessBusy) {
    takePause(detail);
    renderNow();
  }
  if (detail?.action === 'agents_may_run' && editor?.pipeline && !editor.agentAccessBusy) {
    takeAgentAccess(detail);
    renderNow();
  }
  // A flip's event carries the switches: no list load (its repaint would take the focused switch's node).
  if (detail?.action === 'control') return;
  clearTimeout(changeTimer);
  changeTimer = setTimeout(() => { if (active) void loadList(); }, CHANGE_DEBOUNCE_MS);
}

// ─── Boot ────────────────────────────────────────────────────────────────────

function onClick(event) {
  if (!active || !(event.target instanceof Element)) return;
  const target = event.target;
  const host = document.getElementById('messages');
  if (!host?.contains(target)) return;
  const hit = (selector) => target.closest(selector);
  let node;
  if (!editor && organizer.click(target)) {
    // The organizer's: chips, pins, tags, the Quick switches bar, a row's Agents may run.
  } else if ((node = hit('[data-pipeline-control]'))) {
    void flips.flip(node.dataset.pipelineControlOf, node.dataset.pipelineControl);
  } else if ((node = hit('[data-pipeline-agents-may-run]'))) {
    void setAgentsMayRun(node.dataset.pipelineAgentsMayRun);
  } else if ((node = hit('[data-pipeline-pause]'))) {
    void setOwnerPause(node.dataset.pipelinePause);
  } else if ((node = hit('[data-pipeline-agent-edits-keep]'))) {
    void setAgentEditsKeep(node.dataset.pipelineAgentEditsKeep);
  } else if ((node = hit('[data-pipeline-new]'))) {
    creating = { key: '', title: '' };
    createError = '';
    renderNow();
  } else if ((node = hit('[data-pipeline-new-cancel]'))) {
    creating = null;
    createError = '';
    renderNow();
  } else if ((node = hit('[data-pipeline-back]'))) {
    backToList();
  } else if ((node = hit('[data-pipeline-tab]'))) {
    editor.tab = node.dataset.pipelineTab;
    renderNow();
    if (editor.tab === 'history') void loadHistory();
    if (editor.tab === 'triggers') void triggerActions.load();
    if (editor.tab === 'scripts') void scripts.load();
    if (editor.tab === 'runs') runs.show(editor.pipeline);
  } else if (triggerActions.click(hit)) {
    // Run…, its Close, and the hooks' actions.
  } else if (editor && scripts.click(hit)) {
    // The Scripts tab's: a script, New, Rename, Delete, Save, its history.
  } else if (editor && (node = hit('[data-run-script]'))) {
    // A step's script in a run: the Scripts tab at the revision the run used.
    editor.tab = 'scripts';
    renderNow();
    void scripts.openAt({ id: node.dataset.runScript, rev: Number(node.dataset.runScriptRev) || null });
  } else if ((node = hit('[data-pipeline-save]'))) {
    void save();
  } else if ((node = hit('[data-pipeline-state]'))) {
    void save({ state: node.dataset.pipelineState });
  } else if ((node = hit('[data-pipeline-discard]'))) {
    void reload();
  } else if ((node = hit('[data-pipeline-delete]'))) {
    void deletePipeline();
  } else if ((node = hit('[data-pipeline-reload]'))) {
    void reload();
  } else if ((node = hit('[data-pipeline-keep-mine]'))) {
    // Keep editing; the next Save is against the newest revision (theirs is in the history).
    const open = editor;
    void request('GET', pipelineUrl(open.id)).then((answer) => {
      if (editor !== open || !answer.ok) return;
      editor.pipeline = { ...answer.body.pipeline };
      editor.conflict = null;
      editor.notice = t('pipelines.editor.keepMine', 'Saving now replaces revision {version}; it stays in the history.', { version: answer.body.pipeline.version });
      renderNow();
    });
  } else if ((node = hit('[data-pipeline-mirror]'))) {
    void mirrorAction(node.dataset.pipelineMirror);
  } else if ((node = hit('[data-pipeline-rev]'))) {
    void openRevision(Number(node.dataset.pipelineRev));
  } else if ((node = hit('[data-pipeline-revert]'))) {
    void revertTo(Number(node.dataset.pipelineRevert));
  } else if ((node = hit('[data-pipeline-older]'))) {
    void loadHistory({ before: Number(node.dataset.pipelineOlder) });
  } else if ((node = hit('[data-pipeline-line]'))) {
    const area = host.querySelector('[data-pipeline-text]');
    if (!area) return;
    const { start, end } = lineRange(area.value, Number(node.dataset.pipelineLine));
    area.focus();
    area.setSelectionRange(start, end);
    const line = Number(node.dataset.pipelineLine) || 1;
    if (area.parentElement) area.parentElement.scrollTop = Math.max(0, (line - 4) * 20);
  } else if (editor?.tab === 'runs' && runs.handleClick(target, editor.pipeline)) {
    // The run viewer's: a run, a step, a log, Open session.
  } else if (!editor && (node = hit('.pipeline-row[data-pipeline-id]'))) {
    if (hit('a, button, input, select, textarea')) return;
    void openPipeline(node.dataset.pipelineId);
  } else {
    return;
  }
  event.preventDefault();
}

function bindHost() {
  const host = document.getElementById('messages');
  if (hostBound || !host) return;
  hostBound = true;
  host.addEventListener('click', onClick);
  host.addEventListener('keydown', (event) => {
    if (active && editor?.tab === 'runs' && runs.handleKey(event, editor.pipeline)) return;
    if (active && editor?.tab === 'scripts' && scripts.key(event)) return;
    if (active && !editor && organizer.keydown(event)) return event.preventDefault();
    // A row opens on Enter or Space, not when they reach a switch, a button or a field in it.
    const own = event.target instanceof Element && !event.target.closest('[data-pipeline-control], button, input, select, textarea');
    const row = active && !editor && own ? event.target.closest('.pipeline-row[data-pipeline-id]') : null;
    if (row && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      void openPipeline(row.dataset.pipelineId);
    }
  });
  host.addEventListener('submit', (event) => {
    const own = active && editor && event.target instanceof Element ? event.target.closest('form') : null;
    if (own && triggerActions.submit(own)) return event.preventDefault();
    if (own && scripts.submit(own)) return event.preventDefault();
    const form = active && event.target instanceof Element ? event.target.closest('[data-pipeline-new-form]') : null;
    if (!form) return;
    event.preventDefault();
    const key = String(form.elements.key?.value || '').trim().toLowerCase();
    const title = String(form.elements.title?.value || '').trim();
    creating = { key, title };
    void createPipeline(key, title);
  });
  host.addEventListener('change', (event) => {
    if (active && !editor && event.target instanceof Element) organizer.change(event.target);
  });
  host.addEventListener('dragstart', (event) => { if (active && !editor) organizer.dragstart(event); });
  host.addEventListener('dragover', (event) => { if (active && !editor) organizer.dragover(event); });
  host.addEventListener('drop', (event) => { if (active && !editor) organizer.drop(event); });
  // `/` puts the cursor in the overview's search.
  document.addEventListener('keydown', (event) => { if (active && !editor) organizer.slash(event, host); });
  host.addEventListener('input', (event) => {
    if (active && !editor && event.target instanceof Element && organizer.input(event.target)) return;
    if (active && editor && event.target instanceof Element && event.target.matches('[data-pipeline-text]')) textEdited(event.target.value);
    else if (active && editor && event.target instanceof Element && scripts.input(event.target)) return;
    else if (active && editor && event.target instanceof Element) triggerActions.input(event.target);
  });
  // A pointer held on the canvas or the palette: a drag (see takePendingPicker).
  // Let go is seen first (capture on the window), so the repaint it brings takes the lists.
  host.addEventListener('pointerdown', (event) => {
    if (event.target instanceof Element && event.target.closest('.pipeline-canvas-svg, .pipeline-palette-item')) pointerHeld = true;
  }, true);
  for (const type of ['pointerup', 'pointercancel']) {
    globalThis.addEventListener(type, () => {
      pointerHeld = false;
      // After the drag's own let go (its edit counts first): a state older than that edit is dropped.
      if (heldState) setTimeout(() => { const held = heldState; heldState = null; if (held) popoutHeard(held); }, 0);
    }, true);
  }
  // The hover card: the editor's segment, or the open run's with its step.
  bindHoverCard(host, (node) => {
    if (!editor?.pipeline) return null;
    if (editor.tab === 'runs') return runs.cardFacts(node, schema);
    if (editor.tab !== 'canvas' || !editor.model) return null;
    return segmentCardFacts({ model: editor.model, schema, node, problems: editor.problems });
  });
  bindCanvas(host, () => (editor?.view ? canvasState() : { view: { x: 0, y: 0, k: 1 }, readOnly: true, positionOf: () => null }), {
    onView: (view) => {
      if (!editor) return;
      editor.view = view;
      renderNow();
    },
    onFit: (width, height) => {
      if (!editor) return;
      editor.view = fitView(boxes(), width, height, { tools: toolsRoom() });
      renderNow();
    },
    onSelect: (selection) => {
      if (!editor) return;
      if (editor.tab === 'runs') return runs.selectSegment(selection?.segment);
      editor.selection = selection;
      renderNow();
      if (linked()) canvasLink?.post('select', { selection }, popLink.main);
    },
    onMove: (node, at) => {
      if (!editor?.model || canvasState().readOnly) return;
      changeModel(moveNode(editor.model, node, at));
    },
    // Only on these two buttons: positions written by hand stay until then.
    // Every press takes its button's next seed. The seeds live with the open
    // editor only; the positions are saved as usual.
    onArrange: () => {
      if (!editor?.model || canvasState().readOnly) return;
      const again = arrangeAgain(editor.model, schema, editor.arrangeSeed || 0);
      editor.arrangeSeed = again.seed;
      if (again.found) changeModel(again.model);
      else showTransientRelayNotice(t('pipelines.editor.arrangeNone', 'Arrange found no other order of the columns; press it again to try more.'), 6000);
      fitToCanvas();
    },
    // Arrange+: the placement whose lines run clear of the cards, another one at every press.
    onArrangePlus: () => {
      if (!editor?.model || canvasState().readOnly) return;
      const again = arrangeAgain(editor.model, schema, editor.clearSeed || 0, { clear: true });
      editor.clearSeed = again.seed;
      if (!again.found) {
        showTransientRelayNotice(t('pipelines.editor.arrangePlusNone', 'Arrange+ found no other placement with the lines as clear as now; press it again to try more.'), 6000);
        return;
      }
      changeModel(again.model);
      fitToCanvas();
    },
    onConnect: (from, to) => {
      if (!editor?.model || canvasState().readOnly) return;
      const check = checkWire(editor.model, schema, from, to);
      if (!check.ok) {
        showTransientRelayNotice(t('pipelines.editor.notWired', 'Not wired: {reason}', { reason: check.reason }), 6000);
        return;
      }
      changeModel(connectWire(editor.model, schema, from, to), { selection: { wire: { node: to.node, port: check.name } } });
    },
    onRemoveSelectedWire: () => {
      const wire = editor?.selection?.wire;
      if (!wire || canvasState().readOnly) return;
      changeModel(disconnectWire(editor.model, wire.node, wire.port), { selection: null });
    },
    onAdd: (type, at) => {
      if (!editor?.model || canvasState().readOnly) return;
      const { model, key } = addSegment(editor.model, schema, type, at);
      // A script segment starts as a script of this pipeline, not a placeholder command.
      if (type === 'script') model.segments[key] = scriptSegmentStart(model.segments[key], scripts.list());
      changeModel(model, { selection: { segment: key } });
      // Added by a tap: it goes next to the others, and the view follows so it shows.
      if (!at) fitToCanvas();
    },
    onWindowTool: (action) => {
      if (action === 'popout') openCanvasWindow();
      else setFullCanvas(action === 'full-screen');
    },
  });
  // Escape ends the full screen first (the browser's own full screen ends by itself).
  globalThis.addEventListener('keydown', (event) => {
    if (!fullCanvas || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    setFullCanvas(false);
  }, true);
  document.addEventListener('fullscreenchange', () => {
    if (!fullCanvas) return;
    if (document.fullscreenElement) wentFull = true;
    else if (wentFull) return setFullCanvas(false);
    fitToCanvas();
  });
  document.addEventListener('keydown', (event) => {
    if (!active || !editor || isNarrow() || event.key !== 'Delete' && event.key !== 'Backspace') return;
    if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (editor.tab !== 'canvas' || canvasState().readOnly) return;
    if (editor.selection?.wire) {
      event.preventDefault();
      changeModel(disconnectWire(editor.model, editor.selection.wire.node, editor.selection.wire.port), { selection: null });
    } else if (editor.selection?.segment) {
      event.preventDefault();
      deleteSelected();
    }
  });
}

/** Boot: the header button follows what fills the transcript's place. */
export function startPipelines() {
  if (started || IS_SHARED_VIEW) return;
  started = true;
  narrowQuery = window.matchMedia?.(PIPELINES_NARROW_QUERY) || null;
  narrowQuery?.addEventListener?.('change', () => renderNow());
  bindHost();
  syncButton();
  // ⚡ shows only with entries: the list once at boot tells.
  void loadList();
  document.addEventListener('pointerdown', (event) => {
    if (quickMenu && !(event.target instanceof Element && event.target.closest('.pipelines-quick-menu, #quick-switches-btn, #chat-actions-menu'))) closeQuickMenu();
  }, true);
  document.addEventListener('keydown', (event) => {
    if (!quickMenu || event.key !== 'Escape') return;
    closeQuickMenu();
    document.getElementById('quick-switches-btn')?.focus();
  });
  const messages = document.getElementById('messages');
  if (messages && typeof MutationObserver === 'function') new MutationObserver(syncButton).observe(messages, { childList: true });
  window.addEventListener?.('beforeunload', (event) => {
    // A pop-out holds no draft of its own (its editor's tab does).
    if (active && unsaved() && !popout) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  window.addEventListener?.('pagehide', () => dropCanvasLink());
}

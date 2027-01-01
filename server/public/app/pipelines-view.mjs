// The Pipelines view's DOM: the list of this relay's pipelines, the
// editor's frame (head, tabs, banners), the text view with its errors at
// their lines, and the history with diffs. Plain builders over plain data;
// pipelines-ui.js loads, keeps and changes. Every text from the server is
// drawn as text (textContent), never as markup.

import { fmtList, fmtStamp, t, tp } from './i18n-core.mjs';
import { arrangePipelines, markMatches, renderAttentionBadges, renderOrgHeader, renderPauseSwitch, renderQuickBar, renderRowOrg, renderSections } from './pipeline-org-view.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ('{a}、{b}'); the English stays RC3's ', ', '; ' and ': '.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');

export const PIPELINES_CHANGED_EVENT = 'pipelines_changed';
export const PIPELINE_PARAM = 'pipeline';
// The run a session's pipeline link names (pipeline-session-ref.mjs).
const PIPELINE_RUN_PARAM = 'run';
// `&canvas=1`: the canvas alone, in a window of its own (the pop-out).
const PIPELINE_CANVAS_PARAM = 'canvas';
// Narrower than this, the editor is read-only: the list, the canvas
// to look at, the text and the history. A phone held upright is narrow; a
// phone turned sideways (about 700 to 900 px) can edit.
export const PIPELINES_NARROW_QUERY = '(max-width: 600px)';
export const PIPELINE_TABS = Object.freeze(['canvas', 'text', 'scripts', 'history', 'triggers', 'runs']);
export const PIPELINE_TAB_LABELS = Object.freeze({
  get canvas() { return t('pipelines.view.tabCanvas', 'Canvas'); },
  get text() { return t('pipelines.view.tabText', 'Text'); },
  get scripts() { return t('pipelines.view.tabScripts', 'Scripts'); },
  get history() { return t('pipelines.view.tabHistory', 'History'); },
  get triggers() { return t('pipelines.view.tabTriggers', 'Triggers'); },
  get runs() { return t('pipelines.view.tabRuns', 'Runs'); },
});

const toText = (value) => (typeof value === 'string' ? value.trim() : '');

/** A field with its visible name: the label around it is its label. */
function field(doc, text, control) {
  const label = el(doc, 'label', 'pipelines-field');
  label.append(el(doc, 'span', 'pipelines-field-text', text), control);
  return label;
}

let textAreas = 0;

function el(doc, tag, className, text = null) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

function button(doc, className, text, data = {}) {
  const node = el(doc, 'button', className, text);
  node.type = 'button';
  for (const [key, value] of Object.entries(data)) node.dataset[key] = value;
  return node;
}

const problemCount = (count) => tp('pipelines.view.problems', { one: '{count} problem', other: '{count} problems' }, { count });

/** "draft", "active", "active · paused". */
export function pipelineStateText(pipeline) {
  const state = pipeline?.state === 'active' ? t('pipelines.view.stateActive', 'active') : t('pipelines.view.stateDraft', 'draft');
  return pipeline?.paused ? t('pipelines.view.statePaused', '{state} · paused', { state }) : state;
}

// The pill's tooltip by what pauses the pipeline (pausedBy's values, as the relay lists them).
function pausedByText(by) {
  const list = by.map(String);
  const joined = list.join(',');
  if (joined === 'file') return t('pipelines.view.pausedByFile', 'paused (file)');
  if (joined === 'switch') return t('pipelines.view.pausedBySwitch', 'paused (switch)');
  if (joined === 'file,switch') return t('pipelines.view.pausedByFileSwitch', 'paused (file and switch)');
  if (joined === 'switch,file') return t('pipelines.view.pausedBySwitchFile', 'paused (switch and file)');
  return t('pipelines.view.pausedBy', 'paused ({by})', { by: fmtList(list) });
}

/** The state pill; a paused one says in its tooltip whether the file, the switch or both pause it. */
function statePill(doc, pipeline, state) {
  const pill = el(doc, 'span', `pipeline-state is-${state === 'active' ? 'active' : 'draft'}`, pipelineStateText({ ...pipeline, state }));
  const by = Array.isArray(pipeline?.pausedBy) ? pipeline.pausedBy : [];
  if (pipeline?.paused && by.length) pill.title = pausedByText(by);
  return pill;
}

/** Who made a revision, for its line: "you", "session abc… on relay X", "an agent". */
export function actorText(actor) {
  if (!actor || typeof actor !== 'object') return t('pipelines.view.actorSomeone', 'someone');
  if (actor.kind === 'person') return t('pipelines.view.actorYou', 'you');
  const session = toText(actor.conversationId);
  const relay = toText(actor.relayName);
  if (!session) return relay ? t('pipelines.view.actorAgentOn', 'an agent on {relay}', { relay }) : t('pipelines.view.actorAgent', 'an agent');
  return relay
    ? t('pipelines.view.actorSessionOn', 'session {session} on {relay}', { session: session.slice(0, 8), relay })
    : t('pipelines.view.actorSession', 'session {session}', { session: session.slice(0, 8) });
}

/** A short time: "2026-12-17 20:31" in the browser's zone. */
export function shortTime(iso) {
  return fmtStamp(iso);
}

// ─── Changes elsewhere ───────────────────────────────────────────────────────

/**
 * Whether a pipelines_changed event is a newer revision of `pipeline` (as the
 * editor read it). The engine's run edges (action 'run') carry the run's
 * pinned revision as `version` and never count, nor does a flipped switch
 * (action 'control'): the text stays as it is.
 */
export function isNewRevision(detail, pipeline) {
  if (!detail || detail.action === 'run' || detail.action === 'control' || detail.action === 'agents_may_run' || !pipeline) return false;
  const same = (detail.pipelineId && detail.pipelineId === pipeline.id) || (detail.key && detail.key === pipeline.key);
  return !!same && Number(detail.version) > Number(pipeline.version);
}

/** The conflict banner's text from PIPELINE_CONFLICT's details (or a socket event's version). */
export function conflictText(details) {
  const version = Number(details?.version);
  const by = details?.by;
  const who = !by ? '' : by.kind === 'person' ? t('pipelines.view.actorYouOtherTab', 'you (another tab)') : actorText(by);
  const at = shortTime(details?.at);
  if (Number.isFinite(version)) {
    if (who && at) return t('pipelines.view.conflictByAtNow', 'This pipeline was changed elsewhere by {who} at {at}; it is at revision {version} now.', { who, at, version });
    if (who) return t('pipelines.view.conflictByNow', 'This pipeline was changed elsewhere by {who}; it is at revision {version} now.', { who, version });
    if (at) return t('pipelines.view.conflictAtNow', 'This pipeline was changed elsewhere at {at}; it is at revision {version} now.', { at, version });
    return t('pipelines.view.conflictNow', 'This pipeline was changed elsewhere; it is at revision {version} now.', { version });
  }
  if (who && at) return t('pipelines.view.conflictByAt', 'This pipeline was changed elsewhere by {who} at {at}.', { who, at });
  if (who) return t('pipelines.view.conflictBy', 'This pipeline was changed elsewhere by {who}.', { who });
  if (at) return t('pipelines.view.conflictAt', 'This pipeline was changed elsewhere at {at}.', { at });
  return t('pipelines.view.conflict', 'This pipeline was changed elsewhere.');
}

// ─── The deep link ───────────────────────────────────────────────────────────

/**
 * `?pipeline=<id or key>` of `href`: the pipeline ('' when none), the run a
 * session's link names (`&run=<runId>`, pipeline-session-ref.mjs; '' when
 * none), whether it asks for the canvas alone (`&canvas=1`, the pop-out),
 * and the address without them (path + query + hash), or null when it has no
 * pipeline parameter.
 */
export function readPipelineDeepLink(href) {
  let url;
  try {
    url = new URL(String(href || ''));
  } catch {
    return { pipelineId: '', runId: '', canvas: false, cleanedPath: null };
  }
  if (!url.searchParams.has(PIPELINE_PARAM)) return { pipelineId: '', runId: '', canvas: false, cleanedPath: null };
  const pipelineId = toText(url.searchParams.get(PIPELINE_PARAM));
  const runId = toText(url.searchParams.get(PIPELINE_RUN_PARAM));
  const canvas = url.searchParams.get(PIPELINE_CANVAS_PARAM) === '1';
  url.searchParams.delete(PIPELINE_PARAM);
  url.searchParams.delete(PIPELINE_RUN_PARAM);
  url.searchParams.delete(PIPELINE_CANVAS_PARAM);
  return { pipelineId, runId, canvas, cleanedPath: `${url.pathname}${url.search}${url.hash}` };
}

/** The link to a pipeline: `base` with `?pipeline=<id>` (and `&run=<run id>`). */
export function pipelineLink(base, id, runId = '') {
  const url = new URL(String(base));
  url.searchParams.set(PIPELINE_PARAM, String(id));
  if (runId) url.searchParams.set(PIPELINE_RUN_PARAM, String(runId));
  return url.href;
}

// ─── The canvas pop-out ──────────────────────────────────────────────────────

/** The pop-out's address: the pipeline's link with `&canvas=1`, no hash. */
export function pipelineCanvasLink(base, id, runId = '') {
  const url = new URL(pipelineLink(base, id, runId));
  url.searchParams.set(PIPELINE_CANVAS_PARAM, '1');
  url.hash = '';
  return url.href;
}

/** The pop-out's window name: one window per pipeline (and per run), opened again it comes to the front. */
export function canvasWindowName(id, runId = '') {
  return `oar-pipeline-canvas-${String(id).replace(/[^\w-]/g, '_')}${runId ? `-${String(runId).replace(/[^\w-]/g, '_')}` : ''}`;
}

// What each end takes. The editor's tab ('main') holds the draft: it takes a
// pop-out's hello, edits, selection and goodbye. The pop-out takes the
// draft's state, the editor's "here" (a new editor tab) and its goodbye.
const LINK_TAKES = Object.freeze({
  main: new Set(['hello', 'edit', 'select', 'bye']),
  popout: new Set(['state', 'here', 'bye']),
});

/**
 * The link between an editor's tab and the pop-outs of the same pipeline:
 * a BroadcastChannel of this browser (same origin), nothing leaves it.
 * Messages are { kind, from, to?, ... }; one from this end or for another
 * end is dropped, and so is a kind this role does not take. Null without
 * BroadcastChannel (the pop-out then shows the saved revision, read-only).
 */
export function createCanvasLink({ role, pipelineId, onMessage, Channel = globalThis.BroadcastChannel, me = '' }) {
  if (typeof Channel !== 'function' || !pipelineId || !LINK_TAKES[role]) return null;
  const self = me || `${role}-${Math.random().toString(36).slice(2, 10)}`;
  const channel = new Channel(`oar-pipeline-canvas:${pipelineId}`);
  // Node's channel (tests) would hold the process open; a browser's has no unref.
  channel.unref?.();
  channel.onmessage = (event) => {
    const message = event?.data;
    if (!message || typeof message !== 'object' || message.from === self) return;
    if (message.to && message.to !== self) return;
    if (!LINK_TAKES[role].has(message.kind)) return;
    onMessage?.(message);
  };
  return {
    me: self,
    post: (kind, body = {}, to = '') => channel.postMessage({ ...body, kind, from: self, ...(to ? { to } : {}) }),
    close: () => channel.close(),
  };
}

/**
 * The pop-out's side of the link: { main, sent }, the editor's tab it follows
 * ('' when none) and the number of its own edits sent. Answers the next
 * state and what to do: 'take' a draft (none of its own edits is still
 * unanswered), 'link' (a first editor's tab answered: take it), 'unlink'
 * (its editor's tab is gone), 'hello' (an editor's tab came: greet it) or ''.
 */
export function popoutHears(link, message, me) {
  const from = String(message?.from || '');
  if (message?.kind === 'here') return { link, act: link.main ? '' : 'hello' };
  if (message?.kind === 'bye') return from && from === link.main ? { link: { ...link, main: '' }, act: 'unlink' } : { link, act: '' };
  if (message?.kind !== 'state' || !from) return { link, act: '' };
  if (link.main && link.main !== from) return { link, act: '' };
  const acked = Number(message.ack?.[me]) || 0;
  const next = { ...link, main: from };
  // A new tab counts this pop-out's edits from 0: so does the pop-out.
  if (!link.main) return { link: { ...next, sent: 0 }, act: 'link' };
  return { link: next, act: acked >= link.sent ? 'take' : '' };
}

// ─── The switches (the pipeline's controls) ─────────────────────────────────

const switchesOf = (pipeline) => (Array.isArray(pipeline?.controls)
  ? pipeline.controls.filter((control) => control?.type === 'switch' && toText(control.key))
  : []);

/**
 * A pipeline's switches as a line of toggles (role switch, named by the
 * control's title), or null when it has none. A tap flips one
 * (data-pipeline-control, createControlFlips); it never opens the pipeline.
 */
export function renderControlSwitches(doc, pipeline) {
  const controls = switchesOf(pipeline);
  if (!controls.length) return null;
  const line = el(doc, 'div', 'pipeline-controls');
  line.setAttribute('role', 'group');
  line.setAttribute('aria-label', t('pipelines.view.switchesOf', 'Switches of {name}', { name: toText(pipeline.title) || toText(pipeline.key) || toText(pipeline.id) }));
  for (const control of controls) {
    const on = control.value === 'on';
    const item = button(doc, 'pipeline-switch', '', { pipelineControl: toText(control.key), pipelineControlOf: toText(pipeline.id) });
    item.setAttribute('role', 'switch');
    item.setAttribute('aria-checked', on ? 'true' : 'false');
    const track = el(doc, 'span', 'pipeline-switch-track');
    track.setAttribute('aria-hidden', 'true');
    track.append(el(doc, 'span', 'pipeline-switch-thumb'));
    item.append(track, el(doc, 'span', 'pipeline-switch-label', toText(control.title) || toText(control.key)));
    line.append(item);
  }
  return line;
}

/**
 * A pipeline's switches painted where they already are (`root`): each
 * button's aria-checked set from its control's value, the nodes kept, so
 * focus stays on the switch that was flipped. False when the buttons do not
 * match the controls any more (one added, removed or renamed): then the
 * caller repaints.
 */
export function paintControlSwitches(root, pipeline) {
  if (!root || !pipeline?.id) return false;
  const keys = switchesOf(pipeline).map((control) => toText(control.key));
  const values = new Map(switchesOf(pipeline).map((control) => [toText(control.key), control.value === 'on']));
  const lines = new Map();
  for (const button of root.querySelectorAll('.pipeline-switch[data-pipeline-control-of]')) {
    if (button.dataset.pipelineControlOf !== toText(pipeline.id)) continue;
    const line = button.closest('.pipeline-controls') || root;
    if (!lines.has(line)) lines.set(line, []);
    lines.get(line).push(button);
  }
  for (const buttons of lines.values()) {
    if (buttons.length !== keys.length || buttons.some((button, index) => button.dataset.pipelineControl !== keys[index])) return false;
  }
  for (const buttons of lines.values()) {
    for (const button of buttons) {
      const on = values.get(button.dataset.pipelineControl) ? 'true' : 'false';
      if (button.getAttribute('aria-checked') !== on) button.setAttribute('aria-checked', on);
    }
  }
  return true;
}

/**
 * Flipping a switch: the new value shows at once, the relay is asked
 * (POST /api/pipelines/:id/controls) and its answer taken; a refusal puts
 * the old value back and says why (notice). `pipelines()` answers every
 * pipeline object on the page (the list's and the editor's); `show(pipeline)`
 * puts a pipeline's new values on the page (paintControlSwitches, so the
 * flipped switch keeps focus). A second tap while the first is out does
 * nothing.
 */
export function createControlFlips({ request, pipelineUrl, pipelines, show, notice }) {
  const out = new Set();
  const each = (id, change) => {
    for (const pipeline of pipelines()) if (pipeline && pipeline.id === id && Array.isArray(pipeline.controls)) change(pipeline);
  };
  const shown = (id) => show(pipelines().find((pipeline) => pipeline?.id === id && Array.isArray(pipeline.controls)) || null);
  const setValue = (id, key, value) => each(id, (pipeline) => {
    pipeline.controls = pipeline.controls.map((control) => (control?.key === key ? { ...control, value } : control));
  });
  const take = (id, controls) => {
    if (Array.isArray(controls)) each(id, (pipeline) => { pipeline.controls = controls.map((control) => ({ ...control })); });
  };
  async function flip(id, key) {
    const slot = `${id}\n${key}`;
    const control = switchesOf(pipelines().find((pipeline) => pipeline?.id === id)).find((entry) => entry.key === key);
    if (!control || out.has(slot)) return false;
    const from = control.value === 'on' ? 'on' : 'off';
    const to = from === 'on' ? 'off' : 'on';
    out.add(slot);
    setValue(id, key, to);
    shown(id);
    let answer;
    try {
      answer = await request('POST', pipelineUrl(id, '/controls'), { key, value: to });
    } catch (error) {
      answer = { ok: false, error: error?.message || String(error) };
    } finally {
      out.delete(slot);
    }
    if (answer?.ok) take(id, answer.body?.controls);
    else {
      setValue(id, key, from);
      const name = toText(control.title) || key;
      const error = answer?.error || t('pipelines.shared.relayRefused', 'the relay refused it');
      notice(from === 'on'
        ? t('pipelines.view.switchStaysOn', '{name} stays on: {error}', { name, error })
        : t('pipelines.view.switchStaysOff', '{name} stays off: {error}', { name, error }));
    }
    shown(id);
    return !!answer?.ok;
  }
  /** A pipelines_changed of a flip (action 'control') carries the pipeline's switches: they show at once. */
  function noteChange(detail) {
    if (detail?.action !== 'control' || !detail.pipelineId) return false;
    take(detail.pipelineId, detail.controls);
    shown(detail.pipelineId);
    return true;
  }
  return { flip, noteChange };
}

// ─── The list ────────────────────────────────────────────────────────────────

/**
 * One row: title, key, state, version, problems, run facts, switches. With
 * the organizer (`org`): the search's matches marked, the use line, the
 * attention badges the facts lack, the row's organizer tools, and a drag
 * handle on a pinned row.
 */
function renderRow(doc, pipeline, org) {
  const row = el(doc, 'li', 'pipeline-row');
  row.dataset.pipelineId = toText(pipeline.id);
  row.tabIndex = 0;
  const pinned = !!org && Number.isInteger(pipeline.org?.pinned);
  if (pinned) row.dataset.pipelinePinned = String(pipeline.org.pinned);
  const head = el(doc, 'div', 'pipeline-row-head');
  if (pinned) {
    const handle = el(doc, 'span', 'pipeline-org-drag', '⠿');
    handle.draggable = true;
    handle.dataset.pipelineOrgDrag = toText(pipeline.id);
    handle.title = t('pipelines.view.dragPins', 'Drag to reorder the pins (or Alt+↑/↓ on the row)');
    head.append(handle);
  }
  const search = org?.view?.search || '';
  head.append(markMatches(doc, el(doc, 'span', 'pipeline-name'), toText(pipeline.title) || toText(pipeline.key), search));
  head.append(markMatches(doc, el(doc, 'span', 'pipeline-key'), toText(pipeline.key), search));
  head.append(statePill(doc, pipeline, pipeline.state));
  row.append(head);
  if (org && toText(pipeline.use)) {
    const use = el(doc, 'p', 'pipeline-use', toText(pipeline.use));
    use.title = toText(pipeline.use);
    row.append(use);
  }
  const facts = el(doc, 'div', 'pipeline-row-facts');
  facts.append(el(doc, 'span', '', revisionText(pipeline.version)));
  const when = shortTime(pipeline.updatedAt);
  if (when) facts.append(el(doc, 'span', '', t('pipelines.view.changedAt', 'changed {when}', { when })));
  const runs = pipeline.runs;
  if (runs?.last) facts.append(el(doc, 'span', '', lastRunText(runs.last.state, shortTime(runs.last.at))));
  if (Number(runs?.queued) > 0) facts.append(el(doc, 'span', '', tp('pipelines.view.runsQueued', { one: '{count} run queued', other: '{count} runs queued' }, { count: Number(runs.queued) })));
  if (runs?.full) facts.append(el(doc, 'span', 'pipeline-warn-badge', t('pipelines.view.queueFull', 'queue full ({cap})', { cap: Number(runs.queueCap) || 0 })));
  if (Number(pipeline.problemCount) > 0) facts.append(el(doc, 'span', 'pipeline-warn-badge', problemCount(Number(pipeline.problemCount))));
  if (pipeline.mirror?.warning) facts.append(el(doc, 'span', 'pipeline-warn-badge', t('pipelines.shared.mirrorChanged', 'mirror file changed')));
  if (org) facts.append(...renderAttentionBadges(doc, pipeline));
  row.append(facts);
  // The switches show always, under the row's facts; a tap flips one and opens nothing.
  const switches = renderControlSwitches(doc, pipeline);
  if (switches) row.append(switches);
  if (org) row.append(renderRowOrg(doc, pipeline, org));
  return row;
}

// The row's "last run" fact by the run's state (the engine's value); one it does not know is shown as it is.
const LAST_RUN_TEXT = Object.freeze({
  queued: (when) => t('pipelines.view.lastRun.queued', 'last run queued {when}', { when }),
  running: (when) => t('pipelines.view.lastRun.running', 'last run running {when}', { when }),
  holding: (when) => t('pipelines.view.lastRun.holding', 'last run holding {when}', { when }),
  succeeded: (when) => t('pipelines.view.lastRun.succeeded', 'last run succeeded {when}', { when }),
  failed: (when) => t('pipelines.view.lastRun.failed', 'last run failed {when}', { when }),
  cancelled: (when) => t('pipelines.view.lastRun.cancelled', 'last run cancelled {when}', { when }),
  skipped: (when) => t('pipelines.view.lastRun.skipped', 'last run skipped {when}', { when }),
});
const lastRunText = (state, when) => {
  const value = toText(state);
  return Object.hasOwn(LAST_RUN_TEXT, value) ? LAST_RUN_TEXT[value](when) : t('pipelines.view.lastRun.other', 'last run {state} {when}', { state: value, when });
};
const revisionText = (version) => t('pipelines.shared.revision', 'revision {version}', { version: Number(version) || 1 });

function listOf(doc, pipelines, org) {
  const list = el(doc, 'ul', 'pipelines-list');
  for (const pipeline of pipelines) list.append(renderRow(doc, pipeline, org));
  return list;
}

/**
 * The list: its toolbar (New pipeline, with its form while open) and one row
 * per pipeline: title, key, state, version, problems. Run facts (last run,
 * queue length) join the row once the engine reports them (`runs`).
 *
 * `org` (pipeline-org-view.mjs: the actions' state plus `organizer`, the
 * list's organizer facts) adds the search and sort line, the chips, the
 * Quick switches bar, the Pinned and All pipelines headings while a pin
 * exists (or the Group by sections), and each row's tools. Without it (no migration 0088) the list is
 * the plain one.
 */
export function renderPipelineList(doc, { pipelines = [], loading = false, failed = '', creating = null, createError = '', narrow = false, org = null } = {}) {
  const root = el(doc, 'section', 'pipelines-view');
  root.setAttribute('aria-label', t('pipelines.view.listLabel', 'Pipelines'));
  const toolbar = el(doc, 'div', 'pipelines-toolbar');
  if (!narrow) toolbar.append(button(doc, 'chat-title-action-btn', t('pipelines.view.newPipeline', '+ New pipeline'), { pipelineNew: '1' }));
  root.append(toolbar);
  if (narrow) root.append(el(doc, 'p', 'pipeline-banner', t('pipelines.view.narrowList', 'To create or edit a pipeline, turn your phone sideways or use a wider screen.')));
  if (creating) {
    const form = el(doc, 'form', 'pipelines-new-form');
    form.dataset.pipelineNewForm = '1';
    const key = el(doc, 'input', 'pipelines-input');
    key.name = 'key';
    key.placeholder = t('pipelines.view.keyPlaceholder', 'key, e.g. nightly-build');
    key.required = true;
    key.pattern = '[a-z0-9][a-z0-9_\\-]{0,39}';
    key.value = creating.key || '';
    const title = el(doc, 'input', 'pipelines-input');
    title.name = 'title';
    title.placeholder = t('pipelines.view.titlePlaceholder', 'Title (optional)');
    title.value = creating.title || '';
    const create = el(doc, 'button', 'chat-title-action-btn', t('common.action.create', 'Create'));
    create.type = 'submit';
    form.append(field(doc, t('pipelines.view.keyField', 'Key'), key), field(doc, t('common.label.title', 'Title'), title), create, button(doc, 'chat-title-action-btn', t('common.action.cancel', 'Cancel'), { pipelineNewCancel: '1' }));
    if (createError) form.append(el(doc, 'p', 'pipelines-problem', createError));
    root.append(form);
  }
  if (failed) root.append(el(doc, 'p', 'pipelines-problem', t('pipelines.view.loadFailed', 'The pipelines could not be loaded: {error}', { error: failed })));
  else if (loading) root.append(el(doc, 'p', 'pipelines-empty', t('common.status.loading', 'Loading…')));
  else if (!pipelines.length) root.append(el(doc, 'p', 'pipelines-empty', t('pipelines.view.noPipelines', 'No pipelines yet.')));
  if (!pipelines.length) return root;
  if (!org?.organizer) {
    root.append(listOf(doc, pipelines, null));
    return root;
  }
  const arranged = arrangePipelines(pipelines, org.view, org.organizer.sort);
  root.append(renderOrgHeader(doc, { view: org.view, organizer: org.organizer, arranged }));
  const bar = renderQuickBar(doc, { organizer: org.organizer, pipelines, editing: org.quickEdit });
  if (bar) root.append(bar);
  if (!arranged.pinned.length && !arranged.rest.length) {
    const empty = el(doc, 'p', 'pipelines-empty', `${t('pipelines.view.noMatch', 'No pipeline matches.')} `);
    empty.append(button(doc, 'chat-title-action-btn', t('pipelines.view.clear', 'Clear'), { pipelineOrgClear: '1' }));
    root.append(empty);
    return root;
  }
  const sections = renderSections(doc, arranged, org, (pipeline) => renderRow(doc, pipeline, org));
  if (sections) {
    if (arranged.pinned.length) root.append(el(doc, 'h3', 'pipelines-group-heading', t('pipelines.view.pinned', 'Pinned')), listOf(doc, arranged.pinned, org));
    root.append(...sections);
    return root;
  }
  if (!arranged.hasPins) {
    root.append(listOf(doc, arranged.rest, org));
    return root;
  }
  if (arranged.pinned.length) root.append(el(doc, 'h3', 'pipelines-group-heading', t('pipelines.view.pinned', 'Pinned')), listOf(doc, arranged.pinned, org));
  if (arranged.rest.length) root.append(el(doc, 'h3', 'pipelines-group-heading', t('pipelines.view.allPipelines', 'All pipelines')), listOf(doc, arranged.rest, org));
  return root;
}

// ─── Agents may run and control ──────────────────────────────────────────────

/** The keys of a pipeline's script segments (its model), for the note. */
function scriptKeys(pipeline) {
  const segments = pipeline?.model?.segments;
  if (!segments || typeof segments !== 'object' || Array.isArray(segments)) return [];
  return Object.entries(segments).filter(([, segment]) => segment?.type === 'script').map(([key]) => key);
}

function ownerSwitch(doc, label, on, data, busy) {
  const item = button(doc, 'pipeline-switch', '', data);
  item.setAttribute('role', 'switch');
  item.setAttribute('aria-checked', on ? 'true' : 'false');
  item.disabled = !!busy;
  const track = el(doc, 'span', 'pipeline-switch-track');
  track.setAttribute('aria-hidden', 'true');
  track.append(el(doc, 'span', 'pipeline-switch-thumb'));
  item.append(track, el(doc, 'span', 'pipeline-switch-label', label));
  return item;
}

/**
 * The owner's "Agents may run and control" on the pipeline's page: a switch
 * (data-pipeline-agents-may-run, the pipeline's id), one line on what it
 * does, a note when the pipeline has script segments, and who turned it off
 * when an agent's change did (with "card in your Inbox" while its card is
 * open). Below it the owner's "Agent edits keep agents may run"
 * (data-pipeline-agent-edits-keep), off by default, and its line.
 */
export function renderAgentAccess(doc, pipeline, { busy = false } = {}) {
  if (!pipeline?.id) return null;
  const on = pipeline.agentsMayRun === true;
  const keep = pipeline.agentEditsKeep === true;
  const box = el(doc, 'div', 'pipeline-agent-access');
  box.append(ownerSwitch(doc, t('pipelines.view.agentsMayRunControl', 'Agents may run and control'), on, { pipelineAgentsMayRun: toText(pipeline.id) }, busy));
  box.append(el(doc, 'p', 'pipeline-agent-access-note', keep
    ? t('pipelines.view.agentsMayRunNoteKept', "On: agents here, and agents of paired relays with prompt or full permission, run it and control its runs without asking you. Changes still ask, and an agent's change turns this off unless the setting below keeps it.")
    : t('pipelines.view.agentsMayRunNote', "On: agents here, and agents of paired relays with prompt or full permission, run it and control its runs without asking you. Changes still ask, and an agent's change turns this off.")));
  const scripts = scriptKeys(pipeline);
  if (scripts.length) {
    box.append(el(doc, 'p', 'pipeline-agent-access-note is-warn', t('pipelines.view.scriptSegments', 'It has script segments ({keys}): agents run its commands as they are.', { keys: sepList(scripts) })));
  }
  const change = pipeline.agentsMayRunChange;
  if (!on && change?.reason === 'agent_edit') {
    const when = shortTime(change.at);
    const who = actorText(change.by);
    const card = pipeline.agentsMayRunCard === true;
    let text;
    if (when && card) text = t('pipelines.view.turnedOffAtCard', 'Turned off by a change from {who} at {when} (card in your Inbox).', { who, when });
    else if (when) text = t('pipelines.view.turnedOffAt', 'Turned off by a change from {who} at {when}.', { who, when });
    else if (card) text = t('pipelines.view.turnedOffCard', 'Turned off by a change from {who} (card in your Inbox).', { who });
    else text = t('pipelines.view.turnedOff', 'Turned off by a change from {who}.', { who });
    box.append(el(doc, 'p', 'pipeline-agent-access-note is-warn', text));
  }
  box.append(ownerSwitch(doc, t('pipelines.view.agentEditsKeep', 'Agent edits keep agents may run'), keep, { pipelineAgentEditsKeep: toText(pipeline.id) }, busy));
  box.append(el(doc, 'p', 'pipeline-agent-access-note', t('pipelines.view.agentEditsKeepNote', 'On: a change by an agent you gave an edit grant or made maintainer leaves Agents may run as it is. So does a paired relay with full permission, with its owner’s grant.')));
  return box;
}

const MAINTAINER_STATE_TEXT = Object.freeze({
  get allowed() { return t('pipelines.view.maintainerAllowed', 'allowed'); },
  get waiting() { return t('pipelines.view.maintainerWaiting', 'Allow pending'); },
  get denied() { return t('pipelines.view.maintainerDenied', 'not allowed'); },
  get invalid() { return t('pipelines.view.maintainerInvalid', 'has problems'); },
});

/** Who maintains the pipeline: "session abc12345" for a named one, else a session per case. */
export function maintainerWhoText(maintainer) {
  const session = toText(maintainer?.session);
  if (maintainer?.kind === 'permanent' && session) return t('pipelines.view.actorSession', 'session {session}', { session: session.slice(0, 8) });
  return t('pipelines.view.maintainerSpawned', 'a session started for its cases');
}

/**
 * The pipeline's maintainer line in the editor's head: who, its state
 * (allowed, Allow pending, not allowed, has problems) and what that means.
 * Null without a maintainer.
 */
export function renderMaintainerLine(doc, pipeline) {
  const maintainer = pipeline?.maintainer;
  if (!pipeline?.id || !maintainer || typeof maintainer !== 'object') return null;
  const state = Object.hasOwn(MAINTAINER_STATE_TEXT, maintainer.state) ? maintainer.state : 'invalid';
  const box = el(doc, 'div', `pipeline-maintainer is-${state}`);
  box.append(el(doc, 'span', 'pipeline-maintainer-who', t('pipelines.view.maintainer', 'Maintainer: {who}', { who: maintainerWhoText(maintainer) })));
  box.append(el(doc, 'span', `pipeline-maintainer-state is-${state}`, MAINTAINER_STATE_TEXT[state]));
  const note = state === 'waiting'
    ? t('pipelines.view.maintainerAllowNote', 'Allow it on its card in the Inbox; until then its cases go to you.')
    : state === 'allowed' ? '' : toText(maintainer.message);
  if (note) box.append(el(doc, 'span', 'pipeline-maintainer-note', note));
  return box;
}

// ─── The editor's frame ──────────────────────────────────────────────────────

/**
 * The editor's head: "← Pipelines", the title, state and revision, whether
 * there are unsaved changes, and the actions; then banners (conflict,
 * mirror, read-only) and the tabs. `body` is the tab's own content.
 */
export function renderEditorFrame(doc, {
  pipeline,
  tab = 'canvas',
  dirty = false,
  saving = false,
  readOnly = false,
  narrow = false,
  draftState = null,
  counts = { errors: 0, problems: 0 },
  notice = '',
  conflict = null,
  mirror = null,
  runForm = null,
  body = null,
  agentAccessBusy = false,
  organizer = true,
} = {}) {
  const root = el(doc, 'section', 'pipeline-editor');
  root.dataset.pipelineId = toText(pipeline?.id);
  const head = el(doc, 'div', 'pipeline-editor-head');
  head.append(button(doc, 'chat-title-action-btn pipeline-back', t('pipelines.view.back', '← Pipelines'), { pipelineBack: '1' }));
  const title = el(doc, 'div', 'pipeline-editor-title');
  title.append(el(doc, 'span', 'pipeline-name', toText(pipeline?.title) || toText(pipeline?.key)));
  title.append(el(doc, 'span', 'pipeline-key', toText(pipeline?.key)));
  const state = draftState || pipeline?.state;
  title.append(statePill(doc, pipeline, state));
  title.append(el(doc, 'span', 'pipeline-version', revisionText(pipeline?.version)));
  if (dirty) title.append(el(doc, 'span', 'pipeline-dirty', t('pipelines.view.unsaved', 'unsaved changes')));
  head.append(title);
  const status = el(doc, 'div', 'pipeline-editor-status');
  if (counts.errors) status.append(el(doc, 'span', 'pipeline-warn-badge is-error', tp('pipelines.view.textErrors', { one: '{count} error in the text', other: '{count} errors in the text' }, { count: counts.errors })));
  if (counts.problems) status.append(el(doc, 'span', 'pipeline-warn-badge', problemCount(counts.problems)));
  if (!counts.errors && !counts.problems) status.append(el(doc, 'span', 'pipeline-ok', t('pipelines.view.noProblems', 'no problems')));
  head.append(status);
  // Run… works on a narrow screen too: it starts a run, it edits nothing.
  const run = button(doc, 'chat-title-action-btn pipeline-run-btn', t('pipelines.view.run', 'Run…'), { pipelineRun: '1' });
  run.disabled = !pipeline?.id || pipeline?.state !== 'active' || !!runForm;
  if (pipeline?.state !== 'active') run.title = t('pipelines.view.runOnlyActive', 'Only an active pipeline runs; save it as active first.');
  head.append(run);
  if (!readOnly) {
    const actions = el(doc, 'div', 'pipeline-editor-actions');
    const save = button(doc, 'chat-title-action-btn is-primary', saving ? t('common.status.saving', 'Saving…') : t('common.action.save', 'Save'), { pipelineSave: '1' });
    save.disabled = saving || !dirty || counts.errors > 0;
    actions.append(save);
    const toggle = button(doc, 'chat-title-action-btn', state === 'active' ? t('pipelines.view.makeDraft', 'Make draft') : t('pipelines.view.makeActive', 'Make active'), { pipelineState: state === 'active' ? 'draft' : 'active' });
    toggle.disabled = saving || counts.errors > 0 || (state !== 'active' && counts.problems > 0);
    if (state !== 'active' && counts.problems > 0) toggle.title = t('pipelines.view.activeNeedsNoProblems', 'Only a pipeline without problems can be active.');
    actions.append(toggle);
    const discard = button(doc, 'chat-title-action-btn', t('pipelines.view.discard', 'Discard changes'), { pipelineDiscard: '1' });
    discard.disabled = saving || !dirty;
    actions.append(discard, button(doc, 'chat-title-action-btn is-danger', t('common.action.deleteOpen', 'Delete…'), { pipelineDelete: '1' }));
    head.append(actions);
  }
  root.append(head);
  // Flipping a switch edits nothing: it works on a narrow screen too.
  const switches = renderControlSwitches(doc, pipeline);
  if (switches) root.append(switches);
  // So does the owner's "Agents may run and control": it changes no text.
  // And the owner's pause switch: no revision, the file's run.paused stays.
  const pause = renderPauseSwitch(doc, pipeline, { busy: agentAccessBusy, available: organizer });
  if (pause) root.append(pause);
  const agentAccess = renderAgentAccess(doc, pipeline, { busy: agentAccessBusy });
  if (agentAccess) root.append(agentAccess);
  const maintainer = renderMaintainerLine(doc, pipeline);
  if (maintainer) root.append(maintainer);
  if (narrow) root.append(el(doc, 'p', 'pipeline-banner', t('pipelines.view.narrowEditor', 'Read-only on a narrow screen: open this pipeline on a wider one to edit it.')));
  if (notice) root.append(el(doc, 'p', 'pipeline-banner is-notice', notice));
  if (conflict) {
    const banner = el(doc, 'div', 'pipeline-banner is-warn');
    // Said at once by a screen reader: it came from elsewhere, not from a key.
    banner.setAttribute('role', 'alert');
    banner.append(el(doc, 'span', '', conflict.text));
    banner.append(button(doc, 'chat-title-action-btn', t('pipelines.view.loadTheirs', 'Load theirs (drop mine)'), { pipelineReload: '1' }));
    if (conflict.keep) banner.append(button(doc, 'chat-title-action-btn', t('pipelines.view.keepMine', 'Keep mine'), { pipelineKeepMine: '1' }));
    root.append(banner);
  }
  if (mirror?.warning) {
    const banner = el(doc, 'div', 'pipeline-banner is-warn');
    banner.append(el(doc, 'span', '', t('pipelines.view.mirrorFile', 'Mirror file: {message}', { message: toText(mirror.warning.message) })));
    if (mirror.warning.code === 'mirror_changed' && !readOnly) {
      banner.append(button(doc, 'chat-title-action-btn', t('pipelines.view.mirrorImport', 'Import from file'), { pipelineMirror: 'import' }));
      banner.append(button(doc, 'chat-title-action-btn', t('pipelines.view.mirrorOverwrite', 'Overwrite file'), { pipelineMirror: 'overwrite' }));
    }
    root.append(banner);
  }
  if (runForm) root.append(runForm);
  const tabs = el(doc, 'div', 'pipeline-tabs');
  tabs.setAttribute('role', 'tablist');
  for (const name of PIPELINE_TABS) {
    const item = button(doc, `pipeline-tab${name === tab ? ' is-active' : ''}`, PIPELINE_TAB_LABELS[name], { pipelineTab: name });
    item.setAttribute('role', 'tab');
    item.setAttribute('aria-selected', name === tab ? 'true' : 'false');
    tabs.append(item);
  }
  root.append(tabs);
  const content = el(doc, 'div', `pipeline-tab-body is-${tab}`);
  if (body) content.append(body);
  root.append(content);
  return root;
}

/** The canvas tab's layout: the palette above, the canvas, and the properties panel beside it. */
export function renderCanvasTab(doc, { palette = null, canvas, panel = null }) {
  const root = el(doc, 'div', 'pipeline-canvas-tab');
  if (palette) root.append(palette);
  const split = el(doc, 'div', 'pipeline-canvas-split');
  split.append(canvas);
  if (panel) {
    const side = el(doc, 'aside', 'pipeline-side');
    side.append(panel);
    split.append(side);
  }
  root.append(split);
  return root;
}

// ─── The text view ───────────────────────────────────────────────────────────

/** The findings of a text by line: line → [{ kind: 'error'|'problem', message }]. */
export function findingsByLine(errors = [], problems = []) {
  const out = new Map();
  const add = (kind) => (entry) => {
    const line = Number(entry?.line) || 0;
    if (!out.has(line)) out.set(line, []);
    out.get(line).push({ kind, message: toText(entry?.message), code: toText(entry?.code) });
  };
  errors.forEach(add('error'));
  problems.forEach(add('problem'));
  return out;
}

/** The start and end offsets of 1-based `line` in `text`. */
export function lineRange(text, line) {
  const lines = String(text ?? '').split('\n');
  const index = Math.min(Math.max(1, Number(line) || 1), lines.length) - 1;
  let start = 0;
  for (let i = 0; i < index; i += 1) start += lines[i].length + 1;
  return { start, end: start + lines[index].length };
}

/**
 * The text view: a gutter with the line numbers (a line with an error or a
 * problem is marked, its message in the title), the editable text, and the
 * list of findings; a tap on one selects its line.
 */
export function renderTextView(doc, { text = '', errors = [], problems = [], readOnly = false, checking = false } = {}) {
  const root = el(doc, 'div', 'pipeline-text');
  const findings = findingsByLine(errors, problems);
  const frame = el(doc, 'div', 'pipeline-text-frame');
  const gutter = el(doc, 'div', 'pipeline-text-gutter');
  gutter.setAttribute('aria-hidden', 'true');
  const count = String(text).split('\n').length;
  for (let line = 1; line <= count; line += 1) {
    const marks = findings.get(line);
    const cell = el(doc, 'div', `pipeline-text-line${marks ? (marks.some((mark) => mark.kind === 'error') ? ' is-error' : ' is-problem') : ''}`, String(line));
    if (marks) cell.title = marks.map((mark) => mark.message).join('\n');
    cell.dataset.line = String(line);
    gutter.append(cell);
  }
  const area = el(doc, 'textarea', 'pipeline-text-area');
  area.value = text;
  area.spellcheck = false;
  area.wrap = 'off';
  area.readOnly = readOnly;
  area.dataset.pipelineText = '1';
  area.id = `pipeline-text-area-${(textAreas += 1)}`;
  // As tall as the text: the frame scrolls, not the textarea (its overflow is hidden).
  area.rows = Math.max(12, count + 1);
  frame.append(gutter, area);
  const name = el(doc, 'label', 'pipelines-field-text pipeline-text-label', t('pipelines.view.textLabel', 'Pipeline file'));
  name.htmlFor = area.id;
  root.append(name, frame);
  const list = el(doc, 'ul', 'pipeline-findings');
  const sorted = [...findings.entries()].sort((a, b) => a[0] - b[0]);
  for (const [line, marks] of sorted) {
    for (const mark of marks) {
      const item = el(doc, 'li', `pipeline-finding is-${mark.kind}`);
      const jump = button(doc, 'pipeline-finding-jump', line ? t('pipelines.view.findingLine', 'line {line}', { line }) : t('pipelines.view.findingFile', 'file'), { pipelineLine: String(line || 1) });
      item.append(jump, el(doc, 'span', '', ` ${mark.kind === 'error' ? t('pipelines.view.findingError', 'error: {message}', { message: mark.message }) : t('pipelines.view.findingProblem', 'problem: {message}', { message: mark.message })}`));
      list.append(item);
    }
  }
  if (checking) root.append(el(doc, 'p', 'pipelines-empty', t('pipelines.view.checking', 'Checking…')));
  if (list.childElementCount) root.append(list);
  else if (!checking) root.append(el(doc, 'p', 'pipeline-ok', t('pipelines.view.textOk', 'The file reads, and has no problems.')));
  return root;
}

// ─── The history ─────────────────────────────────────────────────────────────

// A revision's line by its action (the stored value), with who made it.
const ACTION_TEXT = Object.freeze({
  create: (who) => t('pipelines.history.created', 'created by {who}', { who }),
  update: (who) => t('pipelines.history.changed', 'changed by {who}', { who }),
  delete: (who) => t('pipelines.history.deleted', 'deleted by {who}', { who }),
  revert: (who) => t('pipelines.history.reverted', 'reverted by {who}', { who }),
  import: (who) => t('pipelines.history.imported', 'imported from the file by {who}', { who }),
  rename: (who) => t('pipelines.history.renamed', 'renamed by {who}', { who }),
  restore: (who) => t('pipelines.history.restored', 'restored by {who}', { who }),
});
const actionText = (action, who) => (Object.hasOwn(ACTION_TEXT, action) ? ACTION_TEXT[action](who) : t('pipelines.history.other', '{action} by {who}', { action: toText(action), who }));
// The data attributes of the history's buttons: the pipeline's, or a script's (pipeline-script-editor.mjs).
const HISTORY_DATA = Object.freeze({ rev: 'pipelineRev', revert: 'pipelineRevert', older: 'pipelineOlder' });

/** One diff line's kind: added, removed, hunk or context. */
export function diffLineKind(line) {
  if (line.startsWith('+++') || line.startsWith('---')) return 'file';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'added';
  if (line.startsWith('-')) return 'removed';
  return 'context';
}

/**
 * The history: one row per revision, newest first (who, when, what, note),
 * "Load older" while there are more; the open revision shows its diff and
 * "Revert to this revision" (not for the newest, not when read-only).
 * A script's history is built here too, with its own `data` attributes.
 */
export function renderHistory(doc, { revisions = [], version = 0, nextBefore = null, loading = false, failed = '', open = null, readOnly = false, data = HISTORY_DATA, noChange = t('pipelines.history.noChange', '(no change in the text)') } = {}) {
  const root = el(doc, 'div', 'pipeline-history');
  if (failed) root.append(el(doc, 'p', 'pipelines-problem', t('pipelines.history.loadFailed', 'The history could not be loaded: {error}', { error: failed })));
  const list = el(doc, 'ol', 'pipeline-revisions');
  for (const entry of revisions) {
    const item = el(doc, 'li', `pipeline-revision${open?.rev === entry.rev ? ' is-open' : ''}`);
    const head = button(doc, 'pipeline-revision-head', '', { [data.rev]: String(entry.rev) });
    head.append(el(doc, 'span', 'pipeline-revision-rev', `#${entry.rev}`));
    head.append(el(doc, 'span', '', actionText(entry.action, actorText(entry.actor))));
    head.append(el(doc, 'span', 'pipeline-revision-time', shortTime(entry.at)));
    if (entry.rev === version) head.append(el(doc, 'span', 'pipeline-state is-active', t('pipelines.history.current', 'current')));
    item.append(head);
    if (toText(entry.note)) item.append(el(doc, 'p', 'pipeline-revision-note', entry.note));
    if (open?.rev === entry.rev) {
      if (open.loading) item.append(el(doc, 'p', 'pipelines-empty', t('common.status.loading', 'Loading…')));
      else if (open.failed) item.append(el(doc, 'p', 'pipelines-problem', open.failed));
      else {
        if (Number(open.from) > 0) item.append(el(doc, 'p', 'pipeline-revision-note', t('pipelines.history.since', 'All changes since revision {from}', { from: open.from })));
        const pre = el(doc, 'pre', 'pipeline-diff');
        const diff = String(open.diff || '');
        if (!diff.trim()) pre.append(el(doc, 'span', 'pipeline-diff-line is-context', noChange));
        for (const line of diff.split('\n')) {
          if (!line && pre.childElementCount) continue;
          pre.append(el(doc, 'span', `pipeline-diff-line is-${diffLineKind(line)}`, line));
        }
        item.append(pre);
        if (!readOnly && entry.rev !== version && entry.action !== 'delete') {
          item.append(button(doc, 'chat-title-action-btn', t('pipelines.history.revert', 'Revert to revision {rev}', { rev: entry.rev }), { [data.revert]: String(entry.rev) }));
        }
      }
    }
    list.append(item);
  }
  root.append(list);
  if (loading) root.append(el(doc, 'p', 'pipelines-empty', t('common.status.loading', 'Loading…')));
  else if (nextBefore) root.append(button(doc, 'chat-title-action-btn', t('pipelines.history.loadOlder', 'Load older'), { [data.older]: String(nextBefore) }));
  return root;
}

// The view's look; pipelines-ui.js adds it to the page once.
export const PIPELINES_CSS = `
  #pipelines-btn[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
  body.pipelines-view-active #input-area, body.pipelines-view-active #pending-question-banner { display: none; }
  .pipelines-view, .pipeline-editor { display: grid; gap: calc(10px * var(--ui-scale)); padding: calc(4px * var(--ui-scale)) 0 calc(12px * var(--ui-scale)); min-width: 0; }
  .pipelines-toolbar { display: flex; justify-content: flex-end; gap: calc(6px * var(--ui-scale)); }
  .pipelines-new-form { display: flex; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); align-items: center; }
  .pipelines-field { display: inline-flex; align-items: center; gap: calc(6px * var(--ui-scale)); min-width: 0; }
  .pipelines-field-text { color: var(--muted); font-size: var(--fs-meta-sm); }
  .pipelines-input { min-height: 36px; padding: 0 calc(8px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); background: var(--bg); color: var(--text); }
  .pipelines-problem, .pipelines-empty { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); overflow-wrap: anywhere; }
  .pipelines-problem { color: var(--warn); }
  .pipelines-list { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(6px * var(--ui-scale)); }
  .pipeline-row { display: grid; gap: calc(4px * var(--ui-scale)); padding: calc(8px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); cursor: pointer; min-height: 44px; overflow-wrap: anywhere; }
  .pipeline-row:hover, .pipeline-row:focus-visible { border-color: var(--accent); outline: none; }
  .pipeline-row-head, .pipeline-editor-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: calc(8px * var(--ui-scale)); min-width: 0; }
  .pipeline-row-facts { display: flex; flex-wrap: wrap; gap: calc(8px * var(--ui-scale)); color: var(--muted); font-size: var(--fs-meta-sm); }
  .pipeline-name { font-weight: 600; min-width: 0; }
  .pipeline-controls { display: flex; flex-wrap: wrap; gap: calc(2px * var(--ui-scale)) calc(12px * var(--ui-scale)); min-width: 0; }
  .pipeline-switch { display: inline-flex; align-items: center; gap: calc(8px * var(--ui-scale)); min-height: 44px; max-width: 100%; padding: 0 calc(8px * var(--ui-scale)) 0 calc(2px * var(--ui-scale)); border: 1px solid transparent; border-radius: 999px; background: none; color: var(--text); font: inherit; font-size: var(--fs-meta-sm); text-align: left; cursor: pointer; }
  .pipeline-switch:hover .pipeline-switch-track { border-color: var(--accent); }
  .pipeline-switch:focus-visible { outline: none; border-color: var(--accent); }
  .pipeline-switch-track { position: relative; flex: 0 0 auto; box-sizing: border-box; width: 36px; height: 20px; border: 1px solid var(--border); border-radius: 999px; background: var(--bg3); transition: background-color 0.15s, border-color 0.15s; }
  .pipeline-switch-thumb { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--muted); transition: transform 0.15s; }
  .pipeline-switch[aria-checked="true"] .pipeline-switch-track { border-color: var(--accent); background: var(--accent); }
  .pipeline-switch[aria-checked="true"] .pipeline-switch-thumb { transform: translateX(16px); background: var(--bg); }
  .pipeline-switch-label { min-width: 0; overflow-wrap: anywhere; }
  .pipeline-switch:disabled { cursor: default; opacity: 0.6; }
  .pipeline-agent-access { display: grid; gap: calc(2px * var(--ui-scale)); min-width: 0; }
  .pipeline-agent-access-note { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); overflow-wrap: anywhere; }
  .pipeline-agent-access-note.is-warn { color: var(--warn); }
  .pipeline-maintainer { display: flex; flex-wrap: wrap; align-items: baseline; gap: calc(8px * var(--ui-scale)); color: var(--muted); font-size: var(--fs-meta-sm); overflow-wrap: anywhere; }
  .pipeline-maintainer-state { padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); color: var(--text); }
  .pipeline-maintainer-state.is-waiting, .pipeline-maintainer-state.is-denied, .pipeline-maintainer-state.is-invalid { border-color: var(--warn); }
  @media (prefers-reduced-motion: reduce) { .pipeline-switch-track, .pipeline-switch-thumb { transition: none; } }
  .pipeline-key, .pipeline-version { color: var(--muted); font-size: var(--fs-meta-sm); font-family: var(--font-mono, monospace); }
  .pipeline-untrusted-tag { font-family: inherit; border: 1px solid currentColor; border-radius: 4px; padding: 0 4px; }
  .pipeline-state { padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px; font-size: var(--fs-meta-xs); color: var(--muted); }
  .pipeline-state.is-active { border-color: var(--accent); color: var(--accent); }
  .pipeline-dirty { color: var(--warn); font-size: var(--fs-meta-sm); }
  .pipeline-ok { color: var(--muted); font-size: var(--fs-meta-sm); margin: 0; }
  .pipeline-warn-badge { padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--warn); border-radius: 999px; background: color-mix(in srgb, var(--warn) 14%, var(--bg2)); color: var(--warn); font-size: var(--fs-meta-xs); white-space: nowrap; }
  .pipeline-warn-badge.is-error { border-color: #d0453b; color: #d0453b; background: color-mix(in srgb, #d0453b 12%, var(--bg2)); }
  .pipeline-editor-head { display: flex; flex-wrap: wrap; align-items: center; gap: calc(8px * var(--ui-scale)); }
  .pipeline-editor-status { display: flex; gap: calc(6px * var(--ui-scale)); }
  .pipeline-editor-actions { display: flex; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); margin-left: auto; }
  .chat-title-action-btn.is-danger { color: #d0453b; }
  .pipeline-banner { display: flex; flex-wrap: wrap; align-items: center; gap: calc(8px * var(--ui-scale)); margin: 0; padding: calc(6px * var(--ui-scale)) calc(10px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg3); color: var(--muted); font-size: var(--fs-meta-sm); }
  .pipeline-banner.is-warn { border-color: var(--warn); color: var(--text); }
  .pipeline-tabs { display: flex; flex-wrap: wrap; gap: calc(4px * var(--ui-scale)); border-bottom: 1px solid var(--border); }
  .pipeline-tab { min-height: 36px; padding: 0 calc(12px * var(--ui-scale)); border: 0; border-bottom: 2px solid transparent; background: none; color: var(--muted); cursor: pointer; }
  .pipeline-tab.is-active { color: var(--text); border-bottom-color: var(--accent); }
  .pipeline-canvas-tab { display: grid; gap: calc(8px * var(--ui-scale)); }
  .pipeline-canvas-split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(calc(260px * var(--ui-scale)), 34%); gap: calc(8px * var(--ui-scale)); height: min(70vh, calc(640px * var(--ui-scale))); }
  .pipeline-side { overflow: auto; min-width: 0; border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); padding: calc(8px * var(--ui-scale)); background: var(--bg2); }
  @media (max-width: 760px) {
    .pipeline-canvas-split { grid-template-columns: minmax(0, 1fr); height: auto; }
    .pipeline-canvas-split .pipeline-canvas { height: 60vh; }
  }
  body.pipeline-popout .pipeline-tab-body.is-canvas .pipeline-canvas-tab, body.pipeline-canvas-full .pipeline-tab-body.is-canvas .pipeline-canvas-tab { position: fixed; inset: 0; z-index: 100; display: flex; flex-direction: column; padding: calc(8px * var(--ui-scale)); background: var(--bg); }
  body.pipeline-popout .pipeline-canvas-tab .pipeline-canvas-split, body.pipeline-canvas-full .pipeline-canvas-tab .pipeline-canvas-split { flex: 1 1 auto; min-height: 0; height: auto; grid-template-columns: minmax(0, 1fr); }
  body.pipeline-popout .pipeline-canvas-tab .pipeline-canvas-split .pipeline-canvas, body.pipeline-canvas-full .pipeline-canvas-tab .pipeline-canvas-split .pipeline-canvas { height: 100%; }
  body.pipeline-popout .pipeline-canvas-tab .pipeline-side, body.pipeline-canvas-full .pipeline-canvas-tab .pipeline-side { display: none; }
  body.pipeline-popout .pipeline-tab-body.is-runs .pipeline-canvas { position: fixed; inset: 0; z-index: 100; height: auto; border: 0; border-radius: 0; }
  .pipeline-text-frame { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: stretch; border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); overflow: auto; max-height: 70vh; background: var(--bg); }
  .pipeline-text-gutter { padding: calc(6px * var(--ui-scale)) 0; background: var(--bg3); color: var(--muted); text-align: right; user-select: none; }
  .pipeline-text-line, .pipeline-text-area { font-family: var(--font-mono, monospace); font-size: 13px; line-height: 20px; }
  .pipeline-text-line { padding: 0 calc(6px * var(--ui-scale)); height: 20px; }
  .pipeline-text-line.is-error { background: color-mix(in srgb, #d0453b 30%, var(--bg3)); color: var(--text); }
  .pipeline-text-line.is-problem { background: color-mix(in srgb, var(--warn) 30%, var(--bg3)); color: var(--text); }
  .pipeline-text-area { min-width: 0; padding: calc(6px * var(--ui-scale)); border: 0; background: transparent; color: var(--text); resize: none; overflow: hidden; overflow-x: auto; white-space: pre; tab-size: 2; }
  .pipeline-text-area:focus { outline: none; }
  .pipeline-findings { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(2px * var(--ui-scale)); font-size: var(--fs-meta-sm); }
  .pipeline-finding.is-error { color: #d0453b; }
  .pipeline-finding.is-problem { color: var(--warn); }
  .pipeline-finding-jump { border: 0; background: none; color: var(--accent); cursor: pointer; padding: 0; text-decoration: underline; }
  .pipeline-revisions { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(4px * var(--ui-scale)); }
  .pipeline-revision { border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); padding: calc(4px * var(--ui-scale)) calc(8px * var(--ui-scale)); display: grid; gap: calc(4px * var(--ui-scale)); }
  .pipeline-revision.is-open { border-color: var(--accent); }
  .pipeline-revision-head { display: flex; flex-wrap: wrap; gap: calc(8px * var(--ui-scale)); align-items: baseline; border: 0; background: none; color: var(--text); text-align: left; cursor: pointer; min-height: 36px; padding: 0; }
  .pipeline-revision-rev { font-family: var(--font-mono, monospace); color: var(--muted); }
  .pipeline-revision-time, .pipeline-revision-note { color: var(--muted); font-size: var(--fs-meta-sm); margin: 0; }
  .pipeline-diff { margin: 0; padding: calc(6px * var(--ui-scale)); max-height: 50vh; overflow: auto; background: var(--bg); border-radius: calc(6px * var(--ui-scale)); font-size: 12px; line-height: 18px; }
  .pipeline-diff-line { display: block; white-space: pre; }
  .pipeline-diff-line.is-added { background: color-mix(in srgb, #3a9d5d 22%, transparent); }
  .pipeline-diff-line.is-removed { background: color-mix(in srgb, #d0453b 22%, transparent); }
  .pipeline-diff-line.is-hunk, .pipeline-diff-line.is-file { color: var(--muted); }
`;

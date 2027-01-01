// The run viewer's controller, the Runs tab of a
// pipeline's editor: it loads the pipeline's runs, one run with its steps,
// the model of the revision the run is pinned to, and a step's log tail, and
// builds the tab from pipeline-run-viewer.mjs and the editor's read-only
// canvas. pipelines-ui.js owns the editor and hands it requests, clicks,
// canvas picks and the socket's run edges (pipelines_changed, action 'run').
//
// Wide screens: the run's head, the canvas with each segment's state, and
// beside it the steps or the picked step's detail. Narrow screens: the run
// list, the run's head with its steps, and a step's detail, without the canvas.
//
// A held run's gate or failure is answered in its head as on its card
// (POST …/runs/:runId/holds/:holdId/answer); the card closes too. Its
// head's buttons pause, resume, retry, stop or cancel it (POST
// …/runs/:runId/control); stop and cancel ask first.

import { t } from './i18n-core.mjs';
import { renderCanvas, segmentCardFacts } from './pipeline-canvas.mjs';
import { withAutoLayout } from './pipeline-model-edit.mjs';
import {
  activePathFor,
  activeWiresFor,
  answerableHolds,
  isRunEdgeOf,
  pickStep,
  renderRunBody,
  renderRunList,
  runControlConfirm,
  stepCardFor,
  stepStatesFor,
} from './pipeline-run-viewer.mjs';

const REFRESH_MS = 400;

const toText = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * @param {object} options
 * @param {Function} options.request      (method, url, body?) => { ok, body } | { ok: false, error, code }
 * @param {Function} options.pipelineUrl  (id, rest) => the pipeline's API path
 * @param {Function} options.repaint      () => paints the editor again; a typed
 *   answer's focus and caret are put back after it (restoreFocus)
 * @param {Function} [options.openSession] (conversationId) => opens the step's session
 * @param {Function} [options.openPipelineRun] (pipelineId, runId) => opens a run of
 *   another pipeline (a parent or child run)
 * @param {Function} [options.confirm]    (question) => true to go on (stop, cancel)
 */
export function createRunViewer({
  request,
  pipelineUrl,
  repaint: paintEditor,
  openSession = (id) => globalThis.window?.openConversation?.(id),
  openPipelineRun = () => {},
  confirm = (question) => !!globalThis.confirm?.(question),
  timers = globalThis,
} = {}) {
  let pipelineId = '';
  let list = freshList();
  let open = null;
  let refreshTimer = null;
  // What the next refresh reloads (several edges inside one short while).
  let refreshList = false;
  let refreshRun = false;
  const models = new Map();
  // The typed answer that had focus when the Runs tab was last drawn, with
  // its caret: a repaint replaces the field, and on a phone the keyboard
  // would close mid-word.
  let typing = null;

  function repaint() {
    paintEditor();
    restoreFocus();
  }

  /** Focus and caret back on the typed answer that had them before the repaint. */
  function restoreFocus() {
    const kept = typing;
    typing = null;
    if (!kept) return;
    const field = [...kept.doc.querySelectorAll('[data-run-hold-text]')].find((node) => node.dataset.runHoldText === kept.holdId);
    if (!field || field.disabled || kept.doc.activeElement === field) return;
    field.focus({ preventScroll: true });
    try {
      if (kept.start !== null) field.setSelectionRange(kept.start, kept.end);
    } catch {}
  }

  function freshList() {
    return { runs: [], loaded: false, loading: false, failed: '', nextBefore: null };
  }

  const runsUrl = (rest = '') => pipelineUrl(pipelineId, `/runs${rest}`);

  /** A pipeline's editor opened (again): nothing of the last one stays. */
  function reset(id) {
    pipelineId = String(id || '');
    list = freshList();
    open = null;
    models.clear();
    timers.clearTimeout?.(refreshTimer);
  }

  async function loadList({ before = null } = {}) {
    const id = pipelineId;
    list.loading = true;
    repaint();
    const answer = await request('GET', runsUrl(before ? `?before=${encodeURIComponent(before)}` : ''));
    if (id !== pipelineId) return;
    list.loading = false;
    if (answer.ok) {
      list.runs = before ? [...list.runs, ...answer.body.runs] : answer.body.runs;
      list.nextBefore = answer.body.nextBefore ?? null;
      list.loaded = true;
      list.failed = '';
    } else {
      list.failed = answer.error;
    }
    repaint();
  }

  // The model of revision `rev`: the head's when it is that one, else read and checked once.
  // Laid out when it is drawn (laidModel), where the schema gives the cards their heights.
  async function modelAt(rev, pipeline) {
    if (models.has(rev)) return models.get(rev);
    let model = null;
    if (Number(pipeline?.version) === rev && pipeline?.model) {
      model = pipeline.model;
    } else {
      const revision = await request('GET', pipelineUrl(pipelineId, `/revisions/${encodeURIComponent(rev)}`));
      const text = revision.ok ? revision.body?.revision?.text : null;
      const checked = typeof text === 'string' ? await request('POST', '/api/pipelines/check', { text }) : null;
      if (checked?.ok && checked.body?.model) model = checked.body.model;
    }
    if (model) models.set(rev, model);
    return model;
  }

  async function loadRun(pipeline) {
    if (!open) return;
    const { runId } = open;
    const id = pipelineId;
    const answer = await request('GET', runsUrl(`/${encodeURIComponent(runId)}`));
    if (id !== pipelineId || open?.runId !== runId) return;
    open.loading = false;
    if (!answer.ok) {
      open.failed = t('pipelines.runView.runLoadFailed', 'The run could not be loaded: {error}', { error: answer.error });
      repaint();
      return;
    }
    open.failed = '';
    open.run = answer.body.run;
    open.steps = answer.body.steps || [];
    open.tree = answer.body.tree || null;
    const rev = Number(open.run.rev) || 1;
    if (!open.revModel || open.modelRev !== rev) {
      open.revModel = await modelAt(rev, pipeline);
      open.model = null;
      open.modelRev = rev;
      if (open?.runId !== runId) return;
    }
    // The picked step's log follows while it runs.
    const step = picked();
    if (step && (step.state === 'running' || !open.logs.has(step.id))) void loadLog(step.id);
    repaint();
  }

  async function loadLog(stepId) {
    if (!open || !stepId) return;
    const { runId } = open;
    const shown = open.logs.get(stepId);
    open.logs.set(stepId, { ...(shown || {}), loading: !shown });
    if (!shown) repaint();
    const answer = await request('GET', runsUrl(`/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/log`));
    if (open?.runId !== runId) return;
    open.logs.set(stepId, answer.ok
      ? { loading: false, exists: !!answer.body.exists, text: answer.body.text || '', hasMoreBefore: !!answer.body.hasMoreBefore }
      : { loading: false, failed: answer.error });
    repaint();
  }

  function picked() {
    return open ? pickStep(open.steps, { stepId: open.stepId, segment: open.segment }) : null;
  }

  /** The Runs tab is shown: its list loads the first time; an open run loads again. */
  function show(pipeline) {
    if (!list.loaded && !list.loading) void loadList();
    if (open) void loadRun(pipeline);
  }

  /** Opens run `runId` of the pipeline (from the list or `?run=`). */
  function openRun(runId, pipeline) {
    const id = toText(runId);
    if (!id) return;
    open = { runId: id, run: null, tree: null, steps: [], loading: true, failed: '', revModel: null, model: null, modelRev: 0, stepId: '', segment: '', logs: new Map(), answering: '', notes: {}, controlling: '', controlNote: '' };
    repaint();
    void loadRun(pipeline);
  }

  function closeRun() {
    open = null;
    repaint();
    if (!list.loaded) void loadList();
  }

  function pick({ stepId = '', segment = '' } = {}) {
    if (!open) return;
    open.stepId = stepId;
    open.segment = segment;
    const step = picked();
    if (step && !open.logs.has(step.id)) void loadLog(step.id);
    repaint();
  }

  /** A segment picked on the canvas (null: nothing). */
  function selectSegment(segment) {
    pick({ segment: toText(segment) });
  }

  /**
   * The person's answer to hold `holdId` of the open run: a choice, or the
   * typed text. A hold answered meanwhile (its card, another tab) says so;
   * the run loads again either way.
   */
  async function answerHold(holdId, { choice = '', typed = null } = {}, pipeline) {
    if (!open || !holdId || open.answering) return;
    const { runId } = open;
    const answer = typed === null ? '' : String(typed).trim();
    if (typed !== null && !answer) {
      open.notes = { ...open.notes, [holdId]: t('pipelines.runView.typeFirst', 'Type an answer first.') };
      repaint();
      return;
    }
    open.answering = holdId;
    open.notes = { ...open.notes, [holdId]: '' };
    repaint();
    const result = await request('POST', runsUrl(`/${encodeURIComponent(runId)}/holds/${encodeURIComponent(holdId)}/answer`), choice ? { choice } : { answer });
    if (open?.runId !== runId) return;
    open.answering = '';
    if (!result.ok) {
      open.notes = {
        ...open.notes,
        [holdId]: result.code === 'PIPELINE_HOLD_GONE' ? t('pipelines.runView.holdGone', 'This was answered already (or the run moved on).') : t('pipelines.runView.answerRefused', 'The answer was refused: {error}', { error: result.error }),
      };
    }
    await loadRun(pipeline);
    repaint();
  }

  /**
   * Control `action` of the open run (and `step`, for a retry), after the
   * person's yes for stop and cancel. A refusal shows under the buttons; the
   * run loads again either way.
   */
  async function controlRun(action, step = '', pipeline) {
    if (!open?.run || open.controlling || open.answering) return;
    const question = runControlConfirm(action, open.run);
    if (question && !confirm(question)) return;
    const { runId } = open;
    open.controlling = action;
    open.controlNote = '';
    repaint();
    const result = await request('POST', runsUrl(`/${encodeURIComponent(runId)}/control`), step ? { action, step } : { action });
    if (open?.runId !== runId) return;
    open.controlling = '';
    if (!result.ok) {
      open.controlNote = result.code === 'PIPELINE_RUN_STATE' ? t('pipelines.runView.cannotNow', 'The run cannot do that now: {error}', { error: result.error }) : t('pipelines.runView.controlRefused', 'Refused: {error}', { error: result.error });
    }
    await loadRun(pipeline);
    repaint();
  }

  /** A click in the editor's body: true when it was the run viewer's. */
  function handleClick(target, pipeline) {
    const hit = (selector) => target.closest(selector);
    let node;
    if ((node = hit('[data-run-hold-answer]'))) {
      if (!node.disabled) {
        // The typed answer is the field beside the button.
        const field = node.dataset.runHoldTyped ? node.closest('.pipeline-hold-answer')?.querySelector('[data-run-hold-text]') : null;
        void answerHold(toText(node.dataset.runHoldAnswer), {
          choice: node.dataset.runHoldTyped ? '' : String(node.dataset.runHoldChoice || ''),
          typed: node.dataset.runHoldTyped ? String(field?.value || '') : null,
        }, pipeline);
      }
    } else if ((node = hit('[data-run-control]'))) {
      if (!node.disabled) void controlRun(toText(node.dataset.runControl), toText(node.dataset.runControlStep), pipeline);
    } else if ((node = hit('[data-run-open-session]'))) {
      openSession(node.dataset.runOpenSession);
    } else if ((node = hit('[data-run-open-run]'))) {
      // A parent or child run: this pipeline's opens here, another's in its editor.
      const other = toText(node.dataset.runOpenPipeline);
      if (!other || other === pipelineId) openRun(node.dataset.runOpenRun, pipeline);
      else openPipelineRun(other, toText(node.dataset.runOpenRun));
    } else if ((node = hit('[data-run-step-back]'))) {
      pick({});
    } else if ((node = hit('[data-run-step]'))) {
      pick({ stepId: node.dataset.runStep });
    } else if ((node = hit('[data-run-log]'))) {
      void loadLog(node.dataset.runLog);
    } else if ((node = hit('[data-run-back]'))) {
      closeRun();
    } else if ((node = hit('[data-run-older]'))) {
      void loadList({ before: Number(node.dataset.runOlder) });
    } else if ((node = hit('.pipeline-run-row[data-run-id]'))) {
      openRun(node.dataset.runId, pipeline);
    } else {
      return false;
    }
    return true;
  }

  /** Enter or Space on a run's row opens it: true when it was one. */
  function handleKey(event, pipeline) {
    const row = event.target instanceof Element ? event.target.closest('.pipeline-run-row[data-run-id]') : null;
    if (!row || (event.key !== 'Enter' && event.key !== ' ')) return false;
    // A link inside the row (its parent run) is a button of its own.
    if (event.target.closest('[data-run-open-run]')) return false;
    event.preventDefault();
    openRun(row.dataset.runId, pipeline);
    return true;
  }

  /**
   * Socket: a run edge of this pipeline reloads the list and the open run,
   * and an edge of any run in the open run's call tree reloads that run;
   * once per short while.
   */
  function noteChange(detail, pipeline) {
    const ours = isRunEdgeOf(detail, pipelineId);
    const inTree = detail?.action === 'run' && !!open?.tree?.rootRunId && detail.rootRunId === open.tree.rootRunId;
    if ((!ours && !inTree) || (!list.loaded && !open)) return;
    if (ours && list.loaded) refreshList = true;
    if (open && (inTree || !detail.runId || detail.runId === open.runId)) refreshRun = true;
    timers.clearTimeout?.(refreshTimer);
    refreshTimer = timers.setTimeout?.(() => {
      if (refreshList && list.loaded) void loadList();
      if (refreshRun && open) void loadRun(pipeline);
      refreshList = false;
      refreshRun = false;
    }, REFRESH_MS);
  }

  /** The open run's revision laid out with `schema` (once per schema). */
  function laidModel(schema) {
    if (!open?.revModel) return null;
    if (!open.model || open.laidWith !== schema) {
      open.model = withAutoLayout(open.revModel, schema);
      open.laidWith = schema;
    }
    return open.model;
  }

  /** The hover card's facts for a segment of the open run's canvas, its newest step with them. */
  function cardFacts(node, schema) {
    if (!open?.model) return null;
    return segmentCardFacts({ model: open.model, schema, node, step: stepCardFor(open.model, open.steps, node) });
  }

  /** The model the canvas shows now (the open run's revision), for Fit. */
  function canvasModel() {
    return open?.model || null;
  }

  /** The Runs tab's content. */
  function body(doc, { pipeline, schema, view, narrow = false, windowTool = '' }) {
    if (!open) return renderRunList(doc, list);
    laidModel(schema);
    // A typed answer survives a repaint: read from the page before it is replaced.
    const focused = doc.activeElement;
    typing = focused?.matches?.('[data-run-hold-text]')
      ? { doc, holdId: focused.dataset.runHoldText, start: focused.selectionStart ?? null, end: focused.selectionEnd ?? null }
      : null;
    const drafts = {};
    for (const entry of answerableHolds(open.run)) {
      const field = doc.querySelector?.(`[data-run-hold-text="${globalThis.CSS?.escape ? CSS.escape(entry.id) : entry.id}"]`);
      if (field && field.value) drafts[entry.id] = field.value;
    }
    const step = picked();
    const canvas = !narrow && open.run ? renderCanvas(doc, {
      model: open.model || {},
      schema,
      view,
      selection: step ? { segment: step.segment } : null,
      readOnly: true,
      readOnlyNote: open.model ? '' : t('pipelines.runView.revisionNotDrawn', "The run's revision could not be drawn."),
      stepStates: stepStatesFor(open.model, open.steps),
      activeWires: activeWiresFor(open.model, open.steps),
      activePath: activePathFor(open.model, open.steps),
      windowTool,
    }) : null;
    return renderRunBody(doc, {
      run: open.run,
      tree: open.tree,
      steps: open.steps,
      model: open.model,
      step,
      log: step ? open.logs.get(step.id) || null : null,
      headVersion: pipeline?.version ?? null,
      narrow,
      loading: open.loading,
      failed: open.failed,
      canvas,
      answering: { busy: open.answering, notes: open.notes, drafts },
      controls: { busy: open.controlling, note: open.controlNote },
    });
  }

  return {
    reset,
    show,
    openRun,
    closeRun,
    selectSegment,
    handleClick,
    handleKey,
    noteChange,
    canvasModel,
    cardFacts,
    body,
    restoreFocus,
    openRunId: () => open?.runId || '',
  };
}

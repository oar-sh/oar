// The pill of a session that works for a pipeline right now: in its row of
// the conversation list and first in the header's chips. The facts come
// with the conversation (`pipelineActive`, server/services/
// pipeline-active-sessions.mjs) and move with the socket's run edges
// (pipelines_changed, action 'run', `sessions`: the run's sessions now).
// A tap opens the Pipelines view on that pipeline's run. No DOM here but
// the markup; the store and the rendering are the callers'.

import { t } from './i18n-core.mjs';

const ENDED_RUN_STATES = new Set(['succeeded', 'failed', 'cancelled', 'skipped']);
const ENDED_KEEP = 500;

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The runs seen ending on the socket: a list answer read before the end
 * and arriving after it must not bring the pill back.
 */
export function createEndedRuns(limit = ENDED_KEEP) {
  const ids = new Set();
  return {
    add(runId) {
      const id = text(runId);
      if (!id) return;
      ids.delete(id);
      ids.add(id);
      while (ids.size > limit) ids.delete(ids.values().next().value);
    },
    has: (runId) => ids.has(text(runId)),
  };
}

export const endedPipelineRuns = createEndedRuns();

/**
 * When each session last moved on the socket: a clock that counts run
 * edges. A list or detail answer asked before a session's last edge and
 * arriving after it carries an older `pipelineActive`; it is dropped from the
 * answer, so the store keeps what the edge put there.
 */
export function createPipelineEdges(limit = ENDED_KEEP * 4) {
  let clock = 0;
  const at = new Map();
  return {
    now: () => clock,
    note(conversationId) {
      const id = text(String(conversationId ?? ''));
      if (!id) return;
      clock += 1;
      at.delete(id);
      at.set(id, clock);
      while (at.size > limit) at.delete(at.keys().next().value);
    },
    /** `records`: an answer's conversations (or one); `asked`: now() before it was asked. */
    dropStale(records, asked) {
      for (const record of Array.isArray(records) ? records : [records]) {
        if (!record || typeof record !== 'object' || !('pipelineActive' in record)) continue;
        if ((at.get(text(String(record.id ?? ''))) || 0) > asked) delete record.pipelineActive;
      }
      return records;
    },
  };
}

export const pipelineEdges = createPipelineEdges();

/** A conversation's live runs: [{ pipelineId, pipelineKey, title, runId, run }], ended ones left out. */
export function activePipelineRuns(conversation, { ended = endedPipelineRuns } = {}) {
  const list = Array.isArray(conversation?.pipelineActive) ? conversation.pipelineActive : [];
  return list.filter((entry) => text(entry?.pipelineId) && text(entry?.runId) && !ended?.has?.(entry.runId));
}

const nameOf = (entry) => text(entry.title) || text(entry.pipelineKey) || text(entry.pipelineId);

/**
 * The pill's model, or null: the first run's pipeline (its title, else its
 * key), "+N" for the others; `tooltip` names every one.
 */
export function pipelinePillModel(conversation, options = {}) {
  const runs = activePipelineRuns(conversation, options);
  if (!runs.length) return null;
  const first = runs[0];
  const more = runs.length - 1;
  const lines = runs.map((entry) => {
    const key = text(entry.pipelineKey);
    const name = nameOf(entry);
    const withKey = key && key !== name;
    if (entry.run) {
      return withKey
        ? t('pipelines.pill.lineKeyRun', 'Pipeline {name} ({key}), run {run}', { name, key, run: entry.run })
        : t('pipelines.pill.lineRun', 'Pipeline {name}, run {run}', { name, run: entry.run });
    }
    return withKey ? t('pipelines.pill.lineKey', 'Pipeline {name} ({key})', { name, key }) : t('pipelines.pill.name', 'Pipeline {name}', { name });
  });
  return {
    text: nameOf(first),
    more,
    tooltip: lines.join('\n'),
    pipelineId: text(first.pipelineId),
    runId: text(first.runId),
  };
}

/**
 * The pill as markup (a button: a tap opens the pipeline's run and nothing
 * under it, so a list row does not open too), or ''.
 */
export function pipelinePillHtml(model, { className = 'conv-pipeline-pill' } = {}) {
  if (!model) return '';
  const more = model.more > 0 ? ` +${model.more}` : '';
  const label = model.more > 0
    ? t('pipelines.pill.nameMore', 'Pipeline {name} +{more}', { name: model.text, more: model.more })
    : t('pipelines.pill.name', 'Pipeline {name}', { name: model.text });
  return [
    `<button type="button" class="${escapeHtml(className)}"`,
    ` data-pipeline-id="${escapeHtml(model.pipelineId)}" data-run-id="${escapeHtml(model.runId)}"`,
    ` title="${escapeHtml(model.tooltip)}" aria-label="${escapeHtml(label)}"`,
    ' onclick="openPipelineFromPill(event,this)">',
    `<span class="conv-pipeline-pill-text">${escapeHtml(model.text)}</span>`,
    more ? `<span class="conv-pipeline-pill-more">${escapeHtml(more)}</span>` : '',
    '</button>',
  ].join('');
}

/**
 * A run edge from the socket into the conversations (`conversations`: the
 * store, by id): the run's entry leaves the sessions it no longer works in
 * and joins those it works in now; an ended run leaves all. Answers the ids
 * whose entries changed. A payload without `sessions` (an older relay)
 * changes nothing.
 */
export function applyPipelineRunSessions(conversations, detail, { ended = endedPipelineRuns, edges = pipelineEdges } = {}) {
  if (!conversations || typeof conversations !== 'object') return [];
  if (detail?.action !== 'run' || !text(detail.runId) || !Array.isArray(detail.sessions)) return [];
  const runId = text(detail.runId);
  const over = ENDED_RUN_STATES.has(text(detail.state));
  if (over) ended?.add?.(runId);
  const now = new Set(over ? [] : detail.sessions.map(text).filter(Boolean));
  const changed = [];
  for (const [id, conversation] of Object.entries(conversations)) {
    if (!conversation || typeof conversation !== 'object') continue;
    const list = Array.isArray(conversation.pipelineActive) ? conversation.pipelineActive : [];
    const at = list.findIndex((entry) => text(entry?.runId) === runId);
    const wanted = now.has(String(id));
    if (at === -1 && !wanted) continue;
    edges?.note?.(id);
    if (at !== -1 && !wanted) {
      const rest = list.filter((_, index) => index !== at);
      conversation.pipelineActive = rest.length ? rest : null;
      changed.push(id);
      continue;
    }
    const entry = {
      pipelineId: text(detail.pipelineId),
      pipelineKey: text(detail.key) || text(detail.pipelineId),
      title: text(detail.title),
      runId,
      run: Number.isInteger(detail.runSeq) && detail.runSeq > 0 ? detail.runSeq : null,
    };
    if (at === -1) {
      conversation.pipelineActive = [...list, entry];
      changed.push(id);
    } else if (JSON.stringify(list[at]) !== JSON.stringify(entry)) {
      conversation.pipelineActive = list.map((item, index) => (index === at ? entry : item));
      changed.push(id);
    }
  }
  return changed;
}

/**
 * The pill's tap: that pipeline's run in the Pipelines view, and nothing
 * under the pill (a list row would open its session). `open` is
 * window.togglePipelinesView ({ focus, run }).
 */
export function openPipelineFromPill(event, node, { open = globalThis.window?.togglePipelinesView } = {}) {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  const pipelineId = text(node?.dataset?.pipelineId);
  if (!pipelineId || typeof open !== 'function') return null;
  return open({ focus: pipelineId, run: text(node.dataset.runId) });
}

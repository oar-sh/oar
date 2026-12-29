/**
 * What keeps a held relay from being idle (docs/host-maintenance.md): one
 * reading of the relay's work, with the decision for every background task.
 *
 * Blockers:
 * - a running turn, a runtime that only just started, an open CI run, CI
 *   state that is unknown or still being read (the host-activity collector's
 *   own blockers);
 * - a background sub-agent;
 * - a shell background task, unless it is a long-lived watcher: a Monitor
 *   task, or a task that has run longer than the threshold while its session
 *   has no running turn;
 * - a running step of another pipeline run that does work (a script, an
 *   agent, a check, a request), not one that only waits or routes.
 *
 * Without the per-task list the collector's one blocker per session stands:
 * nothing is exempt that could not be looked at.
 *
 * Pure: the caller hands in what it read.
 */

export const MONITOR_TASK_TYPES = Object.freeze(['monitor', 'local_monitor']);

/** Segment types whose running step is no work of its own: it waits on others, on the owner, or routes. */
export const WAITING_SEGMENT_TYPES = Object.freeze([
  'fanout', 'join', 'owner_gate', 'maintainer_gate', 'wait_control', 'pipeline', 'branch', 'pick', 'resources', 'relay_hold', 'relay_reboot',
]);

const text = (value) => String(value ?? '').trim();
const clip = (value, max) => {
  const line = text(value).replace(/\s+/g, ' ');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function hoursText(ms) {
  const hours = ms / 3_600_000;
  return hours >= 10 ? `${Math.round(hours)} h` : `${Math.round(hours * 10) / 10} h`;
}

/** Whether a running step of this segment type keeps the relay busy; an unknown type does. */
export function stepTypeIsWork(type) {
  return !WAITING_SEGMENT_TYPES.includes(text(type));
}

/**
 * The decision for one background task: `{ blocks, why }`.
 * `turnRunning`: its session has a running turn. `watcherMs`: the age from
 * which a task without a running turn counts as a watcher (0: never).
 */
export function decideTask(task, { turnRunning = false, watcherMs = 0, now = Date.now() } = {}) {
  if (task?.kind === 'subagent') return { blocks: true, why: 'a background sub-agent' };
  if (MONITOR_TASK_TYPES.includes(text(task?.type).toLowerCase())) return { blocks: false, why: 'a Monitor task (a watcher)' };
  const startedAt = Date.parse(text(task?.startedAt));
  if (!Number.isFinite(startedAt)) return { blocks: true, why: 'a background task (its start is not known)' };
  const age = Math.max(0, now - startedAt);
  if (watcherMs > 0 && age >= watcherMs) {
    if (turnRunning) return { blocks: true, why: `a background task running for ${hoursText(age)}, and its session has a running turn` };
    return { blocks: false, why: `running for ${hoursText(age)} with no running turn in its session (a watcher)` };
  }
  return { blocks: true, why: 'a background task' };
}

/**
 * One reading.
 *
 * @param {object}   args
 * @param {object}   [args.host]   the host-activity collector's answer ({ blockers })
 * @param {object[]|null} [args.tasks] the background tasks one by one (background-work-view.mjs backgroundTasks), or null
 * @param {object[]} [args.steps]  running steps of other runs: { pipeline, seq, segment, type }
 * @param {object|null} [args.hook] the pipeline's own check: { busy, reason }, or null (none)
 * @returns {{ blockers: { kind: string, detail: string }[], decisions: string[] }}
 */
export function readRelayBlockers({ host = null, tasks = null, steps = [], hook = null, watcherMs = 0, now = Date.now() } = {}) {
  const blockers = [];
  const decisions = [];
  const perTask = Array.isArray(tasks);
  const turnSessions = new Set();
  for (const blocker of Array.isArray(host?.blockers) ? host.blockers : []) {
    const kind = text(blocker?.kind) || 'work';
    if (kind === 'background' && perTask) continue;
    if (kind === 'turn' && blocker.conversationId) turnSessions.add(text(blocker.conversationId));
    const title = text(blocker?.title);
    const detail = clip(`${text(blocker?.detail) || kind}${title && kind !== 'ci' && kind !== 'ci-unknown' ? ` in "${title}"` : ''}`, 200);
    blockers.push({ kind, detail });
    decisions.push(`blocks: ${detail}`);
  }
  for (const task of perTask ? tasks : []) {
    const decision = decideTask(task, { turnRunning: turnSessions.has(text(task?.conversationId)), watcherMs, now });
    const name = `task "${clip(task?.description || task?.type || 'task', 80)}" in "${clip(task?.title || task?.conversationId, 60)}"`;
    if (decision.blocks) blockers.push({ kind: task?.kind === 'subagent' ? 'subagent' : 'background', detail: `${name}: ${decision.why}` });
    decisions.push(`${decision.blocks ? 'blocks' : 'does not block'}: ${name}: ${decision.why}`);
  }
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!stepTypeIsWork(step?.type)) continue;
    const detail = `step ${clip(step?.segment, 60)} (${text(step?.type) || 'unknown type'}) of pipeline ${clip(step?.pipeline, 60) || '?'}, run ${step?.seq ?? '?'}`;
    blockers.push({ kind: 'pipeline-step', detail });
    decisions.push(`blocks: ${detail}`);
  }
  if (hook && hook.busy !== false) {
    const detail = `the pipeline's own check says busy${text(hook.reason) ? `: ${clip(hook.reason, 200)}` : ''}`;
    blockers.push({ kind: 'hook', detail });
    decisions.push(`blocks: ${detail}`);
  } else if (hook) {
    decisions.push("does not block: the pipeline's own check says not busy");
  }
  return { blockers, decisions };
}

/** The blockers as one line for the gate's `reason` (at most `max` characters). */
export function blockersText(blockers, max = 1500) {
  const list = Array.isArray(blockers) ? blockers : [];
  return clip(list.map((blocker) => blocker.detail).join('; '), max);
}

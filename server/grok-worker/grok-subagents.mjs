/**
 * Grok's own sub-agents (its `spawn_subagent` tool), read from the ACP frames
 * that describe them. Pure: no IO. The turn's normalizer (the run in the turn
 * bubble) and the worker's background-tasks publisher (the panel row) each
 * hold a tracker and feed it the same frames, so both name a sub-agent by the
 * same run id.
 *
 * The frames:
 * - `session/update` tool_call `spawn_subagent` (`_meta["x.ai/tool"]` names it
 *   too), rawInput { description, prompt, background }; later updates retitle
 *   it with the description. For a background sub-agent the call completes at
 *   once ("Subagent started in background", with `subagent_id: <id>`): that
 *   is its start, not its end.
 * - `_x.ai/session/update` (a JSON-RPC method of its own) `subagent_spawned`
 *   { subagent_id, child_session_id, subagent_type, description, model } and
 *   `subagent_finished` { subagent_id, status, output, tool_calls, … }: the
 *   end. `turn_completed` and anything else there is ignored.
 * - `get_command_or_subagent_output` (kind `background_task_action`): the
 *   agent reads results; a TaskOutput result with a final status ends a
 *   sub-agent whose `subagent_finished` never came.
 *
 * The run id is the spawn tool call's id when the sub-agent can be tied to
 * one, else its subagent id. A `subagent_spawned` that comes before its call
 * starts the run under the subagent id, and the call (same description)
 * joins that run. The `subagent_id` in the call's answer has the last word
 * on which sub-agent a call is.
 */

export const SPAWN_SUBAGENT_TOOL = 'spawn_subagent';
export const SUBAGENT_OUTPUT_TOOL = 'get_command_or_subagent_output';

const MAX_DESCRIPTION_CHARS = 500;
const MAX_TRACKED_RUNS = 200;

function text(value) {
  return String(value ?? '').trim();
}

/** `_meta["x.ai/tool"]` of a tool frame, or {}. */
export function xaiToolMeta(update) {
  const meta = update?._meta?.['x.ai/tool'];
  return meta && typeof meta === 'object' ? meta : {};
}

function toolCallIdOf(update) {
  return text(update?.toolCallId || update?.tool_call_id || update?.id);
}

function frameKind(update) {
  return text(update?.sessionUpdate || update?.type);
}

/** A spawn_subagent call, by its tool meta or its name (not by a retitled update). */
export function isSpawnSubagentFrame(update) {
  const meta = xaiToolMeta(update);
  if (text(meta.name) === SPAWN_SUBAGENT_TOOL) return true;
  if (text(meta.kind) === 'task') return true;
  return text(update?.name || update?.toolName) === SPAWN_SUBAGENT_TOOL
    || text(update?.title) === SPAWN_SUBAGENT_TOOL;
}

/**
 * The agent reading (or waiting for) its background tasks' output: that one
 * tool by name. Its kind (`background_task_action`) is shared with the tools
 * that kill or stop a task.
 */
export function isSubagentOutputFrame(update) {
  const meta = xaiToolMeta(update);
  return text(meta.name) === SUBAGENT_OUTPUT_TOOL
    || text(update?.name || update?.toolName) === SUBAGENT_OUTPUT_TOOL
    || text(update?.title) === SUBAGENT_OUTPUT_TOOL;
}

/** The text of a rawOutput / content, whatever its shape. */
export function outputText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(outputText).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (value.content) return outputText(value.content);
  }
  return '';
}

const SUBAGENT_ID_LINE = /^\s*subagent_id:\s*([A-Za-z0-9._:-]+)\s*$/;

/**
 * `subagent_id: <id>` in the spawn call's answer: a line of its own, the last
 * one there is (a foreground answer's prose may quote such a text first).
 * Line by line: no regexp over the whole answer.
 */
export function subagentIdFromText(value) {
  const lines = String(value || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = SUBAGENT_ID_LINE.exec(lines[i]);
    if (match) return match[1];
  }
  return '';
}

/** A rawOutput of the output tool: `{ type: 'TaskOutput', … }`. */
export function isTaskOutputRaw(rawOutput) {
  return !!rawOutput && typeof rawOutput === 'object' && text(rawOutput.type) === 'TaskOutput';
}

/**
 * The answer without its trailing `subagent_id: <id>` line (a foreground
 * sub-agent's answer is its text; the id is for the agent). Line by line,
 * from the end: no regexp over the whole answer.
 */
export function withoutSubagentIdLine(value) {
  let rest = String(value || '').trimEnd();
  const cut = rest.lastIndexOf('\n');
  const last = rest.slice(cut + 1);
  if (/^\s*subagent_id:\s*\S+\s*$/.test(last)) rest = cut >= 0 ? rest.slice(0, cut).trimEnd() : '';
  return rest;
}

/**
 * The results of a TaskOutput rawOutput: `{ type: 'TaskOutput', Result }` or
 * `{ …, MultiResult: { results } }` (lower-case keys and a bare result read
 * as well). Each `{ taskId, status, exitCode, output }`.
 */
export function taskOutputResults(rawOutput) {
  if (!rawOutput || typeof rawOutput !== 'object') return [];
  const multi = rawOutput.MultiResult || rawOutput.multiResult || rawOutput.multi_result;
  let list = [];
  if (Array.isArray(multi?.results)) list = multi.results;
  else if (Array.isArray(rawOutput.results)) list = rawOutput.results;
  else if (rawOutput.Result || rawOutput.result) list = [rawOutput.Result || rawOutput.result];
  else if (rawOutput.task_id || rawOutput.taskId) list = [rawOutput];
  return list
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => ({
      taskId: text(entry.task_id || entry.taskId),
      status: text(entry.status).toLowerCase(),
      exitCode: Number.isInteger(entry.exit_code) ? entry.exit_code : (Number.isInteger(entry.exitCode) ? entry.exitCode : null),
      output: outputText(entry.output),
    }))
    .filter((entry) => entry.taskId);
}

/** completed | failed | cancelled, from Grok's sub-agent status words. */
export function normalizeSubagentEndStatus(status, exitCode = null) {
  const value = text(status).toLowerCase();
  if (value === 'cancelled' || value === 'canceled' || value === 'killed' || value === 'aborted' || value === 'interrupted') return 'cancelled';
  if (value === 'failed' || value === 'error' || value === 'errored' || value === 'timeout' || value === 'timed_out') return 'failed';
  if (Number.isInteger(exitCode) && exitCode !== 0) return 'failed';
  return 'completed';
}

const FINAL_TASK_STATUSES = new Set(['completed', 'complete', 'done', 'finished', 'succeeded', 'success', 'failed', 'error', 'errored', 'cancelled', 'canceled', 'killed', 'aborted', 'timeout', 'timed_out', 'interrupted']);

function clip(value, max = MAX_DESCRIPTION_CHARS) {
  return text(value).slice(0, max);
}

/**
 * One per reader. `read(update)` takes a `session/update` or
 * `_x.ai/session/update` payload and answers the lifecycle events it means:
 * `{ type: 'started', run }`, `{ type: 'ended', run, status, output }`.
 * `run`: { runId, toolCallId, subagentId, description, subagentType, model,
 * background, startedAt, steps }.
 */
export function createGrokSubagentTracker({ now = () => Date.now() } = {}) {
  const runs = new Map(); // runId → run
  const bySubagent = new Map(); // subagent id → runId
  const byToolCall = new Map(); // spawn tool call id → runId
  // Calls of the output tool, named by their first frame: the completing
  // frame may carry neither `_meta` nor the tool's name in its title.
  const outputCalls = new Set();

  function forgetOldest() {
    while (runs.size > MAX_TRACKED_RUNS) {
      const oldest = [...runs.values()].find((run) => run.ended);
      if (!oldest) break;
      runs.delete(oldest.runId);
      if (oldest.subagentId) bySubagent.delete(oldest.subagentId);
      if (oldest.toolCallId) byToolCall.delete(oldest.toolCallId);
    }
  }

  function link(run, subagentId) {
    const id = text(subagentId);
    if (!id || run.subagentId) return;
    run.subagentId = id;
    bySubagent.set(id, run.runId);
  }

  // The spawn call's own answer names its sub-agent, and wins over a link
  // made by description: two spawns with one description whose
  // `subagent_spawned` frames came in the other order were crossed, and
  // swap back (with what each sub-agent's frame said of it).
  function relink(run, subagentId) {
    const id = text(subagentId);
    if (!id || run.subagentId === id) return;
    const other = runs.get(bySubagent.get(id));
    // A sub-agent that is a run of its own (no call seen) stays that run.
    if (other && other !== run && !other.toolCallId) return;
    const previous = run.subagentId;
    if (other && other !== run) {
      other.subagentId = previous;
      if (previous) bySubagent.set(previous, other.runId);
      [run.subagentType, other.subagentType] = [other.subagentType, run.subagentType];
      [run.model, other.model] = [other.model, run.model];
    } else if (previous) {
      bySubagent.delete(previous);
    }
    run.subagentId = id;
    bySubagent.set(id, run.runId);
  }

  // A sub-agent whose `subagent_spawned` came before its spawn call: a run
  // of its own, not yet tied to a call, with the call's description.
  function earlySpawnFor(description) {
    const wanted = clip(description);
    if (!wanted) return null;
    return [...runs.values()].find((run) => !run.ended && !run.toolCallId && run.description === wanted) || null;
  }

  function snapshot(run) {
    const { ended, ...rest } = run;
    return { ...rest };
  }

  function end(run, status, output, extra = {}) {
    if (!run || run.ended) return [];
    run.ended = true;
    if (Number.isInteger(extra.steps)) run.steps = extra.steps;
    return [{ type: 'ended', run: snapshot(run), status, output: String(output || ''), ...(extra.summary ? { summary: extra.summary } : {}) }];
  }

  function newRun(fields) {
    const run = {
      runId: fields.runId,
      toolCallId: fields.toolCallId || '',
      subagentId: '',
      description: clip(fields.description) || 'Sub-agent',
      subagentType: clip(fields.subagentType, 80),
      model: clip(fields.model, 120),
      background: fields.background === true,
      startedAt: now(),
      steps: null,
      ended: false,
    };
    runs.set(run.runId, run);
    if (run.toolCallId) byToolCall.set(run.toolCallId, run.runId);
    forgetOldest();
    return run;
  }

  function readToolFrame(update, kind) {
    const toolCallId = toolCallIdOf(update);
    if (!toolCallId) return [];
    const status = text(update.status || (kind === 'tool_call' ? 'pending' : '')).toLowerCase();
    const input = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {};
    let run = runs.get(byToolCall.get(toolCallId));
    const events = [];

    if (!run && isSpawnSubagentFrame(update)) {
      const background = input.background === true || update._meta?.subagentBackground === true;
      run = earlySpawnFor(input.description);
      if (run) {
        // Its run started with its spawned frame: the call joins it.
        run.toolCallId = toolCallId;
        run.background = background;
        byToolCall.set(toolCallId, run.runId);
      } else {
        run = newRun({ runId: toolCallId, toolCallId, description: input.description, background });
        events.push({ type: 'started', run: snapshot(run) });
      }
    }
    if (run) {
      // The follow-up frames retitle the call with the description and say
      // whether it runs in the background.
      if (run.description === 'Sub-agent' && text(update.title) && text(update.title) !== SPAWN_SUBAGENT_TOOL) {
        run.description = clip(update.title);
      }
      if (input.run_in_background === true || input.background === true || update._meta?.subagentBackground === true) run.background = true;
      const answer = outputText(update.rawOutput) || outputText(update.content);
      relink(run, subagentIdFromText(answer));
      if (/started in background/i.test(answer)) run.background = true;
      if (status === 'failed' || status === 'error' || status === 'cancelled') {
        events.push(...end(run, normalizeSubagentEndStatus(status), withoutSubagentIdLine(answer)));
      } else if (status === 'completed' && !run.background) {
        // A foreground sub-agent ends with its call; its answer is its text.
        events.push(...end(run, 'completed', withoutSubagentIdLine(answer)));
      }
      return events;
    }

    const outputCall = isSubagentOutputFrame(update) || outputCalls.has(toolCallId);
    if (outputCall && status !== 'completed' && !outputCalls.has(toolCallId)) {
      outputCalls.add(toolCallId);
      while (outputCalls.size > MAX_TRACKED_RUNS) outputCalls.delete(outputCalls.values().next().value);
    }
    if (status === 'completed') outputCalls.delete(toolCallId);
    if ((outputCall || isTaskOutputRaw(update.rawOutput)) && status === 'completed') {
      // Fallback: a final status read through TaskOutput (the one end Grok
      // reports where no `subagent_finished` comes).
      for (const result of taskOutputResults(update.rawOutput)) {
        if (!FINAL_TASK_STATUSES.has(result.status)) continue;
        const target = runs.get(bySubagent.get(result.taskId));
        events.push(...end(target, normalizeSubagentEndStatus(result.status, result.exitCode), result.output));
      }
    }
    return events;
  }

  function readSpawned(update) {
    const subagentId = text(update.subagent_id || update.subagentId);
    if (!subagentId) return [];
    let run = runs.get(bySubagent.get(subagentId));
    const description = clip(update.description);
    if (!run) {
      // Tie it to a spawn call not yet tied to a sub-agent: the one with its
      // description, else the only one there is.
      const open = [...runs.values()].filter((entry) => !entry.subagentId && entry.toolCallId);
      run = open.find((entry) => description && entry.description === description)
        || (open.length === 1 ? open[0] : null);
      if (run) link(run, subagentId);
    }
    const events = [];
    if (!run) {
      // No spawn call seen (another reader's turn, or a build that sends
      // none): the sub-agent is its own run, and may outlive the turn.
      run = newRun({ runId: subagentId, description, background: true });
      link(run, subagentId);
      events.push({ type: 'started', run: snapshot(run) });
    }
    if (update.subagent_type || update.subagentType) run.subagentType = clip(update.subagent_type || update.subagentType, 80);
    if (update.model) run.model = clip(update.model, 120);
    if (description && run.description === 'Sub-agent') run.description = description;
    return events;
  }

  function readFinished(update) {
    const subagentId = text(update.subagent_id || update.subagentId);
    const run = runs.get(bySubagent.get(subagentId));
    if (!run) return [];
    const steps = Number.isInteger(update.tool_calls) ? update.tool_calls : null;
    const durationMs = Number(update.duration_ms);
    const summaryParts = [];
    if (Number.isInteger(steps)) summaryParts.push(`${steps} tool call${steps === 1 ? '' : 's'}`);
    if (Number.isFinite(durationMs) && durationMs > 0) summaryParts.push(`${Math.round(durationMs / 1000)} s`);
    return end(run, normalizeSubagentEndStatus(update.status), outputText(update.output), {
      steps,
      summary: summaryParts.join(', '),
    });
  }

  function read(update) {
    if (!update || typeof update !== 'object') return [];
    const kind = frameKind(update);
    if (kind === 'tool_call' || kind === 'tool_call_update') return readToolFrame(update, kind);
    if (kind === 'subagent_spawned') return readSpawned(update);
    if (kind === 'subagent_finished') return readFinished(update);
    return [];
  }

  return {
    read,
    /** The run a spawn tool call is, or null. */
    runOfToolCall: (toolCallId) => {
      const run = runs.get(byToolCall.get(text(toolCallId)));
      return run ? snapshot(run) : null;
    },
    /** Whether an id names a sub-agent this tracker knows. */
    isSubagentId: (id) => bySubagent.has(text(id)),
    /** Sub-agents not yet ended. */
    openRuns: () => [...runs.values()].filter((run) => !run.ended).map(snapshot),
    /** Ends one open run another reader saw end. */
    endRun: (runId, status = 'completed', output = '') => end(runs.get(text(runId)), normalizeSubagentEndStatus(status), output),
    /** Ends every open run (the agent process is gone). */
    endAll: (status = 'failed', output = '') => [...runs.values()].flatMap((run) => end(run, status, output)),
  };
}

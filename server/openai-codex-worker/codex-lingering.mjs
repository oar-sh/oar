/**
 * Lingering for Codex (plan §3.2): what Codex does not do itself. Codex keeps
 * a background command running after its turn and reports its output and
 * exit later (a late `item/commandExecution/outputDelta` and `item/completed`
 * with `exitCode`, under the old turn's id), and runs sub-agents on threads
 * of their own; neither wakes the model when it ends.
 *
 * - Commands: every commandExecution item with a process id is a terminal of
 *   the background-tasks publisher (grok-background-tasks.mjs, the same
 *   relay contract): a shell row once it has lived 2 s, its output in the
 *   task spool (read_task_output), a Stop, a settle notice with the exit code
 *   when it ends. Stop asks the app-server (thread/backgroundTerminals/
 *   terminate, keyed by Codex's process id) and the row counts as stopped
 *   only once Codex confirms it. Codex's `processId` is its own terminal id,
 *   NOT an OS pid (a background sleep reported 87735, its bash was 3758602):
 *   OAR never signals it.
 * - A command Codex asked OAR about (OAR's prompt rule, codex-rules.mjs)
 *   starts with no process id: Codex names it only in `item/completed`.
 *   While it runs there is no row (nothing a Stop could address); one that
 *   outlives the turn that started it is settled at its end (a row, closed
 *   with the exit code) and leaves its note like any other.
 * - Sub-agents: a `collabAgentToolCall` spawnAgent item names its child
 *   threads (`receiverThreadIds`); each is an agent row from then until the
 *   child thread's `turn/completed` (its last message is the row's output).
 *   Commands on a child thread get no row and no note of their own: only
 *   the main chat's commands do.
 * - Wake-up: a command or sub-agent that ends after the turn that started it
 *   leaves a note. A note is steered into the running turn (not into a
 *   compaction: it waits for that turn to end), and with the chat idle it
 *   opens a continuation turn (the runner registers the row with the relay).
 *   Notes that come together go as one.
 * - Codex exiting takes its processes and sub-agents with it: their rows end
 *   as failed, and nothing wakes the model for them.
 */
import { normalizeSubagentEndStatus } from '../grok-worker/grok-subagents.mjs';
import { codexCommandText } from './codex-normalizer.mjs';

export const CODEX_NOTE_TAIL_LINES = 40;
const MAX_NOTE_OUTPUT_CHARS = 6_000;
const MAX_TRACKED = 200;

function tailOf(text, lines = CODEX_NOTE_TAIL_LINES) {
  const value = String(text || '').replace(/\s+$/, '');
  if (!value) return '';
  const tail = value.split(/\r?\n/).slice(-lines).join('\n');
  return tail.length > MAX_NOTE_OUTPUT_CHARS ? tail.slice(-MAX_NOTE_OUTPUT_CHARS) : tail;
}

/** The note a background command leaves when it ends (Claude's task-notification shape). */
export function codexCommandNote({ taskId, command, exitCode = null, output = '', lost = false }) {
  const status = lost ? 'failed' : exitCode === 0 ? 'completed' : 'failed';
  const what = `Background command "${String(command || '').slice(0, 300)}"`;
  const summary = exitCode === null
    ? `${what} ended without an exit code`
    : exitCode === 0 ? `${what} completed (exit code 0)` : `${what} failed with exit code ${exitCode}`;
  const tail = tailOf(output);
  return [
    '<task-notification>',
    `<task-id>${taskId}</task-id>`,
    `<status>${status}</status>`,
    `<summary>${summary}</summary>`,
    '</task-notification>',
    tail ? `Last lines of its output:\n${tail}` : 'It printed nothing.',
  ].join('\n');
}

/** The note a sub-agent leaves when it ends. */
export function codexSubagentNote({ taskId, description, status, output = '' }) {
  const tail = tailOf(output, 200);
  return [
    '<task-notification>',
    `<task-id>${taskId}</task-id>`,
    `<status>${status}</status>`,
    `<summary>Sub-agent "${String(description || '').slice(0, 200)}" ${status}</summary>`,
    '</task-notification>',
    tail ? `Its last message:\n${tail}` : 'It left no message.',
  ].join('\n');
}

export function createCodexLingering({
  taskPublisher,
  // The runner's view: { mainThreadId(), activeTurnId(), isCompacting(),
  // steerNote(text) → Promise<boolean>, startContinuation(text) →
  // Promise<boolean>, terminateTerminal(threadId, processId) →
  // Promise<{ terminated: boolean }> }.
  runner,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  batchMs = 300,
  now = () => Date.now(),
  dbg = () => {},
} = {}) {
  // itemId → { taskId, command, processId, threadId, turnId, spooled, ended, terminating }
  const commands = new Map();
  // itemId → { turnId, threadId }: started with no process id (main thread only, at most MAX_TRACKED).
  const unaddressed = new Map();
  // child threadId → { taskId, description, spawnTurnId, lastText, ended }
  const subagents = new Map();
  const pending = [];
  let flushTimer = null;
  let flushing = Promise.resolve();

  function forgetOldest(map) {
    while (map.size > MAX_TRACKED) {
      const oldest = [...map.entries()].find(([, entry]) => entry.ended);
      if (!oldest) break;
      map.delete(oldest[0]);
    }
  }

  function note(text) {
    pending.push(text);
    if (flushTimer) return;
    flushTimer = setTimeoutImpl(() => { flushTimer = null; void flush(); }, batchMs);
    flushTimer?.unref?.();
  }

  /** The notes go: into the running turn, or as a continuation turn when idle. */
  function flush() {
    flushing = flushing.then(async () => {
      if (!pending.length) return;
      if (runner.activeTurnId()) {
        // A compaction is not steerable: its turn's end flushes again.
        if (runner.isCompacting()) return;
        const text = pending.join('\n\n');
        let steered = false;
        try { steered = await runner.steerNote(text); } catch (error) { dbg('note steer failed', error?.message || String(error)); }
        if (steered) pending.splice(0, pending.length);
        return;
      }
      const batch = pending.splice(0, pending.length);
      let started = false;
      try { started = await runner.startContinuation(batch.join('\n\n')); } catch (error) { dbg('continuation failed', error?.message || String(error)); }
      // No row from the relay: the notes stay for the next turn's end.
      if (started === false) pending.unshift(...batch);
    }).catch((error) => dbg('lingering flush failed', error?.message || String(error)));
    return flushing;
  }

  function processIdOf(item) {
    const value = item?.processId;
    return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  }

  /** Stop: Codex terminates its own terminal; true only once it says so. */
  async function terminate(entry) {
    try {
      const result = await runner.terminateTerminal(entry.threadId, entry.processId);
      if (result?.terminated !== true) {
        dbg('codex did not terminate the background terminal', entry.taskId);
        return false;
      }
      if (!entry.ended) taskPublisher.killed(entry.taskId);
      return true;
    } catch (error) {
      dbg('background terminal terminate failed', entry.taskId, error?.message || String(error));
      return false;
    }
  }

  /**
   * A frame of the main chat's thread (or one that names none). A sub-agent's
   * thread has its own turns: their ids are never the main chat's running
   * turn, so its commands would read as outliving a turn and wake an idle
   * chat. Its rows and its end come through the sub-agent row instead.
   */
  function onMainThread(threadId) {
    const value = String(threadId || '');
    const main = String(runner.mainThreadId() || '');
    return !value || !main || value === main;
  }

  function commandStarted(item, turnId, threadId) {
    const id = String(item?.id || '');
    const processId = processIdOf(item);
    if (!id || commands.has(id) || !onMainThread(threadId)) return;
    if (!processId) {
      unaddressed.set(id, { turnId: String(turnId || ''), threadId: String(threadId || '') });
      // Entries live past their turn (that is what they are for): the oldest go first.
      while (unaddressed.size > MAX_TRACKED) unaddressed.delete(unaddressed.keys().next().value);
      return;
    }
    const entry = {
      taskId: id, command: codexCommandText(item), processId, threadId: String(threadId || '') || runner.mainThreadId(),
      turnId: String(turnId || ''), spooled: '', ended: false, terminating: null,
    };
    commands.set(id, entry);
    forgetOldest(commands);
    void taskPublisher.started({
      terminalId: id,
      command: entry.command,
      startedAt: Number(item.startedAtMs) || now(),
      // The publisher counts the row stopped only if this resolves true.
      kill: () => {
        if (entry.ended) return Promise.resolve(false);
        entry.terminating = terminate(entry);
        return entry.terminating;
      },
    });
  }

  function commandOutput(itemId, delta) {
    const entry = commands.get(String(itemId || ''));
    if (!entry || entry.ended || !delta) return;
    entry.spooled += String(delta);
    if (entry.spooled.length > MAX_NOTE_OUTPUT_CHARS * 4) entry.spooled = entry.spooled.slice(-MAX_NOTE_OUTPUT_CHARS * 2);
    taskPublisher.output(entry.taskId, String(delta));
  }

  async function commandEnded(item) {
    const entry = commands.get(String(item?.id || ''));
    if (!entry || entry.ended) return;
    // A Stop under way: its answer decides stopped or failed.
    if (entry.terminating) await entry.terminating;
    if (entry.ended) return;
    entry.ended = true;
    // Output Codex gave the model before the command went on in the
    // background comes only in the item's aggregated output.
    const aggregated = String(item.aggregatedOutput || '');
    if (aggregated && aggregated.length > entry.spooled.length && aggregated.endsWith(entry.spooled)) {
      const head = aggregated.slice(0, aggregated.length - entry.spooled.length);
      taskPublisher.output(entry.taskId, entry.spooled ? `\n--- output before it ran in the background ---\n${head}` : head);
    }
    const exitCode = Number.isInteger(item.exitCode) ? item.exitCode : null;
    await taskPublisher.exited(entry.taskId, { exitCode });
    // Ended inside the turn that started it: the model saw it end.
    if (entry.turnId === runner.activeTurnId()) return;
    note(codexCommandNote({ taskId: entry.taskId, command: entry.command, exitCode, output: aggregated || entry.spooled }));
  }

  /**
   * The end of a command that started with no process id. Ended inside its
   * own turn: the model saw it, no row (as before). Outlived it: a row now,
   * closed by commandEnded with the exit code, and its note.
   */
  async function unaddressedEnded(item) {
    const id = String(item?.id || '');
    const seen = unaddressed.get(id);
    unaddressed.delete(id);
    if (!seen || commands.has(id) || !onMainThread(seen.threadId)) return;
    if (item.status === 'declined' || !seen.turnId || seen.turnId === runner.activeTurnId()) return;
    const entry = {
      taskId: id, command: codexCommandText(item), processId: processIdOf(item), threadId: seen.threadId || runner.mainThreadId(),
      turnId: seen.turnId, spooled: '', ended: false, terminating: null,
    };
    commands.set(id, entry);
    forgetOldest(commands);
    await taskPublisher.started({
      terminalId: id,
      command: entry.command,
      startedAt: Number(item.startedAtMs) || now(),
      publishNow: true,
      // Already over: nothing to stop.
      kill: () => Promise.resolve(false),
    });
    await commandEnded(item);
  }

  function subagentsSpawned(item, turnId) {
    const children = Array.isArray(item?.receiverThreadIds) ? item.receiverThreadIds : [];
    for (const child of children) {
      const id = String(child || '');
      if (!id || subagents.has(id)) continue;
      const entry = { taskId: id, description: String(item.prompt || 'Sub-agent').slice(0, 500), spawnTurnId: String(turnId || ''), lastText: '', ended: false };
      subagents.set(id, entry);
      forgetOldest(subagents);
      void taskPublisher.acpUpdate({ sessionUpdate: 'subagent_spawned', subagent_id: id, description: entry.description, model: item.model || '' });
    }
  }

  async function subagentEnded(threadId, turn) {
    const entry = subagents.get(threadId);
    if (!entry || entry.ended) return;
    entry.ended = true;
    const items = Array.isArray(turn?.items) ? turn.items : [];
    const last = [...items].reverse().find((item) => item?.type === 'agentMessage');
    const output = String(last?.text || entry.lastText || '');
    const status = normalizeSubagentEndStatus(turn?.status === 'interrupted' ? 'cancelled' : turn?.status);
    await taskPublisher.acpUpdate({ sessionUpdate: 'subagent_finished', subagent_id: threadId, status, output });
    if (runner.activeTurnId() && entry.spawnTurnId === runner.activeTurnId()) return;
    note(codexSubagentNote({ taskId: threadId, description: entry.description, status, output }));
  }

  /** Every notification of the app-server, before the turn sees it. */
  function observe(method, params = {}) {
    try {
      const item = params?.item;
      if ((method === 'item/started' || method === 'item/completed') && item?.type === 'commandExecution') {
        if (method === 'item/started') commandStarted(item, params.turnId, params.threadId);
        else if (!commands.has(String(item.id)) && unaddressed.has(String(item.id))) void unaddressedEnded(item);
        else {
          if (!commands.has(String(item.id)) && processIdOf(item) && item.status === 'inProgress') commandStarted(item, params.turnId, params.threadId);
          void commandEnded(item);
        }
        return;
      }
      if (method === 'item/commandExecution/outputDelta') {
        commandOutput(params.itemId, params.delta);
        return;
      }
      if (method === 'item/completed' && item?.type === 'collabAgentToolCall' && String(item.tool || '') === 'spawnAgent') {
        subagentsSpawned(item, params.turnId);
        return;
      }
      if (method === 'item/completed' && item?.type === 'agentMessage' && subagents.has(String(params.threadId || ''))) {
        subagents.get(String(params.threadId)).lastText = String(item.text || '');
        return;
      }
      if (method === 'turn/completed' && params.threadId && params.threadId !== runner.mainThreadId() && subagents.has(String(params.threadId))) {
        void subagentEnded(String(params.threadId), params.turn);
      }
    } catch (error) {
      dbg('lingering observe failed', method, error?.message || String(error));
    }
  }

  /** The running turn ended: notes held for it go now. */
  function turnSettled() {
    if (pending.length) void flush();
  }

  /** Codex is gone, and its processes and sub-agents with it. */
  async function codexExited() {
    unaddressed.clear();
    for (const entry of commands.values()) {
      if (entry.ended) continue;
      entry.ended = true;
      await taskPublisher.exited(entry.taskId, {});
    }
    for (const entry of subagents.values()) entry.ended = true;
    await taskPublisher.agentExited();
  }

  return {
    observe,
    turnSettled,
    codexExited,
    flush,
    pendingNotes: () => pending.length,
    /** Processes and sub-agents alive now: what dies with the worker (the recycle guard). */
    openCount: () => taskPublisher.openTerminalCount() + [...subagents.values()].filter((entry) => !entry.ended).length,
    backgroundTaskIds: () => taskPublisher.backgroundTaskIds(),
    close() {
      if (flushTimer) clearTimeoutImpl(flushTimer);
      taskPublisher.close?.();
    },
  };
}

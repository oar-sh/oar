/**
 * The Grok worker's background-tasks publisher: every ACP terminal the agent
 * opens (acp-host-services.mjs) is a shell row in the composer's
 * background-tasks panel, with a console the relay reads from the session's
 * spool file (shared/worker-runtime/task-output-spool.mjs), a Stop that kills
 * the terminal, and a settle notice with the exit code when it ends.
 *
 * Every sub-agent Grok spawns (spawn_subagent, read from the session's ACP
 * frames by grok-subagents.mjs) is an agent row from its spawn until
 * `subagent_finished`, however long after the turn that is: its console holds
 * the final output, its end is a settle notice, and the run in the turn
 * bubble is closed with it. No Stop: Grok's ACP has no cancel for one
 * sub-agent.
 *
 * Same relay contract as the Claude and Copilot workers: the set is posted
 * whole (REPLACE semantics) with its place in this worker's order
 * (`{ epoch, seq }`); the heartbeat carries the live ids and the relay asks
 * for the set again when its own differs; a settle notice the relay was not
 * there to take is kept and sent again after the next answered heartbeat.
 */
import { createKeptPosts } from '../../shared/worker-runtime/kept-posts.mjs';
import { createTaskOutputSpool } from '../../shared/worker-runtime/task-output-spool.mjs';
import { createGrokSubagentTracker } from './grok-subagents.mjs';

const MAX_DESCRIPTION_CHARS = 500;
// A bound on the post: the relay scrubs the command, then cuts it to 2,000.
const MAX_COMMAND_CHARS = 8000;
const SPOOL_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
// Ended terminals remembered for a late exit after their release.
const MAX_TRACKED_TERMINALS = 200;
// ACP runs every shell command through a terminal, most of them over in a
// moment; only one that lives this long becomes a row (and later a settle
// notice), so a `ls` never crowds the panel's ended rows.
export const GROK_TERMINAL_PUBLISH_AFTER_MS = 2_000;

export function createGrokTaskPublisher({
  api,
  sdkSessionId,
  spool = null,
  // The relay dropped the newest set: ask for a heartbeat (the worker wires
  // it to requestPulse), at most once per ten seconds.
  onBackgroundTaskSetStale = () => {},
  publishAfterMs = GROK_TERMINAL_PUBLISH_AFTER_MS,
  // The queue message id of the turn running now, '' between turns (the
  // worker wires it to the turn runner).
  activeTurnId = () => '',
  now = () => Date.now(),
  dbg = () => {},
} = {}) {
  const taskSpool = spool || (() => {
    try { return createTaskOutputSpool({ sessionId: sdkSessionId }); } catch (error) {
      dbg('task output spool unavailable', error?.message || String(error));
      return null;
    }
  })();
  // terminalId → { taskId, description, startedAt, kill, live, published,
  // publishTimer, exited, stopRequested, killRequested }. `live`: in the set.
  const terminals = new Map();
  // Grok's own sub-agents (grok-subagents.mjs): runId → { taskId,
  // description, startedAt, subagentType, model }, while they run. A row from
  // the spawn to `subagent_finished`, the turn's end notwithstanding.
  const subagents = createGrokSubagentTracker({ now });
  const subagentRows = new Map();
  const keptSettles = createKeptPosts({ api, dbg: (...args) => dbg('background task settle:', ...args) });
  const epoch = now();
  let seq = 0;
  let staleNotedAt = 0;

  // Ended tasks' files are kept about an hour for the relay; swept at start
  // and hourly.
  const sweep = () => {
    try { taskSpool?.sweep(); } catch (error) { dbg('task output spool sweep failed', error?.message || String(error)); }
  };
  sweep();
  const sweepTimer = setInterval(sweep, SPOOL_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();

  function outputPathFor(taskId) {
    if (!taskSpool) return '';
    try { return taskSpool.pathFor(taskId); } catch { return ''; }
  }

  function rowOf(entry) {
    const outputPath = outputPathFor(entry.taskId);
    return {
      taskId: entry.taskId,
      taskType: 'local_bash',
      description: entry.description,
      ...(entry.command ? { command: entry.command } : {}),
      startedAt: entry.startedAt,
      stoppable: true,
      ...(outputPath ? { outputPath, outputKind: 'spool' } : {}),
    };
  }

  function subagentRowOf(entry) {
    const outputPath = outputPathFor(entry.taskId);
    return {
      taskId: entry.taskId,
      taskType: 'local_agent',
      description: entry.description,
      startedAt: entry.startedAt,
      // Grok's ACP has no cancel for one sub-agent: no Stop.
      stoppable: false,
      // The run in the turn bubble this row is.
      toolUseId: entry.taskId,
      ...(entry.subagentType ? { subagentType: entry.subagentType } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(outputPath ? { outputPath, outputKind: 'spool' } : {}),
    };
  }

  function liveEntries() {
    return [...terminals.values()].filter((entry) => entry.live);
  }

  function liveRows() {
    return [
      ...liveEntries().map(rowOf),
      ...[...subagentRows.values()].map(subagentRowOf),
    ];
  }

  function publish({ resync = false } = {}) {
    const order = { epoch, seq: ++seq };
    return Promise.resolve()
      .then(() => api('POST', '/api/background-tasks', {
        conversationId: sdkSessionId,
        tasks: liveRows(),
        order,
        ...(resync ? { resync: true } : {}),
      }))
      .then((answer) => {
        // `stale` for the newest post: the relay holds no current set of
        // this worker. An older one was only overtaken.
        if (answer?.stale !== true || order.seq !== seq) return;
        dbg('the relay dropped the newest background task set', answer.reason || '');
        if (now() - staleNotedAt < 10_000) return;
        staleNotedAt = now();
        try { onBackgroundTaskSetStale(); } catch {}
      })
      .catch((error) => {
        dbg('background task publish failed', error?.message || String(error));
      });
  }

  function forgetOldest() {
    while (terminals.size > MAX_TRACKED_TERMINALS) {
      const oldest = [...terminals.entries()].find(([, entry]) => entry.exited || entry.released);
      if (!oldest) break;
      clearTimeout(oldest[1].publishTimer);
      terminals.delete(oldest[0]);
    }
  }

  /**
   * `terminal/create` spawned a process. `publishNow`: a row at once, not
   * after publishAfterMs (a process first known at its end, so its exit
   * right after still settles a row).
   */
  function started({ terminalId, command = '', startedAt = now(), kill = () => {}, publishNow = false } = {}) {
    const taskId = String(terminalId || '').trim();
    if (!taskId) return Promise.resolve();
    const entry = {
      taskId,
      description: String(command || '').trim().slice(0, MAX_DESCRIPTION_CHARS) || 'Terminal',
      // The whole command line (the description is cut shorter), for the
      // console's `| tail` marker.
      command: String(command || '').trim().slice(0, MAX_COMMAND_CHARS),
      startedAt,
      kill,
      live: false,
      published: false,
      publishTimer: null,
      exited: false,
      released: false,
      stopRequested: false,
      killRequested: false,
    };
    terminals.set(taskId, entry);
    forgetOldest();
    // Output is spooled from the first byte (output() below), so the console
    // is complete when the row appears.
    const show = () => {
      entry.publishTimer = null;
      if (entry.exited || entry.released) return Promise.resolve();
      entry.live = true;
      entry.published = true;
      return publish();
    };
    if (publishNow || !(publishAfterMs > 0)) return show();
    entry.publishTimer = setTimeout(show, publishAfterMs);
    entry.publishTimer.unref?.();
    return Promise.resolve();
  }

  /** A chunk of the terminal's stdout/stderr, as it arrives. */
  function output(terminalId, chunk) {
    const taskId = String(terminalId || '').trim();
    if (!taskId || !taskSpool || !terminals.has(taskId)) return;
    const result = taskSpool.append(taskId, chunk);
    if (result && result.ok === false) dbg('task output spool append failed', taskId);
  }

  /** The agent killed its own terminal (terminal/kill or release): a stop, not a failure. */
  function killed(terminalId) {
    const entry = terminals.get(String(terminalId || '').trim());
    if (entry && !entry.exited) entry.killRequested = true;
  }

  /** `terminal/release`: the agent is done with it; the row goes. */
  function released(terminalId) {
    const entry = terminals.get(String(terminalId || '').trim());
    if (!entry || entry.released) return Promise.resolve();
    entry.released = true;
    clearTimeout(entry.publishTimer);
    entry.publishTimer = null;
    if (!entry.live) return Promise.resolve();
    entry.live = false;
    return publish();
  }

  /** The process exited: say how, then publish the set without it. */
  async function exited(terminalId, exitStatus = {}) {
    const taskId = String(terminalId || '').trim();
    const entry = terminals.get(taskId);
    if (!entry || entry.exited) return;
    entry.exited = true;
    clearTimeout(entry.publishTimer);
    entry.publishTimer = null;
    const wasLive = entry.live;
    entry.live = false;
    try { taskSpool?.end?.(taskId); } catch {}
    // Never shown: nothing to settle (its spool file is swept with the rest).
    if (!entry.published) return;
    const exitCode = Number.isInteger(exitStatus?.exitCode) ? exitStatus.exitCode : null;
    const signal = String(exitStatus?.signal || '').trim();
    const status = entry.stopRequested || entry.killRequested
      ? 'stopped'
      : (exitCode === 0 ? 'completed' : 'failed');
    const outputPath = outputPathFor(taskId);
    await keptSettles.post('/api/background-task-settled', {
      conversationId: sdkSessionId,
      taskId,
      toolUseId: null,
      status,
      summary: exitCode !== null ? `exit code ${exitCode}` : (signal ? `killed by ${signal}` : null),
      description: entry.description,
      ...(entry.command ? { command: entry.command } : {}),
      taskType: 'local_bash',
      startedAt: entry.startedAt,
      // Absent rather than null: a killed process has no exit code.
      ...(exitCode !== null ? { exitCode } : {}),
      ...(outputPath ? { outputPath, outputKind: 'spool' } : {}),
    });
    if (wasLive) await publish();
  }

  function spoolLine(taskId, line) {
    if (!taskSpool || !line) return;
    const result = taskSpool.append(taskId, line.endsWith('\n') ? line : `${line}\n`);
    if (result && result.ok === false) dbg('task output spool append failed', taskId);
  }

  function currentTurnId() {
    try { return String(activeTurnId() || ''); } catch { return ''; }
  }

  function subagentStarted(run) {
    if (subagentRows.has(run.runId)) return null;
    const entry = {
      taskId: run.runId,
      description: run.description,
      startedAt: run.startedAt,
      subagentType: run.subagentType,
      model: run.model,
      turnId: currentTurnId(),
    };
    subagentRows.set(run.runId, entry);
    // The console has something to show while it runs; the output follows
    // at its end.
    spoolLine(entry.taskId, `Sub-agent started: ${entry.description}`);
    return entry;
  }

  async function subagentEnded(event) {
    const { run } = event;
    const entry = subagentRows.get(run.runId);
    if (!entry) return;
    subagentRows.delete(run.runId);
    if (event.output.trim()) spoolLine(entry.taskId, `\n${event.output.trim()}`);
    spoolLine(entry.taskId, `\nSub-agent ${event.status}${event.summary ? ` (${event.summary})` : ''}.`);
    try { taskSpool?.end?.(entry.taskId); } catch {}
    const outputPath = outputPathFor(entry.taskId);
    await keptSettles.post('/api/background-task-settled', {
      conversationId: sdkSessionId,
      taskId: entry.taskId,
      toolUseId: entry.taskId,
      status: event.status,
      summary: event.summary || null,
      description: entry.description,
      taskType: 'local_agent',
      startedAt: entry.startedAt,
      ...(Number.isInteger(run.steps) ? { steps: run.steps } : {}),
      ...(outputPath ? { outputPath, outputKind: 'spool' } : {}),
    });
    await publish();
    // A sub-agent that ends in the turn that spawned it has its output put
    // into its run by that turn (a stream on the run's lane). One that ends
    // later, or between turns, has no turn that knows it: its output goes
    // into the run's record here, for the sub-agent viewer.
    const output = event.output.trim();
    if (output && (!entry.turnId || entry.turnId !== currentTurnId())) {
      await Promise.resolve()
        .then(() => api('POST', '/api/subagent-timeline', {
          conversationId: sdkSessionId,
          subagentRunId: entry.taskId,
          entries: [{ key: `grok:output:${entry.taskId}`, kind: 'text', text: output, done: true }],
        }))
        .catch((error) => dbg('sub-agent output post failed', error?.message || String(error)));
    }
    // The run in the bubble ends too, also when its turn is long over (a
    // post without messageId updates a run the relay knows; one it does not
    // know is refused, and that is fine).
    await Promise.resolve()
      .then(() => api('POST', '/api/subagent-run', {
        conversationId: sdkSessionId,
        subagentRunId: entry.taskId,
        status: event.status,
      }))
      .catch((error) => dbg('sub-agent run close failed', error?.message || String(error)));
  }

  async function applySubagentEvents(events) {
    let added = false;
    for (const event of events) {
      if (event.type === 'started') {
        if (subagentStarted(event.run)) added = true;
        continue;
      }
      if (event.type === 'ended') {
        if (added) {
          added = false;
          await publish();
        }
        await subagentEnded(event);
      }
    }
    if (added) await publish();
  }

  /** A `session/update` or `_x.ai/session/update` frame of the session. */
  function acpUpdate(update) {
    const events = subagents.read(update);
    if (!events.length) return Promise.resolve();
    return applySubagentEvents(events).catch((error) => {
      dbg('sub-agent row update failed', error?.message || String(error));
    });
  }

  /**
   * The turn's reader saw a sub-agent end (its run in the bubble closed): the
   * row ends too, should this reader have missed the frame that said so.
   */
  function subagentRunEnded(runId, status) {
    const id = String(runId || '').trim();
    if (!id || !subagentRows.has(id)) return Promise.resolve();
    return applySubagentEvents(subagents.endRun(id, status, ''))
      .catch((error) => dbg('sub-agent row close failed', error?.message || String(error)));
  }

  /** The Grok agent process is gone, and its sub-agents with it. */
  function agentExited() {
    return applySubagentEvents(subagents.endAll('failed', ''))
      .catch((error) => dbg('sub-agent rows close failed', error?.message || String(error)));
  }

  /** The panel's Stop (worker control `stop_background_task`). */
  function stop(taskId) {
    const entry = terminals.get(String(taskId || '').trim());
    if (!entry || !entry.live || entry.exited) return false;
    entry.stopRequested = true;
    try {
      const result = entry.kill();
      // An asynchronous kill that reports false did not stop it (Codex).
      if (result && typeof result.then === 'function') {
        result.then((stopped) => { if (stopped === false && !entry.exited) entry.stopRequested = false; },
          () => { if (!entry.exited) entry.stopRequested = false; });
      }
      return true;
    } catch (error) {
      dbg('terminal stop failed', entry.taskId, error?.message || String(error));
      return false;
    }
  }

  return {
    started,
    output,
    killed,
    released,
    exited,
    stop,
    acpUpdate,
    agentExited,
    subagentRunEnded,
    /** The ids of the live rows (terminals and sub-agents), for the heartbeat's digest. */
    backgroundTaskIds: () => liveRows().map((row) => row.taskId),
    /**
     * Terminals whose process runs and that the agent has not released, from
     * the moment they start: a superset of the live ids, which wait out the
     * publish grace first. What may die with the worker, so the relay must
     * not replace it while any is open (the steering snapshot's count); a
     * `sleep 600` started a second before a recycle is as live as one the
     * panel already shows.
     */
    openTerminalCount: () => [...terminals.values()].filter((entry) => !entry.exited && !entry.released).length,
    /** The relay asked for the set again (heartbeat answer). */
    resync: () => publish({ resync: true }),
    /** The relay answered a heartbeat: settle notices kept for it go out. */
    flushKeptSettles: () => keptSettles.flush(),
    keptSettleCount: () => keptSettles.size(),
    sweep,
    close() {
      clearInterval(sweepTimer);
      for (const entry of terminals.values()) clearTimeout(entry.publishTimer);
    },
  };
}

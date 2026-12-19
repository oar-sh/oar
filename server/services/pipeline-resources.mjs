'use strict';

/**
 * The relay's resource line for pipeline steps (plan S5.3, S5.4): one GPU slot
 * per relay, taken in order.
 *
 * A step whose segment needs the GPU takes the slot in the engine's
 * beforeStart hook, or waits there with a reason ("waiting for GPU (2nd in
 * line)"). The slot is freed when the step ends (onStepEnded), and the engine
 * is poked so the next wait in line takes it. A paired relay's script ticket
 * (pipeline-scripts.mjs, `peer:<relay>:<step>`) waits in the same line.
 *
 * The line lives in `pipeline_resource_waits` (migration 0063), so it outlives
 * a restart. The engine's beforeStart hook is synchronous, so a take is one
 * SQLite transaction instead of the keyed mutex: queue, look at the line,
 * grant. Rules of a take:
 *
 * - waits are served in queued_at order; one holder at a time;
 * - a wait whose run does not run now (paused, holding) keeps its place but is
 *   passed over, so it does not block the line;
 * - a local wait whose step has ended (or is gone) is released on sight.
 *
 * To hold steps for a while, put a wait_control segment before them; the
 * line has no switch of its own.
 */

import { randomBytes } from 'node:crypto';

import { createPipelineResourceWaitRepository } from '../repositories/pipeline-resource-wait-repository.mjs';

export const PIPELINE_RESOURCE_NAMES = Object.freeze(['gpu']);
export const PIPELINE_PEER_TICKET_PREFIX = 'peer:';

const ACTIVE_STEP_STATES = ['ready', 'waiting', 'running', 'held'];
const WAITING_STEP_STATES = ['ready', 'waiting'];
const LABELS = Object.freeze({ gpu: 'GPU' });

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** 1 → '1st', 2 → '2nd', 11 → '11th', 23 → '23rd'. */
export function ordinal(n) {
  const value = Math.max(0, Math.trunc(Number(n) || 0));
  const tens = value % 100;
  if (tens >= 11 && tens <= 13) return `${value}th`;
  return `${value}${({ 1: 'st', 2: 'nd', 3: 'rd' })[value % 10] || 'th'}`;
}

/** The wait reason a step shows: "waiting for GPU (2nd in line)". */
export function resourceWaitText({ resource = 'gpu', position = 0 } = {}) {
  const label = LABELS[resource] || resource;
  const place = position > 0 ? ` (${ordinal(position)} in line)` : '';
  return `waiting for ${label}${place}`;
}

/** The resources a segment needs (its `needs` list, known names only). */
export function segmentNeeds(segment) {
  const list = Array.isArray(segment?.needs) ? segment.needs : [];
  return [...new Set(list.filter((name) => PIPELINE_RESOURCE_NAMES.includes(name)))];
}

export const isPeerTicket = (stepId) => String(stepId || '').startsWith(PIPELINE_PEER_TICKET_PREFIX);

export function createPipelineResources({
  db,
  repository = createPipelineResourceWaitRepository(db),
  // The relay whose line this is (the relay's instance id); rows of other ids are not read.
  relayKey = () => 'this',
  // The slot was freed: waits may move (the engine's poke, the tickets).
  onFreed = null,
  // Whether a run may start steps now (the engine's startsAllowedFor). Without
  // it: a run that runs, not one that holds.
  canStart = null,
  now = () => Date.now(),
  randomId = () => `rw_${randomBytes(9).toString('base64url')}`,
  logger = console,
} = {}) {
  if (!db) throw new Error('createPipelineResources needs db');
  const repo = repository;
  const iso = () => new Date(now()).toISOString();
  const warn = (message) => logger?.warn?.(`[pipelines] ${message}`);
  const relay = () => text(relayKey()) || 'this';
  function freed() {
    try {
      onFreed?.();
    } catch (error) {
      warn(`a freed resource was not told: ${error?.message || error}`);
    }
  }

  // A local wait whose step ended or went away holds no place any more.
  const stale = (row) => !isPeerTicket(row.step_id)
    && (!row.step_state || row.step_superseded_at || !ACTIVE_STEP_STATES.includes(row.step_state));
  // Who may take the slot now: a ticket, or a waiting step of a run whose
  // starts the engine does not block (the scheduler's own rule).
  function runMayStart(row) {
    if (typeof canStart !== 'function') return row.run_state === 'running';
    try {
      return canStart(row.run_id) === true;
    } catch (error) {
      warn(`whether run ${row.run_id} may start steps could not be read: ${error?.message || error}`);
      return false;
    }
  }
  const eligible = (row) => isPeerTicket(row.step_id) || (WAITING_STEP_STATES.includes(row.step_state) && runMayStart(row));

  function openLine(resource) {
    const at = iso();
    const rows = [];
    for (const row of repo.line(relay(), resource)) {
      if (stale(row)) repo.release(row.id, at);
      else rows.push(row);
    }
    return rows;
  }

  /**
   * Queues the step for the resource (once) and grants it when it is first
   * among the waits that can take it and nobody holds it.
   * Answers { granted: true } or { granted: false, position }.
   */
  function take({ stepId, runId = '', resource = 'gpu' } = {}) {
    const id = text(stepId);
    if (!id || !PIPELINE_RESOURCE_NAMES.includes(resource)) throw new Error('take needs a step id and a known resource');
    return repo.transaction(() => {
      let mine = repo.openOfStep(id, resource);
      if (mine?.granted_at) return { granted: true };
      if (!mine) {
        repo.insert({ id: randomId(), relay: relay(), resource, step_id: id, run_id: text(runId), queued_at: iso() });
        mine = repo.openOfStep(id, resource);
      }
      const rows = openLine(resource);
      const position = rows.findIndex((row) => row.id === mine.id) + 1;
      if (rows.some((row) => row.granted_at)) return { granted: false, position };
      const first = rows.find((row) => !row.granted_at && eligible(row));
      if (first?.id !== mine.id) return { granted: false, position };
      repo.grant(mine.id, iso());
      return { granted: true };
    });
  }

  /** Frees every open wait or hold of the step (it ended); the line is told when one was open. */
  function release(stepId) {
    const id = text(stepId);
    if (!id) return 0;
    const count = repo.releaseOfStep(id, iso());
    if (count) freed();
    return count;
  }

  /**
   * Boot: a process that held the resource before the restart and still runs
   * keeps it under `holdId`, ahead of the line. Granted when nobody holds it; else nothing is written (the holder
   * keeps it) and { granted: false } answers. Ends with release(holdId).
   */
  function hold({ holdId, resource = 'gpu' } = {}) {
    const id = text(holdId);
    if (!id || !PIPELINE_RESOURCE_NAMES.includes(resource)) throw new Error('hold needs an id and a known resource');
    return repo.transaction(() => {
      const mine = repo.openOfStep(id, resource);
      if (mine?.granted_at) return { granted: true };
      if (openLine(resource).some((row) => row.granted_at)) return { granted: false };
      const at = iso();
      const rowId = mine?.id || randomId();
      if (!mine) repo.insert({ id: rowId, relay: relay(), resource, step_id: id, run_id: '', queued_at: at });
      repo.grant(rowId, at);
      return { granted: true };
    });
  }

  /** The open line of a resource, in order: [{ position, stepId, runId, peer, granted, queuedAt }]. */
  function line(resource = 'gpu') {
    return openLine(resource).map((row, index) => ({
      position: index + 1,
      stepId: row.step_id,
      runId: row.run_id,
      peer: isPeerTicket(row.step_id),
      granted: !!row.granted_at,
      queuedAt: row.queued_at,
    }));
  }

  /**
   * Boot: a paired relay's ticket did not survive the restart, and a local
   * wait whose step is no longer live holds no place. Waits of live steps keep
   * their place; a running step's hold ends with its step (restore).
   */
  function sweep() {
    const at = iso();
    let released = 0;
    for (const resource of PIPELINE_RESOURCE_NAMES) {
      for (const row of repo.line(relay(), resource)) {
        if (!isPeerTicket(row.step_id) && !stale(row)) continue;
        if (repo.release(row.id, at)) released += 1;
      }
    }
    return released;
  }

  return { take, hold, release, line, sweep };
}

/**
 * The engine hooks of the line: beforeStart takes the resources a local step
 * needs (or names its wait), onStepEnded frees them. `needsOf(step, run)` says
 * what a step needs here: [] for a step that runs elsewhere or needs nothing.
 */
export function pipelineResourceHooks({ resources, needsOf }) {
  return {
    // After every other beforeStart hook: a step that waits for something else
    // (a session cap) does not take the GPU meanwhile.
    last: true,
    beforeStart(step, run) {
      const needs = needsOf(step, run);
      for (const resource of needs) {
        const answer = resources.take({ stepId: step.id, runId: run.id, resource });
        if (!answer.granted) return { wait: resourceWaitText({ resource, position: answer.position }) };
      }
      return null;
    },
    onStepEnded(step) {
      resources.release(step.id);
    },
  };
}

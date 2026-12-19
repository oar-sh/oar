'use strict';

// Message search off the relay's event loop: one worker thread
// (message-search-worker.mjs) with its own read-only connection answers the
// searches, one at a time in the order they come; the others wait here. A
// search that runs longer than the timeout is answered with an error, and its
// worker is stopped and replaced; a worker that dies fails the search it ran.
// Either way the searches waiting behind it go to the new worker. Where no worker can start (no
// worker_threads, a database the worker cannot open, an in-memory one), the
// searches run in the relay's own process as before, said once in the log.
import { Worker } from 'node:worker_threads';

import { runMessageSearch } from './message-search-run.mjs';

export const MESSAGE_SEARCH_TIMEOUT_MS = 20_000;
const CLOSE_WAIT_MS = 1_000;
const WORKER_URL = new URL('./message-search-worker.mjs', import.meta.url);

/** An error a search answers with: `code` SEARCH_TIMEOUT, SEARCH_WORKER_FAILED or SEARCH_CLOSED. */
export class MessageSearchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MessageSearchError';
    this.code = code;
  }
}

/**
 * `dbPath`: the relay's database file; `stmts`: the relay's own statements
 * (message-repository.mjs), for the in-process path. `search(params)` takes
 * what runMessageSearch takes and resolves to what it returns.
 */
export function createMessageSearchService({
  dbPath,
  stmts,
  logger = console,
  timeoutMs = MESSAGE_SEARCH_TIMEOUT_MS,
  WorkerImpl = Worker,
  workerUrl = WORKER_URL,
  workerData = {},
} = {}) {
  const waiting = [];
  let running = null;
  let nextId = 1;
  let worker = null;
  let ready = false;
  let fallbackReason = '';
  let closed = false;
  let closing = null;
  const seconds = `${Number((timeoutMs / 1000).toFixed(1))} s`;

  const runInProcess = (params) => runMessageSearch(stmts, params);

  function settle(entry, outcome) {
    clearTimeout(entry.timer);
    if (running === entry) running = null;
    if ('error' in outcome) entry.reject(outcome.error);
    else entry.resolve(outcome.value);
  }

  // Every search still to answer, the running one first, and none left here.
  function takeAll() {
    const all = running ? [running, ...waiting] : [...waiting];
    waiting.length = 0;
    return all;
  }

  function pump() {
    if (!ready || running || !waiting.length) return;
    running = waiting.shift();
    const entry = running;
    entry.timer = setTimeout(() => onTimeout(entry), timeoutMs);
    entry.timer.unref?.();
    worker.postMessage({ type: 'search', id: entry.id, params: entry.params });
  }

  function stopWorker() {
    const stopped = worker;
    worker = null;
    ready = false;
    if (stopped) void Promise.resolve().then(() => stopped.terminate()).catch(() => {});
  }

  function fallBack(reason) {
    if (!fallbackReason) {
      fallbackReason = reason;
      logger?.warn?.(`[search] message search runs in the relay's process: its worker could not start (${reason}).`);
    }
    stopWorker();
    for (const entry of takeAll()) {
      try {
        settle(entry, { value: runInProcess(entry.params) });
      } catch (error) {
        settle(entry, { error });
      }
    }
  }

  function onMessage(from, message) {
    if (from !== worker) return;
    if (message?.type === 'ready') {
      ready = true;
      pump();
    } else if (message?.type === 'fatal') {
      fallBack(String(message.message || 'the database did not open'));
    } else if (message?.type === 'result') {
      if (!running || running.id !== message.id) return;
      if (message.ok) settle(running, { value: message.value });
      else settle(running, { error: new Error(String(message.message || 'Search failed')) });
      pump();
    }
  }

  // The running search ended badly: its worker goes, a new one takes the rest.
  function replaceWorker(error) {
    if (running) settle(running, { error });
    stopWorker();
    if (waiting.length && !fallbackReason && !closed) startWorker();
  }

  function onGone(from, reason) {
    if (from !== worker) return;
    if (!ready) {
      fallBack(reason);
      return;
    }
    logger?.warn?.(`[search] the message search worker stopped (${reason}); a new one takes the next search.`);
    replaceWorker(new MessageSearchError('SEARCH_WORKER_FAILED', 'Search stopped unexpectedly. Try again.'));
  }

  function onTimeout(entry) {
    if (running !== entry) return;
    logger?.warn?.(`[search] a message search ran past ${timeoutMs} ms; its worker is replaced.`);
    replaceWorker(new MessageSearchError('SEARCH_TIMEOUT', `Search took longer than ${seconds} and was stopped. Try more specific words.`));
  }

  function startWorker() {
    let started;
    try {
      started = new WorkerImpl(workerUrl, { workerData: { ...workerData, dbPath } });
    } catch (error) {
      fallBack(String(error?.message || error));
      return;
    }
    worker = started;
    ready = false;
    started.unref?.();
    started.on('message', (message) => onMessage(started, message));
    started.on('error', (error) => onGone(started, String(error?.message || error)));
    started.on('exit', (code) => onGone(started, `exit code ${code}`));
  }

  function search(params) {
    if (closed) return Promise.reject(new MessageSearchError('SEARCH_CLOSED', 'The relay is shutting down.'));
    if (!fallbackReason && !worker) {
      if (!dbPath || dbPath === ':memory:') fallBack('no database file');
      else startWorker();
    }
    if (fallbackReason) {
      try {
        return Promise.resolve(runInProcess(params));
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return new Promise((resolve, reject) => {
      waiting.push({ id: nextId++, params, resolve, reject, timer: null });
      pump();
    });
  }

  /** Closes the worker's connection and ends it; searches still to answer fail. */
  function dispose() {
    if (closing) return closing;
    closed = true;
    for (const entry of takeAll()) settle(entry, { error: new MessageSearchError('SEARCH_CLOSED', 'The relay is shutting down.') });
    const ending = worker;
    worker = null;
    ready = false;
    if (!ending) {
      closing = Promise.resolve();
      return closing;
    }
    closing = new Promise((resolve) => {
      const timer = setTimeout(() => {
        void Promise.resolve().then(() => ending.terminate()).catch(() => {}).finally(resolve);
      }, CLOSE_WAIT_MS);
      timer.unref?.();
      ending.once('exit', () => { clearTimeout(timer); resolve(); });
      try { ending.postMessage({ type: 'close' }); } catch { clearTimeout(timer); resolve(); }
    });
    return closing;
  }

  /** What the service runs on: `worker` (started or not yet), `in-process` with the reason, or `closed`. */
  function status() {
    if (closed) return { mode: 'closed' };
    if (fallbackReason) return { mode: 'in-process', reason: fallbackReason };
    return { mode: 'worker', running: Boolean(worker), ready, threadId: worker?.threadId ?? null };
  }

  return { search, dispose, status };
}

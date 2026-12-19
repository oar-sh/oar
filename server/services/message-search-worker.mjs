'use strict';

// The message search's worker thread (message-search-service.mjs starts it):
// its own read-only connection to the relay's database, opened once, and the
// statements of message-search-run.mjs on it. Searches come in one at a time
// and are answered in order, so a slow one never holds the relay's event
// loop. Each search reads in a transaction of its own: one snapshot for the
// count, the page and the snippets, taken when the search starts, so it sees
// every write committed before then (the database is in WAL mode).
//
// Messages in: { type: 'search', id, params } and { type: 'close' }.
// Messages out: { type: 'ready' } once the database is open, or
// { type: 'fatal', message } when it cannot be; then { type: 'result', id,
// ok, value | message } per search.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';

import { prepareMessageSearchStatements, runMessageSearch } from './message-search-run.mjs';

// Tests only: a pause before each search, to stand for a slow query. The
// test holds the shared cell: [0] the pause in ms (read before each search),
// [1] what the pause waits on.
const delayCell = workerData?.delay instanceof SharedArrayBuffer ? new Int32Array(workerData.delay) : null;

let db = null;
let search = null;
try {
  db = new Database(String(workerData?.dbPath || ''), { readonly: true, fileMustExist: true });
  db.pragma('query_only = ON');
  const stmts = prepareMessageSearchStatements(db);
  search = db.transaction((params) => runMessageSearch(stmts, params));
  parentPort.postMessage({ type: 'ready' });
} catch (error) {
  try { db?.close(); } catch {}
  db = null;
  parentPort.postMessage({ type: 'fatal', message: String(error?.message || error) });
  parentPort.close();
}

if (db) {
  parentPort.on('message', (message) => {
    if (message?.type === 'close') {
      try { db.close(); } catch {}
      parentPort.close();
      return;
    }
    if (message?.type !== 'search') return;
    try {
      const delayMs = delayCell ? Atomics.load(delayCell, 0) : 0;
      if (delayMs > 0) Atomics.wait(delayCell, 1, 0, delayMs);
      parentPort.postMessage({ type: 'result', id: message.id, ok: true, value: search(message.params) });
    } catch (error) {
      parentPort.postMessage({ type: 'result', id: message.id, ok: false, message: String(error?.message || error) });
    }
  });
}

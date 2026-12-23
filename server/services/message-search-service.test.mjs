import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { openRelayDatabase, sqliteFilePath } from './database-file.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { buildMessageSearchMatchQuery } from './message-search-query.mjs';
import { runMessageSearch } from './message-search-run.mjs';
import { createMessageSearchService, MessageSearchError } from './message-search-service.mjs';

// The message search worker on a small generated database file in WAL mode,
// as the relay keeps it: it answers as the in-process search does, keeps the
// event loop free, is replaced after a timeout or a crash, falls back to the
// in-process search when it cannot start, and sees committed writes.

function makeDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-search-worker-'));
  const dbPath = path.join(dir, 'relay.db');
  const db = openRelayDatabase(Database, dbPath, { logger: null, env: {} });
  applySchema(db);
  const stmts = createMessageRepository(db);
  const services = [];
  t.after(async () => {
    await Promise.allSettled(services.map((service) => service.dispose()));
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const insertConversation = (id, { title = 'Search test', status = 'active' } = {}) => {
    db.prepare(`
      INSERT INTO conversations (id, title, created_at, status, archived, updated_at)
      VALUES (?, ?, '2026-10-05T09:00:00.000Z', ?, 0, '2026-10-05T09:00:00.000Z')
    `).run(id, title, status);
  };
  const insertMessage = (conversationId, id, text, timestamp) => {
    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, text, timestamp)
      VALUES (?, ?, 'user', ?, ?)
    `).run(id, conversationId, text, timestamp);
  };
  const delay = new SharedArrayBuffer(8);
  const delayCell = new Int32Array(delay);
  const warnings = [];
  const logger = { warn: (line) => warnings.push(line) };
  const service = (options = {}) => {
    const made = createMessageSearchService({ dbPath, stmts, logger, workerData: { delay }, ...options });
    services.push(made);
    return made;
  };
  return { dir, dbPath, db, stmts, insertConversation, insertMessage, service, warnings, setDelay: (ms) => Atomics.store(delayCell, 0, ms) };
}

function seed(fx) {
  fx.insertConversation('conv-a', { title: 'Translations' });
  fx.insertConversation('conv-b', { title: 'Other chat' });
  fx.insertConversation('conv-gone', { title: 'Deleted chat', status: 'deleted' });
  const at = (n) => new Date(Date.UTC(2026, 9, 5, 10) + n * 1000).toISOString();
  const words = ['target language', 'the theme', 'release note', 'Über alles', 'language-free'];
  for (let i = 0; i < 120; i += 1) {
    const conversationId = i % 7 === 0 ? 'conv-gone' : (i % 2 ? 'conv-a' : 'conv-b');
    fx.insertMessage(conversationId, `m-${i}`, `Message ${i}: ${words[i % words.length]} and ${words[(i * 3) % words.length]} with the rest.`, at(i));
  }
}

const params = (query, conversationId = '', limit = 40, offset = 0) => ({ matchQuery: buildMessageSearchMatchQuery(query), conversationId, limit, offset });

test('the worker answers like the in-process search: same rows, order and count', async (t) => {
  const fx = makeDb(t);
  seed(fx);
  const service = fx.service();
  const cases = [
    params('the'),
    params('the', '', 7, 0),
    params('the', '', 7, 7),
    params('"target language"'),
    params('language', 'conv-a'),
    params('release note', 'conv-b', 5, 5),
    params('uber'),
    params('nothinglikethis'),
  ];
  for (const searchParams of cases) {
    const inWorker = await service.search(searchParams);
    const inProcess = runMessageSearch(fx.stmts, searchParams);
    assert.ok(inProcess.results.length || searchParams.matchQuery.includes('nothinglikethis'), JSON.stringify(searchParams));
    assert.deepEqual(inWorker, inProcess, JSON.stringify(searchParams));
    assert.equal(JSON.stringify(inWorker), JSON.stringify(inProcess), JSON.stringify(searchParams));
  }
  const status = service.status();
  assert.equal(status.mode, 'worker');
  assert.equal(status.ready, true);
  assert.deepEqual(fx.warnings, []);
});

test('a slow search does not hold the event loop: a timer fires meanwhile', async (t) => {
  const fx = makeDb(t);
  seed(fx);
  const service = fx.service();
  await service.search(params('the'));
  fx.setDelay(600);
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 20);
  const started = Date.now();
  try {
    const found = await service.search(params('the'));
    assert.equal(found.total, runMessageSearch(fx.stmts, params('the')).total);
  } finally {
    clearInterval(ticker);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 550, `the search took ${elapsed} ms, so the pause did not run`);
  assert.ok(ticks >= 5, `only ${ticks} timer ticks during a ${elapsed} ms search`);
});

test('a search past the timeout fails with a clear error; the worker is replaced and the queued search answers', async (t) => {
  const fx = makeDb(t);
  seed(fx);
  const service = fx.service({ timeoutMs: 400 });
  await service.search(params('the'));
  const firstThread = service.status().threadId;
  fx.setDelay(5000);
  const slow = service.search(params('the'));
  const queued = service.search(params('language', 'conv-a'));
  const started = Date.now();
  await assert.rejects(slow, (error) => {
    assert.ok(error instanceof MessageSearchError);
    assert.equal(error.code, 'SEARCH_TIMEOUT');
    assert.equal(error.message, 'Search took longer than 0.4 s and was stopped. Try more specific words.');
    return true;
  });
  assert.ok(Date.now() - started < 3000, 'the caller waited for the slow search');
  fx.setDelay(0);
  assert.deepEqual(await queued, runMessageSearch(fx.stmts, params('language', 'conv-a')));
  const status = service.status();
  assert.equal(status.mode, 'worker');
  assert.notEqual(status.threadId, firstThread);
  assert.ok(fx.warnings.some((line) => /ran past 400 ms/.test(line)), fx.warnings.join('\n'));
});

test('a worker that dies fails the search it ran; a new one answers the search waiting behind it', async (t) => {
  const fx = makeDb(t);
  seed(fx);
  const made = [];
  class TrackedWorker extends Worker {
    constructor(...args) {
      super(...args);
      made.push(this);
    }
  }
  const service = fx.service({ WorkerImpl: TrackedWorker });
  await service.search(params('the'));
  fx.setDelay(2000);
  const held = service.search(params('the'));
  const behind = service.search(params('language', 'conv-a'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  fx.setDelay(0);
  await made[0].terminate();
  await assert.rejects(held, (error) => error instanceof MessageSearchError && error.code === 'SEARCH_WORKER_FAILED' && /Try again/.test(error.message));
  assert.deepEqual(await behind, runMessageSearch(fx.stmts, params('language', 'conv-a')));
  assert.deepEqual(await service.search(params('the')), runMessageSearch(fx.stmts, params('the')));
  assert.equal(made.length, 2);
  assert.ok(fx.warnings.some((line) => /worker stopped \(exit code 1\)/.test(line)), fx.warnings.join('\n'));
  assert.equal(service.status().mode, 'worker');
});

test('without a worker the search runs in process, logged once', async (t) => {
  const fx = makeDb(t);
  seed(fx);
  const noThreads = fx.service({ WorkerImpl: class { constructor() { throw new Error('worker_threads is not available'); } } });
  for (const query of ['the', 'language']) {
    assert.deepEqual(await noThreads.search(params(query)), runMessageSearch(fx.stmts, params(query)));
  }
  assert.deepEqual(noThreads.status(), { mode: 'in-process', reason: 'worker_threads is not available' });
  assert.equal(fx.warnings.length, 1);
  assert.match(fx.warnings[0], /runs in the relay's process.*worker_threads is not available/);

  // A database file the worker cannot open: the searches already waiting
  // for it are answered in process too.
  fx.warnings.length = 0;
  const badPath = fx.service({ dbPath: path.join(fx.dir, 'missing.db') });
  const answers = await Promise.all([badPath.search(params('the')), badPath.search(params('language', 'conv-a'))]);
  assert.deepEqual(answers, [runMessageSearch(fx.stmts, params('the')), runMessageSearch(fx.stmts, params('language', 'conv-a'))]);
  assert.deepEqual(await badPath.search(params('uber')), runMessageSearch(fx.stmts, params('uber')));
  assert.equal(badPath.status().mode, 'in-process');
  assert.equal(fx.warnings.length, 1, fx.warnings.join('\n'));

  const memory = createMessageSearchService({ dbPath: ':memory:', stmts: fx.stmts, logger: { warn() {} } });
  assert.deepEqual(await memory.search(params('the')), runMessageSearch(fx.stmts, params('the')));
  assert.equal(memory.status().mode, 'in-process');
});

test('the worker sees a write once it is committed', async (t) => {
  const fx = makeDb(t);
  seed(fx);
  const service = fx.service();
  assert.equal((await service.search(params('kumquat'))).total, 0);
  fx.db.exec('BEGIN');
  fx.insertMessage('conv-a', 'late-1', 'A kumquat arrived late.', '2026-10-06T10:00:00.000Z');
  assert.equal((await service.search(params('kumquat'))).total, 0, 'an open transaction is not seen');
  fx.db.exec('COMMIT');
  const found = await service.search(params('kumquat'));
  assert.equal(found.total, 1);
  assert.deepEqual(found.results.map((item) => item.messageId), ['late-1']);
  assert.match(found.results[0].snippet, /<mark>kumquat<\/mark>/);
});

test('through a linked oar.db the worker reads the file the relay writes, and leaves nothing beside the link', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-search-link-')));
  const target = path.join(dir, 'elsewhere', 'real.db');
  const link = path.join(dir, 'data', 'oar.db');
  fs.mkdirSync(path.dirname(target));
  fs.mkdirSync(path.dirname(link));
  fs.writeFileSync(target, '');
  try { fs.symlinkSync(target, link); } catch (error) { fs.rmSync(dir, { recursive: true, force: true }); return t.skip(`no symlinks here: ${error.code}`); }
  const db = openRelayDatabase(Database, link, { logger: null, env: {} });
  const services = [];
  t.after(async () => {
    await Promise.allSettled(services.map((service) => service.dispose()));
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  applySchema(db);
  db.prepare("INSERT INTO conversations (id, title, created_at, status, archived, updated_at) VALUES ('conv-l', 'Linked', '2026-10-05T09:00:00.000Z', 'active', 0, '2026-10-05T09:00:00.000Z')").run();
  db.prepare("INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES ('m-l', 'conv-l', 'user', 'A quince through the link.', '2026-10-05T10:00:00.000Z')").run();
  assert.equal(sqliteFilePath(link), target);
  const service = createMessageSearchService({ dbPath: sqliteFilePath(link), stmts: createMessageRepository(db), logger: { warn() {} } });
  services.push(service);
  const found = await service.search(params('quince'));
  assert.deepEqual(found.results.map((item) => item.messageId), ['m-l']);
  assert.equal(service.status().mode, 'worker');
  await service.dispose();
  assert.deepEqual(fs.readdirSync(path.dirname(link)).filter((name) => /-(wal|shm)$/.test(name)), [], 'no -wal or -shm beside the link');
  assert.ok(fs.existsSync(`${target}-wal`), 'the -wal lies beside the target');
});

test('dispose closes the worker; later searches are refused', async (t) => {
  const fx = makeDb(t);
  seed(fx);
  const service = fx.service();
  await service.search(params('the'));
  fx.setDelay(2000);
  const held = service.search(params('the'));
  const closing = service.dispose();
  await assert.rejects(held, (error) => error.code === 'SEARCH_CLOSED');
  await closing;
  assert.deepEqual(service.status(), { mode: 'closed' });
  await assert.rejects(service.search(params('the')), (error) => error.code === 'SEARCH_CLOSED');
  // The worker opened no connection that writes: the database is free.
  fx.db.pragma('wal_checkpoint(TRUNCATE)');
});

test('the worker says ready, answers a search and ends cleanly on close', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-search-worker-ro-'));
  try {
    const dbPath = path.join(dir, 'relay.db');
    const db = openRelayDatabase(Database, dbPath, { logger: null, env: {} });
    applySchema(db);
    db.close();
    const worker = new Worker(new URL('./message-search-worker.mjs', import.meta.url), { workerData: { dbPath } });
    const messages = [];
    const ready = new Promise((resolve) => worker.on('message', (message) => { messages.push(message); resolve(); }));
    await ready;
    assert.deepEqual(messages, [{ type: 'ready' }]);
    const reply = new Promise((resolve) => worker.on('message', resolve));
    worker.postMessage({ type: 'search', id: 1, params: { matchQuery: 'x', conversationId: '', limit: 1, offset: 0 } });
    assert.equal((await reply).ok, true);
    const exited = new Promise((resolve) => worker.once('exit', resolve));
    worker.postMessage({ type: 'close' });
    assert.equal(await exited, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

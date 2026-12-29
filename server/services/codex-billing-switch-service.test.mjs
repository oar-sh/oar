import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import {
  CODEX_BILLING_CODES,
  CODEX_BILLING_LABELS,
  CODEX_BILLING_NOTE_KIND,
  CODEX_BILLING_PROVIDERS,
  buildCodexBillingNoteText,
  codexBillingResumeThread,
  codexBillingSwitchOf,
  createCodexBillingSwitchService,
  normalizeCodexBilling,
  otherCodexBilling,
  registerCodexBillingSwitch,
} from './codex-billing-switch-service.mjs';

// The Codex billing switch against the real schema: every refusal, both
// directions, and the way back when a step fails. The worker's stop, launch
// and resume are stand-ins the test drives.

const PLAN = 'codex-plan';
const KEY = 'openai-codex';
const MODEL = 'gpt-6.2-sol';
const THREAD = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001';
const FAKE_KEY = 'sk-fake-key-for-tests-only';
const FAKE_TOKEN = 'fake-chatgpt-token-for-tests-only';
const ROLLOUT_BODY = 'invented rollout body';
const NOW = Date.parse('2026-10-25T12:00:00.000Z');
const at = (offsetMs = 0) => new Date(NOW + offsetMs).toISOString();

function setup({
  provider = PLAN,
  model = MODEL,
  thread = THREAD,
  archived = false,
  plan = {},
  key = {},
  cap = () => ({ reached: false }),
  worker = null,
  resume = 'ok',
  stop = () => ({ ok: true }),
  copyRollout = undefined,
  resumeTimeoutMs = 2000,
} = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  db.prepare(`INSERT INTO conversations (id, title, archived, created_at, updated_at) VALUES ('conv-1', 'Chat', ?, ?, ?)`).run(archived ? 1 : 0, at(), at());
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, grok_native_session_id, created_at, last_used_at)
    VALUES ('rs-1', 'conv-1', 'conv-1', 'rs-1', ?, ?, ?, ?, ?, ?)
  `).run(model, provider, model, thread || null, at(-1000), at(-1000));
  const events = [];
  const logs = [];
  const calls = [];
  const copies = [];
  const state = { resume, capReads: 0 };
  let service = null;
  const runtime = () => db.prepare(`SELECT * FROM runtime_sessions WHERE id = 'rs-1'`).get();
  service = createCodexBillingSwitchService({
    db,
    stmts,
    emit: (name, payload) => events.push({ name, payload }),
    getWorker: () => worker,
    planReadiness: () => ({ enabled: true, availableModels: [MODEL], token: FAKE_TOKEN, ...plan }),
    keyReadiness: () => ({ enabled: true, availableModels: [MODEL], apiKey: FAKE_KEY, ...key }),
    getCapState: () => { state.capReads += 1; return cap(); },
    copyRollout: copyRollout === undefined
      ? (args) => {
        const record = { ...args, removed: false };
        copies.push(record);
        return { copied: true, body: ROLLOUT_BODY, remove: () => { record.removed = true; return true; } };
      }
      : copyRollout,
    stopWorker: async (sid) => {
      calls.push(`stop ${sid}`);
      return stop(calls.filter((call) => call.startsWith('stop')).length);
    },
    // The launched worker asks the relay which thread to resume, and answers.
    launchWorker: async (sid) => {
      calls.push(`launch ${sid} as ${runtime().provider_type}`);
      const wanted = service.resumeCheckFor('conv-1');
      if (!wanted) return { ok: true };
      calls.push(`resume ${wanted.threadId}`);
      if (state.resume === 'ok') service.settleResumeCheck('conv-1', { ok: true, threadId: wanted.threadId });
      else if (state.resume === 'failed') service.settleResumeCheck('conv-1', { ok: false, threadId: wanted.threadId, code: 'openai-codex.thread' });
      else if (state.resume === 'other-thread') service.settleResumeCheck('conv-1', { ok: true, threadId: 'another-thread' });
      else if (state.resume === 'launch-refused') return { ok: false, error: 'refused' };
      else if (state.resume === 'launch-throws') throw new Error(`spawn failed ${FAKE_KEY}`);
      // 'silent': the worker never answers.
      return { ok: true };
    },
    resumeTimeoutMs,
    now: () => NOW,
    logger: { log: (line) => logs.push(String(line)), warn: (line) => logs.push(String(line)) },
  });
  const queue = (id, status, stamp = provider) => db.prepare(`
    INSERT INTO queue (id, conversation_id, runtime_session_id, text, status, timestamp, provider)
    VALUES (?, 'conv-1', 'rs-1', 'hello', ?, ?, ?)
  `).run(id, status, at(), stamp);
  const providers = () => Object.fromEntries(db.prepare(`SELECT id, provider FROM queue ORDER BY id`).all().map((row) => [row.id, row.provider]));
  const notes = () => db.prepare(`SELECT id, text FROM messages WHERE kind = ? ORDER BY timestamp`).all(CODEX_BILLING_NOTE_KIND);
  const go = (to, by = 'user') => service.switchBilling({ conversationId: 'conv-1', to, by });
  return { db, stmts, service, events, logs, calls, copies, state, queue, runtime, providers, notes, go };
}

// Everything a caller, a browser or a log reader gets to see of one switch.
function published(s, result) {
  return JSON.stringify({ result, events: s.events, logs: s.logs });
}

test('the two billings and their labels', () => {
  assert.deepEqual([...CODEX_BILLING_PROVIDERS], [PLAN, KEY]);
  assert.equal(normalizeCodexBilling(' Codex-Plan '), PLAN);
  assert.equal(normalizeCodexBilling('OPENAI-CODEX'), KEY);
  for (const value of ['claude', 'claude-api', 'openai-api', 'openai', 'github', '', null]) assert.equal(normalizeCodexBilling(value), '');
  assert.equal(otherCodexBilling(PLAN), KEY);
  assert.equal(otherCodexBilling(KEY), PLAN);
  assert.equal(CODEX_BILLING_LABELS[PLAN], 'ChatGPT plan');
  assert.equal(CODEX_BILLING_LABELS[KEY], 'API key');
  assert.match(buildCodexBillingNoteText({ to: KEY }), /API key/);
  assert.match(buildCodexBillingNoteText({ to: PLAN }), /ChatGPT plan/);
});

test('plan → key and key → plan: rollout copied, worker stopped, provider flipped, thread resumed, one note, the event', async () => {
  for (const [from, to] of [[PLAN, KEY], [KEY, PLAN]]) {
    const s = setup({ provider: from });
    s.queue('q-pending', 'pending');
    s.queue('q-parked', 'parked');
    s.queue('q-done', 'done');
    const result = await s.go(to);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.changed, true);
    assert.equal(result.provider, to);
    assert.equal(result.from, from);
    assert.equal(result.queuedRows, 2);
    const runtime = s.runtime();
    assert.equal(runtime.provider_type, to);
    assert.equal(runtime.billing_switched_at, at());
    assert.equal(runtime.billing_switched_by, 'user');
    assert.equal(runtime.grok_native_session_id, THREAD, 'the thread stays the chat\'s');
    // The copy first, then the stop, then the launch in the new mode and its resume.
    assert.deepEqual(s.copies.map(({ conversationId, threadId, from: a, to: b, removed }) => ({ conversationId, threadId, from: a, to: b, removed })),
      [{ conversationId: 'conv-1', threadId: THREAD, from, to, removed: false }]);
    assert.deepEqual(s.calls, ['stop conv-1', `launch conv-1 as ${to}`, `resume ${THREAD}`]);
    // Unstarted rows follow the chat; a finished one keeps what it ran on.
    assert.deepEqual(s.providers(), { 'q-done': from, 'q-parked': to, 'q-pending': to });
    assert.equal(s.notes().length, 1);
    assert.match(s.notes()[0].text, to === KEY ? /API key/ : /ChatGPT plan/);
    assert.deepEqual(s.events.map((event) => event.name), ['assistant_message', 'conversation_billing']);
    const billing = s.events[1].payload.billing;
    assert.equal(billing.provider, to);
    assert.equal(billing.pending, null);
    assert.deepEqual(billing.ready, { [PLAN]: true, [KEY]: true });
    assert.equal(billing.switchable.to, from);
    assert.equal(billing.switchable.allowed, true);
    assert.equal(s.service.isSwitching('conv-1'), false);
    assert.equal(s.service.resumeCheckFor('conv-1'), null);
  }
});

test('there and back leaves one note, rewritten in place', async () => {
  const s = setup();
  assert.equal((await s.go(KEY)).ok, true);
  assert.equal((await s.go(PLAN)).ok, true);
  assert.equal(s.notes().length, 1);
  assert.match(s.notes()[0].text, /ChatGPT plan/);
  assert.deepEqual(s.events.map((event) => event.name), ['assistant_message', 'conversation_billing', 'message_updated', 'conversation_billing']);
});

test('a chat with no thread yet: the provider flips, nothing is copied, nothing is waited for', async () => {
  const s = setup({ thread: '' });
  const result = await s.go(KEY);
  assert.equal(result.ok, true);
  assert.equal(s.runtime().provider_type, KEY);
  assert.deepEqual(s.copies, []);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(s.calls, ['stop conv-1', `launch conv-1 as ${KEY}`]);
});

test('the billing it already has: nothing happens', async () => {
  const s = setup({ provider: KEY });
  const result = await s.go(KEY);
  assert.deepEqual(result, { ok: true, changed: false, conversationId: 'conv-1', provider: KEY, from: KEY });
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.events, []);
});

test('refused: not a billing, no such chat, not a Codex chat', async () => {
  const s = setup();
  for (const to of ['claude', 'claude-api', 'openai-api', '', null]) {
    const result = await s.go(to);
    assert.equal(result.status, 400);
    assert.equal(result.code, CODEX_BILLING_CODES.invalid);
  }
  const missing = await s.service.switchBilling({ conversationId: 'conv-none', to: KEY });
  assert.equal(missing.status, 404);
  assert.equal(missing.code, 'CONVERSATION_NOT_FOUND');
  const claude = setup({ provider: 'claude' });
  const other = await claude.go(KEY);
  assert.equal(other.status, 409);
  assert.equal(other.code, CODEX_BILLING_CODES.notCodex);
  assert.equal(claude.runtime().provider_type, 'claude');
  assert.equal(claude.service.billingState('conv-1'), null);
});

test('refused while a turn runs, while a steer is held, while a background command runs: each its own code and what to do', async () => {
  const cases = [
    { name: 'a processing row', arrange: (s) => s.queue('q-run', 'processing'), code: CODEX_BILLING_CODES.turnRunning, text: /A turn runs.*finished.*stop it/ },
    { name: 'a worker in a turn', worker: { status: 'idle', steering: { turnActive: true, releasable: false, releaseHold: 'turn' } }, code: CODEX_BILLING_CODES.turnRunning, text: /A turn runs/ },
    { name: 'a worker in a turn, by its status alone', worker: { status: 'processing' }, code: CODEX_BILLING_CODES.turnRunning, text: /A turn runs/ },
    { name: 'a background command', worker: { status: 'idle', steering: { turnActive: false, releasable: false, releaseHold: 'background', backgroundTaskCount: 1 } }, code: CODEX_BILLING_CODES.backgroundRunning, text: /background command.*finished.*stop it/ },
  ];
  for (const one of cases) {
    const s = setup({ worker: one.worker || null });
    one.arrange?.(s);
    const result = await s.go(KEY);
    assert.equal(result.ok, false, one.name);
    assert.equal(result.status, 409, one.name);
    assert.equal(result.code, one.code, one.name);
    assert.match(result.error, one.text, one.name);
    assert.equal(s.runtime().provider_type, PLAN, one.name);
    assert.deepEqual(s.calls, [], one.name);
    assert.deepEqual(s.copies, [], one.name);
    assert.deepEqual(s.events, [], one.name);
    const state = s.service.billingState('conv-1').switchable;
    assert.deepEqual({ allowed: state.allowed, code: state.code }, { allowed: false, code: one.code }, one.name);
  }
  // The two refusals do not share a code.
  assert.notEqual(CODEX_BILLING_CODES.turnRunning, CODEX_BILLING_CODES.backgroundRunning);
});

test('refused for an archived chat, with what to do', async () => {
  const s = setup({ archived: true });
  const result = await s.go(KEY);
  assert.equal(result.status, 409);
  assert.equal(result.code, CODEX_BILLING_CODES.archived);
  assert.match(result.error, /archived.*Restore it/);
  assert.equal(s.runtime().provider_type, PLAN);
  assert.deepEqual(s.calls, []);
});

test('refused when the target is not ready: the plan not signed in, the key missing or switched off', async () => {
  const toPlan = setup({ provider: KEY, plan: { enabled: false, code: 'codex-plan.signed_out', refusal: 'Codex is not signed in. Sign in under Settings → Providers → Codex.' } });
  const planResult = await toPlan.go(PLAN);
  assert.equal(planResult.status, 409);
  assert.equal(planResult.code, CODEX_BILLING_CODES.planNotReady);
  assert.equal(planResult.reasonCode, 'codex-plan.signed_out');
  assert.match(planResult.error, /Sign in/);
  assert.equal(toPlan.runtime().provider_type, KEY);
  assert.deepEqual(toPlan.service.billingState('conv-1').ready, { [PLAN]: false, [KEY]: true });

  for (const key of [{ enabled: false, code: 'no_key' }, { enabled: false, code: 'switched_off' }]) {
    const toKey = setup({ key });
    const keyResult = await toKey.go(KEY);
    assert.equal(keyResult.status, 409);
    assert.equal(keyResult.code, CODEX_BILLING_CODES.keyNotReady);
    assert.equal(keyResult.reasonCode, key.code);
    assert.match(keyResult.error, /save a key and switch OpenAI API on/);
    assert.equal(toKey.runtime().provider_type, PLAN);
    assert.deepEqual(toKey.calls, []);
    assert.deepEqual(toKey.service.billingState('conv-1').ready, { [PLAN]: true, [KEY]: false });
  }
  // A readiness read that throws is "not ready".
  const broken = setup({ key: {} });
  const thrown = createCodexBillingSwitchService({ db: broken.db, stmts: broken.stmts, keyReadiness: () => { throw new Error('boom'); }, planReadiness: () => ({ enabled: true }) });
  assert.equal(thrown.checkSwitch({ conversationId: 'conv-1', to: KEY }).code, CODEX_BILLING_CODES.keyNotReady);
});

test('the spend cap is read only on the way to the key', async () => {
  const reached = setup({ cap: () => ({ reached: true }) });
  const refused = await reached.go(KEY);
  assert.equal(refused.status, 409);
  assert.equal(refused.code, CODEX_BILLING_CODES.capReached);
  assert.match(refused.error, /cap.*Raise the cap there, or stay on the ChatGPT plan/);
  assert.equal(reached.runtime().provider_type, PLAN);
  assert.ok(reached.state.capReads > 0);

  // A cap that cannot be read counts as reached.
  const unreadable = setup({ cap: () => { throw new Error('ledger closed'); } });
  assert.equal((await unreadable.go(KEY)).code, CODEX_BILLING_CODES.capReached);

  // Key → plan with the cap reached: allowed, and the cap is never asked.
  const back = setup({ provider: KEY, cap: () => ({ reached: true }) });
  const result = await back.go(PLAN);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(back.runtime().provider_type, PLAN);
  // After the switch the event's billing state looks at the way back to the key.
  const readsBeforeEvent = back.state.capReads;
  assert.equal(readsBeforeEvent, 1);
  assert.equal(back.events.at(-1).payload.billing.switchable.code, CODEX_BILLING_CODES.capReached);
});

test('refused when the chat\'s model is not among the target\'s', async () => {
  const s = setup({ key: { availableModels: ['gpt-6.2-luna'] } });
  const result = await s.go(KEY);
  assert.equal(result.status, 409);
  assert.equal(result.code, CODEX_BILLING_CODES.modelUnavailable);
  assert.equal(result.model, MODEL);
  assert.match(result.error, /Pick a model it has, then switch/);
  assert.equal(s.runtime().provider_type, PLAN);
});

test('a second switch while one is on its way is refused; the first goes through', async () => {
  const s = setup({ resume: 'silent', resumeTimeoutMs: 5000 });
  const first = s.go(KEY);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.service.isSwitching('conv-1'), true);
  assert.deepEqual(s.service.billingState('conv-1').pending, { to: KEY, swapping: true });
  assert.deepEqual(s.service.resumeCheckFor('conv-1'), { threadId: THREAD });
  assert.equal(codexBillingResumeThread(s.stmts, { conversation_id: 'conv-1' }), '', 'not registered for these statements');
  registerCodexBillingSwitch(s.stmts, s.service);
  assert.equal(codexBillingSwitchOf(s.stmts), s.service);
  assert.equal(codexBillingResumeThread(s.stmts, { conversation_id: 'conv-1' }), THREAD);
  const second = await s.go(PLAN);
  assert.equal(second.status, 409);
  assert.equal(second.code, CODEX_BILLING_CODES.switching);
  assert.equal(s.service.settleResumeCheck('conv-1', { ok: true, threadId: THREAD }), true);
  assert.equal((await first).ok, true);
  assert.equal(s.runtime().provider_type, KEY);
  assert.equal(codexBillingResumeThread(s.stmts, { conversation_id: 'conv-1' }), '');
  // Nobody waits any more: a late word is not heard.
  assert.equal(s.service.settleResumeCheck('conv-1', { ok: true, threadId: THREAD }), false);
});

test('the copy fails: refused, nothing stopped, nothing changed', async () => {
  const s = setup({
    copyRollout: () => { throw Object.assign(new Error(`cannot read /home/dev/data ${ROLLOUT_BODY}`), { code: 'CODEX_ROLLOUT_MISSING' }); },
  });
  s.queue('q-pending', 'pending');
  const before = s.runtime();
  const result = await s.go(KEY);
  assert.equal(result.status, 409);
  assert.equal(result.code, CODEX_BILLING_CODES.copyFailed);
  assert.equal(result.reasonCode, 'CODEX_ROLLOUT_MISSING');
  assert.match(result.error, /stays on its billing; nothing changed/);
  assert.deepEqual(s.runtime(), before);
  assert.deepEqual(s.providers(), { 'q-pending': PLAN });
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.events, []);
  assert.equal(published(s, result).includes('/home/dev'), false);
  assert.equal(published(s, result).includes(ROLLOUT_BODY), false);
  assert.equal(s.service.isSwitching('conv-1'), false);

  const none = setup({ copyRollout: null });
  const unavailable = await none.go(KEY);
  assert.equal(unavailable.status, 500);
  assert.equal(unavailable.code, CODEX_BILLING_CODES.copyFailed);
  assert.equal(none.runtime().provider_type, PLAN);
});

test('the old worker does not stop: refused, the copy taken back, nothing changed', async () => {
  for (const stop of [() => ({ ok: false, error: 'still alive', remainingPids: [4242] }), () => { throw new Error('inspector failed'); }]) {
    const s = setup({ stop });
    const before = s.runtime();
    const result = await s.go(KEY);
    assert.equal(result.status, 409);
    assert.equal(result.code, CODEX_BILLING_CODES.stopFailed);
    assert.match(result.error, /stays on its billing; try again/);
    assert.deepEqual(s.runtime(), before);
    assert.equal(s.copies.length, 1);
    assert.equal(s.copies[0].removed, true);
    assert.deepEqual(s.calls, ['stop conv-1']);
    assert.deepEqual(s.events, []);
  }
});

test('a turn that began while the worker was stopped: refused, the copy taken back', async () => {
  let s = null;
  s = setup({ stop: () => { s.queue('q-late', 'processing'); return { ok: true }; } });
  const result = await s.go(KEY);
  assert.equal(result.code, CODEX_BILLING_CODES.turnRunning);
  assert.equal(s.runtime().provider_type, PLAN);
  assert.equal(s.copies[0].removed, true);
  assert.deepEqual(s.providers(), { 'q-late': PLAN });
});

test('the resume fails in the other mode: the chat is back on its old billing, stamps and all, both directions', async () => {
  for (const [from, to] of [[PLAN, KEY], [KEY, PLAN]]) {
    for (const resume of ['failed', 'other-thread', 'launch-refused', 'launch-throws']) {
      const s = setup({ provider: from, resume });
      s.db.prepare(`UPDATE runtime_sessions SET billing_switched_at = ?, billing_switched_by = 'user' WHERE id = 'rs-1'`).run(at(-5000));
      s.queue('q-pending', 'pending');
      s.queue('q-parked', 'parked');
      s.queue('q-unstamped', 'pending', null);
      s.queue('q-done', 'done');
      const before = s.runtime();
      const messagesBefore = s.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get().n;
      const result = await s.go(to);
      const label = `${from} → ${to}, ${resume}`;
      assert.equal(result.ok, false, label);
      assert.equal(result.status, 502, label);
      assert.equal(result.code, CODEX_BILLING_CODES.resumeFailed, label);
      assert.match(result.error, new RegExp(`could not be continued on the ${CODEX_BILLING_LABELS[to]}. It stays on the ${CODEX_BILLING_LABELS[from]}, as it was`), label);
      // The row as it was: provider, who and when, last use.
      assert.deepEqual(s.runtime(), before, label);
      // Every row's stamp as it was, the unstamped one too.
      assert.deepEqual(s.providers(), { 'q-done': from, 'q-parked': from, 'q-pending': from, 'q-unstamped': null }, label);
      assert.equal(s.copies[0].removed, true, label);
      assert.equal(s.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get().n, messagesBefore, label);
      assert.deepEqual(s.events, [], label);
      // The failed worker is stopped, and the last launch is the old mode's.
      assert.equal(s.calls.at(-1), `launch conv-1 as ${from}`, label);
      assert.equal(s.calls.filter((call) => call === 'stop conv-1').length, 2, label);
      assert.equal(s.service.isSwitching('conv-1'), false, label);
      assert.equal(s.service.resumeCheckFor('conv-1'), null, label);
      // Usable: the same switch can be asked again and goes through.
      s.state.resume = 'ok';
      assert.equal((await s.go(to)).ok, true, label);
      assert.equal(s.runtime().provider_type, to, label);
    }
  }
});

test('the rows are re-stamped while the switch waits, and put back when it fails', async () => {
  const s = setup({ resume: 'silent', resumeTimeoutMs: 5000 });
  s.queue('q-pending', 'pending');
  s.queue('q-parked', 'parked');
  const waiting = s.go(KEY);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.runtime().provider_type, KEY);
  assert.deepEqual(s.providers(), { 'q-parked': KEY, 'q-pending': KEY });
  s.service.settleResumeCheck('conv-1', { ok: false, threadId: THREAD, code: 'openai-codex.thread' });
  const result = await waiting;
  assert.equal(result.code, CODEX_BILLING_CODES.resumeFailed);
  assert.equal(result.reasonCode, 'openai-codex.thread');
  assert.equal(s.runtime().provider_type, PLAN);
  assert.deepEqual(s.providers(), { 'q-parked': PLAN, 'q-pending': PLAN });
});

test('a worker that never answers: the switch is undone after the wait', async () => {
  const s = setup({ resume: 'silent', resumeTimeoutMs: 30 });
  const before = s.runtime();
  const result = await s.go(KEY);
  assert.equal(result.code, CODEX_BILLING_CODES.resumeFailed);
  assert.equal(result.reasonCode, 'timeout');
  assert.deepEqual(s.runtime(), before);
  assert.equal(s.copies[0].removed, true);
});

test('nothing of a key, a token or a rollout body reaches a result, an event or a log line', async () => {
  const hostileCode = `${FAKE_KEY} ${FAKE_TOKEN}`;
  const runs = [
    setup(),
    setup({ provider: KEY }),
    setup({ resume: 'failed' }),
    setup({ resume: 'launch-throws' }),
    setup({ copyRollout: () => { throw Object.assign(new Error(`${FAKE_KEY} ${ROLLOUT_BODY}`), { code: hostileCode }); } }),
    setup({ key: { enabled: false, code: 'no_key' } }),
  ];
  for (const s of runs) {
    const result = await s.go(s.runtime().provider_type === PLAN ? KEY : PLAN);
    const text = published(s, result) + JSON.stringify(s.service.billingState('conv-1'));
    for (const secret of [FAKE_KEY, FAKE_TOKEN, ROLLOUT_BODY]) assert.equal(text.includes(secret), false, secret);
    assert.ok(s.logs.every((line) => line.startsWith('[codex-billing] ')));
  }
  // A worker's failure code is a short code or nothing.
  const s = setup({ resume: 'silent', resumeTimeoutMs: 5000 });
  const waiting = s.go(KEY);
  await new Promise((resolve) => setImmediate(resolve));
  s.service.settleResumeCheck('conv-1', { ok: false, threadId: THREAD, code: `Bearer ${FAKE_TOKEN} failed at /home/dev` });
  const result = await waiting;
  assert.equal(result.reasonCode, 'resume');
  assert.equal(published(s, result).includes(FAKE_TOKEN), false);
});

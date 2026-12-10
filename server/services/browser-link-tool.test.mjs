import test from 'node:test';
import assert from 'node:assert/strict';

import { BROWSER_ERROR_CODES, BROWSER_OPEN_MIN_WAIT_MS } from '../../shared/browser-link-protocol.mjs';
import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { browserAuditLine, browserCallTiming, browserUnlockKey, createBrowserLinkTool } from './browser-link-tool.mjs';

const CONV = 'conv-0123456789';
const TAB = Object.freeze({ tabId: 12, url: 'https://shop.example.com/cart', title: 'Cart', site: 'shop.example.com', mode: 'look', paused: false, expiresAt: null });
const DEBUG_TAB = Object.freeze({ tabId: 30, url: 'http://127.0.0.1:5173/', title: 'Dev', site: '127.0.0.1:5173', mode: 'debug', paused: false, expiresAt: null });

/** A fake browser link service with two links (bl_one connected, bl_two as `second` says). */
function fakeService({ second = false, callAnswer = { ok: true, result: { html: '<main></main>' } } } = {}) {
  const calls = [];
  const links = [
    { id: 'bl_one', label: 'Chrome', extensionId: 'a'.repeat(32), createdAt: '2026-12-01T00:00:00Z', lastSeenAt: null, userAgent: 'UA', connected: true, tabs: [TAB, DEBUG_TAB] },
    { id: 'bl_two', label: 'Chrome 2', extensionId: 'b'.repeat(32), createdAt: '2026-12-01T00:00:00Z', lastSeenAt: null, userAgent: 'UA', connected: second, tabs: second ? [{ ...TAB, tabId: 99 }] : [] },
  ];
  const service = {
    calls,
    picks: [],
    list: () => links,
    connected: () => links.filter((link) => link.connected),
    tabsOf: (id) => links.find((link) => link.id === id && link.connected)?.tabs || null,
    pickLink(input) {
      service.picks.push(input);
      const live = links.filter((link) => link.connected);
      if (input.link) return live.some((link) => link.id === input.link) ? { ok: true, linkId: input.link } : { ok: false, code: BROWSER_ERROR_CODES.offline, error: 'not connected' };
      if (!live.length) return { ok: false, code: BROWSER_ERROR_CODES.offline, error: 'No linked browser is connected.' };
      if (live.length > 1) return { ok: false, code: BROWSER_ERROR_CODES.ambiguous, error: 'Several browsers.', links: live.map((link) => link.id) };
      return { ok: true, linkId: live[0].id };
    },
    async call(linkId, input) {
      calls.push({ linkId, ...input });
      return typeof callAnswer === 'function' ? callAnswer(input) : callAnswer;
    },
  };
  return service;
}

function setup({ service = fakeService(), enabled = true, answers = ['Allow once'], unlocks = new Set(), self = 'relay-a', paired = null, rateLimited = null } = {}) {
  const cards = [];
  const logs = [];
  const recorded = [];
  let clock = 1_000;
  const pending = [...answers];
  const tool = createBrowserLinkTool({
    browserLink: service,
    browserLinkAgents: () => enabled,
    getCallerContext: async (conversationId) => ({ conversationId, title: 'Docs pass', processingRowId: 'q-1' }),
    requestApproval: async (request) => {
      cards.push(request);
      const answer = pending.length > 1 ? pending.shift() : pending[0];
      if (typeof answer === 'function') return answer(request);
      if (answer === 'Allow once') return { approved: true, scope: 'once' };
      if (answer === 'Allow for this session') return { approved: true, scope: 'session' };
      if (answer === 'no turn') return { approved: false, code: REMOTE_RELAY_ERROR_CODES.noTurn, error: 'Using the browser needs the user\'s approval, but the conversation has no running turn to ask on.' };
      return { approved: false };
    },
    consumeRateLimit: () => rateLimited,
    localTarget: async () => ({ id: 'self', name: self, local: true }),
    registry: {
      resolve: async (name) => (paired && name.replace(/^@/, '').toLowerCase() === paired.name ? { relay: paired } : null),
    },
    repository: {
      hasUnlock: (conversationId, key) => unlocks.has(`${conversationId}|${key}`),
      recordUnlock: (conversationId, key, messageId) => {
        recorded.push({ conversationId, key, messageId });
        unlocks.add(`${conversationId}|${key}`);
      },
    },
    logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
    now: () => (clock += 25),
  });
  const run = (args, extra = {}) => tool.run({ conversationId: CONV, action: 'browser', args: { relay: 'this', timeout_ms: 60_000, ...args }, ...extra });
  return { tool, run, service, cards, logs, recorded };
}

test('the tool takes the action browser only', () => {
  const { tool } = setup();
  assert.equal(tool.handles('browser'), true);
  assert.equal(tool.handles('send'), false);
  assert.equal(browserUnlockKey('self'), 'browser:self');
  assert.equal(browserUnlockKey(''), 'browser:self');
  assert.equal(browserUnlockKey('rr_lab'), 'browser:rr_lab');
});

test('the owner\'s setting off: DISABLED, no card, nothing called', async () => {
  const { run, cards, service } = setup({ enabled: false });
  const answer = await run({ op: 'dom', tab: 12 });
  assert.equal(answer.status, 403);
  assert.equal(answer.body.code, BROWSER_ERROR_CODES.disabled);
  assert.match(answer.body.error, /has not allowed agents to use linked browsers/);
  assert.equal(cards.length, 0);
  assert.equal(service.calls.length, 0);
});

test('no browser link service: OFFLINE, no card', async () => {
  const { tool, cards } = setup({ service: null });
  const answer = await tool.run({ conversationId: CONV, args: { relay: 'this', op: 'status', timeout_ms: 60_000 } });
  assert.equal(answer.body.code, BROWSER_ERROR_CODES.offline);
  assert.equal(answer.status, 503);
  assert.equal(cards.length, 0);
  assert.equal(tool.offered(), false);
});

test('Allow once: the call goes through, the next call asks again; the card names the op and the tab', async () => {
  const { run, cards, service, recorded } = setup({ answers: ['Allow once'] });
  const answer = await run({ op: 'dom', tab: 12, args: { selector: 'main' } });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { ok: true, relay: 'relay-a', summary: 'browser dom, tab 12', result: { html: '<main></main>' } });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].action, 'browser');
  assert.deepEqual(cards[0].relay, { id: 'self', name: 'relay-a', url: undefined, local: true });
  assert.deepEqual(cards[0].browser, { op: 'dom', tab: 12, title: 'Cart', site: 'shop.example.com', debug: false });
  assert.equal(service.calls.length, 1);
  assert.deepEqual(service.calls[0].caller, { relay: '', conversationId: CONV, title: 'Docs pass' });
  assert.equal(service.calls[0].tab, 12);
  assert.equal(service.calls[0].op, 'dom');
  assert.deepEqual(recorded, [], 'Allow once is not remembered');
  await run({ op: 'dom', tab: 12 });
  assert.equal(cards.length, 2);
});

test('Allow for this session: stored as the unlock browser:self, later calls ask nothing', async () => {
  const { run, cards, recorded, service } = setup({ answers: ['Allow for this session'] });
  assert.equal((await run({ op: 'eval', tab: 30, args: { expression: '1+1' } })).status, 200);
  assert.equal(cards[0].browser.debug, true);
  assert.deepEqual(recorded, [{ conversationId: CONV, key: 'browser:self', messageId: 'q-1' }]);
  assert.equal((await run({ op: 'reload', tab: 30 })).status, 200);
  assert.equal(cards.length, 1);
  assert.equal(service.calls.length, 2);
});

test('No: DECLINED, nothing done in the browser', async () => {
  const { run, service } = setup({ answers: ['No'] });
  const answer = await run({ op: 'screenshot', tab: 12 });
  assert.equal(answer.status, 403);
  assert.equal(answer.body.code, BROWSER_ERROR_CODES.declined);
  assert.match(answer.body.error, /said No/);
  assert.equal(service.calls.length, 0);
});

test('no running turn to ask on: NO_ACTIVE_TURN, nothing done', async () => {
  const { run, service } = setup({ answers: ['no turn'] });
  const answer = await run({ op: 'screenshot', tab: 12 });
  assert.equal(answer.body.code, REMOTE_RELAY_ERROR_CODES.noTurn);
  assert.equal(service.calls.length, 0);
});

/** A card that stays open until `release(answer)`. */
function heldCard() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return { release, answer: async () => gate };
}

test('Allow once answers only the call on the card: a call that waited behind it asks on its own card', async () => {
  const held = heldCard();
  const { run, cards, service } = setup({ answers: [held.answer, 'No'] });
  const status = run({ op: 'status' });
  const evaluate = run({ op: 'eval', tab: 30, args: { expression: 'document.title' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cards.length, 1, 'one card at a time');
  assert.equal(cards[0].browser.op, 'status');
  held.release({ approved: true, scope: 'once' });
  assert.equal((await status).status, 200);
  const refused = await evaluate;
  assert.equal(cards.length, 2);
  assert.deepEqual([cards[1].browser.op, cards[1].browser.tab, cards[1].browser.debug], ['eval', 30, true], 'the eval is on a card of its own');
  assert.equal(refused.body.code, BROWSER_ERROR_CODES.declined);
  assert.deepEqual(service.calls.map((call) => call.op), ['status'], 'the eval did not run');
});

test('Allow for this session on the open card lets the calls that waited behind it through, with one card', async () => {
  const held = heldCard();
  const { run, cards, service, recorded } = setup({ answers: [held.answer] });
  const calls = [run({ op: 'status' }), run({ op: 'eval', tab: 30 }), run({ op: 'tabs' })];
  await new Promise((resolve) => setImmediate(resolve));
  held.release({ approved: true, scope: 'session' });
  const answers = await Promise.all(calls);
  assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200]);
  assert.equal(cards.length, 1);
  assert.equal(recorded.length, 1);
  assert.deepEqual(service.calls.map((call) => call.op), ['status', 'eval'], 'tabs makes no round trip');
});

test('No on the open card refuses the calls that waited behind it; a card that ended unanswered lets them ask', async () => {
  const held = heldCard();
  const { run, cards, service } = setup({ answers: [held.answer] });
  const calls = [run({ op: 'status' }), run({ op: 'dom', tab: 12 })];
  await new Promise((resolve) => setImmediate(resolve));
  held.release({ approved: false });
  const answers = await Promise.all(calls);
  assert.deepEqual(answers.map((answer) => answer.body.code), [BROWSER_ERROR_CODES.declined, BROWSER_ERROR_CODES.declined]);
  assert.equal(cards.length, 1);
  assert.equal(service.calls.length, 0);

  const timedOut = heldCard();
  const again = setup({ answers: [timedOut.answer, 'Allow once'] });
  const pending = [again.run({ op: 'status' }), again.run({ op: 'dom', tab: 12 })];
  await new Promise((resolve) => setImmediate(resolve));
  timedOut.release({ approved: false, error: 'The approval question timed out without an answer.' });
  const settled = await Promise.all(pending);
  assert.deepEqual(settled.map((answer) => answer.status), [403, 200]);
  assert.equal(again.cards.length, 2);
  assert.deepEqual(again.service.calls.map((call) => call.op), ['dom']);
});

test('a call that waited behind a card and was abandoned meanwhile asks nothing', async () => {
  const held = heldCard();
  const { run, cards, service } = setup({ answers: [held.answer, 'Allow once'] });
  const controller = new AbortController();
  const calls = [run({ op: 'status' }), run({ op: 'dom', tab: 12 }, { signal: controller.signal })];
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  held.release({ approved: true, scope: 'once' });
  const answers = await Promise.all(calls);
  assert.equal(answers[0].status, 200);
  assert.equal(answers[1].body.code, BROWSER_ERROR_CODES.declined);
  assert.match(answers[1].body.error, /abandoned/);
  assert.equal(cards.length, 1);
  assert.deepEqual(service.calls.map((call) => call.op), ['status']);
});

test('tabs: answered from the shared tabs of the connected links, without a call', async () => {
  const { run, service } = setup({ service: fakeService({ second: true }) });
  const all = await run({ op: 'tabs' });
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.result.tabs.map((tab) => [tab.link, tab.tabId]), [['bl_one', 12], ['bl_one', 30], ['bl_two', 99]]);
  assert.equal(all.body.summary, 'browser tabs: 3 shared');
  const one = await run({ op: 'tabs', browser_link: 'bl_two' });
  assert.deepEqual(one.body.result.tabs.map((tab) => tab.tabId), [99]);
  const gone = await run({ op: 'tabs', browser_link: 'bl_nope' });
  assert.equal(gone.body.code, BROWSER_ERROR_CODES.offline);
  assert.equal(service.calls.length, 0);
});

test('offline and ambiguous come from pickLink; ambiguous names the links', async () => {
  const offline = setup({ service: Object.assign(fakeService(), { connected: () => [], pickLink: () => ({ ok: false, code: BROWSER_ERROR_CODES.offline, error: 'No linked browser is connected.' }) }) });
  const gone = await offline.run({ op: 'status' });
  assert.equal(gone.status, 503);
  assert.equal(gone.body.code, BROWSER_ERROR_CODES.offline);
  const several = setup({ service: fakeService({ second: true }) });
  const ambiguous = await several.run({ op: 'status' });
  assert.equal(ambiguous.status, 409);
  assert.equal(ambiguous.body.code, BROWSER_ERROR_CODES.ambiguous);
  assert.deepEqual(ambiguous.body.links, ['bl_one', 'bl_two']);
  const named = await several.run({ op: 'status', browser_link: 'bl_two' });
  assert.equal(named.status, 200);
  assert.equal(several.service.calls[0].linkId, 'bl_two');
  assert.deepEqual(several.service.picks.at(-1), { tab: undefined, link: 'bl_two' });
});

test('a timeout and the extension\'s own codes: the relay\'s keep their status, the extension\'s pass through', async () => {
  const timeout = setup({ service: fakeService({ callAnswer: { ok: false, code: BROWSER_ERROR_CODES.timeout, error: 'The browser did not answer in time.' } }) });
  const late = await timeout.run({ op: 'dom', tab: 12 });
  assert.equal(late.status, 504);
  assert.equal(late.body.code, BROWSER_ERROR_CODES.timeout);
  const refused = setup({ service: fakeService({ callAnswer: { ok: false, code: 'TAB_NOT_SHARED', error: 'Tab 5 is not shared.' } }) });
  const answer = await refused.run({ op: 'dom', tab: 5 });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { ok: false, relay: 'relay-a', summary: 'browser dom, tab 5', code: 'TAB_NOT_SHARED', error: 'Tab 5 is not shared.' });
});

test('the caller\'s abort reaches the call; a cancelled call answers what the service says', async () => {
  const controller = new AbortController();
  const { run, service } = setup({
    service: fakeService({ callAnswer: (input) => new Promise((resolve) => input.signal.addEventListener('abort', () => resolve({ ok: false, code: 'CANCELLED', error: 'The call was cancelled.' }))) }),
  });
  const pending = run({ op: 'dom', tab: 12 }, { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.calls[0].signal, controller.signal);
  controller.abort();
  const answer = await pending;
  assert.equal(answer.body.code, 'CANCELLED');
});

test('timing: the extension reads args.timeout_ms, the relay waits 15 s past the longer limit, open at least 135 s', () => {
  assert.deepEqual(browserCallTiming({ op: 'dom', args: { selector: 'a' }, timeoutMs: 60_000 }), { args: { selector: 'a', timeout_ms: 60_000 }, waitMs: 75_000 });
  assert.deepEqual(browserCallTiming({ op: 'eval', args: { timeout_ms: 90_000 }, timeoutMs: 10_000 }), { args: { timeout_ms: 90_000 }, waitMs: 105_000 });
  assert.deepEqual(browserCallTiming({ op: 'eval', args: { timeout_ms: 5_000 }, timeoutMs: 30_000 }), { args: { timeout_ms: 5_000 }, waitMs: 45_000 });
  assert.deepEqual(browserCallTiming({ op: 'eval', args: { timeout_ms: '9000' }, timeoutMs: 30_000 }).args, { timeout_ms: 30_000 }, 'only a number is the agent\'s own');
  assert.deepEqual(browserCallTiming({ op: 'status', args: undefined, timeoutMs: undefined }), { args: { timeout_ms: 60_000 }, waitMs: 75_000 });
  assert.equal(browserCallTiming({ op: 'open', args: {}, timeoutMs: 1_000 }).waitMs, BROWSER_OPEN_MIN_WAIT_MS);
  assert.equal(browserCallTiming({ op: 'open', args: {}, timeoutMs: 200_000 }).waitMs, 215_000);
  assert.equal(browserCallTiming({ op: 'dom', args: {}, timeoutMs: 60_000, grace: 20_000 }).waitMs, 80_000);
  assert.equal(browserCallTiming({ op: 'open', args: {}, timeoutMs: 1_000, grace: 20_000, openMin: 140_000 }).waitMs, 140_000);
  assert.deepEqual(browserCallTiming({ op: 'eval', args: { timeout_ms: 3_600_000 }, timeoutMs: 60_000 }), { args: { timeout_ms: 300_000 }, waitMs: 315_000 });
  assert.deepEqual(browserCallTiming({ op: 'eval', args: { timeout_ms: -5 }, timeoutMs: 60_000 }), { args: { timeout_ms: 1_000 }, waitMs: 75_000 });
  assert.deepEqual(browserCallTiming({ op: 'eval', args: {}, timeoutMs: 900_000 }), { args: { timeout_ms: 300_000 }, waitMs: 315_000 });
});

test('the agent\'s args.timeout_ms is kept within 1 to 300 s, in the frame and in the wait', async () => {
  const { run, service } = setup();
  await run({ op: 'eval', tab: 30, args: { expression: 'document.title', timeout_ms: 3_600_000 } });
  assert.deepEqual(service.calls[0].args, { expression: 'document.title', timeout_ms: 300_000 });
  assert.equal(service.calls[0].waitMs, 315_000);
  await run({ op: 'eval', tab: 30, args: { expression: 'document.title', timeout_ms: -5 } });
  assert.deepEqual(service.calls[1].args, { expression: 'document.title', timeout_ms: 1_000 });
  assert.equal(service.calls[1].waitMs, 75_000);
});

test('the call carries the timing: args.timeout_ms and waitMs', async () => {
  const { run, service } = setup();
  await run({ op: 'navigate', tab: 30, args: { url: 'http://127.0.0.1:5173/next' }, timeout_ms: 20_000 });
  assert.deepEqual(service.calls[0].args, { url: 'http://127.0.0.1:5173/next', timeout_ms: 20_000 });
  assert.equal(service.calls[0].waitMs, 35_000);
  await run({ op: 'open', timeout_ms: 1_000 });
  assert.equal(service.calls[1].waitMs, BROWSER_OPEN_MIN_WAIT_MS);
  assert.equal(service.calls[1].tab, undefined);
});

test('one audit line per call: op, tab, link, conversation, caller, outcome, time; never args or results', async () => {
  const { run, logs } = setup({ service: fakeService({ callAnswer: { ok: true, result: { secret: 'page-text-fixture' } } }) });
  await run({ op: 'eval', tab: 30, args: { expression: 'document.title' } });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[browser-link\] eval tab=30 link=bl_one conv=conv-012 from=this → ok \d+ms$/);
  assert.doesNotMatch(logs[0], /document\.title|page-text-fixture/);
  const refused = setup({ answers: ['Allow once'], service: fakeService({ callAnswer: { ok: false, code: 'NO_TAB', error: 'x' } }) });
  await refused.run({ op: 'scroll', tab: 4 });
  assert.match(refused.logs[0], /^\[browser-link\] scroll tab=4 link=bl_one conv=conv-012 from=this → NO_TAB \d+ms$/);
  const tabs = setup();
  await tabs.run({ op: 'tabs' });
  assert.match(tabs.logs[0], /^\[browser-link\] tabs tab=- link=bl_one conv=conv-012 from=this → ok \d+ms$/);
  assert.equal(browserAuditLine({ op: 'dom', tab: 1, linkId: 'bl_x', conversationId: 'abcdefghijk', from: 'relay-b', code: 'REMOTE_RELAY_BROWSER_TIMEOUT', ms: 75012.4 }),
    '[browser-link] dom tab=1 link=bl_x conv=abcdefgh from=relay-b → REMOTE_RELAY_BROWSER_TIMEOUT 75012ms');
});

test('the extension\'s code cannot start a log line of its own', async () => {
  const { run, logs } = setup({ service: fakeService({ callAnswer: { ok: false, code: 'NO_TAB\n[browser-link] fake', error: 'x' } }) });
  await run({ op: 'dom', tab: 12 });
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /[\r\n]/);
  assert.match(logs[0], /^\[browser-link\] dom tab=12 link=bl_one conv=conv-012 from=this → NO_TABbrowser-linkfake \d+ms$/);
  assert.equal(browserAuditLine({ op: 'dom\r\nx', linkId: 'bl_x\n', conversationId: 'c\n1', from: 'relay b\n', code: `${'X'.repeat(100)}\n`, ms: 1 }),
    `[browser-link] domx tab=- link=bl_x conv=c1 from=relayb → ${'X'.repeat(80)} 1ms`);
});

test('each refusal before the browser writes one audit line, without args', async () => {
  const cases = [
    [setup({ enabled: false }), BROWSER_ERROR_CODES.disabled],
    [setup({ service: null }), BROWSER_ERROR_CODES.offline],
    [setup({ rateLimited: 7 }), REMOTE_RELAY_ERROR_CODES.rateLimited],
    [setup({ answers: ['No'] }), BROWSER_ERROR_CODES.declined],
    [setup({ answers: ['no turn'] }), REMOTE_RELAY_ERROR_CODES.noTurn],
  ];
  for (const [relay, code] of cases) {
    const answer = await relay.run({ op: 'dom', tab: 12, args: { selector: 'secret-selector' } });
    assert.equal(answer.body.code, code);
    assert.equal(relay.logs.length, 1, code);
    assert.match(relay.logs[0], new RegExp(`^\\[browser-link\\] dom tab=12 link=- conv=conv-012 from=this → ${code} \\d+ms$`));
    assert.doesNotMatch(relay.logs[0], /secret-selector/);
  }
});

test('a debug op in a tab shared in look mode: DEBUG_MODE_REQUIRED here, no frame, one audit line; an unknown tab goes on', async () => {
  const { run, service, logs } = setup();
  const answer = await run({ op: 'eval', tab: 12, args: { expression: 'document.title' } });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, {
    ok: false,
    relay: 'relay-a',
    summary: 'browser eval, tab 12',
    code: 'DEBUG_MODE_REQUIRED',
    error: 'Tab 12 is shared in look mode; eval needs it shared in debug mode. Nothing was done in the browser.',
  });
  assert.equal(service.calls.length, 0);
  assert.match(logs[0], /^\[browser-link\] eval tab=12 link=bl_one conv=conv-012 from=this → DEBUG_MODE_REQUIRED \d+ms$/);
  assert.equal((await run({ op: 'dom', tab: 12 })).status, 200, 'a look op in it goes on');
  assert.equal((await run({ op: 'reload', tab: 30 })).status, 200, 'a debug op in a debug tab goes on');
  await run({ op: 'navigate', tab: 5, args: { url: 'http://127.0.0.1:5173/' } });
  assert.deepEqual(service.calls.map((call) => [call.op, call.tab]), [['dom', 12], ['reload', 30], ['navigate', 5]], 'the extension decides on a tab the state does not show');
});

test('a debug op in a look-mode tab asks the card first: Allow, then DEBUG_MODE_REQUIRED; No, then DECLINED', async () => {
  const seen = [];
  const allowed = setup({ answers: [(request) => {
    seen.push({ op: request.browser.op, debug: request.browser.debug, logs: allowed.logs.length });
    return { approved: true, scope: 'once' };
  }] });
  const answer = await allowed.run({ op: 'eval', tab: 12, args: { expression: 'document.title' } });
  assert.deepEqual(seen, [{ op: 'eval', debug: true, logs: 0 }], 'the card comes before any refusal');
  assert.equal(answer.body.code, 'DEBUG_MODE_REQUIRED');
  assert.equal(allowed.service.calls.length, 0);
  assert.equal(allowed.logs.length, 1);
  const declined = setup({ answers: ['No'] });
  const no = await declined.run({ op: 'eval', tab: 12, args: { expression: 'document.title' } });
  assert.equal(declined.cards.length, 1);
  assert.equal(no.body.code, BROWSER_ERROR_CODES.declined);
  assert.equal(declined.service.calls.length, 0);
  assert.match(declined.logs[0], new RegExp(`→ ${BROWSER_ERROR_CODES.declined} \\d+ms$`));
});

test('the relay: "this", @this and this relay\'s own name are local; a paired relay goes through its gates, an unknown one is refused', async () => {
  const { run, cards } = setup({ paired: { id: 'rr_lab', name: 'relay-b', permission: 'full' } });
  assert.equal((await run({ op: 'status', relay: '@THIS' })).status, 200);
  assert.equal((await run({ op: 'status', relay: 'Relay-A' })).status, 200);
  const paired = await run({ op: 'status', relay: 'relay-b' });
  assert.equal(paired.body.code, REMOTE_RELAY_ERROR_CODES.locked, 'not mentioned in this conversation');
  const unknown = await run({ op: 'status', relay: 'relay-z' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, REMOTE_RELAY_ERROR_CODES.unknown);
  assert.equal(cards.length, 2, 'no card for a refused relay');
});

test('the rate limit counts browser calls like every relay_tool call', async () => {
  const { run, cards } = setup({ rateLimited: 7 });
  const answer = await run({ op: 'status' });
  assert.equal(answer.status, 429);
  assert.equal(answer.body.code, REMOTE_RELAY_ERROR_CODES.rateLimited);
  assert.equal(answer.body.retryAfterSeconds, 7);
  assert.equal(cards.length, 0);
});

test('offered and summary: the setting on and a browser linked; counts only', () => {
  const on = setup({ service: fakeService({ second: true }) });
  assert.equal(on.tool.offered(), true);
  assert.deepEqual(on.tool.summary(), { linked: 2, connected: 2, tabs: 3 });
  assert.equal(setup({ enabled: false }).tool.offered(), false);
  const none = setup({ service: Object.assign(fakeService(), { list: () => [], connected: () => [] }) });
  assert.equal(none.tool.offered(), false);
  assert.deepEqual(none.tool.summary(), { linked: 0, connected: 0, tabs: 0 });
});

test('a service that throws answers 500 and logs the op only', async () => {
  const { run, logs } = setup({ service: Object.assign(fakeService(), { pickLink: () => { throw new Error('boom'); } }) });
  const answer = await run({ op: 'dom', tab: 12, args: { selector: 'secret-selector' } });
  assert.equal(answer.status, 500);
  assert.equal(answer.body.code, REMOTE_RELAY_ERROR_CODES.internal);
  assert.match(logs[0], /^\[browser-link\] browser dom failed conv=conv-012: boom$/);
  assert.doesNotMatch(logs.join('\n'), /secret-selector/);
});

test('the warn line of a failure keeps one line: conv and message plain, the message at most 200 characters', async () => {
  const fake = '\n[browser-link] fake';
  const { tool, logs } = setup({ service: Object.assign(fakeService(), { pickLink: () => { throw new Error(`boom${fake} ${'x'.repeat(300)}`); } }) });
  const answer = await tool.run({ conversationId: `c${fake}`, args: { relay: 'this', op: 'dom', tab: 12, timeout_ms: 60_000 } });
  assert.equal(answer.status, 500);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /\n/);
  const [, conv, message] = logs[0].match(/^\[browser-link\] browser dom failed conv=(\S+): (.*)$/);
  assert.equal(conv, 'cbrowser');
  assert.match(message, /^boom browser-link fake x+$/);
  assert.equal(message.length, 200);
});

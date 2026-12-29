import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';

import { BROWSER_ERROR_CODES, BROWSER_LINK_MAX_FRAME_BYTES } from '../../shared/browser-link-protocol.mjs';
import { REMOTE_RELAY_BROWSER_CALL_PATH, REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PEER_ROUTES } from '../../shared/remote-relay-contract.mjs';
import { createBrowserLinkTool } from './browser-link-tool.mjs';
import { fakeTab, pairFakeExtension, startBrowserLinkTestRelay, startFakeExtension } from './browser-link-extension-test-harness.mjs';
import { BROWSER_SCREENSHOTS_DIR_NAME } from './browser-screenshots.mjs';
import { createRemoteRelayClient, remoteRelayHttpError } from './remote-relay-client.mjs';
import { OWNER_PRINCIPAL, peerPrincipal, withPrincipal } from './relay-principal-test-harness.mjs';
import { registerRemoteRelayRoutes } from '../routes/remote-relay-routes.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

// The action browser across two relays: relay A's agent ("relay-a") calls the
// browser linked to relay B ("relay-b"). A's tool reaches B's peer side
// through a client that hands B the request as A's key would arrive there.

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-png-body')]);
const TAB = { tabId: 7, url: 'https://docs.example.com/', title: 'Docs', site: 'docs.example.com', mode: 'look', paused: false, expiresAt: null };
// B as A's registry has it, and A as B's.
const B_ON_A = Object.freeze({ id: 'rr_b', relayId: 'relay-b-id', name: 'relay-b', url: 'https://relay-b.example.test', permission: 'full', epoch: 0 });
const A_ON_B = Object.freeze({ id: 'rr_a', relayId: 'relay-a-id', name: 'relay-a', url: 'https://relay-a.example.test', permission: 'full', epoch: 0 });

function fakeBrowserLink(answer = () => ({ ok: true, result: { title: 'Docs' } })) {
  const link = { id: 'bl_b', connected: true, tabs: [TAB] };
  const calls = [];
  return {
    calls,
    list: () => [link],
    connected: () => [link],
    tabsOf: () => [TAB],
    pickLink: () => ({ ok: true, linkId: 'bl_b' }),
    async call(linkId, input) {
      calls.push({ linkId, ...input });
      return answer(input);
    },
  };
}

function relayB({ browserAccess = true, enabled = true, inbound = true, answer, epoch = 0, entryFields = {} } = {}) {
  const logs = [];
  const entry = { ...A_ON_B, browserAccess, epoch, ...entryFields };
  const browserLink = fakeBrowserLink(answer);
  const tool = createBrowserLinkTool({
    browserLink,
    browserLinkAgents: () => enabled,
    localTarget: async () => ({ id: 'self', name: 'relay-b', local: true }),
    registry: { get: (id) => (id === entry.id ? entry : null) },
    requestApproval: async () => { throw new Error('relay B shows no card'); },
    logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
  });
  const inboundFacts = { inboundEnabled: () => inbound };
  return { tool, entry, browserLink, logs, inboundFacts };
}

/** A's client: B's peer side answers, as over HTTP (a non-2xx throws). */
function clientTo(b, { principal = peerPrincipal(A_ON_B), missingRoute = false } = {}) {
  const requests = [];
  return {
    requests,
    async request(relay, method, routePath, options = {}) {
      requests.push({ relay: relay.name, method, path: routePath, ...options });
      if (missingRoute) throw remoteRelayHttpError(relay, 404, { error: 'Not found' });
      const req = withPrincipal({ body: JSON.parse(JSON.stringify(options.body)) }, principal);
      const reply = await b.tool.peer({ req, inbound: b.inboundFacts, signal: options.signal || null });
      if (reply.status < 200 || reply.status >= 300) throw remoteRelayHttpError(relay, reply.status, reply.body);
      return reply.body;
    },
  };
}

function relayA(b, { unlocked = true, permission = 'full', answers = ['Allow once'], client = clientTo(b), dataDir = '', rateLimited = null } = {}) {
  const cards = [];
  const unlocks = new Set();
  const logs = [];
  const entry = { ...B_ON_A, permission };
  const tool = createBrowserLinkTool({
    browserLink: null,
    browserLinkAgents: () => false,
    localTarget: async () => ({ id: 'self', name: 'relay-a', local: true }),
    registry: { resolve: async (name) => (name.replace(/^@/, '').toLowerCase() === 'relay-b' ? { relay: entry } : null) },
    relayAccess: () => (unlocked ? 'user' : null),
    client,
    getCallerContext: async (conversationId) => ({ conversationId, title: 'Docs pass', processingRowId: 'q-1' }),
    requestApproval: async (request) => {
      cards.push(request);
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (answer === 'Allow for this session') return { approved: true, scope: 'session' };
      return answer === 'Allow once' ? { approved: true, scope: 'once' } : { approved: false };
    },
    repository: {
      hasUnlock: (conversationId, key) => unlocks.has(`${conversationId}|${key}`),
      recordUnlock: (conversationId, key) => unlocks.add(`${conversationId}|${key}`),
    },
    consumeRateLimit: () => rateLimited,
    logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
    dataDir,
  });
  const run = (args, extra = {}) => tool.run({ conversationId: 'conv-a-0123456', args: { relay: 'relay-b', timeout_ms: 60_000, ...args }, ...extra });
  return { tool, run, cards, client, unlocks, logs };
}

test('the browser route is a paired relay\'s route', () => {
  assert.equal(REMOTE_RELAY_BROWSER_CALL_PATH, '/api/remote-browser/call');
  assert.ok(REMOTE_RELAY_PEER_ROUTES.includes(`POST ${REMOTE_RELAY_BROWSER_CALL_PATH}`));
});

test('across relays: A\'s mention, permission and card, then B calls its browser for A\'s agent', async () => {
  const b = relayB();
  const a = relayA(b, { answers: ['Allow for this session'] });
  const answer = await a.run({ op: 'dom', tab: 7, args: { selector: 'main' } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { ok: true, relay: 'relay-b', summary: 'browser dom, tab 7', result: { title: 'Docs' } });
  // A's card names B; no tab title: B's tabs are known on B only.
  assert.equal(a.cards.length, 1);
  assert.deepEqual(a.cards[0].relay, { id: 'rr_b', name: 'relay-b', url: 'https://relay-b.example.test' });
  assert.deepEqual(a.cards[0].browser, { op: 'dom', tab: 7, title: undefined, site: undefined, debug: false });
  assert.ok(a.unlocks.has('conv-a-0123456|browser:rr_b'));
  // What A sent, and how long it waits: timeout_ms + 20 s.
  const sent = a.client.requests[0];
  assert.equal(sent.method, 'POST');
  assert.equal(sent.path, REMOTE_RELAY_BROWSER_CALL_PATH);
  assert.equal(sent.timeoutMs, 80_000);
  assert.deepEqual(sent.body, {
    args: { op: 'dom', tab: 7, args: { selector: 'main' }, timeout_ms: 60_000 },
    caller: { conversationId: 'conv-a-0123456', title: 'Docs pass' },
  });
  // B's call: the caller is A by its pairing's name, B waits timeout_ms + 15 s.
  const call = b.browserLink.calls[0];
  assert.deepEqual(call.caller, { relay: 'relay-a', conversationId: 'conv-a-0123456', title: 'Docs pass' });
  assert.equal(call.waitMs, 75_000);
  assert.deepEqual(call.args, { selector: 'main', timeout_ms: 60_000 });
  // B's audit line names A.
  assert.match(b.logs[0], /^\[browser-link\] dom tab=7 link=bl_b conv=conv-a-0 from=relay-a → ok \d+ms$/);
  // The second call asks no card on A.
  assert.equal((await a.run({ op: 'tabs' })).body.result.tabs[0].tabId, 7);
  assert.equal(a.cards.length, 1);
});

test('open across relays waits at least 140 s on the calling relay', async () => {
  const b = relayB();
  const a = relayA(b);
  await a.run({ op: 'open', timeout_ms: 1_000 });
  assert.equal(a.client.requests[0].timeoutMs, 140_000);
  assert.equal(b.browserLink.calls[0].waitMs, 135_000);
});

test('A refuses before anything goes out: locked, permission below full, the user\'s No', async () => {
  const b = relayB();
  const locked = relayA(b, { unlocked: false });
  const lockedAnswer = await locked.run({ op: 'status' });
  assert.equal(lockedAnswer.body.code, REMOTE_RELAY_ERROR_CODES.locked);
  assert.match(lockedAnswer.body.error, /mention @relay-b/);
  const prompt = relayA(b, { permission: 'prompt' });
  const promptAnswer = await prompt.run({ op: 'status' });
  assert.equal(promptAnswer.body.code, REMOTE_RELAY_ERROR_CODES.forbidden);
  assert.match(promptAnswer.body.error, /browser needs "full"/);
  const declined = relayA(b, { answers: ['No'] });
  assert.equal((await declined.run({ op: 'status' })).body.code, BROWSER_ERROR_CODES.declined);
  assert.equal(locked.cards.length + prompt.cards.length, 0);
  for (const relay of [locked, prompt, declined]) assert.equal(relay.client.requests.length, 0);
  assert.equal(b.browserLink.calls.length, 0);
});

test('A logs each refusal of its own once, without args; B logs nothing of them', async () => {
  const b = relayB();
  const cases = [
    [relayA(b, { unlocked: false }), REMOTE_RELAY_ERROR_CODES.locked],
    [relayA(b, { permission: 'prompt' }), REMOTE_RELAY_ERROR_CODES.forbidden],
    [relayA(b, { client: null }), REMOTE_RELAY_ERROR_CODES.unsupported],
    [relayA(b, { rateLimited: 7 }), REMOTE_RELAY_ERROR_CODES.rateLimited],
    [relayA(b, { answers: ['No'] }), BROWSER_ERROR_CODES.declined],
  ];
  for (const [a, code] of cases) {
    const answer = await a.run({ op: 'dom', tab: 7, args: { selector: 'secret-selector' } });
    assert.equal(answer.body.code, code);
    assert.equal(a.logs.length, 1, code);
    assert.match(a.logs[0], new RegExp(`^\\[browser-link\\] dom tab=7 link=- conv=conv-a-0 from=this → ${code} \\d+ms$`));
    assert.doesNotMatch(a.logs[0], /secret-selector/);
  }
  assert.deepEqual(b.logs, []);
  assert.equal(b.browserLink.calls.length, 0);
});

test('B refuses without browserAccess, with its setting off, with its inbound switch off, and to a key that is not current', async () => {
  const cases = [
    [relayB({ browserAccess: false }), 403, REMOTE_RELAY_ERROR_CODES.forbidden, /has not let relay "relay-a" use the browsers linked to it/],
    [relayB({ enabled: false }), 403, BROWSER_ERROR_CODES.disabled, /has not allowed agents to use linked browsers/],
    [relayB({ inbound: false }), 403, REMOTE_RELAY_ERROR_CODES.inboundDisabled, /does not accept prompts/],
    [relayB({ epoch: 1 }), 403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired, /current pairing/],
    [relayB({ entryFields: { identityHold: true } }), 403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired, /current pairing/],
    [relayB({ entryFields: { relayId: 'relay-c-id' } }), 403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired, /current pairing/],
    [relayB(), 403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired, /current pairing/, { ...peerPrincipal(A_ON_B), retired: true }],
  ];
  for (const [b, status, code, text, principal] of cases) {
    const a = relayA(b, principal ? { client: clientTo(b, { principal }) } : {});
    const answer = await a.run({ op: 'status' });
    assert.equal(answer.status, status, code);
    assert.equal(answer.body.code, code);
    assert.match(answer.body.error, text);
    assert.equal(answer.body.relay, 'relay-b');
    assert.equal(b.browserLink.calls.length, 0, code);
    assert.equal(b.logs.length, 1, code);
    assert.match(b.logs[0], new RegExp(`^\\[browser-link\\] status tab=- link=- conv=conv-a-0 from=(relay-a|unpaired) → ${code} \\d+ms$`));
  }
  // The person's token (no peer key) opens nothing there either.
  const b = relayB();
  const owner = relayA(b, { client: clientTo(b, { principal: OWNER_PRINCIPAL }) });
  assert.equal((await owner.run({ op: 'status' })).body.code, REMOTE_RELAY_ERROR_CODES.peerKeyRequired);
});

test('B\'s warn line of a failure keeps one line: from and message plain, the message at most 200 characters', async () => {
  const fake = '\n[browser-link] fake';
  const b = relayB({ entryFields: { name: `relay-a${fake}` } });
  b.browserLink.pickLink = () => { throw new Error(`boom${fake} ${'x'.repeat(300)}`); };
  const answer = await relayA(b).run({ op: 'dom', tab: 7 });
  assert.equal(answer.body.code, REMOTE_RELAY_ERROR_CODES.internal);
  assert.equal(b.logs.length, 1);
  assert.doesNotMatch(b.logs[0], /\n/);
  const [, from, message] = b.logs[0].match(/^\[browser-link\] peer browser dom failed from=(\S+): (.*)$/);
  assert.equal(from, 'relay-abrowser-linkfake');
  assert.match(message, /^boom browser-link fake x+$/);
  assert.equal(message.length, 200);
});

test('B keeps the agent\'s args.timeout_ms within 300 s; A waits 20 s past it', async () => {
  const b = relayB();
  const a = relayA(b);
  await a.run({ op: 'dom', tab: 7, args: { timeout_ms: 3_600_000 } });
  assert.equal(a.client.requests[0].timeoutMs, 320_000);
  assert.deepEqual(b.browserLink.calls[0].args, { timeout_ms: 300_000 });
  assert.equal(b.browserLink.calls[0].waitMs, 315_000);
});

test('B refuses a debug op in a tab shared there in look mode, without a frame, and logs it', async () => {
  const b = relayB();
  const answer = await relayA(b).run({ op: 'eval', tab: 7, args: { expression: 'document.title' } });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.code, 'DEBUG_MODE_REQUIRED');
  assert.equal(b.browserLink.calls.length, 0);
  assert.match(b.logs[0], /^\[browser-link\] eval tab=7 link=bl_b conv=conv-a-0 from=relay-a → DEBUG_MODE_REQUIRED \d+ms$/);
});

test('an older relay without the route: a clear REMOTE_RELAY_UNSUPPORTED', async () => {
  const b = relayB();
  const a = relayA(b, { client: clientTo(b, { missingRoute: true }) });
  const answer = await a.run({ op: 'status' });
  assert.equal(answer.status, 400);
  assert.equal(answer.body.code, REMOTE_RELAY_ERROR_CODES.unsupported);
  assert.match(answer.body.error, /runs an OAR without the browser for paired relays/);
});

test('B\'s refusals and the extension\'s codes reach A\'s agent as B gave them', async () => {
  const ambiguous = relayB();
  ambiguous.browserLink.pickLink = () => ({ ok: false, code: BROWSER_ERROR_CODES.ambiguous, error: 'Several browsers.', links: ['bl_1', 'bl_2'] });
  const answer = await relayA(ambiguous).run({ op: 'status' });
  assert.equal(answer.status, 409);
  assert.equal(answer.body.code, BROWSER_ERROR_CODES.ambiguous);
  assert.deepEqual(answer.body.links, ['bl_1', 'bl_2']);
  const notShared = relayB({ answer: () => ({ ok: false, code: 'TAB_NOT_SHARED', error: 'Tab 3 is not shared.' }) });
  const refused = await relayA(notShared).run({ op: 'dom', tab: 3 });
  assert.equal(refused.status, 200);
  assert.deepEqual(refused.body, { ok: false, relay: 'relay-b', summary: 'browser dom, tab 3', code: 'TAB_NOT_SHARED', error: 'Tab 3 is not shared.' });
});

test('cancel crosses: A\'s abort reaches B\'s call, which sends cancel', async () => {
  const b = relayB({ answer: (input) => new Promise((resolve) => input.signal.addEventListener('abort', () => resolve({ ok: false, code: 'CANCELLED', error: 'cancelled' }))) });
  const a = relayA(b);
  const controller = new AbortController();
  const pending = a.run({ op: 'dom', tab: 7 }, { signal: controller.signal });
  for (let i = 0; i < 5 && !b.browserLink.calls.length; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(b.browserLink.calls.length, 1);
  assert.equal(b.browserLink.calls[0].signal.aborted, false);
  controller.abort();
  const answer = await pending;
  assert.equal(b.browserLink.calls[0].signal.aborted, true);
  assert.equal(answer.body.code, 'CANCELLED');
});

test('the image comes across as data and A writes it, as for its own browser', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-browser-cross-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const b = relayB({ answer: () => ({ ok: true, result: { image: { data: PNG.toString('base64'), mime: 'image/png', width: 800, height: 600 } } }) });
  const a = relayA(b, { dataDir });
  const answer = await a.run({ op: 'screenshot', tab: 7 });
  assert.equal(answer.body.summary, 'browser screenshot, tab 7, image saved');
  const { image } = answer.body.result;
  assert.equal(path.dirname(image.path), path.join(dataDir, BROWSER_SCREENSHOTS_DIR_NAME, 'conv-a-0'));
  assert.deepEqual(fs.readFileSync(image.path), PNG);
  assert.deepEqual([image.width, image.height, image.mime, image.bytes], [800, 600, 'image/png', PNG.length]);
});

// ─── Over HTTP: the route, the client's cap and the abort ────────────────────

async function listen(app) {
  const server = http.createServer(app);
  await listenOnFetchablePort(server, '127.0.0.1');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function httpEntry(url) {
  return { id: 'rr_http', name: 'relay-b', url, tokenMode: 'custom', token: 'fixture-token-not-real' };
}

test('over HTTP: the route hands the request\'s abort to the call (cancel crosses); a finished call answers', async (t) => {
  const seen = [];
  let release;
  const app = express();
  app.use(express.json());
  registerRemoteRelayRoutes(app, {
    auth: (_req, _res, next) => next(),
    registry: {},
    pairing: {},
    dispatcher: {
      async browserPeer({ req, signal }) {
        seen.push({ body: req.body, signal });
        if (req.body?.args?.op === 'status') return { status: 200, body: { ok: true, relay: 'relay-b', result: { links: 1 } } };
        await new Promise((resolve) => {
          release = resolve;
          signal.addEventListener('abort', resolve);
        });
        return { status: 200, body: { ok: false, code: 'CANCELLED', error: 'cancelled' } };
      },
    },
  });
  const { server, url } = await listen(app);
  t.after(() => server.close());
  const client = createRemoteRelayClient();
  assert.deepEqual(await client.request(httpEntry(url), 'POST', REMOTE_RELAY_BROWSER_CALL_PATH, { body: { args: { op: 'status' } } }),
    { ok: true, relay: 'relay-b', result: { links: 1 } });
  const controller = new AbortController();
  const pending = client.request(httpEntry(url), 'POST', REMOTE_RELAY_BROWSER_CALL_PATH, { body: { args: { op: 'dom', tab: 1 } }, signal: controller.signal });
  for (let i = 0; i < 100 && seen.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(seen.length, 2);
  assert.equal(seen[1].signal.aborted, false);
  controller.abort();
  await assert.rejects(pending, (error) => error.detail === 'cancelled' && /was cancelled/.test(error.message));
  for (let i = 0; i < 100 && !seen[1].signal.aborted; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(seen[1].signal.aborted, true, 'the closed request aborts the call on B');
  release?.();
});

test('over HTTP: the 48 MB answer cap holds for the browser route only', async (t) => {
  // An answer past the usual 5 MB cap, well inside the browser's 48 MB.
  const big = JSON.stringify({ ok: true, result: { image: { data: 'A'.repeat(6 * 1024 * 1024), mime: 'image/png' } } });
  const tooBig = BROWSER_LINK_MAX_FRAME_BYTES + 1;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/huge') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(tooBig) });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(big);
  });
  await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const client = createRemoteRelayClient();
  const answer = await client.request(httpEntry(url), 'POST', REMOTE_RELAY_BROWSER_CALL_PATH, { body: {} });
  assert.equal(answer.result.image.data.length, 6 * 1024 * 1024);
  await assert.rejects(client.request(httpEntry(url), 'POST', '/api/remote-projects/read', { body: {} }), /too large|larger|exceed/i);
  await assert.rejects(client.request(httpEntry(url), 'GET', '/api/status'), /too large|larger|exceed/i);
});

// ─── Relay B with the real browser link service and a fake extension ─────────

test('with the real service on B: the call frame reaches the extension, its answer comes back, and A\'s cancel becomes B\'s cancel frame', async (t) => {
  const relay = await startBrowserLinkTestRelay();
  t.after(() => relay.close());
  const { key } = pairFakeExtension(relay.service);
  let holdNext = false;
  const ext = startFakeExtension({
    url: relay.socketUrl,
    key,
    onCall: (frame) => (holdNext && frame.op === 'dom' ? null : { ok: true, result: { op: frame.op, timeout: frame.args.timeout_ms } }),
  });
  t.after(() => ext.close());
  assert.ok(await ext.welcome);
  ext.sendState([fakeTab(7)]);
  for (let i = 0; i < 100 && !(relay.service.tabsOf(relay.service.connected()[0]?.id) || []).length; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));

  const entry = { ...A_ON_B, browserAccess: true };
  const logs = [];
  const b = {
    tool: createBrowserLinkTool({
      browserLink: relay.service,
      browserLinkAgents: () => true,
      localTarget: async () => ({ id: 'self', name: 'relay-b', local: true }),
      registry: { get: (id) => (id === entry.id ? entry : null) },
      logger: { log: (line) => logs.push(line), warn() {} },
    }),
    inboundFacts: { inboundEnabled: () => true },
  };
  const a = relayA(b);
  const tabs = await a.run({ op: 'tabs' });
  assert.deepEqual(tabs.body.result.tabs.map((tab) => tab.tabId), [7]);
  const done = await a.run({ op: 'scroll', tab: 7, args: { y: 400 }, timeout_ms: 5_000 });
  assert.deepEqual(done.body.result, { op: 'scroll', timeout: 5_000 });
  assert.deepEqual(ext.calls.at(-1).caller, { relay: 'relay-a', conversationId: 'conv-a-0123456', title: 'Docs pass' });

  holdNext = true;
  const controller = new AbortController();
  const pending = a.run({ op: 'dom', tab: 7 }, { signal: controller.signal });
  const callFrame = await ext.next('call');
  assert.equal(callFrame.op, 'dom');
  const cancelFrame = ext.next('cancel');
  controller.abort();
  assert.equal((await cancelFrame).id, callFrame.id);
  assert.equal((await pending).body.code, 'CANCELLED');
  assert.match(logs.at(-1), /^\[browser-link\] dom tab=7 link=bl_\S+ conv=conv-a-0 from=relay-a → CANCELLED \d+ms$/);
});

// The checks of scripts/relay-smoke-checks.mjs against fake relays and fake
// worker starts: a 501 or a missing service is a FAIL, a worker that exits 0
// in silence is a FAIL, a binding to another kind or another worker is a
// FAIL, the keys source is opened read-only and an unreadable one makes its
// kinds SKIP-able (a reason, no value), and the shutdown guard refuses a
// port the tool's own processes do not listen on. No real key, no network.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { FAIL, PASS, SKIP, createResults, isOwnListener, linuxListenInodes, netstatListenPids, redact, summarize } from './relay-smoke-lib.mjs';
import { modelBridgeCatalog, modelBridgeKeyShape } from '../shared/model-bridge-catalogs.mjs';
import { MODEL_BRIDGE_PROVIDER_TYPES } from '../shared/model-bridge-providers.mjs';
import {
  OPENAI_BRIDGE_CHATS_SWITCH, bridgeFakeKey, checkBinding, checkRoutes, continuationHint, credentialSpec, saveCredential, isServiceMissing, judgeWorkerStart, keysFromDataDir, keysFromFiles,
  checkLive, collectCredentials, credentialBody, isUsable, liveKinds, pickCheapest, pinsToDrop, placeholderRows, routesToProbe, stopWorkers, turnState, workerEntries,
} from './relay-smoke-checks.mjs';

const noSleep = async () => {};

function fakeClient(handler) {
  const calls = [];
  return {
    calls,
    async call(method, route, body) {
      calls.push({ method, route, body });
      const answer = await handler(method, route, body);
      return { status: answer.status ?? 200, json: answer.json ?? null, text: answer.text ?? JSON.stringify(answer.json ?? {}) };
    },
  };
}

describe('kinds from the registries', () => {
  it('takes the Claude-SDK kinds, a bridge kind only with a catalog', () => {
    const descriptors = { claude: {}, cursor: {}, 'openai-api': {}, gemini: {}, deepseek: {} };
    const sdkOf = (kind) => ({ claude: 'claude', 'openai-api': 'claude', gemini: 'claude', deepseek: 'claude', cursor: 'cursor' })[kind];
    const catalogOf = (kind) => (kind === 'openai-api' ? {} : null);
    assert.deepEqual(liveKinds({ descriptors, sdkOf, catalogOf }), ['claude', 'openai-api', 'deepseek']);
  });

  it('lists every worker entry once with its kinds', () => {
    const entries = workerEntries('/repo', { descriptors: {
      a: { resolveScriptPath: () => '/repo/server/a.mjs' },
      b: { resolveScriptPath: () => '/repo/server/bridge.mjs' },
      c: { resolveScriptPath: () => '/repo/server/bridge.mjs' },
    } });
    assert.deepEqual(entries, [{ file: '/repo/server/a.mjs', kinds: ['a'] }, { file: '/repo/server/bridge.mjs', kinds: ['b', 'c'] }]);
  });

  it('names the relay list in the continuation hint only for a kind it leaves out', () => {
    const list = new Set(['claude']);
    assert.equal(continuationHint('claude', list), '');
    assert.match(continuationHint('deepseek', list), /CONTINUATION_PROVIDER_TYPES/);
  });
});

describe('the route check', () => {
  const routes = [
    { method: 'GET', path: '/api/settings/openai-api' },
    { method: 'GET', path: '/api/settings/deepseek' },
    { method: 'GET', path: '/api/conversation/:id' },
    { method: 'POST', path: '/api/settings/windows-autostart' },
    { method: 'POST', path: '/api/settings/tools' },
    { method: 'POST', path: '/api/message' },
    { method: 'GET', path: '/api/events' },
  ];

  it('probes parameterless GETs and the settings POSTs not denied', () => {
    assert.deepEqual(routesToProbe(routes).map((route) => `${route.method} ${route.path}`), [
      'GET /api/settings/openai-api', 'GET /api/settings/deepseek', 'POST /api/settings/tools',
    ]);
  });

  it('reads 501 and a 5xx naming a missing service as missing', () => {
    assert.equal(isServiceMissing({ status: 501, text: '' }), true);
    assert.equal(isServiceMissing({ status: 503, text: '{"error":"Usage limit handling is unavailable"}' }), true);
    assert.equal(isServiceMissing({ status: 400, text: '{"error":"x is unavailable"}' }), false);
    assert.equal(isServiceMissing({ status: 200, text: '' }), false);
  });

  it('fails the route that answers 501 and passes when none does', async () => {
    const results = createResults();
    await checkRoutes(fakeClient((method, route) => (route === '/api/settings/openai-api' ? { status: 501, json: { error: 'OpenAI settings are unavailable' } } : { json: { ok: true } })), routes, results);
    assert.deepEqual(results.rows.map((row) => [row.check, row.status]), [['route GET /api/settings/openai-api', FAIL]]);
    assert.equal(summarize(results.rows).exitCode, 1);

    const clean = createResults();
    await checkRoutes(fakeClient(() => ({ json: { ok: true } })), routes, clean);
    assert.deepEqual(clean.rows.map((row) => row.status), [PASS]);
  });

  it('fails when the probe saw no routes', async () => {
    const results = createResults();
    await checkRoutes(fakeClient(() => ({})), [], results);
    assert.equal(results.rows[0].status, FAIL);
  });
});

describe('a worker started by its path', () => {
  it('passes a fast non-zero exit with output', () => {
    assert.equal(judgeWorkerStart({ code: 2, output: 'claude-worker: missing --session-id\n' }).status, PASS);
  });

  it('fails exit 0 in silence: its main never ran', () => {
    const verdict = judgeWorkerStart({ code: 0, output: '' });
    assert.equal(verdict.status, FAIL);
    assert.match(verdict.reason, /main never ran/);
  });

  it('fails a file that threw while loading (Node\'s uncaught-exception footer)', () => {
    const verdict = judgeWorkerStart({ code: 1, output: "file:///x/loader.mjs:146\n    throw new AgentSdkMissingError(\n          ^\n\nAgentSdkMissingError: Claude Agent SDK is not installed\n\nNode.js v22.23.2\n" });
    assert.equal(verdict.status, FAIL);
    assert.match(verdict.reason, /crashed while loading, before its main: AgentSdkMissingError/);
  });

  it('passes a main that answered with its own fatal line', () => {
    assert.equal(judgeWorkerStart({ code: 1, output: 'model-bridge-session-worker fatal: Error: openai-api-api-key-not-configured\n' }).status, PASS);
  });

  it('fails a timeout, a start error and a silent non-zero exit', () => {
    assert.equal(judgeWorkerStart({ timedOut: true }).status, FAIL);
    assert.equal(judgeWorkerStart({ error: 'ENOENT' }).status, FAIL);
    assert.equal(judgeWorkerStart({ code: 1, output: '' }).status, FAIL);
  });
});

describe('the binding check', () => {
  function relay({ bound, workerKind, bootStatus = 200 }) {
    return fakeClient((method, route) => {
      if (route === '/api/conversation/bootstrap') return bootStatus === 200 ? { json: { ok: true, conversationId: 'c1' } } : { status: bootStatus, json: { code: 'X_NOT_CONFIGURED' } };
      if (route === '/api/conversation/c1') return { json: { runtimeSession: { providerType: bound } } };
      if (route === '/api/status') return { json: { sessionWorker: { workers: workerKind ? [{ conversationId: 'c1', kind: workerKind }] : [] } } };
      return { status: 404 };
    });
  }

  it('passes when the row and the worker are the kind', async () => {
    const results = createResults();
    await checkBinding(relay({ bound: 'openai-api', workerKind: 'openai-api' }), { kind: 'openai-api', results, sleep: noSleep, timeoutMs: 10 });
    assert.equal(results.rows[0].status, PASS);
  });

  it('fails a chat bound as another kind', async () => {
    const results = createResults();
    await checkBinding(relay({ bound: 'openai', workerKind: 'copilot-sdk' }), { kind: 'openai-api', results, sleep: noSleep, timeoutMs: 10 });
    assert.equal(results.rows[0].status, FAIL);
    assert.match(results.rows[0].reason, /provider_type is openai, not openai-api/);
  });

  it('fails a worker of another kind, and none at all', async () => {
    const other = createResults();
    await checkBinding(relay({ bound: 'deepseek', workerKind: 'claude' }), { kind: 'deepseek', results: other, sleep: noSleep, timeoutMs: 10 });
    assert.match(other.rows[0].reason, /worker launched is claude/);
    const none = createResults();
    await checkBinding(relay({ bound: 'deepseek', workerKind: null }), { kind: 'deepseek', results: none, sleep: noSleep, timeoutMs: 10 });
    assert.equal(none.rows[0].status, FAIL);
  });

  it('retries an unoffered model with the cheapest the relay lists', async () => {
    const asked = [];
    const client = fakeClient((method, route, body) => {
      if (route === '/api/conversation/bootstrap') {
        asked.push(body.model);
        return body.model === 'claude-haiku-9' ? { json: { conversationId: 'c1' } } : { status: 400, json: { code: 'CLAUDE_MODEL_UNAVAILABLE', supportedModels: ['claude-opus-9', { id: 'claude-haiku-9' }] } };
      }
      if (route === '/api/conversation/c1') return { json: { runtimeSession: { providerType: 'claude' } } };
      return { json: { sessionWorker: { workers: [{ conversationId: 'c1', kind: 'claude' }] } } };
    });
    const results = createResults();
    await checkBinding(client, { kind: 'claude', model: 'haiku', results, sleep: noSleep, timeoutMs: 10 });
    assert.deepEqual(asked, ['haiku', 'claude-haiku-9']);
    assert.equal(results.rows[0].status, PASS);
    assert.equal(pickCheapest(['gpt-6-sol', 'gpt-6-luna']), 'gpt-6-luna');
    assert.equal(pickCheapest([]), null);
  });

  it('fails a refused bootstrap', async () => {
    const results = createResults();
    assert.equal(await checkBinding(relay({ bootStatus: 400 }), { kind: 'claude-api', results, sleep: noSleep, timeoutMs: 10 }), null);
    assert.equal(results.rows[0].status, FAIL);
  });
});

describe('credentials', () => {
  it('opens the keys source read-only and reads the key rows alone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-smoke-keys-'));
    try {
      fs.writeFileSync(path.join(dir, 'oar.db'), '');
      const opened = [];
      const asked = [];
      const fakeValue = ['fake', 'deepseek', 'value'].join('-');
      const openDatabase = (file, options) => {
        opened.push({ file, options });
        return { prepare: () => ({ get: (key) => { asked.push(key); return key === credentialSpec('deepseek').settingKey ? { value: fakeValue } : undefined; } }), close() {} };
      };
      const keys = keysFromDataDir(dir, ['claude', 'deepseek', 'claude-api'], { openDatabase });
      assert.deepEqual(opened.map((entry) => entry.options), [{ readonly: true, fileMustExist: true }]);
      assert.deepEqual(asked, [credentialSpec('deepseek').settingKey, credentialSpec('claude-api').settingKey]);
      assert.equal(keys.deepseek.value, fakeValue);
      assert.equal(keys['claude-api'].reason, 'no key in the keys source');
      assert.equal(keys.claude, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes an unreadable source a reason for every kind, never a value', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-smoke-keys-'));
    try {
      fs.writeFileSync(path.join(dir, 'oar.db'), '');
      const keys = keysFromDataDir(dir, ['deepseek', 'openai-api'], { openDatabase: () => { throw new Error('SQLITE_CANTOPEN'); } });
      assert.deepEqual(keys, { deepseek: { reason: 'keys source unreadable' }, 'openai-api': { reason: 'keys source unreadable' } });
      assert.deepEqual(keysFromDataDir(path.join(dir, 'none'), ['deepseek'], { openDatabase: () => assert.fail('opened') }), { deepseek: { reason: 'keys source unreadable' } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads key files, and an empty or missing one as a reason', () => {
    const files = { '/k/ds': ' fake-value-0001 \n', '/k/empty': '' };
    const readFile = (file) => { if (!(file in files)) throw new Error('ENOENT'); return files[file]; };
    assert.deepEqual(keysFromFiles(['deepseek=/k/ds', 'claude-api=/k/empty', 'openai-api=/k/none'], { readFile }), {
      deepseek: { value: 'fake-value-0001', source: 'key-file' },
      'claude-api': { reason: 'key file empty' },
      'openai-api': { reason: 'key file unreadable' },
    });
    assert.throws(() => keysFromFiles(['deepseek']), /kind=path/);
  });

  it('gives a placeholder the rows its route writes, and no real key', () => {
    const rows = placeholderRows('openai-api');
    assert.deepEqual(Object.keys(rows).sort(), ['openai_api_enabled', 'openai_api_key', 'openai_base_url', 'openai_bridge_chats']);
    assert.equal(rows.openai_bridge_chats, 'true');
    assert.equal(rows.openai_api_enabled, 'true');
    assert.match(rows.openai_api_key, /FAKEnotakey/);
    assert.deepEqual(placeholderRows('claude'), {});
  });

  it('gives every bridge kind with a catalog a placeholder its own route takes, plainly fake', () => {
    const kinds = MODEL_BRIDGE_PROVIDER_TYPES.filter((kind) => modelBridgeCatalog(kind));
    assert.ok(kinds.includes('gemini') && kinds.includes('openai-api'), kinds.join(', '));
    for (const kind of kinds) {
      const key = credentialSpec(kind).fake.apiKey;
      assert.equal(modelBridgeKeyShape(kind, key), 'ok', `${kind}: ${key}`);
      assert.match(key, /FAKEnotakey/, kind);
      assert.equal(redact(key), '[redacted]', kind);
    }
    assert.match(credentialSpec('gemini').fake.apiKey, /^AIza/);
    assert.match(credentialSpec('openai-api').fake.apiKey, /^sk-/);
    assert.match(bridgeFakeKey('none', { shapeOf: () => 'invalid' }), /^sk-/, 'no shape fits: the sk- shape');
  });

  it('switches new openai-api chats on after its key is saved, and fails when it cannot', async () => {
    const ok = fakeClient(() => ({ json: { ok: true } }));
    assert.deepEqual(await saveCredential(ok, 'openai-api', credentialSpec('openai-api').fake), { ok: true });
    assert.deepEqual(ok.calls.map((call) => [call.route, call.body?.bridgeChats]), [['/api/settings/openai-api', undefined], ['/api/settings/openai-codex', true]]);
    assert.equal(OPENAI_BRIDGE_CHATS_SWITCH.route, '/api/settings/openai-codex');
    const refused = fakeClient((method, route) => (route === '/api/settings/openai-codex' ? { status: 501, json: { error: 'unavailable' } } : { json: { ok: true } }));
    const answer = await saveCredential(refused, 'openai-api', credentialSpec('openai-api').fake);
    assert.equal(answer.ok, false);
    assert.match(answer.reason, /openai-codex HTTP 501: unavailable/);
    const deepseek = fakeClient(() => ({ json: { ok: true } }));
    await saveCredential(deepseek, 'deepseek', credentialSpec('deepseek').fake);
    assert.deepEqual(deepseek.calls.map((call) => call.route), ['/api/settings/deepseek'], 'no switch for other kinds');
  });

  it('gives each key kind its own settings route and the subscription none', () => {
    assert.deepEqual(credentialSpec('claude'), { settingKey: null, route: '/api/settings/claude', fake: {}, enable: { enabled: true } });
    assert.equal(credentialSpec('claude-api').route, '/api/settings/claude-api');
    assert.equal(credentialSpec('openai-api').route, '/api/settings/openai-api');
    assert.equal(credentialSpec('openai-api').fake.baseUrl, 'http://127.0.0.1:9');
  });

  it('reads no key under --static-only and sends placeholders only, pins kept', () => {
    const real = ['real', 'looking', 'value', '0001'].join('-');
    const read = [];
    const readKeysFrom = (dir) => { read.push(dir); return { deepseek: { value: real }, 'claude-api': { value: real } }; };
    const readKeyFiles = (entries) => { read.push(...entries); return entries.length ? { 'openai-api': { value: real } } : {}; };
    const options = { keysFrom: '/data', keyFiles: ['openai-api=/k'], readKeysFrom, readKeyFiles };
    assert.deepEqual(collectCredentials({ ...options, staticOnly: true }), {});
    assert.deepEqual(read, [], 'no keys source opened, no key file read');
    const credentials = collectCredentials({ ...options, staticOnly: false });
    assert.deepEqual(read, ['/data', 'openai-api=/k']);
    assert.deepEqual(Object.keys(credentials).sort(), ['claude-api', 'deepseek', 'openai-api']);
    for (const kind of ['deepseek', 'claude-api', 'openai-api']) {
      assert.deepEqual(credentialBody(kind, credentials[kind], { staticOnly: true }), credentialSpec(kind).fake, kind);
      assert.equal(credentialBody(kind, credentials[kind], { staticOnly: false }).apiKey, real, kind);
      assert.equal(isUsable(credentials[kind], { staticOnly: true }), false, kind);
      assert.equal(isUsable(credentials[kind], { staticOnly: false }), true, kind);
    }
    assert.deepEqual(credentialBody('deepseek', undefined, { staticOnly: false }), credentialSpec('deepseek').fake);
    assert.equal(isUsable({ configDir: '/login' }, { staticOnly: true }), false);
    assert.deepEqual(pinsToDrop(credentials, { staticOnly: true }), []);
    assert.deepEqual(pinsToDrop({}, { staticOnly: false }), []);
    assert.deepEqual(pinsToDrop(credentials, { staticOnly: false }), ['OAR_ANTHROPIC_API_BASE_URL']);
  });

  it('points every placeholder key at a closed local port, DeepSeek included', () => {
    for (const kind of ['deepseek', 'openai-api']) {
      const spec = credentialSpec(kind);
      assert.equal(spec.fake.baseUrl, 'http://127.0.0.1:9', kind);
      assert.equal(placeholderRows(kind)[spec.baseUrlKey], 'http://127.0.0.1:9', kind);
    }
    assert.equal(credentialSpec('deepseek').baseUrlKey, 'deepseek_base_url');
  });

  it('reads the key rows of a real database and nothing else of it', async () => {
    const { default: Database } = await import('better-sqlite3');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-smoke-keys-'));
    try {
      const file = path.join(dir, 'oar.db');
      const seed = new Database(file);
      seed.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
      const other = ['other', 'row', 'value', '0123456789'].join('-');
      const insert = seed.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)');
      insert.run(credentialSpec('deepseek').settingKey, 'fake-deepseek-0001', 'now');
      for (const key of ['telegram_bot_token', 'remote_relays', 'owner_token']) insert.run(key, other, 'now');
      seed.close();
      const prepared = [];
      const openDatabase = (name, options) => {
        const db = new Database(name, options);
        return {
          prepare(sql) {
            prepared.push(sql);
            const statement = db.prepare(sql);
            return { get: (...values) => statement.get(...values) };
          },
          close: () => db.close(),
        };
      };
      const keys = keysFromDataDir(dir, ['deepseek', 'claude-api', 'openai-api'], { openDatabase });
      assert.deepEqual(prepared, ['SELECT value FROM app_settings WHERE key = ?']);
      assert.equal(keys.deepseek.value, 'fake-deepseek-0001');
      assert.ok(!JSON.stringify(keys).includes(other), 'no other row read');
      assert.deepEqual(Object.keys(keys).sort(), ['claude-api', 'deepseek', 'openai-api']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a kind without a credential SKIPs: the exit stays 0', () => {
    const results = createResults();
    results.add('deepseek', 'binding', PASS);
    results.skipAll('deepseek', ['turn', 'steer'], 'no credential');
    assert.equal(summarize(results.rows).exitCode, 0);
    assert.equal(results.rows.filter((row) => row.status === SKIP).length, 2);
  });
});

describe('the shutdown guard', () => {
  it('holds only when one of our processes listens on the port', async () => {
    const listenerPidsOf = async () => new Set([4242]);
    assert.equal(await isOwnListener({ port: 40123, ownPids: [4242, 4243], listenerPidsOf }), true);
    assert.equal(await isOwnListener({ port: 40123, ownPids: [5000], listenerPidsOf }), false);
    assert.equal(await isOwnListener({ port: 40123, ownPids: [], listenerPidsOf }), false);
    assert.equal(await isOwnListener({ port: 40123, ownPids: [4242], listenerPidsOf: async () => { throw new Error('no access'); } }), false);
  });

  it('reads the listening sockets of /proc/net/tcp and netstat', () => {
    const tcp = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:9C4B 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 777 1 0',
      '   1: 0100007F:9C4B 0100007F:D000 01 00000000:00000000 00:00000000 00000000  1000        0 778 1 0',
    ].join('\n');
    assert.deepEqual([...linuxListenInodes([tcp], 0x9C4B)], ['777']);
    const netstat = '  TCP    127.0.0.1:40011        0.0.0.0:0              LISTENING       4242\r\n  TCP    127.0.0.1:40011        127.0.0.1:5000         ESTABLISHED     9\r\n';
    assert.deepEqual([...netstatListenPids(netstat, 40011)], [4242]);
  });
});

describe('the live checks against a fake relay', () => {
  // A relay that answers like one: a turn replies; the sleep turn stays in
  // flight until a steer comes and then folds it; a background turn gets a
  // continuation two reads after it ended; the relay_tool turn shows the call.
  function fakeRelay({ steerGetsOwnTurn = false, continuation = true } = {}) {
    const messages = [];
    let inFlight = null;
    let pendingContinuation = 0;
    let n = 0;
    const reply = (sourceMessageId, text, extra = {}) => messages.push({ id: `a${++n}`, role: 'assistant', sourceMessageId, text, ...extra });
    return fakeClient((method, route, body) => {
      if (method === 'POST' && route === '/api/message') {
        const { messageId, text } = body;
        if (/sleep 25/.test(text)) inFlight = { messageId, status: 'processing', activities: [{ text: 'Tool (Bash): sleep 25' }] };
        else if (inFlight) {
          const nonce = /B-(\w+)/.exec(text)[1];
          if (steerGetsOwnTurn) { reply(inFlight.messageId, 'A'); reply(messageId, `B-${nonce}`); } else { reply(messageId, '', { kind: 'folded' }); reply(inFlight.messageId, `A and B-${nonce}`, { kind: 'absorbed' }); }
          inFlight = null;
        } else if (/PONG-(\w+)/.test(text)) reply(messageId, `PONG-${/PONG-(\w+)/.exec(text)[1]}`);
        else if (/background task/.test(text)) { reply(messageId, 'STARTED'); pendingContinuation = continuation ? 2 : 0; }
        else if (/relay_tool/.test(text)) reply(messageId, '1', { activities: [{ text: 'Tool (mcp__relay__relay_tool): list_sessions → this: 1 session' }] });
        return { json: { ok: true, messageId } };
      }
      if (method === 'GET' && route.startsWith('/api/conversation/')) {
        if (pendingContinuation && --pendingContinuation === 0) reply(null, 'L-done', { kind: 'continuation' });
        return { json: { activeTurn: !!inFlight, inFlight, messages: messages.slice() } };
      }
      return { status: 404 };
    });
  }

  it('passes every check on a relay that steers, continues and calls relay_tool', async () => {
    const results = createResults();
    await checkLive(fakeRelay(), { kind: 'claude-api', conversationId: 'c1', results, sleep: noSleep, timeoutMs: 50, lingerMs: 50, nonce: 'n1' });
    assert.deepEqual(results.rows.map((row) => [row.check, row.status]), [['session', PASS], ['turn', PASS], ['steer', PASS], ['lingering', PASS], ['relay-tool', PASS]]);
  });

  it('fails a steer that got a turn of its own, and a missing continuation with the hint', async () => {
    const results = createResults();
    await checkLive(fakeRelay({ steerGetsOwnTurn: true, continuation: false }), { kind: 'deepseek', conversationId: 'c1', results, sleep: noSleep, timeoutMs: 50, lingerMs: 0, nonce: 'n2' });
    const byCheck = Object.fromEntries(results.rows.map((row) => [row.check, row]));
    assert.equal(byCheck.steer.status, FAIL);
    assert.match(byCheck.steer.reason, /turn of its own/);
    assert.equal(byCheck.lingering.status, FAIL);
    assert.match(byCheck.lingering.reason, /CONTINUATION_PROVIDER_TYPES/);
    assert.equal(byCheck['relay-tool'].status, PASS);
  });

  it('says what the turn showed when it times out', () => {
    assert.equal(turnState({ activeTurn: true, inFlight: { status: 'processing', activities: [{ text: 'Tool (Bash): sleep 25' }] }, messages: [] }),
      'activeTurn yes, in flight processing, last activity "Tool (Bash): sleep 25"');
  });
});

describe('the scratch relay\'s workers at the end', () => {
  it('stops each listed worker once through its kill route and keeps the pids', async () => {
    const client = fakeClient((method, route) => {
      if (route === '/api/status') {
        return { json: { sessionWorker: { workers: [
          { sdkSessionId: 'sdk-a', pid: 4100 }, { sdkSessionId: 'sdk-a', pid: 4100 }, { sdkSessionId: 'sdk b', pid: 4200 }, { pid: 0 },
        ] } } };
      }
      if (route.endsWith('/sdk%20b/kill')) return { status: 409, json: { error: 'still running' } };
      return { json: { ok: true } };
    });
    const stopped = await stopWorkers(client);
    assert.deepEqual(client.calls.map((call) => `${call.method} ${call.route}`),
      ['GET /api/status', 'POST /api/session-worker/sdk-a/kill', 'POST /api/session-worker/sdk%20b/kill']);
    assert.deepEqual(stopped, { stopped: ['sdk-a'], failed: ['sdk b: HTTP 409 still running'], pids: [4100, 4200] });
  });

  it('has nothing to stop with no workers, and says so when the list cannot be read', async () => {
    assert.deepEqual(await stopWorkers(fakeClient(() => ({ json: { sessionWorker: { workers: [] } } }))), { stopped: [], failed: [], pids: [] });
    const broken = await stopWorkers({ async call() { throw new Error('ECONNREFUSED'); } });
    assert.deepEqual(broken, { stopped: [], failed: ['the worker list could not be read'], pids: [] });
  });
});

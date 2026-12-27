import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { startResponsesTap } from '../model-bridge/responses-tap.mjs';
import { startFakeResponsesUpstream, textReply } from '../../tests/fixtures/fake-responses-upstream.mjs';
import { CODEX_TURN_CODES, classifyCodexFailure } from './codex-errors.mjs';
import { OAR_SPEND_CAP_CODE, SPEND_CAP_MESSAGE, createCodexSpendCapGate, createCodexUsageLedger, createSpendCapCheck } from './codex-usage.mjs';
import { createBridgeUsageLedger } from '../model-bridge/usage-ledger.mjs';
import { MODEL_BRIDGE_SPEND_CAP_PATH } from '../../shared/model-bridge-providers.mjs';

const KEY = ['sk', 'proj', 'FAKEcapFAKEcap0123'].join('-');
const TOKEN = 'tap-token-cap-0123456789abcdefghijklmnop';

function post(port) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/responses', agent: false,
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end('{}');
  });
}

test('the gate allows every call until a check is filled in, and when the check allows', async () => {
  assert.equal(await createCodexSpendCapGate()({ method: 'POST', path: '/v1/responses' }), null);
  assert.equal(await createCodexSpendCapGate({ check: () => null })({}), null);
  assert.equal(await createCodexSpendCapGate({ check: async () => ({ allowed: true }) })({}), null);
  assert.deepEqual(await createCodexSpendCapGate({ check: () => ({ allowed: false }) })({}), {
    status: 429, type: 'insufficient_quota', code: OAR_SPEND_CAP_CODE, message: SPEND_CAP_MESSAGE,
  });
});

test('a refusing check: the tap answers 429 oar_spend_cap, nothing goes upstream, the turn fails as openai-codex.spend-cap', async () => {
  const upstream = await startFakeResponsesUpstream({ script: [textReply('ok')] });
  const errors = [];
  const calls = [];
  const tap = await startResponsesTap({
    apiKey: KEY, baseUrl: upstream.baseUrl, token: TOKEN,
    beforeCall: createCodexSpendCapGate({ check: (call) => { calls.push(call); return { allowed: false, message: 'Cap of 20 USD reached.' }; } }),
    onUpstreamError: (info) => errors.push(info),
  });
  try {
    const res = await post(tap.port);
    assert.equal(res.status, 429);
    assert.equal(JSON.parse(res.body).error.code, OAR_SPEND_CAP_CODE);
    assert.equal(upstream.requests.length, 0);
    assert.deepEqual(calls, [{ method: 'POST', path: 'POST /v1/responses' }]);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, OAR_SPEND_CAP_CODE);
    const failure = classifyCodexFailure({ message: 'unexpected status 429', tap: errors[0] });
    assert.equal(failure.code, CODEX_TURN_CODES.spendCap);
    assert.equal(failure.code, 'openai-codex.spend-cap');
  } finally {
    await tap.close();
    await upstream.close();
  }
});

// The check before each call: what the relay says, plus what the worker has
// metered and not booked yet.
function relay(answer) {
  const asked = [];
  const api = async (method, path, body, options) => {
    asked.push({ method, path, body, hasSignal: Boolean(options?.signal) });
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer() : answer;
  };
  return { api, asked };
}

test('the check asks the relay for the key\'s cap state and allows with no cap or under it', async () => {
  const none = relay({ kind: 'openai-api', capUsd: null, spentUsd: null, month: null, reached: false });
  assert.deepEqual(await createSpendCapCheck({ workerKind: 'openai-codex', api: none.api })(), { allowed: true });
  assert.deepEqual(none.asked, [{ method: 'GET', path: `${MODEL_BRIDGE_SPEND_CAP_PATH}?kind=openai-codex`, body: undefined, hasSignal: true }]);
  const under = relay({ kind: 'openai-api', capUsd: 10, spentUsd: 9.99, month: '2026-12', reached: false });
  assert.deepEqual(await createSpendCapCheck({ workerKind: 'openai-api', api: under.api })(), { allowed: true });
});

test('the check refuses at or over the cap, with the month\'s amounts; unbooked cost counts', async () => {
  const at = relay({ capUsd: 10, spentUsd: 10 });
  assert.deepEqual(await createSpendCapCheck({ workerKind: 'openai-codex', api: at.api })(), {
    allowed: false, message: `${SPEND_CAP_MESSAGE} ($10.00 of $10.00 this month)`,
  });
  const over = relay({ capUsd: 10, spentUsd: 12.5 });
  assert.equal((await createSpendCapCheck({ workerKind: 'openai-codex', api: over.api })()).allowed, false);
  // Booked 9.50 + metered 0.75 not booked yet: over.
  const near = relay({ capUsd: 10, spentUsd: 9.5 });
  const verdict = await createSpendCapCheck({ workerKind: 'openai-codex', api: near.api, unbookedUsd: () => 0.75 })();
  assert.deepEqual(verdict, { allowed: false, message: `${SPEND_CAP_MESSAGE} ($10.25 of $10.00 this month)` });
  // A ledger value that does not read adds nothing.
  assert.deepEqual(await createSpendCapCheck({ workerKind: 'openai-codex', api: near.api, unbookedUsd: () => Number.NaN })(), { allowed: true });
});

test('the check throws (the call is refused) when the relay fails or answers something it cannot read', async () => {
  const bad = [
    new Error('ECONNREFUSED'),
    null,
    'yes',
    {},
    { capUsd: '10', spentUsd: 1 },
    { capUsd: 0, spentUsd: 1 },
    { capUsd: -5, spentUsd: 1 },
    { capUsd: 10, spentUsd: -1 },
    { capUsd: 10, spentUsd: 'a lot' },
    { capUsd: 10 },
  ];
  for (const answer of bad) {
    await assert.rejects(createSpendCapCheck({ workerKind: 'openai-codex', api: relay(answer).api })(), undefined, JSON.stringify(answer));
  }
  assert.throws(() => createSpendCapCheck({ workerKind: 'openai-codex' }), /api is required/);
});

test('the gate checks billed calls only: the model list goes through', async () => {
  let checks = 0;
  const gate = createCodexSpendCapGate({ check: () => { checks += 1; return { allowed: false }; } });
  assert.equal(await gate({ method: 'GET', path: 'GET /v1/models' }), null);
  assert.equal(checks, 0);
  assert.equal((await gate({ method: 'POST', path: 'POST /v1/responses' })).code, OAR_SPEND_CAP_CODE);
  assert.equal(checks, 1);
});

test('a check that throws: the tap answers 503 oar_tap_cap_check, nothing goes upstream, the turn fails as openai-codex.spend-cap', async () => {
  const upstream = await startFakeResponsesUpstream({ script: [textReply('ok')] });
  const errors = [];
  const tap = await startResponsesTap({
    apiKey: KEY, baseUrl: upstream.baseUrl, token: TOKEN,
    beforeCall: createCodexSpendCapGate({ check: createSpendCapCheck({ workerKind: 'openai-codex', api: relay(new Error('relay down')).api }) }),
    onUpstreamError: (info) => errors.push(info),
  });
  try {
    const res = await post(tap.port);
    assert.equal(res.status, 503);
    assert.equal(JSON.parse(res.body).error.code, 'oar_tap_cap_check');
    assert.equal(upstream.requests.length, 0);
    const failure = classifyCodexFailure({ message: 'unexpected status 503', tap: errors[0] });
    assert.equal(failure.code, 'openai-codex.spend-cap');
    assert.match(failure.message, /could not check/);
  } finally {
    await tap.close();
    await upstream.close();
  }
});

test('a refused turn names the cap with the gate\'s own amounts', () => {
  const failure = classifyCodexFailure({ message: 'unexpected status 429', tap: { code: OAR_SPEND_CAP_CODE, message: `${SPEND_CAP_MESSAGE} ($10.25 of $10.00 this month)` } });
  assert.equal(failure.code, 'openai-codex.spend-cap');
  assert.equal(failure.message, `${SPEND_CAP_MESSAGE} ($10.25 of $10.00 this month)`);
  assert.match(failure.guidance, /Settings → Providers → OpenAI API/);
});

test('the ledgers say what they hold and have not booked yet', () => {
  const ledger = createCodexUsageLedger({ estimate: () => 0.25 });
  assert.equal(ledger.unbookedUsd(), 0);
  ledger.record({ model: 'gpt-6.1-terra', usage: { inputTokens: 100, outputTokens: 10 } });
  ledger.record({ model: 'gpt-6.1-terra', usage: { inputTokens: 100, outputTokens: 10 } });
  assert.equal(ledger.unbookedUsd(), 0.5);
  // A take counts until its post went through.
  const taken = ledger.take();
  assert.equal(ledger.unbookedUsd(), 0.5);
  ledger.booked(taken);
  assert.equal(ledger.unbookedUsd(), 0);
  const bridge = createBridgeUsageLedger({ provider: 'openai-api', estimate: () => 0.125 });
  assert.equal(bridge.unbookedUsd(), 0);
  bridge.record({ model: 'gpt-6.1-terra', usage: { input_tokens: 10, output_tokens: 1 } });
  assert.equal(bridge.unbookedUsd(), 0.125);
  const held = bridge.take('gpt-6.1-terra');
  assert.equal(bridge.unbookedUsd(), 0.125);
  bridge.booked([held]);
  assert.equal(bridge.unbookedUsd(), 0);
  bridge.record({ model: 'gpt-6.1-terra', usage: { input_tokens: 10, output_tokens: 1 } });
  bridge.take('gpt-6.1-terra');
  assert.equal(bridge.unbookedUsd('2026-12'), 0.125);
  assert.equal(bridge.unbookedUsd('2027-01'), 0, 'a new cap month drops the old month\'s held cost');
});

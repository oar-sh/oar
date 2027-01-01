import test from 'node:test';
import assert from 'node:assert/strict';

import {
  IMAGE_RETRY_KINDS,
  classifyImageFetchError,
  createImageRequestRunner,
  imageFailureResult,
  imageRetriedNote,
} from './image-request-runner.mjs';

const CAP_CODE = 'EXAMPLE_IMAGE_CAP_REACHED';

// A spend service that records what the runner asks of it.
function fakeSpend({ refuse = [] } = {}) {
  const calls = [];
  let reservations = 0;
  return {
    calls,
    reserveTry({ estimateUsd }) {
      const tryIndex = calls.filter((call) => call.op === 'reserve').length;
      calls.push({ op: 'reserve', estimateUsd });
      if (refuse.includes(tryIndex + 1)) return { ok: false, spentUsd: 4.9, estimateUsd, capUsd: 5 };
      reservations += 1;
      return { ok: true, reservation: `r${reservations}` };
    },
    settleTry(reservation, booking) {
      calls.push({ op: 'settle', reservation, ...booking });
    },
    releaseTry(reservation) {
      calls.push({ op: 'release', reservation });
    },
  };
}

// A provider adapter that answers each send from `replies` in order: a
// failed try ({ kind, … }), or { parsed } for a reply its parse returns.
function fakeAdapter(replies, overrides = {}) {
  const sends = [];
  const queue = [...replies];
  return {
    sends,
    id: 'example',
    label: 'Example',
    resolveSettings: () => ({ ok: true, settings: { secret: 'k-123' } }),
    resolveInputs: (requestBody) => ({
      ok: true,
      request: { endpoint: '/images', timeoutMs: 1_000, inputImages: requestBody.attachments?.length || 0, variant: 'first' },
    }),
    estimate: (spendRequest) => 0.25 * (spendRequest.count || 1),
    async send(request, context) {
      sends.push({ variant: request.variant, resent: context.resent, idempotencyKey: context.idempotencyKey });
      const next = queue.shift() || { kind: 'broken' };
      return next.parsed ? { response: { status: 200, parsed: next.parsed } } : next;
    },
    parse: async (response) => response.parsed,
    price: ({ tried, request }) => ({ costUsd: tried.ok ? 0.2 : 0.1, model: request.model }),
    scrubError: (tried, { settings }) => JSON.parse(JSON.stringify(tried).replaceAll(settings.secret, '[key]')),
    ...overrides,
  };
}

function fakePreviews() {
  const events = [];
  return {
    events,
    begin(turn) {
      events.push(['begin', turn.messageId]);
      return {
        started: (tryNumber) => events.push(['started', tryNumber]),
        partial: () => events.push(['partial']),
        retry: () => events.push(['retry']),
        ended: ({ ok }) => events.push(['ended', ok]),
      };
    },
  };
}

function runner(spend, extra = {}) {
  return createImageRequestRunner({
    imageSpend: spend,
    tryRunId: (scopeId, tryNumber) => `image:${scopeId}:try${tryNumber}`,
    capCode: CAP_CODE,
    capRefusalText: ({ tryNumber }) => `stopped by the cap before try ${tryNumber}`,
    retryDelayMs: 0,
    delay: async () => {},
    ts: () => 'T',
    ...extra,
  });
}

const BODY = Object.freeze({ messageId: 'q-1', conversationId: 'c-1', model: 'example-image', prompt: 'a lighthouse', n: 1, size: 'auto', quality: 'auto', attachments: [] });
const OK = { ok: true, generatedImages: [{ data: 'AAAA', mimeType: 'image/png' }], usage: { total_tokens: 10 } };

function quietConsole(t) {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
}

test('each try reserves before it is sent and settles once it ended, under its own run id', async (t) => {
  quietConsole(t);
  const spend = fakeSpend();
  const adapter = fakeAdapter([{ kind: 'server', status: 503 }, { parsed: OK }]);
  const result = await runner(spend).runImageRequest(adapter, BODY, { scopeId: 'img_attempt_a', idempotencyKey: 'key-a' });
  assert.equal(result.ok, true);
  assert.equal(result.tries, 2);
  assert.equal(result.endpoint, '/images');
  assert.equal(result.note, 'Example answered the first try with 503; it was sent once more and the first try may have been billed as well.');
  assert.deepEqual(spend.calls.map((call) => [call.op, call.reservation ?? null, call.runId ?? null]), [
    ['reserve', null, null],
    ['settle', 'r1', 'image:img_attempt_a:try1'],
    ['reserve', null, null],
    ['settle', 'r2', 'image:img_attempt_a:try2'],
    ['release', null, null],
  ]);
  assert.equal(spend.calls[0].estimateUsd, 0.25);
  assert.deepEqual(spend.calls[1].charge, { costUsd: 0.1, model: 'example-image' });
  assert.deepEqual(spend.calls[3].charge, { costUsd: 0.2, model: 'example-image' });
  assert.equal(spend.calls[1].turnId, 'q-1');
  assert.equal(spend.calls[1].conversationId, 'c-1');
  // Both tries carry the same key.
  assert.deepEqual(adapter.sends.map((send) => send.idempotencyKey), ['key-a', 'key-a']);
});

test('a request is tried at most twice, and a refusal is never tried again', async (t) => {
  quietConsole(t);
  const twice = fakeAdapter([{ kind: 'server', status: 500 }, { kind: 'server', status: 502 }, { parsed: OK }]);
  const failed = await runner(fakeSpend()).runImageRequest(twice, BODY);
  assert.equal(twice.sends.length, 2);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'IMAGE_PROVIDER_UNAVAILABLE');
  assert.equal(failed.outcome, 'uncertain');
  assert.equal(failed.error, 'Example answered 502 (tried twice); the request may have been billed; retry the message.');

  const refused = fakeAdapter([{ kind: 'refused', status: 400, message: 'bad prompt' }, { parsed: OK }]);
  const once = await runner(fakeSpend()).runImageRequest(refused, BODY);
  assert.equal(refused.sends.length, 1);
  assert.equal(once.code, 'IMAGE_PROVIDER_REJECTED');
  assert.equal(once.error, 'Example refused the image request (400): bad prompt.');
});

test('the cap stops a try before it is sent', async (t) => {
  quietConsole(t);
  const spend = fakeSpend({ refuse: [1] });
  const adapter = fakeAdapter([{ parsed: OK }]);
  const result = await runner(spend).runImageRequest(adapter, BODY);
  assert.equal(adapter.sends.length, 0);
  assert.equal(result.ok, false);
  assert.equal(result.code, CAP_CODE);
  assert.equal(result.status, 409);
  assert.equal(result.outcome, 'terminal');
  assert.equal(result.sent, false);
  assert.equal(result.error, 'stopped by the cap before try 1');
  assert.deepEqual(spend.calls.map((call) => call.op), ['reserve', 'release']);

  // After a first try that may have been billed, the cap stops the second.
  const later = fakeSpend({ refuse: [2] });
  const retried = fakeAdapter([{ kind: 'timeout', ownTimeout: true }, { parsed: OK }]);
  const second = await runner(later).runImageRequest(retried, BODY);
  assert.equal(retried.sends.length, 1);
  assert.equal(second.outcome, 'uncertain');
  assert.equal(second.error, 'stopped by the cap before try 2');
  assert.deepEqual(later.calls.map((call) => call.op), ['reserve', 'settle', 'reserve', 'release']);
});

test('a reply the relay could not process is booked once, not retried, and told as the relay\'s failure', async (t) => {
  quietConsole(t);
  const spend = fakeSpend();
  const adapter = fakeAdapter([
    { parsed: { kind: 'unprocessed', status: 200, detail: 'the image would not decode', usage: { total_tokens: 7 } } },
    { parsed: OK },
  ]);
  const result = await runner(spend).runImageRequest(adapter, BODY, { scopeId: 'claim_x' });
  assert.equal(adapter.sends.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'IMAGE_REPLY_UNPROCESSED');
  assert.equal(result.relayProcessing, true);
  assert.equal(result.outcome, 'terminal');
  assert.equal(result.upstreamStatus, 200);
  assert.equal(result.error, 'The relay could not process the image Example returned (the image would not decode). The generation was billed; the message was not retried.');
  const settles = spend.calls.filter((call) => call.op === 'settle');
  assert.equal(settles.length, 1);
  assert.equal(settles[0].runId, 'image:claim_x:try1');
  assert.deepEqual(settles[0].charge, { costUsd: 0.1, model: 'example-image' });
});

test('a resend of the same try keeps its reservation and books once; a resend that fails is final', async (t) => {
  quietConsole(t);
  const spend = fakeSpend();
  const adapter = fakeAdapter([{ kind: 'refused', status: 400, message: 'no stream here' }, { kind: 'server', status: 500 }, { parsed: OK }], {
    resendSameTry(tried, request) {
      if (request.variant !== 'first' || tried.kind !== 'refused') return false;
      request.variant = 'second';
      return true;
    },
  });
  const result = await runner(spend).runImageRequest(adapter, BODY, { idempotencyKey: 'key-b' });
  assert.deepEqual(adapter.sends.map((send) => [send.variant, send.resent]), [['first', false], ['second', true]]);
  assert.deepEqual(spend.calls.map((call) => [call.op, call.reservation ?? null]), [
    ['reserve', null],
    ['settle', 'r1'],
    ['release', null],
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.tries, 1);
  assert.equal(result.error, 'Example answered 500 (sent twice, once without previews); the request may have been billed; retry the message.');
});

test('errors are scrubbed and noted before anything reads them', async (t) => {
  quietConsole(t);
  const noted = [];
  const adapter = fakeAdapter([{ kind: 'refused', status: 401, message: 'wrong key k-123' }], {
    noteCall: (tried) => noted.push(tried.message),
  });
  const result = await runner(fakeSpend()).runImageRequest(adapter, BODY);
  assert.deepEqual(noted, ['wrong key [key]']);
  assert.equal(result.error, 'Example refused the image request (401): wrong key [key].');
});

test('settings and inputs the adapter refuses send nothing and reserve nothing', async () => {
  const spend = fakeSpend();
  const unset = fakeAdapter([], { resolveSettings: () => ({ ok: false, status: 503, code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'Set the key' }) });
  assert.deepEqual(await runner(spend).runImageRequest(unset, BODY), {
    ok: false, tries: 0, sent: false, status: 503, outcome: 'terminal', code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'Set the key', upstreamStatus: null,
  });
  const badInput = fakeAdapter([], { resolveInputs: () => ({ ok: false, error: 'Image attachment is too large' }) });
  const refused = await runner(spend).runImageRequest(badInput, BODY);
  assert.equal(refused.status, 400);
  assert.equal(refused.code, 'IMAGE_REQUEST_INVALID');
  assert.equal(refused.error, 'Image attachment is too large');
  assert.equal(unset.sends.length + badInput.sends.length, 0);
  assert.deepEqual(spend.calls, []);
});

test('a send that throws releases the reservation and books nothing', async () => {
  const spend = fakeSpend();
  const adapter = fakeAdapter([], { send: async () => { throw new Error('headers went away'); } });
  await assert.rejects(runner(spend).runImageRequest(adapter, BODY), /headers went away/);
  assert.deepEqual(spend.calls.map((call) => [call.op, call.reservation ?? null]), [['reserve', null], ['release', 'r1']]);
});

test('the previews see each try start, the retry and the end', async (t) => {
  quietConsole(t);
  const previews = fakePreviews();
  const adapter = fakeAdapter([{ kind: 'stream' }, { parsed: OK }]);
  const result = await runner(fakeSpend(), { imagePreviews: previews }).runImageRequest(adapter, BODY, {
    preview: { conversationId: 'c-1', messageId: 'q-1' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.note, "Example's image stream broke off on the first try; it was sent once more and the first try may have been billed as well.");
  assert.deepEqual(previews.events, [['begin', 'q-1'], ['started', 1], ['retry'], ['started', 2], ['ended', true]]);
});

test('the notes name the adapter\'s provider and keep their wording', () => {
  assert.equal(
    imageFailureResult([{ kind: 'unsent' }], { label: 'Example' }).error,
    'Example could not be reached; nothing was billed; retry the message.',
  );
  assert.equal(
    imageFailureResult([{ kind: 'timeout', ownTimeout: true }], { label: 'Example', timeoutMs: 180_000 }).error,
    'Example did not answer within 180 s (tried once); the request may have been billed; retry the message.',
  );
  assert.equal(imageRetriedNote([{ kind: 'unsent' }], { label: 'Example' }), '');
  assert.equal(classifyImageFetchError(Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } })), 'unsent');
  assert.deepEqual([...IMAGE_RETRY_KINDS], ['unsent', 'timeout', 'broken', 'server', 'stream']);
});

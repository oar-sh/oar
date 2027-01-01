import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const {
  apiFetchOrThrow,
  cancelRelayRestart,
  compactConversation,
  loadDriveFilePreview,
  loadWindowsAutostartSetting,
  loadWorkspaceFilePreview,
  readableServerError,
  relaunchSessionWorkerWithWorkspaceRoot,
  requestQueueEmpty,
  requestRelayRestart,
  sendMessage,
  apiMutate,
  errorText,
  updateQwenImageSettings,
  bootstrapConversationSession,
  refreshConversationHistory,
} = await import('./api-client.js');
const { setActiveLocale } = await import('./i18n-core.mjs');
const { tEn, escapeRe } = await import('./i18n-test-helper.mjs');

const previewError = (labelKey, cause, status) => (status
  ? tEn('api.preview.failedStatus', { label: tEn(labelKey), cause, status })
  : tEn('api.preview.failed', { label: tEn(labelKey), cause }));

function answer(status, body) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body instanceof Error) throw body;
      return body;
    },
  });
}

async function withFetch(fetchImpl, fn) {
  const original = globalThis.fetch;
  const originalError = console.error;
  globalThis.fetch = fetchImpl;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
    console.error = originalError;
  }
}

test('a failed request throws the server\'s own reason', async () => {
  await withFetch(answer(409, { error: 'worker-spawn-failed: Windows could not start node' }), async () => {
    await assert.rejects(apiFetchOrThrow('/api/x'), /^Error: worker-spawn-failed: Windows could not start node$/);
  });
});

test('without a reason in the body the HTTP status is named', async () => {
  await withFetch(answer(502, new Error('not json')), async () => {
    await assert.rejects(apiFetchOrThrow('/api/x'), new RegExp(`^Error: ${escapeRe(tEn('api.answeredHttp', { status: 502 }))}$`));
  });
});

test('a request that never reaches the relay says so', async () => {
  const timeout = Object.assign(new Error('signal timed out'), { name: 'TimeoutError' });
  await withFetch(async () => { throw timeout; }, async () => {
    await assert.rejects(apiFetchOrThrow('/api/x'), new RegExp(`^Error: ${escapeRe(tEn('api.timeout'))}$`));
  });
  await withFetch(async () => { throw new TypeError('Failed to fetch'); }, async () => {
    await assert.rejects(apiFetchOrThrow('/api/x'), new RegExp(`^Error: ${escapeRe(tEn('api.unreachable.reason', { reason: 'Failed to fetch' }))}$`));
  });
});

test('a good answer is returned as apiFetch returns it', async () => {
  await withFetch(answer(200, { supported: true, mode: 'boot' }), async () => {
    assert.deepEqual(await loadWindowsAutostartSetting(), { supported: true, mode: 'boot' });
  });
});

test('the server text is cut to one plain line of bounded length', () => {
  assert.equal(readableServerError('line one\nline\u0007two\t '), 'line one line two');
  const long = readableServerError('x'.repeat(1000));
  assert.equal(long.length, 300);
  assert.ok(long.endsWith('…'));
  assert.equal(readableServerError(null), '');
});

test('the CWD relaunch reports why it failed and waits longer than a plain request', async () => {
  let signal = null;
  await withFetch(async (_url, options) => {
    signal = options.signal;
    return answer(409, { ok: false, code: 'relaunch-failed', error: 'worker-node-not-found: /home/dev/gone/node' })();
  }, async () => {
    await assert.rejects(
      relaunchSessionWorkerWithWorkspaceRoot('conv-1', '/home/dev/repo', 'key-1'),
      /^Error: worker-node-not-found: \/home\/dev\/gone\/node$/,
    );
  });
  assert.ok(signal, 'a timeout signal is set');
});

test('the error carries the HTTP status, or 0 when no answer arrived', async () => {
  await withFetch(answer(403, { error: 'Forbidden' }), async () => {
    await assert.rejects(apiFetchOrThrow('/api/x'), (error) => error.status === 403 && error.message === 'Forbidden');
  });
  await withFetch(async () => { throw new TypeError('Failed to fetch'); }, async () => {
    await assert.rejects(apiFetchOrThrow('/api/x'), (error) => error.status === 0);
  });
});

test('restart, cancel restart and empty queue throw on a refusal instead of returning null', async () => {
  for (const call of [requestRelayRestart, cancelRelayRestart, requestQueueEmpty]) {
    await withFetch(answer(403, { error: 'Refused by the proxy in front of the relay' }), async () => {
      await assert.rejects(call(), (error) => error.status === 403 && /proxy in front/.test(error.message));
    });
  }
  await withFetch(answer(200, { ok: true, accepted: true }), async () => {
    assert.deepEqual(await requestRelayRestart(), { ok: true, accepted: true });
  });
});

test('a send the relay refuses with 409 hands its reason to the composer and still returns null', async () => {
  const refusals = [];
  await withFetch(answer(409, {
    error: 'This conversation\'s model "gpt-4.9-retired" is no longer available. Choose a model and send again.',
    code: 'CONVERSATION_MODEL_UNAVAILABLE',
  }), async () => {
    const result = await sendMessage({ text: 'hi' }, { onRefused: (reason) => refusals.push(reason) });
    assert.equal(result, null);
  });
  assert.deepEqual(refusals, ['This conversation\'s model "gpt-4.9-retired" is no longer available. Choose a model and send again.']);
});

test('a replayed send that already landed, and other failures, are no refusal', async () => {
  const refusals = [];
  const onRefused = (reason) => refusals.push(reason);
  await withFetch(answer(409, { error: 'Message already exists', code: 'DUPLICATE_MESSAGE_ID' }), async () => {
    assert.equal(await sendMessage({ text: 'hi' }, { onRefused }), null);
  });
  await withFetch(answer(500, { error: 'boom' }), async () => {
    assert.equal(await sendMessage({ text: 'hi' }, { onRefused }), null);
  });
  await withFetch(answer(409, new Error('not json')), async () => {
    assert.equal(await sendMessage({ text: 'hi' }), null);
    assert.equal(await sendMessage({ text: 'hi' }, { onRefused }), null);
  });
  assert.deepEqual(refusals, []);
});

test('a compact the relay refuses throws its reason; a compact it makes is returned', async () => {
  const reason = 'Claude API has no key on this relay, so this chat was not compacted. Nothing was changed. Add it in Settings → Providers → Claude API.';
  await withFetch(answer(409, { ok: false, code: 'CLAUDE_API_NOT_CONFIGURED', error: reason, provider: 'claude-api', compacted: false }), async () => {
    await assert.rejects(compactConversation('conv-1'), (error) => error.status === 409 && error.message === reason);
  });
  await withFetch(answer(200, { ok: true, compactedConversationId: 'conv-2' }), async () => {
    assert.deepEqual(await compactConversation('conv-1'), { ok: true, compactedConversationId: 'conv-2' });
  });
});

test('a file preview the relay refuses says what failed, why, and the HTTP status', async () => {
  await withFetch(answer(403, { error: 'Path is outside the allowed drives' }), async () => {
    assert.deepEqual(await loadDriveFilePreview('D:/notes/plan.md'), {
      error: previewError('api.preview.driveFile', 'Path is outside the allowed drives', 403),
      status: 403,
    });
  });
  await withFetch(answer(403, new Error('not json')), async () => {
    assert.deepEqual(await loadDriveFilePreview('D:/notes/plan.md'), {
      error: previewError('api.preview.driveFile', tEn('api.answeredHttp', { status: 403 })),
      status: 403,
    });
  });
  let url = '';
  await withFetch(async (requested) => {
    url = requested;
    return answer(404, { error: 'File not found' })();
  }, async () => {
    assert.deepEqual(await loadWorkspaceFilePreview('docs/a b.md', 'conv-1'), {
      error: previewError('api.preview.file', 'File not found', 404),
      status: 404,
    });
  });
  assert.match(url, /\/api\/files-preview\/docs\/a%20b\.md\?conversationId=conv-1$/);
});

test('a file preview that never reaches the relay has status 0; a good one is returned', async () => {
  await withFetch(async () => { throw new TypeError('Failed to fetch'); }, async () => {
    const result = await loadDriveFilePreview('D:/notes/plan.md');
    assert.equal(result.status, 0);
    assert.equal(result.error, previewError('api.preview.driveFile', tEn('api.unreachable.reason', { reason: 'Failed to fetch' })));
    // English as before: the status in brackets after a space.
    assert.equal(previewError('api.preview.file', 'File not found', 404), 'Failed to load file preview: File not found (HTTP 404)');
    assert.doesNotMatch(result.error, /\(HTTP /);
  });
  await withFetch(answer(200, { path: 'docs/a.md', content: '# A' }), async () => {
    assert.deepEqual(await loadWorkspaceFilePreview('docs/a.md'), { path: 'docs/a.md', content: '# A' });
  });
  assert.equal(await loadDriveFilePreview('  '), null);
});

test('a refused settings save and a refused mutation keep the relay\'s code and reasonCode; the message stays its English', async () => {
  const english = tEn('errors.qwenNotReady');
  await withFetch(answer(409, { ok: false, code: 'qwen-not-ready', error: english }), async () => {
    const error = await updateQwenImageSettings({ enabled: true }).catch((e) => e);
    assert.equal(error.message, english);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'qwen-not-ready');
    assert.equal(error.reasonCode, null);
    assert.equal(errorText(error), tEn('errors.qwenNotReady'));
  });
  await withFetch(answer(409, { error: 'That name is already taken', code: 'name-taken', reasonCode: 'exists' }), async () => {
    const error = await apiMutate('/api/repo/rename', {}).catch((e) => e);
    assert.equal(error.message, 'That name is already taken');
    assert.equal(error.status, 409);
    assert.equal(error.code, 'name-taken');
    assert.equal(error.reasonCode, 'exists');
  });
  await withFetch(answer(500, new Error('not json')), async () => {
    const error = await apiMutate('/api/repo/rename', {}).catch((e) => e);
    assert.equal(error.message, tEn('api.requestFailedStatus', { status: 500 }));
    assert.equal(error.code, null);
    assert.equal(errorText(error), error.message);
  });
});

test('the send, bootstrap and refresh refusals keep the relay\'s code; a catalog with the code\'s key translates them', async (t) => {
  t.after(() => setActiveLocale('en'));
  const modelRequired = { error: tEn('errors.conversationModelRequired'), code: 'CONVERSATION_MODEL_REQUIRED' };
  const refusals = [];
  await withFetch(answer(409, modelRequired), async () => {
    await sendMessage({ text: 'hi' }, { onRefused: (reason) => refusals.push(reason) });
    setActiveLocale('de', { 'errors.conversationModelRequired': 'Modell fehlt (Test)' });
    await sendMessage({ text: 'hi' }, { onRefused: (reason) => refusals.push(reason) });
    setActiveLocale('en');
  });
  assert.deepEqual(refusals, [modelRequired.error, 'Modell fehlt (Test)']);

  const repoInvalid = { error: tEn('errors.claudeCloudRepoInvalid'), code: 'claude_cloud_repo_invalid' };
  await withFetch(answer(400, repoInvalid), async () => {
    const error = await bootstrapConversationSession({ provider: 'claude-cloud' }).catch((e) => e);
    assert.equal(error.message, repoInvalid.error);
    assert.equal(error.code, 'claude_cloud_repo_invalid');
    assert.deepEqual(error.payload, repoInvalid);
    assert.equal(errorText(error), tEn('errors.claudeCloudRepoInvalid'));
  });
  await withFetch(answer(500, new Error('not json')), async () => {
    const error = await bootstrapConversationSession({}).catch((e) => e);
    assert.equal(error.code, null);
  });

  const inProgress = { error: tEn('errors.refreshInProgress'), code: 'refresh-in-progress' };
  const seen = [];
  await withFetch(answer(409, inProgress), async () => {
    assert.equal(await refreshConversationHistory('conv-1', { onRefused: (error) => seen.push(error) }), null);
    assert.equal(await refreshConversationHistory('conv-1'), null, 'without onRefused nothing changes');
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].message, inProgress.error);
  assert.equal(seen[0].status, 409);
  assert.equal(seen[0].code, 'refresh-in-progress');
  assert.equal(errorText(seen[0]), tEn('errors.refreshInProgress'));
});

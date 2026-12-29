import test from 'node:test';
import assert from 'node:assert/strict';

import { CODEX_BILLING_RESUME_FAILED, CODEX_BILLING_RESUME_OK, runCodexBillingResume } from './codex-billing-resume.mjs';
import { OPENAI_CODEX_ROUTES, createCodexTurnRunner } from './codex-turn-runner.mjs';
import { recordingApi } from '../gemini-plan-worker/gemini-plan-test-harness.mjs';
import { createFakeCodexAppServer } from '../../tests/fixtures/fake-codex-app-server.mjs';

// The worker's part of a billing switch, against the fake app-server: the
// thread named by the launch is resumed before any work, and the relay gets
// one word about it. Nothing of Codex's own error text travels.

const THREAD = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0004';
const SECRET_PATH = '/home/dev/data/openai-codex/plan/sessions/secret-rollout.jsonl';

function setup({ handlers, api = recordingApi() } = {}) {
  const fake = createFakeCodexAppServer({ handlers });
  const runner = createCodexTurnRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd: process.cwd(),
    defaultModel: 'gpt-6.2-sol',
    startAppServer: fake.start,
    threadConfigFor: () => ({}),
    getSessionTools: () => null,
    checkWorkingDirectoryImpl: () => null,
    settleRetryDelaysMs: [],
    platform: 'linux',
    getSandboxState: () => ({ available: true }),
  });
  const lines = [];
  const run = (threadId = THREAD) => runCodexBillingResume({ threadId, conversationId: 'conv-1', runner, api, dbg: (...parts) => lines.push(parts.join(' ')) });
  const resumes = () => fake.calls.filter((call) => call.method === 'thread/resume' && !call.notification).map((call) => call.params.threadId);
  const count = (method) => fake.calls.filter((call) => call.method === method && !call.notification).length;
  return { fake, runner, api, run, lines, resumes, count };
}

test('no switch waits (no thread in the launch): nothing is resumed, nothing is posted, the worker serves', async () => {
  const s = setup();
  assert.equal(await s.run(''), true);
  assert.equal(await s.run('   '), true);
  assert.equal(s.fake.calls.length, 0);
  assert.equal(s.api.posts(OPENAI_CODEX_ROUTES.nativeSession).length, 0);
});

test('the thread resumes: thread/resume with the launch\'s id, the relay hears "ok", the worker serves', async () => {
  const s = setup();
  assert.equal(await s.run(), true);
  assert.deepEqual(s.resumes(), [THREAD]);
  assert.equal(s.count('thread/start'), 0);
  assert.equal(s.count('turn/start'), 0);
  assert.deepEqual(s.api.posts(OPENAI_CODEX_ROUTES.nativeSession), [{ conversationId: 'conv-1', nativeSessionId: THREAD, billingResume: CODEX_BILLING_RESUME_OK }]);
});

test('Codex refuses the resume: the relay hears "failed" with a short code, never Codex\'s text; the worker does not serve', async () => {
  const s = setup({ handlers: { 'thread/resume': () => { throw new Error(`cannot read ${SECRET_PATH}: invented line of the thread`); } } });
  assert.equal(await s.run(), false);
  assert.deepEqual(s.resumes(), [THREAD]);
  assert.equal(s.count('thread/start'), 0, 'never a new thread in its place');
  const posts = s.api.posts(OPENAI_CODEX_ROUTES.nativeSession);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].billingResume, CODEX_BILLING_RESUME_FAILED);
  assert.match(posts[0].code, /^[A-Za-z0-9._-]{1,64}$/);
  const said = JSON.stringify({ posts, lines: s.lines });
  assert.equal(said.includes(SECRET_PATH), false);
  assert.equal(said.includes('invented line'), false);
});

test('Codex resumes another thread: "failed" with other-thread; the worker does not serve', async () => {
  const s = setup({ handlers: { 'thread/resume': () => ({ thread: { id: 'thr-another' } }) } });
  assert.equal(await s.run(), false);
  assert.deepEqual(s.api.posts(OPENAI_CODEX_ROUTES.nativeSession), [{ conversationId: 'conv-1', nativeSessionId: THREAD, billingResume: CODEX_BILLING_RESUME_FAILED, code: 'other-thread' }]);
});

test('the relay does not take the word (no switch waits any more, or the post fails): the worker does not serve', async () => {
  const posted = [];
  const api = async (method, route, body) => { posted.push({ method, route, body }); throw Object.assign(new Error('409 No billing switch waits for this thread'), { code: 'HTTP_409' }); };
  api.posts = () => posted.map((entry) => entry.body);
  const s = setup({ api });
  assert.equal(await s.run(), false);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].method, 'POST');
  assert.equal(posted[0].route, OPENAI_CODEX_ROUTES.nativeSession);
});

test('a runner with a stand-in resume: a thrown code that is not a plain word becomes "resume"', async () => {
  const api = recordingApi();
  const runner = { resumeThread: async () => { throw Object.assign(new Error('x'), { code: `bad code ${SECRET_PATH}` }); } };
  assert.equal(await runCodexBillingResume({ threadId: THREAD, conversationId: 'conv-1', runner, api }), false);
  assert.deepEqual(api.posts(OPENAI_CODEX_ROUTES.nativeSession), [{ conversationId: 'conv-1', nativeSessionId: THREAD, billingResume: 'failed', code: 'resume' }]);
});

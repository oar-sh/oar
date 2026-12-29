// The worker's part of a billing switch (server/services/codex-billing-switch-service.mjs).
//
// A worker launched for a switch gets the chat's thread id in its launch
// environment (OPENAI_CODEX_WORKER_ENV.billingResume). Before it takes any
// work it has this mode's Codex resume that thread, and tells the relay how
// that went on the thread-id route. The relay waits for that word: a failure
// puts the chat back on its old billing and stops this worker.
//
// The report carries the thread id and, for a failure, a short code. Never
// Codex's error text: it may quote a path or a line of the thread.
import { OPENAI_CODEX_ROUTES } from './codex-turn-runner.mjs';

export const CODEX_BILLING_RESUME_FAILED = 'failed';
export const CODEX_BILLING_RESUME_OK = 'ok';

function failureCode(error) {
  const code = String(error?.code ?? '').trim();
  return /^[A-Za-z0-9._-]{1,64}$/.test(code) ? code : 'resume';
}

/**
 * Resumes `threadId` and reports the result. True when the thread is resumed
 * and the relay has the word; false otherwise (the worker must not serve).
 *
 * @param {object} deps
 * @param {string} deps.threadId the thread the launch named
 * @param {string} deps.conversationId
 * @param {{resumeThread: (threadId: string) => Promise<string>}} deps.runner
 * @param {(method: string, route: string, body: object) => Promise<any>} deps.api
 */
export async function runCodexBillingResume({ threadId, conversationId, runner, api, dbg = () => {} } = {}) {
  const wanted = String(threadId || '').trim();
  if (!wanted) return true;
  let code = '';
  try {
    const resumed = await runner.resumeThread(wanted);
    if (resumed !== wanted) code = 'other-thread';
  } catch (error) {
    code = failureCode(error);
  }
  dbg('billing resume', code ? `failed: ${code}` : 'ok');
  try {
    await api('POST', OPENAI_CODEX_ROUTES.nativeSession, {
      conversationId,
      nativeSessionId: wanted,
      billingResume: code ? CODEX_BILLING_RESUME_FAILED : CODEX_BILLING_RESUME_OK,
      ...(code ? { code } : {}),
    });
  } catch (error) {
    dbg('billing resume report failed', failureCode(error));
    return false;
  }
  return !code;
}

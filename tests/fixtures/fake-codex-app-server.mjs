// A stand-in for `codex app-server`, for the Codex worker's tests. No
// binary, no network.
//
// In process (the turn runner's tests):
//   const fake = createFakeCodexAppServer({ handlers });
//   createCodexTurnRunner({ startAppServer: fake.start, ... })
//   fake.calls            -> [{ method, params }] every request the worker made
//   fake.notify(m, p)     -> a notification to the worker
//   fake.ask(m, p)        -> a server request; resolves to the worker's answer
//   fake.exit(info)       -> the process ends (pending requests reject)
//   fake.completeTurn({ text, status, error }) -> deltas, the message item and turn/completed
// `handlers[method](params, fake)` answers a request (a thrown error is an
// RPC error); the defaults answer thread/start, thread/resume, turn/start,
// turn/steer, turn/interrupt and thread/compact/start.
//
// Over stdio (the client's spawn tests): `node fake-codex-app-server.mjs`
// answers initialize with FAKE_CODEX_USER_AGENT, then per FAKE_CODEX_SCENARIO:
//   basic        thread/start, turn/start (a short answer), echo of the rest
//   ask          after `initialized`, one server request; its answer is
//                notified back as `fake/answer`
//   exit-on-turn turn/start: exit 3 without an answer
//   stderr       writes FAKE_CODEX_STDERR to stderr, then as basic
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const FAKE_CODEX_USER_AGENT = 'oar/0.174.0 (Debian 12.0.0; x86_64) unknown (oar; 1)';

export class FakeRpcError extends Error {
  constructor(message, code = -32600) {
    super(message);
    this.code = code;
  }
}

export function createFakeCodexAppServer({ handlers = {}, threadId = 'thr_fake_1', model = 'gpt-fake' } = {}) {
  const calls = [];
  const starts = [];
  let current = null;
  let turnSeq = 0;
  let threadSeq = 0;

  const defaults = {
    'thread/start': () => {
      threadSeq += 1;
      return { thread: { id: threadSeq === 1 ? threadId : `${threadId}_${threadSeq}` }, model };
    },
    'thread/resume': (params) => ({ thread: { id: params.threadId }, model }),
    'turn/start': () => {
      turnSeq += 1;
      return { turn: { id: `turn_${turnSeq}`, status: 'inProgress', items: [] } };
    },
    'turn/steer': (params) => ({ turnId: params.expectedTurnId }),
    'turn/interrupt': (params) => {
      queueMicrotask(() => fake.notify('turn/completed', { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted', items: [] } }));
      return {};
    },
    'thread/compact/start': (params) => {
      turnSeq += 1;
      const id = `turn_${turnSeq}`;
      setTimeout(() => {
        fake.notify('turn/started', { threadId: params.threadId, turn: { id, status: 'inProgress', items: [] } });
        fake.notify('item/completed', { threadId: params.threadId, turnId: id, item: { type: 'contextCompaction', id: 'cc_1' } });
        fake.notify('turn/completed', { threadId: params.threadId, turn: { id, status: 'completed', items: [] } });
      }, 0);
      return {};
    },
  };

  const fake = {
    calls,
    starts,
    get handle() { return current; },
    get lastTurnId() { return `turn_${turnSeq}`; },
    get threadId() { return threadId; },
    async start({ onNotification, onRequest, onExit, signal } = {}) {
      if (handlers.start) await handlers.start({ signal }, fake);
      let exitInfo = null;
      const pending = new Set();
      const handle = {
        onNotification, onRequest, onExit,
        get exited() { return Boolean(exitInfo); },
        get exitInfo() { return exitInfo; },
        killed: 0,
        closed: 0,
        async request(method, params = {}) {
          if (exitInfo) throw Object.assign(new Error('Codex stopped'), { closed: true });
          calls.push({ method, params, start: starts.length });
          const handler = handlers[method] || defaults[method];
          if (!handler) throw new FakeRpcError(`unknown method ${method}`, -32601);
          return new Promise((resolve, reject) => {
            const entry = { reject };
            pending.add(entry);
            Promise.resolve().then(() => handler(params, fake)).then((value) => {
              pending.delete(entry);
              if (exitInfo) reject(Object.assign(new Error('Codex stopped'), { closed: true }));
              else resolve(value);
            }, (error) => { pending.delete(entry); reject(error); });
          });
        },
        notify(method, params) { calls.push({ method, params, notification: true }); return true; },
        async kill() { handle.killed += 1; fake.exit({ code: null, signal: 'SIGTERM' }); return exitInfo; },
        async close() { handle.closed += 1; fake.exit({ code: 0, signal: null }); return exitInfo; },
        _exit(info) {
          if (exitInfo) return;
          exitInfo = info;
          for (const entry of pending) entry.reject(Object.assign(new Error('Codex stopped'), { closed: true }));
          pending.clear();
          try { onExit?.(info); } catch {}
        },
      };
      current = handle;
      starts.push(handle);
      return handle;
    },
    notify(method, params = {}) {
      current?.onNotification?.(method, params);
    },
    ask(method, params = {}) {
      return Promise.resolve(current?.onRequest?.(method, params));
    },
    exit(info = { code: 1, signal: null }) {
      current?._exit(info);
    },
    /** The frames of an answer of the running turn, ending with turn/completed. */
    completeTurn({ text = 'done', status = 'completed', error = null, turnId = `turn_${turnSeq}`, thread = threadId, usage = null } = {}) {
      const itemId = `msg_${turnId}`;
      fake.notify('item/started', { threadId: thread, turnId, item: { type: 'agentMessage', id: itemId, text: '' } });
      if (text) fake.notify('item/agentMessage/delta', { threadId: thread, turnId, itemId, delta: text });
      fake.notify('item/completed', { threadId: thread, turnId, item: { type: 'agentMessage', id: itemId, text } });
      if (usage) fake.notify('thread/tokenUsage/updated', { threadId: thread, turnId, tokenUsage: usage });
      fake.notify('turn/completed', { threadId: thread, turn: { id: turnId, status, items: [], error } });
    },
  };
  return fake;
}

// ---------------------------------------------------------------- stdio --

// The `account` scenario (codex-account.mjs's tests): Codex's file store in
// CODEX_HOME, with made-up tokens only.
//   account/read                 auth.json there → a ChatGPT account, else none
//     {refreshToken:true}        per FAKE_CODEX_REFRESH: ok (rewrites the file) | revoked | network | tls-expired | cert-expired | gone
//                                | rotate: ChatGPT's rotation. The refresh token this Codex read at its
//                                start is spent once (FAKE_CODEX_TOKEN_LEDGER, shared by every fake);
//                                a spent one is refused as refresh_token_reused, a fresh one writes a
//                                new auth.json (temp file + rename) with the next token
//   account/login/start          device code or browser link; FAKE_CODEX_LOGIN success (default):
//                                auth.json written 0644 and account/login/completed after
//                                FAKE_CODEX_LOGIN_DELAY_MS (default 30); fail: completed with an error;
//                                wait: nothing until cancelled
//   account/login/cancel, account/logout (deletes auth.json), account/rateLimits/read
// FAKE_CODEX_CALL_LOG: every request's method and params appended as a JSON line.
// FAKE_CODEX_LEAK=1: stderr lines with a JWT, a refresh token and the user code.
export const FAKE_CODEX_JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJmYWtlLXVzZXIifQ.ZmFrZS1zaWduYXR1cmUtZm9yLXRlc3Rz';
// Dotted, so no part is long enough for the generic token rule: only the rt_ rule finds it.
export const FAKE_CODEX_REFRESH_TOKEN = 'rt_FAKErefresh0tokenA.forTests0only0B.QWxsRmFrZQ';
export const FAKE_CODEX_USER_CODE = 'FAKE-1234';
export const FAKE_CODEX_EARLY_USER_CODE = 'FAKE-C0DE9';
export const FAKE_CODEX_VERIFICATION_URL = 'https://auth.openai.com/codex/device';

function fakeAuthJson(refreshToken = FAKE_CODEX_REFRESH_TOKEN) {
  return JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: FAKE_CODEX_JWT, access_token: FAKE_CODEX_JWT, refresh_token: refreshToken, account_id: 'acct-fake' }, last_refresh: new Date().toISOString() });
}

/** auth.json as Codex writes it: a temp file, then one rename over the old one. */
function writeAuthFile(file, text, mode) {
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, text, { mode });
  fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

/** The refresh token in a fake auth.json, or ''. */
export function fakeRefreshTokenOf(file) {
  try { return String(JSON.parse(fs.readFileSync(file, 'utf8'))?.tokens?.refresh_token || ''); } catch { return ''; }
}

// FAKE_CODEX_REFRESH=rotate: one use per refresh token, across processes.
function rotateRefresh(message, send, state, authFile) {
  const ledger = process.env.FAKE_CODEX_TOKEN_LEDGER || '';
  let spent = [];
  try { spent = JSON.parse(fs.readFileSync(ledger, 'utf8')); } catch {}
  if (!state.token || spent.includes(state.token)) {
    send({ id: message.id, error: { code: -32603, message: 'failed to refresh token: refresh_token_reused: Your refresh token has already been used to generate a new access token.' } });
    return;
  }
  spent.push(state.token);
  fs.writeFileSync(ledger, JSON.stringify(spent));
  const next = `rt_rotated${spent.length}x${process.pid}.forTests0only0B.QWxsRmFrZQ`;
  writeAuthFile(authFile, fakeAuthJson(next), 0o600);
  state.token = next;
  send({ id: message.id, result: { account: { type: 'chatgpt', email: 'user@example.com', planType: 'plus' }, requiresOpenaiAuth: false } });
}

function accountMethod(message, send, state) {
  const home = process.env.CODEX_HOME || '';
  const authFile = `${home}/auth.json`;
  const leak = process.env.FAKE_CODEX_LEAK === '1';
  const has = () => { try { return fs.statSync(authFile).isFile(); } catch { return false; } };
  const account = () => ({ account: has() ? { type: 'chatgpt', email: 'user@example.com', planType: 'plus' } : null, requiresOpenaiAuth: !has() });
  switch (message.method) {
    case 'account/read': {
      if (message.params?.refreshToken === true && has()) {
        const mode = process.env.FAKE_CODEX_REFRESH || 'ok';
        if (mode === 'rotate') { rotateRefresh(message, send, state, authFile); return true; }
        if (leak) process.stderr.write(`refresh: POST https://auth.openai.com/oauth/token refresh_token=${FAKE_CODEX_REFRESH_TOKEN}\n`);
        if (mode === 'revoked') { send({ id: message.id, error: { code: -32603, message: 'failed to refresh token: refresh token was revoked (401 Unauthorized)' } }); return true; }
        if (mode === 'network') { send({ id: message.id, error: { code: -32603, message: 'failed to refresh token: error sending request: connection refused' } }); return true; }
        if (mode === 'tls-expired') { send({ id: message.id, error: { code: -32603, message: 'failed to refresh token: error sending request: invalid peer certificate: Expired' } }); return true; }
        if (mode === 'cert-expired') { send({ id: message.id, error: { code: -32603, message: 'failed to refresh token: certificate has expired' } }); return true; }
        if (mode === 'gone') { send({ id: message.id, result: { account: null, requiresOpenaiAuth: true } }); return true; }
        writeAuthFile(authFile, fakeAuthJson(), 0o600);
      }
      send({ id: message.id, result: account() });
      return true;
    }
    case 'account/login/start': {
      const loginId = `login-${++state.logins}`;
      state.pending = loginId;
      if (message.params?.type === 'chatgptDeviceCode') {
        // FAKE_CODEX_LEAK_EARLY=1: the code reaches stderr before the answer.
        if (process.env.FAKE_CODEX_LEAK_EARLY === '1') process.stderr.write(`device code ${FAKE_CODEX_EARLY_USER_CODE} at ${FAKE_CODEX_VERIFICATION_URL}\n`);
        send({ id: message.id, result: { type: 'chatgptDeviceCode', loginId, userCode: process.env.FAKE_CODEX_LEAK_EARLY === '1' ? FAKE_CODEX_EARLY_USER_CODE : FAKE_CODEX_USER_CODE, verificationUrl: FAKE_CODEX_VERIFICATION_URL } });
      } else if (message.params?.type === 'chatgpt') {
        send({ id: message.id, result: { type: 'chatgpt', loginId, authUrl: 'https://auth.openai.com/oauth/authorize?client_id=fake&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback' } });
      } else {
        send({ id: message.id, error: { code: -32600, message: `login type ${message.params?.type} refused by the fake` } });
        return true;
      }
      if (leak) process.stderr.write(`device code ${FAKE_CODEX_USER_CODE} at ${FAKE_CODEX_VERIFICATION_URL}; id_token ${FAKE_CODEX_JWT}\n`);
      const outcome = process.env.FAKE_CODEX_LOGIN || 'success';
      if (outcome === 'wait') return true;
      setTimeout(() => {
        if (state.pending !== loginId) return;
        state.pending = null;
        if (outcome === 'fail') {
          send({ method: 'account/login/completed', params: { loginId, success: false, error: `device code expired (${FAKE_CODEX_JWT})` } });
          return;
        }
        writeAuthFile(authFile, fakeAuthJson(), 0o644);
        state.token = FAKE_CODEX_REFRESH_TOKEN;
        fs.chmodSync(authFile, 0o644);
        send({ method: 'account/login/completed', params: { loginId, success: true, error: null } });
        send({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'plus' } });
      }, Number(process.env.FAKE_CODEX_LOGIN_DELAY_MS || 30));
      return true;
    }
    case 'account/login/cancel': {
      const found = state.pending && state.pending === message.params?.loginId;
      if (found) state.pending = null;
      send({ id: message.id, result: { status: found ? 'canceled' : 'notFound' } });
      return true;
    }
    case 'account/logout':
      try { fs.rmSync(authFile, { force: true }); } catch {}
      send({ id: message.id, result: {} });
      send({ method: 'account/updated', params: { authMode: null, planType: null } });
      return true;
    case 'account/rateLimits/read':
      send({ id: message.id, result: { rateLimits: { limitId: 'codex', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: null, planType: 'plus', credits: null, rateLimitReachedType: null }, rateLimitsByLimitId: null } });
      return true;
    // Two pages, a hidden model left out by the client.
    case 'model/list':
      if (!message.params?.cursor) {
        send({ id: message.id, result: { data: [
          { id: 'fake-plan-model', model: 'fake-plan-model', displayName: 'Fake Plan', hidden: false, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'medium', description: '' }] },
          { id: 'fake-hidden', model: 'fake-hidden', displayName: 'Hidden', hidden: true, isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [] },
        ], nextCursor: 'page-2' } });
      } else {
        send({ id: message.id, result: { data: [
          { id: 'fake-plan-mini', model: 'fake-plan-mini', displayName: 'Fake Mini', hidden: false, isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }] },
        ], nextCursor: null } });
      }
      return true;
    default:
      return false;
  }
}

function runStdio() {
  const scenario = process.env.FAKE_CODEX_SCENARIO || 'basic';
  const userAgent = process.env.FAKE_CODEX_USER_AGENT || FAKE_CODEX_USER_AGENT;
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  if (scenario === 'stderr') process.stderr.write(String(process.env.FAKE_CODEX_STDERR || ''));
  let buffer = '';
  let asked = false;
  // The refresh token this Codex read at its start (FAKE_CODEX_REFRESH=rotate).
  const accountState = { logins: 0, pending: null, token: fakeRefreshTokenOf(`${process.env.CODEX_HOME || ''}/auth.json`) };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.method && message.id === undefined) {
        if (message.method === 'initialized' && scenario === 'ask' && !asked) {
          asked = true;
          send({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'i', command: 'touch x' } });
        }
        continue;
      }
      if (message.method === undefined) {
        // An answer to our request.
        send({ method: 'fake/answer', params: { id: message.id, result: message.result ?? null, error: message.error ?? null } });
        continue;
      }
      if (process.env.FAKE_CODEX_CALL_LOG) fs.appendFileSync(process.env.FAKE_CODEX_CALL_LOG, `${JSON.stringify({ method: message.method, params: message.params ?? null })}\n`);
      if (scenario === 'account' && accountMethod(message, send, accountState)) continue;
      switch (message.method) {
        case 'initialize':
          send({ id: message.id, result: { userAgent, codexHome: process.env.CODEX_HOME || '', platformFamily: 'unix', platformOs: 'linux' } });
          break;
        case 'thread/start':
          send({ id: message.id, result: { thread: { id: 'thr_stdio' }, model: 'gpt-fake' } });
          break;
        case 'turn/start':
          if (scenario === 'exit-on-turn') process.exit(3);
          send({ method: 'turn/started', params: { threadId: 'thr_stdio', turn: { id: 'turn_1', status: 'inProgress' } } });
          send({ id: message.id, result: { turn: { id: 'turn_1', status: 'inProgress' } } });
          send({ method: 'turn/completed', params: { threadId: 'thr_stdio', turn: { id: 'turn_1', status: 'completed' } } });
          break;
        case 'fake/env':
          send({ id: message.id, result: { env: process.env } });
          break;
        default:
          send({ id: message.id, error: { code: -32601, message: `unknown method ${message.method}` } });
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) runStdio();

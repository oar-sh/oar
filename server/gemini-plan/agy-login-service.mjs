// Signing agy in from the relay's Settings (phone included), one login per
// relay at a time.
//
// `agy acp --login --disable-telemetry` prints a Google sign-in link and then
// reads the code (or the whole page address the browser landed on) from
// stdin; no TTY is needed. The PKCE state lives in that process, so the same
// process must live from link to code: it is never restarted silently, and
// after an error the only way on is a new link (a new process, the old one
// killed first).
//
//   idle -> starting -> awaiting_code -> exchanging -> success
//              |              |              |
//              +------------- error (no link, exit, rejected code, timeout)
//
// The pasted code is written to stdin once. It is never logged, and it is
// scrubbed out of every captured line together with Google's code and token
// shapes and every link. Success needs agy to exit 0 and a fresh status probe
// to answer signed_in.
import { spawn } from 'node:child_process';

import {
  killTree,
  stripTerminalEscapes,
} from '../services/cli-process-runner.mjs';
import { GEMINI_PLAN_LOGIN_STATES } from '../../shared/gemini-plan.mjs';
import { scrubAgyText } from './agy-scrub.mjs';
import { assertAgyArgs } from './agy-args.mjs';

export const AGY_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
export const AGY_LOGIN_LINK_TIMEOUT_MS = 60 * 1000;
const KILL_ESCALATION_MS = 2_000;
const MAX_CODE_LENGTH = 4_096;
const MAX_OUTPUT_CHARS = 16_000;
const ERROR_TAIL_CHARS = 600;

// Only a Google accounts link is ever offered as the sign-in target.
export const AGY_LOGIN_URL_PATTERN = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/;

export const AGY_LOGIN_STATES = Object.freeze({
  IDLE: 'idle',
  STARTING: 'starting',
  AWAITING_CODE: 'awaiting_code',
  EXCHANGING: 'exchanging',
  SUCCESS: 'success',
  ERROR: 'error',
});

const ACTIVE = new Set([AGY_LOGIN_STATES.STARTING, AGY_LOGIN_STATES.AWAITING_CODE, AGY_LOGIN_STATES.EXCHANGING]);

/**
 * What the owner pasted, as the line to send: a bare code, or the `code`
 * parameter of a pasted page address.
 * @returns {{ ok: true, code: string } | { ok: false, error: string, message: string }}
 */
export function parseAgyLoginInput(input) {
  const text = String(input == null ? '' : input).trim();
  if (!text) return { ok: false, error: 'empty', message: 'paste the code or the whole address of the page you landed on' };
  if (text.length > MAX_CODE_LENGTH) return { ok: false, error: 'too_long', message: 'that is too long to be a sign-in code' };
  if (/^https?:\/\//i.test(text) || /^[a-z0-9.-]+\.[a-z]{2,}\/\S*\?/i.test(text)) {
    let url;
    try {
      url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
      return { ok: false, error: 'bad_url', message: 'that address could not be read; copy the code shown on the page instead' };
    }
    const code = String(url.searchParams.get('code') || '').trim();
    if (!code) {
      return {
        ok: false,
        error: 'no_code',
        message: 'this address has no code; copy the code shown on the page, or the full address including ?code=…',
      };
    }
    return checkCode(code);
  }
  return checkCode(text);
}

function checkCode(code) {
  if (/\s/.test(code)) return { ok: false, error: 'bad_code', message: 'a sign-in code has no spaces or line breaks' };
  return { ok: true, code };
}

/**
 * @param {object} deps
 * @param {() => object} deps.resolveLaunch resolveAgyLaunch({ mode: 'login' }) with the relay's settings
 * @param {() => Promise<{ state: string }>} deps.probeStatus a fresh status probe (cache bypassed)
 * @param {() => void} [deps.onStatusChange] told after a sign-in ended (the status cache drops)
 * @param {typeof spawn} [deps.spawnImpl]
 * @param {(child: object, signal: string) => void} [deps.killChild]
 * @param {() => number} [deps.now]
 * @param {boolean} [deps.cliSpawnDisabled]
 */
export function createAgyLoginService(deps = {}) {
  const spawnImpl = deps.spawnImpl || spawn;
  const killChild = deps.killChild || ((child, signal) => killTree(child, signal));
  const now = deps.now || Date.now;
  const setTimer = deps.setTimeoutImpl || setTimeout;
  const clearTimer = deps.clearTimeoutImpl || clearTimeout;
  const linkTimeoutMs = deps.linkTimeoutMs ?? AGY_LOGIN_LINK_TIMEOUT_MS;
  const loginTimeoutMs = deps.loginTimeoutMs ?? AGY_LOGIN_TIMEOUT_MS;

  let state = AGY_LOGIN_STATES.IDLE;
  let session = null;
  let outcome = null;

  function snapshot() {
    return {
      state,
      url: state === AGY_LOGIN_STATES.AWAITING_CODE ? session?.url || null : null,
      startedAt: session?.startedAt ?? outcome?.startedAt ?? null,
      expiresAt: session ? session.startedAt + loginTimeoutMs : null,
      error: state === AGY_LOGIN_STATES.ERROR ? outcome?.error || null : null,
      code: state === AGY_LOGIN_STATES.ERROR ? outcome?.code || null : null,
    };
  }

  function stopChild(child) {
    if (!child || child.exitCode !== null && child.exitCode !== undefined) return;
    try { killChild(child, 'SIGTERM'); } catch {}
    const escalate = setTimer(() => {
      if (child.exitCode === null || child.exitCode === undefined) {
        try { killChild(child, 'SIGKILL'); } catch {}
      }
    }, KILL_ESCALATION_MS);
    escalate?.unref?.();
  }

  function clearTimers(current) {
    for (const timer of [current?.linkTimer, current?.loginTimer]) if (timer) clearTimer(timer);
  }

  function release(current, nextState, detail = null) {
    if (session !== current) return;
    clearTimers(current);
    session = null;
    state = nextState;
    outcome = detail ? { ...detail, startedAt: current.startedAt } : { startedAt: current.startedAt };
    stopChild(current.child);
  }

  function failWith(current, message, code = null) {
    const tail = scrubAgyText(stripTerminalEscapes(current.output), current.submittedCode, { links: 'remove' }).trim().slice(-ERROR_TAIL_CHARS);
    current.submittedCode = '';
    release(current, AGY_LOGIN_STATES.ERROR, { error: tail ? `${message}\n${tail}` : message, code });
    deps.onStatusChange?.();
  }

  async function finishExchange(current) {
    current.submittedCode = '';
    deps.onStatusChange?.();
    let status;
    try {
      status = await deps.probeStatus();
    } catch {
      status = { state: GEMINI_PLAN_LOGIN_STATES.unknown };
    }
    if (session !== current) return;
    if (status?.state === GEMINI_PLAN_LOGIN_STATES.signedIn) {
      release(current, AGY_LOGIN_STATES.SUCCESS);
    } else {
      release(current, AGY_LOGIN_STATES.ERROR, {
        error: `agy finished, but the status check says ${status?.state || 'unknown'}; get a new link and try again`,
      });
    }
  }

  function onOutput(current, chunk) {
    if (session !== current) return;
    current.output = `${current.output}${chunk.toString('utf8')}`.slice(-MAX_OUTPUT_CHARS);
    if (state !== AGY_LOGIN_STATES.STARTING) return;
    const match = stripTerminalEscapes(current.output).match(AGY_LOGIN_URL_PATTERN);
    if (!match) return;
    current.url = match[0];
    if (current.linkTimer) clearTimer(current.linkTimer);
    current.linkTimer = null;
    state = AGY_LOGIN_STATES.AWAITING_CODE;
  }

  function onExit(current, code) {
    if (session !== current) return;
    if (state === AGY_LOGIN_STATES.EXCHANGING && code === 0) {
      finishExchange(current);
      return;
    }
    if (state === AGY_LOGIN_STATES.EXCHANGING) {
      failWith(current, 'Google did not accept that code; get a new link and try again');
      return;
    }
    failWith(current, 'agy ended before the sign-in finished; get a new link and try again');
  }

  /**
   * Starts a sign-in, or answers the running one (the same link while it
   * waits for the code: reopening Settings never restarts it).
   */
  function start() {
    if (ACTIVE.has(state) && session) return { ok: true, ...snapshot() };
    if (deps.cliSpawnDisabled) {
      state = AGY_LOGIN_STATES.ERROR;
      outcome = { error: 'the relay runs with CLI spawns off' };
      return { ok: false, ...snapshot() };
    }
    const launch = deps.resolveLaunch();
    if (!launch?.ok) {
      state = AGY_LOGIN_STATES.ERROR;
      outcome = { error: launch?.message || 'agy is not ready', code: launch?.code || null };
      return { ok: false, ...snapshot() };
    }
    const current = { child: null, url: null, output: '', submittedCode: '', startedAt: now(), linkTimer: null, loginTimer: null };
    session = current;
    state = AGY_LOGIN_STATES.STARTING;
    outcome = null;
    let child;
    try {
      assertAgyArgs(launch.args);
      child = spawnImpl(launch.command, launch.args, {
        env: launch.env,
        cwd: launch.privateHome,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      failWith(current, `agy could not be started (${error?.code || error?.message || error})`);
      return { ok: false, ...snapshot() };
    }
    current.child = child;
    child.stdout?.on('data', (chunk) => onOutput(current, chunk));
    child.stderr?.on('data', (chunk) => onOutput(current, chunk));
    child.stdin?.on?.('error', () => {});
    child.on('error', (error) => failWith(current, `agy could not be started (${error?.code || error?.message || error})`));
    child.on('exit', (code) => onExit(current, code));
    current.linkTimer = setTimer(() => {
      if (session === current && state === AGY_LOGIN_STATES.STARTING) failWith(current, 'agy printed no sign-in link');
    }, linkTimeoutMs);
    current.linkTimer?.unref?.();
    current.loginTimer = setTimer(() => {
      if (session === current) failWith(current, 'the sign-in timed out after 10 minutes; get a new link to try again', 'timeout');
    }, loginTimeoutMs);
    current.loginTimer?.unref?.();
    return { ok: true, ...snapshot() };
  }

  /**
   * Sends the pasted code (or the code of a pasted address) once.
   * @returns {{ ok: true, state: string } | { ok: false, status: number, error: string, message: string }}
   */
  function submitCode(input) {
    if (state === AGY_LOGIN_STATES.EXCHANGING || state === AGY_LOGIN_STATES.SUCCESS) {
      return { ok: false, status: 409, error: 'already_sent', message: 'the code was already sent' };
    }
    if (state !== AGY_LOGIN_STATES.AWAITING_CODE || !session) {
      return { ok: false, status: 409, error: 'no_login', message: 'no sign-in is waiting for a code; get a new link' };
    }
    const parsed = parseAgyLoginInput(input);
    if (!parsed.ok) return { ok: false, status: 400, error: parsed.error, message: parsed.message };
    const current = session;
    current.submittedCode = parsed.code;
    state = AGY_LOGIN_STATES.EXCHANGING;
    try {
      current.child.stdin.write(`${parsed.code}\n`);
    } catch {
      failWith(current, 'the code could not be handed to agy; get a new link and try again');
      return { ok: false, status: 500, error: 'write_failed', message: 'the code could not be handed to agy' };
    }
    return { ok: true, state };
  }

  /** Ends a running sign-in (kills its process tree) and clears the outcome. */
  function cancel() {
    const current = session;
    if (current) {
      clearTimers(current);
      session = null;
      stopChild(current.child);
    }
    state = AGY_LOGIN_STATES.IDLE;
    outcome = null;
    return { ok: true, ...snapshot() };
  }

  return {
    start,
    submitCode,
    cancel,
    snapshot,
    isActive: () => ACTIVE.has(state),
    dispose: cancel,
  };
}

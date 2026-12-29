/**
 * The billing switch of a chat on the Codex worker: between `codex-plan`
 * (the ChatGPT plan) and `openai-codex` (the saved OpenAI API key), between
 * turns.
 *
 * Its own service beside the Claude one (claude-billing-switch-service.mjs),
 * not a part of it: a Claude switch is one database transaction and the
 * worker is swapped later, at the next delivery. A Codex switch moves a file
 * (the thread's rollout, from the one mode's Codex home to the other's) and
 * is only done once the worker of the other mode has resumed the thread from
 * it, so it runs to its end before the route answers, and puts everything
 * back when a step fails.
 *
 * The steps of `switchBilling`, and what a failure at each leaves:
 * 1. The checks (`checkSwitch`). A refusal changes nothing.
 * 2. The rollout is copied into the target home (codex-rollout-copy.mjs).
 *    The source file is never touched, here or later. A failure: nothing
 *    changed.
 * 3. The chat's idle worker is stopped. A failure: the copy is removed; the
 *    worker serves on.
 * 4. One transaction: the chat's provider, when and by whom, and the
 *    provider stamp of its queued and parked rows.
 * 5. The worker of the other mode is launched, with the thread to resume in
 *    its launch environment (`resumeCheckFor`). Before it takes any work it
 *    resumes that thread with `thread/resume` and nothing else, and reports
 *    the result (`settleResumeCheck`). A failure (the launch, the resume, no word in
 *    time): that worker is stopped, one transaction puts the provider, its
 *    stamp and the rows' stamps back, and the copy is removed. The chat is on
 *    its old billing with its old rollout; its next message starts the old
 *    mode's worker.
 * 6. The transcript note and the `conversation_billing` event.
 *
 * While a switch runs, `isSwitching(conversationId)` is true: the send route
 * takes no message for the chat, so no row is queued under either stamp.
 *
 * Nothing of a key, a token or a rollout goes into a result, a log line or
 * an event: the texts here are fixed, and a step's error is kept as a code.
 */

import { randomUUID } from 'crypto';

import { CODEX_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID } from '../../shared/openai-codex.mjs';
import { CLAUDE_BILLING_NOTE_KIND } from './claude-billing-switch-service.mjs';
import { workerReleaseHold } from './worker-replacement.mjs';

export const CODEX_BILLING_PROVIDERS = Object.freeze([CODEX_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID]);
export const CODEX_BILLING_LABELS = Object.freeze({
  [CODEX_PLAN_PROVIDER_ID]: 'ChatGPT plan',
  [OPENAI_CODEX_PROVIDER_ID]: 'API key',
});
export const CODEX_BILLING_NOTE_KIND = CLAUDE_BILLING_NOTE_KIND;
// How long the worker of the other mode has to resume the thread and say so.
export const CODEX_BILLING_RESUME_TIMEOUT_MS = 120_000;

export const CODEX_BILLING_CODES = Object.freeze({
  invalid: 'CODEX_BILLING_INVALID',
  notCodex: 'CODEX_BILLING_NOT_CODEX',
  ownerOnly: 'CODEX_BILLING_OWNER_ONLY',
  archived: 'CODEX_BILLING_ARCHIVED',
  turnRunning: 'CODEX_BILLING_TURN_RUNNING',
  backgroundRunning: 'CODEX_BILLING_BACKGROUND_RUNNING',
  switching: 'CODEX_BILLING_SWITCHING',
  planNotReady: 'CODEX_BILLING_PLAN_NOT_READY',
  keyNotReady: 'CODEX_BILLING_KEY_NOT_READY',
  capReached: 'CODEX_BILLING_CAP_REACHED',
  modelUnavailable: 'CODEX_BILLING_MODEL_UNAVAILABLE',
  copyFailed: 'CODEX_BILLING_COPY_FAILED',
  stopFailed: 'CODEX_BILLING_STOP_FAILED',
  resumeFailed: 'CODEX_BILLING_RESUME_FAILED',
});

export function normalizeCodexBilling(value) {
  const billing = String(value || '').trim().toLowerCase();
  return CODEX_BILLING_PROVIDERS.includes(billing) ? billing : '';
}

export function otherCodexBilling(value) {
  const billing = normalizeCodexBilling(value);
  if (!billing) return '';
  return billing === CODEX_PLAN_PROVIDER_ID ? OPENAI_CODEX_PROVIDER_ID : CODEX_PLAN_PROVIDER_ID;
}

/** The transcript note of a switch. */
export function buildCodexBillingNoteText({ to } = {}) {
  if (normalizeCodexBilling(to) === OPENAI_CODEX_PROVIDER_ID) {
    return '💳 Billing: this chat runs on the OpenAI API key from the next turn. '
      + 'Its turns are billed to the key and count against the monthly cap.';
  }
  return '💳 Billing: this chat runs on the ChatGPT plan from the next turn. Its turns use the plan\'s limits and cost nothing extra.';
}

function refusal(status, code, error, extra = {}) {
  return { ok: false, status, code, error, ...extra };
}

// What the worker may say of a failed resume: a short code, nothing else.
function safeCode(value) {
  const code = String(value || '').trim();
  return /^[A-Za-z0-9._-]{1,64}$/.test(code) ? code : '';
}

const stmtsServices = new WeakMap();

/** Makes `service` the Codex billing switch of the relay that owns `stmts`. */
export function registerCodexBillingSwitch(stmts, service) {
  if (stmts && typeof stmts === 'object' && service) stmtsServices.set(stmts, service);
  return service;
}

/** The Codex billing switch of the relay that owns `stmts`, or null. */
export function codexBillingSwitchOf(stmts) {
  return (stmts && typeof stmts === 'object' && stmtsServices.get(stmts)) || null;
}

/**
 * For the worker launch: the thread a billing switch waits to see resumed in
 * this chat, or ''. The launch hands it to the worker (OPENAI_CODEX_WORKER_ENV.billingResume).
 */
export function codexBillingResumeThread(stmts, runtimeSession) {
  try {
    return codexBillingSwitchOf(stmts)?.resumeCheckFor(runtimeSession?.conversation_id)?.threadId || '';
  } catch {
    return '';
  }
}

/**
 * @param {object} deps
 * @param {object} deps.db better-sqlite3 database
 * @param {object} deps.stmts the relay's statements (insertMsg, setMessageKind, updateConvTime)
 * @param {(event: string, payload: object) => void} [deps.emit] to the browsers
 * @param {(sid: string) => object|null} [deps.getWorker] the session's registered worker
 * @param {() => object} [deps.planReadiness] New Chat's rule for the plan: `{ enabled, code?, refusal?, availableModels? }`
 * @param {() => object} [deps.keyReadiness] New Chat's rule for the key: `{ enabled, code?, refusal?, availableModels? }`
 * @param {() => {reached: boolean}} [deps.getCapState] the key's monthly cap; a throw counts as reached
 * @param {(args: object) => {remove: Function}} deps.copyRollout copyCodexRollout bound to the data dir
 * @param {(sid: string) => Promise<object>} deps.stopWorker worker-replacement.mjs
 * @param {(sid: string) => Promise<object>} deps.launchWorker worker-replacement.mjs
 */
export function createCodexBillingSwitchService({
  db,
  stmts,
  emit = () => {},
  getWorker = () => null,
  planReadiness = () => ({ enabled: false }),
  keyReadiness = () => ({ enabled: false }),
  getCapState = () => ({ reached: false }),
  copyRollout = null,
  stopWorker = async () => ({ ok: true }),
  launchWorker = async () => ({ ok: true }),
  resumeTimeoutMs = CODEX_BILLING_RESUME_TIMEOUT_MS,
  onQueueChanged = () => {},
  now = () => Date.now(),
  logger = console,
} = {}) {
  if (!db || !stmts) throw new Error('createCodexBillingSwitchService requires db and stmts');

  const runtimeColumns = new Set(db.prepare(`PRAGMA table_info(runtime_sessions)`).all().map((column) => column.name));
  const queueColumns = new Set(db.prepare(`PRAGMA table_info(queue)`).all().map((column) => column.name));
  const messageColumns = new Set(db.prepare(`PRAGMA table_info(messages)`).all().map((column) => column.name));
  const recordsSwitch = runtimeColumns.has('billing_switched_at') && runtimeColumns.has('billing_switched_by');

  const getRuntime = db.prepare(`SELECT * FROM runtime_sessions WHERE conversation_id = ? LIMIT 1`);
  const getConversation = db.prepare(`SELECT id, archived FROM conversations WHERE id = ? LIMIT 1`);
  const setBilling = recordsSwitch
    ? db.prepare(`
        UPDATE runtime_sessions
        SET provider_type = ?, billing_switched_at = ?, billing_switched_by = ?, last_used_at = ?
        WHERE id = ?
      `)
    : db.prepare(`UPDATE runtime_sessions SET provider_type = ?, last_used_at = ? WHERE id = ?`);
  const stampedRows = queueColumns.has('provider')
    ? db.prepare(`SELECT id, provider FROM queue WHERE conversation_id = ? AND status IN ('pending', 'parked')`)
    : null;
  const stampRow = queueColumns.has('provider')
    ? db.prepare(`UPDATE queue SET provider = ? WHERE id = ? AND status IN ('pending', 'parked')`)
    : null;
  const countRunningRows = db.prepare(`SELECT COUNT(*) AS n FROM queue WHERE conversation_id = ? AND status = 'processing'`);
  const latestMessage = messageColumns.has('kind')
    ? db.prepare(`SELECT id, role, kind, timestamp FROM messages WHERE conversation_id = ? ORDER BY timestamp DESC, rowid DESC LIMIT 1`)
    : null;
  const rewriteNote = db.prepare(`UPDATE messages SET text = ?, timestamp = ? WHERE id = ?`);

  // Chats with a switch on its way.
  const switching = new Map();
  // Chat → the resume the launched worker is asked for: { threadId, settle }.
  const resumeChecks = new Map();

  function readReadiness(read) {
    try {
      const settings = read();
      return settings && typeof settings === 'object' ? settings : { enabled: false };
    } catch {
      return { enabled: false };
    }
  }

  function sessionIdOf(runtime) {
    return String(runtime?.sdk_session_id || runtime?.conversation_id || '').trim();
  }

  function chatModel(runtime) {
    return String(runtime?.provider_model || runtime?.model || '').trim();
  }

  function threadIdOf(runtime) {
    return String(runtime?.grok_native_session_id || '').trim();
  }

  // 'turn' | 'background' | null: what runs in the chat now. A row a worker
  // holds is a turn, a steer held for a running turn among them.
  function runningIn(runtime) {
    if (Number(countRunningRows.get(runtime.conversation_id)?.n || 0) > 0) return 'turn';
    let worker = null;
    try { worker = getWorker(sessionIdOf(runtime)) || null; } catch { worker = null; }
    const hold = workerReleaseHold(worker);
    if (!hold) return null;
    return hold === 'background' ? 'background' : 'turn';
  }

  /**
   * Whether the chat may move to `to` now: `{ ok: true, runtime, from, to,
   * changed }`, or a refusal `{ ok: false, status, code, error }`.
   */
  function checkSwitch({ conversationId, to } = {}) {
    const convId = String(conversationId || '').trim();
    const target = normalizeCodexBilling(to);
    if (!target) {
      return refusal(400, CODEX_BILLING_CODES.invalid, 'Billing must be "codex-plan" (ChatGPT plan) or "openai-codex" (API key)');
    }
    const runtime = convId ? (getRuntime.get(convId) || null) : null;
    if (!runtime) return refusal(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
    const from = normalizeCodexBilling(runtime.provider_type);
    if (!from) {
      return refusal(409, CODEX_BILLING_CODES.notCodex, 'Only a Codex chat can switch between the ChatGPT plan and the API key', {
        provider: String(runtime.provider_type || '').trim().toLowerCase() || 'github',
      });
    }
    if (from === target) return { ok: true, runtime, from, to: target, changed: false };
    if (Number(getConversation.get(runtime.conversation_id)?.archived) === 1) {
      return refusal(409, CODEX_BILLING_CODES.archived, 'This chat is archived. Restore it, then switch its billing.');
    }
    if (switching.has(runtime.conversation_id)) {
      return refusal(409, CODEX_BILLING_CODES.switching, 'This chat\'s billing is switching. Wait until it is done.');
    }
    const running = runningIn(runtime);
    if (running === 'turn') {
      return refusal(409, CODEX_BILLING_CODES.turnRunning, 'A turn runs in this chat. Switch when it has finished, or stop it first.');
    }
    if (running === 'background') {
      return refusal(409, CODEX_BILLING_CODES.backgroundRunning,
        'A background command of this chat still runs. Switch when it has finished, or stop it first.');
    }
    const settings = readReadiness(target === CODEX_PLAN_PROVIDER_ID ? planReadiness : keyReadiness);
    if (settings.enabled !== true) {
      const why = String(settings.refusal || '').trim();
      return target === CODEX_PLAN_PROVIDER_ID
        ? refusal(409, CODEX_BILLING_CODES.planNotReady, why || 'The ChatGPT plan is not ready: sign in to Codex and switch it on in Settings → Providers.',
          { reasonCode: String(settings.code || '') || null })
        : refusal(409, CODEX_BILLING_CODES.keyNotReady, why || 'The OpenAI API key is not ready: save a key and switch OpenAI API on in Settings → Providers.',
          { reasonCode: String(settings.code || '') || null });
    }
    if (target === OPENAI_CODEX_PROVIDER_ID) {
      let cap = null;
      // A cap that cannot be read is taken as reached: the key's bill is at stake.
      try { cap = getCapState() || null; } catch { cap = { reached: true }; }
      if (cap?.reached === true) {
        return refusal(409, CODEX_BILLING_CODES.capReached,
          "This month's OpenAI API spend has reached the cap set in Settings → Providers → OpenAI API. Raise the cap there, or stay on the ChatGPT plan.");
      }
    }
    const model = chatModel(runtime);
    const offered = (Array.isArray(settings.availableModels) ? settings.availableModels : [])
      .map((value) => String(value || '').trim().toLowerCase()).filter(Boolean);
    if (model && offered.length && !offered.includes(model.toLowerCase())) {
      return refusal(409, CODEX_BILLING_CODES.modelUnavailable,
        `${model} is not among the models of the ${CODEX_BILLING_LABELS[target]}. Pick a model it has, then switch.`, { model });
    }
    return { ok: true, runtime, from, to: target, changed: true };
  }

  /** What the composer's toggle reads about a Codex chat's billing; null for another chat. */
  function billingState(conversationId) {
    const runtime = getRuntime.get(String(conversationId || '').trim()) || null;
    const provider = normalizeCodexBilling(runtime?.provider_type);
    if (!provider) return null;
    const to = otherCodexBilling(provider);
    const check = checkSwitch({ conversationId, to });
    const inFlight = switching.get(runtime.conversation_id) || null;
    return {
      provider,
      pending: inFlight ? { to: inFlight.to, swapping: true } : null,
      switchedAt: runtime?.billing_switched_at || null,
      switchedBy: runtime?.billing_switched_by || null,
      // Both sides by New Chat's rule: the toggle shows only when both are ready.
      ready: {
        [CODEX_PLAN_PROVIDER_ID]: readReadiness(planReadiness).enabled === true,
        [OPENAI_CODEX_PROVIDER_ID]: readReadiness(keyReadiness).enabled === true,
      },
      switchable: {
        to,
        allowed: check.ok === true,
        code: check.ok ? null : check.code,
        reason: check.ok ? null : check.error,
      },
    };
  }

  function applyBilling(runtime, to, at, by) {
    if (recordsSwitch) setBilling.run(to, at, by, at, runtime.id);
    else setBilling.run(to, at, runtime.id);
  }

  // Step 4: the provider and the rows' stamps; answers what it changed.
  const flip = db.transaction((runtime, to, at, by) => {
    const rows = stampedRows ? stampedRows.all(runtime.conversation_id) : [];
    applyBilling(runtime, to, at, by);
    for (const row of rows) stampRow.run(to, row.id);
    return rows;
  });

  // Puts back what `flip` changed: the provider, its stamp, the rows' stamps.
  const flipBack = db.transaction((runtime, rows) => {
    if (recordsSwitch) {
      setBilling.run(runtime.provider_type, runtime.billing_switched_at ?? null, runtime.billing_switched_by ?? null, runtime.last_used_at, runtime.id);
    } else {
      setBilling.run(runtime.provider_type, runtime.last_used_at, runtime.id);
    }
    for (const row of rows) stampRow.run(row.provider, row.id);
  });

  // One note per run of switches: one written since the chat's last message
  // is rewritten in place, so a switch there and back leaves one line.
  const writeNote = db.transaction((conversationId, to, at) => {
    const text = buildCodexBillingNoteText({ to });
    const latest = latestMessage?.get(conversationId) || null;
    if (latest && latest.role === 'assistant' && latest.kind === CODEX_BILLING_NOTE_KIND) {
      rewriteNote.run(text, at, latest.id);
      return { messageId: latest.id, text, timestamp: at, created: false };
    }
    const messageId = randomUUID();
    stmts.insertMsg.run(messageId, conversationId, 'assistant', text, null, null, null, at, null, null, null);
    stmts.setMessageKind?.run?.(CODEX_BILLING_NOTE_KIND, messageId);
    stmts.updateConvTime?.run?.(at, conversationId);
    return { messageId, text, timestamp: at, created: true };
  });

  function announce(conversationId, note) {
    if (note) {
      try {
        emit(note.created ? 'assistant_message' : 'message_updated', {
          conversationId,
          messageId: note.messageId,
          message: {
            id: note.messageId, role: 'assistant', text: note.text, kind: CODEX_BILLING_NOTE_KIND,
            model: null, mode: null, attachments: [], timestamp: note.timestamp,
          },
        });
      } catch {}
    }
    try { emit('conversation_billing', { conversationId, billing: billingState(conversationId) }); } catch {}
    try { onQueueChanged('codex-billing-switch'); } catch {}
  }

  function log(line) {
    try { logger.log?.(`[codex-billing] ${line}`); } catch {}
  }

  // Step 5's wait: resolves `{ ok, code }` when the launched worker reports,
  // or when it has not in time.
  function expectResume(conversationId, threadId) {
    let settle = null;
    const done = new Promise((resolve) => { settle = resolve; });
    const timer = setTimeout(() => settle({ ok: false, code: 'timeout' }), Math.max(1, Number(resumeTimeoutMs) || CODEX_BILLING_RESUME_TIMEOUT_MS));
    timer.unref?.();
    resumeChecks.set(conversationId, { threadId, settle });
    return {
      done: done.finally(() => {
        clearTimeout(timer);
        resumeChecks.delete(conversationId);
      }),
      fail: (code) => settle({ ok: false, code }),
    };
  }

  /**
   * The thread a worker launched for this chat now must resume before it
   * takes work, or null: set only while a switch waits for that resume.
   */
  function resumeCheckFor(conversationId) {
    const check = resumeChecks.get(String(conversationId || '').trim()) || null;
    return check ? { threadId: check.threadId } : null;
  }

  /** The launched worker's word on that resume. False when no switch waits for it. */
  function settleResumeCheck(conversationId, { ok = false, threadId = '', code = '' } = {}) {
    const check = resumeChecks.get(String(conversationId || '').trim()) || null;
    if (!check) return false;
    const same = String(threadId || '').trim() === check.threadId;
    check.settle(ok === true && same ? { ok: true, code: '' } : { ok: false, code: safeCode(code) || (same ? 'resume' : 'other-thread') });
    return true;
  }

  /** Switches the chat's billing; see the steps at the top. Resolves the route's answer. */
  async function switchBilling({ conversationId, to, by = 'user' } = {}) {
    const check = checkSwitch({ conversationId, to });
    if (!check.ok) return check;
    const { runtime } = check;
    const convId = runtime.conversation_id;
    if (!check.changed) {
      return { ok: true, changed: false, conversationId: convId, provider: check.to, from: check.from };
    }
    const sid = sessionIdOf(runtime);
    const threadId = threadIdOf(runtime);
    switching.set(convId, { to: check.to });
    let copy = null;
    let rows = null;
    let note = null;
    try {
      // 2. The rollout, when the chat has a thread.
      if (threadId) {
        if (typeof copyRollout !== 'function') {
          return refusal(500, CODEX_BILLING_CODES.copyFailed, 'This relay cannot copy the chat\'s Codex thread. The chat stays on its billing.');
        }
        try {
          copy = copyRollout({ conversationId: convId, threadId, from: check.from, to: check.to });
        } catch (error) {
          const code = safeCode(error?.code) || 'copy';
          log(`conv=${convId.slice(0, 8)} ${check.from} → ${check.to} refused: rollout copy ${code}`);
          return refusal(409, CODEX_BILLING_CODES.copyFailed,
            'The chat\'s Codex thread could not be copied to the other billing. The chat stays on its billing; nothing changed.',
            { reasonCode: code });
        }
      }
      // 3. The idle worker of the old mode.
      let stopped = null;
      try { stopped = await stopWorker(sid); } catch { stopped = { ok: false }; }
      if (!stopped?.ok) {
        copy?.remove?.();
        log(`conv=${convId.slice(0, 8)} ${check.from} → ${check.to} refused: the worker did not stop`);
        return refusal(409, CODEX_BILLING_CODES.stopFailed,
          'The chat\'s Codex process did not stop. The chat stays on its billing; try again in a moment.');
      }
      // A turn that began while the worker was being stopped.
      if (Number(countRunningRows.get(convId)?.n || 0) > 0) {
        copy?.remove?.();
        return refusal(409, CODEX_BILLING_CODES.turnRunning, 'A turn runs in this chat. Switch when it has finished, or stop it first.');
      }
      // 4. The provider and the queued rows' stamps.
      const at = new Date(now()).toISOString();
      rows = flip(runtime, check.to, at, by === 'user' ? 'user' : String(by || 'user'));
      // 5. The other mode's worker resumes the thread, or everything goes back.
      if (threadId) {
        const waiting = expectResume(convId, threadId);
        Promise.resolve()
          .then(() => launchWorker(sid))
          .then((launched) => { if (launched?.ok !== true || launched?.refused) waiting.fail('launch'); })
          .catch(() => waiting.fail('launch'));
        const resumed = await waiting.done;
        if (!resumed.ok) {
          try { await stopWorker(sid); } catch {}
          flipBack(runtime, rows);
          rows = null;
          copy?.remove?.();
          // The stop's marker goes: the chat's next message starts the old mode's worker.
          try { await launchWorker(sid); } catch {}
          log(`conv=${convId.slice(0, 8)} ${check.from} → ${check.to} undone: resume ${resumed.code}`);
          try { onQueueChanged('codex-billing-switch-undone'); } catch {}
          return refusal(502, CODEX_BILLING_CODES.resumeFailed,
            `The chat could not be continued on the ${CODEX_BILLING_LABELS[check.to]}. It stays on the ${CODEX_BILLING_LABELS[check.from]}, as it was.`,
            { reasonCode: resumed.code });
        }
      } else {
        // No thread yet: nothing to resume; the next message starts the worker.
        Promise.resolve().then(() => launchWorker(sid)).catch(() => {});
      }
      // 6. Done.
      try { note = writeNote(convId, check.to, at); } catch { note = null; }
      log(`conv=${convId.slice(0, 8)} ${check.from} → ${check.to} by ${by}; ${rows.length} queued row(s) re-stamped`);
      return {
        ok: true,
        changed: true,
        conversationId: convId,
        provider: check.to,
        from: check.from,
        at,
        queuedRows: rows.length,
        noteMessageId: note?.messageId || null,
      };
    } finally {
      switching.delete(convId);
      if (rows) announce(convId, note);
    }
  }

  return {
    checkSwitch,
    billingState,
    switchBilling,
    isSwitching: (conversationId) => switching.has(String(conversationId || '').trim()),
    resumeCheckFor,
    settleResumeCheck,
  };
}

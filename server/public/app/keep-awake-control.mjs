// Keep awake: the owner's switch in the 🧠 settings, and the small marker a
// session row shows when the relay's idle stop ("Stop idle session workers
// after", Settings) leaves its worker running: the switch (flag), an active
// relay event subscription it holds (watcher), or a relay schedule that fires
// into it (schedule). The relay sends the reason as `idleStopExempt`.

import { t } from './i18n-core.mjs';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const IDLE_STOP_EXEMPT_TEXT = Object.freeze({
  flag: t('bots.keepAwake.exemptFlag', 'Kept awake: the idle stop never stops this session (Keep awake is on)'),
  watcher: t('bots.keepAwake.exemptWatcher', 'Kept awake: this session watches other sessions (a relay event subscription)'),
  schedule: t('bots.keepAwake.exemptSchedule', 'Kept awake: a relay schedule fires into this session'),
});

/** The row's marker, or '' when the session is not exempt. */
export function idleStopMarkerHtml(conversation) {
  const reason = String(conversation?.idleStopExempt || '').trim();
  const text = IDLE_STOP_EXEMPT_TEXT[reason];
  if (!text) return '';
  return `<span class="conv-awake-marker" data-exempt="${escapeHtml(reason)}" title="${escapeHtml(text)}" aria-label="${escapeHtml(text)}">☀</span>`;
}

/** The 🧠 settings' switch, for every session. */
export function renderKeepAwakeControlHtml({ conversationId = '', keepAwake = false, exempt = null } = {}) {
  const other = exempt && exempt !== 'flag' ? IDLE_STOP_EXEMPT_TEXT[exempt] : '';
  return `
    <div class="ctx-agent-sessions ctx-keep-awake">
      <label class="ctx-agent-sessions-row">
        <input type="checkbox" id="ctx-keep-awake" data-conversation-id="${escapeHtml(conversationId)}"${keepAwake === true ? ' checked' : ''}>
        <span>${escapeHtml(t('bots.keepAwake.label', 'Keep awake: never stop this session\'s worker when idle'))}</span>
      </label>
      <div class="ctx-thinking-note">${escapeHtml(t('bots.keepAwake.note', 'When Settings stops idle session workers, this session\'s worker keeps running. Sessions that watch others or get relay schedules are kept awake without it.'))}${other ? ` ${escapeHtml(other)}.` : ''}</div>
    </div>
  `;
}

let inFlight = false;

/**
 * Saves the switch: one request per change; the store follows the answer
 * (other tabs follow the socket event). `deps`: updateConversationPreferences,
 * conversations (the store), clientId, notice.
 */
export async function changeKeepAwake(box, { updateConversationPreferences, conversations = {}, clientId = null, notice = () => {} } = {}) {
  const convId = String(box?.dataset?.conversationId || '').trim();
  if (!convId || inFlight || typeof updateConversationPreferences !== 'function') return;
  const wanted = box.checked === true;
  inFlight = true;
  box.disabled = true;
  try {
    const response = await updateConversationPreferences(convId, { clientId, keepAwake: wanted });
    if (!response) throw new Error(t('bots.keepAwake.refused', 'The relay refused the change'));
    const stored = response.keepAwake === true;
    if (conversations[convId]) {
      const exempt = conversations[convId].idleStopExempt;
      conversations[convId] = {
        ...conversations[convId],
        keepAwake: stored,
        idleStopExempt: stored ? 'flag' : (exempt === 'flag' ? null : exempt || null),
      };
    }
    box.checked = stored;
    notice(stored
      ? t('bots.keepAwake.on', 'Keep awake: this session\'s worker is never stopped when idle.')
      : t('bots.keepAwake.off', 'Keep awake is off: the idle stop in Settings applies to this session.'));
  } catch (error) {
    box.checked = !wanted;
    notice(t('bots.keepAwake.failed', 'Could not change the setting: {error}', { error: error?.message || error }));
  } finally {
    box.disabled = false;
    inFlight = false;
  }
}

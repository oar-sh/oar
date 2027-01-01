// The buttons a usage card carries (`actions`, rendered by plan-usage-view.mjs),
// run on the owner's click and on nothing else.
//
// "Check quota now" (Gemini on the Google AI plan): one POST to the relay per
// click, which runs `agy usage --json` once (that call sends Google
// telemetry, hence never automatic). "Check now" (Codex on the ChatGPT plan):
// one POST, which reads the plan limits through Codex on the relay host. Then
// the card is read again. A click while that action runs does nothing. The
// caller hands in its relay POST (apiFetch) and the card read.

import { t } from './i18n-core.mjs';

export const GEMINI_PLAN_QUOTA_CHECK_ACTION = 'gemini-plan-quota-check';
export const GEMINI_PLAN_QUOTA_CHECK_URL = '/api/gemini-plan/usage/check';
export const CODEX_PLAN_LIMITS_CHECK_ACTION = 'codex-plan-limits-check';
export const CODEX_PLAN_LIMITS_CHECK_URL = '/api/codex-plan/usage/check';

// Each action: its POST, its provider, and the button's texts (read on use).
const ACTIONS = Object.freeze({
  [GEMINI_PLAN_QUOTA_CHECK_ACTION]: {
    url: GEMINI_PLAN_QUOTA_CHECK_URL,
    provider: 'gemini-plan',
    label: () => t('usage.action.checkQuota', 'Check quota now'),
    busy: () => t('usage.action.checkingQuota', 'Checking quota…'),
  },
  [CODEX_PLAN_LIMITS_CHECK_ACTION]: {
    url: CODEX_PLAN_LIMITS_CHECK_URL,
    provider: 'codex-plan',
    label: () => t('usage.action.checkNow', 'Check now'),
    busy: () => t('common.status.checking', 'Checking…'),
  },
});

const running = new Set();

/**
 * Handles a click in the usage modal's body. Returns true when the click was
 * on a card action (handled here), false for anything else.
 *
 * @param {Event} event
 * @param {Element} body the modal body
 * @param {(provider: string) => Promise<void>} refresh reads one card again
 * @param {{ post: (url: string) => Promise<unknown> }} options the relay POST
 */
export function runUsageCardAction(event, body, refresh, { post } = {}) {
  const button = event?.target?.closest?.('[data-usage-action]');
  if (!button || !body?.contains?.(button)) return false;
  const action = String(button.dataset?.usageAction || '');
  const spec = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
  if (!spec) return true;
  if (running.has(action) || button.disabled) return true;
  running.add(action);
  button.disabled = true;
  button.setAttribute?.('aria-busy', 'true');
  button.textContent = spec.busy();
  const provider = String(button.dataset?.provider || spec.provider);
  (async () => {
    try {
      await post(spec.url);
    } catch {
      // The relay keeps the failure; the card shows it on its next read.
    }
    try {
      await refresh(provider);
    } catch {}
  })().finally(() => {
    running.delete(action);
    // A redraw replaced the button; one that is still there comes back.
    if (button.isConnected !== false) {
      button.disabled = false;
      button.removeAttribute?.('aria-busy');
      button.textContent = spec.label();
    }
  });
  return true;
}

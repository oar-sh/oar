import { t } from './i18n-core.mjs';

/**
 * What to tell the user when a restart request failed. An HTTP answer is a
 * refusal and says so (`refused`, shown as an alert); no answer at all can
 * mean the relay took the request and began restarting before it could
 * reply (`unanswered`, shown as a notice).
 */
export function describeRelayRestartError(error) {
  const message = String(error?.message || '').trim();
  if (Number(error?.status) > 0) {
    return { kind: 'refused', text: t('relays.restart.refused', 'The relay refused the restart: {reason}', { reason: message || `HTTP ${Number(error.status)}` }) };
  }
  return {
    kind: 'unanswered',
    text: t('relays.restart.unanswered', '{reason} If it took the restart, the connection comes back once it has restarted.', {
      reason: message || t('relays.restart.noAnswer', 'The relay did not answer.'),
    }),
  };
}

// Label texts of the conversation view: shared by the first render and the
// later in-place updates.
import { t, tp } from './i18n-core.mjs';

export const stopButtonText = (stopping) => (stopping ? t('transcript.stop.stopping', 'Stopping…') : t('common.action.stop', 'Stop'));
export const cancelButtonText = (cancelling) => (cancelling ? t('transcript.queued.cancelling', 'Cancelling…') : t('common.action.cancel', 'Cancel'));
export const resendButtonText = (state) => (state?.status === 'sent' ? t('transcript.resend.sent', 'Resent') : (state ? t('transcript.resend.sending', 'Resending…') : t('transcript.resend.button', 'Resend')));
export const pinButtonText = (pinned) => (pinned ? t('transcript.pin.unpin', 'Unpin') : t('transcript.pin.pin', 'Pin'));
export const shareButtonText = (hidden) => (hidden ? t('transcript.share.unhide', 'Unhide') : t('common.action.hide', 'Hide'));
export const loadOlderText = (loading) => (loading ? t('transcript.history.loadingOlder', 'Loading older…') : t('transcript.history.loadOlder', 'Load older messages'));
export const olderLoadError = () => t('transcript.history.olderFailed', 'Could not load older messages. Please try again.');
export const newerLoadError = () => t('transcript.history.newerFailed', 'Could not load newer messages. Please try again.');
export const effortMissingText = () => t('transcript.send.effortMissing', 'Select a reasoning effort after refreshing model metadata.');

const SUBAGENT_STATUS_TEXT = {
  running: () => t('transcript.subagent.running', '● Running'),
  completed: () => t('transcript.subagent.completed', 'Completed'),
  failed: () => t('transcript.subagent.failed', 'Failed'),
  cancelled: () => t('transcript.subagent.cancelled', 'Cancelled'),
  dropped: () => t('transcript.subagent.dropped', 'Dropped'),
  done: () => t('transcript.subagent.done', 'Done'),
};

export function subagentStatusText(normalized) {
  if (Object.hasOwn(SUBAGENT_STATUS_TEXT, normalized)) return SUBAGENT_STATUS_TEXT[normalized]();
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

// The "… N earlier tool lines omitted" row: its stored text is English data; it shows in the UI's language.
export const omittedActivityText = (item) => tp('transcript.activity.omitted', { one: '… {count} earlier tool line omitted', other: '… {count} earlier tool lines omitted' }, { count: Math.max(1, Math.trunc(Number(item?.metadata?.count)) || 1) });

export function thoughtSummaryText(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) return t('transcript.thinking.label', 'Thinking…');
  return value.length > 80 ? `${value.slice(0, 80)}…` : value;
}

export function pinButtonTitle(pinned) {
  return pinned ? t('transcript.pin.unpinTitle', 'Removes this message from the pinned list') : t('transcript.pin.pinTitle', 'Adds this message to the pinned list');
}

export function shareVisibilityButtonTitle(hidden) {
  return hidden ? t('transcript.share.unhideTitle', 'Shows this message in shared conversations') : t('transcript.share.hideTitle', 'Hides this message from shared conversations');
}

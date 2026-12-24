// relay_tool notify: a message from a session's agent to the Telegram chat
// of the bots linked to that session (server/services/telegram-bot-notify.mjs).
//
// Agents see it only on a relay where Telegram is set up (a bot with a linked
// chat): the relay then starts their workers with REMOTE_RELAY_NOTIFY_ENV,
// and the tool adapters add the action and one sentence to relay_tool
// (remote-relay-tool-core.mjs). Without it nothing of notify is shown, and a
// call is refused (NO_BOT_LINKED). No import of the contract: the contract
// validates notify with validateRemoteRelayNotify.

export const REMOTE_RELAY_NOTIFY_ACTION = 'notify';
export const REMOTE_RELAY_NOTIFY_ENV = 'OAR_TELEGRAM_NOTIFY';
// Telegram's limit for one message, in UTF-16 units.
export const REMOTE_RELAY_NOTIFY_TEXT_MAX = 4096;
export const REMOTE_RELAY_NOTIFY_URGENCIES = Object.freeze(['normal', 'now']);
export const REMOTE_RELAY_NOTIFY_ARGUMENTS = Object.freeze(['text', 'urgency', 'forward_reply']);
export const REMOTE_RELAY_NOTIFY_SENTENCE = `notify {text?, urgency?, forward_reply?} (relay "this") sends text (at most ${REMOTE_RELAY_NOTIFY_TEXT_MAX} UTF-16 units) `
  + 'as one message through the Telegram bots linked to your session, and forward_reply: true sends this turn\'s final reply '
  + 'there as well; a reply in Telegram comes back here as a prompt.';
export const REMOTE_RELAY_NOTIFY_FORWARD_REPLY_DESCRIPTION = 'notify: true sends this turn\'s final reply through your session\'s Telegram bots as well.';

function toText(value) {
  return String(value ?? '').trim();
}

/** Whether the worker was started with notify offered. */
export function remoteRelayNotifyOffered(env = globalThis.process?.env) {
  return toText(env?.[REMOTE_RELAY_NOTIFY_ENV]) === '1';
}

/**
 * One notify call: `{ ok: true, action, args: { relay, text?, urgency, forward_reply? } }`
 * or `{ ok: false, error }`. Text is trimmed; empty text needs forward_reply.
 */
export function validateRemoteRelayNotify(input = {}) {
  const relay = toText(input?.relay).replace(/^@/, '');
  if (relay && relay.toLowerCase() !== 'this') return { ok: false, error: 'notify works on this relay only: leave relay out or pass "this".' };
  if (toText(input?.session)) return { ok: false, error: 'notify takes no session: it sends through the bots linked to your own session.' };
  const text = typeof input?.text === 'string' ? input.text.trim() : '';
  const forwardReply = input?.forward_reply === true || toText(input?.forward_reply).toLowerCase() === 'true';
  if (!text && !forwardReply) return { ok: false, error: 'notify needs text, or forward_reply: true.' };
  if (text.length > REMOTE_RELAY_NOTIFY_TEXT_MAX) return { ok: false, error: `notify text is longer than ${REMOTE_RELAY_NOTIFY_TEXT_MAX} UTF-16 units.` };
  const urgency = toText(input?.urgency).toLowerCase() || 'normal';
  if (!REMOTE_RELAY_NOTIFY_URGENCIES.includes(urgency)) return { ok: false, error: 'urgency must be normal or now.' };
  const args = { relay: 'this', urgency };
  if (text) args.text = text;
  if (forwardReply) args.forward_reply = true;
  return { ok: true, action: REMOTE_RELAY_NOTIFY_ACTION, args };
}

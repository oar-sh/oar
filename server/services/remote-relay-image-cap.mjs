// create_session's cap check of a new image session (remote-relay-dispatcher.mjs):
// the target's spend state (GET /api/openai/images/usage, which carries the
// Qwen state as `qwen`) read for the provider the session would run. An
// OpenAI image session is held to OpenAI's daily cap, a Qwen Image session
// to Qwen's own. And a send either cap refused (imageSendCapRefusal).
import { OPENAI_IMAGE_DAILY_CAP_REACHED_CODE, formatOpenAIImageUsd } from '../../shared/openai-image-spend.mjs';
import { QWEN_IMAGE_CAP_PLACE, QWEN_IMAGE_DAILY_CAP_REACHED_CODE } from '../../shared/qwen-image-spend.mjs';
import { openAIImageSpendEntry, qwenImageSpendEntry } from './remote-relay-replies.mjs';

/**
 * `{ error, extra }` when the target's cap for `provider` is reached and the
 * owner did not allow today, else null. `where` names the target ("This
 * relay", 'Relay "x"').
 */
export function imageCapCreateRefusal(state, { provider = 'openai', where = 'This relay' } = {}) {
  const qwen = String(provider || '').trim().toLowerCase() === 'qwen';
  const entry = qwen ? qwenImageSpendEntry(state) : openAIImageSpendEntry(state);
  if (!entry?.reached || entry.allowedToday) return null;
  const label = qwen ? 'Qwen image spend' : 'OpenAI image spend';
  return {
    error: `${where} has reached its daily cap of ${label}: ${formatOpenAIImageUsd(entry.usedUsd)} today of ${formatOpenAIImageUsd(entry.capUsd)}. No session was created.`,
    extra: {
      remoteCode: qwen ? QWEN_IMAGE_DAILY_CAP_REACHED_CODE : OPENAI_IMAGE_DAILY_CAP_REACHED_CODE,
      note: `Ask the user to allow more for today (${qwen ? QWEN_IMAGE_CAP_PLACE : 'Settings → Providers → OpenAI'} on that relay) or wait until tomorrow (relay time).`,
    },
  };
}

/**
 * A send the target's image cap refused (409, OpenAI's or Qwen's code): `{
 * error, extra }` with its words, which name the spend and the cap, and that
 * nothing was sent; or null for any other error.
 */
export function imageSendCapRefusal(error, { where = 'This relay' } = {}) {
  const body = error?.remoteBody && typeof error.remoteBody === 'object' && !Array.isArray(error.remoteBody) ? error.remoteBody : null;
  const code = String(body?.code || '').trim();
  const qwen = code === QWEN_IMAGE_DAILY_CAP_REACHED_CODE;
  if (!qwen && code !== OPENAI_IMAGE_DAILY_CAP_REACHED_CODE) return null;
  const words = String(body.error || '').trim() || `the daily cap of ${qwen ? 'Qwen' : 'OpenAI'} image spend is reached`;
  return {
    error: `${where} refused the image turn: ${words.replace(/[.\s]+$/, '')}.${/nothing was sent/i.test(words) ? '' : ' Nothing was sent.'}`,
    extra: {
      remoteCode: code,
      note: `Ask the user to allow more for today (${qwen ? QWEN_IMAGE_CAP_PLACE : 'Settings → Providers → OpenAI'} on that relay) or wait until tomorrow (relay time); do not send it again before.`,
    },
  };
}

// What Settings → Providers → OpenAI says of the saved key: saved is not
// working. The relay keeps the result of the last real call made with the
// key and base URL (GET /api/settings/openai: lastCall { state, at, source,
// error }); a new key or base URL is untested again.

import { fmtStamp, t } from './i18n-core.mjs';

const SOURCES = Object.freeze({
  models: () => t('images.key.source.models', 'model list'),
  image: () => t('images.key.source.image', 'image turn'),
  audio: () => t('images.key.source.audio', 'audio step'),
});


/**
 * `{ text, state }` for the key line: state `untested`, `ok` or `failed`;
 * null when no key is saved (or an older relay sends no lastCall).
 */
export function openAIKeyStateLine(lastCall) {
  if (!lastCall || typeof lastCall !== 'object' || lastCall.state === 'none') return null;
  const when = fmtStamp(lastCall.at);
  const what = SOURCES[lastCall.source]?.() || t('images.key.source.call', 'call');
  const tail = when
    ? t('images.key.tailWhen', '({what}, {when})', { what, when })
    : t('images.key.tail', '({what})', { what });
  if (lastCall.state === 'ok') return { state: 'ok', text: t('images.key.worked', 'Key: the last call to OpenAI worked {tail}.', { tail }) };
  if (lastCall.state === 'failed') {
    const error = String(lastCall.error || '').trim() || t('images.key.noReason', 'no reason given');
    return { state: 'failed', text: t('images.key.failed', 'Key: the last call to OpenAI failed {tail}: {error}', { tail, error }) };
  }
  return { state: 'untested', text: t('images.key.untested', 'Key: saved, not tested yet. It is tested by the next model list, image turn or audio step.') };
}

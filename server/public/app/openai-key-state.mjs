// What Settings → Providers → OpenAI says of the saved key: saved is not
// working. The relay keeps the result of the last real call made with the
// key and base URL (GET /api/settings/openai: lastCall { state, at, source,
// error }); a new key or base URL is untested again.

const SOURCES = Object.freeze({ models: 'model list', image: 'image turn', audio: 'audio step' });

function clockOf(iso) {
  const ms = Date.parse(String(iso || ''));
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * `{ text, state }` for the key line: state `untested`, `ok` or `failed`;
 * null when no key is saved (or an older relay sends no lastCall).
 */
export function openAIKeyStateLine(lastCall) {
  if (!lastCall || typeof lastCall !== 'object' || lastCall.state === 'none') return null;
  const when = clockOf(lastCall.at);
  const what = SOURCES[lastCall.source] || 'call';
  const tail = when ? ` (${what}, ${when})` : ` (${what})`;
  if (lastCall.state === 'ok') return { state: 'ok', text: `Key: the last call to OpenAI worked${tail}.` };
  if (lastCall.state === 'failed') {
    const error = String(lastCall.error || '').trim() || 'no reason given';
    return { state: 'failed', text: `Key: the last call to OpenAI failed${tail}: ${error}` };
  }
  return { state: 'untested', text: 'Key: saved, not tested yet. It is tested by the next model list, image turn or audio step.' };
}

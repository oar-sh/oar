// An OpenAI error text without the API key, nor any piece of it. OpenAI's
// own wrong-key answer quotes the key masked ("Incorrect API key provided:
// sk-proj-****…abcd"): its prefix and its last characters. So besides the
// whole key, every masked or shortened key form goes, and every run of the
// configured key's characters long enough to tell it apart.
//
// SDK-free and side-effect free.

export const OPENAI_KEY_SCRUBBED = '[key]';

// A run of key characters at least this long that the configured key holds
// is cut out ("sk-proj-" included: it names the key's kind and its owner's).
const KEY_RUN_MIN = 8;
// A key, masked or shortened: sk-…, sess-…, rk-… with asterisks, an ellipsis
// or "..." in it; or a whole one.
const MASKED_KEY = /\b(?:sk|sess|rk)-[A-Za-z0-9_-]*(?:\*+|…|\.{3})[A-Za-z0-9_-]*/g;
const WHOLE_KEY = /\b(?:sk|sess|rk)-[A-Za-z0-9_-]{16,}/g;
// What follows a run of asterisks or an ellipsis: a masked key's tail.
const MASK_TAIL = /(?:\*{3,}|…|\.{3})[A-Za-z0-9_-]{2,}/g;
const KEY_CHARS = /[A-Za-z0-9_-]+/g;

/**
 * `message` with the API key cut out: the whole key, each line of it (a key
 * pasted with a line break turns up in pieces), masked and shortened key
 * forms (sk-proj-****abcd, sk-…abcd), any whole sk- key, and any run of 8 or
 * more key characters the configured key holds.
 */
export function scrubOpenAIKey(message, apiKey = '') {
  let out = String(message ?? '');
  const key = String(apiKey || '');
  if (key) {
    const pieces = [key, key.trim(), ...key.split(/[\r\n]+/).map((line) => line.trim())].filter((piece) => piece.length >= 6);
    for (const piece of [...new Set(pieces)].sort((a, b) => b.length - a.length)) out = out.split(piece).join(OPENAI_KEY_SCRUBBED);
  }
  out = out.replace(MASKED_KEY, OPENAI_KEY_SCRUBBED).replace(WHOLE_KEY, OPENAI_KEY_SCRUBBED);
  const flat = key.replace(/\s+/g, '');
  if (flat) {
    out = out.replace(MASK_TAIL, (tail) => (flat.endsWith(tail.replace(/^(?:\*+|…|\.{3})/, '')) ? OPENAI_KEY_SCRUBBED : tail));
    out = out.replace(KEY_CHARS, (run) => (run.length >= KEY_RUN_MIN && flat.includes(run) ? OPENAI_KEY_SCRUBBED : run));
  }
  return out;
}

/** The text fields of a request outcome (`message`, `detail`, `error`) scrubbed; other fields as they are. */
export function scrubOpenAIKeyFields(outcome, apiKey = '') {
  if (!outcome || typeof outcome !== 'object') return outcome;
  const out = { ...outcome };
  for (const field of ['message', 'detail', 'error']) {
    if (typeof out[field] === 'string') out[field] = scrubOpenAIKey(out[field], apiKey);
  }
  return out;
}

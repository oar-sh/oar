// Every line OAR captures from agy (stderr, the sign-in tail, a probe error)
// passes through here before it is shown or logged: OAR's generic credential
// scrub, the code the owner pasted (as typed and percent-encoded in any
// case), Google's code and token shapes (their slashes JSON-escaped or not),
// OAuth token fields by name (plain, quoted, JSON-escaped to any depth), and
// Bearer values. Links are removed too where the caller asks for it (a
// sign-in tail never carries a URL into the page).
//
// Every rule runs in linear time: the regular expressions have no unbounded
// repetition that can backtrack over a run of backslashes or quotes, and the
// token fields are found by a single forward scan.
import { scrubSecrets } from '../../shared/task-output-text.mjs';

export const AGY_REDACTED = '[redacted]';
export const AGY_LINK_REMOVED = '[link removed]';

// Google's shapes. `\\{0,8}` takes a slash escaped up to a few levels deep,
// bounded so no position is scanned more than a fixed number of times.
const GOOGLE_PATTERNS = [
  // An OAuth authorization code: 4/0…
  /(?<![A-Za-z0-9])4(?:\\{0,8}\/)0[A-Za-z0-9_.-]{8,}/g,
  // An access token: ya29.…
  /(?<![A-Za-z0-9])ya29\.[A-Za-z0-9._-]+/g,
  // A refresh token: 1//…
  /(?<![A-Za-z0-9])1(?:\\{0,8}\/){2}[A-Za-z0-9._-]{8,}/g,
];
// A query parameter that carries a code or a token.
const QUERY_PATTERN = /([?&](?:code|access_token|refresh_token|id_token|client_secret)=)[^&\s#"'<>]+/gi;
// A Bearer value in any case (OAR's scrub takes the case-exact one).
const BEARER_PATTERN = /\b(bearer)\s{1,8}(?!\[redacted\])[A-Za-z0-9._~+/=-]+/gi;
const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>]+/gi;

const TOKEN_FIELD_PATTERN = /access_token|refresh_token|id_token|client_secret/gi;
const BACKSLASH = 0x5c;
const SLASH = 0x2f;

function isWordCode(code) {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

// What a token value is made of: letters, digits and . _ ~ + / = % -
function isValueCode(code) {
  return isWordCode(code) || code === 0x2e || code === 0x7e || code === 0x2b || code === SLASH || code === 0x3d
    || code === 0x25 || code === 0x2d;
}

function skipQuotes(text, i) {
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code !== BACKSLASH && code !== 0x22 && code !== 0x27) break;
    i += 1;
  }
  return i;
}

function skipSpaces(text, i, max = 8) {
  let n = 0;
  while (i < text.length && n < max && (text[i] === ' ' || text[i] === '\t')) { i += 1; n += 1; }
  return i;
}

/**
 * `"access_token": "…"`, `\"access_token\":\"…\"` (any depth), `'access_token': '…'`,
 * `access_token=…`, `client_secret: …`: the value goes, the name stays. A value's
 * JSON-escaped slashes (`\/`) are part of it. One forward pass.
 */
export function scrubTokenFields(text) {
  const source = String(text == null ? '' : text);
  let out = '';
  let last = 0;
  TOKEN_FIELD_PATTERN.lastIndex = 0;
  let match;
  while ((match = TOKEN_FIELD_PATTERN.exec(source))) {
    const start = match.index;
    const keyEnd = start + match[0].length;
    if (start > 0 && isWordCode(source.charCodeAt(start - 1))) continue;
    if (keyEnd < source.length && isWordCode(source.charCodeAt(keyEnd))) continue;
    let i = skipSpaces(source, skipQuotes(source, keyEnd));
    if (source[i] !== ':' && source[i] !== '=') continue;
    i = skipQuotes(source, skipSpaces(source, i + 1));
    const valueStart = i;
    while (i < source.length) {
      const code = source.charCodeAt(i);
      if (code === BACKSLASH) {
        let j = i;
        while (j < source.length && source.charCodeAt(j) === BACKSLASH) j += 1;
        if (j < source.length && source.charCodeAt(j) === SLASH) { i = j + 1; continue; }
        break;
      }
      if (!isValueCode(code)) break;
      i += 1;
    }
    if (i === valueStart) continue;
    out += source.slice(last, valueStart) + AGY_REDACTED;
    last = i;
    TOKEN_FIELD_PATTERN.lastIndex = i;
  }
  return last === 0 ? source : out + source.slice(last);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A pattern for the pasted code with any of its characters percent-encoded,
 * in upper or lower case hex (`%2F` and `%2f`), as a browser or a log may
 * write it. Characters encodeURIComponent leaves alone match only themselves.
 */
export function encodedCodePattern(code) {
  let source = '';
  for (const char of String(code)) {
    const encoded = encodeURIComponent(char);
    if (encoded === char) {
      source += escapeRegExp(char);
      continue;
    }
    const percent = encoded.match(/%[0-9A-F]{2}/g).map((byte) => `%[${byte[1]}${byte[1].toLowerCase()}][${byte[2]}${byte[2].toLowerCase()}]`).join('');
    source += `(?:${escapeRegExp(char)}|${percent})`;
  }
  return new RegExp(source, 'g');
}

/**
 * `text` without credentials, Google codes and tokens, or token fields.
 * @param {string} text
 * @param {string} [code] the code the owner pasted, if any
 * @param {{ links?: 'keep' | 'remove' }} [opts] links are removed unless
 *   'keep' is asked for by name (any other value removes them)
 */
export function scrubAgyText(text, code = '', { links = 'remove' } = {}) {
  const pasted = String(code == null ? '' : code).trim();
  let output = scrubSecrets(String(text == null ? '' : text), pasted);
  if (pasted.length >= 4) output = output.replace(encodedCodePattern(pasted), AGY_REDACTED);
  for (const pattern of GOOGLE_PATTERNS) output = output.replace(pattern, AGY_REDACTED);
  output = output.replace(QUERY_PATTERN, `$1${AGY_REDACTED}`);
  output = scrubTokenFields(output);
  output = output.replace(BEARER_PATTERN, `$1 ${AGY_REDACTED}`);
  return links === 'keep' ? output : output.replace(URL_PATTERN, AGY_LINK_REMOVED);
}

// Absolute paths in an error OAR shows (a failed link, a missing folder): a
// path keeps only its last part, and only when at least three parts lead to
// it, so a home folder or a user name never reaches the page. Quoted paths go
// first, whole (Windows user folders may hold a space); then bare POSIX,
// drive and UNC paths, also right after a colon ("open:/…") or as a file://
// link. Inside a path an apostrophe between letters ("o'name") and up to
// eight spaces belong to it when the word after them goes on to a slash
// ("Dev  Person/"), or is a capitalised last part that ends the text or comes
// before : , ; ) or a quote ("C:\Users\Dev Person: denied"). A match only
// ever grows: no rule ends a path early, since a folder name may hold
// ". " or ": " ("J. Doe"), so prose with a slash right after a path may be
// taken with it. Only a lone slash word ("run /login first") is shown: a
// slash command, and one part says nothing of a home folder.
// Linear: the alternatives inside a path share no character, and each
// lookaround is fixed or bounded (255 + 8).
const QUOTED_PATH_PATTERN = /(['"])((?:file:\/\/)?(?:[A-Za-z]:[\\/]|\\\\|\/)(?:[^'"\r\n]|(?<=\w)'(?=\w)){0,4096})\1/g;
const PATH_PART = String.raw`[^\s'"<>()[\]{},;\\/]`;
const BARE_PATH_PATTERN = new RegExp(String.raw`(?<![\w./\\~…-])(?:file:\/\/)?(?:[A-Za-z]:[\\/]|\\\\|\/(?!\/))`
  + String.raw`(?:[^\s'"<>()[\]{},;]|(?<=\w)'(?=\w)| (?= {0,7}(?:${PATH_PART}{1,255}[\\/]|[A-Z][^\s'"<>()[\]{},;\\/:]{0,254}(?:[:,;)'"]|$)))){1,4096}`, 'g');
// The one-space rule alone: a joined match shows its last part only when the
// text scrubbed with this rule shows that name as a whole part (two short
// paths with spaces between them show nothing).
const NARROW_PATH_PATTERN = /(?<![\w./\\~…-])(?:file:\/\/)?(?:[A-Za-z]:[\\/]|\\\\|\/(?!\/))(?:[^\s'"<>()[\]{},;]|(?<=\w)'(?=\w)| (?=[^\s'"<>()[\]{},;\\/]{1,255}[\\/])){1,4096}/g;
const SLASH_COMMAND = /^\/[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const AGY_PATH_HIDDEN = '…';

function shortPath(value) {
  const parts = value.replace(/^file:\/\//, '').split(/[\\/]+/).filter((part) => part && !/^[A-Za-z]:$/.test(part));
  return parts.length >= 3 ? `${AGY_PATH_HIDDEN}/${parts.at(-1)}` : AGY_PATH_HIDDEN;
}

/**
 * `text` with every absolute path cut down to its last part.
 * @param {string} text
 */
export function scrubAgyPaths(text) {
  return String(text == null ? '' : text)
    .replace(QUOTED_PATH_PATTERN, (_, quote, value) => `${quote}${shortPath(value)}${quote}`)
    // A colon or full stop that ends the match is the prose's, not the path's.
    .replace(BARE_PATH_PATTERN, (value) => {
      const tail = /[:.]{1,8}$/.exec(value)?.[0] || '';
      const path = value.slice(0, value.length - tail.length);
      if (SLASH_COMMAND.test(path)) return value;
      const short = shortPath(path);
      if (short === AGY_PATH_HIDDEN) return `${short}${tail}`;
      const narrow = path.replace(NARROW_PATH_PATTERN, (part) => shortPath(part));
      return hasWholePart(narrow, short.slice(AGY_PATH_HIDDEN.length + 1)) ? `${short}${tail}` : `${AGY_PATH_HIDDEN}${tail}`;
    });
}

function isPartEdge(text, i) {
  return i < 0 || i >= text.length || /[\s\\/]/.test(text[i]);
}

// `name` stands in `text` as a whole part: a slash, backslash, white space or
// an end of the text on each side of it, never inside a longer name.
function hasWholePart(text, name) {
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    if (isPartEdge(text, at - 1) && isPartEdge(text, at + name.length)) return true;
  }
  return false;
}

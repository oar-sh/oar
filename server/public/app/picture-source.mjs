// Which one address a <picture>, an <img srcset> or a <video>/<audio> with
// <source> children shows in a file preview. The sanitiser (router.js,
// sanitizePreviewHtml) emits that address as a plain src and drops srcset,
// sizes and every <source>, so the browser never picks on its own: the theme
// is OAR's own, and every load goes through the same checks as a src.

// Parts of a picture, a video or audio, or a srcset past these are ignored
// (a crafted file could list thousands), and a longer media query does not
// match.
export const MAX_PICTURE_SOURCES = 8;
export const MAX_MEDIA_SOURCES = 8;
export const MAX_SRCSET_CANDIDATES = 8;
export const MAX_MEDIA_QUERY_LENGTH = 512;

// A w descriptor is read as a density against this width in CSS pixels, about
// the preview's column, so the pick does not depend on the layout.
export const NOMINAL_SLOT_WIDTH = 800;

// Image types every current browser shows; a <source type> outside it is passed by.
const SUPPORTED_IMAGE_TYPES = new Set([
  'image/apng', 'image/avif', 'image/bmp', 'image/gif', 'image/jpeg', 'image/jpg', 'image/png',
  'image/svg+xml', 'image/webp', 'image/x-icon', 'image/vnd.microsoft.icon',
]);

let environment = {};

// Tests (and a DOM without them) set these; null brings back the default.
// matchMedia(query) → { matches }, canPlayType(media, type) → '' | 'maybe' | 'probably'.
export function configurePictureEnvironment(overrides = {}) {
  environment = { ...environment, ...overrides };
}

function currentMatchMedia() {
  if (typeof environment.matchMedia === 'function') return environment.matchMedia;
  const fromWindow = globalThis.window?.matchMedia;
  return typeof fromWindow === 'function' ? (query) => fromWindow.call(globalThis.window, query) : null;
}

function currentDevicePixelRatio() {
  const value = Number(environment.devicePixelRatio ?? globalThis.window?.devicePixelRatio);
  return Number.isFinite(value) && value > 0 ? value : 1;
}

// OAR's own theme (settings-modal.js): data-theme="light", else dark. Never the OS.
function currentTheme() {
  return globalThis.document?.documentElement?.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

// Whether an address is data: once its leading C0 controls and spaces are
// gone (the browser's URL parser strips those) and every Unicode space and
// byte order mark (String#trim, as the sanitiser trims a src).
export function isDataUrl(url) {
  return /^[\u0000-\u0020\s]*data:/i.test(String(url ?? ''));
}

const isSrcsetSpace = (char) => char === ' ' || char === '\t' || char === '\n' || char === '\f' || char === '\r';
const FLOAT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const NON_NEGATIVE_INTEGER = /^\d+$/;

// A candidate's descriptors per the HTML standard; null when one is invalid
// or repeated (the candidate is dropped).
function parseDescriptors(descriptors) {
  let width;
  let density;
  let height;
  for (const descriptor of descriptors) {
    const unit = descriptor.slice(-1);
    const number = descriptor.slice(0, -1);
    if (unit === 'w') {
      if (width !== undefined || density !== undefined || !NON_NEGATIVE_INTEGER.test(number)) return null;
      width = Number(number);
      if (width === 0) return null;
    } else if (unit === 'x') {
      if (width !== undefined || density !== undefined || height !== undefined || !FLOAT.test(number)) return null;
      density = Number(number);
      if (!Number.isFinite(density) || density < 0) return null;
    } else if (unit === 'h') {
      if (height !== undefined || density !== undefined || !NON_NEGATIVE_INTEGER.test(number)) return null;
      height = Number(number);
      if (height === 0) return null;
    } else {
      return null;
    }
  }
  if (height !== undefined && width === undefined) return null;
  return { width, density };
}

// A URL without its trailing commas, read from the end: one step per comma.
// Not /,+$/, which is quadratic on a long run of commas inside a URL.
export function withoutTrailingCommas(url) {
  let end = url.length;
  while (end > 0 && url[end - 1] === ',') end -= 1;
  return url.slice(0, end);
}

/**
 * The WHATWG "parse a srcset attribute" algorithm: a URL is a run of
 * non-space characters (commas inside it stay), trailing commas end it, and
 * the descriptor tokenizer knows parentheses. A candidate with an invalid or
 * repeated descriptor is dropped, a data: one too. Only the first
 * MAX_SRCSET_CANDIDATES candidates are looked at.
 * Returns [{ url, width?, density? }].
 */
export function parseSrcset(value) {
  const input = String(value || '');
  const candidates = [];
  let position = 0;
  let seen = 0;
  while (seen < MAX_SRCSET_CANDIDATES) {
    while (position < input.length && (isSrcsetSpace(input[position]) || input[position] === ',')) position += 1;
    if (position >= input.length) break;
    const urlStart = position;
    while (position < input.length && !isSrcsetSpace(input[position])) position += 1;
    let url = input.slice(urlStart, position);
    const descriptors = [];
    if (url.endsWith(',')) {
      url = withoutTrailingCommas(url);
    } else {
      while (position < input.length && isSrcsetSpace(input[position])) position += 1;
      let current = '';
      let state = 'descriptor';
      for (;;) {
        const char = input[position];
        if (char === undefined) {
          if (current) descriptors.push(current);
          break;
        }
        if (state === 'descriptor') {
          if (isSrcsetSpace(char)) {
            if (current) {
              descriptors.push(current);
              current = '';
              state = 'after';
            }
          } else if (char === ',') {
            position += 1;
            if (current) descriptors.push(current);
            break;
          } else {
            current += char;
            if (char === '(') state = 'parens';
          }
        } else if (state === 'parens') {
          current += char;
          if (char === ')') state = 'descriptor';
        } else if (!isSrcsetSpace(char)) {
          state = 'descriptor';
          continue;
        }
        position += 1;
      }
    }
    seen += 1;
    const parsed = parseDescriptors(descriptors);
    if (!parsed || isDataUrl(url)) continue;
    candidates.push({ url, ...(parsed.width !== undefined ? { width: parsed.width } : {}), ...(parsed.density !== undefined ? { density: parsed.density } : {}) });
  }
  return candidates;
}

/**
 * One candidate's URL, or '': the smallest density at or above the device
 * pixel ratio, else the largest. A w descriptor counts as width /
 * NOMINAL_SLOT_WIDTH, no descriptor as 1x; on a tie the first one wins.
 */
export function pickSrcsetCandidate(candidates, devicePixelRatio = currentDevicePixelRatio()) {
  let atOrAbove = null;
  let largest = null;
  for (const candidate of candidates) {
    const density = candidate.width !== undefined ? candidate.width / NOMINAL_SLOT_WIDTH : (candidate.density ?? 1);
    if (density >= devicePixelRatio && (!atOrAbove || density < atOrAbove.density)) atOrAbove = { url: candidate.url, density };
    if (!largest || density > largest.density) largest = { url: candidate.url, density };
  }
  return (atOrAbove || largest)?.url || '';
}

// Splits on `separator` (a sticky regular expression) outside parentheses.
// Inside a run of whitespace it is tried only at the run's start, so a long
// run is scanned once, not once per position.
export function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(') depth += 1;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && !(/\s/.test(char) && /\s/.test(text[index - 1] || ''))) {
      separator.lastIndex = index;
      const match = separator.exec(text);
      if (match) {
        parts.push(text.slice(start, index));
        index += match[0].length - 1;
        start = index + 1;
      }
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim());
}

const COLOR_SCHEME_FEATURE = /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/;

function mediaQueryPartMatches(query) {
  // Under not, or inside or, a colour scheme cannot be answered on its own.
  if (/^not\b/i.test(query) && /prefers-color-scheme/i.test(query)) return false;
  const rest = [];
  for (const part of splitTopLevel(query, /\s+and\s+/iy)) {
    const scheme = COLOR_SCHEME_FEATURE.exec(part.toLowerCase());
    if (scheme) {
      if (scheme[1] !== currentTheme()) return false;
    } else if (/prefers-color-scheme/i.test(part)) {
      return false;
    } else {
      rest.push(part);
    }
  }
  if (!rest.length) return true;
  const matchMedia = currentMatchMedia();
  if (!matchMedia) return false;
  try {
    return matchMedia(rest.join(' and '))?.matches === true;
  } catch {
    return false;
  }
}

/**
 * Whether a <source media> matches: empty matches; prefers-color-scheme is
 * answered from OAR's theme; the rest goes to matchMedia. What cannot be
 * evaluated, or is longer than MAX_MEDIA_QUERY_LENGTH, does not match.
 */
export function mediaQueryMatches(media) {
  const raw = String(media ?? '');
  if (raw.length > MAX_MEDIA_QUERY_LENGTH) return false;
  const value = raw.trim();
  if (!value) return true;
  return splitTopLevel(value, /,/y).some((query) => query && mediaQueryPartMatches(query));
}

export function imageTypeSupported(type) {
  const value = String(type ?? '').split(';')[0].trim().toLowerCase();
  return !value || SUPPORTED_IMAGE_TYPES.has(value);
}

// An <img>'s own candidates: its srcset, and its src as 1x when the srcset has
// neither a 1x nor a w candidate (as the browser does).
function imageElementUrl(img) {
  const candidates = parseSrcset(img.getAttribute('srcset'));
  const src = String(img.getAttribute('src') || '').trim();
  if (src && !candidates.some((candidate) => candidate.width !== undefined || (candidate.density ?? 1) === 1)) {
    candidates.push({ url: src, density: 1 });
  }
  return pickSrcsetCandidate(candidates) || src;
}

// The first `limit` <source> children (other elements do not count), walked
// so that the rest of a long list is never visited. In a <picture> the walk
// ends at the <img> it picks for: the browser ignores a <source> after it.
function firstSources(parent, limit, until = null) {
  const sources = [];
  for (let child = parent.firstElementChild; child && sources.length < limit; child = child.nextElementSibling) {
    if (child === until) break;
    if (child.tagName === 'SOURCE') sources.push(child);
  }
  return sources;
}

/**
 * The address a <picture> (its first matching <source> before its <img>,
 * else the <img>) or a lone <img> shows. '' when there is none. The picture
 * counts only when it is the img's parent, as in the browser: an img inside
 * another element of the picture stands alone.
 */
export function pictureUrl(img, picture = null) {
  const sources = picture && img.parentElement === picture ? firstSources(picture, MAX_PICTURE_SOURCES, img) : [];
  for (const source of sources) {
    if (!mediaQueryMatches(source.getAttribute('media')) || !imageTypeSupported(source.getAttribute('type'))) continue;
    const url = pickSrcsetCandidate(parseSrcset(source.getAttribute('srcset')));
    if (url) return url;
  }
  return imageElementUrl(img);
}

/**
 * The <source src> a <video> or <audio> without its own src plays: the first
 * whose type it can play (no type counts as playable), else the first with a
 * src. Only the first MAX_MEDIA_SOURCES <source> children are looked at.
 */
export function mediaSourceUrl(media) {
  const sources = firstSources(media, MAX_MEDIA_SOURCES)
    .filter((source) => String(source.getAttribute('src') || '').trim());
  const canPlay = (type) => {
    if (!type) return true;
    try {
      if (typeof environment.canPlayType === 'function') return Boolean(environment.canPlayType(media, type));
      return typeof media.canPlayType === 'function' && Boolean(media.canPlayType(type));
    } catch {
      return false;
    }
  };
  const playable = sources.find((source) => canPlay(String(source.getAttribute('type') || '').trim()));
  return String((playable || sources[0])?.getAttribute('src') || '');
}

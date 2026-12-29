// Links in card text: the http:// and https:// URLs of a question card's
// question, details and notes become links that open in a new tab. The one
// place that finds them, for the question cards of a session and the Inbox.
//
// Card text is written by agents, some on other relays. Nothing of it is ever
// parsed as markup: the text goes into text nodes, and a link is an <a> made
// with createElement whose href is set only after `new URL()` accepted the run
// as http: or https:. Every other scheme stays text.
//
// Where a URL ends: at white space, a control character, or one of < > " `.
// Then trailing punctuation is taken off (. , ; : ! ? ' and closing quotes),
// and a closing ) ] } is taken off unless the URL holds an opening one of its
// kind that it closes: "(see https://example.com/a)" links up to "a", and
// "https://example.com/wiki/Lock_(computing)" keeps its bracket.
//
// The scan is linear in the text length and uses no regular expression: it
// jumps from one "://" to the next with indexOf, looks at most five characters
// back for the scheme, and reads a run once, from the scheme to its end; the
// search goes on behind the run. A run longer than MAX_URL_CHARS stays text.

/** The longest run that becomes a link; a longer one stays text. */
export const MAX_URL_CHARS = 2048;
/** The class of every link made here. */
export const CARD_LINK_CLASS = 'card-link';
// Read against a card's background in both themes (the browser's own link
// blue does not on the dark one); a long URL wraps instead of widening the card.
export const CARD_LINK_CSS = `
  .${CARD_LINK_CLASS} { color: var(--accent); overflow-wrap: anywhere; }
  .${CARD_LINK_CLASS}:visited { color: var(--accent); }
`;
const STYLE_ID = 'card-link-style';
const SLOT_ATTR = 'data-card-link-slot';

const SCHEMES = ['https', 'http'];
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const TRAILING = new Set(['.', ',', ';', ':', '!', '?', '\'', '"', '\u2019', '\u201d', '\u00bb', '\u203a']);
const CLOSERS = new Map([[')', '('], [']', '['], ['}', '{']]);

/** A character that ends a URL run: white space, controls, bidi marks, < > " `. */
function endsRun(code) {
  if (code <= 0x20) return true;
  if (code === 0x22 || code === 0x3c || code === 0x3e || code === 0x60) return true;
  if (code < 0x7f) return false;
  if (code <= 0xa0) return true;
  if (code === 0x1680 || code === 0x3000 || code === 0xfeff) return true;
  if (code >= 0x2000 && code <= 0x200f) return true;
  return code >= 0x2028 && code <= 0x202f || code >= 0x205f && code <= 0x2069;
}

/** A character a scheme name may hold: the scheme must not continue one to its left. */
function schemeChar(code) {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
    || code === 0x2b || code === 0x2d || code === 0x2e;
}

/** Where the scheme before the "://" at `at` starts, or -1 when it is not http or https. */
function schemeStart(text, at, from) {
  for (const scheme of SCHEMES) {
    const start = at - scheme.length;
    if (start < from) continue;
    if (text.slice(start, at).toLowerCase() !== scheme) continue;
    if (start > 0 && schemeChar(text.charCodeAt(start - 1))) continue;
    return start;
  }
  return -1;
}

/** The end of the URL in text[start, end) once trailing punctuation is off. */
function trimmedEnd(text, start, end, work) {
  const open = new Map([['(', 0], ['[', 0], ['{', 0]]);
  const closed = new Map([['(', 0], ['[', 0], ['{', 0]]);
  for (let i = start; i < end; i += 1) {
    const ch = text[i];
    if (open.has(ch)) open.set(ch, open.get(ch) + 1);
    else if (CLOSERS.has(ch)) closed.set(CLOSERS.get(ch), closed.get(CLOSERS.get(ch)) + 1);
  }
  work.steps += end - start;
  let stop = end;
  while (stop > start) {
    work.steps += 1;
    const ch = text[stop - 1];
    if (TRAILING.has(ch)) {
      stop -= 1;
      continue;
    }
    const opener = CLOSERS.get(ch);
    if (opener && closed.get(opener) > open.get(opener)) {
      closed.set(opener, closed.get(opener) - 1);
      stop -= 1;
      continue;
    }
    break;
  }
  return stop;
}

/** The href of a run that parses as an http: or https: URL with a host, else ''. */
export function safeHttpHref(raw) {
  let url = null;
  try {
    url = new URL(String(raw ?? ''));
  } catch {
    return '';
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol) || !url.hostname) return '';
  return url.href;
}

/**
 * `text` cut into its parts, in order: `{ text }` for plain text and
 * `{ text, href }` for a URL. The parts' texts joined are `text` again,
 * character for character. `work.steps` counts the characters looked at.
 */
export function splitLinks(text, work = { steps: 0 }) {
  const source = String(text ?? '');
  const parts = [];
  let plainFrom = 0;
  let searchFrom = 0;
  work.steps = Number(work.steps) || 0;
  while (searchFrom < source.length) {
    const at = source.indexOf('://', searchFrom);
    if (at < 0) break;
    work.steps += 1;
    const start = schemeStart(source, at, searchFrom);
    if (start < 0) {
      searchFrom = at + 3;
      continue;
    }
    let end = at + 3;
    while (end < source.length && !endsRun(source.charCodeAt(end))) end += 1;
    work.steps += end - at;
    // Nothing behind this run is read twice: the search goes on at its end.
    searchFrom = end;
    if (end - start > MAX_URL_CHARS) continue;
    const stop = trimmedEnd(source, start, end, work);
    const raw = source.slice(start, stop);
    const href = safeHttpHref(raw);
    if (!href) continue;
    if (start > plainFrom) parts.push({ text: source.slice(plainFrom, start) });
    parts.push({ text: raw, href });
    plainFrom = stop;
  }
  if (plainFrom < source.length) parts.push({ text: source.slice(plainFrom) });
  return parts;
}

function addLinkStyle(doc) {
  if (!doc?.head || doc.getElementById?.(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CARD_LINK_CSS;
  doc.head.append(style);
}

/** The link of a URL part: its text as written, opening in a new tab. */
export function buildLink(doc, part) {
  const link = doc.createElement('a');
  link.className = CARD_LINK_CLASS;
  link.textContent = part.text;
  link.href = part.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  addLinkStyle(doc);
  return link;
}

/** Appends `text` to `node`: text nodes, and a link per URL. Returns `node`. */
export function appendLinkedText(doc, node, text) {
  for (const part of splitLinks(text)) {
    node.append(part.href ? buildLink(doc, part) : doc.createTextNode(part.text));
  }
  return node;
}

/**
 * For a view that writes its card as one HTML string: `text` as HTML, its
 * plain runs through `renderText` (which escapes them) and an empty slot per
 * URL, whose part is pushed onto `links`. fillLinkSlots puts the links in.
 */
export function linkSlotsHtml(text, renderText, links) {
  let html = '';
  for (const part of splitLinks(text)) {
    if (!part.href) {
      html += renderText(part.text);
      continue;
    }
    html += `<span ${SLOT_ATTR}="${links.length}"></span>`;
    links.push(part);
  }
  return html;
}

/** Replaces every slot under `root` with the link of its part. */
export function fillLinkSlots(root, links, doc = root?.ownerDocument) {
  for (const slot of root?.querySelectorAll?.(`[${SLOT_ATTR}]`) || []) {
    const part = links[Number(slot.getAttribute(SLOT_ATTR))];
    if (part?.href) slot.replaceWith(buildLink(doc, part));
    else slot.remove();
  }
}

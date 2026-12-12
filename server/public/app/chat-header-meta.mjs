// The chips of the chat title's meta row (origin, relay chips, folder, usage)
// come with a long and a short label: the long one on a desktop, the short
// one on a phone. CSS picks (index.html, .chat-meta-long / .chat-meta-short).
// The row sits on the title's row when it fits there, else on a row of its
// own (applyChatMetaInline, run by the header fit in bootstrap.js). Only
// applyChatMetaInline touches elements, the ones it is given.

import {
  HEADER_META_CWD_MIN_REM,
  HEADER_META_INLINE_CLASS,
  resolveHeaderMetaInline,
} from './header-priority-actions.mjs';

/** The custom property on #chat-header: the least width the inline chips keep. */
export const CHAT_META_INLINE_MIN_PROPERTY = '--chat-meta-inline-min';

/**
 * Measures the shown chips of `header`'s #chat-title-meta and sets
 * #chat-header.chat-meta-inline when they fit into `room`, the width the
 * title's row leaves after ☰, the title's minimum, the inline actions and ︙
 * (resolveHeaderMetaInline). Phone landscape hides the row: never inline.
 * Returns the width the chips take on the title's row, the gap before them
 * included (0 on a row of their own).
 */
export function applyChatMetaInline(header, { room, phoneLandscape = false } = {}) {
  const meta = header?.querySelector?.('#chat-title-meta');
  if (!meta) return 0;
  const view = header.ownerDocument?.defaultView;
  const gap = parseFloat(view?.getComputedStyle(meta).columnGap) || 0;
  const rootFont = parseFloat(view?.getComputedStyle(header.ownerDocument.documentElement).fontSize) || 16;
  const chips = [];
  let cwd = 0;
  for (const child of meta.children) {
    if (child.hidden || !child.getClientRects().length) continue;
    // The folder may show shortened: its full width is its scroll width.
    if (child.id === 'chat-title-cwd') cwd = Math.ceil(child.scrollWidth);
    else chips.push(Math.ceil(child.getBoundingClientRect().width));
  }
  const decision = phoneLandscape ? { inline: false, width: 0 } : resolveHeaderMetaInline({
    room: Number(room) - gap,
    chips,
    cwd,
    cwdMin: HEADER_META_CWD_MIN_REM * rootFont,
    gap,
    wasInline: header.classList.contains(HEADER_META_INLINE_CLASS),
  });
  header.classList.toggle(HEADER_META_INLINE_CLASS, decision.inline);
  if (decision.inline) header.style.setProperty(CHAT_META_INLINE_MIN_PROPERTY, `${decision.width}px`);
  else header.style.removeProperty(CHAT_META_INLINE_MIN_PROPERTY);
  // On a row of its own the row reaches the header's right edge, under the
  // banner and the icons too, not only the title's width (index.html).
  const rowWidth = decision.inline || phoneLandscape ? 0 : metaRowWidth(header, meta, view);
  if (rowWidth > 0) header.style.setProperty(CHAT_META_ROW_WIDTH_PROPERTY, `${rowWidth}px`);
  else header.style.removeProperty(CHAT_META_ROW_WIDTH_PROPERTY);
  return decision.inline ? decision.width + gap : 0;
}

/** The custom property on #chat-header: the meta row's width on a row of its own. */
export const CHAT_META_ROW_WIDTH_PROPERTY = '--chat-meta-row-width';

/**
 * From the row's left edge to the header's right content edge, in whole px
 * (rounded down, so the row never reaches past it); 0 when either cannot be
 * measured (a hidden row).
 */
export function chatMetaRowWidth({ headerRight, paddingRight = 0, borderRight = 0, rowLeft }) {
  const right = Number(headerRight) - (Number(paddingRight) || 0) - (Number(borderRight) || 0);
  const width = Math.floor(right - Number(rowLeft));
  return Number.isFinite(width) && width > 0 ? width : 0;
}

function metaRowWidth(header, meta, view) {
  if (typeof meta.getBoundingClientRect !== 'function' || typeof header.getBoundingClientRect !== 'function') return 0;
  if (!meta.getClientRects?.().length) return 0;
  const style = view?.getComputedStyle(header);
  return chatMetaRowWidth({
    headerRight: header.getBoundingClientRect().right,
    paddingRight: parseFloat(style?.paddingRight),
    borderRight: parseFloat(style?.borderRightWidth),
    rowLeft: meta.getBoundingClientRect().left,
  });
}

export const CHAT_META_LONG_CLASS = 'chat-meta-long';
export const CHAT_META_SHORT_CLASS = 'chat-meta-short';

/** Both labels; the arguments are HTML the caller already escaped. */
export function chatMetaLabelHtml(longHtml, shortHtml) {
  return `<span class="${CHAT_META_LONG_CLASS}">${longHtml}</span><span class="${CHAT_META_SHORT_CLASS}">${shortHtml}</span>`;
}

/**
 * The last folder name of a path, for the phone's folder chip:
 * "/home/dev/sample-repo/" → "sample-repo", "C:\\work\\api" → "api". A root
 * ("/", "C:\\") is kept whole; '' for nothing.
 */
export function cwdFolderName(path) {
  const raw = String(path ?? '').trim();
  if (!raw) return '';
  const trimmed = raw.replace(/[\\/]+$/, '');
  if (!trimmed) return raw.slice(0, 1);
  if (/^[A-Za-z]:$/.test(trimmed)) return raw;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : raw;
}

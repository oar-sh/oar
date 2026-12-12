import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHAT_META_INLINE_MIN_PROPERTY,
  CHAT_META_LONG_CLASS,
  CHAT_META_ROW_WIDTH_PROPERTY,
  CHAT_META_SHORT_CLASS,
  applyChatMetaInline,
  chatMetaLabelHtml,
  chatMetaRowWidth,
  cwdFolderName,
} from './chat-header-meta.mjs';
import { HEADER_META_INLINE_CLASS } from './header-priority-actions.mjs';

test('a meta label carries a long and a short span, in that order', () => {
  assert.equal(
    chatMetaLabelHtml('via agent · “docs pass”', '↗ docs pass'),
    `<span class="${CHAT_META_LONG_CLASS}">via agent · “docs pass”</span><span class="${CHAT_META_SHORT_CLASS}">↗ docs pass</span>`,
  );
});

test('the folder chip is the last folder name of a path', () => {
  // platform-agnostic: display strings only, never resolved as paths.
  assert.equal(cwdFolderName('/home/dev/sample-repo'), 'sample-repo');
  assert.equal(cwdFolderName('/home/dev/sample-repo/'), 'sample-repo');
  assert.equal(cwdFolderName('  /home/dev/sample-repo  '), 'sample-repo');
  assert.equal(cwdFolderName('C:\\Users\\dev\\api'), 'api');
  assert.equal(cwdFolderName('C:\\Users\\dev\\api\\'), 'api');
  assert.equal(cwdFolderName('\\\\fileserver\\share\\proj'), 'proj');
  assert.equal(cwdFolderName('~/work'), 'work');
  assert.equal(cwdFolderName('sample-repo'), 'sample-repo');
});

test('a root stays whole, and nothing gives nothing', () => {
  assert.equal(cwdFolderName('/'), '/');
  assert.equal(cwdFolderName('C:\\'), 'C:\\');
  assert.equal(cwdFolderName('C:/'), 'C:/');
  assert.equal(cwdFolderName(''), '');
  assert.equal(cwdFolderName(null), '');
  assert.equal(cwdFolderName(undefined), '');
});

// A header with a meta row of chips: { id, width, hidden, scrollWidth }.
function fakeHeader(chips, { gap = '8px', rootFont = '16px', inline = false } = {}) {
  const classes = new Set(inline ? [HEADER_META_INLINE_CLASS] : []);
  const props = new Map();
  const children = chips.map((chip) => ({
    id: chip.id || '',
    hidden: !!chip.hidden,
    scrollWidth: chip.scrollWidth ?? chip.width,
    getClientRects: () => (chip.hidden || !chip.width ? [] : [{}]),
    getBoundingClientRect: () => ({ width: chip.width }),
  }));
  const meta = { children };
  const documentElement = {};
  const view = { getComputedStyle: (el) => (el === meta ? { columnGap: gap } : { fontSize: rootFont }) };
  const header = {
    ownerDocument: { defaultView: view, documentElement },
    querySelector: (selector) => (selector === '#chat-title-meta' ? meta : null),
    classList: {
      contains: (name) => classes.has(name),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
    },
    style: {
      setProperty: (name, value) => props.set(name, value),
      removeProperty: (name) => props.delete(name),
    },
  };
  return { header, classes, props };
}

test('applyChatMetaInline puts the chips on the title row when they fit and sets their least width', () => {
  // Watching 120, schedules 90, the folder 400 counted at 6rem = 96; gaps 8: 322.
  const chips = [{ id: 'chat-title-relay-events', width: 120 }, { id: 'chat-title-relay-schedules', width: 90 }, { id: 'chat-title-cwd', width: 96, scrollWidth: 400 }];
  const { header, classes, props } = fakeHeader(chips);
  // The room includes the gap before the chips: 322 + 8 + the hysteresis 8.
  assert.equal(applyChatMetaInline(header, { room: 338 }), 330);
  assert.equal(classes.has(HEADER_META_INLINE_CLASS), true);
  assert.equal(props.get(CHAT_META_INLINE_MIN_PROPERTY), '322px');
  // Narrowed below that: the chips take their own row again.
  assert.equal(applyChatMetaInline(header, { room: 300 }), 0);
  assert.equal(classes.has(HEADER_META_INLINE_CLASS), false);
  assert.equal(props.has(CHAT_META_INLINE_MIN_PROPERTY), false);
});

test('applyChatMetaInline skips hidden chips and never puts them inline in phone landscape', () => {
  const { header, classes } = fakeHeader([{ id: 'chat-title-origin', width: 80, hidden: true }, { id: 'chat-title-cwd', width: 60 }], { inline: true });
  assert.equal(applyChatMetaInline(header, { room: 100 }), 68);
  assert.equal(classes.has(HEADER_META_INLINE_CLASS), true);
  assert.equal(applyChatMetaInline(header, { room: 900, phoneLandscape: true }), 0);
  assert.equal(classes.has(HEADER_META_INLINE_CLASS), false);
  assert.equal(applyChatMetaInline(null, { room: 900 }), 0);
});

test('chatMetaRowWidth: from the row to the header content edge, whole px, 0 when unmeasured', () => {
  assert.equal(chatMetaRowWidth({ headerRight: 1280, paddingRight: 18, borderRight: 0, rowLeft: 430 }), 832);
  assert.equal(chatMetaRowWidth({ headerRight: 900.6, paddingRight: 18, rowLeft: 415 }), 467);
  assert.equal(chatMetaRowWidth({ headerRight: 0, rowLeft: 0 }), 0);
  assert.equal(chatMetaRowWidth({ headerRight: 400, rowLeft: 500 }), 0);
  assert.equal(chatMetaRowWidth({ headerRight: Number.NaN, rowLeft: 0 }), 0);
});

test('applyChatMetaInline sets the own-row width only on a row of its own', () => {
  const chips = [{ id: 'chat-title-relay-events', width: 120 }, { id: 'chat-title-cwd', width: 96, scrollWidth: 400 }];
  const { header, props } = fakeHeader(chips);
  const meta = header.querySelector('#chat-title-meta');
  meta.getClientRects = () => [{}];
  meta.getBoundingClientRect = () => ({ left: 430 });
  header.getBoundingClientRect = () => ({ right: 1280 });
  const view = header.ownerDocument.defaultView;
  const styleOf = view.getComputedStyle;
  view.getComputedStyle = (el) => (el === header ? { paddingRight: '18px', borderRightWidth: '0px' } : styleOf(el));
  // Two lines: the row reaches the header's right content edge.
  assert.equal(applyChatMetaInline(header, { room: 100 }), 0);
  assert.equal(props.get(CHAT_META_ROW_WIDTH_PROPERTY), '832px');
  // Inline: no own-row width.
  assert.ok(applyChatMetaInline(header, { room: 900 }) > 0);
  assert.equal(props.has(CHAT_META_ROW_WIDTH_PROPERTY), false);
  // Phone landscape hides the row: none either.
  applyChatMetaInline(header, { room: 100, phoneLandscape: true });
  assert.equal(props.has(CHAT_META_ROW_WIDTH_PROPERTY), false);
});
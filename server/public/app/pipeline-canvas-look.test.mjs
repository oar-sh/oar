import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { SEGMENT_TYPES } from '../../../shared/pipeline-properties.mjs';
import { SEGMENT_LOOK, SEGMENT_LOOK_CSS, UNKNOWN_LOOK, segmentColour, segmentIcon, segmentLook, typeClass } from './pipeline-canvas.mjs';

const { document: doc } = new JSDOM('<!doctype html><body></body>').window;

// WCAG relative luminance and contrast ratio.
const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('every segment type of the engine has an icon and a colour for both themes', () => {
  assert.deepEqual(Object.keys(SEGMENT_LOOK).sort(), [...SEGMENT_TYPES].sort());
  for (const type of SEGMENT_TYPES) {
    const look = SEGMENT_LOOK[type];
    assert.match(look.icon, /^M/, type);
    assert.match(look.dark, /^#[0-9a-f]{6}$/, type);
    assert.match(look.light, /^#[0-9a-f]{6}$/, type);
    assert.match(SEGMENT_LOOK_CSS, new RegExp(`--seg-${type}: ${look.dark};`));
    assert.match(SEGMENT_LOOK_CSS, new RegExp(`--seg-${type}: ${look.light};`));
  }
  assert.equal(new Set(SEGMENT_TYPES.map((type) => SEGMENT_LOOK[type].icon)).size, SEGMENT_TYPES.length, 'no two types share an icon');
  assert.equal(new Set(SEGMENT_TYPES.map((type) => SEGMENT_LOOK[type].dark)).size, SEGMENT_TYPES.length, 'no two types share a colour');
});

test('each colour keeps 4.5:1 against the card in its theme', () => {
  for (const [type, look] of Object.entries(SEGMENT_LOOK)) {
    assert.ok(contrast(look.dark, '#0d1117') >= 4.5, `${type} dark ${contrast(look.dark, '#0d1117').toFixed(2)}`);
    assert.ok(contrast(look.light, '#ffffff') >= 4.5, `${type} light ${contrast(look.light, '#ffffff').toFixed(2)}`);
  }
});

test('an unknown type gets the plain square and the muted colour; names are made CSS-safe', () => {
  assert.equal(segmentLook('nope'), UNKNOWN_LOOK);
  assert.equal(segmentLook('constructor'), UNKNOWN_LOOK);
  assert.equal(segmentColour('agent'), 'var(--seg-agent)');
  assert.equal(segmentColour('x"y'), 'var(--muted)');
  assert.equal(typeClass('owner_gate'), 'owner_gate');
  assert.equal(typeClass('a b<c>'), 'abc');
  assert.equal(typeClass(undefined), 'unknown');
});

test('the icon as a canvas group or a standalone svg', () => {
  const group = segmentIcon(doc, 'check', { size: 28, x: 10, y: 10 });
  assert.equal(group.tagName, 'g');
  assert.equal(group.getAttribute('transform'), 'translate(10 10) scale(1.75)');
  assert.equal(group.querySelector('path').getAttribute('d'), SEGMENT_LOOK.check.icon);
  const icon = segmentIcon(doc, 'pick', { standalone: true, size: 18 });
  assert.equal(icon.tagName, 'svg');
  assert.equal(icon.getAttribute('class'), 'pipeline-type-icon type-pick');
  assert.equal(icon.getAttribute('aria-hidden'), 'true');
  assert.equal(icon.getAttribute('width'), '18');
});

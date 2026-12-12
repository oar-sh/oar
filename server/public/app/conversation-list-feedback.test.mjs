import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { announceConversationList, flashConversationRow } from './conversation-list-feedback.mjs';

const dom = new JSDOM('<div id="conv-list"><div class="conv-item" data-conversation-id="conv &quot;1&quot;"></div></div><div id="conv-list-announce">old</div>');
globalThis.CSS ??= { escape: (value) => String(value).replace(/["\\]/g, '\\$&') };
const documentRef = dom.window.document;

test('announceConversationList empties the region, then says the text on the next frame', () => {
  const frames = [];
  announceConversationList('Moved to Work', { documentRef, frame: (fn) => frames.push(fn) });
  const region = documentRef.getElementById('conv-list-announce');
  assert.equal(region.textContent, '');
  frames.shift()();
  assert.equal(region.textContent, 'Moved to Work');
  announceConversationList('', { documentRef, frame: (fn) => frames.push(fn) });
  assert.equal(frames.length, 0, 'no text, nothing said');
});

test('flashConversationRow flashes the row (an id with quotes too) and takes the flash off again', () => {
  const timers = [];
  flashConversationRow('conv "1"', { documentRef, setTimer: (fn, ms) => timers.push({ fn, ms }) });
  const row = documentRef.querySelector('.conv-item');
  assert.equal(row.classList.contains('conv-drop-flash'), true);
  assert.equal(timers[0].ms, 1200);
  timers[0].fn();
  assert.equal(row.classList.contains('conv-drop-flash'), false);
  flashConversationRow('nope', { documentRef, setTimer: (fn, ms) => timers.push({ fn, ms }) });
  assert.equal(timers.length, 1);
});

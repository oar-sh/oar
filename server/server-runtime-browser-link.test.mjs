import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The browser tool lives in the relay_tool dispatcher: the runtime hands it
// the browser link service and the relay's data folder, where the tool stores
// a result's image for the agent that asked (browser-screenshots.mjs). The
// dispatcher's own test shows the folder is the one images go to.

const source = readFileSync(new URL('./server-runtime.mjs', import.meta.url), 'utf8');

function callBlock(name) {
  const start = source.indexOf(`${name}(`);
  assert.ok(start >= 0, `${name}( is called`);
  let depth = 0;
  for (let index = source.indexOf('(', start); index < source.length; index += 1) {
    if (source[index] === '(') depth += 1;
    if (source[index] === ')') depth -= 1;
    if (depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`${name}( never closes`);
}

test('the dispatcher gets the browser link service and the relay\'s data folder', () => {
  assert.equal((source.match(/\bcreateRemoteRelayDispatcher\(/g) || []).length, 1);
  const block = callBlock('createRemoteRelayDispatcher');
  assert.match(block, /\bbrowserLink: browserLinkService\b/);
  assert.match(block, /\bdataDir: DATA_DIR\b/);
  assert.match(source, /\nconst DATA_DIR = resolveDataDir\(/, 'the folder the relay keeps its data in');
});

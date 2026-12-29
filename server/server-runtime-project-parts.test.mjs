import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// One set of project parts per relay: the relay_tool dispatcher (the agents'
// project actions) and the Inbox routes (the owner's answer) share it, so a
// verification an agent asks for is the one the person answers, and the
// Inbox is told of it by the same service. The routes of the cross-relay
// events get it too: the live activity a paired relay sends lands in the
// store the project page and read_project read.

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

test('the runtime builds the project parts once', () => {
  const calls = source.match(/\bcreateProjectParts\(/g) || [];
  assert.equal(calls.length, 1);
  assert.match(source, /const projectParts = createProjectParts\(\{[^\n]*\bemit: \(\.\.\.a\) => io\.emit\(\.\.\.a\)/, 'the Inbox and the Projects view learn of changes through the socket, with what the event carries');
});

test('the dispatcher, the Inbox routes and the relay event routes get the same object', () => {
  for (const name of ['createRemoteRelayDispatcher', 'registerRelayAskRoutes', 'registerRelayEventRoutes']) {
    const block = callBlock(name);
    assert.equal((block.match(/\bprojects: projectParts\b/g) || []).length, 1, name);
  }
  assert.equal((source.match(/\bprojects: projectParts\b/g) || []).length, 3);
});

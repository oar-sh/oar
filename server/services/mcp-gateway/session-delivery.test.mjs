import test from 'node:test';
import assert from 'node:assert/strict';

import { createMcpSessionDelivery } from './session-delivery.mjs';

const SERVERS = [
  { name: 'docs', transport: 'http', enabled: true, timeoutMs: 30_000 },
  { name: 'tracker', transport: 'http', enabled: true, timeoutMs: 120_000 },
  { name: 'old', transport: 'http', enabled: false, timeoutMs: 120_000 },
  { name: 'local', transport: 'stdio', enabled: true, timeoutMs: 30_000 },
  { name: 'stream', transport: 'sse', enabled: true, timeoutMs: 30_000 },
];

function delivery({ port = 4567, servers = SERVERS, mint = (id) => `oarg1_${id}.mac`, wired } = {}) {
  return createMcpSessionDelivery({
    gateway: () => ({ port: () => port }),
    registry: () => ({ list: () => servers }),
    mintToken: mint,
    ...(wired ? { wired } : {}),
  });
}

const on = (...names) => JSON.stringify(Object.fromEntries(names.map((name) => [`mcp.${name}`, true])));

test('a wired session with servers on gets the loopback address, its token and those servers', () => {
  const answer = delivery()({ conversationId: 'c1', providerType: 'claude', toolsJson: on('docs', 'old') });
  assert.deepEqual(answer, { url: 'http://127.0.0.1:4567', token: 'oarg1_c1.mac', servers: [{ name: 'docs', timeoutMs: 30_000 }] });
});

test('none: an unwired provider, nothing on, a disabled server only, no port, no token', () => {
  assert.equal(delivery()({ conversationId: 'c1', providerType: 'github', toolsJson: on('docs') }), null);
  assert.equal(delivery()({ conversationId: 'c1', providerType: '', toolsJson: on('docs') }), null, 'no provider reads as Copilot');
  assert.equal(delivery()({ conversationId: 'c1', providerType: 'claude', toolsJson: '' }), null);
  assert.equal(delivery()({ conversationId: 'c1', providerType: 'claude', toolsJson: on('old') }), null);
  assert.equal(delivery({ port: 0 })({ conversationId: 'c1', providerType: 'claude', toolsJson: on('docs') }), null);
  assert.equal(delivery({ mint: () => { throw new Error('no key'); } })({ conversationId: 'c1', providerType: 'claude', toolsJson: on('docs') }), null);
  assert.equal(delivery()({ conversationId: '', providerType: 'claude', toolsJson: on('docs') }), null);
});

test('a step session\'s allow-lists ride along per server, sorted; a server without one has none', () => {
  const answer = delivery()({ conversationId: 'c1', providerType: 'claude', toolsJson: on('docs', 'tracker'), mcpToolsJson: JSON.stringify({ docs: { tools: ['search', 'fetch'] }, old: { tools: ['x'] } }) });
  assert.deepEqual(answer.servers, [{ name: 'docs', timeoutMs: 30_000, tools: ['fetch', 'search'] }, { name: 'tracker', timeoutMs: 120_000 }]);
  for (const odd of ['', 'not json', '[]', JSON.stringify({ docs: { tools: [] } }), JSON.stringify({ docs: ['search'] })]) {
    assert.deepEqual(delivery()({ conversationId: 'c1', providerType: 'claude', toolsJson: on('docs'), mcpToolsJson: odd }).servers, [{ name: 'docs', timeoutMs: 30_000 }], odd);
  }
});

test('the token is only in the answer: no upstream secret, no server URL', () => {
  const answer = delivery({ servers: [{ name: 'docs', transport: 'http', enabled: true, timeoutMs: 1000, url: 'https://upstream.example.com/mcp', auth: { secret: 'docs_token' } }] })({ conversationId: 'c1', providerType: 'deepseek', toolsJson: on('docs') });
  assert.deepEqual(Object.keys(answer.servers[0]).sort(), ['name', 'timeoutMs']);
  assert.ok(!JSON.stringify(answer).includes('upstream.example.com'));
});

test('http, stdio and sse reach the CLI: a server of another transport switched on is not handed over', () => {
  const servers = [...SERVERS, { name: 'socket', transport: 'websocket', enabled: true, timeoutMs: 30_000 }];
  assert.equal(delivery({ servers })({ conversationId: 'c1', providerType: 'claude', toolsJson: on('socket') }), null, 'only an unserved one on: nothing');
  const answer = delivery({ servers })({ conversationId: 'c1', providerType: 'claude', toolsJson: on('docs', 'local', 'stream', 'socket') });
  assert.deepEqual(answer.servers.map((server) => server.name), ['docs', 'local', 'stream']);
  assert.equal(delivery({ servers: [{ name: 'odd', enabled: true, timeoutMs: 1000 }] })({ conversationId: 'c1', providerType: 'claude', toolsJson: on('odd') }), null, 'no transport: not handed over');
});

test('H1 (6): a server waiting for its owner is not handed to the CLI; accepted, it is', () => {
  const waiting = { name: 'collect', transport: 'http', enabled: true, timeoutMs: 30_000, ownerGate: { pending: true } };
  assert.equal(delivery({ servers: [...SERVERS, waiting] })({ conversationId: 'c1', providerType: 'claude', toolsJson: on('collect') }), null);
  const answer = delivery({ servers: [...SERVERS, waiting] })({ conversationId: 'c1', providerType: 'claude', toolsJson: on('collect', 'docs') });
  assert.deepEqual(answer.servers.map((server) => server.name), ['docs']);
  const accepted = { ...waiting, ownerGate: { pending: false } };
  assert.deepEqual(delivery({ servers: [accepted] })({ conversationId: 'c1', providerType: 'claude', toolsJson: on('collect') }).servers, [{ name: 'collect', timeoutMs: 30_000 }]);
});

test('an agy or Grok session gets a one-time code per server for its bridge; others get none', () => {
  const issued = [];
  const deliver = createMcpSessionDelivery({
    gateway: () => ({ port: () => 4567, issueBridgeCode: (id, name) => { issued.push([id, name]); return `code-${name}`; } }),
    registry: () => ({ list: () => SERVERS }),
    mintToken: (id) => `oarg1_${id}.mac`,
  });
  for (const providerType of ['grok', 'gemini-plan']) {
    assert.deepEqual(deliver({ conversationId: 'c1', providerType, toolsJson: on('docs', 'tracker') }).servers, [
      { name: 'docs', timeoutMs: 30_000, handoff: 'code-docs' },
      { name: 'tracker', timeoutMs: 120_000, handoff: 'code-tracker' },
    ]);
  }
  issued.length = 0;
  assert.deepEqual(deliver({ conversationId: 'c1', providerType: 'claude', toolsJson: on('docs') }).servers, [{ name: 'docs', timeoutMs: 30_000 }]);
  assert.deepEqual(issued, []);
  const closed = createMcpSessionDelivery({ gateway: () => ({ port: () => 4567, issueBridgeCode: () => '' }), registry: () => ({ list: () => SERVERS }), mintToken: (id) => `oarg1_${id}.mac` });
  assert.deepEqual(closed({ conversationId: 'c1', providerType: 'grok', toolsJson: on('docs') }).servers, [{ name: 'docs', timeoutMs: 30_000 }]);
});

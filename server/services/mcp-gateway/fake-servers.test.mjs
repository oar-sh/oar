// The two fake MCP servers of this suite: a test must be able to call
// the port a fake listens on with fetch.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { startFakeMcpServer } from '../../../tests/fake-mcp-server.mjs';
import { startFakeMcpSseServer } from '../../../tests/fake-mcp-sse-server.mjs';
import { FETCH_BAD_PORTS } from '../../../tests/helpers/fetchable-port.mjs';

const BAD_PORT = 6000;

/**
 * Makes every server's first listen look as if the system had drawn
 * BAD_PORT: its address says so until the server listens a second time.
 * Returns the ports the servers reported.
 */
function firstDrawIsBad(t) {
  const listens = new WeakMap();
  const reported = [];
  const { listen, address } = net.Server.prototype;
  t.mock.method(net.Server.prototype, 'listen', function listenCounted(...args) {
    listens.set(this, (listens.get(this) || 0) + 1);
    return listen.apply(this, args);
  });
  t.mock.method(net.Server.prototype, 'address', function addressOfDraw() {
    const real = address.call(this);
    if (!real || listens.get(this) !== 1) {
      if (real) reported.push(real.port);
      return real;
    }
    reported.push(BAD_PORT);
    return { ...real, port: BAD_PORT };
  });
  return reported;
}

test('the bad port of this test is one fetch refuses', async () => {
  assert.ok(FETCH_BAD_PORTS.has(BAD_PORT));
  await assert.rejects(fetch(`http://127.0.0.1:${BAD_PORT}/`), (error) => error.cause?.message === 'bad port');
});

test('the HTTP fake: a drawn port fetch refuses is given back, and its url is one fetch calls', async (t) => {
  const reported = firstDrawIsBad(t);
  const fake = await startFakeMcpServer();
  t.after(() => fake.close());
  assert.equal(reported[0], BAD_PORT);
  assert.ok(!FETCH_BAD_PORTS.has(fake.port), `port ${fake.port}`);
  assert.equal(new URL(fake.url).port, String(fake.port));
  const res = await fetch(fake.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(res.status, 200);
  assert.ok((await res.json()).result.tools.some((tool) => tool.name === 'echo'));
  assert.equal(fake.requests.length, 1);
});

test('the SSE fake: a drawn port fetch refuses is given back, and its url is one fetch calls', async (t) => {
  const reported = firstDrawIsBad(t);
  const fake = await startFakeMcpSseServer();
  t.after(() => fake.close());
  assert.equal(reported[0], BAD_PORT);
  assert.ok(!FETCH_BAD_PORTS.has(fake.port), `port ${fake.port}`);
  assert.equal(new URL(fake.url).port, String(fake.port));
  const res = await fetch(fake.url);
  t.after(() => res.body.cancel().catch(() => {}));
  assert.equal(res.status, 200);
  assert.equal(fake.opened(), 1);
});

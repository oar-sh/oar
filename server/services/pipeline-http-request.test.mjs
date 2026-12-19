// The http segment's request: private ranges refused before any connection,
// the socket pinned to the checked address, redirects returned and not
// followed, the 1 MB cap while streaming, and no secret value in any output
// or error. Servers listen on 127.0.0.1, so those tests set allowPrivate;
// the refusals use a fake lookup and never connect.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import { HTTP_LIMITS, HTTP_METHODS, HTTP_STEP_ERRORS, ipv6Hextets, performHttpRequest, privateAddressReason } from './pipeline-http-request.mjs';

async function serve(t, handler) {
  const server = http.createServer(handler);
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  return port;
}

const noConnect = {
  http: { request() { throw new Error('connected'); } },
  https: { request() { throw new Error('connected'); } },
};

test('private, local and reserved ranges; IPv6 that carries IPv4 is checked as IPv4', () => {
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.0.0.8', '192.168.1.1', '198.18.0.1', '198.19.255.255', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'febf::1', 'fec0::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '0:0:0:0:0:ffff:192.168.0.1', '64:ff9b::10.0.0.1', '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '::127.0.0.1',
  ]) assert.notEqual(privateAddressReason(address), null, address);
  for (const address of ['8.8.8.8', '93.184.216.34', '172.32.0.1', '100.128.0.1', '11.0.0.1', '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::808:808', '2a00:1450::1']) {
    assert.equal(privateAddressReason(address), null, address);
  }
  // Each form that embeds an IPv4 address, with the range it is refused for (null: public).
  for (const [address, reason] of [
    ['::ffff:0:127.0.0.1', '127.0.0.0/8'], ['::ffff:0:a00:1', '10.0.0.0/8'], ['::ffff:0:8.8.8.8', null], // SIIT
    ['64:ff9b:1::808:808', '64:ff9b:1::/48'], ['64:ff9b:1:abcd::7f00:1', '64:ff9b:1::/48'], // local-use NAT64, any embedding
    ['2002:7f00:1::', '127.0.0.0/8'], ['2002:a9fe:a9fe::1', '169.254.0.0/16'], ['2002:808:808::1', null], // 6to4
    // Teredo: server 65.54.227.120, client 127.0.0.1 / 192.168.1.1 / 8.8.8.8 (bits flipped); a private server.
    ['2001:0:4136:e378:8000:63bf:80ff:fffe', '127.0.0.0/8'], ['2001:0:4136:e378:8000:63bf:3f57:fefe', '192.168.0.0/16'],
    ['2001:0:4136:e378:8000:63bf:f7f7:f7f7', null], ['2001:0:a00:1::f7f7:f7f7', '10.0.0.0/8'],
  ]) assert.equal(privateAddressReason(address), reason, address);
  assert.equal(privateAddressReason('169.254.169.254'), '169.254.0.0/16');
  assert.equal(privateAddressReason('64:ff9b::a00:1'), '10.0.0.0/8');
  assert.equal(privateAddressReason('not-an-address'), 'not an IP address');
  assert.deepEqual(ipv6Hextets('::ffff:1.2.3.4'), [0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304]);
  assert.deepEqual(ipv6Hextets('64:ff9b::1.2.3.4'), [0x64, 0xff9b, 0, 0, 0, 0, 0x0102, 0x0304]);
  assert.deepEqual(ipv6Hextets('1:2:3:4:5:6:7:8'), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(ipv6Hextets('::ffff:1.2.3'), null);
});

test('every resolved address is checked; one private address refuses the request before any connection', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
  const out = await performHttpRequest({ url: 'https://svc.example.com/x' }, { lookup, transports: noConnect });
  assert.deepEqual(out, {
    ok: false,
    code: HTTP_STEP_ERRORS.privateAddress,
    message: 'svc.example.com resolves to a private address (10.0.0.5); set allow_private: true to allow it',
    details: { address: '10.0.0.5', range: '10.0.0.0/8' },
  });
  for (const address of ['::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe']) {
    const mapped = await performHttpRequest({ url: 'https://svc.example.com/' }, { lookup: async () => [{ address, family: 6 }], transports: noConnect });
    assert.equal(mapped.code, HTTP_STEP_ERRORS.privateAddress, address);
  }
});

test('an IP literal is checked without a lookup, IPv6 in brackets too', async () => {
  const lookup = async () => { throw new Error('looked up'); };
  for (const url of [
    'http://127.0.0.1:9/', 'http://[::1]:9/', 'http://[::ffff:127.0.0.1]/', 'http://[64:ff9b::7f00:1]/', 'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:0:127.0.0.1]/', 'http://[64:ff9b:1::808:808]/', 'http://[2002:7f00:1::]/', 'http://[2001:0:4136:e378:8000:63bf:80ff:fffe]/',
  ]) {
    const out = await performHttpRequest({ url }, { lookup, transports: noConnect });
    assert.equal(out.code, HTTP_STEP_ERRORS.privateAddress, url);
  }
});

test('the socket gets the checked address: the lookup is pinned, both callback forms', async () => {
  const seen = [];
  const transport = {
    request(url, options) {
      options.lookup(url.hostname, { all: true }, (error, list) => seen.push(['all', error, list]));
      options.lookup(url.hostname, {}, (error, address, family) => seen.push(['one', error, address, family]));
      seen.push(['agent', options.agent]);
      const listeners = {};
      return {
        on(name, fn) { listeners[name] = fn; return this; },
        end() { setImmediate(() => listeners.error(Object.assign(new Error('stop'), { code: 'ECONNRESET' }))); },
        destroy() {},
      };
    },
  };
  let calls = 0;
  const lookup = async () => { calls += 1; return calls === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '10.0.0.1', family: 4 }]; };
  const out = await performHttpRequest({ url: 'https://svc.example.com/x' }, { lookup, transports: { http: transport, https: transport } });
  assert.equal(out.code, HTTP_STEP_ERRORS.network);
  assert.equal(calls, 1);
  assert.deepEqual(seen, [['all', null, [{ address: '93.184.216.34', family: 4 }]], ['one', null, '93.184.216.34', 4], ['agent', false]]);
});

test('a real request through the pinned lookup: the name is kept in Host, the socket goes to the checked address', async (t) => {
  let host = null;
  const port = await serve(t, (req, res) => { host = req.headers.host; res.setHeader('content-type', 'application/json'); res.end('{"ok":true,"n":2}'); });
  let calls = 0;
  const lookup = async () => { calls += 1; return [{ address: '127.0.0.1', family: 4 }]; };
  const out = await performHttpRequest({ url: `http://svc.example.test:${port}/x`, allowPrivate: true }, { lookup });
  assert.deepEqual(out, { ok: true, outputs: { status: 200, body: { ok: true, n: 2 } } });
  assert.deepEqual([host, calls], [`svc.example.test:${port}`, 1]);
});

test('a 3xx is returned as it is and not followed', async (t) => {
  let followed = 0;
  const port = await serve(t, (req, res) => {
    if (req.url === '/target') { followed += 1; res.end('target'); return; }
    res.writeHead(302, { location: '/target' });
    res.end('moved');
  });
  const asked = await performHttpRequest({ url: `http://127.0.0.1:${port}/start`, allowPrivate: true, expectStatus: [301, 302] });
  assert.deepEqual(asked, { ok: true, outputs: { status: 302, body: 'moved' } });
  const plain = await performHttpRequest({ url: `http://127.0.0.1:${port}/start`, allowPrivate: true });
  assert.deepEqual([plain.ok, plain.code, plain.message, plain.details], [false, HTTP_STEP_ERRORS.status, 'status 302: moved', { status: 302 }]);
  assert.equal(followed, 0);
});

test('the 1 MB cap aborts while the body streams; a declared length past it is refused at once', async (t) => {
  let streamed = 0;
  let finished = false;
  const port = await serve(t, (req, res) => {
    if (req.url === '/declared') { res.writeHead(200, { 'content-length': String(HTTP_LIMITS.responseMax + 1) }); res.write('x'); return; }
    res.writeHead(200, { 'content-type': 'text/plain' });
    const chunk = Buffer.alloc(64 * 1024, 120);
    const pump = () => {
      while (streamed < 8 * HTTP_LIMITS.responseMax) {
        if (res.destroyed) return;
        streamed += chunk.length;
        if (!res.write(chunk)) { res.once('drain', pump); return; }
      }
      finished = true;
      res.end();
    };
    pump();
  });
  const out = await performHttpRequest({ url: `http://127.0.0.1:${port}/stream`, allowPrivate: true });
  assert.deepEqual([out.ok, out.code], [false, HTTP_STEP_ERRORS.tooLarge]);
  assert.equal(finished, false);
  const declared = await performHttpRequest({ url: `http://127.0.0.1:${port}/declared`, allowPrivate: true });
  assert.deepEqual([declared.ok, declared.code], [false, HTTP_STEP_ERRORS.tooLarge]);
});

test('methods, headers and body: JSON bodies are sent as JSON, a GET sends none, HEAD answers an empty body', async (t) => {
  const got = [];
  const port = await serve(t, (req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => { got.push({ method: req.method, type: req.headers['content-type'] || null, x: req.headers['x-run'] || null, text }); res.end('plain'); });
  });
  const base = `http://127.0.0.1:${port}/`;
  assert.deepEqual((await performHttpRequest({ method: 'post', url: base, headers: { 'X-Run': 'r1' }, body: { a: 1 }, allowPrivate: true })).outputs, { status: 200, body: 'plain' });
  await performHttpRequest({ method: 'PUT', url: base, headers: { 'Content-Type': 'text/plain' }, body: 'hello', allowPrivate: true });
  await performHttpRequest({ method: 'GET', url: base, body: 'ignored', allowPrivate: true });
  assert.deepEqual((await performHttpRequest({ method: 'HEAD', url: base, allowPrivate: true })).outputs, { status: 200, body: '' });
  assert.deepEqual(got, [
    { method: 'POST', type: 'application/json', x: 'r1', text: '{"a":1}' },
    { method: 'PUT', type: 'text/plain', x: null, text: 'hello' },
    { method: 'GET', type: null, x: null, text: '' },
    { method: 'HEAD', type: null, x: null, text: '' },
  ]);
});

test('bad requests are refused before any lookup', async () => {
  const lookup = async () => { throw new Error('looked up'); };
  for (const [request, message] of [
    [{ url: 'ftp://example.com/' }, 'only http: and https: urls are allowed'],
    [{ url: 'not a url' }, 'the url is not a valid URL'],
    [{ url: 'https://user:pw@example.com/' }, 'put credentials in a header, not in the url'],
    [{ url: 'https://example.com/', method: 'TRACE' }, `method TRACE is not one of ${HTTP_METHODS.join(', ')}`],
    [{ url: 'https://example.com/', headers: { 'Bad Name': 'x' } }, 'header Bad Name is not a valid header name'],
    [{ url: 'https://example.com/', headers: { 'X-A': 'a\r\nX-B: b' } }, 'header X-A holds a line break'],
  ]) {
    const out = await performHttpRequest(request, { lookup, transports: noConnect });
    assert.deepEqual([out.ok, out.code, out.message], [false, HTTP_STEP_ERRORS.badRequest, message], JSON.stringify(request));
  }
  const dnsFail = await performHttpRequest({ url: 'https://nowhere.example.com/' }, { lookup: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); }, transports: noConnect });
  assert.deepEqual([dnsFail.code, dnsFail.message], [HTTP_STEP_ERRORS.dns, 'nowhere.example.com could not be resolved (ENOTFOUND)']);
});

test('a timeout ends the request', async (t) => {
  const port = await serve(t, () => {});
  const out = await performHttpRequest({ url: `http://127.0.0.1:${port}/`, allowPrivate: true, timeoutSeconds: 1 });
  assert.deepEqual([out.ok, out.code, out.message], [false, HTTP_STEP_ERRORS.timeout, 'no full answer within 1 s']);
});

test('the DNS lookup counts against the timeout: a lookup that never answers ends as a timeout', async () => {
  const started = Date.now();
  const out = await performHttpRequest({ url: 'https://slow.example.com/', timeoutSeconds: 1 }, { lookup: () => new Promise(() => {}), transports: noConnect });
  assert.deepEqual([out.ok, out.code, out.message], [false, HTTP_STEP_ERRORS.timeout, 'no full answer within 1 s']);
  assert.ok(Date.now() - started < 5000);
});

test('the status excerpt is redacted before it is cut: a value across character 500 leaves no part of it', async (t) => {
  const value = `fake-straddle-${Date.now()}-0123456789`;
  const label = '[secret API_KEY]';
  const port = await serve(t, (req, res) => { res.writeHead(500); res.end(`${'x'.repeat(480)}${value}`); });
  const out = await performHttpRequest({ url: `http://127.0.0.1:${port}/`, allowPrivate: true }, { secrets: [{ name: 'API_KEY', value }] });
  assert.deepEqual([out.ok, out.code, out.message], [false, HTTP_STEP_ERRORS.status, `status 500: ${'x'.repeat(480)}${label}`]);
  assert.equal(out.message.includes(value.slice(0, 20)), false);
});

test('a value in the URL host, lowercased or punycoded by the URL, is redacted in a DNS error', async () => {
  for (const value of ['FakeHostKey123', 'FakeKéy123']) {
    const out = await performHttpRequest({ url: `https://${value}.example.com/` }, {
      secrets: [{ name: 'API_KEY', value }],
      lookup: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); },
      transports: noConnect,
    });
    assert.deepEqual([out.code, out.message], [HTTP_STEP_ERRORS.dns, '[secret API_KEY].example.com could not be resolved (ENOTFOUND)'], value);
  }
});

test('no secret value in the outputs or an error: echoed raw, URL-encoded, JSON-escaped and in headers; the URL of a failed request', async (t) => {
  const value = `fake "v ${Date.now()}"/x`;
  const secrets = [{ name: 'API_KEY', value }];
  const label = '[secret API_KEY]';
  const port = await serve(t, (req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ url: req.url, auth: req.headers.authorization, body: text, [req.headers.authorization]: 1 }));
    });
  });
  const out = await performHttpRequest({
    method: 'POST',
    url: `http://127.0.0.1:${port}/echo?k=${encodeURIComponent(value)}`,
    headers: { Authorization: `Bearer ${value}` },
    body: { token: value },
    allowPrivate: true,
  }, { secrets });
  assert.equal(out.ok, true);
  const text = JSON.stringify(out);
  assert.equal(text.includes(value), false);
  assert.equal(text.includes(encodeURIComponent(value)), false);
  assert.equal(text.includes(JSON.stringify(value).slice(1, -1)), false);
  assert.deepEqual(out.outputs.body, { url: `/echo?k=${label}`, auth: `Bearer ${label}`, body: `{"token":"${label}"}`, [`Bearer ${label}`]: 1 });

  // The status error's excerpt and a network error's URL.
  const failing = await serve(t, (req, res) => { res.writeHead(500); res.end(`bad key ${value}`); });
  const status = await performHttpRequest({ url: `http://127.0.0.1:${failing}/`, allowPrivate: true }, { secrets });
  assert.equal(status.message, `status 500: bad key ${label}`);
  const closed = await serve(t, (req) => { req.socket.destroy(); });
  const network = await performHttpRequest({ url: `http://127.0.0.1:${closed}/v/${value}?k=${value}`, allowPrivate: true }, { secrets });
  assert.equal(network.code, HTTP_STEP_ERRORS.network);
  assert.equal(network.message.includes(label), true);
  for (const form of [value, encodeURIComponent(value), new URL(`http://h/?${value}`).search.slice(1)]) assert.equal(network.message.includes(form), false, form);
});

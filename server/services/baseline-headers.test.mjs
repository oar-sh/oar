// The headers every answer of the relay's app gets (applyBaselineHeaders),
// on an app wired as server-runtime.mjs wires its own (that module boots a
// server on import): no X-Powered-By, HSTS only over https.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import { applyBaselineHeaders, publicStaticMiddleware } from './file-serving.mjs';

const HSTS = 'max-age=31536000';

async function startApp(t, trustProxy = 'loopback') {
  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-baseline-headers-'));
  t.after(() => fs.rmSync(publicDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(publicDir, 'app.js'), 'export {};\n');
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use((req, res, next) => { applyBaselineHeaders(req, res); next(); });
  app.get('/api/status', (_req, res) => res.json({ ok: true }));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><title>shell</title>'));
  app.use(...publicStaticMiddleware(publicDir));
  const server = http.createServer(app);
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (route, headers = {}) => fetch(`http://127.0.0.1:${port}${route}`, { headers });
}

test('no X-Powered-By on an API answer, the shell or a static file; the baseline headers on each', async (t) => {
  const call = await startApp(t);
  for (const route of ['/api/status', '/', '/app.js']) {
    const answer = await call(route);
    assert.equal(answer.status, 200, route);
    assert.equal(answer.headers.get('x-powered-by'), null, route);
    assert.equal(answer.headers.get('x-content-type-options'), 'nosniff', route);
    assert.equal(answer.headers.get('x-frame-options'), 'SAMEORIGIN', route);
    assert.equal(answer.headers.get('referrer-policy'), 'no-referrer', route);
    assert.equal(answer.headers.get('cdn-cache-control'), 'no-store', route);
  }
});

test('HSTS only over https through a trusted proxy, for this host alone; none over plain http or from an untrusted proxy', async (t) => {
  const call = await startApp(t);
  for (const route of ['/api/status', '/', '/app.js']) {
    assert.equal((await call(route, { 'X-Forwarded-Proto': 'https' })).headers.get('strict-transport-security'), HSTS, route);
    assert.equal((await call(route)).headers.get('strict-transport-security'), null, `${route} over http`);
    assert.equal((await call(route, { 'X-Forwarded-Proto': 'http' })).headers.get('strict-transport-security'), null, `${route} forwarded http`);
  }
  const untrusted = await startApp(t, '192.0.2.10');
  assert.equal((await untrusted('/api/status', { 'X-Forwarded-Proto': 'https' })).headers.get('strict-transport-security'), null);
});

test('the relay\'s app is wired so: x-powered-by off where it is made, the baseline headers from the helper', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../server-runtime.mjs', import.meta.url)), 'utf8');
  assert.match(source, /const app {8}= express\(\);\napp\.disable\('x-powered-by'\);/);
  assert.match(source, /app\.use\(\(req, res, next\) => \{\n {2}applyBaselineHeaders\(req, res\);/);
  assert.equal(source.match(/= express\(\)/g).length, 1, 'one Express app');
});

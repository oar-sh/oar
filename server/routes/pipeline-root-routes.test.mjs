// Settings → Pipeline folder behind the relay's real `auth`: the person reads,
// sets and clears it; an agent token, the cli token, another relay's request
// and a pair key can neither set nor clear it; the environment's value is
// read only. No other writer of config.json drops the key. Paths are made at
// run time in a temporary folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import Database from 'better-sqlite3';

import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import { createRelayAuth } from '../services/relay-auth.mjs';
import { createOwnerSecretStore } from '../services/owner-secret-store.mjs';
import { createBrowserSessionService, createSignInCodes } from '../services/browser-session-service.mjs';
import { migrateBrowserSessions } from '../migrations/0041-browser-sessions.mjs';
import { createLocalRequestCheck } from '../services/request-boundary.mjs';
import { writeCliBinariesToConfigFile } from '../services/cli-install-service.mjs';
import { PIPELINE_ROOT_CONFIG_KEY, PIPELINE_ROOT_ENV, createPipelineRootSetting } from '../services/pipeline-root.mjs';
import { PEER_KEY_PREFIX } from '../../shared/relay-credentials.mjs';
import { ROUTE_ACCESS, routePolicyFor } from '../../shared/relay-route-policy.mjs';
import { PIPELINE_ROOT_ROUTE_PATH, registerPipelineRootRoutes } from './pipeline-root-routes.mjs';

const OWNER = crypto.randomUUID();
const quiet = { log() {}, warn() {} };
const SERVER_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(/;\s*/)) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

async function boot(t, { env = {} } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-root-routes-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ authToken: OWNER, port: 3333 }));
  const store = createOwnerSecretStore({ dataDir: path.join(dir, 'data'), logger: quiet });
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  store.bootstrap({ config, configPath });
  const workspace = path.join(dir, 'ws');
  const pipelines = path.join(dir, 'pipelines');
  for (const folder of [workspace, pipelines]) fs.mkdirSync(folder);
  const live = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const setting = createPipelineRootSetting({ config: () => live, configPath, workspaceRoot: () => workspace, env });
  const db = new Database(':memory:');
  migrateBrowserSessions(db);
  const peerKey = `${PEER_KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  const relayAuth = createRelayAuth({
    app,
    verifyOwnerToken: (value) => store.verifyOwnerToken(value),
    verifyAgentToken: (value) => store.verifyAgentToken(value),
    resolvePeerKey: (value) => (value === peerKey ? { entryId: 'peer-1', relayId: 'relay-peer', name: 'Peer' } : null),
    browserSessions: createBrowserSessionService({ db, logger: quiet }),
    signInCodes: createSignInCodes(),
    cookieName: 'copilot_auth',
    parseCookies,
    appendSetCookie: () => {},
    localRequestCheck: createLocalRequestCheck(),
    logger: quiet,
  });
  registerPipelineRootRoutes(app, { auth: relayAuth.auth, setting: () => setting, remoteRelayInbound: { listRelays: () => [], inboundEnabled: () => true }, logger: quiet });
  const server = http.createServer(app);
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = async (method, { body, token = OWNER, headers = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${PIPELINE_ROOT_ROUTE_PATH}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const onDisk = () => JSON.parse(fs.readFileSync(configPath, 'utf8'))[PIPELINE_ROOT_CONFIG_KEY];
  return {
    call, setting, configPath, workspace, pipelines, dir, onDisk, peerKey,
    agentToken: (conversationId) => store.mintAgentToken({ kind: 's', subject: conversationId }),
    cliToken: () => store.mintAgentToken({ kind: 'c' }),
  };
}

test('both routes are the person\'s: agents and paired relays are denied by the route policy', () => {
  for (const method of ['GET', 'PUT']) {
    const policy = routePolicyFor(method, PIPELINE_ROOT_ROUTE_PATH);
    assert.deepEqual([policy.agent, policy.peer, policy.listed], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny, true], method);
  }
});

test('the person reads, sets and clears the folder; a relative path, a file or a missing path is refused and changes nothing', async (t) => {
  const fx = await boot(t);
  const unset = await fx.call('GET');
  assert.equal(unset.status, 200);
  assert.deepEqual([unset.body.value, unset.body.source, unset.body.workspaceRoot, unset.body.envName], ['', 'unset', fx.workspace, PIPELINE_ROOT_ENV]);
  const set = await fx.call('PUT', { body: { value: `${fx.pipelines}${path.sep}` } });
  assert.equal(set.status, 200);
  assert.deepEqual([set.body.value, set.body.source, set.body.problem], [fx.pipelines, 'config', '']);
  assert.equal(fx.onDisk(), fx.pipelines);
  assert.deepEqual(fx.setting.resolve(), { root: fx.pipelines, kind: 'pipeline', workspace: fx.workspace });
  fs.writeFileSync(path.join(fx.dir, 'file.txt'), 'x');
  for (const [value, pattern] of [['pipelines', /absolute path/], [path.join(fx.dir, 'missing'), /does not exist/], [path.join(fx.dir, 'file.txt'), /not a folder/], [7, /is a path/]]) {
    const answer = await fx.call('PUT', { body: { value } });
    assert.equal(answer.status, 400, String(value));
    assert.equal(answer.body.code, 'invalid');
    assert.match(answer.body.error, pattern);
  }
  assert.equal(fx.onDisk(), fx.pipelines);
  const cleared = await fx.call('PUT', { body: { value: '' } });
  assert.deepEqual([cleared.status, cleared.body.value, cleared.body.source], [200, '', 'unset']);
  assert.equal(fx.onDisk(), undefined);
  assert.deepEqual(fx.setting.resolve(), { root: fx.workspace, kind: 'workspace', workspace: fx.workspace });
});

test('a PUT without a `value` key is refused with 400 and does not clear the folder; an explicit null clears it', async (t) => {
  const fx = await boot(t);
  await fx.call('PUT', { body: { value: fx.pipelines } });
  for (const body of [undefined, {}, { other: '' }, []]) {
    const answer = await fx.call('PUT', { body });
    assert.deepEqual([answer.status, answer.body.code], [400, 'invalid'], JSON.stringify(body));
    assert.match(answer.body.error, /Send \{ value \}/);
    assert.equal(fx.onDisk(), fx.pipelines, `${JSON.stringify(body)} left it set`);
  }
  assert.equal(fx.setting.resolve().root, fx.pipelines);
  const cleared = await fx.call('PUT', { body: { value: null } });
  assert.deepEqual([cleared.status, cleared.body.source], [200, 'unset']);
  assert.equal(fx.onDisk(), undefined);
});

test('an agent token, the cli token, another relay\'s request on the owner token and a pair key cannot read, set or clear it', async (t) => {
  const fx = await boot(t);
  await fx.call('PUT', { body: { value: fx.pipelines } });
  const tries = [
    { token: fx.agentToken('conv-1') },
    { token: fx.cliToken() },
    { headers: { 'X-OAR-Remote-Origin': 'relay-other', 'X-OAR-Remote-Hops': '1' } },
    { token: fx.peerKey },
  ];
  for (const options of tries) {
    for (const [method, body] of [['GET', undefined], ['PUT', { value: fx.workspace }], ['PUT', { value: '' }]]) {
      const answer = await fx.call(method, { ...options, body });
      assert.equal(answer.status, 403, `${method} ${JSON.stringify(body)} ${JSON.stringify(Object.keys(options))}`);
    }
  }
  assert.equal(fx.onDisk(), fx.pipelines, 'neither set nor cleared');
  assert.equal(fx.setting.resolve().root, fx.pipelines);
});

test('set by the environment: shown read only; a save is refused with 409 and the config is left alone', async (t) => {
  const env = {};
  const fx = await boot(t, { env });
  env[PIPELINE_ROOT_ENV] = path.join(os.tmpdir(), `gone-${crypto.randomUUID()}`);
  const read = await fx.call('GET');
  assert.deepEqual([read.status, read.body.source], [200, 'env']);
  assert.match(read.body.problem, /does not exist/);
  const refused = await fx.call('PUT', { body: { value: fx.pipelines } });
  assert.deepEqual([refused.status, refused.body.code], [409, 'env']);
  assert.match(refused.body.error, /set by the environment \(COPILOT_PIPELINE_ROOT\)/);
  assert.equal(fx.onDisk(), undefined);
});

test('the other writer of config.json (the bound CLI paths) keeps the folder', async (t) => {
  const fx = await boot(t);
  await fx.call('PUT', { body: { value: fx.pipelines } });
  writeCliBinariesToConfigFile(fx.configPath, { claude: path.join(fx.dir, 'claude') });
  assert.equal(fx.onDisk(), fx.pipelines);
});

test('only the setting module writes the key: no other server module assigns it or calls its writer', () => {
  const allowed = new Set(['services/pipeline-root.mjs']);
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'public') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.mjs$/.test(entry.name) && !/\.test\.mjs$/.test(entry.name)) {
        const rel = path.relative(SERVER_DIR, full).replace(/\\/g, '/');
        if (!allowed.has(rel) && /\bPIPELINE_ROOT_CONFIG_KEY\b|\bwriteConfigKey\b|\.pipelineRoot\s*=(?!=)|\[\s*['"`]pipelineRoot['"`]\s*\]\s*=(?!=)/.test(fs.readFileSync(full, 'utf8'))) hits.push(rel);
      }
    }
  };
  walk(SERVER_DIR);
  assert.deepEqual(hits, []);
});

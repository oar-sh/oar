// The gateway in front of a stdio MCP server (plan §7.3): Test, accept,
// switch on, then a session's CLI lists and calls through /s/<name>; the
// child runs in the session's folder with only its env, its stderr loses
// the secret, and a session archived or a server edited ends the child.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

import { migrateRelaySecrets } from '../../migrations/0064-relay-secrets.mjs';
import { migrateRelaySecretDescription } from '../../migrations/0077-relay-secret-description.mjs';
import { migrateMcpServers } from '../../migrations/0082-mcp-servers.mjs';
import { createMcpServerRegistry } from '../mcp-server-registry.mjs';
import { createRelaySecretService } from '../relay-secret-service.mjs';
import { mintAgentKey, mintGatewayTokenWithKey, verifyGatewayTokenWithKey } from '../../../shared/relay-credentials.mjs';
import { WORKER_SECRET_ENV_VARS } from '../session-worker-launch-service.mjs';
import { createMcpGateway } from './gateway.mjs';

const FAKE = fileURLToPath(new URL('../../../tests/fake-mcp-stdio-server.mjs', import.meta.url));
const KEY = mintAgentKey();
const SECRET = 'fake-stdio-secret-0001';
const quiet = { info() {}, warn() {}, error() {} };
const INTEGRITY = `sha512-${'A'.repeat(86)}==`;

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
// Windows removes a folder only once the child that ran in it has exited.
const rmDir = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
// What a child gets besides the server's variables: PATH, HOME and LANG; on
// Windows also the names OAR passes there (upstream-stdio.mjs WINDOWS_BASE)
// and the ones libuv adds to every child's env on Windows by itself.
const BASE_NAME = process.platform === 'win32' // host-platform: libuv adds names to a real child's env on Windows
  ? /^(PATH|HOME|LANG|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|PROGRAMDATA|HOMEDRIVE|HOMEPATH|LOGONSERVER|SYSTEMDRIVE|USERDOMAIN|USERNAME)$/i
  : /^(PATH|HOME|LANG)$/;
const until = async (check, ms = 5_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
};

async function fixture(t, { server = {}, folder = true, packages = null, accept = true, stdio = {} } = {}) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', archived INTEGER NOT NULL DEFAULT 0, tools_json TEXT,
      configured_workspace_root_path TEXT, runtime_workspace_root_path TEXT);
    CREATE TABLE runtime_sessions (conversation_id TEXT PRIMARY KEY, provider_type TEXT NOT NULL DEFAULT 'github');`);
  migrateRelaySecrets(db);
  migrateRelaySecretDescription(db);
  migrateMcpServers(db);
  const secrets = createRelaySecretService({ db });
  secrets.set('FILES_TOKEN', SECRET);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gw-stdio-'));
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gw-session-'));
  const registry = createMcpServerRegistry({ db });
  registry.create({
    name: 'files', transport: 'stdio', command: process.execPath, args: [FAKE],
    env: { FAKE_TOKEN: { secret: 'FILES_TOKEN' } }, ...server,
  });
  db.prepare('INSERT INTO conversations (id, tools_json, runtime_workspace_root_path) VALUES (?, ?, ?)').run('c1', JSON.stringify({ 'mcp.files': true }), folder ? sessionDir : null);
  db.prepare('INSERT INTO runtime_sessions (conversation_id, provider_type) VALUES (?, ?)').run('c1', 'claude');
  // Every child the gateway starts is recorded; one a broken close left
  // running is ended after the test, so a failing run ends instead of hanging.
  const children = [];
  const spawnChild = stdio.spawnImpl || spawn;
  const spawnImpl = (...call) => {
    const child = spawnChild(...call);
    children.push(child);
    return child;
  };
  const gateway = createMcpGateway({
    db, dataDir, verifyToken: (token) => verifyGatewayTokenWithKey(KEY, token), wired: ['claude'], logger: quiet,
    stdio: { testCwd: sessionDir, ...stdio, spawnImpl }, ...(packages ? { packages } : {}),
  });
  const port = await gateway.start();
  t.after(async () => {
    await gateway.close();
    for (const child of children) if (child.pid && alive(child.pid)) child.kill('SIGKILL');
    rmDir(dataDir);
    rmDir(sessionDir);
  });
  if (accept) {
    const tested = await gateway.test('files');
    assert.equal(tested.ok, true, tested.error);
    registry.acceptTools('files', registry.get('files').tools.digest);
    registry.update('files', { enabled: true });
  }
  let id = 0;
  async function rpc(method, params = {}) {
    id += 1;
    const response = await fetch(`http://127.0.0.1:${port}/s/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mintGatewayTokenWithKey(KEY, 'c1')}` },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    return (await response.json()).result;
  }
  const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).content.map((block) => block.text).join('\n');
  return { db, registry, gateway, sessionDir, rpc, call, children };
}

test('a stdio server through the gateway: in the session\'s folder, with its secret, stderr without it', async (t) => {
  const fx = await fixture(t);
  const listed = await fx.rpc('tools/list');
  assert.ok(listed.tools.some((tool) => tool.name === 'echo'));
  assert.match(await fx.call('echo', { text: 'hello' }), /hello/);
  assert.match(await fx.call('where'), new RegExp(path.basename(fx.sessionDir)));
  assert.match(await fx.call('hastoken'), /yes/);
  assert.equal(fx.gateway.openSessions(), 1);
  assert.ok(await until(() => fx.gateway.logs('files').some((line) => line.text.startsWith('token is'))));
  const logged = JSON.stringify(fx.gateway.logs('files'));
  assert.equal(logged.includes(SECRET), false);
});

test('the relay\'s own credentials never reach the child: only PATH, HOME, LANG and the server\'s variables', async (t) => {
  const planted = ['OAR_AGENT_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'OAR_STEP_INPUTS', ...WORKER_SECRET_ENV_VARS];
  const before = new Map(planted.map((name) => [name, process.env[name]]));
  for (const name of planted) process.env[name] = `fake-parent-${name.toLowerCase()}-0001`;
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const fx = await fixture(t, { server: { env: { FAKE_TOKEN: { secret: 'FILES_TOKEN' }, MODE: { value: 'plain' } } } });
  const names = /<untrusted-mcp-result[^>]*>\n([^\n]*)\n<\/untrusted-mcp-result>/.exec(await fx.call('envnames'))[1].split(',');
  assert.deepEqual(names.filter((name) => !BASE_NAME.test(name)), ['FAKE_TOKEN', 'MODE']);
  for (const name of planted) assert.equal(names.includes(name), false, name);
  // Its stderr names the server's own secret, scrubbed.
  assert.ok(await until(() => fx.gateway.logs('files').some((line) => line.text.startsWith('token is'))));
  assert.equal(JSON.stringify(fx.gateway.logs('files')).includes(SECRET), false);
});

test('a session archived ends its child; a server edited ends its children', async (t) => {
  const fx = await fixture(t);
  const pid = Number((await fx.call('pid')).match(/\d+/)[0]);
  assert.ok(alive(pid));
  fx.gateway.dropConversation('c1');
  assert.ok(await until(() => !alive(pid)));
  const again = Number((await fx.call('pid')).match(/\d+/)[0]);
  assert.notEqual(again, pid);
  fx.gateway.dropServer('files');
  assert.ok(await until(() => !alive(again)));
  assert.equal(fx.gateway.openSessions(), 0);
});

test('no shell: the owner\'s args reach the child as they are, a ; or && in them stays text', async (t) => {
  const args = ['a; echo injected', '&& echo injected', '| more', '$(id)', '`id`', '%PATH%', 'two words', '"quoted"'];
  const fx = await fixture(t, { server: { args: [FAKE, ...args] } });
  const seen = /<untrusted-mcp-result[^>]*>\n([^\n]*)\n<\/untrusted-mcp-result>/.exec(await fx.call('argv'))[1];
  assert.deepEqual(JSON.parse(seen), args);
});

test('the gateway\'s close (the relay stops) ends every child', async (t) => {
  const fx = await fixture(t);
  const pid = Number((await fx.call('pid')).match(/\d+/)[0]);
  assert.ok(alive(pid));
  await fx.gateway.close();
  assert.ok(await until(() => !alive(pid)));
});

test('on Windows a batch file that is not an npm shim is refused before anything starts', async (t) => {
  const batch = path.join(os.tmpdir(), `mcp-gw-plain-${process.pid}.cmd`);
  fs.writeFileSync(batch, '@echo off\r\nnode server.js %*\r\n');
  t.after(() => fs.rmSync(batch, { force: true }));
  const spawned = [];
  const fx = await fixture(t, { accept: false, server: { command: batch, args: ['x'] }, stdio: { platform: 'win32', spawnImpl: (...call) => { spawned.push(call); throw new Error('not here'); } } });
  const tested = await fx.gateway.test('files');
  assert.equal(tested.ok, false);
  assert.match(tested.error, /needs cmd\.exe to run/);
  assert.deepEqual(spawned, []);
});

test('a session without a folder is refused for a session-folder server; a fixed folder serves it', async (t) => {
  const fx = await fixture(t, { folder: false });
  assert.match(await fx.call('where'), /has no folder for MCP server files/);
  const fixed = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gw-fixed-'));
  t.after(() => rmDir(fixed));
  fx.registry.update('files', { cwdMode: 'fixed', cwd: fixed });
  fx.gateway.dropServer('files');
  assert.match(await fx.call('where'), new RegExp(path.basename(fixed)));
});

test('a failed Test shows the server\'s last stderr lines, without a secret', async (t) => {
  const fx = await fixture(t, { accept: false, server: { env: { FAKE_TOKEN: { secret: 'FILES_TOKEN' }, FAKE_PROTOCOL: { value: '2023-01-01' } } } });
  const tested = await fx.gateway.test('files');
  assert.equal(tested.ok, false);
  assert.ok(Array.isArray(tested.stderr));
  assert.ok(await until(() => fx.gateway.logs('files').some((line) => /^started \d+/.test(line.text))));
  assert.equal(JSON.stringify(tested).includes(SECRET), false);
  assert.equal(JSON.stringify(fx.gateway.logs('files')).includes(SECRET), false);
});

test('a tool set stored before OAR kept the whole schema is written again at the next Test, digest unchanged', async (t) => {
  const fx = await fixture(t);
  const before = fx.registry.get('files');
  assert.ok(before.toolsSeen.every((entry) => entry.fullSchema && 'inputSchema' in entry.fullSchema));
  const old = before.toolsSeen.map(({ fullSchema, ...entry }) => entry);
  fx.db.prepare('UPDATE mcp_servers SET tools_seen_json = ? WHERE name = ?').run(JSON.stringify(old), 'files');
  assert.equal(fx.registry.get('files').toolsSeen.some((entry) => 'fullSchema' in entry), false);
  const tested = await fx.gateway.test('files');
  assert.equal(tested.ok, true, tested.error);
  const after = fx.registry.get('files');
  assert.equal(after.tools.digest, before.tools.digest);
  assert.equal(after.tools.state, 'accepted');
  assert.deepEqual(after.toolsSeen.map((entry) => entry.fullSchema), before.toolsSeen.map((entry) => entry.fullSchema));
});

test('a package server runs its bin with this Node once confirmed; not installed, it is refused', async (t) => {
  let installedBin = FAKE;
  const packages = { binPath: (record) => (record?.installedAt ? installedBin : null), install: async () => { throw new Error('not here'); } };
  const fx = await fixture(t, { packages, accept: false, server: { command: undefined, package: { source: 'npm', name: 'example-mcp', version: '1.2.3' } } });
  const none = await fx.gateway.test('files');
  assert.match(none.error, /example-mcp@1\.2\.3 is not installed/);
  fx.registry.recordPackageInstall('files', {
    source: 'npm', name: 'example-mcp', version: '1.2.3', integrity: INTEGRITY, publisher: null, repository: null, skippedScripts: [], bin: 'server.js', installedAt: new Date().toISOString(),
  });
  // Installed, not confirmed: Test does not start it, so no secret reaches it.
  const unconfirmed = await fx.gateway.test('files');
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.code, 'MCP_PACKAGE_NOT_CONFIRMED');
  assert.match(unconfirmed.error, /example-mcp@1\.2\.3 is not confirmed yet/);
  assert.equal(fx.children.length, 0, 'nothing was started');
  fx.registry.confirmPackage('files', INTEGRITY);
  const tested = await fx.gateway.test('files');
  assert.equal(tested.ok, true, tested.error);
  fx.registry.acceptTools('files', fx.registry.get('files').tools.digest);
  fx.registry.update('files', { enabled: true });
  assert.match(await fx.call('echo', { text: 'from the package' }), /from the package/);
  // Its folder gone: refused with the reason, not started.
  installedBin = null;
  fx.gateway.dropServer('files');
  assert.match(await fx.call('echo', { text: 'x' }), /is not installed on this relay/);
});

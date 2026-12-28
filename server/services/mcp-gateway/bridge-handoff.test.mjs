import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BRIDGE_CODE_PATTERN, BRIDGE_CODE_TTL_MS, bridgeHandoffPath, createBridgeHandoff, takeBridgeHandoff, writeBridgeHandoff } from './bridge-handoff.mjs';

const T0 = Date.parse('2031-03-01T00:00:00Z');

function clocked() {
  const clock = { now: T0 };
  return { clock, handoff: createBridgeHandoff({ now: () => clock.now }) };
}

test('a code is 32 random bytes, good for one claim, for its own server, within 60 s', () => {
  const { clock, handoff } = clocked();
  const code = handoff.issue('conv-sample', 'docs');
  assert.match(code, BRIDGE_CODE_PATTERN);
  assert.notEqual(handoff.issue('conv-sample', 'docs'), code);
  assert.deepEqual(handoff.claim(code, 'docs'), { conversationId: 'conv-sample', server: 'docs' });
  assert.equal(handoff.claim(code, 'docs'), null, 'a second claim');

  const other = handoff.issue('conv-sample', 'docs');
  assert.equal(handoff.claim(other, 'wiki'), null, 'another server');
  assert.equal(handoff.claim(other, 'docs'), null, 'a wrong claim used it up');

  const late = handoff.issue('conv-sample', 'docs');
  clock.now += BRIDGE_CODE_TTL_MS;
  assert.equal(handoff.claim(late, 'docs'), null, 'after 60 s');
  const inTime = handoff.issue('conv-sample', 'docs');
  clock.now += BRIDGE_CODE_TTL_MS - 1;
  assert.deepEqual(handoff.claim(inTime, 'docs'), { conversationId: 'conv-sample', server: 'docs' });

  assert.equal(handoff.issue('conv/../x', 'docs'), '');
  assert.equal(handoff.issue('conv-sample', 'Docs'), '');
  assert.equal(handoff.claim('not-a-code', 'docs'), null);
});

test('codes are bounded: the oldest goes first', () => {
  const handoff = createBridgeHandoff({ maxCodes: 3 });
  const codes = [1, 2, 3, 4].map(() => handoff.issue('conv-sample', 'docs'));
  assert.equal(handoff.pending(), 3);
  assert.equal(handoff.claim(codes[0], 'docs'), null);
  assert.ok(handoff.claim(codes[3], 'docs'));
});

test('revocations: the relay start, a session archived, a server off; their open codes go too', () => {
  const { clock, handoff } = clocked();
  const minted = (at, server = 'docs', conversationId = 'conv-sample') => ({ conversationId, server, mintedAt: at });
  assert.equal(handoff.revoked(minted(T0 - 1)), true, 'minted before this gateway started');
  assert.equal(handoff.revoked(minted(T0)), false);
  assert.equal(handoff.revoked({ conversationId: 'conv-sample', server: 'docs' }), true, 'no mint time');

  clock.now = T0 + 10_000;
  const open = handoff.issue('conv-sample', 'docs');
  handoff.revokeConversation('conv-sample');
  assert.equal(handoff.claim(open, 'docs'), null);
  assert.equal(handoff.revoked(minted(T0 + 5_000)), true);
  assert.equal(handoff.revoked(minted(T0 + 10_500)), true, 'the same second counts as before');
  assert.equal(handoff.revoked(minted(T0 + 12_000)), false);
  assert.equal(handoff.revoked(minted(T0 + 5_000, 'docs', 'conv-other')), false);

  clock.now = T0 + 20_000;
  handoff.revokeServer('wiki');
  assert.equal(handoff.revoked(minted(T0 + 12_000, 'wiki')), true);
  assert.equal(handoff.revoked(minted(T0 + 12_000, 'docs')), false);
});

test('the handoff path is under the data folder, plain names only', () => {
  const dataDir = path.join(path.sep, 'home', 'dev', '.oar', 'data');
  assert.equal(bridgeHandoffPath(dataDir, 'conv-sample', 'docs'), path.join(dataDir, 'run', 'mcp-bridge', 'conv-sample', 'docs.code'));
  for (const [dir, id, name] of [['', 'c1', 'docs'], ['relative', 'c1', 'docs'], [dataDir, '..', 'docs'], [dataDir, 'a/b', 'docs'], [dataDir, 'c1', '../docs'], [dataDir, 'c1', 'Docs']]) {
    assert.equal(bridgeHandoffPath(dir, id, name), '', `${dir} ${id} ${name}`);
  }
});

test('the file is created 0600 in a 0700 folder, anew, and the bridge deletes it as it reads it', { skip: process.platform === 'win32' }, (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-handoff-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const code = createBridgeHandoff().issue('conv-sample', 'docs');
  const dir = path.join(dataDir, 'run', 'mcp-bridge', 'conv-sample');
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  // A link put there before is replaced, never written through.
  const elsewhere = path.join(dataDir, 'elsewhere.txt');
  fs.writeFileSync(elsewhere, 'kept');
  fs.symlinkSync(elsewhere, path.join(dir, 'docs.code'));
  const file = writeBridgeHandoff({ dataDir, conversationId: 'conv-sample', server: 'docs', code });
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.lstatSync(file).isFile(), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(elsewhere, 'utf8'), 'kept');
  assert.equal(takeBridgeHandoff(file), code);
  assert.equal(fs.existsSync(file), false);
  assert.equal(takeBridgeHandoff(file), '');
});

test('the bridge takes only a regular .code file and deletes whatever it finds', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const junk = path.join(dir, 'docs.code');
  fs.writeFileSync(junk, 'not a code');
  assert.equal(takeBridgeHandoff(junk), '');
  assert.equal(fs.existsSync(junk), false);
  const other = path.join(dir, 'docs.txt');
  fs.writeFileSync(other, 'A'.repeat(43));
  assert.equal(takeBridgeHandoff(other), '');
  assert.equal(fs.existsSync(other), true, 'not a .code file: left alone');
  assert.equal(takeBridgeHandoff('docs.code'), '');
});

test('on Windows the folder gets the relay user\'s ACL alone, and no USERNAME is an error', () => {
  const calls = [];
  const fsImpl = {
    mkdirSync: (dir, options) => calls.push(['mkdir', dir, options.mode]),
    chmodSync: (p, mode) => calls.push(['chmod', p, mode]),
    rmSync: (p) => calls.push(['rm', p]),
    writeFileSync: (p, data, options) => calls.push(['write', p, options.mode, options.flag]),
  };
  // The fixture runs on any host: path.join gives this host's absolute form.
  const dataDir = path.join(path.sep, 'oar-data');
  const code = createBridgeHandoff().issue('conv-sample', 'docs');
  const acl = [];
  const file = writeBridgeHandoff({ dataDir, conversationId: 'conv-sample', server: 'docs', code, fsImpl, platform: 'win32', env: { USERNAME: 'dev' }, runAcl: (args) => { calls.push(['acl']); acl.push(args); } });
  assert.deepEqual(calls.map(([op]) => op), ['mkdir', 'acl', 'rm', 'write'], 'the folder is private before the code is written');
  assert.deepEqual(acl, [[path.dirname(file), '/inheritance:r', '/grant:r', 'dev:(OI)(CI)F']]);
  assert.deepEqual(calls.filter(([op]) => op === 'chmod'), []);
  assert.deepEqual(calls.find(([op]) => op === 'write').slice(2), [0o600, 'wx']);
  assert.throws(() => writeBridgeHandoff({ dataDir: path.join(path.sep, 'oar-data'), conversationId: 'conv-sample', server: 'docs', code, fsImpl, platform: 'win32', env: {}, runAcl: () => {} }), /USERNAME/);
});

// The registry's side of a stdio server's npm package (plan §3.3): a
// package or a command, an exact version, unchecked until the person
// confirms what was installed, and switched on only then.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateRelaySecrets } from '../migrations/0064-relay-secrets.mjs';
import { migrateMcpServers } from '../migrations/0082-mcp-servers.mjs';
import { createMcpServerRegistry, normalizeMcpServer } from './mcp-server-registry.mjs';
import { toolFingerprints } from './mcp-gateway/pinning.mjs';

const INTEGRITY = `sha512-${'A'.repeat(86)}==`;

function fixture() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY)');
  migrateRelaySecrets(db);
  migrateMcpServers(db);
  let clock = Date.parse('2026-12-26T10:00:00Z');
  const registry = createMcpServerRegistry({ db, now: () => new Date(clock += 1000) });
  return { db, registry };
}

const npmServer = (extra = {}) => ({ name: 'files', transport: 'stdio', package: { source: 'npm', name: 'example-mcp', version: '1.2.3' }, ...extra });
const installed = (extra = {}) => ({
  source: 'npm', name: 'example-mcp', version: '1.2.3', state: 'unchecked', integrity: INTEGRITY, publisher: 'example-publisher',
  repository: 'https://example.com/example/mcp', skippedScripts: [], bin: 'server.js', installedAt: '2026-12-26T10:00:00.000Z', checkNote: null, ...extra,
});

function refused(fn, code, field) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    if (field) assert.equal(error.details?.field, field);
    return true;
  });
}

function acceptTools(db, registry, name) {
  db.prepare('UPDATE mcp_servers SET tools_seen_json = ? WHERE name = ?').run(JSON.stringify(toolFingerprints([{ name: 'read', inputSchema: { type: 'object' } }])), name);
  registry.acceptTools(name, registry.get(name).tools.digest);
}

test('a stdio server runs a package or a command, not both; only stdio runs one; the version is exact', () => {
  assert.deepEqual(normalizeMcpServer(npmServer()).package, { source: 'npm', name: 'example-mcp', version: '1.2.3' });
  assert.equal(normalizeMcpServer(npmServer()).command, null);
  refused(() => normalizeMcpServer(npmServer({ command: '/usr/bin/files' })), 'MCP_SERVER_INVALID', 'command');
  refused(() => normalizeMcpServer({ name: 'docs', transport: 'http', url: 'https://mcp.example.com/', package: { name: 'x', version: '1.0.0' } }), 'MCP_SERVER_INVALID', 'package');
  refused(() => normalizeMcpServer(npmServer({ package: { name: 'example-mcp', version: '^1.2.3' } })), 'MCP_SERVER_INVALID', 'package');
  refused(() => normalizeMcpServer(npmServer({ package: { name: 'example-mcp', version: '1.2.3', source: 'git' } })), 'MCP_SERVER_INVALID', 'package');
  // Without a package, a command is needed as before.
  refused(() => normalizeMcpServer({ name: 'files', transport: 'stdio' }), 'MCP_SERVER_INVALID', 'command');
});

test('a new package is unchecked and not installed; it is not switched on until confirmed', () => {
  const { db, registry } = fixture();
  refused(() => registry.create(npmServer({ enabled: true })), 'MCP_PACKAGE_NOT_CONFIRMED', 'enabled');
  const made = registry.create(npmServer({ package: { name: 'example-mcp', version: '1.2.3', state: 'confirmed', integrity: INTEGRITY } }));
  // What the person sent about its state does not count.
  assert.deepEqual(made.package, { source: 'npm', name: 'example-mcp', version: '1.2.3', state: 'unchecked', integrity: null, installedAt: null });
  acceptTools(db, registry, 'files');
  refused(() => registry.update('files', { enabled: true }), 'MCP_PACKAGE_NOT_CONFIRMED', 'enabled');
  refused(() => registry.confirmPackage('files', INTEGRITY), 'MCP_PACKAGE_NOT_INSTALLED', 'package');
  const before = made.updatedAt;
  const recorded = registry.recordPackageInstall('files', installed());
  assert.equal(recorded.package.state, 'unchecked');
  assert.notEqual(recorded.updatedAt, before);
  refused(() => registry.update('files', { enabled: true }), 'MCP_PACKAGE_NOT_CONFIRMED', 'enabled');
  refused(() => registry.confirmPackage('files', `sha512-${'B'.repeat(86)}==`), 'MCP_PACKAGE_CHANGED', 'integrity');
  const confirmed = registry.confirmPackage('files', INTEGRITY);
  assert.equal(confirmed.package.state, 'confirmed');
  // The confirm changes nothing the gateway's sessions run on.
  assert.equal(confirmed.updatedAt, recorded.updatedAt);
  assert.equal(registry.update('files', { enabled: true }).enabled, true);
  // An edit of something else keeps it confirmed and on.
  const titled = registry.update('files', { title: 'Files' });
  assert.deepEqual([titled.package.state, titled.enabled, titled.tools.state], ['confirmed', true, 'accepted']);
});

test('another version is another package: unchecked again, its tools forgotten; while on it is refused', () => {
  const { db, registry } = fixture();
  registry.create(npmServer());
  registry.recordPackageInstall('files', installed());
  registry.confirmPackage('files', INTEGRITY);
  acceptTools(db, registry, 'files');
  registry.update('files', { enabled: true });
  const bump = { package: { source: 'npm', name: 'example-mcp', version: '1.2.4' } };
  refused(() => registry.update('files', bump), 'MCP_PACKAGE_NOT_CONFIRMED', 'enabled');
  const off = registry.update('files', { ...bump, enabled: false });
  assert.deepEqual([off.package.version, off.package.state, off.package.installedAt, off.tools.state], ['1.2.4', 'unchecked', null, 'none_seen']);
  // A record of the old version does not fit the new one.
  refused(() => registry.recordPackageInstall('files', installed()), 'MCP_PACKAGE_CHANGED', 'package');
  // From a package to a command is a move too.
  registry.recordPackageInstall('files', installed({ version: '1.2.4' }));
  acceptTools(db, registry, 'files');
  const command = registry.update('files', { package: null, command: '/usr/local/bin/files-mcp' });
  assert.deepEqual([command.package, command.command, command.tools.state], [null, '/usr/local/bin/files-mcp', 'none_seen']);
});

test('a check note is kept with the package and cleared by a new install', () => {
  const { registry } = fixture();
  registry.create(npmServer());
  registry.recordPackageInstall('files', installed());
  assert.equal(registry.notePackageCheck('files', '  Reads files only; no network.  ').package.checkNote, 'Reads files only; no network.');
  refused(() => registry.notePackageCheck('files', 'x'.repeat(4_001)), 'MCP_SERVER_INVALID', 'checkNote');
  assert.equal(registry.recordPackageInstall('files', installed()).package.checkNote, null);
  registry.create({ name: 'plain', transport: 'stdio', command: '/usr/local/bin/plain' });
  refused(() => registry.notePackageCheck('plain', 'x'), 'MCP_SERVER_INVALID', 'package');
  refused(() => registry.confirmPackage('nothere', INTEGRITY), 'MCP_SERVER_NOT_FOUND');
});

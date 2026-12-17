import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCliBinaryConfig } from './cli-binary-config.mjs';

function tempConfig(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-binary-config-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(contents));
  return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('the bound binaries are read from the config as a copy, and as none when it holds no object', () => {
  let config = { cliBinaries: { grok: '/opt/grok/bin/grok' } };
  const { readCliBinariesFromConfig } = createCliBinaryConfig({ get config() { return config; }, configPath: '' });
  const read = readCliBinariesFromConfig();
  assert.deepEqual(read, { grok: '/opt/grok/bin/grok' });
  read.claude = '/elsewhere';
  assert.deepEqual(config.cliBinaries, { grok: '/opt/grok/bin/grok' });
  // The config binding is read at each call.
  config = { cliBinaries: ['/opt/grok/bin/grok'] };
  assert.deepEqual(readCliBinariesFromConfig(), {});
  config = {};
  assert.deepEqual(readCliBinariesFromConfig(), {});
});

test('a write merges into the file and updates the config in memory', (t) => {
  const { file, cleanup } = tempConfig({ port: 4321, cliBinaries: { grok: '/old/grok' } });
  t.after(cleanup);
  const config = { port: 4321, authToken: 'fake-in-memory-only', cliBinaries: { grok: '/old/grok' } };
  const { writeCliBinariesToConfig } = createCliBinaryConfig({ config, configPath: file });
  writeCliBinariesToConfig({ grok: '/opt/grok/bin/grok' });
  // The file keeps what it had, never the values kept off disk.
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { port: 4321, cliBinaries: { grok: '/opt/grok/bin/grok' } });
  assert.deepEqual(config.cliBinaries, { grok: '/opt/grok/bin/grok' });
});

test('a config file that cannot be read is not written, and the config in memory keeps its binaries', (t) => {
  const { file, cleanup } = tempConfig({});
  t.after(cleanup);
  fs.writeFileSync(file, 'not json');
  const config = { cliBinaries: { grok: '/old/grok' } };
  const { writeCliBinariesToConfig } = createCliBinaryConfig({ config, configPath: file });
  assert.throws(() => writeCliBinariesToConfig({ grok: '/opt/grok/bin/grok' }), /refusing to rewrite/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not json');
  assert.deepEqual(config.cliBinaries, { grok: '/old/grok' });
});

#!/usr/bin/env node
// Writes the app-server protocol fixture of the pinned Codex build: the JSON
// schema bundle `codex app-server generate-json-schema --experimental` prints,
// as one line of JSON in tests/fixtures/. The worker's client is written
// against it, and a pin bump regenerates and diffs it (shared/openai-codex.mjs).
//
//   node scripts/codex-schema-fixture.mjs --binary <path to bin/codex>
//
// The binary must be the pinned build for this host: its sha256 is checked
// against the allow-list before it runs. It runs with an empty environment
// (PATH only) and a throw-away CODEX_HOME, offline: schema generation reads no
// account, key or network.
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { OPENAI_CODEX_VERSION, codexPlatformKey, findCodexAllowEntry } from '../shared/openai-codex.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CODEX_SCHEMA_FIXTURE = path.join(repoRoot, 'tests', 'fixtures', `codex-app-server-schema-${OPENAI_CODEX_VERSION}.json`);
const BUNDLE = 'codex_app_server_protocol.schemas.json';

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function main(argv, { platform = process.platform, arch = process.arch, out = CODEX_SCHEMA_FIXTURE, log = console.log, error = console.error } = {}) {
  const at = argv.indexOf('--binary');
  const binary = at >= 0 ? argv[at + 1] : '';
  if (!binary) {
    error('codex-schema-fixture: --binary <path to the pinned bin/codex> is required');
    return 2;
  }
  const entry = findCodexAllowEntry(OPENAI_CODEX_VERSION, codexPlatformKey(platform, arch));
  if (!entry) {
    error(`codex-schema-fixture: no allow-list row for ${platform}-${arch}`);
    return 2;
  }
  if (sha256(binary) !== entry.binarySha256) {
    error(`codex-schema-fixture: ${binary} is not the pinned Codex ${OPENAI_CODEX_VERSION} build for ${entry.platform}`);
    return 1;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-codex-schema-'));
  try {
    const home = path.join(work, 'home');
    fs.mkdirSync(home, { mode: 0o700 });
    const env = { PATH: process.env.PATH || '', CODEX_HOME: home, HOME: home };
    if (platform === 'win32') Object.assign(env, { SystemRoot: process.env.SystemRoot || 'C:\\Windows', USERPROFILE: home });
    const result = spawnSync(binary, ['app-server', 'generate-json-schema', '--experimental', '--out', path.join(work, 'out')], {
      env, encoding: 'utf8', shell: false, windowsHide: true, timeout: 120_000,
    });
    if (result.status !== 0) {
      error(`codex-schema-fixture: generate-json-schema failed (exit ${result.status})`);
      return 1;
    }
    const schema = JSON.parse(fs.readFileSync(path.join(work, 'out', BUNDLE), 'utf8'));
    fs.writeFileSync(out, `${JSON.stringify(schema)}\n`);
    log(`codex-schema-fixture: ${path.relative(repoRoot, out)} written`);
    return 0;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}

// SQLite's temp folder in the runtime's real boot order. On POSIX SQLite
// reads SQLITE_TMPDIR once per process, at its first open; the runtime opens
// SQLite early (the native-load probe, the earlier-database checks), so
// <dataDir>/tmp must be set before the first of those, or every temp file
// goes to the system temp folder for the life of the process. The runtime
// starts for real (tests/helpers/runtime-boot.mjs); a preload spills a temp
// table when it exits and reports where the file went.
// Linux only: /proc/self/fd shows the deleted temp file's folder; Windows
// reads TMP/TEMP per temp file (storage-health-service.test.mjs covers it).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';
import { SQLITE_TEMP_DIR_NAME } from './services/database-file.mjs';

const spillProbe = pathToFileURL(path.join(import.meta.dirname, '..', 'tests', 'helpers', 'sqlite-spill-probe.mjs')).href;

test('a temp table that spills lands in <dataDir>/tmp, in the real boot order (POSIX)', { skip: !fs.existsSync('/proc/self/fd') && 'needs /proc/self/fd (Linux)' }, async () => {
  let outFile = '';
  const handle = await bootRuntime({
    envChange: (env) => {
      outFile = path.join(env.RUNTIME_PROBE_ROOT, 'sqlite-spill.json');
      const nodeOptions = [env.NODE_OPTIONS, `--import=${spillProbe}`].filter(Boolean).join(' ');
      return { ...env, NODE_OPTIONS: nodeOptions, SQLITE_SPILL_OUT: outFile };
    },
  });
  try {
    const stop = await handle.shutdown();
    assert.equal(stop.code, 0, handle.output());
    const record = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(record.error, null);
    const tempDir = path.join(fs.realpathSync(path.dirname(handle.databasePath)), SQLITE_TEMP_DIR_NAME);
    const temps = record.open.filter((link) => link.includes('etilqs_'));
    assert.ok(temps.length > 0, `a temp file is open: ${record.open.join(', ')}`);
    assert.ok(temps.every((link) => link.startsWith(`${tempDir}${path.sep}`)), `temp files outside ${tempDir}: ${temps.join(', ')}`);
  } finally {
    await handle.kill();
    handle.cleanup();
  }
});

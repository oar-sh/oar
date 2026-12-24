import assert from 'node:assert/strict';

import { pointSqliteTempDir } from './database-file.mjs';

// Test harness (not shipped: *-test-harness.mjs): the relay's environment on
// Windows once pointSqliteTempDir moved TMP and TEMP to the data folder's
// tmp/, for the tests of the children that must get the system's TEMP back.

export const SYSTEM_TEMP = 'C:\\Users\\dev\\AppData\\Local\\Temp';

/** The pointed environment itself: TMP and TEMP are D:\oar-data\tmp. */
export function pointedWindowsEnv(extra = {}) {
  const env = { TMP: SYSTEM_TEMP, TEMP: SYSTEM_TEMP, Path: 'C:\\Windows', ...extra };
  const fsImpl = { mkdirSync() {}, lstatSync() { throw new Error('no such folder'); } };
  const dataTemp = pointSqliteTempDir('D:\\oar-data', { platform: 'win32', env, fsImpl, logger: null });
  assert.deepEqual([env.TMP, env.TEMP], [dataTemp, dataTemp], 'the relay itself runs with the data tmp/');
  return env;
}

/** A copy of it, as a service is handed one (spawn options, npm's env). */
export const pointedWindowsEnvCopy = (extra = {}) => ({ ...pointedWindowsEnv(extra) });

export function assertSystemTemp(env, label = 'the child') {
  assert.deepEqual([env?.TMP, env?.TEMP], [SYSTEM_TEMP, SYSTEM_TEMP], `${label} gets the system's TEMP`);
}

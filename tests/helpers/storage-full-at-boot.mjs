/**
 * Preloaded (NODE_OPTIONS `--import`) into a runtime the storage-hold boot
 * test starts (server/server-runtime-boot-storage-fault.test.mjs): the
 * question expiry the runtime runs once at its start, before it listens,
 * throws SQLITE_FULL as on a full disk. Nothing catches it there, so it is
 * the last-resort net's (services/storage-hold.mjs) to answer.
 *
 * Everything else the runtime does with its database runs as usual.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const Database = createRequire(path.join(repoRoot, 'server', 'server-runtime.mjs'))('better-sqlite3');
const prepare = Database.prototype.prepare;

Database.prototype.prepare = function prepareWithFault(sql, ...rest) {
  const statement = prepare.call(this, sql, ...rest);
  if (/^UPDATE relay_questions SET status = 'timed_out'/.test(String(sql).trim())) {
    statement.all = function allWithFault() {
      throw Object.assign(new Error('fixture: database or disk is full'), { code: 'SQLITE_FULL' });
    };
  }
  return statement;
};

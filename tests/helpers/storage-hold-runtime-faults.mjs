/**
 * Preloaded (NODE_OPTIONS `--import`) into a runtime the storage-hold wiring
 * test starts (server/server-runtime-storage-hold-wiring.test.mjs). The mode
 * comes from STORAGE_FAULT; notes go to the file STORAGE_FAULT_OUT, one per line.
 *
 * - after-listen: 1.5 s after the HTTP server listens, a timer throws
 *   SQLITE_FULL that nothing catches: the last-resort net must hold.
 * - low-space: the data volume reports 400 KiB free until the file
 *   STORAGE_FAULT_FREE exists, then 4 GiB; every run of the relay events'
 *   undelivered-watchers query is noted ("watchers-query").
 *
 * Everything else the runtime does runs as usual.
 */

import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mode = process.env.STORAGE_FAULT || '';
const outFile = process.env.STORAGE_FAULT_OUT || '';
const note = (line) => { if (outFile) fs.appendFileSync(outFile, `${line}\n`); };

if (mode === 'after-listen') {
  const listen = http.Server.prototype.listen;
  let armed = false;
  http.Server.prototype.listen = function listenWithFault(...args) {
    if (!armed) {
      armed = true;
      this.once('listening', () => setTimeout(() => {
        note('throwing');
        throw Object.assign(new Error('fixture: database or disk is full'), { code: 'SQLITE_FULL' });
      }, 1500));
    }
    return listen.apply(this, args);
  };
} else if (mode === 'low-space') {
  const freeFlag = process.env.STORAGE_FAULT_FREE || '';
  const statfsSync = fs.statfsSync;
  fs.statfsSync = function statfsWithFault(dir, ...rest) {
    const stats = statfsSync.call(fs, dir, ...rest);
    return { ...stats, bsize: 4096, bavail: freeFlag && fs.existsSync(freeFlag) ? 2 ** 20 : 100 };
  };
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const Database = createRequire(path.join(repoRoot, 'server', 'server-runtime.mjs'))('better-sqlite3');
  const prepare = Database.prototype.prepare;
  Database.prototype.prepare = function prepareWithNote(sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest);
    if (/SELECT DISTINCT watcher_conversation_id FROM relay_events WHERE delivered_at IS NULL/.test(String(sql))) {
      const all = statement.all;
      statement.all = function allWithNote(...args) { note('watchers-query'); return all.apply(this, args); };
    }
    return statement;
  };
}

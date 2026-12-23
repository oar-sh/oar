/**
 * Preloaded (NODE_OPTIONS=--import) next to runtime-probe.mjs by the boot
 * test of SQLite's temp folder: when the runtime exits, it opens a scratch
 * database in the state root, spills a temp table into a temp file, and
 * writes to SQLITE_SPILL_OUT where SQLite put that file (the /proc/self/fd
 * links). SQLite reads SQLITE_TMPDIR once per process, at its first open, so
 * the folder this shows is the one the runtime's boot order set: a later
 * change of the variable would not show here. Linux only (/proc).
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const outFile = String(process.env.SQLITE_SPILL_OUT || '').trim();
const stateRoot = String(process.env.RUNTIME_PROBE_ROOT || '').trim();

process.on('exit', () => {
  if (!outFile || !stateRoot) return;
  const record = { open: [], error: null };
  try {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database(path.join(stateRoot, 'spill-check.db'));
    try {
      db.exec('CREATE TEMP TABLE spill (x)');
      db.pragma('temp.cache_size = 2');
      const insert = db.prepare('INSERT INTO spill (x) VALUES (zeroblob(10000))');
      for (let i = 0; i < 200; i += 1) insert.run();
      for (const fd of fs.readdirSync('/proc/self/fd')) {
        try { record.open.push(fs.readlinkSync(`/proc/self/fd/${fd}`)); } catch {}
      }
    } finally {
      db.close();
    }
  } catch (error) {
    record.error = String(error?.message || error);
  }
  fs.writeFileSync(outFile, JSON.stringify(record));
});

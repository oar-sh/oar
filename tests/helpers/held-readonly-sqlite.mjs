// Preloaded with --import (NODE_OPTIONS): every read-only better-sqlite3
// open fails with SQLITE_CANTOPEN, as on Windows while a relay just ended
// still holds its -shm; other opens are the real ones. It takes the place of
// the module's exports in the require cache, which every later import or
// require of better-sqlite3 (the runtime probe's guard too) gets.
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(path.join(import.meta.dirname, '..', '..', 'server', 'server-runtime.mjs'));
const file = require.resolve('better-sqlite3');
const RealDatabase = require(file);

class HeldReadonlyDatabase extends RealDatabase {
  constructor(filename, options, ...rest) {
    if (options?.readonly) throw Object.assign(new Error(`unable to open ${filename} (held)`), { code: 'SQLITE_CANTOPEN' });
    super(filename, options, ...rest);
  }
}

require.cache[file].exports = HeldReadonlyDatabase;

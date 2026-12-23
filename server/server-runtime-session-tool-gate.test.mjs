'use strict';

// server-runtime.mjs boots a live server on import, so the wiring of the
// session tool gate is pinned by source inspection: both routes get the
// relay database, without which they let a switched-off tool through. The
// gate itself is services/session-tool-gate.test.mjs, the routes' refusals
// their route tests.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimeSource = fs.readFileSync(path.join(__dirname, 'server-runtime.mjs'), 'utf8');

function registration(call) {
  const start = runtimeSource.indexOf(`${call}(app, {`);
  assert.notEqual(start, -1, `missing ${call}(app, {`);
  const end = runtimeSource.indexOf('\n});', start);
  assert.notEqual(end, -1, `${call} has no end`);
  return runtimeSource.slice(start, end);
}

test('the relay_tool and preview routes get the relay database for the session tool gate', () => {
  assert.match(runtimeSource, /^const db = openRelayDatabase\(/m, 'the relay database is `db`');
  for (const call of ['registerRemoteRelayRoutes', 'registerPreviewRoutes']) {
    assert.match(registration(call), /[\s,{]db(,|\s|$)/, `${call} is passed db`);
  }
});

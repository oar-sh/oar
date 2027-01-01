/**
 * The i18n gate over the repository (pnpm run i18n:check runs this file
 * alone, in seconds). Its checks are in scripts/i18n-tools.mjs and have their
 * own tests there; here they run on the real code and catalogs:
 *
 *   1. every catalog is valid, flat, sorted and canonical
 *   2. each area's en.json is current with the t*() calls and data-i18n*
 *      texts of the code; one key has one English
 *   3. areas that list a language in `translated` have every key in it,
 *      every plural category included (other areas: reported, not failing)
 *   4. no stale keys (dynamic prefixes count as used)
 *   5. placeholders (each as often) and tHtml tags equal English's, all or
 *      none of a locale's plural categories, and the translation rules of
 *      scripts/i18n-rules.mjs (RULE_LEVEL: errors fail, warnings print)
 *   6. converted areas: no English outside t*() in their files, and no
 *      English pinned in their tests (read it with tEn)
 *   7. the pseudo-locale keeps every placeholder
 *   and the bundles (dist/<lang>.json) are current.
 *
 * Fixing: pnpm run i18n:extract rewrites en.json and the bundles.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { loadAreas, runGate } from '../../../scripts/i18n-tools.mjs';

test('the i18n gate passes on the repository', async (t) => {
  const { errors, notes, warnings, calls } = await runGate();
  t.diagnostic(`${calls} texts extracted; ${notes.length} catalog${notes.length === 1 ? '' : 's'} not translated yet; ${warnings.length} warning${warnings.length === 1 ? '' : 's'}`);
  for (const line of warnings) t.diagnostic(`warning: ${line}`);
  assert.deepEqual(errors, [], `i18n gate:\n${errors.join('\n')}`);
});

test('the area manifest: W01-W27, the library and the relay areas, each prefix once', async () => {
  const areas = await loadAreas();
  const ids = areas.map((area) => area.id);
  for (let n = 1; n <= 27; n += 1) assert.ok(ids.includes(`W${String(n).padStart(2, '0')}`), `W${n}`);
  for (const id of ['COMMON', 'S-TELEGRAM', 'S-CARDS', 'S-PUSH', 'S-ERRORS']) assert.ok(ids.includes(id), id);
  assert.equal(new Set(areas.map((area) => area.key)).size, areas.length);
  for (const area of areas) {
    assert.match(area.key, /^[a-z][a-zA-Z0-9]*$/, area.id);
    assert.ok(['web', 'server'].includes(area.side), area.id);
    assert.ok(['todo', 'converted'].includes(area.status), area.id);
    assert.ok(Array.isArray(area.translated) && Array.isArray(area.dynamicKeys) && Array.isArray(area.files), area.id);
  }
});

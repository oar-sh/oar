#!/usr/bin/env node
// pnpm run i18n:extract [--area <key>] — writes each area's en.json from the
// t*() calls and data-i18n* texts in the code, then the bundles. Problems
// (a key with two English texts, a key built at run time that no area
// declares, …) are printed and fail the run; the files are written anyway.

import { writeEnglish } from './i18n-tools.mjs';

const args = process.argv.slice(2);
let onlyArea = '';
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--area') { onlyArea = String(args[i + 1] || ''); i += 1; }
  else if (args[i].startsWith('--area=')) onlyArea = args[i].slice('--area='.length);
  else { console.error(`i18n:extract: unknown argument ${args[i]}`); process.exit(2); }
}

const { changed, problems } = await writeEnglish(undefined, { onlyArea });
console.log(changed.length ? `written: ${changed.join(', ')}` : 'en.json and the bundles are current');
if (problems.length) {
  console.error(`\n${problems.length} problem${problems.length === 1 ? '' : 's'}:\n${problems.join('\n')}`);
  process.exit(1);
}

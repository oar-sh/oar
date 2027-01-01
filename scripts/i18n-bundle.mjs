#!/usr/bin/env node
// pnpm run i18n:bundle — merges every area's <lang>.json (web and server)
// into server/public/app/i18n/dist/<lang>.json, one bundle per language,
// sorted and deterministic. The browser and the relay read only the bundles.
// A merge conflict in dist/* is resolved by running this again.

import { writeBundles } from './i18n-tools.mjs';

const changed = await writeBundles();
console.log(changed.length ? `i18n bundles written: ${changed.join(', ')}` : 'i18n bundles are current');

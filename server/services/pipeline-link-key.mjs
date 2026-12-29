'use strict';

// The keys a pipeline's project link gives the milestone and slices of a
// run (pipeline-project-link.mjs), on their own so a reader of the project
// (project-contributors.mjs) can name a step's slice without the engine.

import { createHash } from 'node:crypto';

// The project's key length (project-service PROJECT_LIMITS.key).
const KEY_MAX = 40;
const ID_PREFIXES = ['prj_', 'mst_', 'slc_'];

/** A project key from parts, cut to KEY_MAX with a short hash of the whole when longer. */
export function linkKey(...parts) {
  let key = parts.map((part) => String(part)).join('-').replace(/[^A-Za-z0-9._-]/g, '-');
  if (ID_PREFIXES.some((prefix) => key.toLowerCase().startsWith(prefix))) key = `p-${key}`;
  if (key.length <= KEY_MAX) return key;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 6);
  return `${key.slice(0, KEY_MAX - hash.length - 1)}-${hash}`;
}

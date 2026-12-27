/**
 * The main guard of a worker module that is also imported (by its tests, by
 * another worker): `if (isMainModule(import.meta.url)) main()`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * True when the module at `metaUrl` is the script node was started with.
 * Compares real paths, not URL strings: a `file://` template built from
 * argv[1] never matches on Windows (drive letter, backslashes), for paths
 * URL-encoding changes, or through a symlink. Case-blind on Windows, as
 * server/mcp/oar-mcp-server.mjs. `pathImpl` and `realpath` are for the tests
 * (path.win32 on Linux).
 */
export function isMainModule(metaUrl, argv1 = process.argv[1], { pathImpl = path, realpath = fs.realpathSync } = {}) {
  if (!argv1) return false;
  const windows = pathImpl.sep === '\\';
  try {
    const normalize = (value) => {
      const resolved = realpath(pathImpl.resolve(value));
      return windows ? resolved.toLowerCase() : resolved;
    };
    return normalize(argv1) === normalize(fileURLToPath(metaUrl, { windows }));
  } catch {
    return false;
  }
}

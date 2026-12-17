/**
 * The provider CLI binaries a relay has bound (cli-install-service.mjs's
 * readBoundBinaries and writeBoundBinaries), kept in its config.json.
 *
 * createCliBinaryConfig(deps) is called once, at the relay's start, before the
 * CLI install service is built. It keeps no state: deps.config is the
 * relay's one config object (a getter), read at each call and updated in
 * place, and deps.configPath its file.
 */

import { writeCliBinariesToConfigFile } from './cli-install-service.mjs';

/**
 * @param {object} deps
 * @param {object} deps.config the relay's config (a getter: the runtime's `config` binding)
 * @param {string} deps.configPath the relay's config file
 */
export function createCliBinaryConfig(deps) {
  return {
    readCliBinariesFromConfig: () => readCliBinariesFromConfig(deps),
    writeCliBinariesToConfig: (binaries) => writeCliBinariesToConfig(deps, binaries),
  };
}

// A resolved CLI path is host state, not conversation state, so it lives beside
// the port and the token in config.json rather than in the app_settings table
// (a relay moved to another machine must not carry the old machine's paths in
// its database).
function readCliBinariesFromConfig(deps) {
  const { config } = deps;
  const stored = config?.cliBinaries;
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
}

// Read-modify-write against the file, never a dump of the in-memory `config`:
// that object carries values deliberately kept off disk (a `--token` override,
// the generated fallback token), and writing it back wholesale would persist
// them. The merge, the refusal to write over a config that could not be read,
// and the tmp-file+rename all live in the service so they can be tested — see
// writeCliBinariesToConfigFile() for why each of those is load-bearing.
// Throwing is the contract: bindResolvedBinary() keeps the in-process binding
// and logs the reason.
function writeCliBinariesToConfig(deps, binaries) {
  const { config, configPath } = deps;
  writeCliBinariesToConfigFile(configPath, binaries);
  config.cliBinaries = { ...binaries };
}

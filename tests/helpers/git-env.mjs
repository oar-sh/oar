// Git reads settings from the environment as well as from its files:
// GIT_CONFIG_COUNT with its GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n pairs,
// GIT_CONFIG_PARAMETERS, GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM. A session
// that runs the tests may carry such settings (safe.bareRepository=explicit,
// for one, refuses the bare remotes the tests make), so a test that spawns git
// clears them by name and its git sees only the settings it makes itself.

const NAMES = new Set(['GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']);
const PAIR = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

/** Whether `name` is an environment variable that carries git settings. */
export function isGitConfigEnvName(name) {
  const upper = String(name).toUpperCase();
  return NAMES.has(upper) || PAIR.test(upper);
}

/**
 * Takes the git settings out of `env` (by default this process's own, so the
 * git that the code under test spawns does not see them either).
 */
export function clearGitConfigEnv(env = process.env) {
  for (const name of Object.keys(env)) {
    if (isGitConfigEnvName(name)) delete env[name];
  }
}

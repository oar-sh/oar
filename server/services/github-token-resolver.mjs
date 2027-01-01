// The GitHub token the quota and billing reads use (moved out of
// server-runtime.mjs as it was).
import { execFile as nodeExecFile } from 'child_process';

import { restoreSqliteTempEnv } from './database-file.mjs';

// One `/api/usage` needs the same token for the quota read and the billing
// read, and `gh auth token` costs a process spawn. A short TTL collapses that
// to one spawn per modal open while still picking up a re-login promptly.
export const GITHUB_TOKEN_CACHE_TTL_MS = 60_000;

// The code a missing token's error carries. Its message stays English (logs,
// agents); the usage card words it in the device's locale by this code.
export const GITHUB_TOKEN_UNAVAILABLE = 'GITHUB_TOKEN_UNAVAILABLE';

/** `{ errorCode, errorReason }` of a missing token's error (the reason as gh gave it), else `{}`. */
export function githubTokenErrorFields(error) {
  if (error?.code !== GITHUB_TOKEN_UNAVAILABLE) return {};
  return { errorCode: GITHUB_TOKEN_UNAVAILABLE, errorReason: String(error.reason || '') };
}

/**
 * Resolve a GitHub token for quota/billing reads: an explicit environment
 * token wins, otherwise the CLI's own `gh auth token`. It calls back with
 * `(null, token)`, the token never empty, or with a GITHUB_TOKEN_UNAVAILABLE
 * error: never with neither, so its callers keep no fallback for that.
 */
export function createGitHubTokenResolver({ env = process.env, execFile = nodeExecFile, now = Date.now } = {}) {
  let githubTokenCache = null;
  return function resolveGitHubToken(cb) {
    const envToken = String(env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
    if (envToken) {
      cb(null, envToken);
      return;
    }
    if (githubTokenCache && githubTokenCache.expiresAt > now()) {
      cb(null, githubTokenCache.token);
      return;
    }
    // The system's TEMP, not the data folder's tmp/ the relay points SQLite at.
    execFile('gh', ['auth', 'token'], { env: restoreSqliteTempEnv({ ...env }, { env }) }, (err, stdout, stderr) => {
      const ghToken = String(stdout || '').trim();
      if (!err && ghToken) {
        githubTokenCache = { token: ghToken, expiresAt: now() + GITHUB_TOKEN_CACHE_TTL_MS };
        cb(null, ghToken);
        return;
      }
      githubTokenCache = null;
      const reason = String(stderr || stdout || '').trim();
      const reasonSuffix = reason ? ` (${reason})` : '';
      const error = new Error(`GitHub token unavailable: run gh auth login or set GH_TOKEN/GITHUB_TOKEN${reasonSuffix}`);
      error.code = GITHUB_TOKEN_UNAVAILABLE;
      error.reason = reason;
      cb(error);
    });
  };
}

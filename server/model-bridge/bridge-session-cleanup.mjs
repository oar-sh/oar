// What a deleted or archived conversation of a bridge kind takes with it.
//
// - Delete: the Claude Code session in the kind's own state folder (the
//   transcript and the session folder, as for Claude, then what the killed
//   CLI left there: claude-session-leftovers.mjs) and the session's signature
//   sidecar.
// - Archive: the sidecar alone; the transcript stays so the conversation can
//   come back. A resumed chat then has the reasoning state the transcript
//   carries, and none for what only the sidecar held.
//
// The worker's sidecar is named by its session id: the conversation's SDK
// session id, or the conversation id before it has one. Both are tried.

import nodePath from 'node:path';

import { isModelBridgeProviderType } from '../../shared/model-bridge-providers.mjs';
import { removeClaudeSessionLeftovers } from '../services/claude-session-leftovers.mjs';
import { claudeProjectDirSlug, createClaudeSessionRootResolver } from '../services/claude-session-root-service.mjs';
import { modelBridgeClaudeConfigDir, removeModelBridgeSidecar } from './bridge-paths.mjs';

function text(value) {
  return String(value ?? '').trim();
}

/**
 * @param {object} options
 * @param {string} options.dataDir the relay's data folder
 * @param {Function} options.deleteClaudeCliSession the lifecycle routes' Claude delete
 *   ({ conversation, runtimeSession, resolveRoot }) → { deleted, projectDirPath? }
 */
export function createModelBridgeSessionCleanup({ dataDir = '', deleteClaudeCliSession = null } = {}) {
  const resolvers = new Map();

  function configDirFor(provider) {
    if (!text(dataDir) || !isModelBridgeProviderType(provider)) return '';
    return modelBridgeClaudeConfigDir(dataDir, provider);
  }

  function resolverFor(configDir) {
    if (!resolvers.has(configDir)) {
      resolvers.set(configDir, createClaudeSessionRootResolver({ env: { CLAUDE_CONFIG_DIR: configDir }, homedir: () => '' }));
    }
    return resolvers.get(configDir).resolveClaudeSessionRoot;
  }

  /** Removes the sidecars of the given session ids; how many there were. */
  function removeSidecars(provider, ids = []) {
    const configDir = configDirFor(provider);
    if (!configDir) return 0;
    let removed = 0;
    for (const id of new Set(ids.map(text).filter(Boolean))) {
      try { if (removeModelBridgeSidecar(configDir, id)) removed += 1; } catch { /* best effort */ }
    }
    return removed;
  }

  /** The delete of a bridge conversation's CLI session; `{ deleted }` as the other providers'. */
  function deleteCliSession({ conversation, conversationId, sdkSessionId, runtimeSession }) {
    const provider = text(runtimeSession?.provider_type).toLowerCase();
    const configDir = configDirFor(provider);
    if (!configDir) return { deleted: null };
    const sidecars = removeSidecars(provider, [sdkSessionId, conversationId, runtimeSession?.sdk_session_id]);
    const outcome = typeof deleteClaudeCliSession === 'function'
      ? deleteClaudeCliSession({ conversation, runtimeSession, resolveRoot: resolverFor(configDir) })
      : { deleted: null };
    const nativeSessionId = text(runtimeSession?.claude_native_session_id);
    let leftovers = [];
    if (nativeSessionId) {
      const workspaceRoot = text(conversation?.runtime_workspace_root_path || conversation?.configured_workspace_root_path);
      const projectDirPath = outcome.projectDirPath
        || (workspaceRoot ? nodePath.join(configDir, 'projects', claudeProjectDirSlug(workspaceRoot)) : '');
      leftovers = removeClaudeSessionLeftovers({ configRoot: configDir, nativeSessionId, projectDirPath });
    }
    if (outcome.deleted === null && (leftovers.length || sidecars)) return { deleted: true };
    return { deleted: outcome.deleted };
  }

  /** Where a bridge conversation's CLI session lives (the Claude layout in its kind's folder), or null. */
  function resolveSessionRoot(provider, args) {
    const configDir = configDirFor(text(provider).toLowerCase());
    return configDir ? resolverFor(configDir)(args) : null;
  }

  return { configDirFor, removeSidecars, deleteCliSession, resolveSessionRoot };
}

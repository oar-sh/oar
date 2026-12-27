// Where a bridge kind's workers keep their state, under the relay's data
// folder: the CLI's own Claude Code state per kind (its transcripts, never
// the host's ~/.claude), and in it the signature sidecar of each session.

import fs from 'node:fs';
import path from 'node:path';

import { isModelBridgeProviderType } from '../../shared/model-bridge-providers.mjs';

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The Claude Code state folder of a bridge kind's workers. */
export function modelBridgeClaudeConfigDir(dataDir, kind) {
  if (!isModelBridgeProviderType(kind)) throw new Error(`model-bridge: not a bridge kind: ${kind}`);
  return path.join(path.resolve(String(dataDir)), `${String(kind).toLowerCase()}-claude`);
}

/** The signature sidecar of one relay session, or '' for an id that is no file name. */
export function modelBridgeSidecarPath(configDir, sessionId) {
  const id = String(sessionId || '').trim();
  if (!configDir || !SESSION_ID_PATTERN.test(id)) return '';
  return path.join(String(configDir), 'oar-model-bridge', `${id}.signatures.jsonl`);
}

/** Removes a session's sidecar (archive, delete); true when there was one. */
export function removeModelBridgeSidecar(configDir, sessionId) {
  const file = modelBridgeSidecarPath(configDir, sessionId);
  if (!file || !fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.tmp`, { force: true });
  return true;
}

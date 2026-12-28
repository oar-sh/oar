'use strict';

// How the agy/Grok bridge (server/mcp/oar-mcp-bridge.mjs) gets its token
// without reading the relay's agent key and without the token crossing the
// host's MCP config (ACP's session/new carries a launch, env included, to the
// host).
//
// 1. The gateway mints a one-time code per server when it delivers servers to
//    a session whose CLI starts bridges (createBridgeHandoff().issue): 32
//    random bytes, kept in memory only, bound to (conversation, server),
//    good for 60 s and for one claim.
// 2. The worker writes it to <dataDir>/run/mcp-bridge/<conversation>/<server>.code
//    just before it starts the CLI (writeBridgeHandoff): the folder 0700 (an
//    ACL for the relay user alone on Windows), the file 0600. The bridge's
//    argv names that path; the path is no secret.
// 3. The bridge reads the file, deletes it and swaps the code at the gateway
//    (POST /bridge/claim) for an oarg2_ token of that conversation and server.
// 4. It renews that token with itself (POST /bridge/renew) before it ends.
//    A renew is refused for a token minted before a revocation: archiving the
//    session, switching the server off or deleting it, and the relay's start
//    (codes and revocations live in memory: a bridge from before a restart
//    claims again when its CLI is started again).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { requireWindowsSystemTool, windowsOwnerOnlyAclArgs } from '../../gemini-plan/agy-paths.mjs';

export const BRIDGE_CODE_TTL_MS = 60_000;
export const BRIDGE_CODE_MAX = 1024;
export const BRIDGE_HANDOFF_DIR = Object.freeze(['run', 'mcp-bridge']);
export const BRIDGE_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CONVERSATION_PART = /^[A-Za-z0-9_-]{1,128}$/;
const SERVER_PART = /^[a-z][a-z0-9_-]{1,23}$/;
// A token minted in the same second as a revocation counts as before it:
// a token's mint time is known to the second only (relay-credentials.mjs).
const REVOCATION_SLACK_MS = 1000;

/**
 * The gateway's side: the codes it handed out and what it revoked since it
 * started. `now` is a clock (ms).
 */
export function createBridgeHandoff({ now = Date.now, codeTtlMs = BRIDGE_CODE_TTL_MS, maxCodes = BRIDGE_CODE_MAX, randomBytes = crypto.randomBytes } = {}) {
  const startedAt = now();
  const codes = new Map();
  const conversationEpochs = new Map();
  const serverEpochs = new Map();

  function prune(at) {
    for (const [code, entry] of codes) if (entry.expiresAt <= at) codes.delete(code);
    while (codes.size >= maxCodes) codes.delete(codes.keys().next().value);
  }

  return {
    startedAt,

    /** A fresh one-time code for (conversation, server), or '' when either is not a valid name. */
    issue(conversationId, server) {
      const id = String(conversationId || '');
      const name = String(server || '');
      if (!CONVERSATION_PART.test(id) || !SERVER_PART.test(name)) return '';
      const at = now();
      prune(at);
      const code = randomBytes(32).toString('base64url');
      codes.set(code, { conversationId: id, server: name, expiresAt: at + codeTtlMs });
      return code;
    },

    /**
     * { conversationId, server } for a code handed out within its TTL for
     * `server`, else null. Any attempt uses the code up, a wrong one too.
     */
    claim(code, server) {
      const text = String(code || '');
      if (!BRIDGE_CODE_PATTERN.test(text)) return null;
      const entry = codes.get(text);
      if (!entry) return null;
      codes.delete(text);
      if (entry.expiresAt <= now() || entry.server !== String(server || '')) return null;
      return { conversationId: entry.conversationId, server: entry.server };
    },

    /** A session archived or gone: its bridge tokens renew no more, and its open codes go. */
    revokeConversation(conversationId) {
      const id = String(conversationId || '');
      conversationEpochs.set(id, now());
      for (const [code, entry] of codes) if (entry.conversationId === id) codes.delete(code);
    },

    /** A server switched off or deleted: its bridge tokens renew no more, and its open codes go. */
    revokeServer(server) {
      const name = String(server || '');
      serverEpochs.set(name, now());
      for (const [code, entry] of codes) if (entry.server === name) codes.delete(code);
    },

    /** Whether a verified bridge token ({ conversationId, server, mintedAt }) was minted before a revocation. */
    revoked({ conversationId, server, mintedAt } = {}) {
      const minted = Number(mintedAt);
      if (!Number.isFinite(minted) || minted < startedAt) return true;
      const epochs = [conversationEpochs.get(String(conversationId || '')), serverEpochs.get(String(server || ''))];
      return epochs.some((epoch) => epoch !== undefined && minted < epoch + REVOCATION_SLACK_MS);
    },

    /** How many codes wait for a claim (tests). */
    pending: () => codes.size,
  };
}

/** `<dataDir>/run/mcp-bridge/<conversation>/<server>.code`, or '' when a part is not a plain name. */
export function bridgeHandoffPath(dataDir, conversationId, server) {
  const dir = String(dataDir || '');
  const id = String(conversationId || '');
  const name = String(server || '');
  if (!dir || !path.isAbsolute(dir) || !CONVERSATION_PART.test(id) || !SERVER_PART.test(name)) return '';
  return path.join(dir, ...BRIDGE_HANDOFF_DIR, id, `${name}.code`);
}

function defaultRunAcl(args) {
  const result = spawnSync(requireWindowsSystemTool('icacls'), args, { windowsHide: true, encoding: 'utf8', shell: false });
  if (result.status !== 0) throw new Error(`icacls failed (${result.status})`);
}

/**
 * The worker's side: writes `code` where the bridge of (conversation,
 * server) reads it, the folder private (0700, or the relay user's ACL alone
 * on Windows) and the file 0600, created anew. Returns the path; throws when
 * it cannot be written privately.
 */
export function writeBridgeHandoff({ dataDir, conversationId, server, code, fsImpl = fs, platform = process.platform, env = process.env, runAcl = defaultRunAcl } = {}) {
  const file = bridgeHandoffPath(dataDir, conversationId, server);
  if (!file) throw new Error('mcp-bridge: no handoff path');
  if (!BRIDGE_CODE_PATTERN.test(String(code || ''))) throw new Error('mcp-bridge: not a handoff code');
  const dir = path.dirname(file);
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform === 'win32') {
    const user = String(env?.USERNAME || '').trim();
    if (!user) throw new Error('mcp-bridge: no USERNAME for the handoff folder ACL');
    runAcl(windowsOwnerOnlyAclArgs(dir, user));
  } else {
    // mkdir's mode is masked by the umask and leaves an existing folder as it was.
    fsImpl.chmodSync(dir, 0o700);
  }
  // Created anew (wx), so a file or link put there before is never written through.
  fsImpl.rmSync(file, { force: true });
  fsImpl.writeFileSync(file, String(code), { mode: 0o600, flag: 'wx' });
  if (platform !== 'win32') fsImpl.chmodSync(file, 0o600);
  return file;
}

/**
 * The bridge's side: the code in `file` (a `.code` file), which is deleted
 * whatever it holds; '' when there is none.
 */
export function takeBridgeHandoff(file, { fsImpl = fs } = {}) {
  const name = String(file || '');
  if (!name || !path.isAbsolute(name) || path.extname(name) !== '.code') return '';
  let text = '';
  try {
    const stat = fsImpl.lstatSync(name);
    if (stat.isFile() && stat.size <= 256) text = fsImpl.readFileSync(name, 'utf8');
  } catch {
    return '';
  } finally {
    try { fsImpl.rmSync(name, { force: true }); } catch {}
  }
  const code = text.trim();
  return BRIDGE_CODE_PATTERN.test(code) ? code : '';
}

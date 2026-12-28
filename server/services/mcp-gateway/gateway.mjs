'use strict';

// The OAR MCP gateway (plan §7): the loopback listener (listener.mjs) in
// front of the core (downstream.mjs), which checks every request, keeps the
// upstream sessions (upstream-http.mjs), fences what servers say (fence.mjs)
// and keeps their health (health.mjs). The relay starts it at boot through
// the pipeline parts, which hold the registry and the secret store too.

import { createMcpGatewayCore } from './downstream.mjs';
import { createMcpGatewayListener } from './listener.mjs';
import { createMcpPackageStore } from '../mcp-package-store.mjs';
import { createBridgeHandoff } from './bridge-handoff.mjs';

/**
 * @param {object} options
 * @param {object} options.db
 * @param {string} options.dataDir
 * @param {Function} options.verifyToken   token => { conversationId } | null (owner-secret-store's verifyGatewayToken)
 * @param {Function} [options.mintBridgeToken]    (conversationId, server) => oarg2_ token (owner-secret-store's)
 * @param {Function} [options.verifyBridgeToken]  token => { conversationId, server, expiresAt, mintedAt } | null
 * Without both, the agy/Grok bridge paths are closed and no session gets a handoff code.
 */
export function createMcpGateway({ db, dataDir, verifyToken, mintBridgeToken = null, verifyBridgeToken = null, logger = console, fetchImpl = globalThis.fetch, wired, host, limits, stdio, packages, now } = {}) {
  // A stdio server's package runs from where the package store installed it.
  const packageStore = packages || createMcpPackageStore({ dataDir, logger });
  const core = createMcpGatewayCore({
    db, fetchImpl, logger, packageBin: (record) => packageStore.binPath(record),
    ...(wired ? { wired } : {}), ...(stdio ? { stdio } : {}),
  });
  const handoff = createBridgeHandoff(now ? { now } : {});
  const bridge = typeof mintBridgeToken === 'function' && typeof verifyBridgeToken === 'function'
    ? { mint: mintBridgeToken, verify: verifyBridgeToken, handoff }
    : null;
  const listener = createMcpGatewayListener({ dataDir, verifyToken, core, bridge, logger, ...(host ? { host } : {}), ...(limits ? { limits } : {}) });
  let starting = null;

  return {
    /** Listens; resolves the port. A failure is logged and leaves the gateway off. */
    start() {
      starting ??= listener.start().then((port) => {
        logger.info?.(`[mcp-gateway] listening on 127.0.0.1:${port}`);
        return port;
      }, (error) => {
        starting = null;
        logger.warn?.(`[mcp-gateway] could not listen: ${String(error?.code || error?.name || 'error')}`);
        return 0;
      });
      return starting;
    },
    port: () => listener.port(),
    address: () => listener.address(),
    url: (name) => listener.url(name),
    test: (name, options) => core.test(name, options),
    health: (name) => core.health.view(name),
    calls: (name) => core.health.calls(name),
    logs: (name) => core.logs(name),
    packages: () => packageStore,
    /** A one-time code for the bridge of (conversation, server), '' when the bridge paths are closed. */
    issueBridgeCode: (conversationId, server) => (bridge ? handoff.issue(conversationId, server) : ''),
    dropServer: (name) => {
      core.dropServer(name);
      // Switched off or deleted: its bridges renew no more.
      if (!core.serverOn(name)) handoff.revokeServer(name);
    },
    dropConversation: (id) => {
      core.dropConversation(id);
      handoff.revokeConversation(id);
    },
    openSessions: () => core.openSessions(),
    async close() {
      core.close();
      await listener.close();
    },
  };
}

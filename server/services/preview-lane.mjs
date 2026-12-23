// The preview lane, as the runtime wires it: the lane's config (and a warning
// per config error), the static previews' workspace root, the persisted
// preview registry, the proxy server on the lane's own port, the health probe
// and the runtime's previewLane state. The runtime makes one, where the lane
// stood, and registers the /api/previews routes on what this returns. The
// config, the registry, the proxy and the probe are made when this is, with
// the config, the log prefix and the database read then, as at boot before;
// the callbacks read deps at each call. Each of the four has one instance,
// owned by the object this returns; making it binds no port: the runtime's
// listen() starts the proxy and then the probe, as before.

import { createPreviewMaxLiveSetting, createPreviewRegistry, normalizePreviewsConfig } from './preview-registry-service.mjs';
import { createPreviewProxyServer } from './preview-proxy-server.mjs';
import { createPreviewHealthProbe } from './preview-health-probe.mjs';
import { createSqlitePreviewStore, isSameHostBoot, readHostBootId } from './preview-store.mjs';
import { validateStaticRootInAny } from './preview-static-handler.mjs';
import { isRelayCredential } from '../../shared/relay-credentials.mjs';

export function createPreviewLane(deps) {
  const previewsConfig = normalizePreviewsConfig(deps.config.previews || {}, {
    env: process.env,
    relayPort: deps.config.port,
    // Hostname comparison, not origin: cookies ignore the port, so a preview on
    // the relay's hostname would share the relay's auth cookie no matter the port.
    relayHostnames: [
      ...(Array.isArray(deps.config.publicHostnames) ? deps.config.publicHostnames : []),
      'localhost',
      '127.0.0.1',
    ],
  });
  for (const previewConfigError of previewsConfig.errors) {
    console.warn(`${deps.runtimeLogPrefix()}PREVIEW LANE disabled: ${previewConfigError}`);
  }
  // Static previews are jailed to the conversation's workspace root; a preview
  // registered without a conversation falls back to the server-wide root.
  const resolvePreviewWorkspaceRoot = (conversationId) => {
    if (String(conversationId || '').trim()) {
      const state = deps.resolveConversationWorkspaceState({ conversationId });
      const rootPath = String(state?.currentWorkspaceRootPath || '').trim();
      if (rootPath) return rootPath;
    }
    return deps.currentWorkspaceRootPath();
  };
  // Persisted in the previews table and restored here, each row checked again
  // with the registration rules (see createPreviewRegistry).
  const previewRegistry = createPreviewRegistry({
    config: previewsConfig,
    maxLiveSetting: createPreviewMaxLiveSetting(deps.stmts),
    onChange: ({ previews }) => {
      try { deps.io.emit('previews', { previews }); } catch {}
    },
    store: createSqlitePreviewStore(deps.db, { logger: console }),
    hostBootId: readHostBootId(),
    isSameHostBoot,
    checkConversation: (conversationId) => {
      const row = deps.stmts.getConvAnyStatus.get(conversationId);
      return !!row && row.status !== 'deleted';
    },
    // At boot no worker has reported, so the configured root comes first while
    // the preview may have been registered under the worker's runtime root:
    // either of the conversation's roots keeps it.
    checkStaticRoot: (rootDir, conversationId) => {
      const state = String(conversationId || '').trim()
        ? deps.resolveConversationWorkspaceState({ conversationId }) : null;
      return validateStaticRootInAny(rootDir, [
        resolvePreviewWorkspaceRoot(conversationId),
        state?.runtimeWorkspaceRootPath,
        state?.configuredWorkspaceRootPath,
      ]);
    },
  });
  const previewProxyServer = createPreviewProxyServer({
    registry: previewRegistry,
    logger: console,
    // Withheld from forwarded requests so a previewed app never sees a relay
    // credential, even if a hand-crafted request carries one: every prefixed
    // one by its shape, a legacy owner token by its hash.
    isRelayBearerToken: (value) => isRelayCredential(value) || deps.ownerSecretStore.verifyOwnerToken(value),
  });
  const previewHealthProbe = createPreviewHealthProbe({ registry: previewRegistry });
  deps.runtimeState.previewLane = {
    get enabled() { return previewsConfig.enabled; },
    get listening() { return previewProxyServer.listening; },
    get publicBaseUrl() { return previewsConfig.publicBaseUrl; },
    get count() { return previewRegistry.size; },
    get errors() { return previewsConfig.errors; },
  };

  return { previewsConfig, resolvePreviewWorkspaceRoot, previewRegistry, previewProxyServer, previewHealthProbe };
}

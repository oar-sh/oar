// The relay's two tunnels, as the runtime wires them: the SSH reverse tunnel
// and the Cloudflare tunnel, each with the runtime's state fields set to its
// state. The runtime makes one, where the tunnels stood. The managers are
// made when this is, with the config, the log prefix, io and the config
// folder read then, as at boot before; the shutdown flag and the queue waker
// are read from deps at each call. Each manager and its state has one
// instance, owned by the object this returns; making it starts nothing.

import { createSshTunnelManager } from './ssh-tunnel-manager-service.mjs';
import { createCloudflaredTunnelManager } from './cloudflared-tunnel-service.mjs';

export function createRelayTunnels(deps) {
  const { config, runtimeLogPrefix, io, configBaseDir, runtimeState } = deps;
  const sshTunnelManager = createSshTunnelManager({
    tunnelConfig: config.sshTunnel || {},
    localPort: config.port || 3333,
    runtimeLogPrefix,
    io,
    logger: console,
    runtimeShutdownRef: () => deps.runtimeShutdownStarted,
    configBaseDir,
    onBlockingLifted: () => { deps.wakeSessionWorkerQueue('ssh-tunnel-connected'); },
  });
  const tunnelState = sshTunnelManager.state;
  runtimeState.tunnelState = tunnelState;

  // Independent of the SSH tunnel above; both modes may run simultaneously.
  const cloudflaredTunnelManager = createCloudflaredTunnelManager({
    tunnelConfig: config.cloudflaredTunnel || {},
    runtimeLogPrefix,
    io,
    logger: console,
    runtimeShutdownRef: () => deps.runtimeShutdownStarted,
    configBaseDir,
    onBlockingLifted: () => { deps.wakeSessionWorkerQueue('cloudflared-tunnel-connected'); },
  });
  runtimeState.cloudflaredTunnelState = cloudflaredTunnelManager.state;

  return { sshTunnelManager, tunnelState, cloudflaredTunnelManager };
}

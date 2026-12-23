import test from 'node:test';
import assert from 'node:assert/strict';

import { createRelayTunnels } from './relay-tunnels.mjs';

// The tunnels over fakes, both off: no binary and no network. The shutdown
// flag and the queue waker throw if they are read while the tunnels are made.
function harness(config = {}) {
  const emitted = [];
  const runtimeState = {};
  const deps = {
    config,
    runtimeLogPrefix: () => '[test] ',
    io: { emit: (event, payload) => emitted.push({ event, payload }) },
    configBaseDir: '/home/dev/relay',
    runtimeState,
  };
  for (const name of ['runtimeShutdownStarted', 'wakeSessionWorkerQueue']) {
    Object.defineProperty(deps, name, {
      get() { throw new Error(`${name} read while the tunnels were made`); },
      configurable: true,
    });
  }
  return { tunnels: createRelayTunnels(deps), runtimeState, emitted };
}

test('makes both tunnels off and sets the runtime state fields to their state', () => {
  const { tunnels, runtimeState } = harness({ sshTunnel: {}, cloudflaredTunnel: {}, port: 4444 });
  assert.deepEqual(Object.keys(tunnels).sort(), ['cloudflaredTunnelManager', 'sshTunnelManager', 'tunnelState']);
  assert.equal(tunnels.tunnelState, tunnels.sshTunnelManager.state);
  assert.equal(runtimeState.tunnelState, tunnels.sshTunnelManager.state);
  assert.equal(runtimeState.cloudflaredTunnelState, tunnels.cloudflaredTunnelManager.state);
  assert.equal(tunnels.tunnelState.blocking, false);
  assert.equal(runtimeState.cloudflaredTunnelState.blocking, false);
});

test('with no tunnel config both are off, and report through the io they were given', () => {
  const { tunnels, emitted } = harness({});
  assert.equal(tunnels.tunnelState.enabled, false);
  assert.equal(tunnels.cloudflaredTunnelManager.state.enabled, false);
  tunnels.sshTunnelManager.emitStatus();
  tunnels.cloudflaredTunnelManager.emitStatus();
  assert.equal(emitted.length, 2);
});

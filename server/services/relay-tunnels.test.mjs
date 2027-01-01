import test from 'node:test';
import assert from 'node:assert/strict';

import { buildReadyBannerData, createRelayTunnels } from './relay-tunnels.mjs';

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

// A tunnel host and a LAN address as long as they come: the URL fields keep
// them whole (the oar url command builds the tunnel URL and the sign-in link
// from remoteUrl).
const LONG_HOST = 'relay-0123456789abcdefghij.example.com';

test('the ready banner keeps the whole tunnel host and LAN address in its URLs and its box', () => {
  assert.ok(LONG_HOST.length > 30, 'longer than the old 30-character cut');
  const banner = buildReadyBannerData({
    port: 4100,
    localIp: '192.168.100.200',
    localhostOnly: false,
    listenHost: '0.0.0.0',
    tunnel: { enabled: true, mode: 'managed', host: LONG_HOST, remoteBindMode: 'public' },
  });
  assert.equal(banner.remoteUrl, `https://${LONG_HOST}/`);
  assert.equal(banner.networkUrl, 'http://192.168.100.200:4100/');
  assert.equal(banner.networkText, banner.networkUrl);
  assert.equal(banner.localUrl, 'http://localhost:4100/');
  assert.equal(banner.listenHost, '0.0.0.0');
  assert.ok(banner.lines.some((line) => line.includes(`https://${LONG_HOST}/`)), 'the box shows the whole host');
  assert.ok(banner.lines.some((line) => line.includes('mode=public')));
  // A short address keeps the box as it was.
  const short = buildReadyBannerData({ port: 4100, localIp: '10.0.0.2', localhostOnly: false, tunnel: { enabled: true, mode: 'managed', host: 'relay.example.com', remoteBindMode: 'public' } });
  assert.equal(short.lines[5], `║  Remote:     ${'https://relay.example.com/'.padEnd(47)} ║`);
  assert.ok(short.lines.every((line) => line.length === short.lines[0].length));
});

test('the ready banner: localhost only has no LAN URL, and a tunnel that is off or not managed has no remote URL', () => {
  const local = buildReadyBannerData({ port: 4100, localIp: '192.168.100.200', localhostOnly: true, tunnel: { enabled: true, mode: 'managed', host: LONG_HOST } });
  assert.equal(local.networkUrl, null);
  assert.equal(local.networkText, 'disabled (localhost only)');
  assert.equal(local.remoteUrl, `https://${LONG_HOST}/`);
  for (const tunnel of [{}, { enabled: false, mode: 'managed', host: LONG_HOST }, { enabled: true, mode: 'manual', host: LONG_HOST }]) {
    const banner = buildReadyBannerData({ port: 4100, localIp: '10.0.0.2', localhostOnly: false, tunnel });
    assert.equal(banner.remoteUrl, null);
    assert.ok(!banner.lines.some((line) => line.includes('Remote:')));
  }
});

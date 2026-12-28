import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  AGENT_TOKEN_KINDS,
  BRIDGE_TOKEN_TTL_MS,
  GATEWAY_TOKEN_PREFIX,
  GATEWAY_TOKEN_REFRESH_MS,
  GATEWAY_TOKEN_TTL_MS,
  RELAY_CREDENTIAL_PATTERN,
  agentKeyBytes,
  gatewayTokenFresh,
  isRelayCredential,
  mintAgentKey,
  mintAgentTokenWithKey,
  mintBridgeTokenWithKey,
  mintGatewayTokenWithKey,
  mintStepTokenWithKey,
  redactRelayCredentials,
  verifyAgentTokenWithKey,
  verifyBridgeTokenWithKey,
  verifyGatewayTokenWithKey,
  verifyStepTokenWithKey,
} from '../../../shared/relay-credentials.mjs';
import { TURN_CEILING_MAX_MINUTES } from '../../../shared/turn-ceiling.mjs';

const KEY = mintAgentKey();
const OTHER = mintAgentKey();

const T0 = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;

test('a gateway token names its conversation and only verifies under its key', () => {
  const token = mintGatewayTokenWithKey(KEY, 'conv-1', { now: T0 });
  assert.ok(token.startsWith(GATEWAY_TOKEN_PREFIX));
  assert.deepEqual(verifyGatewayTokenWithKey(KEY, token, { now: T0 }), { conversationId: 'conv-1' });
  assert.deepEqual(verifyGatewayTokenWithKey(KEY, mintGatewayTokenWithKey(KEY, 'conv-1')), { conversationId: 'conv-1' }, 'the real clock');
  assert.equal(verifyGatewayTokenWithKey(OTHER, token, { now: T0 }), null);
  assert.equal(mintGatewayTokenWithKey(KEY, 'conv-1', { now: T0 }), token);
  assert.notEqual(mintGatewayTokenWithKey(KEY, 'conv-2', { now: T0 }), token);
  assert.notEqual(mintGatewayTokenWithKey(KEY, 'conv-1', { now: T0 + HOUR }), token, 'each delivery mints a new token');
});

test('a gateway token expires: refused from its expiry on', () => {
  const token = mintGatewayTokenWithKey(KEY, 'conv-1', { now: T0 });
  assert.deepEqual(verifyGatewayTokenWithKey(KEY, token, { now: T0 + GATEWAY_TOKEN_TTL_MS - 1000 }), { conversationId: 'conv-1' });
  assert.equal(verifyGatewayTokenWithKey(KEY, token, { now: T0 + GATEWAY_TOKEN_TTL_MS }), null);
  assert.equal(verifyGatewayTokenWithKey(KEY, token, { now: T0 + 30 * 24 * HOUR }), null);
  const short = mintGatewayTokenWithKey(KEY, 'conv-1', { now: T0, ttlMs: HOUR });
  assert.equal(verifyGatewayTokenWithKey(KEY, short, { now: T0 + 2 * HOUR }), null);
  assert.equal(verifyGatewayTokenWithKey(KEY, token, { now: Number.NaN }), null, 'no clock, no pass');
});

test('a token for another conversation, a moved expiry or an old token without expiry is refused', () => {
  const token = mintGatewayTokenWithKey(KEY, 'conv-1', { now: T0 });
  const [id, expiry, mac] = token.slice(GATEWAY_TOKEN_PREFIX.length).split('.');
  const otherId = Buffer.from('conv-2').toString('base64url');
  assert.equal(verifyGatewayTokenWithKey(KEY, `${GATEWAY_TOKEN_PREFIX}${otherId}.${expiry}.${mac}`, { now: T0 }), null);
  const later = (parseInt(expiry, 36) + 30 * 24 * 3600).toString(36);
  assert.equal(verifyGatewayTokenWithKey(KEY, `${GATEWAY_TOKEN_PREFIX}${id}.${later}.${mac}`, { now: T0 }), null, 'the MAC covers the expiry');
  // The old format, a genuine one: oarg1_<id>.<HMAC(key, "mcpgw\0" + id)>, no expiry.
  const oldMac = crypto.createHmac('sha256', agentKeyBytes(KEY)).update('mcpgw\u0000conv-1').digest('base64url');
  assert.equal(verifyGatewayTokenWithKey(KEY, `${GATEWAY_TOKEN_PREFIX}${id}.${oldMac}`, { now: T0 }), null);
  assert.equal(verifyGatewayTokenWithKey(KEY, `${GATEWAY_TOKEN_PREFIX}${id}.${mac}`, { now: T0 }), null);
});

test('a changed id, mac or spelling is refused', () => {
  const token = mintGatewayTokenWithKey(KEY, 'conv-1', { now: T0 });
  const [id, expiry, mac] = token.slice(GATEWAY_TOKEN_PREFIX.length).split('.');
  const flipped = `${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`;
  const ok = { now: T0 };
  assert.equal(verifyGatewayTokenWithKey(KEY, `${GATEWAY_TOKEN_PREFIX}${id}.${expiry}.${flipped}`, ok), null);
  assert.equal(verifyGatewayTokenWithKey(KEY, `${GATEWAY_TOKEN_PREFIX}${id}=.${expiry}.${mac}`, ok), null);
  assert.equal(verifyGatewayTokenWithKey(KEY, `${GATEWAY_TOKEN_PREFIX}${id}.0${expiry}.${mac}`, ok), null, 'canonical expiry only');
  assert.equal(verifyGatewayTokenWithKey(KEY, `${GATEWAY_TOKEN_PREFIX}${id}.${expiry}=.${mac}`, ok), null);
  assert.equal(verifyGatewayTokenWithKey(KEY, `${GATEWAY_TOKEN_PREFIX}${id}.${expiry}.${mac}.x`, ok), null);
  assert.equal(verifyGatewayTokenWithKey(KEY, '', ok), null);
  assert.throws(() => mintGatewayTokenWithKey(KEY, 'a\nb'));
});

test('a worker keeps a token only while it outlasts a turn', () => {
  const token = mintGatewayTokenWithKey(KEY, 'conv-1', { now: T0 });
  assert.equal(gatewayTokenFresh(token, { now: T0 }), true);
  assert.equal(gatewayTokenFresh(token, { now: T0 + GATEWAY_TOKEN_TTL_MS - GATEWAY_TOKEN_REFRESH_MS - 1000 }), true);
  assert.equal(gatewayTokenFresh(token, { now: T0 + GATEWAY_TOKEN_TTL_MS - GATEWAY_TOKEN_REFRESH_MS }), false);
  assert.equal(gatewayTokenFresh('oarg1_YzE.fake-mac', { now: T0 }), false, 'an old token without expiry');
  assert.equal(gatewayTokenFresh('', { now: T0 }), false);
});

test('the refresh margin outlasts the highest turn ceiling; only a turn without one can outlive its token', () => {
  // A delivery respawns the CLI once less than the margin is left, so every
  // turn starts with at least GATEWAY_TOKEN_REFRESH_MS on its token.
  assert.ok(TURN_CEILING_MAX_MINUTES * 60_000 < GATEWAY_TOKEN_REFRESH_MS);
  assert.ok(GATEWAY_TOKEN_REFRESH_MS < GATEWAY_TOKEN_TTL_MS);
  // The worst case a fresh-enough token gives a turn that started at T0.
  const token = mintGatewayTokenWithKey(KEY, 'conv-1', { now: T0 - (GATEWAY_TOKEN_TTL_MS - GATEWAY_TOKEN_REFRESH_MS) + 1000 });
  assert.equal(gatewayTokenFresh(token, { now: T0 }), true, 'kept at the turn start');
  assert.deepEqual(verifyGatewayTokenWithKey(KEY, token, { now: T0 + TURN_CEILING_MAX_MINUTES * 60_000 }), { conversationId: 'conv-1' }, 'valid at the highest ceiling');
  assert.equal(verifyGatewayTokenWithKey(KEY, token, { now: T0 + GATEWAY_TOKEN_REFRESH_MS + 1000 }), null, 'a turn with no ceiling outlives it (documented, no re-mint)');
});

test('domain separation: no step or agent token is a gateway token, and back', () => {
  const step = mintStepTokenWithKey(KEY, 'conv-1');
  const gateway = mintGatewayTokenWithKey(KEY, 'conv-1');
  const agent = mintAgentTokenWithKey(KEY, { kind: AGENT_TOKEN_KINDS.session, subject: 'conv-1' });
  // The same id under the same key gives another MAC in each domain.
  assert.notEqual(step.split('.')[1], gateway.split('.')[2]);
  assert.equal(verifyGatewayTokenWithKey(KEY, step), null);
  assert.equal(verifyGatewayTokenWithKey(KEY, `oarg1_${step.slice('oart1_'.length)}`), null);
  assert.equal(verifyStepTokenWithKey(KEY, `oart1_${gateway.slice('oarg1_'.length)}`), null);
  assert.equal(verifyGatewayTokenWithKey(KEY, agent), null);
  assert.equal(verifyAgentTokenWithKey(KEY, gateway), null);
});

test('a gateway token is a relay credential: logs and previews take it out', () => {
  const token = mintGatewayTokenWithKey(KEY, 'conv-1');
  assert.equal(isRelayCredential(token), true);
  assert.equal(redactRelayCredentials(`Bearer ${token} done`), 'Bearer [token] done');
  assert.equal(`x ${token}`.match(RELAY_CREDENTIAL_PATTERN)?.[0], token);
});

test('a bridge token (oarg2_) names its conversation and its server, expires, and verifies under its key only', () => {
  const token = mintBridgeTokenWithKey(KEY, 'conv-sample', 'docs', { now: T0 });
  assert.match(token, /^oarg2_[A-Za-z0-9_-]+\.docs\.[0-9a-z]+\.[A-Za-z0-9_-]{43}$/);
  const seen = verifyBridgeTokenWithKey(KEY, token, { now: T0 + HOUR });
  assert.deepEqual(seen, { conversationId: 'conv-sample', server: 'docs', expiresAt: T0 + BRIDGE_TOKEN_TTL_MS, mintedAt: T0 });
  assert.equal(verifyBridgeTokenWithKey(OTHER, token, { now: T0 }), null);
  assert.equal(verifyBridgeTokenWithKey(KEY, token, { now: T0 + BRIDGE_TOKEN_TTL_MS }), null, 'expired');
  assert.ok(isRelayCredential(token));
  assert.equal(redactRelayCredentials(`Bearer ${token}`).includes('docs.'), false);
});

test('a bridge token is bound to its server: another server name, a moved expiry or a changed mac is refused', () => {
  const token = mintBridgeTokenWithKey(KEY, 'conv-sample', 'docs', { now: T0 });
  const [id, server, exp, mac] = token.slice('oarg2_'.length).split('.');
  assert.equal(server, 'docs');
  assert.equal(verifyBridgeTokenWithKey(KEY, `oarg2_${id}.wiki.${exp}.${mac}`, { now: T0 }), null);
  assert.equal(verifyBridgeTokenWithKey(KEY, `oarg2_${id}.docs.${(parseInt(exp, 36) + 3600).toString(36)}.${mac}`, { now: T0 }), null);
  const flipped = mac[0] === 'A' ? `B${mac.slice(1)}` : `A${mac.slice(1)}`;
  assert.equal(verifyBridgeTokenWithKey(KEY, `oarg2_${id}.docs.${exp}.${flipped}`, { now: T0 }), null);
  assert.throws(() => mintBridgeTokenWithKey(KEY, 'conv-sample', '', { now: T0 }), /server/);
  assert.throws(() => mintBridgeTokenWithKey(KEY, 'conv-sample', 'a.b', { now: T0 }), /server/);
  assert.throws(() => mintBridgeTokenWithKey(KEY, '', 'docs', { now: T0 }), /conversation/);
});

test('domain separation: oarg1_ and oarg2_ do not pass for each other, nor for an agent or step token', () => {
  const bridge = mintBridgeTokenWithKey(KEY, 'conv-sample', 'docs', { now: T0 });
  const gateway = mintGatewayTokenWithKey(KEY, 'conv-sample', { now: T0 });
  assert.equal(verifyGatewayTokenWithKey(KEY, bridge, { now: T0 }), null);
  assert.equal(verifyBridgeTokenWithKey(KEY, gateway, { now: T0 }), null);
  assert.equal(verifyGatewayTokenWithKey(KEY, `oarg1_${bridge.slice('oarg2_'.length)}`, { now: T0 }), null);
  const [id, exp, mac] = gateway.slice('oarg1_'.length).split('.');
  assert.equal(verifyBridgeTokenWithKey(KEY, `oarg2_${id}.docs.${exp}.${mac}`, { now: T0 }), null);
  assert.equal(verifyAgentTokenWithKey(KEY, bridge), null);
  assert.equal(verifyStepTokenWithKey(KEY, bridge), null);
});

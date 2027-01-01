import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_QWEN_REGION,
  DEFAULT_QWEN_SCOPE,
  QWEN_FRANKFURT_NOTE,
  QWEN_PROVIDER_LABEL,
  QWEN_PROVIDER_TYPE,
  QWEN_IMAGE_TEST_HOOK,
  QWEN_REGION_IDS,
  isQwenImageDownloadUrl,
  parseQwenRegion,
  parseQwenScope,
  parseQwenWorkspaceId,
  qwenImageHost,
  qwenScopesForRegion,
  testQwenImageBaseUrl,
} from './qwen-image.mjs';
import { bindingKeepsProviderModel, resolveBindingProviderType } from './provider-routing.mjs';

const WORKSPACE = 'ws-example0001';

test('the provider id, label and defaults (D1, D2)', () => {
  assert.equal(QWEN_PROVIDER_TYPE, 'qwen');
  assert.equal(QWEN_PROVIDER_LABEL, 'Qwen Image');
  assert.equal(DEFAULT_QWEN_REGION, 'ap-southeast-1');
  assert.equal(DEFAULT_QWEN_SCOPE, 'international');
  assert.equal(QWEN_FRANKFURT_NOTE, 'Frankfurt runs under the Global scope; it is not an EU-only option.'); // i18n-ignore: the relay's own constant (shared/qwen-image.mjs), not a catalog text
});

test('the host per region', () => {
  assert.deepEqual(QWEN_REGION_IDS, ['ap-southeast-1', 'us-east-1', 'cn-beijing', 'cn-hongkong', 'eu-central-1', 'ap-northeast-1']);
  for (const region of QWEN_REGION_IDS) {
    assert.equal(qwenImageHost({ workspaceId: WORKSPACE, region }), `https://${WORKSPACE}.${region}.maas.aliyuncs.com`);
  }
  // Case and spaces are normalized; a host label is lowercase.
  assert.equal(qwenImageHost({ workspaceId: ' WS-Example0001 ', region: 'EU-Central-1' }), `https://${WORKSPACE}.eu-central-1.maas.aliyuncs.com`);
});

test('a bad region is refused with the six region ids', () => {
  for (const region of ['eu-west-1', '', null, 'ap-southeast-1.evil.example']) {
    assert.throws(() => qwenImageHost({ workspaceId: WORKSPACE, region }), (error) => {
      assert.ok(error instanceof RangeError);
      for (const id of QWEN_REGION_IDS) assert.ok(error.message.includes(id), `${id} named`);
      return true;
    });
    assert.equal(parseQwenRegion(region).ok, false);
  }
  assert.deepEqual(parseQwenRegion('cn-hongkong'), { ok: true, region: 'cn-hongkong' });
});

test('a workspace id that is no host label is refused', () => {
  for (const workspaceId of ['', 'a.b', 'ws/x', '-ws', 'ws-', 'x'.repeat(64), 'ws_1']) {
    assert.equal(parseQwenWorkspaceId(workspaceId).ok, false, workspaceId);
    assert.throws(() => qwenImageHost({ workspaceId, region: DEFAULT_QWEN_REGION }), RangeError);
  }
});

test('the scopes per region (§2.1): Singapore International and Global, Beijing China, the rest Global', () => {
  assert.deepEqual(qwenScopesForRegion('ap-southeast-1'), ['international', 'global']);
  assert.deepEqual(qwenScopesForRegion('cn-beijing'), ['china']);
  for (const region of ['us-east-1', 'cn-hongkong', 'eu-central-1', 'ap-northeast-1']) assert.deepEqual(qwenScopesForRegion(region), ['global']);
  assert.deepEqual(qwenScopesForRegion('nowhere'), []);
  assert.deepEqual(parseQwenScope('Global', 'eu-central-1'), { ok: true, scope: 'global' });
  const refused = parseQwenScope('international', 'eu-central-1');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Germany \(Frankfurt\) does not offer the scope "internat…"/);
});

test('a refused region or scope quotes at most 8 characters of what was sent (a pasted key is not echoed)', () => {
  const key = 'FAKE-qwen-key-0000-not-real-0000';
  for (const error of [parseQwenRegion(key).error, parseQwenScope(key, 'eu-central-1').error]) {
    assert.ok(error.includes('"FAKE-qwe…"'), error);
    assert.equal(error.includes(key.slice(0, 9)), false, error);
  }
  assert.match(parseQwenRegion('mars-1').error, /Unknown Qwen region "mars-1"\./);
});

test('qwen binds as itself, keeps its model, and never falls to openai or github', () => {
  assert.equal(resolveBindingProviderType('qwen'), 'qwen');
  assert.equal(resolveBindingProviderType('qwen', { openAIEnabled: true }), 'qwen');
  assert.equal(resolveBindingProviderType(' QWEN '), 'qwen');
  assert.equal(bindingKeepsProviderModel('qwen'), true);
});

test('the test hook: unset in the relay, and taken only as a loopback http URL without credentials', () => {
  assert.equal(QWEN_IMAGE_TEST_HOOK.baseUrl, '');
  assert.equal(testQwenImageBaseUrl(), '');
  assert.equal(Object.isSealed(QWEN_IMAGE_TEST_HOOK), true);
  assert.equal(testQwenImageBaseUrl({ baseUrl: 'http://127.0.0.1:4100' }), 'http://127.0.0.1:4100');
  assert.equal(testQwenImageBaseUrl({ baseUrl: 'http://localhost:4100/' }), 'http://localhost:4100');
  assert.equal(testQwenImageBaseUrl({ baseUrl: 'http://[::1]:4100' }), 'http://[::1]:4100');
  for (const baseUrl of [
    'https://127.0.0.1:4100',
    'http://example.com:4100',
    'http://127.0.0.2:4100',
    'http://localhost.example.com',
    'http://user:secret@127.0.0.1:4100',
    `https://${WORKSPACE}.ap-southeast-1.maas.aliyuncs.com`,
    'not a url',
  ]) {
    assert.equal(testQwenImageBaseUrl({ baseUrl }), '', baseUrl);
  }
});

test('result downloads: HTTPS on Model Studio\'s result hosts, or the test hook\'s own loopback origin only', () => {
  for (const host of ['dashscope-result-bj.oss-cn-beijing.aliyuncs.com', 'dashscope-result-wlcb.oss-cn-wulanchabu.aliyuncs.com', 'other-bucket.oss-cn-hangzhou.aliyuncs.com', 'dashscope-result-sgp.oss-ap-southeast-1.aliyuncs.com']) {
    assert.equal(isQwenImageDownloadUrl(`https://${host}/a.png?Expires=1`), true, host);
  }
  assert.equal(isQwenImageDownloadUrl('http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.png'), false, 'no http');
  // An unknown host, an IP literal, a LAN host, a look-alike, a port or user info: refused.
  for (const url of [
    'https://results.example.com/a.png',
    'https://192.168.1.20/a.png',
    'https://[::1]/a.png',
    'https://nas.local/a.png',
    'https://aliyuncs.com/a.png',
    'https://evilaliyuncs.com/a.png',
    'https://aliyuncs.com.example.com/a.png',
    'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com.example.com/a.png',
    'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com@example.com/a.png',
    'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com:8443/a.png',
    'https://user:@dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.png',
  ]) {
    assert.equal(isQwenImageDownloadUrl(url), false, url);
  }
  assert.equal(isQwenImageDownloadUrl('http://127.0.0.1:4100/files/a.png'), false, 'no hook: no http');
  const hook = { baseUrl: 'http://127.0.0.1:4100' };
  assert.equal(isQwenImageDownloadUrl('http://127.0.0.1:4100/files/a.png', hook), true);
  assert.equal(isQwenImageDownloadUrl('http://127.0.0.1:4101/files/a.png', hook), false);
  assert.equal(isQwenImageDownloadUrl('http://localhost:4100/files/a.png', hook), false);
  assert.equal(isQwenImageDownloadUrl('ftp://127.0.0.1:4100/a.png', hook), false);
  assert.equal(isQwenImageDownloadUrl('', hook), false);
});

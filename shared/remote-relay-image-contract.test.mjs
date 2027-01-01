import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REMOTE_RELAY_IMAGES_MAX,
  REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER,
  REMOTE_RELAY_IMAGE_PROVIDERS,
  REMOTE_RELAY_PROMPT_EXTEND_MODES,
  REMOTE_RELAY_QWEN_IMAGES_MIN_VERSION,
  createSessionImageRefusal,
  readRemoteRelayImageDefaults,
  readRemoteRelayImagePaths,
  readRemoteRelayTurnImageOptions,
  remoteRelayCallNeedsQwenImages,
  remoteRelayImageGateRefusal,
  remoteRelayImagesMax,
} from './remote-relay-image-contract.mjs';
import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_PROVIDERS,
  REMOTE_RELAY_TOOL_INPUT_SCHEMA,
  validateRemoteRelaySessionSettings,
  validateRemoteRelayToolInput,
} from './remote-relay-contract.mjs';
import { compareSemverIsh } from './update-semver.mjs';

const paths = (count) => Array.from({ length: count }, (_, index) => `/home/dev/project/ref-${index + 1}.png`);
const create = (extra) => validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'a lighthouse', ...extra });
const send = (extra) => validateRemoteRelayToolInput({ action: 'send', relay: 'this', session: 'conv-a', text: 'warmer light', ...extra });

test('qwen is a create_session provider and an image provider; images per provider: OpenAI 4, Qwen 10', () => {
  assert.ok(REMOTE_RELAY_PROVIDERS.includes('qwen'));
  assert.deepEqual([...REMOTE_RELAY_IMAGE_PROVIDERS], ['openai', 'qwen']);
  assert.deepEqual({ ...REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER }, { openai: 4, qwen: 10 });
  assert.equal(REMOTE_RELAY_IMAGES_MAX, 10);
  assert.equal(remoteRelayImagesMax('qwen'), 10);
  assert.equal(remoteRelayImagesMax('OpenAI'), 4);
  assert.equal(remoteRelayImagesMax(''), 10, 'unknown: the widest; the target checks its session');
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.images.maxItems, 10);
});

test('create_session {provider:"qwen"} validates, with 10 images and the Qwen fields', () => {
  const plain = create({ provider: 'qwen', model: 'qwen-image-3.5' });
  assert.equal(plain.ok, true, plain.error);
  assert.equal(plain.args.provider, 'qwen');
  const full = create({ provider: 'qwen', images: paths(10), image: { size: '2048x2048', count: 2, background: 'transparent', prompt_extend_mode: 'Agent', seed: 42 } });
  assert.equal(full.ok, true, full.error);
  assert.equal(full.args.images.length, 10);
  assert.deepEqual(full.args.image, { size: '2048x2048', count: 2, background: 'transparent', prompt_extend_mode: 'agent', seed: 42 });
  const eleven = create({ provider: 'qwen', images: paths(11) });
  assert.equal(eleven.ok, false);
  assert.match(eleven.error, /at most 10 paths for a Qwen Image session/);
});

test('5 images are refused for openai, allowed for qwen; a send passes up to 10 on to the target', () => {
  const openai = create({ provider: 'openai', model: 'gpt-image-2', images: paths(5) });
  assert.equal(openai.ok, false);
  assert.equal(openai.code, REMOTE_RELAY_ERROR_CODES.invalidInput);
  assert.match(openai.error, /at most 4 paths for an OpenAI image session/);
  assert.equal(create({ provider: 'openai', images: paths(4) }).ok, true);
  assert.equal(create({ provider: 'qwen', images: paths(5) }).ok, true);
  assert.equal(send({ images: paths(10) }).ok, true);
  assert.match(send({ images: paths(11) }).error, /at most 10 paths \(an OpenAI image session 4, a Qwen Image session 10\)/);
});

test('quality and output_format on a qwen session are refused with the reason', () => {
  for (const [image, pattern] of [
    [{ quality: 'high' }, /image\.quality: a Qwen Image session has no quality setting \(the size sets the price tier\)/],
    [{ quality: 'auto' }, /no quality setting/],
    [{ output_format: 'webp' }, /image\.output_format: a Qwen Image session makes PNG only/],
    [{ output_format: 'png' }, /PNG only; leave output_format out/],
  ]) {
    const result = create({ provider: 'qwen', image });
    assert.equal(result.ok, false, JSON.stringify(image));
    assert.match(result.error, pattern);
  }
  assert.match(readRemoteRelayImageDefaults({ quality: 'low' }, { provider: 'qwen' }).error, /no quality setting/);
});

test('prompt_extend_mode is direct or agent, seed a whole number; both refused for an OpenAI session', () => {
  assert.deepEqual([...REMOTE_RELAY_PROMPT_EXTEND_MODES], ['direct', 'agent']);
  assert.deepEqual(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.image.properties.prompt_extend_mode.enum, ['direct', 'agent']);
  assert.match(create({ provider: 'qwen', image: { prompt_extend_mode: 'rewrite' } }).error, /prompt_extend_mode must be one of: direct, agent/);
  assert.match(create({ provider: 'qwen', image: { seed: -1 } }).error, /seed must be a whole number from 0 to 2147483647/);
  assert.match(send({ image: { seed: 1.5 } }).error, /seed must be a whole number/, 'a Qwen field: Qwen\'s words');
  for (const image of [{ prompt_extend_mode: 'agent' }, { seed: 7 }]) {
    const result = create({ provider: 'openai', image });
    assert.equal(result.ok, false);
    assert.match(result.error, /a Qwen Image session only/);
  }
  // A send does not know its session's provider: either one's options pass, the target checks.
  assert.deepEqual(send({ image: { prompt_extend_mode: 'direct', seed: 7 } }).args.image, { prompt_extend_mode: 'direct', seed: 7 });
  assert.deepEqual(send({ image: { quality: 'high', output_format: 'webp' } }).args.image, { quality: 'high', output_format: 'webp' });
  assert.equal(send({ image: { quality: 'high', seed: 7 } }).ok, false, 'no provider takes both');
});

// platform-agnostic: the contract checks image paths as text for any target
// relay's platform; no path is resolved here.
test('older callers\' payloads read as before', () => {
  const old = create({ provider: 'openai', model: 'gpt-image-2', images: ['C:\\Users\\dev\\ref.webp'], image: { output_format: 'webp', quality: 'High', preset: 'Sticker' } });
  assert.equal(old.ok, true, old.error);
  assert.deepEqual(old.args.image, { quality: 'high', output_format: 'webp', preset: 'Sticker' });
  assert.match(create({ provider: 'openai', image: { count: 5 } }).error, /^image\.count must be a whole number from 1 to 4/);
  assert.match(create({ provider: 'claude', images: ['/a.png'] }).error, /provider "openai" and an image model .* or provider "qwen"/);
  assert.match(send({ provider: 'claude-api', images: ['/a.png'] }).error, /not with provider/);
  assert.deepEqual(readRemoteRelayImagePaths(' /a.png ').paths, ['/a.png']);
  assert.deepEqual(readRemoteRelayTurnImageOptions({ preset: '  Wallpaper   4K ' }).values, { preset: 'Wallpaper 4K' });
});

test('update_session image defaults: Qwen\'s fields for a qwen session, refused for an OpenAI one', () => {
  const qwen = validateRemoteRelaySessionSettings({ image: { prompt_extend_mode: 'agent', seed: 9, size: '1024x1536' } }, { provider: 'qwen' });
  assert.equal(qwen.ok, true, qwen.error);
  assert.deepEqual(qwen.values.image, { size: '1024x1536', prompt_extend_mode: 'agent', seed: 9 });
  const openai = validateRemoteRelaySessionSettings({ image: { prompt_extend_mode: 'agent' } }, { provider: 'openai' });
  assert.equal(openai.ok, false);
  assert.match(openai.error, /image does not take: prompt_extend_mode/);
  assert.match(validateRemoteRelaySessionSettings({ image: { seed: 1 } }, { provider: 'openai' }).error, /seed/);
  // On this side (no provider known) the target's route decides.
  assert.equal(validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'c', image: { seed: 3 } }).ok, true);
  assert.match(validateRemoteRelaySessionSettings({ image: { preset: 'Sticker' } }, { provider: 'qwen' }).error, /a preset is per turn/);
});

test('createSessionImageRefusal: once the provider and the model are settled', () => {
  assert.equal(createSessionImageRefusal({ provider: 'qwen', model: 'qwen-image-3.5', images: paths(10) }), null);
  assert.equal(createSessionImageRefusal({ provider: 'openai', model: 'gpt-image-2', images: paths(4), image: { quality: 'high' } }), null);
  assert.equal(createSessionImageRefusal({ provider: 'claude', model: 'opus' }), null, 'no images: nothing to check');
  assert.match(createSessionImageRefusal({ provider: 'openai', model: 'gpt-image-2', images: paths(5) }), /at most 4 paths for an OpenAI image session/);
  assert.match(createSessionImageRefusal({ provider: 'qwen', model: 'qwen-image-3.5', image: { quality: 'high' } }), /no quality setting/);
  assert.match(createSessionImageRefusal({ provider: 'openai', model: 'gpt-image-2', image: { seed: 3 } }), /a Qwen Image session only/);
  assert.match(createSessionImageRefusal({ provider: 'openai', model: 'gpt-5.4', images: ['/a.png'] }), /this one would run openai gpt-5\.4/);
  assert.match(createSessionImageRefusal({ provider: 'qwen', model: 'other-model', images: ['/a.png'] }), /provider "qwen" with qwen-image-3\.5/);
});

test('the version gate: an older paired relay gets a refusal that names the version', () => {
  const rc2 = { version: '0.9.53-RC2', remoteRelays: { imageInputs: true } };
  const rc3 = { version: REMOTE_RELAY_QWEN_IMAGES_MIN_VERSION, remoteRelays: { imageInputs: true, qwenImages: 1 } };
  assert.equal(REMOTE_RELAY_QWEN_IMAGES_MIN_VERSION, '0.9.53-RC3');
  assert.equal(compareSemverIsh(rc2.version, REMOTE_RELAY_QWEN_IMAGES_MIN_VERSION), -1, 'RC2 sorts below the gate');
  for (const args of [
    { provider: 'qwen' },
    { image: { prompt_extend_mode: 'agent' } },
    { image: { seed: 4 } },
    { images: paths(5) },
  ]) {
    assert.equal(remoteRelayCallNeedsQwenImages(args), true, JSON.stringify(args));
    const refused = remoteRelayImageGateRefusal(rc2, { relayName: 'studio', args, nothing: 'nothing was created or sent' });
    assert.ok(refused, JSON.stringify(args));
    assert.equal(refused.error, 'Relay "studio" runs OAR 0.9.53-RC2, which does not know Qwen Image sessions over relay_tool (provider "qwen", '
      + 'image.prompt_extend_mode, image.seed, more than 4 images). They need OAR 0.9.53-RC3 or later there: nothing was created or sent.');
    assert.deepEqual(refused.extra, { version: '0.9.53-RC2', needed: '0.9.53-RC3', note: 'Ask the user to update that relay, or use an OpenAI image session there.' });
    assert.equal(remoteRelayImageGateRefusal(rc3, { relayName: 'studio', args }), null);
  }
  // OpenAI's own calls go to an RC2 relay as before.
  for (const args of [{ provider: 'openai', images: paths(4), image: { quality: 'high' } }, { image: { size: 'auto' } }]) {
    assert.equal(remoteRelayCallNeedsQwenImages(args), false);
    assert.equal(remoteRelayImageGateRefusal(rc2, { relayName: 'studio', args }), null);
  }
  // Older still: no images at all, in the words it had.
  assert.match(remoteRelayImageGateRefusal({ version: '0.9.10', remoteRelays: {} }, { relayName: 'studio', args: { images: ['/a.png'] } }).error,
    /^Relay "studio" runs an older OAR that cannot take images or image options: nothing was sent\.$/);
  assert.match(remoteRelayImageGateRefusal(null, { relayName: 'studio', args: { provider: 'qwen' } }).error, /runs an older OAR, which does not know Qwen Image/);
});

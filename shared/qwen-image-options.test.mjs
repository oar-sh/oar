import test from 'node:test';
import assert from 'node:assert/strict';

import {
  QWEN_IMAGE_DEFAULT_MODEL,
  QWEN_IMAGE_FAMILIES,
  QWEN_IMAGE_FAMILY,
  QWEN_IMAGE_INPUT_FORMATS,
  QWEN_IMAGE_LIMITS,
  QWEN_IMAGE_MODELS,
  QWEN_IMAGE_TRANSPARENCY_NOTE,
  checkQwenImageInput,
  checkQwenImageSize,
  isQwenImageModelId,
  normalizeQwenImageOptions,
  parseQwenImageSize,
  qwenImageModelFamily,
  qwenImagePriceTier,
} from './qwen-image-options.mjs';

test('the family is qwen-image with qwen-image-3.5 alone (D7)', () => {
  assert.equal(QWEN_IMAGE_FAMILY, 'qwen-image');
  assert.deepEqual(QWEN_IMAGE_MODELS, ['qwen-image-3.5']);
  assert.equal(QWEN_IMAGE_DEFAULT_MODEL, 'qwen-image-3.5');
  assert.deepEqual(Object.keys(QWEN_IMAGE_FAMILIES), ['qwen-image']);
  assert.equal(isQwenImageModelId('qwen-image-3.5'), true);
  assert.equal(isQwenImageModelId(' Qwen/QWEN-IMAGE-3.5 '), true);
  assert.equal(isQwenImageModelId('qwen-image-3.0'), false);
  assert.equal(isQwenImageModelId('qwen3-coder'), false);
  assert.equal(isQwenImageModelId('gpt-image-2'), false);
  assert.equal(qwenImageModelFamily('qwen-image-3.5'), 'qwen-image');
  assert.equal(qwenImageModelFamily('gpt-image-2'), null);
});

test('the limits are the plan\'s (D6 and §2.3/§2.4)', () => {
  assert.deepEqual(QWEN_IMAGE_LIMITS, {
    countMax: 4,
    inputImagesMax: 10,
    inputImageBytesMax: 10 * 1024 * 1024,
    inputSideMaxPx: 8000,
    inputAspectMax: 10,
    outputAreaMin: 512 * 512,
    outputAreaMax: 2048 * 2048,
    outputAspect: [1 / 8, 8],
  });
  assert.deepEqual(QWEN_IMAGE_INPUT_FORMATS, ['jpg', 'jpeg', 'png', 'bmp', 'tiff', 'webp', 'gif']);
});

test('sizes: auto, the area edges and the aspect edges', () => {
  assert.deepEqual(checkQwenImageSize('auto'), { size: 'auto' });
  assert.deepEqual(checkQwenImageSize(' 1536 × 1024 '), { size: '1536x1024', width: 1536, height: 1024 });
  assert.deepEqual(parseQwenImageSize('2048*2048'), { width: 2048, height: 2048 });
  // Area: 512x512 to 2048x2048.
  assert.equal(checkQwenImageSize('512x512').size, '512x512');
  assert.match(checkQwenImageSize('511x512').error, /262144 \(512x512\) to 4194304/);
  assert.equal(checkQwenImageSize('2048x2048').size, '2048x2048');
  assert.match(checkQwenImageSize('2048x2049').error, /2048x2048/);
  assert.equal(checkQwenImageSize('2688x1536').size, '2688x1536');
  // Aspect: 1:8 to 8:1.
  assert.equal(checkQwenImageSize('4096x512').size, '4096x512');
  assert.equal(checkQwenImageSize('512x4096').size, '512x4096');
  assert.match(checkQwenImageSize('4104x512').error, /1:8 and 8:1/);
  assert.match(checkQwenImageSize('512x4104').error, /1:8 and 8:1/);
  assert.match(checkQwenImageSize('wide').error, /WIDTHxHEIGHT/);
  assert.match(checkQwenImageSize('0x1024').error, /WIDTHxHEIGHT/);
});

test('size auto is left out of the parameters; WxH goes as it is', () => {
  const auto = normalizeQwenImageOptions({ size: 'auto' });
  assert.equal(auto.ok, true);
  assert.equal(auto.values.size, 'auto');
  assert.equal('size' in auto.parameters, false);
  assert.equal(normalizeQwenImageOptions({ size: '1024X1536' }).parameters.size, '1024x1536');
  assert.equal('size' in normalizeQwenImageOptions({}).parameters, false);
  const bad = normalizeQwenImageOptions({ size: '4096x4096' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /^image\.size 4096x4096/);
});

test('count 1 to 4; 5 is refused (D6)', () => {
  assert.equal(normalizeQwenImageOptions({}).parameters.n, 1);
  assert.equal(normalizeQwenImageOptions({ count: 4 }).parameters.n, 4);
  assert.equal(normalizeQwenImageOptions({ count: '2' }).parameters.n, 2);
  for (const count of [5, 0, 1.5, true, 'two']) {
    const refused = normalizeQwenImageOptions({ count });
    assert.equal(refused.ok, false, String(count));
    assert.match(refused.error, /image\.count must be a whole number from 1 to 4/);
  }
});

test('10 reference images pass; 11 are refused (D6)', () => {
  assert.equal(normalizeQwenImageOptions({ inputImages: 10 }).ok, true);
  const refused = normalizeQwenImageOptions({ inputImages: 11 });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /at most 10 reference images, this turn has 11/);
  assert.equal(normalizeQwenImageOptions({ inputImages: -1 }).ok, false);
});

test('quality and a non-PNG output_format are refused with a clear note', () => {
  for (const quality of ['high', 'low', 'hd']) {
    const refused = normalizeQwenImageOptions({ quality });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /^image\.quality: Qwen Image has no quality setting/);
  }
  // auto is no choice: it passes and sends nothing.
  assert.equal(normalizeQwenImageOptions({ quality: 'auto' }).ok, true);
  for (const format of ['webp', 'jpeg']) {
    const refused = normalizeQwenImageOptions({ output_format: format });
    assert.equal(refused.ok, false);
    assert.match(refused.error, new RegExp(`^image\\.output_format: Qwen Image makes PNG only, not ${format}`));
  }
  const png = normalizeQwenImageOptions({ output_format: 'PNG' });
  assert.equal(png.ok, true);
  assert.equal('output_format' in png.parameters, false);
  assert.equal('output_format' in png.values, false);
});

test('background transparent sets force_rgba', () => {
  const transparent = normalizeQwenImageOptions({ background: 'transparent' });
  assert.equal(transparent.parameters.force_rgba, true);
  assert.equal('consistent_edit' in transparent.parameters, false);
  assert.deepEqual(transparent.notes, []);
  for (const background of ['auto', 'opaque']) {
    assert.equal('force_rgba' in normalizeQwenImageOptions({ background }).parameters, false, background);
  }
  assert.match(normalizeQwenImageOptions({ background: 'checkered' }).error, /background must be one of: auto, transparent, opaque/);
});

test('an edit without transparency sets consistent_edit (D5)', () => {
  for (const input of [{ edit: true }, { inputImages: 1 }, { inputImages: 3, background: 'opaque' }]) {
    const result = normalizeQwenImageOptions(input);
    assert.equal(result.parameters.consistent_edit, true, JSON.stringify(input));
    assert.equal('force_rgba' in result.parameters, false);
    assert.deepEqual(result.notes, []);
  }
  // A text-to-image turn sets neither.
  const generate = normalizeQwenImageOptions({});
  assert.equal('consistent_edit' in generate.parameters, false);
  assert.equal('force_rgba' in generate.parameters, false);
});

test('transparent + edit: force_rgba, no consistent_edit, and the note (D5)', () => {
  const result = normalizeQwenImageOptions({ background: 'transparent', edit: true, inputImages: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.parameters.force_rgba, true);
  assert.equal('consistent_edit' in result.parameters, false);
  assert.deepEqual(result.notes, [QWEN_IMAGE_TRANSPARENCY_NOTE]);
  assert.equal(QWEN_IMAGE_TRANSPARENCY_NOTE, 'transparency asked: consistent edit is off for this turn');
});

test('prompt_extend is on in direct mode by default; agent only when asked (D4)', () => {
  const plain = normalizeQwenImageOptions({});
  assert.equal(plain.parameters.prompt_extend, true);
  assert.equal(plain.parameters.prompt_extend_mode, 'direct');
  assert.equal('prompt_extend_mode' in plain.values, false);
  const agent = normalizeQwenImageOptions({ prompt_extend_mode: ' Agent ' });
  assert.equal(agent.parameters.prompt_extend, true);
  assert.equal(agent.parameters.prompt_extend_mode, 'agent');
  assert.equal(agent.values.prompt_extend_mode, 'agent');
  assert.equal(normalizeQwenImageOptions({ prompt_extend_mode: 'direct' }).parameters.prompt_extend_mode, 'direct');
  assert.match(normalizeQwenImageOptions({ prompt_extend_mode: 'search' }).error, /prompt_extend_mode must be one of: direct, agent/);
});

test('negative_prompt is never sent', () => {
  const inputs = [
    {},
    { size: '1024x1024', count: 4, background: 'transparent', prompt_extend_mode: 'agent', seed: 7, edit: true },
    { inputImages: 10 },
  ];
  for (const input of inputs) {
    const result = normalizeQwenImageOptions(input);
    assert.equal(result.ok, true);
    assert.equal('negative_prompt' in result.parameters, false, JSON.stringify(input));
  }
  const refused = normalizeQwenImageOptions({ negative_prompt: 'blurry' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /takes no negative prompt/);
});

test('the parameters of a full turn', () => {
  assert.deepEqual(normalizeQwenImageOptions({
    size: '2048x2048', count: 2, background: 'auto', prompt_extend_mode: 'direct', seed: 42, edit: true, inputImages: 1,
  }), {
    ok: true,
    values: { size: '2048x2048', count: 2, background: 'auto', prompt_extend_mode: 'direct', seed: 42 },
    parameters: { size: '2048x2048', n: 2, prompt_extend: true, prompt_extend_mode: 'direct', consistent_edit: true, seed: 42 },
    notes: [],
  });
});

test('seed 0 to 2147483647; unknown keys and a non-Qwen model are refused', () => {
  assert.equal(normalizeQwenImageOptions({ seed: 0 }).parameters.seed, 0);
  assert.equal(normalizeQwenImageOptions({ seed: 2147483647 }).parameters.seed, 2147483647);
  assert.equal(normalizeQwenImageOptions({ seed: 2147483648 }).ok, false);
  assert.equal(normalizeQwenImageOptions({ seed: -1 }).ok, false);
  assert.match(normalizeQwenImageOptions({ colour: 'red' }).error, /does not take: colour/);
  assert.equal(normalizeQwenImageOptions({ colour: '' }).ok, true);
  assert.equal(normalizeQwenImageOptions({}, { model: 'qwen-image-3.5' }).ok, true);
  assert.match(normalizeQwenImageOptions({}, { model: 'gpt-image-2' }).error, /Qwen image model/);
  assert.match(normalizeQwenImageOptions([]).error, /must be an object/);
  assert.match(normalizeQwenImageOptions({ quality: 'high' }, { field: 'preset' }).error, /^preset\.quality/);
  assert.equal(normalizeQwenImageOptions(null).ok, true);
});

test('the price tier: 1k up to 2,250,000 pixels, 2k above', () => {
  assert.equal(qwenImagePriceTier({ width: 1500, height: 1500 }), '1k');
  assert.equal(1500 * 1500, 2_250_000);
  assert.equal(qwenImagePriceTier({ width: 2_250_001, height: 1 }), '2k');
  assert.equal(qwenImagePriceTier({ width: 1024, height: 1024 }), '1k');
  assert.equal(qwenImagePriceTier({ width: 2048, height: 2048 }), '2k');
  // Unknown (auto): priced as 2k.
  assert.equal(qwenImagePriceTier({}), '2k');
  assert.equal(qwenImagePriceTier(), '2k');
});

test('a reference image: format, 10 MB, 8000 px sides, 10:1', () => {
  assert.deepEqual(checkQwenImageInput({ bytes: 10 * 1024 * 1024, width: 8000, height: 800, mimeType: 'image/png' }), { ok: true });
  for (const mimeType of ['image/jpeg', 'image/bmp', 'image/tiff', 'image/webp', 'image/gif']) {
    assert.equal(checkQwenImageInput({ mimeType }).ok, true, mimeType);
  }
  assert.equal(checkQwenImageInput({ format: '.TIFF' }).ok, true);
  assert.match(checkQwenImageInput({ mimeType: 'image/svg+xml' }).error, /JPG, JPEG, PNG, BMP, TIFF, WEBP, GIF/);
  assert.match(checkQwenImageInput({ format: 'heic' }).error, /not \.heic/);
  assert.match(checkQwenImageInput({ bytes: 10 * 1024 * 1024 + 1 }).error, /at most 10 MB/);
  assert.match(checkQwenImageInput({ width: 8001, height: 1000 }).error, /1 to 8000 px/);
  assert.match(checkQwenImageInput({ width: 0, height: 1000 }).error, /1 to 8000 px/);
  assert.match(checkQwenImageInput({ width: 1001, height: 100 }).error, /10 times/);
  assert.equal(checkQwenImageInput({ width: 1000, height: 100 }).ok, true);
});

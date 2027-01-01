import test from 'node:test';
import assert from 'node:assert/strict';

import {
  QWEN_IMAGE_PRICE_TABLE,
  estimateQwenImageCost,
  priceQwenImageUsage,
  qwenImagePriceRow,
  qwenImageSizeTier,
} from './qwen-image-prices.mjs';
import { QWEN_IMAGE_COST_SOURCES } from './qwen-image-spend.mjs';
import { QWEN_SCOPES } from './qwen-image.mjs';

const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: ${actual} != ${expected}`);

test('the table: International and Global per image, the input price the same in both tiers', () => {
  assert.deepEqual(QWEN_IMAGE_PRICE_TABLE.international, { input: 0.008, output: { '1k': 0.012, '2k': 0.024 } });
  assert.deepEqual(QWEN_IMAGE_PRICE_TABLE.global, { input: 0.007067, output: { '1k': 0.011307, '2k': 0.022613 } });
  // Global serves every non-Singapore region; China (Beijing) lists the same figures.
  assert.equal(qwenImagePriceRow('global'), QWEN_IMAGE_PRICE_TABLE.global);
  assert.equal(qwenImagePriceRow('china'), QWEN_IMAGE_PRICE_TABLE.global);
  assert.equal(qwenImagePriceRow('International'), QWEN_IMAGE_PRICE_TABLE.international);
  // A scope the table does not know prices at the default (the dearer row).
  for (const scope of ['', null, undefined, 'mars']) assert.equal(qwenImagePriceRow(scope), QWEN_IMAGE_PRICE_TABLE.international, String(scope));
  for (const scope of Object.keys(QWEN_SCOPES)) assert.ok(qwenImagePriceRow(scope), scope);
});

test('estimates: 1 output at 1K International is USD 0.012; 2K plus an input is USD 0.032', () => {
  close(estimateQwenImageCost({ count: 1, inputImages: 0, size: '1024x1024', scope: 'international' }).costUsd, 0.012, '1k');
  close(estimateQwenImageCost({ count: 1, inputImages: 1, size: '2048x2048', scope: 'international' }).costUsd, 0.032, '2k + 1 input');
  close(estimateQwenImageCost({ count: 4, inputImages: 10, size: '1536x1024', scope: 'international' }).costUsd, 4 * 0.012 + 10 * 0.008, 'four outputs, ten inputs');
  const estimate = estimateQwenImageCost({ count: 1, size: '1024x1024' });
  assert.equal(estimate.costUnknown, false);
  assert.equal(estimate.tier, '1k');
});

test('estimates at the Global figures', () => {
  close(estimateQwenImageCost({ count: 1, size: '1024x1024', scope: 'global' }).costUsd, 0.011307, 'global 1k');
  close(estimateQwenImageCost({ count: 1, inputImages: 1, size: '2048x2048', scope: 'global' }).costUsd, 0.022613 + 0.007067, 'global 2k + input');
  close(estimateQwenImageCost({ count: 2, size: '1024x1024', scope: 'china' }).costUsd, 2 * 0.011307, 'china at the global row');
});

test('an auto or unknown size estimates at 2K; the tier line is 2,250,000 pixels', () => {
  close(estimateQwenImageCost({ count: 1, size: 'auto', scope: 'international' }).costUsd, 0.024, 'auto');
  assert.equal(estimateQwenImageCost({ count: 1, size: 'auto' }).tier, '2k');
  for (const size of ['auto', '', undefined, 'big', '0x0']) assert.equal(qwenImageSizeTier(size), '2k', String(size));
  assert.equal(qwenImageSizeTier('1500x1500'), '1k', 'exactly 2,250,000');
  assert.equal(qwenImageSizeTier('1501x1500'), '2k');
  assert.equal(qwenImageSizeTier('2688x1536'), '2k');
});

test('a usage is priced from its counts and output type; the input type is only kept', () => {
  const oneK = priceQwenImageUsage({ output_image_count: 1, output_image_type: 'qima_output_1k', input_image_count: 0 }, 'international');
  close(oneK.costUsd, 0.012, '1k usage');
  assert.equal(oneK.source, QWEN_IMAGE_COST_SOURCES.table);
  assert.equal(oneK.tier, '1k');
  const twoK = priceQwenImageUsage({
    output_image_count: 1,
    output_image_type: 'qima_output_2k',
    input_image_count: 1,
    input_image_type: 'qima_input_2k',
    output_width: 2048,
    output_height: 2048,
  }, 'international');
  close(twoK.costUsd, 0.032, '2k + 1 input usage');
  assert.equal(twoK.inputImageType, 'qima_input_2k');
  assert.equal(twoK.inputImages, 1);
  assert.equal(twoK.outputImages, 1);
  close(priceQwenImageUsage({ output_image_count: 2, output_image_type: 'qima_output_1k', input_image_count: 1 }, 'global').costUsd, 2 * 0.011307 + 0.007067, 'global usage');
  // No type: the output size decides, else 2K.
  assert.equal(priceQwenImageUsage({ output_image_count: 1, output_width: 1024, output_height: 1024 }).tier, '1k');
  assert.equal(priceQwenImageUsage({ output_image_count: 1 }).tier, '2k');
  // A usage without counts says nothing.
  for (const usage of [null, undefined, [], {}, { output_image_type: 'qima_output_1k' }]) assert.equal(priceQwenImageUsage(usage), null, JSON.stringify(usage));
});

// What Qwen Image turns cost: Alibaba Cloud Model Studio's price table for
// qwen-image-3.5, keyed by the deployment scope (shared/qwen-image.mjs).
//
// "Fee = Input image unit price × Number of input images + Output image unit
// price × Number of output images." The output price has two tiers by the
// output's pixel area (qwenImagePriceTier); the input price is the same in
// both, and an input image counts in the tier of the output. Failed requests
// are free.
//
// The `global` row serves the Global scope of every region and China
// (Beijing), which lists the same figures. A scope the table does not know
// prices as the default scope (International, the dearer row).
//
// SDK-free and side-effect free.

import { DEFAULT_QWEN_SCOPE } from './qwen-image.mjs';
import { parseQwenImageSize, qwenImagePriceTier } from './qwen-image-options.mjs';
import { QWEN_IMAGE_COST_SOURCES } from './qwen-image-spend.mjs';

// USD per image.
export const QWEN_IMAGE_PRICE_TABLE = Object.freeze({
  international: Object.freeze({ input: 0.008, output: Object.freeze({ '1k': 0.012, '2k': 0.024 }) }),
  global: Object.freeze({ input: 0.007067, output: Object.freeze({ '1k': 0.011307, '2k': 0.022613 }) }),
});

// The scopes that price at the `global` row.
const GLOBAL_ROW_SCOPES = new Set(['global', 'china']);

const roundUsd = (value) => Math.round(value * 1e6) / 1e6;

function countOf(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

/** The price row of a scope: `{ input, output: { '1k', '2k' } }`. */
export function qwenImagePriceRow(scope) {
  const id = String(scope || '').trim().toLowerCase();
  if (GLOBAL_ROW_SCOPES.has(id)) return QWEN_IMAGE_PRICE_TABLE.global;
  return QWEN_IMAGE_PRICE_TABLE[id] || QWEN_IMAGE_PRICE_TABLE[DEFAULT_QWEN_SCOPE];
}

/** The tier of a requested size: '1k' or '2k'; `auto` and an unknown size are '2k'. */
export function qwenImageSizeTier(size) {
  return qwenImagePriceTier(parseQwenImageSize(size) || {});
}

/**
 * What a request may cost before Qwen has said: `count` outputs at the
 * size's tier plus `inputImages` inputs. `{ costUsd, costUnknown, tier }`.
 */
export function estimateQwenImageCost({ count = 1, inputImages = 0, size = 'auto', scope = DEFAULT_QWEN_SCOPE } = {}) {
  const row = qwenImagePriceRow(scope);
  const tier = qwenImageSizeTier(size);
  const costUsd = countOf(count, 1) * row.output[tier] + countOf(inputImages, 0) * row.input;
  return { costUsd: roundUsd(costUsd), costUnknown: false, tier };
}

// The tier a usage names (`qima_output_1k`, `…_2k`), or null.
function tierOfType(type) {
  const match = /(?:^|[^a-z0-9])([12])k$/i.exec(String(type || '').trim());
  return match ? `${match[1]}k` : null;
}

/**
 * The price of a usage Qwen reported (`output_image_count`,
 * `output_image_type`, `input_image_count`; `output_width`/`output_height`
 * when the type names no tier, else 2k). `input_image_type` is kept for the
 * record only. `{ costUsd, costUnknown, source, tier, inputImages,
 * outputImages, inputImageType, outputImageType }`, or null when the usage
 * holds no image count.
 */
export function priceQwenImageUsage(usage, scope = DEFAULT_QWEN_SCOPE) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const outputs = countOf(usage.output_image_count, null);
  const inputs = countOf(usage.input_image_count, null);
  if (outputs === null && inputs === null) return null;
  const row = qwenImagePriceRow(scope);
  const tier = tierOfType(usage.output_image_type)
    || qwenImagePriceTier({ width: usage.output_width, height: usage.output_height });
  const costUsd = (outputs || 0) * row.output[tier] + (inputs || 0) * row.input;
  return {
    costUsd: roundUsd(costUsd),
    costUnknown: false,
    source: QWEN_IMAGE_COST_SOURCES.table,
    tier,
    inputImages: inputs || 0,
    outputImages: outputs || 0,
    inputImageType: usage.input_image_type == null ? null : String(usage.input_image_type),
    outputImageType: usage.output_image_type == null ? null : String(usage.output_image_type),
  };
}

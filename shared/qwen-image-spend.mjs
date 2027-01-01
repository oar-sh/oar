// What Qwen Image turns cost a relay, and their own daily cap, next to the
// OpenAI image cap (shared/openai-image-spend.mjs) and kept the same way:
// one row per try in turn_token_usage / token_usage_days, provider 'qwen',
// billing 'image', on the relay's local day, priced from
// shared/qwen-image-prices.mjs. The two caps never count each other's spend.
//
// The spend state has the shape of the OpenAI one; GET /api/image-usage
// carries it as its `qwen` field (QWEN_IMAGE_USAGE_FIELD).
//
// SDK-free and side-effect free.

export const QWEN_IMAGE_BOOKING_PROVIDER = 'qwen';
export const QWEN_IMAGE_BOOKING_BILLING = 'image';

// cost_source of a booked row: priced from the usage Qwen reported, or the
// estimate of a try whose answer was lost.
export const QWEN_IMAGE_COST_SOURCES = Object.freeze({
  table: 'oar-qwen-image-table',
  estimate: 'oar-qwen-image-estimate',
});

// app_settings keys (JSON values), as the OpenAI image cap's.
export const QWEN_IMAGE_SPEND_SETTING_KEYS = Object.freeze({
  // USD. 0 means no cap; missing or unreadable means the default.
  dailyCapUsd: 'qwen_image_daily_cap_usd',
  overrideDay: 'qwen_image_cap_override_day',
  overrideAt: 'qwen_image_cap_override_at',
});

export const QWEN_IMAGE_DAILY_CAP_DEFAULT_USD = 5;

// A try the cap stops before it is sent, and a send the relay refuses, when
// the Qwen cap is reached and today is not allowed.
export const QWEN_IMAGE_DAILY_CAP_REACHED_CODE = 'QWEN_IMAGE_DAILY_CAP_REACHED';

// Socket event (owner clients) with the Qwen spend state after every booking
// and every change of its cap or override.
export const QWEN_IMAGE_USAGE_EVENT = 'qwen_image_usage_updated';

// The field of GET /api/image-usage that holds the Qwen spend state.
export const QWEN_IMAGE_USAGE_FIELD = 'qwen';

// Where the owner changes the cap, for the refusals' words.
export const QWEN_IMAGE_CAP_PLACE = 'Settings → Providers → Qwen Image';

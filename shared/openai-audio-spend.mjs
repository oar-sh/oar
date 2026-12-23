// What OpenAI speech (the Realtime API) costs a relay, and its own daily cap,
// next to the image cap (shared/openai-image-spend.mjs) and kept the same
// way: one row per try in turn_token_usage / token_usage_days, provider
// 'openai', billing 'audio', on the relay's local day. The pipelines' audio
// segment is the one sender today.
//
// A response's usage is priced from shared/openai-audio-prices.mjs; a try
// cut before it reported one books the estimate made from the text.
//
// SDK-free and side-effect free.

export const OPENAI_AUDIO_BOOKING_PROVIDER = 'openai';
export const OPENAI_AUDIO_BOOKING_BILLING = 'audio';

export const OPENAI_AUDIO_COST_SOURCES = Object.freeze({
  table: 'oar-openai-audio-table',
  estimate: 'oar-openai-audio-estimate',
});

// app_settings keys (JSON values), as the image cap's.
export const OPENAI_AUDIO_SPEND_SETTING_KEYS = Object.freeze({
  // USD. 0 means no cap; missing or unreadable means the default.
  dailyCapUsd: 'openai_audio_daily_cap_usd',
  overrideDay: 'openai_audio_cap_override_day',
  overrideAt: 'openai_audio_cap_override_at',
});

export const OPENAI_AUDIO_DAILY_CAP_DEFAULT_USD = 2;

// A try the cap stops before it is sent.
export const OPENAI_AUDIO_DAILY_CAP_REACHED_CODE = 'OPENAI_AUDIO_DAILY_CAP_REACHED';

// Socket event (owner clients) with the audio spend state after every booking
// and every change of its cap or override.
export const OPENAI_AUDIO_USAGE_EVENT = 'audio_usage_updated';

// POST /api/settings/openai takes, besides its other fields:
//   audioDailyCapUsd: number ≥ 0 (0 = no cap)
//   allowAudioToday: true (sets the override for today) | false (clears it)
// Refused with 403 for an agent's or a paired relay's request.
export const OPENAI_AUDIO_SETTINGS_FIELDS = Object.freeze({
  dailyCapUsd: 'audioDailyCapUsd',
  allowToday: 'allowAudioToday',
});

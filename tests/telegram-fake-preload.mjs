// A spec's stand-in for Telegram (loaded with `node --import` into a test
// relay, see telegramFakeOverrides): with RELAY_E2E_TELEGRAM_BASE_URL set to
// a fake's loopback URL (tests/fake-telegram-api.mjs), the relay's bots call
// the fake in place of Telegram. This file is the only writer of the wiring's
// test hook; the wiring takes the URL only when it is loopback http.

import { pathToFileURL } from 'node:url';
import path from 'node:path';

const baseUrl = String(process.env.RELAY_E2E_TELEGRAM_BASE_URL || '').trim();
if (baseUrl) {
  // The same module URL the server imports, so the same object it reads.
  const { TELEGRAM_TEST_HOOK } = await import('../server/services/telegram-bot-wiring.mjs');
  TELEGRAM_TEST_HOOK.baseUrl = baseUrl;
}

/** The startRelayServer overrides that load this preload with the fake's URL. */
export function telegramFakeOverrides(fakeBaseUrl) {
  const preload = pathToFileURL(path.resolve(import.meta.dirname, 'telegram-fake-preload.mjs')).href;
  return {
    RELAY_E2E_TELEGRAM_BASE_URL: fakeBaseUrl,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${preload}`.trim(),
  };
}

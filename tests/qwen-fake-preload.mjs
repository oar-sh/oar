// A spec's stand-in for Model Studio (loaded with `node --import` into a test
// relay, see qwenFakeOverrides): with RELAY_E2E_QWEN_BASE_URL set to a fake's
// loopback URL (tests/fake-qwen-images.mjs), the relay's Qwen Image calls go
// to the fake in place of the workspace host, and its result links may be
// fetched from there. This file is the only writer of the test hook
// (shared/qwen-image.mjs); the relay takes the URL only when it is loopback
// http.

import { pathToFileURL } from 'node:url';
import path from 'node:path';

const baseUrl = String(process.env.RELAY_E2E_QWEN_BASE_URL || '').trim();
if (baseUrl) {
  // The same module URL the server imports, so the same object it reads.
  const { QWEN_IMAGE_TEST_HOOK } = await import('../shared/qwen-image.mjs');
  QWEN_IMAGE_TEST_HOOK.baseUrl = baseUrl;
}

/** The startRelayServer overrides that load this preload with the fake's URL. */
export function qwenFakeOverrides(fakeBaseUrl) {
  const preload = pathToFileURL(path.resolve(import.meta.dirname, 'qwen-fake-preload.mjs')).href;
  return {
    RELAY_E2E_QWEN_BASE_URL: fakeBaseUrl,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${preload}`.trim(),
  };
}

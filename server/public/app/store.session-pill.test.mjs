import test from 'node:test';
import assert from 'node:assert/strict';

import { setActiveLocale } from './i18n-core.mjs';
import { tEn } from './i18n-test-helper.mjs';

// updateSessionPill: the chat title's tooltip names the chat's own provider,
// not "Copilot" for every chat, and keeps the SDK session id for the copy.
//
// store.js touches window/document at import time — the same browser-global
// stub the other store-importing suites install, plus the title elements.
const elements = {
  'chat-title': { dataset: {}, title: '' },
  'chat-title-session-usage': { textContent: '', hidden: true },
};
globalThis.window = {
  location: { pathname: '/' },
  innerHeight: 0,
  addEventListener() {},
};
globalThis.document = {
  documentElement: { clientHeight: 0 },
  addEventListener() {},
  getElementById(id) { return elements[id] || null; },
};
globalThis.sessionStorage = { getItem() { return ''; }, setItem() {} };
globalThis.localStorage = { getItem() { return null; }, setItem() {}, removeItem() {} };

const { formatBytes, updateSessionPill } = await import('./store.js');
const title = elements['chat-title'];

test('the tooltip names a Claude chat\'s session as Claude\'s', () => {
  updateSessionPill({ id: 'conv-claude', runtimeProviderType: 'claude' }, { sdkSessionId: 'sess-claude-1' });
  assert.equal(title.title, tEn('core.session.copyTitle', { provider: 'Claude session', id: 'sess-claude-1' }));
  assert.equal(title.dataset.sdkSessionId, 'sess-claude-1');
  assert.equal(title.dataset.copilotSessionId, undefined);
  // The copy toast reads the provider from here.
  assert.equal(title.dataset.sdkSessionProvider, 'claude');
});

test('a Copilot chat still reads "Copilot session"', () => {
  updateSessionPill({ id: 'conv-copilot', runtime_provider_type: 'github', sdk_session_id: 'sess-copilot-1' }, null);
  assert.equal(title.title, tEn('core.session.copyTitle', { provider: 'Copilot session', id: 'sess-copilot-1' }));
  assert.equal(title.dataset.sdkSessionId, 'sess-copilot-1');
});

test('a chat whose provider is unknown gets no provider word', () => {
  updateSessionPill({ id: 'conv-unknown' }, { sdk_session_id: 'sess-unknown-1' });
  assert.equal(title.title, tEn('core.session.copyTitle', { provider: tEn('common.label.session'), id: 'sess-unknown-1' }));
  updateSessionPill({ id: 'conv-new', runtimeProviderType: 'something-new' }, { sdkSessionId: 'sess-new-1' });
  assert.equal(title.title, tEn('core.session.copyTitle', { provider: tEn('common.label.session'), id: 'sess-new-1' }));
});

test('without a session id the tooltip and the copy id are cleared', () => {
  updateSessionPill({ id: 'conv-claude', runtimeProviderType: 'claude' }, { sdkSessionId: 'sess-claude-2' });
  updateSessionPill({ id: 'conv-empty', runtimeProviderType: 'claude' }, null);
  assert.equal(title.title, '');
  assert.equal(title.dataset.sdkSessionId, undefined);
  assert.equal(title.dataset.sdkSessionProvider, undefined);
});

test('the usage line keeps RC3\'s toFixed digits in an English UI with en-US, de-DE and ar-EG browsers', () => {
  const line = elements['chat-title-session-usage'];
  const usage = { aicUsed: 1234.5, planMonthlyPercentUsed: 12.3456, totalPremiumRequests: 3 };
  try {
    for (const browser of ['en-US', 'de-DE', 'ar-EG']) {
      setActiveLocale('en', {}, browser);
      updateSessionPill({ id: 'conv-u', runtimeProviderType: 'claude', sessionUsageSummary: usage }, { sdkSessionId: 'sess-u' });
      assert.equal(line.textContent, [
        tEn('core.usage.aicUsed', { amount: '1234.50' }),
        tEn('core.usage.monthlyPlan', { percent: '12.346' }),
        tEn('core.usage.premiumRequests', { count: 3 }),
      ].join(' · '), browser);
      updateSessionPill({ id: 'conv-p', runtimeProviderType: 'claude', sessionUsageSummary: { planCreditsUsed: 0.5 } }, { sdkSessionId: 'sess-p' });
      assert.equal(line.textContent, tEn('core.usage.planCreditsUsed', { amount: '0.500' }), browser);
      assert.equal(formatBytes(1536), '1.5 KB', browser);
      assert.equal(formatBytes(1023), '1023 B', browser);
    }
    // A German UI writes the German digits.
    setActiveLocale('de', {}, 'de-DE');
    updateSessionPill({ id: 'conv-u', runtimeProviderType: 'claude', sessionUsageSummary: { aicUsed: 1234.5 } }, { sdkSessionId: 'sess-u' });
    assert.equal(line.textContent, tEn('core.usage.aicUsed', { amount: '1234,50' }));
    assert.equal(formatBytes(1536), '1,5 KB');
  } finally {
    setActiveLocale('en');
  }
});

test('an English UI rounds the usage digits as RC3\'s toFixed did (the binary value), not half-up like Intl', () => {
  const line = elements['chat-title-session-usage'];
  const show = (summary) => {
    updateSessionPill({ id: 'conv-r', runtimeProviderType: 'claude', sessionUsageSummary: summary }, { sdkSessionId: 'sess-r' });
    return line.textContent;
  };
  try {
    setActiveLocale('en', {}, 'de-DE');
    assert.equal(show({ aicUsed: 1.005 }), tEn('core.usage.aicUsed', { amount: '1.00' }));
    assert.equal(show({ aicUsed: 2.675 }), tEn('core.usage.aicUsed', { amount: '2.67' }));
    assert.equal(show({ planCreditsUsed: 0.1235 }), tEn('core.usage.planCreditsUsed', { amount: '0.123' }));
    assert.equal(show({ planCreditsUsed: 0.1235, planMonthlyPercentUsed: 0.1235 }), [
      tEn('core.usage.planCreditsUsed', { amount: '0.123' }),
      tEn('core.usage.monthlyPlan', { percent: '0.123' }),
    ].join(' · '));
  } finally {
    setActiveLocale('en');
  }
});

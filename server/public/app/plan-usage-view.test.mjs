import test from 'node:test';
import assert from 'node:assert/strict';

import { setActiveLocale } from './i18n-core.mjs';

import { deepseekPeakSchedule } from '../../../shared/deepseek-pricing.mjs';
import {
  claudeAccountFromAuthStatus,
  withClaudeAccount,
  formatLocalHourRanges,
  formatAmount,
  formatResetCountdown,
  meterSummaryText,
  normalizeUsageProvider,
  planUsageSubtitle,
  renderPlanUsageHtml,
  resolveActiveUsageProvider,
  utilizationColor,
} from './plan-usage-view.mjs';
import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { looksLikeMoney } from './plan-usage-figure-unit.mjs';

// The DeepSeek peak bar's texts, each from the catalog.
const WAIT_UNITS = { d: 'providers.deepseek.waitDays', h: 'providers.deepseek.waitHours', m: 'providers.deepseek.waitMinutes' };
const wait = (text) => text.split(' ').map((part) => tEn(WAIT_UNITS[part.slice(-1)], { count: Number(part.slice(0, -1)) })).join(' ');
const offPeakIn = (text) => tEn('providers.deepseek.untilOffPeak', { wait: wait(text) });
const peakIn = (text) => tEn('providers.deepseek.untilPeak', { wait: wait(text) });
const peakNowAlt = (subtitle, list, last) => `${tEn('providers.deepseek.peakNowAlt', { subtitle })} ${tEn('providers.deepseek.peakHoursToday', { windows: tEn('providers.deepseek.listAnd', { list, last }) })}`;
const offPeakNowNoHoursAlt = (subtitle) => `${tEn('providers.deepseek.offPeakNowAlt', { subtitle })} ${tEn('providers.deepseek.noPeakHoursToday')}`;
const LOCAL_DAY = escapeRe(tEn('providers.deepseek.legendLocalDay'));

const NOW = new Date('2026-08-08T12:00:00.000Z');

function meter(overrides = {}) {
  return {
    id: 'm1',
    label: 'AI credits', // i18n-ignore: fixture data
    unit: 'credits',
    unlimited: false,
    estimated: false,
    emphasis: 'primary',
    used: 1100,
    allowance: 1500,
    remaining: 400,
    utilization: 73.33,
    resetAt: '2026-09-01T00:00:00.000Z',
    note: null,
    ...overrides,
  };
}

function report(cardOverrides = {}) {
  return {
    version: 2,
    generatedAt: NOW.toISOString(),
    providers: [{
      provider: 'github',
      label: 'GitHub Copilot',
      status: 'ok',
      planName: 'copilot_pro',
      message: null,
      source: 'live',
      capturedAt: NOW.toISOString(),
      stale: false,
      meters: [meter()],
      details: [],
      links: [{ label: 'GitHub billing settings', url: 'https://github.com/settings/billing' }], // i18n-ignore: fixture data
      ...cardOverrides,
    }],
  };
}

function multiReport(...cardOverrides) {
  const base = report().providers[0];
  return {
    version: 2,
    generatedAt: NOW.toISOString(),
    providers: cardOverrides.map((overrides) => ({ ...base, meters: [], ...overrides })),
  };
}

const THREE_PROVIDERS = () => multiReport(
  { provider: 'github', label: 'GitHub Copilot' },
  { provider: 'claude', label: 'Claude' },
  { provider: 'cursor', label: 'Cursor' },
);

/** The section for one provider, so per-panel assertions cannot read a sibling. */
function panelHtml(html, provider) {
  const start = html.indexOf(`data-usage-panel="${provider}"`);
  assert.notEqual(start, -1, `no panel for ${provider}`);
  const from = html.lastIndexOf('<section', start);
  const end = html.indexOf('</section>', start);
  return html.slice(from, end);
}

test('an empty or malformed report renders nothing', () => {
  assert.equal(renderPlanUsageHtml(null), '');
  assert.equal(renderPlanUsageHtml({ providers: [] }), '');
  assert.equal(renderPlanUsageHtml('nope'), '');
});

test('a meter renders a clamped bar with an accessible label', () => {
  const html = renderPlanUsageHtml(report(), { now: NOW });
  assert.match(html, /class="plan-usage-bar-fill"[^>]*width:73\.33%/);
  assert.match(html, /aria-label="AI credits: 73% used"/);
  assert.match(html, /1100 of 1500 used · 400 left/);
});

test('overage clamps the bar at 100% and is worded as "over"', () => {
  const html = renderPlanUsageHtml(
    report({ meters: [meter({ used: 1600, remaining: -100, utilization: 100 })] }),
    { now: NOW },
  );
  assert.match(html, /width:100%/);
  assert.match(html, /100 over/);
  // The overage is a magnitude — a signed "-100 over" is the bug this guards.
  assert.doesNotMatch(html, /-100 over/);
});

test('an unknown utilization renders a striped bar instead of a false zero', () => {
  const html = renderPlanUsageHtml(
    report({ meters: [meter({ used: null, allowance: null, remaining: null, utilization: null })] }),
    { now: NOW },
  );
  assert.match(html, /plan-usage-bar-unknown/);
  assert.match(html, /plan-usage-meter-pct">—</);
});

test('unlimited buckets render as full and infinite', () => {
  const html = renderPlanUsageHtml(
    report({ meters: [meter({ unlimited: true, used: null, allowance: null, remaining: null, utilization: null })] }),
    { now: NOW },
  );
  assert.match(html, /∞/);
  assert.match(html, new RegExp(escapeRe(tEn('usage.meter.unlimited'))));
});

test('estimated meters are flagged in the UI', () => {
  const html = renderPlanUsageHtml(
    report({ meters: [meter({ estimated: true })] }),
    { now: NOW },
  );
  assert.match(html, /plan-usage-flag">estimated</);
});

test('secondary meters are grouped below the primary ones', () => {
  const html = renderPlanUsageHtml(
    report({ meters: [meter(), meter({ id: 'm2', label: 'Chat', emphasis: 'secondary' })] }),
    { now: NOW },
  );
  assert.match(html, /plan-usage-secondary/);
  assert.ok(html.indexOf('data-meter-id="m1"') < html.indexOf('data-meter-id="m2"'));
});

test('detail sections render collapsed with their note', () => {
  const html = renderPlanUsageHtml(
    report({
      details: [{
        id: 'claude-behaviors-day',
        label: 'What is driving usage',
        note: 'Approximate, from local transcripts',
        rows: [{ label: 'API requests', value: '120', hint: null }], // i18n-ignore: fixture data
      }],
    }),
    { now: NOW },
  );
  assert.match(html, /<details class="plan-usage-details"/);
  assert.doesNotMatch(html, /<details[^>]*\sopen/);
  assert.match(html, /Approximate, from local transcripts/);
});

test('a Tokens section renders each kind as its own part, "—" kept, with the reason in its note', () => {
  const html = renderPlanUsageHtml(
    report({
      details: [{
        id: 'github-token-usage-byok-openai',
        label: 'Tokens — own OpenAI key',
        note: 'OpenAI does not report cache writes. Counting since Oct 1, 2026.',
        rows: [{ label: 'Today', value: 'in 1.2M · out 340k · cache w — · cache r 45.3M', hint: '97% of input from the cache' }],
      }],
    }),
    { now: NOW },
  );
  assert.match(html, /<summary>Tokens — own OpenAI key<\/summary>/);
  assert.match(html, /<span class="plan-usage-detail-part">cache w —<\/span>/);
  assert.equal((html.match(/plan-usage-detail-part/g) || []).length, 4);
  assert.match(html, /OpenAI does not report cache writes\./);
  assert.match(html, /97% of input from the cache/);
});

test('card content is HTML-escaped', () => {
  const html = renderPlanUsageHtml(
    report({ message: '<img src=x onerror=alert(1)>', meters: [meter({ label: '<script>' })] }),
    { now: NOW },
  );
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
});

test('an unrecognized status or source renders no badge instead of a prototype value', () => {
  const html = renderPlanUsageHtml(
    report({ status: 'constructor', source: 'toString' }),
    { now: NOW },
  );
  assert.doesNotMatch(html, /function/);
  assert.doesNotMatch(html, /native code/);
  assert.match(html, /data-status="constructor"/);
});

test('links open safely in a new tab', () => {
  const html = renderPlanUsageHtml(report(), { now: NOW });
  assert.match(html, /rel="noopener noreferrer"/);
  assert.match(html, /target="_blank"/);
});

test('unavailable cards still render their explanation', () => {
  const html = renderPlanUsageHtml(
    report({ status: 'unavailable', meters: [], message: 'No Claude usage captured yet.' }),
    { now: NOW },
  );
  assert.match(html, /data-status="unavailable"/);
  assert.match(html, /No Claude usage captured yet\./);
});

test('reset countdowns scale from minutes to a date', () => {
  assert.equal(formatResetCountdown('2026-08-08T12:30:00.000Z', NOW), 'resets in 30 min');
  assert.equal(formatResetCountdown('2026-08-08T15:00:00.000Z', NOW), 'resets in 3 h');
  assert.equal(formatResetCountdown('2026-08-11T12:00:00.000Z', NOW), 'resets in 3 d');
  assert.equal(formatResetCountdown('2026-09-30T12:00:00.000Z', NOW), 'resets 2026-09-30');
  assert.equal(formatResetCountdown('2026-08-08T11:00:00.000Z', NOW), tEn('usage.reset.now'));
  assert.equal(formatResetCountdown(null, NOW), null);
  assert.equal(formatResetCountdown('not-a-date', NOW), null);
});

test('amounts format per unit', () => {
  assert.equal(formatAmount(12.5, 'usd'), '$12.50');
  assert.equal(formatAmount(-3.5, 'usd'), '-$3.50');
  assert.equal(formatAmount(73.33, 'percent'), '73.3%');
  assert.equal(formatAmount(1500, 'credits'), '1500');
  assert.equal(formatAmount(25000, 'credits'), '25.0k');
  assert.equal(formatAmount(null, 'credits'), null);
});

test('bar colour escalates with utilization', () => {
  assert.equal(utilizationColor(10), '#3fb950');
  assert.equal(utilizationColor(80), '#e3b341');
  assert.equal(utilizationColor(95), '#f85149');
  assert.equal(utilizationColor(null), '#6e7681');
});

test('a utilization-only meter summarises as a percentage', () => {
  assert.equal(
    meterSummaryText(meter({ used: null, allowance: null, remaining: null, utilization: 61.5 })),
    '61.5% used',
  );
});

test('provider spellings fold onto the card ids the report uses', () => {
  assert.equal(normalizeUsageProvider('copilot'), 'github');
  assert.equal(normalizeUsageProvider('GitHub-Copilot'), 'github');
  assert.equal(normalizeUsageProvider(' Claude '), 'claude');
  assert.equal(normalizeUsageProvider('openai'), 'openai');
  assert.equal(normalizeUsageProvider(null), '');
});

test('the active tab is the requested provider when it has a card', () => {
  const providers = THREE_PROVIDERS().providers;
  assert.equal(resolveActiveUsageProvider(providers, 'claude'), 'claude');
  assert.equal(resolveActiveUsageProvider(providers, 'copilot'), 'github');
});

test('a provider without a card falls back to the first card', () => {
  const providers = THREE_PROVIDERS().providers;
  // 'openai' sessions have no usage card of their own.
  assert.equal(resolveActiveUsageProvider(providers, 'openai'), 'github');
  assert.equal(resolveActiveUsageProvider(providers, 'grok'), 'github');
  assert.equal(resolveActiveUsageProvider(providers, ''), 'github');
  assert.equal(resolveActiveUsageProvider([], 'claude'), '');
});

test('one tab per provider, with the session provider selected', () => {
  const html = renderPlanUsageHtml(THREE_PROVIDERS(), { now: NOW, activeProvider: 'claude' });
  assert.match(html, /<div class="plan-usage-tab-strip" role="tablist"/);
  assert.match(html, /data-usage-tab="github"[^>]*>Copilot</);
  assert.match(html, /data-usage-tab="cursor"[^>]*>Cursor</);
  assert.match(
    html,
    /class="plan-usage-tab active"[^>]*aria-selected="true"[^>]*aria-controls="plan-usage-panel-claude"|aria-controls="plan-usage-panel-claude"[^>]*aria-selected="true"/,
  );
  assert.equal((html.match(/aria-selected="true"/g) || []).length, 1);
  assert.equal((html.match(/tabindex="-1"/g) || []).length, 2);
});

test('only the active provider card is visible', () => {
  const html = renderPlanUsageHtml(THREE_PROVIDERS(), { now: NOW, activeProvider: 'cursor' });
  assert.doesNotMatch(panelHtml(html, 'cursor'), /\shidden/);
  assert.match(panelHtml(html, 'github'), /\shidden/);
  assert.match(panelHtml(html, 'claude'), /\shidden/);
  assert.match(panelHtml(html, 'cursor'), /role="tabpanel"[^>]*/);
  assert.match(panelHtml(html, 'cursor'), /aria-labelledby="plan-usage-tab-cursor"/);
});

test('an unknown active provider still opens the first tab\'s card', () => {
  const html = renderPlanUsageHtml(THREE_PROVIDERS(), { now: NOW, activeProvider: 'openai' });
  // Claude, Copilot, Cursor: Claude's tab comes first.
  assert.doesNotMatch(panelHtml(html, 'claude'), /\shidden/);
  assert.match(panelHtml(html, 'github'), /\shidden/);
});

test('the tabs and their cards go A to Z by the tab caption, whatever order the relay sends', async () => {
  const { sortTabsByLabel } = await import('./tab-strip-fade.mjs');
  const report = multiReport(
    { provider: 'github', label: 'GitHub Copilot' },
    { provider: 'openai-api', label: 'OpenAI API' },
    { provider: 'claude', label: 'Claude' },
    { provider: 'grok', label: 'xAI Grok' },
    { provider: 'claude-api', label: 'Claude API' },
    { provider: 'openai', label: 'OpenAI images' }, // i18n-ignore: fixture data
    { provider: 'deepseek', label: 'DeepSeek' },
    { provider: 'gemini-plan', label: 'Antigravity (Google AI plan)' }, // i18n-ignore: fixture data
    { provider: 'cursor', label: 'Cursor' },
    { provider: 'gemini', label: 'Gemini' },
    { provider: 'claude-cloud', label: 'Claude Cloud' },
  );
  const html = renderPlanUsageHtml(report, { now: NOW });
  const tabs = [...html.matchAll(/data-usage-tab="([^"]+)"[^>]*>([^<]*)</g)].map((match) => [match[1], match[2]]);
  const captions = tabs.map(([, caption]) => caption);
  assert.deepEqual(captions, sortTabsByLabel(captions, (caption) => caption));
  assert.deepEqual(captions, [tEn('usage.tab.geminiPlan'), 'Claude', 'Claude API', 'Claude Cloud', 'Copilot', 'Cursor', 'DeepSeek', 'Gemini', 'Grok', 'OpenAI API', 'OpenAI images']); // i18n-ignore: fixture data
  // The cards follow, and with no chat provider the first tab is the one shown.
  const panels = [...html.matchAll(/data-usage-panel="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(panels, tabs.map(([id]) => id));
  assert.doesNotMatch(panelHtml(html, 'gemini-plan'), /\shidden/);
});

test('the Claude account renders as email · plan under the card title', () => {
  const html = renderPlanUsageHtml(
    multiReport({ provider: 'claude', label: 'Claude', account: { loggedIn: true, email: 'someone@example.com', plan: 'max' } }),
    { now: NOW },
  );
  assert.match(html, /class="plan-usage-account">someone@example\.com · max</);
});

test('a logged-out Claude account says so, and a missing one says nothing', () => {
  const out = renderPlanUsageHtml(
    multiReport({ provider: 'claude', label: 'Claude', account: { loggedIn: false } }),
    { now: NOW },
  );
  assert.match(out, /plan-usage-account-signed-out">Not logged in</);
  // No account key at all = the status probe failed; the card must not claim
  // either state.
  const unknown = renderPlanUsageHtml(multiReport({ provider: 'claude', label: 'Claude' }), { now: NOW });
  assert.doesNotMatch(unknown, /plan-usage-account/);
  assert.doesNotMatch(unknown, new RegExp(escapeRe(tEn('usage.account.signedOut'))));
});

test('a logged-in account with no details still reads as logged in', () => {
  const html = renderPlanUsageHtml(
    multiReport({ provider: 'claude', label: 'Claude', account: { loggedIn: true } }),
    { now: NOW },
  );
  assert.match(html, /class="plan-usage-account">Logged in</);
});

test('the account line is HTML-escaped', () => {
  const html = renderPlanUsageHtml(
    multiReport({
      provider: 'claude',
      label: 'Claude',
      account: { loggedIn: true, email: '<img src=x onerror=alert(1)>', plan: '"max"' },
    }),
    { now: NOW },
  );
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
});

test('the subtitle counts reporting providers and the nearest reset', () => {
  assert.match(planUsageSubtitle(report()), /1 provider reporting · next reset/);
  assert.equal(planUsageSubtitle({ providers: [] }), tEn('usage.subtitle.none'));
  // A Gemini plan quota (no meters, limitsReported) is a reported limit.
  assert.equal(planUsageSubtitle({ providers: [{ provider: 'gemini-plan', meters: [], limitsReported: true }] }), '1 provider reporting');
  assert.equal(planUsageSubtitle({ providers: [{ provider: 'gemini-plan', meters: [] }] }), tEn('usage.subtitle.noLimits'));
  assert.equal(
    planUsageSubtitle({ providers: [{ provider: 'claude', meters: [] }] }),
    tEn('usage.subtitle.noLimits'),
  );
});

// ─── Claude Cloud card, notes, severity, expiry ──────────────────────────────

const CLOUD_CARD = () => ({
  provider: 'claude-cloud',
  label: 'Claude Cloud',
  source: 'live',
  planName: null,
  meters: [meter({
    id: 'claude-cloud-credit-sample',
    label: 'Cloud sessions credit', // i18n-ignore: fixture data
    unit: 'usd',
    used: 3.25,
    allowance: 80,
    remaining: 76.75,
    utilization: 4.06,
    resetAt: '2026-11-20T08:00:00.000Z',
    resetKind: 'expiry',
  })],
  notes: [
    {
      id: 'claude-cloud-credit-offer',
      text: 'A cloud credit of $120.00 is available to claim on claude.ai.',
      link: { label: 'Open the usage page', url: 'https://claude.ai/settings/usage' }, // i18n-ignore: fixture data
    },
    { id: 'claude-cloud-billing', text: 'Cloud turns spend the cloud credit first.', link: null },
  ],
  links: [{ label: 'Claude Code on the web', url: 'https://claude.ai/code' }], // i18n-ignore: fixture data
});

test('the Claude Cloud card gets its own tab and opens for a cloud conversation', () => {
  const data = multiReport(
    { provider: 'github', label: 'GitHub Copilot' },
    { provider: 'claude', label: 'Claude' },
    CLOUD_CARD(),
  );
  assert.equal(resolveActiveUsageProvider(data.providers, 'claude-cloud'), 'claude-cloud');
  assert.equal(resolveActiveUsageProvider(data.providers, 'claude'), 'claude');
  const html = renderPlanUsageHtml(data, { now: NOW, activeProvider: 'claude-cloud' });
  assert.match(html, /id="plan-usage-tab-claude-cloud"[^>]*aria-selected="true"[^>]*>Claude Cloud<\/button>/);
  assert.match(html, /id="plan-usage-tab-claude"[^>]*aria-selected="false"/);
  const panel = panelHtml(html, 'claude-cloud');
  assert.doesNotMatch(panel.slice(0, panel.indexOf('>')), /\shidden/);
  assert.match(panel, /\$3\.25 of \$80\.00 used · \$76\.75 left/);
});

test('a credit’s date reads as an expiry, not as a reset', () => {
  const html = renderPlanUsageHtml(multiReport(CLOUD_CARD()), { now: NOW });
  assert.match(html, /\$76\.75 left · expires 2026-11-20/);
  assert.doesNotMatch(html, /resets 2026-11-20/);

  assert.equal(formatResetCountdown('2026-08-11T12:00:00.000Z', NOW, { expiry: true }), 'expires in 3 d');
  assert.equal(formatResetCountdown('2026-08-08T12:30:00.000Z', NOW, { expiry: true }), 'expires in 30 min');
  assert.equal(formatResetCountdown('2026-08-08T15:20:00.000Z', NOW, { expiry: true }), 'expires in 3 h 20 min');
  assert.equal(formatResetCountdown('2026-08-08T11:00:00.000Z', NOW, { expiry: true }), tEn('usage.reset.expired'));
  assert.equal(formatResetCountdown(null, NOW, { expiry: true }), null);
});

test('an expiry is not offered as the next reset in the subtitle', () => {
  assert.equal(planUsageSubtitle(multiReport(CLOUD_CARD())), '1 provider reporting');
  const mixed = multiReport(CLOUD_CARD(), { provider: 'claude', label: 'Claude', meters: [meter({ resetAt: '2099-01-01T00:00:00.000Z' })] });
  assert.equal(planUsageSubtitle(mixed), '2 providers reporting · next reset 2099-01-01');
});

test('card notes render above the details, with their link when they have one', () => {
  const html = renderPlanUsageHtml(
    multiReport({
      ...CLOUD_CARD(),
      details: [{ id: 'claude-cloud-spend', label: 'Cloud spend', note: null, rows: [{ label: 'All', value: '$1.00', hint: null }] }],
    }),
    { now: NOW },
  );
  assert.match(
    html,
    /<div class="plan-usage-detail-note plan-usage-note" data-note-id="claude-cloud-credit-offer">A cloud credit of \$120\.00 is available to claim on claude\.ai\. <a class="plan-usage-link" href="https:\/\/claude\.ai\/settings\/usage" target="_blank" rel="noopener noreferrer">Open the usage page<\/a><\/div>/,
  );
  assert.match(html, /data-note-id="claude-cloud-billing">Cloud turns spend the cloud credit first\.<\/div>/);
  assert.ok(html.indexOf('data-note-id="claude-cloud-billing"') < html.indexOf('<details'));
  assert.ok(html.indexOf('data-meter-id="claude-cloud-credit-sample"') < html.indexOf('data-note-id="claude-cloud-credit-offer"'));
});

test('a note is escaped, and a link that is not https stays text', () => {
  const html = renderPlanUsageHtml(
    report({
      notes: [
        { id: 'a"b', text: '<b>bold</b>', link: { label: '<i>go</i>', url: 'https://example.com/?a=1&b="2"' } },
        { id: 'unsafe', text: 'no link here', link: { label: 'click', url: 'javascript:alert(1)' } },
        { id: 'empty', text: '   ' },
        null,
      ],
    }),
    { now: NOW },
  );
  assert.doesNotMatch(html, /<b>bold<\/b>/);
  assert.match(html, /&lt;b&gt;bold&lt;\/b&gt;/);
  assert.match(html, /data-note-id="a&quot;b"/);
  assert.match(html, /href="https:\/\/example\.com\/\?a=1&amp;b=&quot;2&quot;"/);
  assert.match(html, /&lt;i&gt;go&lt;\/i&gt;<\/a>/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /data-note-id="unsafe">no link here<\/div>/);
  assert.doesNotMatch(html, /data-note-id="empty"/);
});

test('a note\'s hours of the day are shown in the reader\'s time zone, the UTC wording stays as the title', () => {
  const html = renderPlanUsageHtml(
    report({
      notes: [
        { id: 'hours', text: 'Peak is 01:00–04:00 and 06:00–10:00 UTC; <b>cheaper</b> otherwise.', link: null, hours: { utcRanges: [[1, 4], [6, 10]], utcText: '01:00–04:00 and 06:00–10:00 UTC' } },
        // Data the text does not name is left alone.
        { id: 'plain', text: 'Nothing timed.', link: null, hours: { utcRanges: [[1, 4]], utcText: '01:00–04:00 UTC' } },
      ],
    }),
    { now: new Date('2026-07-01T12:00:00.000Z'), timeZone: 'America/New_York' },
  );
  assert.match(html, /data-note-id="hours" title="Peak is 01:00–04:00 and 06:00–10:00 UTC; &lt;b&gt;cheaper&lt;\/b&gt; otherwise\.">Peak is 21:00–00:00 and 02:00–06:00 in your time zone; &lt;b&gt;cheaper&lt;\/b&gt; otherwise\.<\/div>/);
  assert.match(html, /data-note-id="plain">Nothing timed\.<\/div>/);
  assert.equal(formatLocalHourRanges([[1, 4], [6, 10]], { now: new Date('2026-10-21T12:00:00.000Z'), timeZone: 'Europe/Berlin' }), '03:00–06:00 and 08:00–12:00 in your time zone');
  // Winter: the same hours, one hour earlier.
  assert.equal(formatLocalHourRanges([[1, 4], [6, 10]], { now: new Date('2026-12-01T12:00:00.000Z'), timeZone: 'Europe/Berlin' }), '02:00–05:00 and 07:00–11:00 in your time zone');
  assert.equal(formatLocalHourRanges([[1, 4]], { timeZone: 'UTC' }), '01:00–04:00 in your time zone');
  // Three ranges or more: the list separator, then "and".
  assert.equal(formatLocalHourRanges([[1, 2], [3, 4], [5, 6]], { timeZone: 'UTC' }), tEn('usage.hours.local', {
    hours: tEn('usage.hours.and', { list: tEn('common.sep.list', { a: '01:00–02:00', b: '03:00–04:00' }), last: '05:00–06:00' }),
  }));
  assert.equal(formatLocalHourRanges([[1, 2], [3, 4], [5, 6]], { timeZone: 'UTC' }), '01:00–02:00, 03:00–04:00 and 05:00–06:00 in your time zone');
  // RC3 printed en-GB clocks; an English UI keeps them whatever the browser's locale.
  for (const browser of ['en-US', 'de-DE', 'ar-EG']) {
    setActiveLocale('en', {}, browser);
    try {
      assert.equal(formatLocalHourRanges([[1, 4]], { timeZone: 'UTC' }), '01:00–04:00 in your time zone', browser);
    } finally {
      setActiveLocale('en');
    }
  }
  assert.equal(formatLocalHourRanges([[4, 1]], { timeZone: 'UTC' }), null);
  assert.equal(formatLocalHourRanges([], { timeZone: 'UTC' }), null);
  assert.equal(formatLocalHourRanges([[1, 4]], { timeZone: 'Not/AZone' }), null);
});

test('a card with a peak schedule gets the bar with its marker and wait at the given clock, above its spend figure', () => {
  const clock = '2026-10-21T07:45:00.000Z';
  const peak = { period: 'peak', schedule: deepseekPeakSchedule(Date.parse(clock) - 2 * 86_400_000, Date.parse(clock) + 9 * 86_400_000) };
  const card = { peak, notes: [{ id: 'hours', text: 'Peak is 01:00–04:00 and 06:00–10:00 UTC.', link: null, hours: { utcRanges: [[1, 4], [6, 10]], utcText: '01:00–04:00 and 06:00–10:00 UTC' } }] };
  // Wednesday 07:45 UTC, read in UTC: 7.75 of 24 hours, 2 h 15 min before the window's end.
  const html = renderPlanUsageHtml(report(card), { now: new Date(clock), timeZone: 'UTC' });
  assert.match(html, /<span class="plan-usage-peak-now" data-peak-marker style="left:32\.292%"><\/span>/);
  assert.match(html, new RegExp(`<span class="plan-usage-peak-subtitle" data-peak-subtitle>${escapeRe(offPeakIn('2h 15m'))}</span>`));
  assert.match(html, new RegExp(`role="img" aria-label="${escapeRe(peakNowAlt(offPeakIn('2h 15m'), '01:00–04:00', '06:00–10:00'))}"`));
  // No figure on this card: the bar is under the meters, and the note comes after it.
  assert.match(html, /<\/div>\s*<div class="plan-usage-peak" data-deepseek-peak-bar /);
  assert.match(html, /<\/div><\/div>\s*<div class="plan-usage-detail-note plan-usage-note" data-note-id="hours"/);
  assert.equal(html.match(/data-deepseek-peak-bar/g).length, 1);

  // With figures, the bar is between the balance and the spend, each side a
  // list of its own; the tables and the sentences follow.
  const figures = {
    ...card,
    notes: [
      { id: 'deepseek-balance-usd', text: 'Balance (USD): $5.00', label: 'Balance (USD)', value: '$5.00' },
      { id: 'deepseek-top-up', text: 'Add money to the account.' },
      { id: 'deepseek-spend', text: 'Estimated spend on this relay: $1.00', label: 'Estimated spend on this relay', value: '$1.00' }, // i18n-ignore: fixture data
      ...card.notes,
    ],
    details: [{ id: 'by-model', label: 'By model', rows: [{ label: 'A', value: '$1.00' }] }], // i18n-ignore: fixture data
  };
  const ordered = renderPlanUsageHtml(report(figures), { now: new Date(clock), timeZone: 'UTC' });
  assert.match(ordered, /<dl class="plan-usage-facts"><div class="plan-usage-fact" data-note-id="deepseek-balance-usd"[^>]*>(?:(?!<\/dl>).)*<\/dl><div class="plan-usage-peak" data-deepseek-peak-bar /s);
  assert.match(ordered, new RegExp(`<span>${LOCAL_DAY}</span></div></div><dl class="plan-usage-facts"><div class="plan-usage-fact" data-note-id="deepseek-spend"`));
  assert.deepEqual(
    [...ordered.matchAll(/data-note-id="([^"]+)"|data-(deepseek-peak-bar) |data-section-id="([^"]+)"/g)].map((found) => found[1] || found[2] || found[3]),
    ['deepseek-balance-usd', 'deepseek-peak-bar', 'deepseek-spend', 'by-model', 'deepseek-top-up', 'hours'],
  );
  // Without a schedule the figures are one list, as on every other card.
  const plain = renderPlanUsageHtml(report({ ...figures, peak: null }), { now: new Date(clock), timeZone: 'UTC' });
  assert.equal(plain.match(/<dl class="plan-usage-facts">/g).length, 1);
  assert.match(plain, /data-note-id="deepseek-balance-usd"(?:(?!<\/dl>).)*data-note-id="deepseek-spend"/s);
  // The note's own text is as before.
  assert.match(html, /data-note-id="hours" title="Peak is 01:00–04:00 and 06:00–10:00 UTC\.">Peak is 01:00–04:00 and 06:00–10:00 in your time zone\.<\/div>/);

  // The same card at another clock and zone: New York on Saturday evening,
  // off-peak, counting to Monday 01:00 UTC.
  const weekend = renderPlanUsageHtml(report(card), { now: new Date('2026-10-24T22:00:00.000Z'), timeZone: 'America/New_York' });
  assert.match(weekend, /data-peak-period="off-peak"/);
  assert.match(weekend, /data-peak-marker style="left:75%"/);
  assert.match(weekend, new RegExp(`data-peak-subtitle>${escapeRe(peakIn('1d 3h'))}<`));
  assert.match(weekend, new RegExp(`aria-label="${escapeRe(offPeakNowNoHoursAlt(peakIn('1d 3h')))}"`));

  // No schedule, or one that does not reach the reader's day: the card as it was.
  for (const other of [{ ...card, peak: null }, { ...card, peak: { period: 'peak' } }]) {
    assert.doesNotMatch(renderPlanUsageHtml(report(other), { now: new Date(clock), timeZone: 'UTC' }), /plan-usage-peak/);
  }
  assert.doesNotMatch(renderPlanUsageHtml(report(card), { now: new Date('2027-01-06T07:45:00.000Z'), timeZone: 'UTC' }), /plan-usage-peak/);
});

test('the Claude account joins its card only: logged out is said, a failed status read says nothing', () => {
  assert.equal(claudeAccountFromAuthStatus(null), null);
  assert.equal(claudeAccountFromAuthStatus({ status: 'down' }), null);
  assert.deepEqual(claudeAccountFromAuthStatus({ status: { loggedIn: false, email: 'user@example.com' } }), { loggedIn: false });
  assert.deepEqual(claudeAccountFromAuthStatus({ status: { loggedIn: true, email: 'user@example.com', subscriptionType: 'max' } }), { loggedIn: true, email: 'user@example.com', plan: 'max' });
  const usage = { providers: [{ provider: 'claude', label: 'Claude' }, { provider: 'cursor', label: 'Cursor' }, null] };
  assert.equal(withClaudeAccount(usage, null), usage);
  const joined = withClaudeAccount(usage, { loggedIn: false });
  assert.deepEqual(joined.providers, [{ provider: 'claude', label: 'Claude', account: { loggedIn: false } }, { provider: 'cursor', label: 'Cursor' }, null]);
  assert.equal('account' in usage.providers[0], false);
});

test('a card without notes renders none', () => {
  assert.doesNotMatch(renderPlanUsageHtml(report(), { now: NOW }), /plan-usage-note/);
});

test('a severity other than normal is flagged on its meter', () => {
  const html = renderPlanUsageHtml(
    report({
      meters: [
        meter({ id: 'calm', severity: 'normal' }),
        meter({ id: 'none', severity: null }),
        meter({ id: 'hot', label: 'Weekly limit', severity: 'near_limit' }), // i18n-ignore: fixture data
      ],
    }),
    { now: NOW },
  );
  const flags = html.match(/plan-usage-flag-severity/g) || [];
  assert.equal(flags.length, 1);
  assert.match(html, /Weekly limit<span class="plan-usage-flag plan-usage-flag-severity" data-severity="near_limit">near limit<\/span>/);

  const escaped = renderPlanUsageHtml(report({ meters: [meter({ severity: '<x>' })] }), { now: NOW });
  assert.doesNotMatch(escaped, /<x>/);
  assert.match(escaped, /data-severity="&lt;x&gt;"/);
});

test('a meter in yuan reads with the yuan sign', () => {
  assert.equal(formatAmount(40, 'cny'), '¥40.00');
  assert.equal(formatAmount(-0.5, 'cny'), '-¥0.50');
  const html = renderPlanUsageHtml(
    report({ meters: [meter({ id: 'deepseek-balance-cny', label: 'Balance (CNY)', unit: 'cny', used: 40, allowance: 150, remaining: 110, utilization: 26.67, resetAt: null })] }),
    { now: NOW },
  );
  assert.match(html, /data-meter-id="deepseek-balance-cny"/);
  assert.match(html, /¥40\.00 of ¥150\.00 used · ¥110\.00 left/);
  assert.match(html, /aria-label="Balance \(CNY\): 27% used"/);
});

test('a columns chart: one column per item stacked by series, a text equivalent on each, a legend and a table', () => {
  const chart = {
    id: 'daily',
    label: 'Daily spend, last 3 days',
    kind: 'columns',
    unit: 'usd',
    series: [{ key: 'a', label: 'Model A' }, { key: 'b', label: 'Model B' }],
    items: [
      { key: '2026-08-06', label: 'Aug 6', values: { a: 1, b: 2 } },
      { key: '2026-08-07', label: 'Aug 7', values: { a: 0, b: 0 } },
      { key: '2026-08-08', label: 'Aug 8', values: { a: 4, b: 0.005 } },
    ],
    note: 'Estimated, by UTC day.',
    summary: null,
  };
  const html = renderPlanUsageHtml(report({ meters: [], charts: [chart] }), { now: NOW });
  assert.match(html, /<figure class="plan-usage-chart plan-usage-chart-kind-columns" data-chart-id="daily" role="group" aria-label="Daily spend, last 3 days">/);
  // The figure never wears the plot's class: that made the whole figure a
  // grid of one column per day, title, legend and table squeezed into them.
  assert.doesNotMatch(html, /<figure[^>]*\bplan-usage-chart-(?:columns|bars)\b/);
  assert.match(html, /class="plan-usage-chart-label">Daily spend, last 3 days</);
  assert.match(html, /style="--plan-usage-columns:3"/);
  // Each column says what it holds; an empty day says so.
  assert.match(html, /class="plan-usage-chart-col plan-usage-chart-col-start" tabindex="0" aria-label="Aug 6: \$3\.00 \(Model A \$1\.00 \(33%\), Model B \$2\.00 \(67%\)\)" data-item="2026-08-06"/);
  assert.match(html, /class="plan-usage-chart-col plan-usage-chart-col-empty" tabindex="0" aria-label="Aug 7: nothing"/);
  assert.match(html, /aria-label="Aug 8: \$4\.01 \(Model A \$4\.00 \(100%\), Model B \$0\.0050 \(0%\)\)"/);
  // Heights are shares of the tallest column; colours come from the theme's series variables in order.
  assert.match(html, /data-series="a" style="height:24\.97%;background:var\(--plan-usage-series-1\)" title="Model A \$1\.00"/);
  assert.match(html, /data-series="b" style="height:49\.94%;background:var\(--plan-usage-series-2\)" title="Model B \$2\.00"/);
  assert.match(html, /data-series="a" style="height:99\.88%;background:var\(--plan-usage-series-1\)" title="Model A \$4\.00"/);
  // A zero segment is not drawn.
  assert.equal((html.match(/plan-usage-chart-seg/g) || []).length, 4);
  assert.match(html, /<span class="plan-usage-chart-tip" role="tooltip">Aug 6: \$3\.00/);
  // The legend gives each series' total in the window; above the plot, the peak day and the total.
  assert.match(html, /<ul class="plan-usage-chart-legend"><li><span class="plan-usage-chart-swatch" style="background:var\(--plan-usage-series-1\)" aria-hidden="true"><\/span>Model A<span class="plan-usage-chart-legend-value">\$5\.00<\/span><\/li><li>[^<]*<span class="plan-usage-chart-swatch" style="background:var\(--plan-usage-series-2\)" aria-hidden="true"><\/span>Model B<span class="plan-usage-chart-legend-value">\$2\.0\d<\/span><\/li><\/ul>/);
  assert.match(html, /<div class="plan-usage-chart-scale"><span>Peak \$4\.0\d · Aug 8<\/span><span>Total \$7\.0\d<\/span><\/div>/);
  assert.match(html, /class="plan-usage-chart-axis" aria-hidden="true"><span>Aug 6<\/span><span>Aug 8<\/span>/);
  assert.match(html, /class="plan-usage-meter-note">Estimated, by UTC day\.</);
  // The table has the same numbers, without the empty day.
  assert.match(html, /<summary>As a table<\/summary>/);
  assert.match(html, /<thead><tr><th scope="col"><\/th><th scope="col">Model A<\/th><th scope="col">Model B<\/th><th scope="col">Total<\/th><\/tr><\/thead>/);
  assert.match(html, /<tr><th scope="row">Aug 6<\/th><td class="plan-usage-detail-value">\$1\.00<\/td><td class="plan-usage-detail-value">\$2\.00<\/td><td class="plan-usage-detail-value">\$3\.00<\/td><\/tr>/);
  assert.doesNotMatch(html, /<th scope="row">Aug 7</);
  // Labels are escaped wherever they land.
  const escaped = renderPlanUsageHtml(report({ meters: [], charts: [{ ...chart, label: 'A <b>', series: [{ key: 'a', label: '<i>' }], items: [{ key: 'x', label: '"q"', values: { a: 1 } }] }] }), { now: NOW });
  assert.doesNotMatch(escaped, /<b>|<i>/);
  assert.match(escaped, /aria-label="A &lt;b&gt;"/);
  assert.match(escaped, /aria-label="&quot;q&quot;: \$1\.00"/);
});

test('a bars chart: one row per item with its shares, the total beside it, and a summary line; one series needs no legend', () => {
  const chart = {
    id: 'shares',
    label: 'Where the money goes', // i18n-ignore: fixture data
    kind: 'bars',
    unit: 'cny',
    series: [{ key: 'hit', label: 'Cache hit' }, { key: 'miss', label: 'Cache miss' }], // i18n-ignore: fixture data
    items: [{ key: 'flash', label: 'Flash', values: { hit: 1, miss: 3 } }],
    summary: 'Cache saved about ¥49.00',
  };
  const html = renderPlanUsageHtml(report({ meters: [], charts: [chart] }), { now: NOW });
  assert.match(html, /<figure class="plan-usage-chart plan-usage-chart-kind-bars" data-chart-id="shares"/);
  assert.match(html, /class="plan-usage-chart-summary">Cache saved about ¥49\.00</);
  assert.match(html, /class="plan-usage-chart-row" tabindex="0" aria-label="Flash: ¥4\.00 \(Cache hit ¥1\.00 \(25%\), Cache miss ¥3\.00 \(75%\)\)"/);
  assert.match(html, /<span class="plan-usage-chart-bar" aria-hidden="true"><span class="plan-usage-chart-seg" data-series="hit" style="width:25\.00%;background:var\(--plan-usage-series-1\)" title="Cache hit ¥1\.00"><\/span><span class="plan-usage-chart-seg" data-series="miss" style="width:75\.00%;background:var\(--plan-usage-series-2\)" title="Cache miss ¥3\.00"><\/span><\/span>/);
  assert.match(html, /class="plan-usage-chart-row-value">¥4\.00</);
  // One series: no shares in the text, no legend, no total column.
  const single = renderPlanUsageHtml(report({ meters: [], charts: [{ ...chart, series: [{ key: 'hit', label: 'Cache hit' }], summary: null }] }), { now: NOW }); // i18n-ignore: fixture data
  assert.match(single, /aria-label="Flash: ¥1\.00"/);
  assert.doesNotMatch(single, /plan-usage-chart-legend|plan-usage-chart-summary|<th scope="col">Total/);
  // A chart without series or items, or a card without charts, draws nothing.
  const none = renderPlanUsageHtml(report({ meters: [], charts: [{ ...chart, items: [] }, { ...chart, series: [] }, null] }), { now: NOW });
  assert.doesNotMatch(none, /plan-usage-chart/);
  assert.doesNotMatch(renderPlanUsageHtml(report(), { now: NOW }), /plan-usage-chart/);
});

test('a bars chart: every bar against the largest, so a smaller total draws a shorter bar', () => {
  const chart = {
    id: 'shares',
    label: 'Where the money goes', // i18n-ignore: fixture data
    kind: 'bars',
    unit: 'usd',
    series: [{ key: 'hit', label: 'Cache hit' }, { key: 'miss', label: 'Cache miss' }], // i18n-ignore: fixture data
    items: [
      { key: 'flash', label: 'Flash', values: { hit: 1, miss: 3 } },
      { key: 'pro', label: 'Pro', values: { hit: 0.5, miss: 0.5 } },
    ],
  };
  const html = renderPlanUsageHtml(report({ meters: [], charts: [chart] }), { now: NOW });
  assert.match(html, /data-series="hit" style="width:25\.00%;[^"]*" title="Cache hit \$1\.00"/);
  assert.match(html, /data-series="miss" style="width:75\.00%;[^"]*" title="Cache miss \$3\.00"/);
  assert.match(html, /data-series="hit" style="width:12\.50%;[^"]*" title="Cache hit \$0\.50"/);
  assert.match(html, /data-series="miss" style="width:12\.50%;[^"]*" title="Cache miss \$0\.50"/);
});

test('a share chart: one line cut by model, largest first and "Other models" last, each in its series colour, with a list of amounts and shares', () => {
  const chart = {
    id: 'claude-spend-shares-30d',
    label: 'Where it would go at API prices, last 30 days',
    kind: 'share',
    unit: 'usd',
    windowDays: 30,
    series: [
      { key: 'model:Fable 5.2', label: 'Fable 5.2' },
      { key: 'model:Haiku 5.5', label: 'Haiku 5.5' },
      { key: 'model:Opus 5.5', label: 'Opus 5.5' },
      { key: 'other', label: 'Other models' },
    ],
    items: [{ key: 'last-30d', label: 'Last 30 days', values: { 'model:Fable 5.2': 190, 'model:Haiku 5.5': 0, 'model:Opus 5.5': 1700, other: 110 } }],
    note: "Claude Code's figure at API prices; the subscription is billed flat, this is not charged.", // i18n-ignore: fixture data
  };
  const html = renderPlanUsageHtml(report({ meters: [], charts: [chart] }), { now: NOW, chartWindow: 30 });
  assert.match(html, /<figure class="plan-usage-chart plan-usage-chart-kind-share" data-chart-id="claude-spend-shares-30d" role="group" aria-label="Where it would go at API prices, last 30 days" data-window="30">/);
  // One line; each part as long as its share of the total, in the colour its series has in the daily chart.
  assert.match(html, /<div class="plan-usage-chart-strip" role="img" aria-label="Last 30 days: \$2000\.00; Opus 5\.5 \$1700\.00 \(85%\), Fable 5\.2 \$190\.00 \(10%\), Other models \$110\.00 \(6%\)">/);
  const segs = [...html.matchAll(/class="plan-usage-chart-seg" data-series="([^"]+)" style="width:([\d.]+)%;background:var\(--plan-usage-series-(\d)\)"/g)].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(segs, [['model:Opus 5.5', '85.00', '3'], ['model:Fable 5.2', '9.50', '1']]);
  // "Other models" is grey, wherever it sits.
  assert.match(html, /data-series="other" style="width:5\.50%;background:var\(--plan-usage-series-other\)"/);
  // A model with nothing draws no part and no row.
  assert.doesNotMatch(html, /Haiku 5\.5/);
  // The list is the legend: swatch, name, amount, share.
  assert.match(html, /<li data-series="model:Opus 5\.5"><span class="plan-usage-chart-swatch" style="background:var\(--plan-usage-series-3\)" aria-hidden="true"><\/span><span class="plan-usage-chart-share-name">Opus 5\.5<\/span><span class="plan-usage-chart-share-value">\$1700\.00<\/span><span class="plan-usage-chart-share-pct">85%<\/span><\/li>/);
  assert.doesNotMatch(html, /plan-usage-chart-legend|plan-usage-chart-bars|plan-usage-chart-row/);
  assert.match(html, /class="plan-usage-meter-note">Claude Code&#39;s figure at API prices/);
  assert.match(html, /<tr><th scope="row">Total<\/th><td class="plan-usage-detail-value">\$2000\.00<\/td><td class="plan-usage-detail-value">100%<\/td><\/tr>/);
  // A part under 1% says so; a share with nothing in it draws nothing.
  const tiny = renderPlanUsageHtml(report({ meters: [], charts: [{ ...chart, items: [{ ...chart.items[0], values: { 'model:Opus 5.5': 999, 'model:Fable 5.2': 1 } }] }] }), { now: NOW, chartWindow: 30 });
  assert.match(tiny, /<span class="plan-usage-chart-share-pct">&lt;1%<\/span>/);
  const empty = renderPlanUsageHtml(report({ meters: [], charts: [{ ...chart, items: [{ ...chart.items[0], values: {} }] }] }), { now: NOW, chartWindow: 30 });
  assert.doesNotMatch(empty, /plan-usage-chart-kind-share/);
});

test('series colours: eight in a fixed order, then grey; "other" is grey wherever it sits', () => {
  const series = Array.from({ length: 10 }, (_, index) => ({ key: `model:m${index}`, label: `M${index}` }));
  const chart = {
    id: 'many',
    label: 'Where the money goes, last 30 days',
    kind: 'share',
    unit: 'usd',
    series,
    items: [{ key: 'last-30d', label: 'Last 30 days', values: Object.fromEntries(series.map((entry, index) => [entry.key, 20 - index])) }],
  };
  const html = renderPlanUsageHtml(report({ meters: [], charts: [chart] }), { now: NOW });
  const colours = [...html.matchAll(/<li data-series="model:m(\d)"><span class="plan-usage-chart-swatch" style="background:var\(--plan-usage-series-([\w]+)\)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(colours, [['0', '1'], ['1', '2'], ['2', '3'], ['3', '4'], ['4', '5'], ['5', '6'], ['6', '7'], ['7', '8'], ['8', 'other'], ['9', 'other']]);
  // Every model is listed and in the table, none folded away.
  assert.equal((html.match(/<th scope="row">M\d<\/th>/g) || []).length, 10);
  const daily = renderPlanUsageHtml(report({ meters: [], charts: [{ id: 'd', label: 'Daily', kind: 'columns', unit: 'usd', series: [{ key: 'model:a', label: 'A' }, { key: 'other', label: 'Other models' }], items: [{ key: '2026-08-08', label: 'Aug 8', values: { 'model:a': 1, other: 1 } }] }] }), { now: NOW });
  assert.match(daily, /data-series="other" style="height:[\d.]+%;background:var\(--plan-usage-series-other\)"/);
});

test('a note with a label and a value is a row of figures; on a card with figures the sentences follow the tables', () => {
  const section = { id: 'by-model', label: 'Tokens by model', open: true, rows: [{ label: 'Model A', value: 'cache hit 1.0M · cache miss 2.0k · output 30', hint: null }], note: null };
  const fact = { id: 'spend', text: 'Estimated spend: $3.00 since 2026-08-01', label: 'Estimated spend', value: '$3.00', hint: 'since 2026-08-01', link: null, hours: null };
  const sentence = { id: 'about', text: 'How the estimate is made.', link: null, hours: null };
  const html = renderPlanUsageHtml(report({ meters: [], notes: [fact, sentence], details: [section] }), { now: NOW });
  assert.match(html, /<dl class="plan-usage-facts"><div class="plan-usage-fact" data-note-id="spend" title="Estimated spend: \$3\.00 since 2026-08-01"><dt>Estimated spend<span class="plan-usage-fact-hint">since 2026-08-01<\/span><\/dt><dd>\$3\.00<span class="plan-usage-flag plan-usage-money-mark" data-figure-unit="tokens" hidden title="[^"]+">money<\/span><\/dd><\/div><\/dl>/);
  assert.match(html, /data-section-id="by-model" open>/);
  // The value breaks between its parts only.
  assert.match(html, /<span class="plan-usage-detail-part">cache hit 1\.0M<\/span> · <span class="plan-usage-detail-part">cache miss 2\.0k<\/span> · <span class="plan-usage-detail-part">output 30<\/span>/);
  assert.ok(html.indexOf('data-section-id="by-model"') < html.indexOf('data-note-id="about"'), 'the sentences come after the tables');
  // A card without figures keeps its order: notes, then the tables, closed.
  const plain = renderPlanUsageHtml(report({ meters: [], notes: [sentence], details: [{ ...section, open: undefined }] }), { now: NOW });
  assert.ok(plain.indexOf('data-note-id="about"') < plain.indexOf('data-section-id="by-model"'));
  assert.match(plain, /data-section-id="by-model">/);
  assert.doesNotMatch(plain, /plan-usage-facts/);
});

test('a detail row with a title shows it when pointed at; one without has none', () => {
  const section = {
    id: 'claude-token-usage-by-model',
    label: 'Tokens by model, this month', // i18n-ignore: fixture data
    open: true,
    rows: [
      { label: 'Claude Opus 5.5', value: 'in 150 · out 15', hint: null, title: 'Model ids: claude-opus-5-5, claude-opus-5-5-<dated>' },
      { label: 'Claude Haiku 4.5', value: 'in 1 · out 1', hint: null },
    ],
    note: null,
  };
  const html = renderPlanUsageHtml(report({ meters: [], details: [section] }), { now: NOW });
  assert.match(html, /<tr title="Model ids: claude-opus-5-5, claude-opus-5-5-&lt;dated&gt;">\s*<td class="plan-usage-detail-label">Claude Opus 5\.5</);
  assert.match(html, /<tr>\s*<td class="plan-usage-detail-label">Claude Haiku 4\.5</);
});

test('the Claude API card renders from the server\'s builder: its tab, the cap bar in dollars, "estimate incomplete"', async () => {
  const { buildClaudeApiPlanCard } = await import('../../services/plan-usage-claude-api.mjs');
  const models = [
    { model: 'claude-sonnet-5-5', hitTokens: 0, missTokens: 1000, outputTokens: 100, costUsd: 4.2, unknownCostTokens: 0 },
    { model: 'claude-new-model', hitTokens: 0, missTokens: 300, outputTokens: 30, costUsd: 0, unknownCostTokens: 330 },
  ];
  const card = buildClaudeApiPlanCard({
    settings: { configured: true, enabled: true, monthlyCapUsd: 5 },
    spend: {
      bounds: { today: '2026-08-08', month: '2026-08', monthStart: '2026-08-01', monthEnd: '2026-08-31', nextMonthStart: '2026-09-01' },
      today: { models, costUsd: 4.2, unknownCostTokens: 330 },
      month: { models, costUsd: 4.2, unknownCostTokens: 330 },
      lastSeenAt: '2026-08-08T11:00:00.000Z',
    },
    resetAt: '2026-09-01T00:00:00.000Z',
    timeZone: 'UTC',
  });
  const html = renderPlanUsageHtml({ version: 2, generatedAt: NOW.toISOString(), providers: [card] }, { now: NOW, activeProvider: 'claude-api' });
  assert.match(html, /data-usage-panel="claude-api"/);
  assert.match(html, /Claude API/);
  assert.match(html, /data-meter-id="claude-api-monthly-cap"/);
  assert.match(html, /\$4\.20/);
  assert.match(html, /estimate incomplete/);
  assert.match(html, /no price known/);
  assert.match(html, /platform\.claude\.com\/settings\/billing/);
});

test('the neutral card button beats the amber toast button in the stylesheet, without !important', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  // Both rules have to be read together: the amber one is .relay-toast-action
  // (one class). The neutral one must be more specific, or come after it.
  const amber = html.search(/^\s*\.relay-toast-action\s*\{/m);
  const amberHover = html.search(/^\s*\.relay-toast-action:hover\s*\{/m);
  assert.ok(amber > 0 && amberHover > 0);
  for (const [selector, after] of [['.plan-usage-action-neutral', amber], ['.plan-usage-action-neutral:hover', amberHover]]) {
    const rule = new RegExp(`^\\s*((?:\\.[\\w-]+)*)${selector.replace(/[.:]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`, 'm').exec(html);
    assert.ok(rule, `${selector} has a rule`);
    const scoped = /\.relay-toast-action\b/.test(rule[1]);
    assert.ok(scoped || rule.index > after, `${selector} must outweigh the amber rule`);
    assert.doesNotMatch(rule[2], /!important/);
  }
  // Amber stays the plain toast button's look (failed or stale quota).
  assert.match(html.slice(amber, amber + 400), /color: var\(--warn\)/);
});

test('the DeepSeek budget help text names the steps the bar is drawn with', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /The bar changes colour at 50 % and 75 % of the budget and turns red at 90 %\./);
  assert.doesNotMatch(html, /amber near the budget and red over it/);
  // The steps themselves: two changes of colour, then red.
  assert.equal(utilizationColor(49), '#3fb950');
  assert.equal(utilizationColor(50), '#d29922');
  assert.equal(utilizationColor(75), '#e3b341');
  assert.equal(utilizationColor(90), '#f85149');
});

test('the OpenAI images card draws its meter, figures and badges from the spend state', async () => {
  const { buildOpenAIImagePlanCard } = await import('../../services/plan-usage-openai-image.mjs');
  const state = {
    day: '2026-08-08', capUsd: 5, spentUsd: 4, reservedUsd: 0.1, estimatedUsd: 0.2, unknownPriceUsd: 0,
    monthUsd: 7.8, ratio: 0.82, warning: true, reached: false, allowedToday: false, allowedAt: null,
  };
  const card = buildOpenAIImagePlanCard({ state, configured: true });
  const html = renderPlanUsageHtml({ version: 2, generatedAt: NOW.toISOString(), providers: [card] }, { now: NOW, activeProvider: 'openai-image' });
  assert.match(html, /data-usage-panel="openai"/);
  assert.match(html, /OpenAI images/);
  assert.match(html, /class="plan-usage-bar-mark" style="left:80%"/);
  assert.ok(html.includes(tEn('images.meter.ofCap', { today: 'USD 4.10', cap: '5.00' })));
  assert.match(html, /Today&#39;s OpenAI image spend: USD 4\.10 of 5\.00\./);
  assert.match(html, /Estimated<span class="plan-usage-fact-hint">/);
  assert.equal((html.match(/data-meter-id="openai-images-daily-cap"/g) || []).length, 1, 'one meter, not the generic one too');
  assert.doesNotMatch(html, /\$/);
  // A newer state redraws the card alone.
  const { renderPlanUsageCardHtml } = await import('./plan-usage-view.mjs');
  const reached = renderPlanUsageCardHtml({ ...card, imageSpend: { ...state, spentUsd: 5, reached: true } }, { now: NOW });
  assert.ok(reached.includes(tEn('images.card.reached')));
  assert.ok(reached.includes(tEn('images.banner.reached')));
  assert.equal(normalizeUsageProvider('openai-image'), 'openai');
});

test('the image card draws the Qwen row from its own state, under the OpenAI meter', async () => {
  const { buildOpenAIImagePlanCard } = await import('../../services/plan-usage-openai-image.mjs');
  const state = {
    day: '2026-08-08', capUsd: 5, spentUsd: 1, reservedUsd: 0, estimatedUsd: 0, unknownPriceUsd: 0,
    monthUsd: 2, ratio: 0.2, warning: false, reached: false, allowedToday: false, allowedAt: null,
  };
  const qwen = { ...state, capUsd: 2, spentUsd: 2, monthUsd: 4.5, ratio: 1, reached: true, warning: true };
  const card = buildOpenAIImagePlanCard({ state, configured: true, qwen: { state: qwen, configured: true } });
  const html = renderPlanUsageHtml({ version: 2, generatedAt: NOW.toISOString(), providers: [card] }, { now: NOW, activeProvider: 'openai-image' });
  assert.equal((html.match(/data-meter-id="openai-images-daily-cap"/g) || []).length, 1);
  assert.equal((html.match(/data-meter-id="qwen-images-daily-cap"/g) || []).length, 1, 'the Qwen meter once, not the relay\'s too');
  assert.ok(html.includes(tEn('images.meter.qwenToday')));
  assert.ok(html.includes(tEn('images.meter.ofCap', { today: 'USD 2.00', cap: '2.00' })));
  assert.ok(html.includes(tEn('images.card.qwenMonth')));
  assert.ok(html.includes(tEn('images.banner.qwenReached')));
  assert.ok(!html.includes(tEn('images.card.reached')), 'the OpenAI badge follows the OpenAI cap only');
  assert.doesNotMatch(html, /\$/);
  // A live state with spend brings the row to a card built without it; one without spend does not.
  const { renderPlanUsageCardHtml } = await import('./plan-usage-view.mjs');
  const plain = buildOpenAIImagePlanCard({ state, configured: true });
  assert.doesNotMatch(renderPlanUsageCardHtml({ ...plain, imageSpend: { ...state, qwen: { ...qwen, spentUsd: 0, monthUsd: 0, reached: false, warning: false, ratio: 0 } } }, { now: NOW }), /qwen-images-daily-cap/);
  assert.match(renderPlanUsageCardHtml({ ...plain, imageSpend: { ...state, qwen } }, { now: NOW }), /data-meter-id="qwen-images-daily-cap"/);
});

test('an OpenAI API (Codex engine) chat opens Check Usage on the openai-api card', () => {
  assert.equal(normalizeUsageProvider('openai-codex'), 'openai-api');
  const providers = [{ provider: 'github' }, { provider: 'claude' }, { provider: 'openai-api' }];
  assert.equal(resolveActiveUsageProvider(providers, 'openai-codex'), 'openai-api');
});

test('the tokens unit: 999, 12.3k, 4.6M, 1.2B on the column, the tooltip, the bar total and the table', () => {
  assert.deepEqual([999, 12_300, 4_600_000, 1_234_500_000, 0].map((value) => formatAmount(value, 'tokens')), ['999', '12.3k', '4.6M', '1.2B', '0']);
  const daily = {
    id: 'github-daily-tokens-7d',
    label: 'Daily tokens, last 7 days',
    kind: 'columns',
    unit: 'tokens',
    windowDays: 7,
    series: [{ key: 'model:a', label: 'Opus 5.5' }, { key: 'model:b', label: 'GPT' }],
    items: [{ key: '2026-08-08', label: 'Aug 8', values: { 'model:a': 1_200_000_000, 'model:b': 999 } }],
  };
  const split = {
    id: 'github-token-shares-7d',
    label: 'Where the tokens go, last 7 days',
    kind: 'bars',
    unit: 'tokens',
    windowDays: 7,
    series: [{ key: 'inputTokens', label: 'Fresh input' }, { key: 'cacheReadTokens', label: 'Cache reads' }],
    items: [{ key: 'Opus 5.5', label: 'Opus 5.5', values: { inputTokens: 12_300, cacheReadTokens: 4_600_000 } }],
  };
  const html = renderPlanUsageHtml(report({ meters: [], charts: [daily, split] }), { now: NOW, chartWindow: 7 });
  assert.match(html, /class="plan-usage-chart-col plan-usage-chart-col-start" tabindex="0" aria-label="Aug 8: 1\.2B tokens \(Opus 5\.5 1\.2B tokens \(100%\), GPT 999 tokens \(0%\)\)"/);
  assert.match(html, /<span class="plan-usage-chart-tip" role="tooltip">Aug 8: 1\.2B tokens \(Opus 5\.5 1\.2B tokens/);
  assert.match(html, /class="plan-usage-chart-row-value">4\.6M tokens</);
  assert.match(html, /title="Fresh input 12\.3k tokens"/);
  assert.match(html, /<td class="plan-usage-detail-value">1\.2B tokens<\/td>/);
});

const windowChart = (windowDays, extra = {}) => ({
  id: `grok-daily-spend-${windowDays}d`,
  label: `Daily spend, last ${windowDays} days`,
  kind: 'columns',
  unit: 'usd',
  windowDays,
  series: [{ key: 'model:grok-5', label: 'grok-5' }],
  items: [{ key: '2026-08-08', label: 'Aug 8', values: { 'model:grok-5': windowDays / 10 } }],
  ...extra,
});

test('the window picker: on a card with windowed charts only, the picked window shown, the others hidden', () => {
  const charts = [windowChart(7), windowChart(30), windowChart(90)];
  const html = renderPlanUsageHtml(multiReport(
    { provider: 'grok', label: 'Grok', charts },
    { provider: 'cursor', label: 'Cursor', charts: [] },
  ), { now: NOW, activeProvider: 'grok', chartWindow: 30 });
  const grok = panelHtml(html, 'grok');
  assert.match(grok, /<div class="plan-usage-charts" data-chart-window="30">/);
  assert.match(grok, /<fieldset class="plan-usage-chart-window">\s*<legend class="plan-usage-chart-window-legend">Window<\/legend>/);
  assert.deepEqual([...grok.matchAll(/<input type="radio" name="plan-usage-chart-window-grok" value="(\d+)"( checked)?>/g)].map((match) => [match[1], Boolean(match[2])]), [
    ['7', false], ['30', true], ['90', false],
  ]);
  assert.match(grok, /<label><input type="radio" name="plan-usage-chart-window-grok" value="7"><span>7 days<\/span><\/label>/);
  assert.match(grok, /data-chart-id="grok-daily-spend-7d" role="group" aria-label="Daily spend, last 7 days" data-window="7" hidden>/);
  assert.match(grok, /data-chart-id="grok-daily-spend-30d" role="group" aria-label="Daily spend, last 30 days" data-window="30">/);
  assert.match(grok, /data-chart-id="grok-daily-spend-90d" role="group" aria-label="Daily spend, last 90 days" data-window="90" hidden>/);
  assert.doesNotMatch(grok, /Nothing to chart in the last/);
  // No windowed charts, no picker.
  assert.doesNotMatch(panelHtml(html, 'cursor'), /plan-usage-chart-window|plan-usage-charts/);
  // Another window picked: its charts show.
  const ninety = panelHtml(renderPlanUsageHtml(multiReport({ provider: 'grok', label: 'Grok', charts }), { now: NOW, chartWindow: 90 }), 'grok');
  assert.match(ninety, /value="90" checked>/);
  assert.match(ninety, /data-window="90">/);
  assert.match(ninety, /data-window="30" hidden>/);
  // A bad window falls back to the stored one (none in Node: 30).
  assert.match(renderPlanUsageHtml(multiReport({ provider: 'grok', label: 'Grok', charts }), { now: NOW, chartWindow: 31 }), /value="30" checked>/);
});

test('a chart without a window is never hidden; an empty window says so and keeps the picker', () => {
  const allTime = { id: 'deepseek-spend-shares', label: 'Where the money goes', kind: 'bars', unit: 'usd', series: [{ key: 'miss', label: 'Cache miss' }], items: [{ key: 'flash', label: 'Flash', values: { miss: 1 } }] }; // i18n-ignore: fixture data
  const html = renderPlanUsageHtml(multiReport({ provider: 'deepseek', label: 'DeepSeek', charts: [windowChart(30), windowChart(90), allTime] }), { now: NOW, chartWindow: 7 });
  assert.match(html, /data-chart-id="deepseek-spend-shares" role="group" aria-label="Where the money goes">/);
  assert.match(html, /value="7" checked>/);
  assert.match(html, /<div class="plan-usage-chart-empty plan-usage-meter-note" data-window="7">Nothing to chart in the last 7 days\.<\/div>/);
  assert.doesNotMatch(html, /data-window="30">/);
  // Picked 30: the empty line is there for 7, hidden.
  const thirty = renderPlanUsageHtml(multiReport({ provider: 'deepseek', label: 'DeepSeek', charts: [windowChart(30), windowChart(90)] }), { now: NOW, chartWindow: 30 });
  assert.match(thirty, /data-window="7" hidden>Nothing to chart in the last 7 days\./);
  // A report kept from before windows: no picker, charts as before.
  const old = renderPlanUsageHtml(multiReport({ provider: 'grok', label: 'Grok', charts: [{ ...windowChart(30), windowDays: undefined }] }), { now: NOW });
  assert.doesNotMatch(old, /plan-usage-chart-window|data-window/);
  assert.match(old, /data-chart-id="grok-daily-spend-30d" role="group" aria-label="Daily spend, last 30 days">/);
});

test('the picker and its charts are escaped', () => {
  const html = renderPlanUsageHtml(multiReport({ provider: 'x"<y>', label: 'X', charts: [windowChart(30, { id: 'c"<1>', label: 'L <b>' })] }), { now: NOW, chartWindow: 30 });
  assert.match(html, /name="plan-usage-chart-window-x&quot;&lt;y&gt;"/);
  assert.match(html, /data-chart-id="c&quot;&lt;1&gt;" role="group" aria-label="L &lt;b&gt;" data-window="30">/);
  assert.doesNotMatch(html, /<b>|<y>/);
});

// A money chart with its token twin, as the server sends them.
const twinChart = (windowDays, extra = {}) => windowChart(windowDays, {
  tokens: {
    id: `grok-daily-tokens-${windowDays}d`,
    label: `Daily tokens, last ${windowDays} days`,
    kind: 'columns',
    unit: 'tokens',
    windowDays,
    series: [{ key: 'model:grok-5', label: 'grok-5' }, { key: 'model:grok-mini', label: 'grok-mini' }],
    items: [{ key: '2026-08-08', label: 'Aug 8', values: { 'model:grok-5': windowDays * 1000, 'model:grok-mini': 500 } }],
    note: 'Input, output, cache reads and cache writes together.', // i18n-ignore: fixture data
    summary: null,
  },
  ...extra,
});
const figureTags = (html) => [...html.matchAll(/<figure class="plan-usage-chart [^"]*" data-chart-id="([^"]+)" role="group" aria-label="[^"]*"([^>]*)>/g)].map((match) => [match[1], match[2]]);
const unitRadios = (html, panel) => [...html.matchAll(new RegExp(`<label><input type="radio" name="plan-usage-chart-unit-${panel}" value="(\\w+)"( checked)?><span>(\\w+)</span></label>`, 'g'))].map((match) => [match[1], Boolean(match[2]), match[3]]);

test('the Cost / Tokens switch: beside the picker on a card with money charts, Cost mode shows the money charts and hides their twins', () => {
  const charts = [twinChart(7), twinChart(30), twinChart(90)];
  const html = renderPlanUsageHtml(multiReport(
    { provider: 'grok', label: 'Grok', charts },
    { provider: 'cursor', label: 'Cursor', charts: [windowChart(30, { id: 'cursor-daily-tokens-30d', unit: 'tokens' })] },
  ), { now: NOW, activeProvider: 'grok', chartWindow: 30, chartUnit: 'cost' });
  const grok = panelHtml(html, 'grok');
  assert.match(grok, /<div class="plan-usage-charts" data-chart-window="30" data-chart-unit="cost">\s*<div class="plan-usage-chart-controls">\s*<fieldset class="plan-usage-chart-unit">\s*<legend class="plan-usage-chart-window-legend">Charts show<\/legend>/);
  assert.deepEqual(unitRadios(grok, 'grok'), [['cost', true, tEn('usage.chart.unitCost')], ['tokens', false, tEn('usage.chart.unitTokens')]]);
  // The window picker follows the switch, inside the same row.
  assert.match(grok, /<\/fieldset>\s*<fieldset class="plan-usage-chart-window">[\s\S]*?<\/fieldset>\s*<\/div>\s*<figure/);
  assert.deepEqual(figureTags(grok), [
    ['grok-daily-spend-7d', ' data-window="7" data-unit="cost" hidden'],
    ['grok-daily-tokens-7d', ' data-window="7" data-unit="tokens" hidden'],
    ['grok-daily-spend-30d', ' data-window="30" data-unit="cost"'],
    ['grok-daily-tokens-30d', ' data-window="30" data-unit="tokens" hidden'],
    ['grok-daily-spend-90d', ' data-window="90" data-unit="cost" hidden'],
    ['grok-daily-tokens-90d', ' data-window="90" data-unit="tokens" hidden'],
  ]);
  assert.doesNotMatch(grok, /plan-usage-chart-unit-note/);
  // A tab whose charts are tokens already gets no switch, and its markup is as before.
  const cursor = panelHtml(html, 'cursor');
  assert.doesNotMatch(cursor, /plan-usage-chart-unit|plan-usage-chart-controls|data-unit|data-chart-unit/);
  assert.match(cursor, /<div class="plan-usage-charts" data-chart-window="30">\s*<fieldset class="plan-usage-chart-window">/);
  assert.deepEqual(figureTags(cursor), [['cursor-daily-tokens-30d', ' data-window="30"']]);
});

test('Tokens mode shows every money chart\'s twin in tokens, in the picked window', () => {
  const charts = [twinChart(7), twinChart(30), twinChart(90)];
  const html = renderPlanUsageHtml(multiReport({ provider: 'grok', label: 'Grok', charts }), { now: NOW, chartWindow: 30, chartUnit: 'tokens' });
  assert.match(html, /<div class="plan-usage-charts" data-chart-window="30" data-chart-unit="tokens">/);
  assert.deepEqual(unitRadios(html, 'grok'), [['cost', false, tEn('usage.chart.unitCost')], ['tokens', true, tEn('usage.chart.unitTokens')]]);
  assert.deepEqual(figureTags(html), [
    ['grok-daily-spend-7d', ' data-window="7" data-unit="cost" hidden'],
    ['grok-daily-tokens-7d', ' data-window="7" data-unit="tokens" hidden'],
    ['grok-daily-spend-30d', ' data-window="30" data-unit="cost" hidden'],
    ['grok-daily-tokens-30d', ' data-window="30" data-unit="tokens"'],
    ['grok-daily-spend-90d', ' data-window="90" data-unit="cost" hidden'],
    ['grok-daily-tokens-90d', ' data-window="90" data-unit="tokens" hidden'],
  ]);
  // The twin is a chart like any other: its label, its figures in tokens, its note, its table.
  const twin = html.slice(html.indexOf('data-chart-id="grok-daily-tokens-30d"'), html.indexOf('data-chart-id="grok-daily-spend-90d"'));
  assert.match(twin, /<span class="plan-usage-chart-label">Daily tokens, last 30 days<\/span>/);
  assert.match(twin, /aria-label="Aug 8: 30\.5k tokens \(grok-5 30k tokens \(98%\), grok-mini 500 tokens \(2%\)\)"/);
  assert.match(twin, /<span>Peak 30\.5k tokens · Aug 8<\/span><span>Total 30\.5k tokens<\/span>/);
  assert.match(twin, /<div class="plan-usage-meter-note">Input, output, cache reads and cache writes together\.<\/div>/);
  assert.match(twin, /<td class="plan-usage-detail-value">500 tokens<\/td>/);
  assert.doesNotMatch(twin, /\$/);
  // The stored choice when none is given (none in Node: Cost); a bad one too.
  for (const options of [{}, { chartUnit: 'usd' }]) {
    assert.match(renderPlanUsageHtml(multiReport({ provider: 'grok', label: 'Grok', charts }), { now: NOW, chartWindow: 30, ...options }), /data-chart-unit="cost">/);
  }
});

test('Cost mode is the page as it was: without the switch and the hidden twins, the same markup as from charts without twins', () => {
  const allTime = { id: 'deepseek-spend-shares', label: 'Where the money goes', kind: 'bars', unit: 'cny', summary: 'Cache saved about ¥1.96', note: 'All time.', series: [{ key: 'hit', label: 'Cache hit' }, { key: 'miss', label: 'Cache miss' }], items: [{ key: 'flash', label: 'Flash', values: { hit: 0.04, miss: 0.15 } }] }; // i18n-ignore: fixture data
  const allTimeTwin = { ...allTime, id: 'deepseek-token-shares', label: 'Where the tokens go', unit: 'tokens', summary: null, items: [{ key: 'flash', label: 'Flash', values: { hit: 2_000_000, miss: 150_000 } }] }; // i18n-ignore: fixture data
  const share = { id: 'grok-spend-shares-30d', label: 'Where the money goes, last 30 days', kind: 'share', unit: 'usd', windowDays: 30, series: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], items: [{ key: 'last-30d', label: 'Last 30 days', values: { a: 3, b: 1 } }] };
  const shareTwin = { ...share, id: 'grok-token-shares-30d', label: 'Where the tokens go, last 30 days', unit: 'tokens', items: [{ key: 'last-30d', label: 'Last 30 days', values: { a: 900, b: 100 } }] };
  const card = {
    provider: 'deepseek',
    label: 'DeepSeek',
    meters: [meter({ id: 'deepseek-balance-cny', label: 'Balance (CNY)', unit: 'cny', used: 2.5, allowance: 50, remaining: 47.5, utilization: 5 })],
    notes: [{ id: 'deepseek-spend', label: 'Spend, estimated', value: '¥0.35 since 2026-10-20' }, { id: 'deepseek-prices', text: 'Prices are per million tokens.' }],
    details: [{ id: 'deepseek-spend-by-model', label: 'Spend by model, estimated', rows: [{ label: 'DeepSeek Flash', value: '¥0.35', hint: '12 turns' }], note: null }],
  };
  const money = [windowChart(7), windowChart(30), share, allTime];
  const twinned = [twinChart(7), twinChart(30), { ...share, tokens: shareTwin }, { ...allTime, tokens: allTimeTwin }];
  const render = (charts, options = {}) => renderPlanUsageHtml(multiReport({ ...card, charts }), { now: NOW, chartWindow: 30, ...options });
  const before = render(money);
  const costMode = render(twinned, { chartUnit: 'cost' });
  // Take out what the switch adds: its row (keeping the picker inside it),
  // the hidden twins, and the marks on the block and on the money charts.
  const stripped = costMode
    .replace(/<figure class="plan-usage-chart [^"]*" data-chart-id="[^"]*" role="group" aria-label="[^"]*"(?: data-window="\d+")? data-unit="tokens" hidden>[\s\S]*?<\/figure>/g, '')
    .replace(/<div class="plan-usage-chart-controls">\s*<fieldset class="plan-usage-chart-unit">[\s\S]*?<\/fieldset>([\s\S]*?<\/fieldset>)\s*<\/div>/, '$1')
    .replace(' data-chart-unit="cost"', '')
    .replaceAll(' data-unit="cost"', '');
  assert.doesNotMatch(stripped, /data-unit|chart-unit|chart-controls|-tokens-|token-shares/);
  const squeeze = (text) => text.replace(/\s+/g, ' ').replace(/> </g, '><');
  assert.equal(squeeze(stripped), squeeze(before));
  // Every twin was hidden, every money chart shown as before.
  assert.deepEqual(figureTags(costMode).filter(([, attrs]) => attrs.includes('data-unit="tokens"')).map(([id, attrs]) => [id, attrs.endsWith(' hidden')]), [
    ['grok-daily-tokens-7d', true], ['grok-daily-tokens-30d', true], ['grok-token-shares-30d', true], ['deepseek-token-shares', true],
  ]);
  // This card has no token figure outside its charts: there Tokens mode only
  // shows the "money" marks, and the card is otherwise the same.
  const tokensMode = render(twinned, { chartUnit: 'tokens' });
  const outside = (html) => html.replace(/<div class="plan-usage-charts"[\s\S]*Nothing to chart in the last 90 days\.<\/div>\s*<\/div>/, '<charts>');
  assert.match(outside(tokensMode), /<charts>/);
  assert.equal(outside(tokensMode), outside(costMode).replaceAll(' data-figure-unit="tokens" hidden', ' data-figure-unit="tokens"'));
  assert.equal((outside(tokensMode).match(/plan-usage-money-mark/g) || []).length, 3, 'the balance meter, the spend and the model row');
  assert.doesNotMatch(outside(tokensMode), /data-figure-unit="cost"/);
  for (const text of ['Balance (CNY)', '¥0.35 since 2026-10-20', 'Spend by model, estimated', 'Prices are per million tokens.']) {
    assert.ok(outside(tokensMode).includes(text), text);
  }
  // An all-time pair swaps too, and the money summary goes with the money chart.
  assert.deepEqual(figureTags(tokensMode).filter(([id]) => id.startsWith('deepseek-')), [
    ['deepseek-spend-shares', ' data-unit="cost" hidden'],
    ['deepseek-token-shares', ' data-unit="tokens"'],
  ]);
  assert.match(tokensMode, /class="plan-usage-chart-row-value">2\.1M tokens</);
});

test('the switch without windows, a chart without a twin, and the image tab\'s note', () => {
  // Only an all-time pair: the switch alone, no window picker and no empty lines.
  const allTime = { id: 'deepseek-spend-shares', label: 'Where the money goes', kind: 'bars', unit: 'usd', series: [{ key: 'miss', label: 'Cache miss' }], items: [{ key: 'flash', label: 'Flash', values: { miss: 1 } }] }; // i18n-ignore: fixture data
  const pair = { ...allTime, tokens: { ...allTime, id: 'deepseek-token-shares', label: 'Where the tokens go', unit: 'tokens' } }; // i18n-ignore: fixture data
  const alone = renderPlanUsageHtml(multiReport({ provider: 'deepseek', label: 'DeepSeek', charts: [pair] }), { now: NOW, chartUnit: 'tokens' });
  assert.deepEqual(unitRadios(alone, 'deepseek'), [['cost', false, tEn('usage.chart.unitCost')], ['tokens', true, tEn('usage.chart.unitTokens')]]);
  assert.doesNotMatch(alone, /plan-usage-chart-window"|Nothing to chart/);
  assert.deepEqual(figureTags(alone), [['deepseek-spend-shares', ' data-unit="cost" hidden'], ['deepseek-token-shares', ' data-unit="tokens"']]);
  // A money chart without a twin beside one with: it stays in both modes.
  const mixed = renderPlanUsageHtml(multiReport({ provider: 'grok', label: 'Grok', charts: [windowChart(7), twinChart(30)] }), { now: NOW, chartWindow: 7, chartUnit: 'tokens' });
  assert.deepEqual(figureTags(mixed), [
    ['grok-daily-spend-7d', ' data-window="7"'],
    ['grok-daily-spend-30d', ' data-window="30" data-unit="cost" hidden'],
    ['grok-daily-tokens-30d', ' data-window="30" data-unit="tokens" hidden'],
  ]);
  // OpenAI images: money with no tokens. The switch is there, the charts stay, and Tokens mode says why.
  const note = 'Image calls are priced per image and have no token count: these figures stay in money.'; // i18n-ignore: fixture data
  const images = [7, 30].map((days) => windowChart(days, { id: `openai-daily-spend-image-${days}d`, tokensNote: note }));
  const inTokens = renderPlanUsageHtml(multiReport({ provider: 'openai', label: 'OpenAI', charts: images }), { now: NOW, chartWindow: 30, chartUnit: 'tokens' });
  assert.deepEqual(unitRadios(inTokens, 'openai'), [['cost', false, tEn('usage.chart.unitCost')], ['tokens', true, tEn('usage.chart.unitTokens')]]);
  assert.equal(inTokens.split('plan-usage-chart-unit-note').length, 2);
  assert.match(inTokens, /<\/div>\s*<div class="plan-usage-chart-unit-note plan-usage-meter-note" data-unit="tokens">Image calls are priced per image and have no token count: these figures stay in money\.<\/div>\s*<figure/);
  assert.deepEqual(figureTags(inTokens), [['openai-daily-spend-image-7d', ' data-window="7" hidden'], ['openai-daily-spend-image-30d', ' data-window="30"']]);
  assert.match(inTokens, /Total \$3\.00/);
  const inCost = renderPlanUsageHtml(multiReport({ provider: 'openai', label: 'OpenAI', charts: images }), { now: NOW, chartWindow: 30, chartUnit: 'cost' });
  assert.match(inCost, /<div class="plan-usage-chart-unit-note plan-usage-meter-note" data-unit="tokens" hidden>/);
  assert.deepEqual(figureTags(inCost), figureTags(inTokens));
  // The switch and the note are escaped.
  const odd = renderPlanUsageHtml(multiReport({ provider: 'x"<y>', label: 'X', charts: [windowChart(30, { tokensNote: 'stay <b>money</b>' })] }), { now: NOW, chartWindow: 30, chartUnit: 'tokens' });
  assert.match(odd, /name="plan-usage-chart-unit-x&quot;&lt;y&gt;"/);
  assert.match(odd, /data-unit="tokens">stay &lt;b&gt;money&lt;\/b&gt;<\/div>/);
  assert.doesNotMatch(odd, /<b>|<y>/);
});

test('a column in the first or last fifth opens its tooltip towards the middle, at 7, 30 and 90 days', () => {
  const edgesOf = (count) => {
    const items = Array.from({ length: count }, (_, index) => ({ key: `d${index}`, label: `D${index}`, values: { a: index % 2 } }));
    const html = renderPlanUsageHtml(report({ meters: [], charts: [{ id: 'c', label: 'C', kind: 'columns', unit: 'usd', series: [{ key: 'a', label: 'A' }], items }] }), { now: NOW });
    return [...html.matchAll(/class="plan-usage-chart-col(?: plan-usage-chart-col-empty)?( plan-usage-chart-col-(start|end))?" tabindex="0" aria-label="[^"]*" data-item="d(\d+)"/g)]
      .map((match) => match[2] || 'middle');
  };
  const runs = (edges) => ['start', 'middle', 'end'].map((name) => edges.filter((edge) => edge === name).length);
  // A fifth, rounded up, at each end.
  assert.deepEqual(edgesOf(7), ['start', 'start', 'middle', 'middle', 'middle', 'end', 'end']);
  assert.deepEqual(runs(edgesOf(30)), [6, 18, 6]);
  assert.deepEqual(runs(edgesOf(90)), [18, 54, 18]);
  // In order: the starts first, the ends last.
  const ninety = edgesOf(90);
  assert.deepEqual([ninety[17], ninety[18], ninety[71], ninety[72]], ['start', 'middle', 'middle', 'end']);
  // A single column is a start.
  assert.deepEqual(edgesOf(1), ['start']);
});

test('a card action renders as a button with its tooltip; a bad id or a busy one is handled', () => {
  const card = {
    provider: 'gemini-plan',
    label: 'Antigravity (Google AI plan)', // i18n-ignore: fixture data
    status: 'ok',
    source: 'worker',
    meters: [],
    notes: [{ id: 'gemini-plan-quota-not-reported', text: 'Quota left is not reported over ACP; Plus has a weekly limit.' }], // i18n-ignore: fixture data
    actions: [
      { id: 'gemini-plan-quota-check', label: tEn('usage.action.checkQuota'), title: 'That call sends Google telemetry.' },
      { id: 'bad id"><script>', label: 'Nope' },
    ],
  };
  const html = renderPlanUsageHtml({ providers: [card] }, { now: NOW, activeProvider: 'gemini-plan' });
  // No tone: the neutral look; amber only for tone 'warn'.
  assert.match(html, /<button type="button" class="relay-toast-action plan-usage-action plan-usage-action-neutral" data-usage-action="gemini-plan-quota-check" data-provider="gemini-plan" title="That call sends Google telemetry\.">Check quota now<\/button>/);
  assert.doesNotMatch(html, /Nope|<script>/);
  assert.match(html, /data-usage-tab="gemini-plan"[^>]*>Antigravity</);
  assert.match(html, /not reported over ACP/);
  const busy = renderPlanUsageHtml({ providers: [{ ...card, actions: [{ ...card.actions[0], label: tEn('usage.action.checkingQuota'), busy: true }] }] }, { now: NOW });
  assert.match(busy, /data-usage-action="gemini-plan-quota-check"[^>]* disabled aria-busy="true">Checking quota…/);
  const warn = renderPlanUsageHtml({ providers: [{ ...card, actions: [{ ...card.actions[0], tone: 'warn' }] }] }, { now: NOW });
  assert.match(warn, /class="relay-toast-action plan-usage-action" data-usage-action="gemini-plan-quota-check"/);
  const neutral = renderPlanUsageHtml({ providers: [{ ...card, actions: [{ ...card.actions[0], tone: 'neutral' }] }] }, { now: NOW });
  assert.match(neutral, /plan-usage-action plan-usage-action-neutral"/);
  // A card without actions has no button.
  assert.doesNotMatch(renderPlanUsageHtml({ providers: [{ ...card, actions: undefined }] }, { now: NOW }), /plan-usage-action/);
  // Without a hint: no hint line.
  assert.doesNotMatch(html, /plan-usage-action-hint/);
});

test('a card action with a hint shows it as a visible line beside the button (escaped), not only as a tooltip', () => {
  const card = {
    provider: 'gemini-plan',
    label: 'Antigravity (Google AI plan)', // i18n-ignore: fixture data
    status: 'ok',
    source: 'worker',
    meters: [],
    notes: [],
    actions: [{ id: 'gemini-plan-quota-check', label: tEn('usage.action.checkQuota'), title: 'That call sends Google telemetry.', hint: 'Runs agy usage once; that call sends Google telemetry.' }], // i18n-ignore: fixture data
  };
  const html = renderPlanUsageHtml({ providers: [card] }, { now: NOW, activeProvider: 'gemini-plan' });
  assert.match(html, /<span class="plan-usage-action-wrap"><span class="plan-usage-action-hint">Runs agy usage once; that call sends Google telemetry\.<\/span><button type="button" class="relay-toast-action plan-usage-action plan-usage-action-neutral" data-usage-action="gemini-plan-quota-check" data-provider="gemini-plan" title="That call sends Google telemetry\.">Check quota now<\/button><\/span>/);
  const hostile = renderPlanUsageHtml({ providers: [{ ...card, actions: [{ ...card.actions[0], hint: '<img src=x>' }] }] }, { now: NOW });
  assert.match(hostile, /plan-usage-action-hint">&lt;img src=x&gt;</);
  assert.doesNotMatch(hostile, /<img/);
});

test('mergeUsageReports: a card the answer read live gets a read time; one only served unread keeps none', async () => {
  const { mergeUsageReports } = await import('./plan-usage-cache.mjs');
  const kept = { providers: [], fetchedAt: {} };
  const merged = mergeUsageReports(kept, { live: ['codex-plan'], providers: [{ provider: 'codex-plan' }, { provider: 'grok' }], fetchedAt: {} });
  assert.ok(Number.isFinite(Date.parse(merged.fetchedAt['codex-plan'])), 'a live card without a stamp is stamped now');
  assert.equal(merged.fetchedAt.grok ?? null, null, 'an unread card gets no read time');
  const served = mergeUsageReports(kept, { live: ['codex-plan'], providers: [{ provider: 'codex-plan' }], fetchedAt: { 'codex-plan': '2026-06-01T12:00:00.000Z' } });
  assert.equal(served.fetchedAt['codex-plan'], '2026-06-01T12:00:00.000Z', 'the relay\'s own stamp wins');
});

// ─── The Cost / Tokens switch outside the charts ────────────────────────────

// A card with every kind of figure: a money meter and a quota meter, facts
// with a token twin (one with a hint of its own), money facts, a fact and a
// row that are no money, rows with a twin, a money row.
const FIGURES_CARD = () => ({
  provider: 'sample',
  label: 'Sample',
  status: 'ok',
  planName: null,
  message: null,
  source: 'live',
  capturedAt: NOW.toISOString(),
  stale: false,
  meters: [
    meter({ id: 'cap', label: 'Monthly cap', unit: 'usd', estimated: true, used: 3.5, allowance: 10, remaining: 6.5, utilization: 35, resetAt: null, money: true }), // i18n-ignore: fixture data
    meter({ id: 'quota', label: 'Weekly limit', unit: 'percent', used: 20, allowance: 100, remaining: 80, utilization: 20, resetAt: null }), // i18n-ignore: fixture data
  ],
  notes: [
    { id: 'today', text: 'Estimated spend today: $0.25', label: 'Estimated today', value: '$0.25', hint: null, link: null, hours: null, tokens: { value: '4.2k tokens' } }, // i18n-ignore: fixture data
    { id: 'month', text: 'Estimated spend: $3.50 since 2026-08-01', label: 'Estimated this month', value: '$3.50', hint: 'since 2026-08-01', link: null, hours: null, tokens: { value: '546.4k tokens', hint: 'all four token kinds' } }, // i18n-ignore: fixture data
    { id: 'balance', text: 'Balance: ¥110.00', label: 'Balance', value: '¥110.00', hint: 'topped up ¥100.00', link: null, hours: null, money: true },
    { id: 'credits', text: 'Credits: 5.00 EUR', label: 'Credits', value: '5.00 EUR', hint: null, link: null, hours: null, money: true },
    { id: 'check', text: 'Last check: fine', label: 'Last check', value: 'fine', hint: null, link: null, hours: null }, // i18n-ignore: fixture data
    { id: 'about', text: 'How the estimate is made.', link: null, hours: null },
  ],
  details: [{
    id: 'by-model',
    label: 'Spend by model',
    open: true,
    note: null,
    rows: [
      { label: 'Model A', value: '$3.00', hint: '12 turns', tokens: { value: 'cache hit 2.0M · cache miss 150.0k · output 40.0k' } },
      { label: 'Model B', value: '$0.50', hint: null, tokens: { value: '9k tokens', hint: 'nothing today' } }, // i18n-ignore: fixture data
      { label: 'Search', value: '$0.12', hint: '40 searches', money: true },
      { label: 'Turns', value: '13', hint: null },
    ],
  }],
  links: [],
});
/** The same card as a relay from before the switch reached the figures sent it, and as the page kept it. */
const withoutFigureFields = (card) => JSON.parse(JSON.stringify(card, (key, value) => (key === 'money' || (key === 'tokens' && typeof value?.value === 'string') ? undefined : value))); // i18n-ignore: protocol values, not shown
const renderFigures = (card, chartUnit) => renderPlanUsageHtml({ version: 2, generatedAt: NOW.toISOString(), providers: [card] }, { now: NOW, chartUnit });
const squeezeHtml = (text) => text.replace(/\s+/g, ' ').replace(/> </g, '><').trim();
const PARTS = '(?:[^<]|<span class="plan-usage-detail-part">[^<]*<\\/span>)*';
/** A rendered card without what the switch adds outside the charts: the "money" marks, the token twins, the wrapping of the money, the switch of a card without charts. */
const withoutFigureUnits = (html) => squeezeHtml(html)
  .replace(new RegExp(`<span class="plan-usage-flag plan-usage-money-mark" data-figure-unit="tokens"(?: hidden)? title="${escapeRe(tEn('usage.figure.moneyTitle'))}">${escapeRe(tEn('usage.figure.money'))}</span>`, 'g'), '')
  .replace(new RegExp(`<span(?: class="[^"]*")? data-figure-unit="tokens"(?: hidden)?>${PARTS}<\\/span>`, 'g'), '')
  .replace(new RegExp(`<span data-figure-unit="cost"(?: hidden)?>(${PARTS})<\\/span>`, 'g'), '$1')
  .replace(/<span class="([^"]*)" data-figure-unit="cost"(?: hidden)?>/g, '<span class="$1">')
  .replace(/<div class="plan-usage-charts" data-chart-window="\d+" data-chart-unit="\w+"><div class="plan-usage-chart-controls"><fieldset class="plan-usage-chart-unit">.*?<\/fieldset><\/div><\/div>/, '');
/** What a reader sees: the markup without everything hidden, as text. */
const shownText = (html) => squeezeHtml(html)
  .replace(new RegExp(`<span(?: class="[^"]*")? data-figure-unit="\\w+" hidden(?: title="[^"]*")?>${PARTS}<\\/span>`, 'g'), '')
  .replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
// The card as the page drew it before the switch reached the figures.
const FIGURES_CARD_BEFORE = '<div class="plan-usage"><div class="plan-usage-tab-strip" role="tablist" aria-label="Usage providers"><button type="button" class="plan-usage-tab active" role="tab" id="plan-usage-tab-sample" aria-controls="plan-usage-panel-sample" aria-selected="true" tabindex="0" data-usage-tab="sample">Sample</button></div><section class="plan-usage-card plan-usage-card-sample" data-provider="sample" data-usage-panel="sample" data-status="ok" role="tabpanel" id="plan-usage-panel-sample" aria-labelledby="plan-usage-tab-sample" tabindex="0"><header class="plan-usage-card-head"><span class="plan-usage-card-titles"><span class="plan-usage-card-title">Sample</span></span><span class="plan-usage-badges"><span class="plan-usage-badge">Live</span></span></header><div class="plan-usage-meter plan-usage-meter-primary" data-meter-id="cap"><div class="plan-usage-meter-head"><span class="plan-usage-meter-label">Monthly cap<span class="plan-usage-flag">estimated</span></span><span class="plan-usage-meter-pct">35%</span></div><div class="plan-usage-bar" role="img" aria-label="Monthly cap: 35% used"><span class="plan-usage-bar-fill" style="width:35%;background:#3fb950"></span></div><div class="plan-usage-meter-meta">$3.50 of $10.00 used · $6.50 left</div></div><div class="plan-usage-meter plan-usage-meter-primary" data-meter-id="quota"><div class="plan-usage-meter-head"><span class="plan-usage-meter-label">Weekly limit</span><span class="plan-usage-meter-pct">20%</span></div><div class="plan-usage-bar" role="img" aria-label="Weekly limit: 20% used"><span class="plan-usage-bar-fill" style="width:20%;background:#3fb950"></span></div><div class="plan-usage-meter-meta">20% of 100% used · 80% left</div></div><dl class="plan-usage-facts"><div class="plan-usage-fact" data-note-id="today" title="Estimated spend today: $0.25"><dt>Estimated today</dt><dd>$0.25</dd></div><div class="plan-usage-fact" data-note-id="month" title="Estimated spend: $3.50 since 2026-08-01"><dt>Estimated this month<span class="plan-usage-fact-hint">since 2026-08-01</span></dt><dd>$3.50</dd></div><div class="plan-usage-fact" data-note-id="balance" title="Balance: ¥110.00"><dt>Balance<span class="plan-usage-fact-hint">topped up ¥100.00</span></dt><dd>¥110.00</dd></div><div class="plan-usage-fact" data-note-id="credits" title="Credits: 5.00 EUR"><dt>Credits</dt><dd>5.00 EUR</dd></div><div class="plan-usage-fact" data-note-id="check" title="Last check: fine"><dt>Last check</dt><dd>fine</dd></div></dl><details class="plan-usage-details" data-section-id="by-model" open><summary>Spend by model</summary><table class="plan-usage-detail-table"><tbody><tr><td class="plan-usage-detail-label">Model A<span class="plan-usage-detail-hint">12 turns</span></td><td class="plan-usage-detail-value"><span class="plan-usage-detail-part">$3.00</span></td></tr><tr><td class="plan-usage-detail-label">Model B</td><td class="plan-usage-detail-value"><span class="plan-usage-detail-part">$0.50</span></td></tr><tr><td class="plan-usage-detail-label">Search<span class="plan-usage-detail-hint">40 searches</span></td><td class="plan-usage-detail-value"><span class="plan-usage-detail-part">$0.12</span></td></tr><tr><td class="plan-usage-detail-label">Turns</td><td class="plan-usage-detail-value"><span class="plan-usage-detail-part">13</span></td></tr></tbody></table></details><div class="plan-usage-detail-note plan-usage-note" data-note-id="about">How the estimate is made.</div><div class="plan-usage-card-foot"><span class="plan-usage-captured">Updated 2026-08-08 12:00 UTC</span></div></section></div>';

test('Cost mode shows the figures as before: without the hidden twins, the marks and the switch it is the markup from before, byte for byte', () => {
  const cost = renderFigures(FIGURES_CARD(), 'cost');
  assert.equal(withoutFigureUnits(cost), FIGURES_CARD_BEFORE);
  // Everything of Tokens mode is in the markup and hidden; nothing of Cost mode is.
  const units = [...cost.matchAll(/data-figure-unit="(\w+)"( hidden)?/g)].map((match) => [match[1], Boolean(match[2])]);
  assert.equal(units.filter(([unit]) => unit === 'cost').length, 5, 'four figures and one hint in both units');
  assert.equal(units.filter(([unit]) => unit === 'tokens').length, 5 + 1 + 4, 'their twins, a hint of Tokens mode alone, four marks');
  for (const [unit, hidden] of units) assert.equal(hidden, unit === 'tokens', unit);
  // So a reader sees the same text as before, and the switch.
  assert.equal(shownText(cost), shownText(FIGURES_CARD_BEFORE).replace('|Spend by model|', '|Charts show|Cost|Tokens|Spend by model|'));
  // The switch is Cost's, on a card without a chart too.
  assert.deepEqual(unitRadios(cost, 'sample'), [['cost', true, tEn('usage.chart.unitCost')], ['tokens', false, tEn('usage.chart.unitTokens')]]);
  // The stored mode is used when none is given (none stored: Cost).
  assert.equal(renderFigures(FIGURES_CARD()), cost);
});

test('Tokens mode: a figure with a twin shows its tokens, an amount without one stays money with the mark, the rest is untouched', () => {
  const html = squeezeHtml(renderFigures(FIGURES_CARD(), 'tokens'));
  const mark = `<span class="plan-usage-flag plan-usage-money-mark" data-figure-unit="tokens" title="${tEn('usage.figure.moneyTitle')}">${tEn('usage.figure.money')}</span>`;
  // Facts: the twin shown, the money hidden; a twin's own hint swaps with the figure's.
  assert.ok(html.includes('<dt>Estimated today</dt><dd><span data-figure-unit="cost" hidden>$0.25</span><span data-figure-unit="tokens">4.2k tokens</span></dd>'));
  assert.ok(html.includes('<dt>Estimated this month<span class="plan-usage-fact-hint" data-figure-unit="cost" hidden>since 2026-08-01</span><span class="plan-usage-fact-hint" data-figure-unit="tokens">all four token kinds</span></dt><dd><span data-figure-unit="cost" hidden>$3.50</span><span data-figure-unit="tokens">546.4k tokens</span></dd>'));
  // Money without a twin: as it was, with the mark; by the relay's word where the text does not say it.
  assert.ok(html.includes(`<dd>¥110.00${mark}</dd>`));
  assert.ok(html.includes(`<dd>5.00 EUR${mark}</dd>`));
  assert.ok(html.includes(`<span class="plan-usage-meter-label">Monthly cap<span class="plan-usage-flag">estimated</span>${mark}</span>`));
  assert.ok(html.includes(`<td class="plan-usage-detail-value"><span class="plan-usage-detail-part">$0.12</span>${mark}</td>`));
  // No money: no mark, no twin.
  assert.ok(html.includes('<span class="plan-usage-meter-label">Weekly limit</span>'));
  assert.ok(html.includes('<dt>Last check</dt><dd>fine</dd>'));
  assert.ok(html.includes('<td class="plan-usage-detail-label">Turns</td><td class="plan-usage-detail-value"><span class="plan-usage-detail-part">13</span></td>'));
  assert.equal((html.match(/plan-usage-money-mark/g) || []).length, 4);
  // Rows: a twin split by kind breaks between its parts like any value; a hint Tokens mode alone has.
  assert.ok(html.includes('<td class="plan-usage-detail-label">Model A<span class="plan-usage-detail-hint">12 turns</span></td><td class="plan-usage-detail-value"><span data-figure-unit="cost" hidden><span class="plan-usage-detail-part">$3.00</span></span><span data-figure-unit="tokens"><span class="plan-usage-detail-part">cache hit 2.0M</span> · <span class="plan-usage-detail-part">cache miss 150.0k</span> · <span class="plan-usage-detail-part">output 40.0k</span></span></td>'));
  assert.ok(html.includes('<td class="plan-usage-detail-label">Model B<span class="plan-usage-detail-hint" data-figure-unit="tokens">nothing today</span></td>'));
  assert.deepEqual(unitRadios(html, 'sample'), [['cost', false, tEn('usage.chart.unitCost')], ['tokens', true, tEn('usage.chart.unitTokens')]]);
  // What a reader sees: tokens where there are tokens, money with the mark elsewhere.
  const text = shownText(html);
  for (const shown of ['|Estimated today|4.2k tokens|', '|Estimated this month|all four token kinds|546.4k tokens|', '|Balance|topped up ¥100.00|¥110.00|money|', '|Credits|5.00 EUR|money|', '|Model A|12 turns|cache hit 2.0M| · |cache miss 150.0k| · |output 40.0k|', '|Model B|nothing today|9k tokens|', '|Search|40 searches|$0.12|money|', '$3.50 of $10.00 used']) {
    assert.ok(text.includes(shown), shown);
  }
  for (const gone of ['$0.25', '|$3.50|', '$3.00', '$0.50', 'since 2026-08-01']) assert.equal(text.includes(gone), false, gone);
  // Apart from what the switch shows and hides, the two modes are one markup.
  const flip = (markup) => markup.replace(/ data-figure-unit="(\w+)"(?: hidden)?/g, ' data-figure-unit="$1"').replace(/ checked/g, '').replace(/data-chart-unit="\w+"/, 'data-chart-unit');
  assert.equal(flip(html), flip(squeezeHtml(renderFigures(FIGURES_CARD(), 'cost'))));
});

test('a card kept from before the figures had the two fields: Cost mode as before, Tokens mode money with the mark, never an empty or zero token figure', () => {
  const kept = withoutFigureFields(FIGURES_CARD());
  assert.doesNotMatch(JSON.stringify(kept), /"tokens":|"money":/);
  // Cost mode: the markup from before but for the hidden marks.
  const cost = renderFigures(kept, 'cost');
  assert.equal(withoutFigureUnits(cost), FIGURES_CARD_BEFORE);
  assert.equal(shownText(cost), shownText(FIGURES_CARD_BEFORE));
  assert.doesNotMatch(cost, /data-figure-unit="tokens"(?! hidden)|data-figure-unit="cost"|plan-usage-chart-unit/);
  // Tokens mode: no token figure and no switch (there is nothing to flip);
  // every figure that reads as money keeps its money and is marked.
  const tokens = squeezeHtml(renderFigures(kept, 'tokens'));
  assert.equal(withoutFigureUnits(tokens), FIGURES_CARD_BEFORE);
  assert.doesNotMatch(tokens, /data-figure-unit="cost"|plan-usage-chart-unit|\d\S* tokens\b|<dd><\/dd>|<td class="plan-usage-detail-value"><\/td>/);
  const text = shownText(tokens);
  for (const shown of ['|Estimated today|$0.25|money|', '|Estimated this month|since 2026-08-01|$3.50|money|', '|Balance|topped up ¥100.00|¥110.00|money|', '|Model A|12 turns|$3.00|money|', '|Model B|$0.50|money|', '|Search|40 searches|$0.12|money|', '|Monthly cap|estimated|money|', '|Last check|fine|', '|Turns|13|']) {
    assert.ok(text.includes(shown), shown);
  }
  // An amount the page cannot tell is money (no sign, and the relay's word is missing) is left as it is.
  assert.ok(text.includes('|Credits|5.00 EUR|Last check|'));
  assert.equal((tokens.match(/plan-usage-money-mark/g) || []).length, 7);

  // A twin that is no twin (kept half, or of another shape) is not drawn: money with the mark.
  for (const broken of [{}, { value: '' }, { value: '   ' }, { hint: 'only a hint' }, 'many', 12]) {
    const card = { ...kept, notes: [{ id: 'today', text: 'Today: $0.25', label: 'Today', value: '$0.25', tokens: broken }], details: [] };
    const html = squeezeHtml(renderFigures(card, 'tokens'));
    assert.ok(html.includes(`<dt>Today</dt><dd>$0.25<span class="plan-usage-flag plan-usage-money-mark" data-figure-unit="tokens" title="${tEn('usage.figure.moneyTitle')}">${tEn('usage.figure.money')}</span></dd>`), JSON.stringify(broken));
  }
});

test('the image tab in Tokens mode: its meter and its figures stay dollars, marked', async () => {
  const { buildOpenAIImagePlanCard } = await import('../../services/plan-usage-openai-image.mjs');
  const state = {
    day: '2026-08-08', capUsd: 5, spentUsd: 4, reservedUsd: 0.1, estimatedUsd: 0.2, unknownPriceUsd: 0,
    monthUsd: 7.8, ratio: 0.82, warning: true, reached: false, allowedToday: false, allowedAt: null,
  };
  const card = buildOpenAIImagePlanCard({ state, configured: true });
  const render = (chartUnit) => squeezeHtml(renderPlanUsageHtml({ version: 2, generatedAt: NOW.toISOString(), providers: [card] }, { now: NOW, activeProvider: 'openai-image', chartUnit }));
  const tokens = render('tokens');
  const marks = (html) => [...html.matchAll(/plan-usage-money-mark" data-figure-unit="tokens"( hidden)?/g)].map((match) => Boolean(match[1]));
  // The meter of today against the cap, this month, the daily cap, in progress and estimated.
  assert.deepEqual(marks(tokens), [false, false, false, false, false]);
  assert.ok(shownText(tokens).includes(`|${tEn('images.card.month')}|USD 7.80|money|${tEn('images.card.cap')}|USD 5.00|money|${tEn('images.card.reserved')}|${tEn('images.card.reservedHint')}|USD 0.10|money|`));
  assert.match(tokens, /data-testid="openai-image-usage-meter"><div class="plan-usage-meter-head"><span class="plan-usage-meter-label">Today(?:<span class="plan-usage-flag[^>]*>[^<]*<\/span>)*<span class="plan-usage-flag plan-usage-money-mark" data-figure-unit="tokens" title="[^"]+">money<\/span><\/span>/);
  assert.ok(tokens.includes(tEn('images.meter.ofCap', { today: 'USD 4.10', cap: '5.00' })));
  assert.doesNotMatch(tokens, /data-figure-unit="cost"/);
  const cost = render('cost');
  assert.deepEqual(marks(cost), [true, true, true, true, true]);
  assert.equal(withoutFigureUnits(cost), withoutFigureUnits(tokens));
});

test('looksLikeMoney reads money in every language the relay writes it, as the relay does', () => {
  // en as before; es and fr USD with the sign after the number; ja CNY as its
  // code form (no-break space), as SWEEP3-SERVER-2's fmtMoneyServer writes them.
  for (const value of ['$1.23', '¥0.0042', 'USD 4.10', 'CNY 3', '$0.02 (estimate incomplete)', '$ 5', '12,50\u00a0US$', '12,50\u00a0$US', '0,50 US$', '12,50 €', '0,50\u00a0$', 'CNY\u00a02.00', 'JPY\u00a0300', 'EUR 4', '€3', 'US$12.50']) {
    assert.equal(looksLikeMoney(value), true, value);
  }
  for (const value of ['', null, undefined, '3', 'no price known', 'in 1.2M · out 340k', '1.2M tokens', '2026-09-01', 'off', '—', '5.00 EUR', 'GPT 4', 'API 2', 'CPU 2', 'UTC 12:00', 'GLM 4.5']) { // i18n-ignore: fixture data
    assert.equal(looksLikeMoney(value), false, String(value));
  }
});

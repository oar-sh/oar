import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

import {
  BOT_FLAG_KEYS,
  BOT_FLAG_ROWS,
  botFlagValues,
  botLocaleOptions,
  botLocaleValue,
  chatLinkAction,
  describeBot,
  describeCodeExpiry,
  describePoll,
  flagRequest,
  localeRequest,
  newBotRequest,
  startCodeFrom,
  telegramStartLink,
  validateBotToken,
} from './bots-settings-view.mjs';

const TOKEN = '123456:TEST-not-a-real-token';
const NOW = Date.parse('2026-12-12T10:00:00.000Z');
const ago = (ms) => new Date(NOW - ms).toISOString();

test('the five flags in the plan\'s order, urgent cards on by default', () => {
  assert.deepEqual(BOT_FLAG_KEYS, ['forwardUrgent', 'forwardAllAsks', 'forwardApprovals', 'forwardErrors', 'skipWhileUiOpen']);
  assert.deepEqual(botFlagValues({}).map((row) => row.checked), [true, false, false, false, false]);
  assert.deepEqual(botFlagValues({ flags: { forwardUrgent: false, forwardErrors: true } }).map((row) => row.checked), [false, false, false, true, false]);
  assert.ok(BOT_FLAG_ROWS.every((row) => row.label && row.help));
});

test('the approval cards row: its label and help, off by default, its PATCH body', () => {
  const row = BOT_FLAG_ROWS.find((entry) => entry.key === 'forwardApprovals');
  assert.equal(row.label, tEn('bots.flag.forwardApprovals'));
  assert.equal(row.help, tEn('bots.flag.forwardApprovalsHelp'));
  assert.equal(botFlagValues({ flags: { forwardApprovals: true } }).find((entry) => entry.key === 'forwardApprovals').checked, true);
  assert.deepEqual(flagRequest('forwardApprovals', true), { flags: { forwardApprovals: true } });
  assert.deepEqual(flagRequest('forwardApprovals', false), { flags: { forwardApprovals: false } });
});

test('flagRequest: one known flag as a boolean, nothing for an unknown key', () => {
  assert.deepEqual(flagRequest('forwardAllAsks', true), { flags: { forwardAllAsks: true } });
  assert.deepEqual(flagRequest('skipWhileUiOpen', 'yes'), { flags: { skipWhileUiOpen: false } });
  assert.equal(flagRequest('sendEverything', true), null);
});

test('a new bot: the token\'s form is checked, and no error carries the token', () => {
  assert.deepEqual(newBotRequest({ name: ' Phone ', token: ` ${TOKEN} ` }), { body: { name: 'Phone', token: TOKEN } });
  // The token is the only field needed: no name, and the relay takes Telegram's.
  assert.deepEqual(newBotRequest({ token: TOKEN }), { body: { token: TOKEN } });
  assert.deepEqual(newBotRequest({ name: '   ', token: TOKEN }), { body: { token: TOKEN } });
  for (const bad of ['', '   ', 'abc', '123456:short', `${TOKEN}/x`, 'x123:TEST-not-a-real-token']) {
    const { error, body } = newBotRequest({ token: bad });
    assert.equal(body, undefined, bad);
    assert.ok(error, bad);
    assert.equal(error.includes('TEST-not'), false);
  }
  assert.match(newBotRequest({ name: 'x'.repeat(61), token: TOKEN }).error, /longer/);
  assert.equal(validateBotToken(TOKEN), '');
});

test('the poll: running, retrying, stopped with why and since when, and when Restart shows', () => {
  const bot = { hasToken: true, mode: 'polling' };
  const running = describePoll({ ...bot, poll: { state: 'polling', since: ago(5 * 60_000) } }, NOW);
  assert.deepEqual({ kind: running.kind, canRestart: running.canRestart }, { kind: 'running', canRestart: false });
  assert.equal(running.text, `${tEn('bots.poll.running')} ${tEn('bots.poll.since', { ago: tEn('bots.ago.minutes', { count: 5 }) })}`);

  const retrying = describePoll({ ...bot, poll: { state: 'backoff', error: 'network', since: ago(10_000) } }, NOW);
  assert.equal(retrying.kind, 'retrying');
  assert.match(retrying.text, /network.*just now/);

  const conflict = describePoll({ ...bot, poll: { state: 'conflict', error: 'conflict', since: ago(2 * 3600_000) } }, NOW);
  assert.deepEqual({ kind: conflict.kind, error: conflict.error, canRestart: conflict.canRestart }, { kind: 'stopped', error: 'conflict', canRestart: true });
  assert.equal(conflict.text, `${tEn('bots.poll.conflict')} ${tEn('bots.poll.since', { ago: tEn('bots.ago.hours', { count: 2 }) })}`);

  const refused = describePoll({ ...bot, poll: { state: 'unauthorized', error: 'unauthorized', since: ago(60_000) } }, NOW);
  assert.equal(refused.error, 'unauthorized');
  assert.ok(refused.text.startsWith(tEn('bots.poll.unauthorized')));
  assert.equal(refused.since, ago(60_000));

  assert.equal(describePoll({ ...bot, hasToken: false, poll: { state: 'stopped', error: 'no_token' } }, NOW).canRestart, false);
  assert.equal(describePoll({ ...bot, mode: 'webhook', poll: { state: 'stopped', error: 'webhook_mode' } }, NOW).canRestart, false);
  assert.deepEqual(
    { kind: describePoll({ ...bot }, NOW).kind, canRestart: describePoll({ ...bot }, NOW).canRestart },
    { kind: 'idle', canRestart: true },
  );
});

test('a linked bot offers "unlink first", never a code; an unlinked one a code', () => {
  assert.deepEqual(
    { canCode: chatLinkAction({ chatLinked: true, hasToken: true }).canCode, canUnlink: chatLinkAction({ chatLinked: true, hasToken: true }).canUnlink },
    { canCode: false, canUnlink: true },
  );
  assert.equal(chatLinkAction({ chatLinked: true, hasToken: true }).text, tEn('bots.chat.linked'));
  assert.equal(chatLinkAction({ chatLinked: false, hasToken: true }).canCode, true);
  assert.equal(chatLinkAction({ chatLinked: false, hasToken: false }).canCode, false);
});

test('the start link: t.me/<bot>?start=CODE, nothing for odd usernames or codes', () => {
  assert.equal(telegramStartLink('home_test_bot', 'ABCD2345'), 'https://t.me/home_test_bot?start=ABCD2345');
  assert.equal(telegramStartLink('@home_test_bot', 'ABCD2345'), 'https://t.me/home_test_bot?start=ABCD2345');
  assert.equal(telegramStartLink('', 'ABCD2345'), '');
  assert.equal(telegramStartLink('evil.example/x', 'ABCD2345'), '');
  assert.equal(telegramStartLink('home_test_bot', 'AB&x=1'), '');
  assert.deepEqual(startCodeFrom({ code: 'ABCD2345', expiresAt: 'x', username: 'home_test_bot' }, {}), { code: 'ABCD2345', link: 'https://t.me/home_test_bot?start=ABCD2345', expiresAt: 'x' });
  assert.equal(startCodeFrom({}, {}), null);
});

test('the code\'s expiry line, and none once expired', () => {
  assert.equal(describeCodeExpiry(new Date(NOW + 9 * 60_000).toISOString(), NOW), tEn('bots.code.expiryMinutes', { minutes: 9 }));
  assert.equal(describeCodeExpiry(new Date(NOW + 30_000).toISOString(), NOW), tEn('bots.code.expirySeconds', { seconds: 30 }));
  assert.equal(describeCodeExpiry(new Date(NOW).toISOString(), NOW), '');
  assert.equal(describeCodeExpiry('nonsense', NOW), '');
});

test('a bot\'s title', () => {
  assert.equal(describeBot({ name: 'Home', username: 'home_test_bot' }), 'Home · @home_test_bot');
  assert.equal(describeBot({ name: '', username: '' }), tEn('bots.bot.unnamed'));
});

test('language: the last active device first, then each app language; only those are sent', () => {
  assert.deepEqual(botLocaleOptions().map((option) => option.value), ['', 'en', 'de', 'es', 'fr', 'ja', 'zh-CN', 'zh-TW']);
  assert.equal(botLocaleOptions()[0].label, tEn('bots.locale.lastDevice'));
  assert.equal(botLocaleOptions()[2].label, 'Deutsch');
  assert.equal(botLocaleValue({}), '');
  assert.equal(botLocaleValue({ locale: 'zh-TW' }), 'zh-TW');
  assert.equal(botLocaleValue({ locale: 'xx' }), '');
  assert.deepEqual(localeRequest(''), { locale: '' });
  assert.deepEqual(localeRequest('fr'), { locale: 'fr' });
  assert.equal(localeRequest('zh-tw'), null);
  assert.equal(localeRequest('xx'), null);
});

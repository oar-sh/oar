import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createServerI18n, tServer } from '../i18n.mjs';
import { TRANSLATED_LOCALES } from '../public/app/i18n-core.mjs';
import { englishCatalog, tEn } from '../public/app/i18n-test-helper.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { createBotSessionLinkRepository } from '../repositories/bot-session-link-repository.mjs';
import { alreadySettledText, createBotInbound } from './telegram-bot-inbound.mjs';
import { renderNotifyText } from './telegram-bot-notify.mjs';
import { approvalKeyboard, approvalTitle, choiceButtonText, closedCardLine, renderApprovalNotice, renderNotice } from './telegram-bot-outbound.mjs';
import { BOT_FLAG_DEFAULTS, createTelegramBotService } from './telegram-bot-service.mjs';

// The bot's Language (Settings → Bots) and its texts per locale. No network:
// the fetch is a fake that is never meant to be called, and no message goes
// to Telegram (the inbound test's api is a recorder).

function setup({ uiLocaleLast = () => '' } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  const repository = createBotRepository(db);
  const service = createTelegramBotService({
    repository,
    links: createBotSessionLinkRepository(db),
    secrets: { botToken: () => '', setBotToken() {}, deleteBotToken() {}, botTokenIds: () => [] },
    fetchImpl: async () => { throw new Error('no network in this test'); },
    logger: { log() {}, warn() {} },
    uiLocaleLast,
  });
  repository.insert({ id: 'bot_a', name: 'Home', username: 'home_test_bot' });
  return { db, repository, service };
}

test('the Language setting is kept beside the flags, and empty follows the last active device', () => {
  let last = '';
  const { repository, service } = setup({ uiLocaleLast: () => last });
  assert.equal(service.get('bot_a').locale, '');
  assert.equal(service.localeOf(repository.get('bot_a')), 'en');
  last = 'fr';
  assert.equal(service.localeOf(repository.get('bot_a')), 'fr');

  const view = service.update('bot_a', { locale: 'zh-TW' });
  assert.equal(view.locale, 'zh-TW');
  assert.deepEqual(view.flags, { ...BOT_FLAG_DEFAULTS });
  assert.equal(repository.get('bot_a').locale, 'zh-TW');
  assert.equal(service.localeOf(repository.get('bot_a')), 'zh-TW', 'the bot\'s own setting wins');

  // A flag change keeps the Language; a Language change keeps the flags.
  service.update('bot_a', { flags: { forwardErrors: true } });
  assert.equal(service.get('bot_a').locale, 'zh-TW');
  assert.equal(service.update('bot_a', { locale: 'de' }).flags.forwardErrors, true);

  // Case is read as the supported locale; '' clears it.
  assert.equal(service.update('bot_a', { locale: 'zh-cn' }).locale, 'zh-CN');
  assert.equal(service.update('bot_a', { locale: '' }).locale, '');
  assert.equal(service.localeOf(repository.get('bot_a')), 'fr');
  service.stop();
});

test('a Language that is not supported is refused and changes nothing', () => {
  const { service } = setup();
  service.update('bot_a', { locale: 'ja' });
  for (const locale of ['xx', 'en-XA', 42, null, { locale: 'de' }]) {
    assert.throws(() => service.update('bot_a', { locale }), { code: 'BOT_LOCALE_INVALID' }, String(locale));
  }
  assert.equal(service.get('bot_a').locale, 'ja');
  service.stop();
});

test('an approval card in each locale: OAR\'s chrome from the catalog, the agent\'s text and the answers as written', () => {
  const summary = 'wants to create a project named Parser rewrite';
  for (const locale of ['en', ...TRANSLATED_LOCALES]) {
    const title = approvalTitle('agent_right', locale);
    assert.equal(title, tServer(locale, 'serverCommon.approval.agentRight', tEn('serverCommon.approval.agentRight')), locale);
    const text = renderApprovalNotice({ title, summary, session: 'Chat about parsers', relay: 'example', locale });
    assert.ok(text.includes(summary), `${locale}: the summary as written`);
    assert.ok(text.includes(tServer(locale, 'telegram.notice.sessionLine', tEn('telegram.notice.sessionLine'), { title: 'Chat about parsers' })), locale);
    assert.ok(text.endsWith(tServer(locale, 'telegram.notice.openInOar', tEn('telegram.notice.openInOar'))), locale);

    // OAR's choices: the button's text in the locale, the callback by number.
    const allowOnce = tEn('telegram.choice.allowOnce');
    const keyboard = approvalKeyboard('rq_1', [allowOnce, 'Blue'], { locale });
    assert.deepEqual(keyboard.inline_keyboard.map(([button]) => button.callback_data), ['q:rq_1:0', 'q:rq_1:1']);
    assert.equal(keyboard.inline_keyboard[0][0].text, tServer(locale, 'telegram.choice.allowOnce', allowOnce), locale);
    assert.equal(keyboard.inline_keyboard[1][0].text, 'Blue', `${locale}: an agent's choice as written`);
    // A pipeline gate's options are its author's.
    const gate = approvalKeyboard('rq_1', [allowOnce], { locale, ownChoices: false });
    assert.equal(gate.inline_keyboard[0][0].text, allowOnce, locale);
    const sendBack = tEn('telegram.choice.sendBack', { segment: 'draft' });
    assert.equal(choiceButtonText(sendBack, locale), tServer(locale, 'telegram.choice.sendBack', englishCatalog()['telegram.choice.sendBack'], { segment: 'draft' }), locale);

    // The closed line shows the answer as given.
    const line = closedCardLine({ status: 'answered', kind: 'card', answer: allowOnce, via: 'telegram', approval: true, locale });
    assert.ok(line.endsWith(tServer(locale, 'common.sep.label', tEn('common.sep.label'), { label: '', value: allowOnce })), locale);
    if (locale === 'ja') assert.ok(line.endsWith(`：${allowOnce}`), 'ja: the label separator is the locale\'s (common.sep.label)');

    // An agent's question: its text untouched under the locale's heading.
    const ask = renderNotice('ask', { title: 'Parsers', text: 'Which colour?', urgent: true, locale });
    assert.ok(ask.endsWith('\n\nWhich colour?\n\n' + tServer(locale, 'telegram.notice.answerInOar', tEn('telegram.notice.answerInOar'))), locale);
    assert.ok(renderNotifyText({ title: 'Parsers', text: 'Done.', locale }).endsWith('\n\nDone.'), locale);
    assert.ok(alreadySettledText('Ship it', locale).includes('Ship it'), locale);
  }
});

test('the bot answers in its Language: /help in the bot\'s locale, the English constants unchanged', async () => {
  for (const locale of ['en', ...TRANSLATED_LOCALES]) {
    const db = new Database(':memory:');
    applySchema(db);
    const sent = [];
    const api = { sendText: async (message) => { sent.push(message); } };
    const inbound = createBotInbound({ db, logger: { warn() {} }, localeOf: () => locale });
    const bot = { id: 'bot_a', name: 'Home', chatId: '100' };
    await inbound.handleUpdate({ bot, api, update: { update_id: 1, message: { message_id: 5, chat: { id: 100, type: 'private' }, text: '/help' } } });
    assert.equal(sent.length, 1, locale);
    const first = sent[0].text.split('\n')[0];
    assert.equal(first, tServer(locale, 'telegram.help.write', tEn('telegram.help.write')), locale);
    db.close();
  }
});

test('/use finds an untitled session by the name /sessions shows, in the bot\'s locale', async () => {
  for (const locale of ['en', 'de']) {
    const db = new Database(':memory:');
    applySchema(db);
    const at = '2026-12-01T10:00:00.000Z';
    createBotRepository(db).insert({ id: 'bot_a', name: 'Home', username: 'home_test_bot' });
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-named', 'Night build', ?, ?), ('conv-untitled', '', ?, ?)`).run(at, at, at, at);
    db.prepare(`INSERT INTO bot_session_links (bot_id, conversation_id, is_default, created_at) VALUES ('bot_a', 'conv-named', 1, ?), ('bot_a', 'conv-untitled', 0, ?)`).run(at, at);
    const sent = [];
    const api = { sendText: async (message) => { sent.push(message); } };
    const inbound = createBotInbound({ db, logger: { warn() {} }, localeOf: () => locale });
    const bot = { id: 'bot_a', name: 'Home', chatId: '100' };
    let updateId = 0;
    const send = (text) => inbound.handleUpdate({ bot, api, update: { update_id: (updateId += 1), message: { message_id: updateId, chat: { id: 100, type: 'private' }, text } } });
    const untitled = tServer(locale, 'telegram.inbound.untitled', tEn('telegram.inbound.untitled'));
    await send('/sessions');
    assert.ok(sent[0].text.includes(`2. ${untitled}`), locale);
    await send(`/use ${untitled.toLowerCase()}`);
    assert.equal(sent[1].text, tServer(locale, 'telegram.use.defaultIs', tEn('telegram.use.defaultIs', { title: '{title}' }), { title: untitled }), locale);
    assert.equal(inbound.links.defaultOf('bot_a').id, 'conv-untitled', locale);
    db.close();
  }
});

test('a Telegram refusal resolves its errors.* key: a paired relay\'s code in the bot\'s locale', () => {
  // A fixture translation, never a real one; the error as the loopback throws it.
  const i18n = createServerI18n(new Map([['de', { 'errors.conversationModelRequired': 'fixture-de' }]]));
  const english = tEn('errors.conversationModelRequired');
  const refused = Object.assign(new Error(`relay: 400 (${english})`), { status: 400, remoteError: english, remoteBody: { code: 'CONVERSATION_MODEL_REQUIRED' } });
  assert.equal(i18n.tError('de', refused), 'fixture-de');
  assert.equal(i18n.tError('fr', refused), english, 'no translation: the relay\'s English');
  assert.equal(i18n.tError('de', { ...refused, remoteBody: { code: 'SOMETHING_ELSE' } }), english, 'another code: its own text');
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REMOTE_RELAY_NOTIFY_ENV,
  REMOTE_RELAY_NOTIFY_SENTENCE,
  REMOTE_RELAY_NOTIFY_TEXT_MAX,
  remoteRelayNotifyOffered,
  validateRemoteRelayNotify,
} from './remote-relay-notify.mjs';
import { REMOTE_RELAY_TOOL_DESCRIPTION, REMOTE_RELAY_TOOL_INPUT_SCHEMA, validateRemoteRelayToolInput } from './remote-relay-contract.mjs';
import { cloneRemoteRelayToolInputSchema, remoteRelayToolDescription } from './remote-relay-tool-core.mjs';

const TELEGRAM_TEXT = /telegram|notify|forward_reply/i;

test('without a bot the tool and the prompts carry no Telegram text', () => {
  assert.equal(remoteRelayNotifyOffered({}), false);
  assert.equal(remoteRelayNotifyOffered({ [REMOTE_RELAY_NOTIFY_ENV]: '0' }), false);
  // The defaults read process.env: without OAR_TELEGRAM_NOTIFY they are the
  // relay without a bot, also when the shell running the tests has one set.
  const saved = process.env[REMOTE_RELAY_NOTIFY_ENV];
  delete process.env[REMOTE_RELAY_NOTIFY_ENV];
  try {
    assert.equal(remoteRelayNotifyOffered(), false);
    for (const description of [REMOTE_RELAY_TOOL_DESCRIPTION, remoteRelayToolDescription(), remoteRelayToolDescription({ notify: false })]) {
      assert.doesNotMatch(description, TELEGRAM_TEXT);
    }
    for (const schema of [REMOTE_RELAY_TOOL_INPUT_SCHEMA, cloneRemoteRelayToolInputSchema(), cloneRemoteRelayToolInputSchema({ notify: false })]) {
      assert.doesNotMatch(JSON.stringify(schema), TELEGRAM_TEXT);
    }
  } finally {
    if (saved !== undefined) process.env[REMOTE_RELAY_NOTIFY_ENV] = saved;
  }
  // The prompts: server/services/remote-relay-inbound.test.mjs (formatRemoteRelayViaHint).
});

test('with a bot: one sentence, the action and forward_reply; no usage advice', () => {
  assert.equal(remoteRelayNotifyOffered({ [REMOTE_RELAY_NOTIFY_ENV]: '1' }), true);
  const description = remoteRelayToolDescription({ notify: true });
  assert.equal(description, `${REMOTE_RELAY_TOOL_DESCRIPTION} ${REMOTE_RELAY_NOTIFY_SENTENCE}`);
  assert.equal(REMOTE_RELAY_NOTIFY_SENTENCE.split('. ').length, 1, 'one sentence');
  assert.doesNotMatch(REMOTE_RELAY_NOTIFY_SENTENCE, /urgent things|only when|important|daily/i);
  const schema = cloneRemoteRelayToolInputSchema({ notify: true });
  assert.ok(schema.properties.action.enum.includes('notify'));
  assert.equal(schema.properties.forward_reply.type, 'boolean');
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.action.enum.includes('notify'), false, 'the contract schema itself is not changed');
});

test('validate: text trimmed, forward_reply alone, urgency, the limits; relay "this" only, no session', () => {
  assert.deepEqual(validateRemoteRelayNotify({ text: '  hi  ' }), { ok: true, action: 'notify', args: { relay: 'this', urgency: 'normal', text: 'hi' } });
  assert.deepEqual(validateRemoteRelayNotify({ forward_reply: true }), { ok: true, action: 'notify', args: { relay: 'this', urgency: 'normal', forward_reply: true } });
  assert.deepEqual(validateRemoteRelayNotify({ text: 'x', urgency: 'now', forward_reply: 'true', relay: 'this' }).args, { relay: 'this', urgency: 'now', text: 'x', forward_reply: true });
  assert.equal(validateRemoteRelayNotify({ text: 'x'.repeat(REMOTE_RELAY_NOTIFY_TEXT_MAX) }).ok, true);
  for (const input of [{}, { text: '   ' }, { text: 'x'.repeat(REMOTE_RELAY_NOTIFY_TEXT_MAX + 1) }, { text: 'x', urgency: 'loud' }, { text: 'x', relay: 'other' }, { text: 'x', session: 'conv-2' }, { forward_reply: false }]) {
    assert.equal(validateRemoteRelayNotify(input).ok, false, JSON.stringify(input).slice(0, 80));
  }
  // The contract takes it the same way, a refusal as invalid input.
  assert.equal(validateRemoteRelayToolInput({ action: 'notify', text: 'hi' }).ok, true);
  assert.equal(validateRemoteRelayToolInput({ action: 'notify' }).code, 'REMOTE_RELAY_INVALID_INPUT');
});

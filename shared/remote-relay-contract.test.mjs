import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REMOTE_RELAY_ACTIONS,
  REMOTE_RELAY_ACTION_ARGUMENTS,
  REMOTE_RELAY_ACTION_PERMISSION,
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_NO_GROUP,
  REMOTE_RELAY_NO_PROJECT,
  REMOTE_RELAY_PROVIDERS,
  REMOTE_RELAY_SEND_PROVIDERS,
  REMOTE_RELAY_SESSION_SETTINGS,
  REMOTE_RELAY_SCHEDULE_ACTIONS,
  REMOTE_RELAY_SETTING_KEYS,
  REMOTE_RELAY_TOOL_DESCRIPTION,
  REMOTE_RELAY_TOOL_INPUT_SCHEMA,
  REMOTE_RELAY_TOOL_NAME,
  REMOTE_RELAY_LEGACY_TOOL_NAME,
  REMOTE_RELAY_APPROVAL_SOURCE,
  AGENT_SESSIONS_SOCKET_EVENT,
  checkRemoteRelayUrlPolicy,
  formatRemotePromptHeader,
  formatSessionGroupList,
  resolveSessionGroupReference,
  isRemoteRelayApprovalQuestion,
  isRemoteRelayWriteAction,
  normalizeRemoteRelayLink,
  normalizeRemoteRelayAgentPromptsBeforeAsking,
  normalizeRemoteRelayMaxWaitSeconds,
  normalizeRemoteRelayOrigin,
  normalizeRemoteRelayPermission,
  normalizeRemoteRelayRepo,
  remoteConversationUrl,
  remoteRelayActionPermission,
  remoteRelayProviderDescription,
  remoteRelayPermissionAllows,
  stripRemotePromptHeader,
  summarizeRemoteRelayCall,
  validateRemoteRelayToolInput,
  withRemotePromptHeader,
} from './remote-relay-contract.mjs';
import { RELAY_EVENT_LIMITS } from './relay-events.mjs';
import {
  BROWSER_ERROR_CODES,
  BROWSER_OP_NAMES,
  BROWSER_OP_TIMEOUT_DEFAULT_MS,
  BROWSER_OP_TIMEOUT_MAX_MS,
  BROWSER_OP_TIMEOUT_MIN_MS,
} from './browser-link-protocol.mjs';

test('the tool is named relay_tool and its schema lists every action', () => {
  assert.equal(REMOTE_RELAY_TOOL_NAME, 'relay_tool');
  assert.equal(REMOTE_RELAY_LEGACY_TOOL_NAME, 'remote_relay');
  assert.ok(!REMOTE_RELAY_TOOL_DESCRIPTION.includes(REMOTE_RELAY_LEGACY_TOOL_NAME), 'the description names only the new tool');
  assert.deepEqual(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.action.enum, [...REMOTE_RELAY_ACTIONS]);
  assert.deepEqual(REMOTE_RELAY_TOOL_INPUT_SCHEMA.required, ['action']);
  for (const action of REMOTE_RELAY_ACTIONS) {
    assert.ok(Object.prototype.hasOwnProperty.call(REMOTE_RELAY_ACTION_PERMISSION, action), action);
  }
});

test('list_relays needs nothing else', () => {
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'list_relays' }), { ok: true, action: 'list_relays', args: {} });
});

test('an unknown action or a missing relay is refused with the invalid-input code', () => {
  const unknown = validateRemoteRelayToolInput({ action: 'explode' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, REMOTE_RELAY_ERROR_CODES.invalidInput);
  const noRelay = validateRemoteRelayToolInput({ action: 'list_sessions' });
  assert.equal(noRelay.ok, false);
  assert.match(noRelay.error, /needs relay/);
});

test('session actions need a session', () => {
  for (const action of ['read_session', 'wait', 'send', 'stop', 'archive']) {
    const result = validateRemoteRelayToolInput({ action, relay: 'linux-test', message_id: 'm', text: 'x' });
    assert.equal(result.ok, false, action);
    assert.match(result.error, /needs session/);
  }
});

test('list_sessions fills defaults and clamps the page size', () => {
  const result = validateRemoteRelayToolInput({ action: 'list_sessions', relay: 'linux-test', limit: 500 });
  assert.deepEqual(result, { ok: true, action: 'list_sessions', args: { relay: 'linux-test', scope: 'recent', limit: 100 } });
  const scoped = validateRemoteRelayToolInput({ action: 'list_sessions', relay: 'linux-test', scope: 'ACTIVE', query: ' report ' });
  assert.equal(scoped.args.scope, 'active');
  assert.equal(scoped.args.query, 'report');
  assert.equal(validateRemoteRelayToolInput({ action: 'list_sessions', relay: 'r', scope: 'mine' }).ok, false);
});

test('read_session defaults: last 10, 12000 chars, no activity', () => {
  const result = validateRemoteRelayToolInput({ action: 'read_session', relay: 'r', session: 's' });
  assert.deepEqual(result.args, { relay: 'r', session: 's', last: 10, max_chars: 12000, include_activity: false });
  const more = validateRemoteRelayToolInput({ action: 'read_session', relay: 'r', session: 's', last: 999, max_chars: 10, include_activity: true });
  assert.equal(more.args.last, REMOTE_RELAY_LIMITS.readMax);
  assert.equal(more.args.max_chars, 500);
  assert.equal(more.args.include_activity, true);
});

test('send needs text, waits 120 s by default and never more than the ceiling of an hour', () => {
  assert.equal(validateRemoteRelayToolInput({ action: 'send', relay: 'r', session: 's' }).ok, false);
  const result = validateRemoteRelayToolInput({ action: 'send', relay: 'r', session: 's', text: ' run the tests ' });
  assert.deepEqual(result.args, { relay: 'r', session: 's', text: 'run the tests', wait_seconds: 120, if_busy: 'queue' });
  // An adapter does not know the relay's setting: it clamps to the ceiling only.
  assert.equal(validateRemoteRelayToolInput({ action: 'send', relay: 'r', session: 's', text: 'x', wait_seconds: 5000 }).args.wait_seconds, 3600);
  assert.equal(validateRemoteRelayToolInput({ action: 'send', relay: 'r', session: 's', text: 'x', wait_seconds: 900 }).args.wait_seconds, 900);
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.wait_seconds.maximum, 3600);
  assert.equal(validateRemoteRelayToolInput({ action: 'send', relay: 'r', session: 's', text: 'x', wait_seconds: 0 }).args.wait_seconds, 0);
  assert.equal(validateRemoteRelayToolInput({ action: 'send', relay: 'r', session: 's', text: 'x', wait_seconds: 'soon' }).ok, false);
  assert.equal(validateRemoteRelayToolInput({ action: 'send', relay: 'r', session: 's', text: 'x', if_busy: 'panic' }).ok, false);
});

test('the relay clamps wait_seconds to its own setting and says what was asked for', () => {
  const send = (wait, maxWaitSeconds) => validateRemoteRelayToolInput(
    { action: 'send', relay: 'r', session: 's', text: 'x', wait_seconds: wait },
    { maxWaitSeconds },
  );
  const cut = send(5000, 600);
  assert.equal(cut.args.wait_seconds, 600);
  assert.equal(cut.waitLimitedFrom, 5000);
  const within = send(500, 600);
  assert.equal(within.args.wait_seconds, 500);
  assert.equal('waitLimitedFrom' in within, false);
  assert.equal(send(3600, 3600).args.wait_seconds, 3600);
  assert.equal('waitLimitedFrom' in send(3600, 3600), false);
  assert.equal(send(2400, 1800).args.wait_seconds, 1800);
  // A stored setting outside the range is read as the nearest bound, a broken one as the default.
  assert.equal(send(3000, 99999).args.wait_seconds, 3000);
  assert.equal(send(3000, 5).args.wait_seconds, 120);
  assert.equal(send(3000, 'soon').args.wait_seconds, 600);
  // wait and create_session follow the same limit; other actions carry no wait at all.
  assert.equal(validateRemoteRelayToolInput({ action: 'wait', relay: 'r', session: 's', message_id: 'm', wait_seconds: 900 }, { maxWaitSeconds: 300 }).args.wait_seconds, 300);
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'r', text: 'x', wait_seconds: 900 }, { maxWaitSeconds: 300 }).waitLimitedFrom, 900);
  const read = validateRemoteRelayToolInput({ action: 'read_session', relay: 'r', session: 's', wait_seconds: 900 }, { maxWaitSeconds: 300 });
  assert.equal('wait_seconds' in read.args, false);
  assert.equal('waitLimitedFrom' in read, false);
});

test('the longest-wait setting has a range, a step and a default', () => {
  assert.equal(REMOTE_RELAY_LIMITS.waitMaxSeconds, 600);
  assert.equal(REMOTE_RELAY_LIMITS.waitMaxFloorSeconds, 120);
  assert.equal(REMOTE_RELAY_LIMITS.waitMaxCeilingSeconds, 3600);
  assert.equal(REMOTE_RELAY_LIMITS.waitMaxStepSeconds, 60);
  assert.equal(REMOTE_RELAY_LIMITS.localActiveSessions, 4);
  assert.equal(normalizeRemoteRelayMaxWaitSeconds(undefined), 600);
  assert.equal(normalizeRemoteRelayMaxWaitSeconds(''), 600);
  assert.equal(normalizeRemoteRelayMaxWaitSeconds('1800'), 1800);
  assert.equal(normalizeRemoteRelayMaxWaitSeconds(10), 120);
  assert.equal(normalizeRemoteRelayMaxWaitSeconds(86400), 3600);
  assert.equal(REMOTE_RELAY_SETTING_KEYS.agentSessionsEnabled, 'agent_sessions_enabled');
  assert.equal(REMOTE_RELAY_SETTING_KEYS.maxWaitSeconds, 'remote_relay_max_wait_seconds');
  assert.equal(AGENT_SESSIONS_SOCKET_EVENT, 'agent_sessions_settings_updated');
});

test('the loop guard limit: 0 never asks, else 10–500 in steps of 10; anything else is the default 30', () => {
  assert.equal(REMOTE_RELAY_LIMITS.agentPromptsBeforeAsking, 30);
  assert.deepEqual([REMOTE_RELAY_LIMITS.agentPromptsMin, REMOTE_RELAY_LIMITS.agentPromptsMax, REMOTE_RELAY_LIMITS.agentPromptsStep], [10, 500, 10]);
  assert.equal(REMOTE_RELAY_SETTING_KEYS.agentPromptsBeforeAsking, 'remote_relay_agent_prompts_before_asking');
  assert.equal(REMOTE_RELAY_SETTING_KEYS.loopGuardOff, 'remote_relay_loop_guard_off');
  for (const kept of [0, 10, 30, 120, 500]) assert.equal(normalizeRemoteRelayAgentPromptsBeforeAsking(kept), kept);
  for (const value of [5, 501, 15, -10, 30.5, '120', '0', '', null, undefined, Number.NaN, true]) {
    assert.equal(normalizeRemoteRelayAgentPromptsBeforeAsking(value), 30, String(value));
  }
});

test('create_session takes repo and branch with provider claude-cloud, and with no other', () => {
  assert.ok(REMOTE_RELAY_PROVIDERS.includes('claude-cloud'));
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.provider.description, /claude-cloud/);
  assert.ok(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.repo);
  assert.ok(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.branch);
  const create = (extra) => validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'fix the banner', ...extra });

  const cloud = create({ provider: 'claude-cloud', repo: 'example-org/sample-repo', branch: 'feature/banner' });
  assert.equal(cloud.ok, true);
  assert.equal(cloud.args.repo, 'https://github.com/example-org/sample-repo');
  assert.equal(cloud.args.branch, 'feature/banner');
  assert.equal(create({ provider: 'claude-cloud', repo: 'https://github.com/example-org/sample-repo.git' }).args.repo, 'https://github.com/example-org/sample-repo');
  assert.equal('branch' in create({ provider: 'claude-cloud', repo: 'example-org/sample-repo' }).args, false, 'the branch is optional');

  assert.match(create({ provider: 'claude-cloud' }).error, /needs repo/);
  assert.match(create({ provider: 'claude-cloud', repo: 'not a repository' }).error, /GitHub repository/);
  assert.match(create({ provider: 'claude-cloud', repo: 'https://git.example.test/example-org/sample-repo' }).error, /GitHub repository/);
  assert.match(create({ provider: 'claude-cloud', repo: 'example-org/sample-repo', branch: 'bad..name' }).error, /not a valid branch name/);
  assert.match(create({ provider: 'claude-cloud', repo: 'example-org/sample-repo', cwd: '/home/dev/work' }).error, /cwd does not apply/);
  // With any other provider, and with none named, they are a validation error.
  for (const extra of [{ provider: 'claude' }, { provider: 'github' }, {}]) {
    assert.match(create({ ...extra, repo: 'example-org/sample-repo' }).error, /provider "claude-cloud" only/);
    assert.match(create({ ...extra, branch: 'main' }).error, /provider "claude-cloud" only/);
  }
  assert.equal(create({ ...{ provider: 'claude' }, repo: 'example-org/sample-repo' }).code, REMOTE_RELAY_ERROR_CODES.invalidInput);
  // send has no such fields: they are ignored there.
  assert.equal('repo' in validateRemoteRelayToolInput({ action: 'send', relay: 'r', session: 's', text: 'x', repo: 'example-org/sample-repo' }).args, false);
});

test('a repository is taken as a GitHub URL or as owner/repo', () => {
  assert.equal(normalizeRemoteRelayRepo('example-org/sample-repo'), 'https://github.com/example-org/sample-repo');
  assert.equal(normalizeRemoteRelayRepo('github.com/example-org/sample-repo'), 'https://github.com/example-org/sample-repo');
  assert.equal(normalizeRemoteRelayRepo(['git', 'github.com:example-org/sample-repo.git'].join('@')), 'https://github.com/example-org/sample-repo');
  assert.equal(normalizeRemoteRelayRepo('sample-repo'), '');
  assert.equal(normalizeRemoteRelayRepo('example-org/sample-repo/tree/main'), '');
  assert.equal(normalizeRemoteRelayRepo(''), '');
});

test('the description tells an agent how to orchestrate sessions on its own relay', () => {
  for (const part of [
    /self:true/,
    /"this"/,
    /create_session up to 4 sessions/,
    /approval card once per\s+conversation/,
    /cannot create sessions itself/,
    /relay owner's accounts/,
    /"claude-cloud" with repo/,
    /self-contained prompt/,
    /name the branch/,
    /max set on the relay, default 600/,
  ]) {
    assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, part);
  }
});

test('the local target has its own error codes', () => {
  assert.equal(REMOTE_RELAY_ERROR_CODES.localDisabled, 'REMOTE_RELAY_LOCAL_DISABLED');
  assert.equal(REMOTE_RELAY_ERROR_CODES.nestedSession, 'REMOTE_RELAY_NESTED_SESSION');
  assert.equal(REMOTE_RELAY_ERROR_CODES.sessionLimit, 'REMOTE_RELAY_SESSION_LIMIT');
  assert.equal(REMOTE_RELAY_ERROR_CODES.ownSession, 'REMOTE_RELAY_OWN_SESSION');
});

test('create_session accepts provider, model, cwd, mode and title', () => {
  const result = validateRemoteRelayToolInput({
    action: 'create_session',
    relay: 'r',
    text: 'build the report',
    provider: 'Claude',
    model: 'claude-sonnet-5',
    cwd: '/work/demo',
    mode: 'autopilot',
    title: 'report builder',
  });
  assert.deepEqual(result.args, {
    relay: 'r',
    text: 'build the report',
    wait_seconds: 120,
    model: 'claude-sonnet-5',
    mode: 'autopilot',
    provider: 'claude',
    cwd: '/work/demo',
    title: 'report builder',
  });
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'r', text: 'x', mode: 'yolo' }).ok, false);
});

test('provider is a plain string: the shape without lists, the relay\'s lists when it passes them', () => {
  const property = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.provider;
  assert.equal(property.type, 'string');
  assert.equal(property.enum, undefined, 'a worker outlives relay updates');
  for (const provider of [...REMOTE_RELAY_PROVIDERS, ...REMOTE_RELAY_SEND_PROVIDERS]) assert.ok(property.description.includes(provider), provider);
  assert.match(property.description, /relay_info lists what the target relay offers/);
  assert.equal(property.description, remoteRelayProviderDescription(REMOTE_RELAY_PROVIDERS, REMOTE_RELAY_SEND_PROVIDERS));
  assert.doesNotMatch(remoteRelayProviderDescription(['github', 'claude']), /deepseek/);

  const create = { action: 'create_session', relay: 'r', text: 'x' };
  const send = { action: 'send', relay: 'r', session: 's', text: 'x' };
  // The worker's path: any id-shaped value goes on, the relay judges it.
  for (const provider of ['deepseek', 'claude-api', 'nope', 'Some-Later-Provider']) {
    assert.equal(validateRemoteRelayToolInput({ ...create, provider }).args.provider, provider.toLowerCase());
  }
  assert.equal(validateRemoteRelayToolInput({ ...send, provider: 'openai' }).args.provider, 'openai');
  for (const provider of ['open ai!', 'x'.repeat(33), '-claude']) {
    assert.match(validateRemoteRelayToolInput({ ...create, provider }).error, /provider must be a provider id/);
  }

  // The relay's path.
  const lists = { providers: REMOTE_RELAY_PROVIDERS, sendProviders: REMOTE_RELAY_SEND_PROVIDERS };
  assert.equal(validateRemoteRelayToolInput({ ...create, provider: 'DeepSeek' }, lists).args.provider, 'deepseek');
  const nope = validateRemoteRelayToolInput({ ...create, provider: 'nope' }, lists);
  assert.equal(nope.code, REMOTE_RELAY_ERROR_CODES.invalidInput);
  assert.equal(nope.error, `provider "nope" is not a provider here; this relay offers: ${REMOTE_RELAY_PROVIDERS.join(', ')}`);
  assert.equal(validateRemoteRelayToolInput({ ...send, provider: 'claude-api' }, lists).args.provider, 'claude-api');
  assert.equal(validateRemoteRelayToolInput({ ...send, provider: 'openai' }, lists).error,
    'provider "openai" can\'t be used with send; send takes one of: claude, claude-api (the Claude session\'s subscription or API key)');
});

test('send and create_session take an effort: any short lowercase token, no fixed list', () => {
  const send = { action: 'send', relay: 'r', session: 's', text: 'x' };
  const create = { action: 'create_session', relay: 'r', text: 'x' };
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.effort.type, 'string');
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.effort.enum, undefined, 'efforts differ per provider and model');
  assert.equal(validateRemoteRelayToolInput({ ...send, effort: 'medium' }).args.effort, 'medium');
  assert.equal(validateRemoteRelayToolInput({ ...create, effort: 'medium' }).args.effort, 'medium');
  for (const effort of ['none', 'low', 'high', 'xhigh', 'max', 'ultracode', 'auto', 'level-2', 'x'.repeat(32)]) {
    assert.equal(validateRemoteRelayToolInput({ ...create, effort }).args.effort, effort, effort);
  }
  assert.equal(validateRemoteRelayToolInput({ ...send, effort: ' High ' }).args.effort, 'high', 'trimmed and lowercased');
  for (const effort of ['very high!', 'very high', 'x'.repeat(33), '-high', 'high_er', 'hoch/höher', 7.5]) {
    for (const input of [send, create]) {
      const result = validateRemoteRelayToolInput({ ...input, effort });
      assert.equal(result.ok, false, `${input.action} ${effort}`);
      assert.equal(result.code, REMOTE_RELAY_ERROR_CODES.invalidInput);
      assert.match(result.error, /^effort must be/);
    }
  }
  for (const effort of ['', '  ', null, undefined]) {
    assert.equal('effort' in validateRemoteRelayToolInput({ ...send, effort }).args, false, 'an empty effort is no effort');
  }
});

test('an effort on any other action is ignored and named, not validated', () => {
  const inputs = [
    { action: 'list_relays' },
    { action: 'relay_info', relay: 'r' },
    { action: 'list_sessions', relay: 'r' },
    { action: 'read_session', relay: 'r', session: 's' },
    { action: 'wait', relay: 'r', session: 's', message_id: 'm-1' },
    { action: 'answer_question', relay: 'r', question_id: 'q', answer: 'yes' },
    { action: 'stop', relay: 'r', session: 's' },
    { action: 'archive', relay: 'r', session: 's' },
  ];
  for (const input of inputs) {
    const plain = validateRemoteRelayToolInput(input);
    assert.equal(plain.ok, true, input.action);
    assert.deepEqual(validateRemoteRelayToolInput({ ...input, effort: 'very high!' }), { ...plain, ignored: ['effort'] }, input.action);
  }
});

test('usage needs a relay and read permission only', () => {
  assert.equal(validateRemoteRelayToolInput({ action: 'usage' }).ok, false);
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'usage', relay: 'this' }).args.relay, 'this');
  assert.equal(remoteRelayPermissionAllows('read', 'usage'), true);
  assert.equal(isRemoteRelayWriteAction('usage'), false);
});

test('text longer than the limit is refused', () => {
  const text = 'x'.repeat(REMOTE_RELAY_LIMITS.textMax + 1);
  assert.equal(validateRemoteRelayToolInput({ action: 'send', relay: 'r', session: 's', text }).ok, false);
});

test('wait needs a message id', () => {
  assert.equal(validateRemoteRelayToolInput({ action: 'wait', relay: 'r', session: 's' }).ok, false);
  assert.deepEqual(
    validateRemoteRelayToolInput({ action: 'wait', relay: 'r', session: 's', message_id: 'm-1', wait_seconds: 30 }).args,
    { relay: 'r', session: 's', message_id: 'm-1', wait_seconds: 30 },
  );
});

test('answer_question needs a question id and an answer or choices', () => {
  assert.equal(validateRemoteRelayToolInput({ action: 'answer_question', relay: 'r', answer: 'yes' }).ok, false);
  assert.equal(validateRemoteRelayToolInput({ action: 'answer_question', relay: 'r', question_id: 'q' }).ok, false);
  assert.deepEqual(
    validateRemoteRelayToolInput({ action: 'answer_question', relay: 'r', question_id: 'q', choices: ['A', ' ', 'B'] }).args,
    { relay: 'r', question_id: 'q', choices: ['A', 'B'] },
  );
});

test('permissions rank read < prompt < full, and list_relays needs none', () => {
  assert.equal(remoteRelayPermissionAllows('read', 'list_relays'), true);
  assert.equal(remoteRelayPermissionAllows('read', 'read_session'), true);
  assert.equal(remoteRelayPermissionAllows('read', 'send'), false);
  assert.equal(remoteRelayPermissionAllows('prompt', 'send'), true);
  assert.equal(remoteRelayPermissionAllows('prompt', 'create_session'), false);
  assert.equal(remoteRelayPermissionAllows('prompt', 'answer_question'), false);
  assert.equal(remoteRelayPermissionAllows('full', 'archive'), true);
  assert.equal(remoteRelayPermissionAllows('full', 'explode'), false);
  assert.equal(normalizeRemoteRelayPermission('weird'), 'full', 'unknown values fall back to the default');
});

test('write actions are the ones that change the remote', () => {
  assert.equal(isRemoteRelayWriteAction('send'), true);
  assert.equal(isRemoteRelayWriteAction('stop'), true);
  assert.equal(isRemoteRelayWriteAction('wait'), false);
  assert.equal(isRemoteRelayWriteAction('read_session'), false);
});

test('an approval card is recognised by its context source, formatted or stored', () => {
  assert.equal(REMOTE_RELAY_APPROVAL_SOURCE, 'remote_relay');
  // Stored, and sent between relays: the source did not follow the tool's
  // rename, so a card stored (or sent by a relay) before it still counts.
  assert.equal(REMOTE_RELAY_APPROVAL_SOURCE, REMOTE_RELAY_LEGACY_TOOL_NAME);
  assert.notEqual(REMOTE_RELAY_APPROVAL_SOURCE, REMOTE_RELAY_TOOL_NAME);
  assert.equal(isRemoteRelayApprovalQuestion({ id: 'question-1', context: { source: 'remote_relay', header: 'Remote relay' } }), true);
  assert.equal(isRemoteRelayApprovalQuestion({ request: null, context: { source: ' remote_relay ' }, allowFreeform: false }), true);
  assert.equal(isRemoteRelayApprovalQuestion({ id: 'question-2', context: { source: 'ask_user' } }), false);
  assert.equal(isRemoteRelayApprovalQuestion({ id: 'question-3', context: null }), false);
  assert.equal(isRemoteRelayApprovalQuestion({ id: 'question-4', context: 'remote_relay' }), false);
  assert.equal(isRemoteRelayApprovalQuestion(null), false);
});

test('an origin is sanitised: capped strings, no newlines, hops bounded', () => {
  assert.equal(normalizeRemoteRelayOrigin(null), null);
  assert.equal(normalizeRemoteRelayOrigin({ model: 'x' }), null, 'needs a relay id or name');
  const origin = normalizeRemoteRelayOrigin({
    relayId: 'r-1',
    relayName: 'win-test\nsecond line',
    relayUrl: 'javascript:alert(1)',
    conversationTitle: 't'.repeat(500),
    hops: 99,
    extra: 'dropped',
  });
  assert.equal(origin.kind, 'agent');
  assert.equal(origin.relayName, 'win-test second line');
  assert.equal(origin.relayUrl, '', 'only http(s) links survive');
  assert.equal(origin.conversationTitle.length, 200);
  assert.equal(origin.hops, 10);
  assert.equal('extra' in origin, false);
  assert.equal(normalizeRemoteRelayOrigin({ relayId: 'r', hops: -1 }).hops, 1);
});

test('an origin keeps local: true and nothing else that is truthy there', () => {
  const local = normalizeRemoteRelayOrigin({ relayId: 'r-1', relayName: 'win-test', conversationId: 'c-1', conversationTitle: 'report builder', hops: 0, local: true });
  assert.equal(local.local, true);
  assert.equal(local.hops, 0);
  assert.equal(local.conversationId, 'c-1');
  assert.equal(local.conversationTitle, 'report builder');
  for (const value of ['true', 1, 'yes', {}]) {
    assert.equal('local' in normalizeRemoteRelayOrigin({ relayName: 'win-test', local: value }), false);
  }
  assert.equal('local' in normalizeRemoteRelayOrigin({ relayName: 'win-test' }), false);
});

test('the prompt header names the relay, the session and the model, and strips cleanly', () => {
  const origin = { relayName: 'win-test', conversationTitle: 'report builder', model: 'claude-sonnet-5' };
  assert.equal(
    formatRemotePromptHeader(origin),
    '[Remote prompt from an agent on relay "win-test" · session "report builder" · claude-sonnet-5 · acting for the user]',
  );
  const text = withRemotePromptHeader('run the tests', origin);
  assert.equal(stripRemotePromptHeader(text), 'run the tests');
  assert.equal(stripRemotePromptHeader('[Remote prompt] is not a header'), '[Remote prompt] is not a header');
  assert.equal(
    formatRemotePromptHeader({ relayName: 'a"b]c' }),
    '[Remote prompt from an agent on relay "a b c" · acting for the user]',
    'quotes and brackets cannot break the line',
  );
});

test('https is always allowed; plain http only on loopback and private ranges', () => {
  assert.deepEqual(checkRemoteRelayUrlPolicy('https://relay-b.example.test'), { ok: true });
  assert.equal(checkRemoteRelayUrlPolicy('http://127.0.0.1:13352').ok, true);
  assert.ok(checkRemoteRelayUrlPolicy('http://localhost:3333').warning);
  for (const host of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.20', '100.100.1.1']) {
    const result = checkRemoteRelayUrlPolicy(`http://${host}:3333`);
    assert.equal(result.ok, true, host);
    assert.match(result.warning, /unencrypted/);
  }
  for (const host of ['172.32.0.1', '8.8.8.8', 'relay-b.example.test']) {
    assert.equal(checkRemoteRelayUrlPolicy(`http://${host}`).ok, false, host);
  }
  assert.equal(checkRemoteRelayUrlPolicy('ftp://relay-b.example.test').ok, false);
  assert.equal(checkRemoteRelayUrlPolicy('not a url').ok, false);
  // A user name or password in the address would be shown wherever the URL is.
  for (const url of ['https://user:pass@relay-b.example.test', 'https://user@relay-b.example.test', 'http://:pass@127.0.0.1:3333']) {
    const result = checkRemoteRelayUrlPolicy(url);
    assert.equal(result.ok, false, url);
    assert.match(result.error, /No user name or password/);
  }
});

test('a pasted web-client link becomes a base URL and the token it carried', () => {
  assert.deepEqual(normalizeRemoteRelayLink('relay-b.example.test'), {
    ok: true, baseUrl: 'https://relay-b.example.test', host: 'relay-b.example.test', token: null,
  });
  const withToken = normalizeRemoteRelayLink('https://relay-b.example.test/?token=abc123#settings');
  assert.equal(withToken.baseUrl, 'https://relay-b.example.test');
  assert.equal(withToken.token, 'abc123');
  assert.equal(normalizeRemoteRelayLink('https://relay-b.example.test/oar/?push_conv=c-1').baseUrl, 'https://relay-b.example.test/oar');
  assert.equal(normalizeRemoteRelayLink('https://relay-b.example.test/oar/index.html').baseUrl, 'https://relay-b.example.test/oar');
  assert.equal(normalizeRemoteRelayLink('https://relay-b.example.test/oar').baseUrl, 'https://relay-b.example.test/oar');
  const loopback = normalizeRemoteRelayLink('http://127.0.0.1:13352/');
  assert.equal(loopback.baseUrl, 'http://127.0.0.1:13352');
  assert.ok(loopback.warning);
  assert.equal(normalizeRemoteRelayLink('').ok, false);
  assert.equal(normalizeRemoteRelayLink('http://relay-b.example.test').ok, false);
});

test('a conversation link opens that conversation on the relay', () => {
  assert.equal(remoteConversationUrl('https://relay-b.example.test/', 'c 1'), 'https://relay-b.example.test/?conv=c%201');
  assert.equal(remoteConversationUrl('https://relay-b.example.test', ''), 'https://relay-b.example.test/');
  assert.equal(remoteConversationUrl('', 'c'), '');
});

test('the activity summary names the action, relay, session and prompt', () => {
  assert.equal(summarizeRemoteRelayCall({ action: 'list_relays' }), 'list_relays');
  assert.equal(
    summarizeRemoteRelayCall({ action: 'send', relay: 'linux-test', session: '0123456789abcdef', text: 'run the whole suite please' }),
    'send → linux-test session 01234567: “run the whole suite please”',
  );
  assert.match(summarizeRemoteRelayCall({ action: 'create_session', relay: 'r', text: 'x'.repeat(100) }), /…”$/);
});

test('event actions default to this relay and validate their arguments', () => {
  const validate = validateRemoteRelayToolInput;
  const summarize = summarizeRemoteRelayCall;
  assert.deepEqual(validate({ action: 'subscribe', sessions: ['conv-a', 'conv-a', 'conv-b'], events: ['turn_end', 'TASK_STARTED'], once: true, match: 'tests? pass', stalled_minutes: 0, heartbeat_minutes: 99999 }), {
    ok: true,
    action: 'subscribe',
    args: { relay: 'this', sessions: ['conv-a', 'conv-b'], events: ['turn_end', 'task_started'], once: true, match: 'tests? pass', stalled_minutes: 1, heartbeat_minutes: 1440 },
  });
  assert.equal(validate({ action: 'subscribe', sessions: 'all' }).args.scope, 'all');
  assert.equal(validate({ action: 'subscribe', session: 'conv-a' }).args.sessions[0], 'conv-a');
  assert.match(validate({ action: 'subscribe' }).error, /needs sessions/);
  // relay_restarted alone watches no session; with anything else, sessions are needed.
  assert.deepEqual(validate({ action: 'subscribe', events: ['relay_restarted'], once: true }), {
    ok: true,
    action: 'subscribe',
    args: { relay: 'this', events: ['relay_restarted'], once: true },
  });
  assert.match(validate({ action: 'subscribe', events: ['relay_restarted', 'turn_end'] }).error, /needs sessions .* unless events names only relay_restarted/);
  assert.deepEqual(validate({ action: 'subscribe', sessions: ['conv-a'], events: ['relay_restarted'] }).args.sessions, ['conv-a']);
  // project_changed watches one project, alone and without sessions.
  assert.deepEqual(validate({ action: 'subscribe', events: ['project_changed'], project: ' walnut ' }), {
    ok: true,
    action: 'subscribe',
    args: { relay: 'this', events: ['project_changed'], project: 'walnut' },
  });
  assert.match(validate({ action: 'subscribe', events: ['project_changed'] }).error, /project_changed needs project/);
  assert.match(validate({ action: 'subscribe', sessions: ['conv-a'], project: 'walnut' }).error, /project goes with events \["project_changed"\] only/);
  assert.match(validate({ action: 'subscribe', events: ['project_changed', 'turn_end'], project: 'walnut' }).error, /only; subscribe to other events separately/);
  assert.match(validate({ action: 'subscribe', events: ['project_changed', 'relay_restarted'], project: 'walnut' }).error, /only; subscribe to other events separately/);
  assert.match(validate({ action: 'subscribe', sessions: ['conv-a'], events: ['project_changed'], project: 'walnut' }).error, /leave sessions out/);
  assert.match(validate({ action: 'subscribe', sessions: 'all', events: ['project_changed'], project: 'walnut' }).error, /leave sessions out/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /project_changed \(only when named, with project: its key or id, no sessions\)/);
  assert.match(validate({ action: 'subscribe', sessions: ['all', 'conv-a'] }).error, /not both/);
  assert.match(validate({ action: 'subscribe', sessions: ['conv-a'], events: ['nope'] }).error, /events must be some of/);
  assert.deepEqual(validate({ action: 'subscribe', sessions: ['conv-a'], events: ['subagent_finished', 'task_finished'] }).args.events, ['subagent_finished', 'task_finished']);
  assert.deepEqual(validate({ action: 'subscribe', sessions: ['conv-a'], events: ['board_settled'] }).args.events, ['board_settled']);
  assert.ok(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.events.items.enum.includes('board_settled'));
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /board_settled \(the user settled a plan card there: the action and the board id\)/);
  assert.match(validate({ action: 'subscribe', sessions: ['conv-a'], match: '(' }).error, /not a valid regular expression/);
  assert.match(validate({ action: 'unsubscribe' }).error, /subscription_id/);
  assert.deepEqual(validate({ action: 'list_subscriptions', watcher: 'conv-old' }).args, { relay: 'this', watcher: 'conv-old' });
  assert.match(validate({ action: 'transfer_subscriptions' }).error, /needs from/);
  assert.equal(validate({ action: 'transfer_subscriptions', from: 'conv-old', relay: 'lab' }).args.relay, 'lab');
  assert.equal(summarize({ action: 'subscribe', relay: 'this', sessions: ['all'] }), 'subscribe → this: all sessions');
});

test('subscribe options: digest_minutes is clamped, quiet_hours checked, exclude only with ["all"]', () => {
  const validate = validateRemoteRelayToolInput;
  assert.deepEqual(validate({
    action: 'subscribe',
    sessions: ['all'],
    digest_minutes: 0,
    quiet_hours: { from: '7:30', to: '19:00', tz: 'America/New_York' },
    exclude: ['conv-a', ' conv-a ', 'conv-b'],
  }), {
    ok: true,
    action: 'subscribe',
    args: { relay: 'this', scope: 'all', digest_minutes: 1, quiet_hours: { from: '07:30', to: '19:00', tz: 'America/New_York' }, exclude: ['conv-a', 'conv-b'] },
  });
  assert.equal(validate({ action: 'subscribe', sessions: ['conv-a'], digest_minutes: 99999 }).args.digest_minutes, RELAY_EVENT_LIMITS.digestMinutesMax);
  assert.match(validate({ action: 'subscribe', sessions: ['conv-a'], digest_minutes: 'often' }).error, /digest_minutes must be a number/);
  assert.match(validate({ action: 'subscribe', sessions: ['conv-a'], quiet_hours: { from: '23:00', to: '06:00', tz: 'Moon/Base' } }).error, /not an IANA time zone/);
  assert.match(validate({ action: 'subscribe', sessions: ['conv-a'], quiet_hours: { from: '23:00', to: '06:00' } }).error, /needs tz/);
  assert.match(validate({ action: 'subscribe', sessions: ['conv-a'], quiet_hours: { from: '25:00', to: '06:00', tz: 'UTC' } }).error, /HH:MM/);
  assert.match(validate({ action: 'subscribe', sessions: ['conv-a'], quiet_hours: { from: '06:00', to: '06:00', tz: 'UTC' } }).error, /differ/);
  assert.match(validate({ action: 'subscribe', sessions: ['conv-a'], exclude: ['conv-b'] }).error, /exclude goes with sessions \["all"\] only/);
  assert.match(validate({ action: 'subscribe', sessions: ['all'], exclude: Array.from({ length: 51 }, (_, index) => `conv-${index}`) }).error, /at most 50/);
  assert.match(validate({ action: 'subscribe', sessions: ['all'], exclude: { id: 'conv-a' } }).error, /list of session ids/);
  // Providers that send every property empty: no option, nothing ignored.
  const empty = validate({ action: 'subscribe', sessions: ['conv-a'], digest_minutes: null, quiet_hours: { from: '', to: '', tz: '' }, exclude: [] });
  assert.deepEqual(empty, { ok: true, action: 'subscribe', args: { relay: 'this', sessions: ['conv-a'] } });
  assert.deepEqual(validate({ action: 'list_subscriptions', quiet_hours: {} }).ignored, undefined);
  assert.deepEqual(validate({ action: 'list_subscriptions', digest_minutes: 5 }).ignored, ['digest_minutes']);
  for (const key of ['digest_minutes', 'quiet_hours', 'exclude']) assert.ok(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties[key], key);
  assert.deepEqual(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.quiet_hours.required, ['from', 'to', 'tz']);
});

test('what the input check hands on passes it again unchanged, for every action', () => {
  // A call is checked twice: by the worker's tool, and by the relay that
  // receives what the tool sent. ["all"] failed the second check (the
  // first one hands it on as scope "all").
  const inputs = [
    { action: 'list_relays' },
    { action: 'relay_info', relay: 'linux-test' },
    { action: 'usage', relay: 'this' },
    { action: 'list_sessions', relay: 'this', scope: 'all', limit: 5, query: 'docs', cursor: 'c1' },
    { action: 'read_session', relay: 'this', session: 'conv-a', last: 3, max_chars: 900, include_activity: true, before: 'b1' },
    { action: 'read_task_output', relay: 'this', session: 'conv-a', task_id: 'task-b7', lines: 40 },
    { action: 'read_worker_log', relay: 'this', lines: 40 },
    { action: 'read_worker_log' },
    { action: 'wait', relay: 'this', session: 'conv-a', message_id: 'm-1', wait_seconds: 30 },
    { action: 'send', relay: 'this', session: 'conv-a', text: 'hello', mode: 'plan', effort: 'high', if_busy: 'fail', model: 'gpt-5.4-mini' },
    { action: 'create_session', relay: 'this', text: 'start', provider: 'claude', cwd: '/home/dev/project', title: 'docs pass', group: 'Docs' },
    { action: 'create_session', relay: 'this', text: 'start', provider: 'claude-cloud', repo: 'https://github.com/example-org/example-repo', branch: 'feature/x' },
    { action: 'update_session', relay: 'this', session: 'conv-a', model: 'claude-opus-5', effort: 'high', mode: 'plan', auto_compact_window: 200000, title: 'Docs pass', group: 'Docs', thinking_enabled: false, thinking_display: 'omitted', cwd: '/home/dev/next' },
    { action: 'update_session', relay: 'this', session: 'conv-a', group: null, auto_compact_window: 'auto' },
    { action: 'update_session', relay: 'this', session: 'conv-a', group: 'none' },
    { action: 'update_session', relay: 'this', session: 'conv-a', image: { size: '1536x1024', quality: 'low', background: 'opaque' } },
    { action: 'send', relay: 'this', session: 'conv-a', text: 'warmer light', images: ['/home/dev/project/sketch.png'], image: { size: '1024x1024', count: 2 } },
    { action: 'create_session', relay: 'this', text: 'a lighthouse', provider: 'openai', model: 'gpt-image-2', images: ['C:\\Users\\dev\\ref.webp'], image: { output_format: 'webp' } },
    { action: 'answer_question', relay: 'this', session: 'conv-a', question_id: 'q-1', choices: ['Yes'] },
    { action: 'stop', relay: 'this', session: 'conv-a' },
    { action: 'archive', relay: 'this', session: 'conv-a' },
    { action: 'subscribe', sessions: ['all'] },
    { action: 'subscribe', session: 'all' },
    { action: 'subscribe', sessions: 'all', events: ['turn_end'], once: true, stalled_minutes: 20, heartbeat_minutes: 60 },
    { action: 'subscribe', relay: 'linux-test', sessions: ['conv-a', 'conv-b'], match: 'done' },
    { action: 'subscribe', events: ['relay_restarted'], once: true },
    { action: 'subscribe', events: ['project_changed'], project: 'walnut', digest_minutes: 15 },
    { action: 'subscribe', sessions: ['all'], digest_minutes: 30, quiet_hours: { from: '23:00', to: '06:00', tz: 'Europe/Berlin' }, exclude: ['conv-a'] },
    { action: 'unsubscribe', subscription_id: 'all' },
    { action: 'unsubscribe', subscription_id: 'sub_fixture1' },
    { action: 'list_subscriptions', watcher: 'conv-b' },
    { action: 'transfer_subscriptions', from: 'conv-old' },
    { action: 'schedule', text: 'Run the sweep.', every_minutes: 30, title: 'Sweep' },
    { action: 'schedule', session: 'conv-b', text: 'Check in.', at: new Date(Date.now() + 3_600_000).toISOString() },
    { action: 'schedule', text: 'Nightly.', at: new Date(Date.now() + 7_200_000).toISOString(), every_minutes: 1440, once: false },
    { action: 'list_schedules', session: 'conv-b' },
    { action: 'unschedule', schedule_id: 'sch_fixture1' },
    { action: 'ask', question: 'Which database?', options: ['Postgres', 'SQLite'], recommendation: 'sqlite', detail: 'Two lines\nof background', urgency: 'now' },
    { action: 'ask', relay: 'linux-test', session: 'conv-b', question: 'Ship it?' },
    { action: 'list_questions', session: 'conv-b' },
    { action: 'withdraw', question_id: 'ask_fixture01' },
    { action: 'list_projects' },
    { action: 'list_projects', relay: 'this' },
    { action: 'read_project', relay: 'this', project: 'garden', milestone: 'm1' },
    { action: 'next_slice', project: 'garden' },
    { action: 'update_project', project: 'garden', create: true, name: 'Garden', goal: 'A quiet garden' },
    { action: 'update_project', project: 'garden', milestones: { add: [{ key: 'm1', title: 'Beds', goal: 'Dig', after: 'm0' }], order: ['m1', 'm0'], park: ['m0'], unpark: ['m2'] }, slices: { add: [{ milestone: 'm1', key: 's1', title: 'Soil', notes: 'Loam', spec_ref: 'docs/soil.md', depends_on: ['s0'], after: 's0', state: 'ready' }], move: [{ slice: 's2', milestone: 'm1', after: 's1' }, { slice: 's3', milestone: 'm0' }], milestone: 'm1', order: ['s1', 's0'] }, close_milestone: 'm0' },
    { action: 'update_slice', project: 'garden', slice: 's1', state: 'implemented', note: 'Dug', commit: 'abc1234', branch: 'feat/soil', check_note: 'Tests pass' },
    { action: 'update_slice', project: 'garden', slice: 's1', notes: 'More loam', link: { kind: 'file', ref: 'docs/soil.md', title: 'Soil' } },
    { action: 'propose_rule', project: 'garden', text: 'Run the tests before a commit.' },
    { action: 'browser', relay: 'this', op: 'tabs' },
    { action: 'browser', relay: 'relay-a', op: 'dom', tab: 7, args: { selector: 'main' }, timeout_ms: 5000, browser_link: 'bl_fixture1' },
    { action: 'list_pipelines' },
    { action: 'read_pipeline', relay: 'relay-a', pipeline: 'nightly', view: 'compact', before: 3 },
    { action: 'update_pipeline', pipeline: 'nightly', version: 2, text: '---\npipeline: nightly\nversion: 1\n---\n', state: 'active', note: 'Tighter' },
    { action: 'update_pipeline', pipeline: 'fresh', create: true },
    { action: 'update_pipeline', pipeline: 'nightly', version: 3, revert: 1 },
    { action: 'run_pipeline', pipeline: 'nightly', inputs: { topic: 'soil' }, dedupe_key: 'd-1' },
    { action: 'read_run', pipeline: 'nightly', limit: 5, before: 2 },
    { action: 'read_run', run: 'run_fixture1', view: 'compact' },
    { action: 'control_run', run: 'run_fixture1', control: 'send_back', segment: 'draft' },
    { action: 'control_run', run: 'run_fixture1', control: 'retry_item', item: 'split#3', step: 'stp_fixture1' },
    { action: 'control_run', run: 'run_fixture1', control: 'drop_item', item: 'outer#0/split#1' },
    { action: 'control_run', run: 'run_fixture1', control: 'set_segment', segment: 'draft', model: 'sonnet', effort: 'high' },
    { action: 'control_run', run: 'run_fixture1', control: 'set_segment', segment: 'draft', delete: true },
    { action: 'step_result', run: 'run_fixture1', step: 'stp_fixture1', outputs: { summary: 'Done' }, note: 'Short' },
    { action: 'organize_pipelines', tags: { 'demo-sync': ['nightly'] }, pipeline: 'demo-sync', group: 'none', create_group: 'Reports' },
    { action: 'organize_pipelines', rename_group: 'Reports', name: 'Weekly' },
    { action: 'list_mcp_servers' },
    { action: 'update_mcp_server', relay: 'this', server: 'docs', create: true, config: { transport: 'http', url: 'https://mcp.example.com/mcp' } },
    { action: 'update_mcp_server', server: 'docs', version: 5, delete: true },
    { action: 'test_mcp_server', server: 'docs' },
    { action: 'accept_mcp_tools', server: 'docs', tools_hash: 'a'.repeat(64) },
    { action: 'set_secret', name: 'DEMO_TOKEN', value_file: '/home/dev/work/token.txt', description: 'Demo bot' },
  ];
  for (const input of inputs) {
    const first = validateRemoteRelayToolInput(input);
    assert.equal(first.ok, true, `${JSON.stringify(input)}: ${first.error}`);
    const second = validateRemoteRelayToolInput({ ...first.args, action: first.action });
    // What the first check named as ignored is not handed on: the second one
    // refuses and ignores nothing.
    const { ignored: _named, ...handedOn } = first;
    assert.deepEqual(second, handedOn, JSON.stringify(input));
    assert.equal(second.ignored, undefined, JSON.stringify(input));
  }
  // The covered actions are all of them.
  assert.deepEqual([...new Set(inputs.map((input) => input.action))].sort(), [...REMOTE_RELAY_ACTIONS].sort());
});

test('control_run retry_item and drop_item take item, an item key; item goes with them only, step only with retry_item', () => {
  const validate = (input) => validateRemoteRelayToolInput({ action: 'control_run', run: 'run_1', ...input });
  assert.deepEqual(validate({ control: 'drop_item', item: ' split#3 ' }).args, { relay: 'this', run: 'run_1', control: 'drop_item', item: 'split#3' });
  assert.deepEqual(validate({ control: 'RETRY_ITEM', item: 'split#0', step: 'stp_1' }).args,
    { relay: 'this', run: 'run_1', control: 'retry_item', step: 'stp_1', item: 'split#0' });
  assert.match(validate({ control: 'retry_item' }).error, /retry_item needs item/);
  assert.match(validate({ control: 'drop_item', item: '' }).error, /drop_item needs item/);
  assert.match(validate({ control: 'drop_item', item: 'split#0', step: 'stp_1' }).error, /drop_item takes no step/);
  assert.match(validate({ control: 'retry_step', item: 'split#0' }).error, /item goes with control retry_item or drop_item/);
  assert.match(validate({ control: 'drop_item', item: 7 }).error, /item must be a string/);
  assert.match(validate({ control: 'drop_item', item: 'x'.repeat(201) }).error, /longer than 200/);
  assert.deepEqual(REMOTE_RELAY_ACTION_ARGUMENTS.control_run, ['run', 'control', 'step', 'segment', 'item', 'pipeline', 'controls', 'outcome', 'note', 'recommendation', 'text', 'model', 'effort', 'delete']);
  assert.deepEqual(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.control.enum.filter((control) => control.endsWith('_item')), ['retry_item', 'drop_item']);
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.item.type, 'string');
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /control_run \{run, control, step\?, segment\?, item\?\}/);
});

test('control_run set_segment takes segment with model, effort or delete, literal values only', () => {
  const validate = (input) => validateRemoteRelayToolInput({ action: 'control_run', relay: 'relay-a', run: 'run_1', control: 'set_segment', ...input });
  assert.deepEqual(validate({ segment: ' draft ', model: ' sonnet ' }).args, { relay: 'relay-a', run: 'run_1', control: 'set_segment', segment: 'draft', model: 'sonnet' });
  assert.deepEqual(validate({ segment: 'draft', effort: 'low' }).args, { relay: 'relay-a', run: 'run_1', control: 'set_segment', segment: 'draft', effort: 'low' });
  assert.deepEqual(validate({ segment: 'draft', delete: true }).args, { relay: 'relay-a', run: 'run_1', control: 'set_segment', segment: 'draft', delete: true });
  assert.match(validate({ model: 'sonnet' }).error, /set_segment needs segment/);
  assert.match(validate({ segment: 'draft' }).error, /needs model, effort or delete/);
  assert.match(validate({ segment: 'draft', delete: true, model: 'sonnet' }).error, /with delete takes no model or effort/);
  assert.match(validate({ segment: 'draft', model: '{{inputs.model}}' }).error, /no placeholder/);
  assert.match(validate({ segment: 'draft', model: 'sonnet', step: 'stp_1' }).error, /takes segment, model, effort and delete only/);
  assert.match(validate({ segment: 'draft', model: 7 }).error, /model must be a string/);
  assert.match(validateRemoteRelayToolInput({ action: 'control_run', run: 'run_1', control: 'retry_step', segment: 'draft' }).error, /segment goes with control send_back or set_segment/);
  assert.ok(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.control.enum.includes('set_segment'));
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /control_run \{run, control: set_segment, segment, model\?, effort\?, delete\?\}/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.model.description, /control_run set_segment/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.effort.description, /control_run set_segment/);
});

test('control_run takes the maintainer\'s close_case, nudge and keep_waiting arguments over the wire', () => {
  const validate = (input) => validateRemoteRelayToolInput({ action: 'control_run', relay: 'relay-a', run: 'run_1', ...input });
  assert.deepEqual(validate({ control: 'close_case', step: 'stp_1', outcome: 'give_up', note: 'the fixture is broken', recommendation: 'Stop run' }).args,
    { relay: 'relay-a', run: 'run_1', control: 'close_case', step: 'stp_1', outcome: 'give_up', note: 'the fixture is broken', recommendation: 'Stop run' });
  assert.equal(validate({ control: 'close_case', step: 'stp_1', outcome: 'fixed', note: 'retried' }).error, undefined);
  assert.deepEqual(validate({ control: 'nudge', step: 'stp_1', text: 'still there?' }).args,
    { relay: 'relay-a', run: 'run_1', control: 'nudge', step: 'stp_1', text: 'still there?' });
  assert.equal(validate({ control: 'keep_waiting', step: 'stp_1' }).error, undefined);
  assert.match(validate({ control: 'close_case', step: 'stp_1', outcome: 'give_up' }).error, /give_up needs note/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /control: close_case, step, outcome: fixed \| give_up, note, recommendation\?/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /maintainer_gate case is answered with step_result \{outputs: \{choice, note\}\}/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.note.description, /control_run close_case/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.text.description, /control_run nudge/);
  // What the maintainer may not do stays named, and who hands in a gate's step_result.
  assert.ok(REMOTE_RELAY_TOOL_DESCRIPTION.includes('gates of the owner, stop, cancel, pause, resume, drop_item and the switches stay the owner\'s;'));
  assert.ok(REMOTE_RELAY_TOOL_DESCRIPTION.includes('hands in the result of a step your session was given (only that session can; at a maintainer_gate, the session its case went to).'));
});

test('schedule: text and a time, once by default only for at; list and unschedule; relay may be left out', () => {
  const now = Date.parse('2026-03-02T10:00:00.000Z');
  const validate = (input) => validateRemoteRelayToolInput(input, { now });
  assert.deepEqual(validate({ action: 'schedule', text: ' Sweep. ', every_minutes: 30, title: ' Sweep\nnow ' }), {
    ok: true,
    action: 'schedule',
    args: { relay: 'this', text: 'Sweep.', every_minutes: 30, once: false, title: 'Sweep now' },
  });
  assert.deepEqual(validate({ action: 'schedule', session: 'conv-b', text: 'Hi.', at: '2026-03-02T11:30:00+01:00' }).args, {
    relay: 'this', session: 'conv-b', text: 'Hi.', at: '2026-03-02T10:30:00.000Z', once: true,
  });
  assert.deepEqual(validate({ action: 'schedule', text: 'x', at: '2026-03-03T02:00:00Z', every_minutes: '1440' }).args,
    { relay: 'this', text: 'x', at: '2026-03-03T02:00:00.000Z', every_minutes: 1440, once: false });
  assert.equal(validate({ action: 'schedule', text: 'x', every_minutes: 60, once: 'true' }).args.once, true);
  assert.match(validate({ action: 'schedule', every_minutes: 30 }).error, /needs text/);
  assert.match(validate({ action: 'schedule', text: 'x' }).error, /needs at .* or every_minutes/);
  assert.match(validate({ action: 'schedule', text: 'x', every_minutes: 4 }).error, /from 5 to 10080/);
  assert.match(validate({ action: 'schedule', text: 'x', every_minutes: 10081 }).error, /from 5 to 10080/);
  assert.match(validate({ action: 'schedule', text: 'x', every_minutes: 7.5 }).error, /whole number/);
  assert.match(validate({ action: 'schedule', text: 'x', at: '2026-03-02T09:00:00Z' }).error, /in the past/);
  assert.match(validate({ action: 'schedule', text: 'x', at: '2026-03-02 12:00' }).error, /with a zone/);
  assert.match(validate({ action: 'schedule', text: 'x', at: '2026-03-02T12:00:00Z', once: false }).error, /repeats needs every_minutes/);
  assert.match(validate({ action: 'schedule', text: 'x'.repeat(20001), every_minutes: 5 }).error, /longer than 20000/);
  assert.deepEqual(validate({ action: 'schedule', text: 'x', every_minutes: 5, wait_seconds: 9 }).ignored, ['wait_seconds']);
  assert.deepEqual(validate({ action: 'list_schedules' }).args, { relay: 'this' });
  assert.deepEqual(validate({ action: 'list_schedules', relay: 'lab', session: 'conv-b' }).args, { relay: 'lab', session: 'conv-b' });
  assert.match(validate({ action: 'unschedule' }).error, /needs schedule_id/);
  assert.deepEqual(validate({ action: 'unschedule', schedule_id: 'sch_ab' }).args, { relay: 'this', schedule_id: 'sch_ab' });
  assert.equal(summarizeRemoteRelayCall({ action: 'schedule', relay: 'this', every_minutes: 30, title: 'Sweep' }), 'schedule → this: every 30 min “Sweep”');
  assert.equal(summarizeRemoteRelayCall({ action: 'unschedule', relay: 'this', schedule_id: 'sch_ab' }), 'unschedule → this: sch_ab');
  for (const key of ['at', 'every_minutes', 'schedule_id']) assert.ok(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties[key], key);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /\[relay schedule <id>/);
  assert.doesNotMatch(REMOTE_RELAY_TOOL_DESCRIPTION, /may not survive/);
});

test('schedule needs prompt for another session and read for the caller\'s own', () => {
  assert.equal(remoteRelayActionPermission('schedule'), 'prompt');
  assert.equal(remoteRelayActionPermission('schedule', { ownSession: true }), 'read');
  assert.equal(remoteRelayActionPermission('list_schedules'), 'read');
  assert.equal(remoteRelayActionPermission('unschedule'), 'read');
  assert.equal(remoteRelayActionPermission('send', { ownSession: true }), 'prompt');
  assert.equal(remoteRelayActionPermission('nope'), undefined);
  assert.equal(remoteRelayPermissionAllows('read', 'schedule'), false);
  assert.equal(remoteRelayPermissionAllows('read', 'schedule', { ownSession: true }), true);
  assert.equal(remoteRelayPermissionAllows('prompt', 'schedule'), true);
  assert.deepEqual([...REMOTE_RELAY_SCHEDULE_ACTIONS], ['schedule', 'list_schedules', 'unschedule']);
});

test('ask: a question with options, a recommendation, a detail and an urgency; relay may be left out', () => {
  assert.deepEqual(validateRemoteRelayToolInput({
    action: 'ask',
    question: ' Which database? ',
    options: ['Postgres', 'SQLite'],
    recommendation: 'sqlite',
    detail: '<b>not markup</b>',
  }), {
    ok: true,
    action: 'ask',
    args: { relay: 'this', question: 'Which database?', options: ['Postgres', 'SQLite'], recommendation: 'SQLite', detail: '<b>not markup</b>', urgency: 'normal' },
  });
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'ask', relay: 'lab', session: 'conv-b', question: 'Q', urgency: 'now' }).args,
    { relay: 'lab', session: 'conv-b', question: 'Q', urgency: 'now' });
  assert.match(validateRemoteRelayToolInput({ action: 'ask' }).error, /ask needs question/);
  assert.equal(validateRemoteRelayToolInput({ action: 'ask', question: 'x'.repeat(501) }).code, REMOTE_RELAY_ERROR_CODES.invalidInput);
  assert.match(validateRemoteRelayToolInput({ action: 'ask', question: 'Q', options: Array.from({ length: 9 }, (_, i) => `o${i}`) }).error, /at most 8/);
  assert.match(validateRemoteRelayToolInput({ action: 'ask', question: 'Q', urgency: 'soon' }).error, /urgency/);
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'ask', question: 'Q', text: 'x' }).ignored, ['text']);
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'list_questions' }).args, { relay: 'this' });
  assert.match(validateRemoteRelayToolInput({ action: 'withdraw' }).error, /needs question_id/);
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'withdraw', question_id: 'ask_ab12cd' }).args, { relay: 'this', question_id: 'ask_ab12cd' });
  assert.equal(summarizeRemoteRelayCall({ action: 'ask', relay: 'this', question: 'Which database?', urgency: 'now' }), 'ask → this: “Which database?” (now)');
  assert.equal(summarizeRemoteRelayCall({ action: 'withdraw', relay: 'this', question_id: 'ask_ab12cd' }), 'withdraw → this: ask_ab12cd');
  for (const key of ['question', 'options', 'recommendation', 'detail', 'urgency']) assert.ok(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties[key], key);
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.options.maxItems, 8);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /question_answered/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /Only the user answers an ask/);
  assert.ok(REMOTE_RELAY_ERROR_CODES.questionLimit);
});

test('ask needs prompt on behalf of another session and read for the caller\'s own; it asks no approval', () => {
  assert.equal(remoteRelayActionPermission('ask'), 'prompt');
  assert.equal(remoteRelayActionPermission('ask', { ownSession: true }), 'read');
  assert.equal(remoteRelayActionPermission('list_questions'), 'read');
  assert.equal(remoteRelayActionPermission('withdraw'), 'read');
  assert.equal(remoteRelayPermissionAllows('read', 'ask'), false);
  assert.equal(remoteRelayPermissionAllows('prompt', 'ask'), true);
  for (const action of ['ask', 'list_questions', 'withdraw']) assert.equal(isRemoteRelayWriteAction(action), false, action);
});

test('subscribe takes scope "all" as ["all"], and not together with session ids', () => {
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'subscribe', scope: 'all' }).args, { relay: 'this', scope: 'all' });
  const mixed = validateRemoteRelayToolInput({ action: 'subscribe', scope: 'all', sessions: ['conv-a'] });
  assert.equal(mixed.ok, false);
  assert.match(mixed.error, /either \["all"\] or a list of session ids/);
  // list_sessions' other scopes mean nothing to subscribe.
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'subscribe', scope: 'recent', sessions: ['conv-a'] }).args, { relay: 'this', sessions: ['conv-a'] });
});

test('read_task_output: session and task_id required, lines defaulted and clamped, read permission', () => {
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'read_task_output', relay: 'this', session: 'conv-a', task_id: 'task-b7' }).args,
    { relay: 'this', session: 'conv-a', task_id: 'task-b7', lines: 200 });
  assert.equal(validateRemoteRelayToolInput({ action: 'read_task_output', relay: 'this', session: 'conv-a', task_id: 'task-b7', lines: 9000 }).args.lines, 500);
  assert.match(validateRemoteRelayToolInput({ action: 'read_task_output', relay: 'this', session: 'conv-a' }).error, /needs task_id/);
  assert.match(validateRemoteRelayToolInput({ action: 'read_task_output', relay: 'this', task_id: 'task-b7' }).error, /needs session/);
  assert.match(validateRemoteRelayToolInput({ action: 'read_task_output', relay: 'this', session: 'conv-a', task_id: '../x' }).error, /not a task id/);
  assert.match(validateRemoteRelayToolInput({ action: 'read_task_output', relay: 'this', session: 'conv-a', task_id: 't', lines: 'many' }).error, /lines must be a number/);
  assert.equal(REMOTE_RELAY_ACTION_PERMISSION.read_task_output, 'read');
  assert.equal(remoteRelayPermissionAllows('read', 'read_task_output'), true);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /read_task_output/);
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.lines.maximum, 500);
});

test('read_worker_log: relay defaults to this, lines defaulted and clamped, no session taken, read permission', () => {
  assert.ok(REMOTE_RELAY_ACTIONS.includes('read_worker_log'));
  assert.deepEqual(REMOTE_RELAY_ACTION_ARGUMENTS.read_worker_log, ['lines']);
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'read_worker_log' }), { ok: true, action: 'read_worker_log', args: { relay: 'this', lines: 200 } });
  assert.equal(validateRemoteRelayToolInput({ action: 'read_worker_log', relay: 'this', lines: 9000 }).args.lines, 500);
  assert.equal(validateRemoteRelayToolInput({ action: 'read_worker_log', relay: 'this', lines: 0 }).args.lines, 1);
  assert.match(validateRemoteRelayToolInput({ action: 'read_worker_log', relay: 'this', lines: 'many' }).error, /lines must be a number/);
  // Always the caller's own conversation: a session is refused, not ignored.
  const named = validateRemoteRelayToolInput({ action: 'read_worker_log', relay: 'this', session: 'conv-b' });
  assert.equal(named.ok, false);
  assert.match(named.error, /takes no session/);
  // A provider that sends every property empty is fine.
  assert.equal(validateRemoteRelayToolInput({ action: 'read_worker_log', relay: 'this', session: null, task_id: '' }).ok, true);
  // The relay check is the dispatcher's (it knows which relay is this one).
  assert.equal(validateRemoteRelayToolInput({ action: 'read_worker_log', relay: 'linux-test' }).args.relay, 'linux-test');
  assert.equal(REMOTE_RELAY_ACTION_PERMISSION.read_worker_log, 'read');
  assert.equal(remoteRelayPermissionAllows('read', 'read_worker_log'), true);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /read_worker_log reads the end of your own session worker's log on this relay, credentials scrubbed/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.action.description, /read_worker_log/);
  assert.ok(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.action.enum.includes('read_worker_log'));
});

// ─── create_session group, and arguments an action does not take ─────────────

test('create_session takes group, trimmed and capped', () => {
  const parsed = validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'go', group: '  Docs pass  ' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.args.group, 'Docs pass');
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'go', group: 'g'.repeat(500) }).args.group.length, 200);
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.group.type, 'string');
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.group.description, /create_session/);
  // An empty group is no group: today's default grouping.
  for (const group of ['', '   ', null, undefined]) {
    const plain = validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'go', group });
    assert.equal(plain.ok, true, String(group));
    assert.equal(Object.prototype.hasOwnProperty.call(plain.args, 'group'), false, String(group));
  }
  // A known argument of the wrong type still fails.
  const typed = validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'go', group: { id: 'grp_1' } });
  assert.equal(typed.ok, false);
  assert.match(typed.error, /group must be text/);
});

test('group is not an argument of send (taken by create_session and update_session only, ignored on send)', () => {
  const sent = validateRemoteRelayToolInput({ action: 'send', relay: 'this', session: 's', text: 'hi', group: 'Docs' });
  assert.equal(sent.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(sent.args, 'group'), false);
  assert.deepEqual(sent.ignored, ['group']);
  assert.ok(REMOTE_RELAY_ACTION_ARGUMENTS.create_session.includes('group'));
  assert.ok(REMOTE_RELAY_ACTION_ARGUMENTS.update_session.includes('group'));
  assert.ok(REMOTE_RELAY_ACTION_ARGUMENTS.organize_pipelines.includes('group'));
  for (const action of REMOTE_RELAY_ACTIONS.filter((name) => !['create_session', 'update_session', 'organize_pipelines'].includes(name))) {
    assert.equal(REMOTE_RELAY_ACTION_ARGUMENTS[action].includes('group'), false, action);
  }
});

test('relay_info takes provider (its shape; the relay names the valid ones) and verbose, neither ignored', () => {
  assert.deepEqual(REMOTE_RELAY_ACTION_ARGUMENTS.relay_info, ['provider', 'verbose']);
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.verbose.type, 'boolean');
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.verbose.description, /^relay_info:/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.provider.description, /relay_info: list that provider's models/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.action.description, /relay_info: a summary .*provider: that provider's models and efforts; verbose: everything in full/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /relay_info answers a summary; pass provider for that provider's model ids and efforts, verbose:true for every list in full\./);

  const plain = validateRemoteRelayToolInput({ action: 'relay_info', relay: 'r' });
  assert.deepEqual(plain, { ok: true, action: 'relay_info', args: { relay: 'r' } });
  const both = validateRemoteRelayToolInput({ action: 'relay_info', relay: 'r', provider: 'Demo-Provider', verbose: true });
  assert.deepEqual(both, { ok: true, action: 'relay_info', args: { relay: 'r', provider: 'demo-provider', verbose: true } });
  assert.equal('ignored' in both, false);
  // The relay passes its lists; relay_info still hands any id-shaped name on.
  const lists = { providers: REMOTE_RELAY_PROVIDERS, sendProviders: REMOTE_RELAY_SEND_PROVIDERS };
  assert.equal(validateRemoteRelayToolInput({ action: 'relay_info', relay: 'r', provider: 'nope' }, lists).args.provider, 'nope');
  assert.equal(validateRemoteRelayToolInput({ action: 'relay_info', relay: 'r', verbose: 'true' }).args.verbose, true);
  assert.equal('verbose' in validateRemoteRelayToolInput({ action: 'relay_info', relay: 'r', verbose: false }).args, false);
  assert.equal(validateRemoteRelayToolInput({ action: 'relay_info', relay: 'r', verbose: 'maybe' }).error, 'verbose must be true or false');
  assert.match(validateRemoteRelayToolInput({ action: 'relay_info', relay: 'r', provider: 'not a name!' }).error, /provider must be a provider id/);
  // Other actions still name them as ignored.
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'usage', relay: 'r', provider: 'claude', verbose: true }).ignored, ['provider', 'verbose']);
});

test('create_session refuses an argument it does not take and lists its arguments', () => {
  const refused = validateRemoteRelayToolInput({
    action: 'create_session', relay: 'this', text: 'go', session: 'conv-a', scope: 'recent', groupId: 'grp_1',
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, REMOTE_RELAY_ERROR_CODES.invalidInput);
  assert.match(refused.error, /^create_session does not take: groupId, scope, session\./);
  assert.match(refused.error, /Its arguments: relay, text, provider, model, cwd, repo, branch, mode, effort, title, group, wait_seconds, planOnly, tools, images, image, project, slice, milestone, project_relay\./);
  assert.match(refused.error, /Nothing was created\./);
  // The refusal comes first, before any other check of the call.
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', bogus: 1 }).error.startsWith('create_session does not take: bogus'), true);
});

test('create_session treats null, empty, false and [] extra arguments as absent', () => {
  const parsed = validateRemoteRelayToolInput({
    action: 'create_session', relay: 'this', text: 'go',
    session: null, scope: '', query: '   ', include_activity: false, choices: [], sessions: undefined,
  });
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal(parsed.ignored, undefined);
  // 0 and true are values.
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'go', last: 0 }).ok, false);
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'go', once: true }).ok, false);
});

test('other actions return the arguments they do not take in ignored', () => {
  const read = validateRemoteRelayToolInput({ action: 'read_session', relay: 'this', session: 's', text: 'x', provider: 'claude', limit: null });
  assert.equal(read.ok, true);
  assert.deepEqual(read.ignored, ['provider', 'text']);
  const stop = validateRemoteRelayToolInput({ action: 'stop', relay: 'this', session: 's', if_busy: 'fail' });
  assert.deepEqual(stop.ignored, ['if_busy']);
  // A failed check names them too.
  const failed = validateRemoteRelayToolInput({ action: 'wait', relay: 'this', session: 's', model: 'x' });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.ignored, ['model']);
  // Nothing to name: no key.
  assert.equal(validateRemoteRelayToolInput({ action: 'stop', relay: 'this', session: 's' }).ignored, undefined);
  // Capped.
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`extra_${String(index).padStart(2, '0')}`, 1]));
  assert.equal(validateRemoteRelayToolInput({ action: 'stop', relay: 'this', session: 's', ...many }).ignored.length, 20);
});

test('list_relays reports ignored arguments too', () => {
  const parsed = validateRemoteRelayToolInput({ action: 'list_relays', relay: 'this', session: 'conv-a' });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.args, {});
  assert.deepEqual(parsed.ignored, ['session']);
});

test('resolveSessionGroupReference finds by id, by name case-insensitively, reports unknown and ambiguous', () => {
  const groups = [
    { id: 'grp_aaa', name: 'Docs pass', memberCount: 3 },
    { id: 'grp_bbb', name: 'Release', memberCount: 1 },
    { id: 'grp_ccc', name: 'release', memberCount: 2 },
  ];
  assert.equal(resolveSessionGroupReference(groups, 'grp_bbb').group.id, 'grp_bbb');
  assert.equal(resolveSessionGroupReference(groups, '  docs   PASS ').group.id, 'grp_aaa');
  assert.deepEqual(resolveSessionGroupReference(groups, 'nope'), { status: 'unknown' });
  assert.deepEqual(resolveSessionGroupReference(groups, ''), { status: 'unknown' });
  assert.deepEqual(resolveSessionGroupReference([], 'Docs pass'), { status: 'unknown' });
  const ambiguous = resolveSessionGroupReference(groups, 'RELEASE');
  assert.equal(ambiguous.status, 'ambiguous');
  assert.deepEqual(ambiguous.matches.map((group) => group.id), ['grp_bbb', 'grp_ccc']);
  // An id wins over a group that is named like it.
  assert.equal(resolveSessionGroupReference([...groups, { id: 'grp_ddd', name: 'grp_aaa' }], 'grp_aaa').group.id, 'grp_aaa');
  assert.equal(formatSessionGroupList(groups, 2), 'Docs pass (grp_aaa), Release (grp_bbb) and 1 more');
});

test('the tool text lets agents name a group, move sessions with update_session, and leaves renaming to the owner', () => {
  assert.doesNotMatch(REMOTE_RELAY_TOOL_DESCRIPTION, /read-only for agents/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /Agents can name a group when they create a session/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /a new name makes the group once the owner allows it \(a card on your turn asks\), else nothing is created/);
  assert.doesNotMatch(REMOTE_RELAY_TOOL_DESCRIPTION, /only the owner makes groups/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /Renaming and dissolving groups stay the owner's/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /comes back in ignored; create_session and update_session refuse/);
  assert.equal(REMOTE_RELAY_ERROR_CODES.unknownGroup, 'REMOTE_RELAY_UNKNOWN_GROUP');
});

// ─── update_session ──────────────────────────────────────────────────────────

test('update_session: a full-permission write action on one session, with the settings it names', () => {
  assert.ok(REMOTE_RELAY_ACTIONS.includes('update_session'));
  assert.equal(REMOTE_RELAY_ACTION_PERMISSION.update_session, 'full');
  assert.equal(isRemoteRelayWriteAction('update_session'), true);
  assert.equal(remoteRelayPermissionAllows('prompt', 'update_session'), false);
  assert.equal(remoteRelayPermissionAllows('full', 'update_session'), true);
  assert.deepEqual([...REMOTE_RELAY_SESSION_SETTINGS], ['model', 'effort', 'mode', 'auto_compact_window', 'title', 'group', 'thinking_enabled', 'thinking_display', 'cwd', 'planOnly', 'tools', 'image', 'project', 'slice', 'milestone', 'keepAwake']);
  assert.deepEqual([...REMOTE_RELAY_ACTION_ARGUMENTS.update_session], ['session', ...REMOTE_RELAY_SESSION_SETTINGS, 'project_relay']);
  const parsed = validateRemoteRelayToolInput({
    action: 'update_session', relay: 'this', session: ' conv-a ', model: ' claude-opus-5 ', effort: 'HIGH', mode: 'Plan',
    auto_compact_window: '150000', title: '  Docs pass ', group: ' Docs ', thinking_enabled: 'off', thinking_display: 'Omitted', cwd: ' /home/dev/next ',
  });
  assert.equal(parsed.ok, true, parsed.error);
  assert.deepEqual(parsed.args, {
    relay: 'this', session: 'conv-a', model: 'claude-opus-5', effort: 'high', mode: 'plan',
    auto_compact_window: 150000, title: 'Docs pass', group: 'Docs', thinking_enabled: false, thinking_display: 'omitted', cwd: '/home/dev/next',
  });
  assert.equal(REMOTE_RELAY_ERROR_CODES.permission, 'REMOTE_RELAY_PERMISSION');
});

test('update_session needs a session and at least one setting', () => {
  const validate = (input) => validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', ...input });
  assert.match(validate({ model: 'x' }).error, /needs session/);
  const none = validate({ session: 'conv-a' });
  assert.equal(none.ok, false);
  assert.match(none.error, /needs at least one setting to change: model, effort, mode, auto_compact_window, title, group, thinking_enabled, thinking_display, cwd/);
  // Empty values are no settings.
  assert.equal(validate({ session: 'conv-a', model: '', title: '  ', effort: null, thinking_display: '' }).ok, false);
});

test('update_session: group takes an id or name, and "none" or null take the session out', () => {
  const validate = (group) => validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', group });
  assert.equal(validate('grp_abc').args.group, 'grp_abc');
  assert.equal(validate('New batch').args.group, 'New batch');
  assert.equal(validate(null).args.group, null);
  assert.equal(validate('None').args.group, null);
  assert.equal(validate('g'.repeat(500)).args.group.length, 200);
  assert.match(validate({ id: 'grp_1' }).error, /group must be text/);
  // An empty group names nothing.
  assert.equal(validate('').ok, false);
  assert.equal(REMOTE_RELAY_NO_GROUP, 'none');
});

test('project and slice: a key or id each; update_session clears with null or "none", create_session takes "none" for no project, and a slice needs its project', () => {
  const create = (extra) => validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'Do the docs pass', ...extra });
  const update = (extra) => validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', ...extra });
  const made = create({ project: ' alpha ', slice: 'slc_1' });
  assert.equal(made.ok, true, made.error);
  assert.deepEqual([made.args.project, made.args.slice], ['alpha', 'slc_1']);
  assert.match(create({ slice: 's1' }).error, /slice needs project/);
  // "none" on create_session: no project, the calling session's neither. Left out (or null): not named.
  const bare = create({ project: ' None ' });
  assert.equal(bare.ok, true, bare.error);
  assert.equal(bare.args.project, null);
  assert.equal(REMOTE_RELAY_NO_PROJECT, 'none');
  assert.equal('project' in create({}).args, false);
  assert.equal('project' in create({ project: null }).args, false);
  assert.match(create({ project: 'none', slice: 's1' }).error, /slice cannot be set while project clears/);
  assert.match(create({ project: 'none', project_relay: 'relay-b' }).error, /project_relay needs project/);
  assert.match(create({ project: 7 }).error, /project must be text/);
  assert.match(create({ project: 'p'.repeat(201) }).error, /longer than 200 characters/);
  assert.equal('project' in create({ project: '  ' }).args, false);

  assert.equal(update({ project: null }).args.project, null);
  assert.equal(update({ project: 'None' }).args.project, null);
  assert.equal(update({ slice: 's2' }).args.slice, 's2', 'the session\'s own project');
  assert.match(update({ project: null, slice: 's2' }).error, /slice cannot be set while project clears/);
  assert.match(update({ slice: ['s2'] }).error, /slice must be text/);
});

test('milestone on create_session and update_session: a key or id, in place of a slice, with its project', () => {
  const create = (extra) => validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'Lead the milestone', ...extra });
  const update = (extra) => validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', ...extra });
  assert.ok(REMOTE_RELAY_ACTION_ARGUMENTS.create_session.includes('milestone'));
  assert.ok(REMOTE_RELAY_ACTION_ARGUMENTS.update_session.includes('milestone'));
  const made = create({ project: 'alpha', milestone: ' m1 ' });
  assert.equal(made.ok, true, made.error);
  assert.deepEqual([made.args.project, made.args.milestone, 'slice' in made.args], ['alpha', 'm1', false]);
  assert.match(create({ milestone: 'm1' }).error, /milestone needs project/);
  assert.match(create({ project: 'alpha', slice: 's1', milestone: 'm1' }).error, /milestone and slice cannot both be set/);
  assert.match(create({ project: 'none', milestone: 'm1' }).error, /milestone cannot be set while project clears/);
  assert.match(create({ project: 'alpha', milestone: 7 }).error, /milestone must be text/);
  assert.equal('milestone' in create({ project: 'alpha', milestone: '  ' }).args, false);
  assert.equal(update({ milestone: 'mst_1' }).args.milestone, 'mst_1', 'the session\'s own project');
  assert.match(update({ slice: 's1', milestone: 'm1' }).error, /milestone and slice cannot both be set/);
  assert.match(update({ project: null, milestone: 'm1' }).error, /milestone cannot be set while project clears/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /milestone/);
});

test('update_session: auto_compact_window, thinking and mode are checked for their shape', () => {
  const validate = (extra) => validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', ...extra });
  assert.equal(validate({ auto_compact_window: 0 }).args.auto_compact_window, 'auto');
  assert.equal(validate({ auto_compact_window: 'AUTO' }).args.auto_compact_window, 'auto');
  assert.equal(validate({ auto_compact_window: 123456.7 }).args.auto_compact_window, 123456);
  assert.match(validate({ auto_compact_window: -5 }).error, /auto_compact_window must be a number of tokens/);
  assert.match(validate({ auto_compact_window: 'lots' }).error, /auto_compact_window/);
  assert.match(validate({ auto_compact_window: true }).error, /auto_compact_window/);
  // false is no 0: refused, never taken for the model default.
  const off = validate({ auto_compact_window: false, model: 'x' });
  assert.equal(off.ok, false);
  assert.match(off.error, /auto_compact_window must be a number of tokens/);
  // The schema promises 0 for the default, not "auto" (a strict schema takes an integer only).
  assert.doesNotMatch(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.auto_compact_window.description, /"auto"/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.auto_compact_window.description, /or 0 for the model default/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.group.description, /out of its group \("none"\)/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.group.description, /A group the owner made is never removed this way/);
  assert.equal(validate({ thinking_enabled: false }).args.thinking_enabled, false);
  assert.equal(validate({ thinking_enabled: 'true' }).args.thinking_enabled, true);
  assert.match(validate({ thinking_enabled: 'maybe' }).error, /thinking_enabled must be true or false/);
  assert.match(validate({ thinking_display: 'raw' }).error, /thinking_display must be one of: summarized, omitted/);
  assert.match(validate({ mode: 'yolo' }).error, /mode must be one of/);
  assert.match(validate({ effort: 'very high!' }).error, /effort must be a short word/);
  assert.match(validate({ model: 42 }).error, /model must be text/);
  assert.match(validate({ title: ['x'] }).error, /title must be text/);
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.auto_compact_window.type, 'integer');
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.thinking_enabled.type, 'boolean');
  assert.deepEqual(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.thinking_display.enum, ['summarized', 'omitted']);
});

test('update_session refuses an argument it does not take, the owner-only switch with a word on why', () => {
  const refused = validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', model: 'x', text: 'go' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /^update_session does not take: text\. Its arguments: relay, session, model, effort, mode, auto_compact_window, title, group, thinking_enabled, thinking_display, cwd, planOnly, tools, image, project, slice, milestone, keepAwake, project_relay\. Nothing was changed\.$/);
  const owner = validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', may_create_sessions: true });
  assert.equal(owner.ok, false);
  assert.match(owner.error, /does not take: may_create_sessions\..*the owner's setting alone/);
  assert.match(validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', mayCreateSessions: true }).error, /owner's setting alone/);
});

test('update_session is summarized with the settings it names, and the tool text explains it', () => {
  assert.equal(
    summarizeRemoteRelayCall({ action: 'update_session', relay: 'this', session: 'conv-abcdef123', model: 'x', group: null, thinking_enabled: false }),
    'update_session → this session conv-abc: model, group, thinking_enabled',
  );
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /update_session \{session, \.\.\.\} sets another session's model, effort, mode, auto_compact_window, title, group/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /A session this conversation started may be changed freely; any other \(the owner's, another agent's, the one that started you\) needs the owner's Allow once per conversation and relay; your own conversation never/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /A group the owner made is never removed that way \(it may stay empty\)/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /A mode set so stays the session's own: a send without mode runs in it, and a send that names a mode runs that turn alone in it\./);
  assert.doesNotMatch(REMOTE_RELAY_TOOL_DESCRIPTION, /passes the caller's/);
  // send leaves the target's mode alone; create_session still takes this session's.
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.mode.description, /^send: the mode for that turn \(default: the target keeps its own\)\. create_session: the new session's mode \(default: this session's\)\. update_session: from now on\.$/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /unless the owner allowed it for that session \(list_sessions and read_session show mayCreateSessions\)/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.action.description, /update_session: change another session's settings/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /thinking, cwd \(its CLI restarts there; not while it works\), planOnly and keepAwake/);
  for (const key of ['model', 'mode', 'effort', 'title', 'group', 'cwd']) {
    assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties[key].description, /update_session/, key);
  }
});

test('formatSessionGroupList counts the groups a capped list leaves out', () => {
  const groups = [{ id: 'grp_a', name: 'A' }, { id: 'grp_b', name: 'B' }];
  assert.equal(formatSessionGroupList(groups, 20, 25), 'A (grp_a), B (grp_b) and 23 more');
  assert.equal(formatSessionGroupList(groups, 1, 25), 'A (grp_a) and 24 more');
  // A total below the list's own length changes nothing.
  assert.equal(formatSessionGroupList(groups, 20, 1), 'A (grp_a), B (grp_b)');
  assert.equal(formatSessionGroupList(groups), 'A (grp_a), B (grp_b)');
});

test('planOnly: create_session and update_session take it as a boolean; the schema and the text explain it', () => {
  const create = validateRemoteRelayToolInput({ action: 'create_session', relay: 'linux-test', text: 'Plan it', planOnly: true });
  assert.equal(create.ok, true);
  assert.equal(create.args.planOnly, true);
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'linux-test', text: 'x', planOnly: 'true' }).args.planOnly, true);
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'linux-test', text: 'x', planOnly: false }).args.planOnly, undefined);
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'linux-test', text: 'x', planOnly: 'maybe' }).ok, false);
  assert.equal(validateRemoteRelayToolInput({ action: 'send', relay: 'linux-test', session: 's', text: 'x', planOnly: true }).ignored?.includes('planOnly'), true, 'send does not take it');
  const update = validateRemoteRelayToolInput({ action: 'update_session', relay: 'linux-test', session: 's', planOnly: false, mode: 'agent' });
  assert.equal(update.ok, true);
  assert.equal(update.args.planOnly, false, 'false is a value: it clears the flag');
  assert.equal(update.args.mode, 'agent');
  assert.equal(validateRemoteRelayToolInput({ action: 'update_session', relay: 'linux-test', session: 's', planOnly: 'nah' }).ok, false);
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.planOnly.type, 'boolean');
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.planOnly.description, /keep the session in plan mode/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /planOnly:true \(create_session, or update_session together with mode "plan"/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /refused \(code plan_only\)/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /clears it only with planOnly:false and another mode in the same call \(alone, planOnly:false changes nothing, and on a plan-only session the answer says so\)/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.planOnly.description, /only together with a mode other than plan; alone it changes nothing \(on a plan-only session the answer says so\)/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /list_sessions and read_session show planOnly/);
});
// platform-agnostic: the contract checks image paths as text for any target
// platform (POSIX or drive paths); the target relay resolves them.
test('images and image: send and create_session to an image session; update_session sets the defaults', () => {
  const send = validateRemoteRelayToolInput({
    action: 'send', relay: 'this', session: 'conv-a', text: 'make it night',
    images: [' /home/dev/project/a.png ', '/home/dev/project/a.png', 'E:\\art\\b.jpg', 'D:/art/c.webp'],
    image: { size: '2048X1152', quality: 'High', count: 4, output_format: 'png', background: 'transparent' },
  });
  assert.equal(send.ok, true, send.error);
  assert.deepEqual(send.args.images, ['/home/dev/project/a.png', 'E:\\art\\b.jpg', 'D:/art/c.webp'], 'trimmed, a repeated path once');
  assert.deepEqual(send.args.image, { size: '2048x1152', quality: 'high', count: 4, output_format: 'png', background: 'transparent' });
  // One path as text is a list of one.
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'send', relay: 'this', session: 'c', text: 't', images: '/home/dev/x.png' }).args.images, ['/home/dev/x.png']);
  // Empty values are no argument.
  const empty = validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 't', images: [], image: { size: '', quality: null } });
  assert.equal(empty.ok, true, empty.error);
  assert.equal('images' in empty.args, false);
  assert.equal('image' in empty.args, false);

  // OPENAI_ONLY: what a Qwen Image session takes, so a send (whose session the
  // target knows) passes it on, and create_session with provider openai refuses it.
  const OPENAI_ONLY = true;
  const refusals = [
    [{ images: ['project/a.png'] }, /not an absolute local path/],
    [{ images: ['~/a.png'] }, /not an absolute local path/],
    [{ images: ['file:///home/dev/a.png'] }, /not an absolute local path/],
    [{ images: ['\\\\fileserver\\share\\b.png'] }, /no network paths/],
    [{ images: ['//fileserver/share/b.png'] }, /no network paths/],
    [{ images: ['\\\\?\\C:\\art\\b.png'] }, /no network paths/],
    [{ images: ['\\\\.\\pipe\\x'] }, /no network paths/],
    [{ images: ['/home/dev/a\0.png'] }, /not a path/],
    [{ images: ['/' + 'a'.repeat(REMOTE_RELAY_LIMITS.imagePathMaxChars)] }, /too long/],
    [{ images: ['/a1.png', '/a2.png', '/a3.png', '/a4.png', '/a5.png'] }, /at most 4 paths/, OPENAI_ONLY],
    [{ images: [7] }, /list of absolute file paths/],
    [{ images: { path: '/a.png' } }, /list of absolute file paths/],
    [{ image: { size: '1000x1000' } }, /^image\.size 1000x1000: both edges must be multiples of 16/, OPENAI_ONLY],
    [{ image: { size: '4096x1024' } }, /longer edge/, OPENAI_ONLY],
    [{ image: { count: 5 } }, /1 to 4/],
    [{ image: { quality: 'ultra' } }, /image\.quality must be one of/],
    [{ image: { output_format: 'gif' } }, /png, webp, jpeg/],
    [{ image: { seed: 3 } }, /image does not take: seed\. It takes: .*\(seed: a Qwen Image session only\)/, OPENAI_ONLY],
    [{ image: { quality: 'high', seed: 3 } }, /image does not take: seed|image\.quality: a Qwen Image session has no quality/],
    [{ image: '1024x1024' }, /image must be an object/],
  ];
  for (const [extra, pattern, openaiOnly] of refusals) {
    for (const base of [
      { action: 'send', relay: 'this', session: 'conv-a', text: 'go' },
      { action: 'create_session', relay: 'this', text: 'go', provider: 'openai' },
    ]) {
      const result = validateRemoteRelayToolInput({ ...base, ...extra });
      if (openaiOnly && base.action === 'send') {
        assert.equal(result.ok, true, `${JSON.stringify(extra)}: ${result.error}`);
        continue;
      }
      assert.equal(result.ok, false, JSON.stringify(extra));
      assert.equal(result.code, REMOTE_RELAY_ERROR_CODES.invalidInput);
      assert.match(result.error, pattern, JSON.stringify(extra));
    }
  }
  // Another provider, or send's Claude billing, cannot carry them.
  assert.match(validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'go', provider: 'claude', images: ['/a.png'] }).error, /provider "openai"/);
  assert.match(validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'go', provider: 'cursor', image: { size: 'auto' } }).error, /provider "openai"/);
  assert.match(validateRemoteRelayToolInput({ action: 'send', relay: 'this', session: 'c', text: 'go', provider: 'claude-api', images: ['/a.png'] }).error, /not with provider/);
  // Without a provider the target's own (or the default) decides: the relay checks the model.
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'go', images: ['/a.png'] }).ok, true);

  const update = validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', image: { quality: 'MEDIUM', size: 'auto' } });
  assert.equal(update.ok, true, update.error);
  assert.deepEqual(update.args, { relay: 'this', session: 'conv-a', image: { quality: 'medium', size: 'auto' } });
  assert.ok(REMOTE_RELAY_SESSION_SETTINGS.includes('image'));
  assert.match(validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', image: { count: 0 } }).error, /1 to 4/);
  assert.match(validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', image: {} }).error, /at least one setting/);
  assert.match(validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', images: ['/a.png'] }).error, /update_session does not take: images/);

  // Other actions name them in ignored.
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'read_session', relay: 'this', session: 'c', images: ['/a.png'] }).ignored, ['images']);

  const properties = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties;
  assert.equal(properties.images.maxItems, REMOTE_RELAY_LIMITS.imagesMax);
  assert.deepEqual(Object.keys(properties.image.properties), ['size', 'quality', 'count', 'output_format', 'background', 'prompt_extend_mode', 'seed', 'preset']);
  assert.equal(properties.images.maxItems, 10, 'the most any image session takes (Qwen Image)');
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /images \[\{path, width, height, mime\}\]/);
});

test('image.preset: a turn names a preset by its shape alone; update_session takes none', () => {
  const send = validateRemoteRelayToolInput({
    action: 'send', relay: 'this', session: 'conv-a', text: 'a harbour at dusk',
    image: { preset: '  Wallpaper   4K ', quality: 'Medium' },
  });
  assert.equal(send.ok, true, send.error);
  // The name cleaned (trimmed, single spaces), the fields next to it checked;
  // which preset it is, the target relay decides.
  assert.deepEqual(send.args.image, { quality: 'medium', preset: 'Wallpaper 4K' });
  const created = validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'go', provider: 'openai', image: { preset: 'Lantern sketches' } });
  assert.equal(created.ok, true, created.error);
  assert.deepEqual(created.args.image, { preset: 'Lantern sketches' }, 'a name this relay does not know is the target\'s to judge');
  // An empty preset is no preset.
  const blank = validateRemoteRelayToolInput({ action: 'send', relay: 'this', session: 'c', text: 't', image: { preset: '  ', size: 'auto' } });
  assert.deepEqual(blank.args.image, { size: 'auto' });
  assert.equal('image' in validateRemoteRelayToolInput({ action: 'send', relay: 'this', session: 'c', text: 't', image: { preset: null } }).args, false);

  for (const [preset, pattern] of [
    ['x'.repeat(41), /^image\.preset: a preset name has at most 40 characters$/],
    [7, /^image\.preset: a preset name must be text$/],
    ['Draft\u200bsquare', /control or invisible characters/],
  ]) {
    const refused = validateRemoteRelayToolInput({ action: 'send', relay: 'this', session: 'c', text: 't', image: { preset } });
    assert.equal(refused.ok, false, String(preset));
    assert.equal(refused.code, REMOTE_RELAY_ERROR_CODES.invalidInput);
    assert.match(refused.error, pattern);
  }
  // The fields next to a preset are checked as ever.
  assert.match(validateRemoteRelayToolInput({ action: 'send', relay: 'this', session: 'c', text: 't', image: { preset: 'Sticker', count: 9 } }).error, /1 to 4/);

  const defaults = validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', image: { preset: 'Sticker', size: '1024x1024' } });
  assert.equal(defaults.ok, false);
  assert.match(defaults.error, /^image\.preset: a preset is per turn \(send, create_session\); name its fields to set defaults$/);
  // An empty one is no preset there either.
  assert.equal(validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', image: { preset: '', size: 'auto' } }).ok, true);

  const schema = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.image.properties.preset;
  assert.equal(schema.type, 'string');
  assert.equal(schema.maxLength, 40);
  assert.match(schema.description, /"Draft square", "Photo landscape", "Portrait", "Wallpaper 4K", "Sticker"/);
  assert.match(schema.description, /fields named next to it win over it/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /imagePresets/);
});

test('the project actions: permissions, no approval card, and what the text says about the commit check', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  assert.deepEqual([...contract.REMOTE_RELAY_PROJECT_ACTIONS], ['list_projects', 'read_project', 'update_project', 'update_slice', 'next_slice', 'propose_rule']);
  assert.deepEqual(
    Object.fromEntries(contract.REMOTE_RELAY_PROJECT_ACTIONS.map((action) => [action, remoteRelayActionPermission(action)])),
    { list_projects: 'read', read_project: 'read', update_project: 'full', update_slice: 'prompt', next_slice: 'read', propose_rule: 'prompt' },
  );
  for (const action of contract.REMOTE_RELAY_PROJECT_ACTIONS) {
    assert.equal(isRemoteRelayWriteAction(action), false, `${action} gets no approval card`);
    assert.ok(REMOTE_RELAY_ACTIONS.includes(action));
    assert.ok(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.action.enum.includes(action));
  }
  assert.deepEqual([...contract.REMOTE_RELAY_TRACKER_WRITE_ACTIONS], ['update_project', 'update_slice', 'owner_write']);
  assert.equal(contract.isRemoteRelayTrackerWriteAction('update_slice'), true);
  assert.equal(contract.isRemoteRelayTrackerWriteAction('read_project'), false);
  assert.ok(REMOTE_RELAY_TOOL_DESCRIPTION.includes(contract.REMOTE_RELAY_COMMIT_CHECK_LIMIT), 'the tool text states what the check proves');
  assert.ok(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.action.description.includes(contract.REMOTE_RELAY_COMMIT_CHECK_LIMIT)
    || JSON.stringify(REMOTE_RELAY_TOOL_INPUT_SCHEMA).includes(contract.REMOTE_RELAY_COMMIT_CHECK_LIMIT), 'so does the schema');
});

test('the project contract: release_claims is a peer path and a peer route; a home offline or too old has its code; the text names a claim and a conflict', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  assert.equal(contract.REMOTE_RELAY_PROJECT_PEER_PATHS.release_claims, '/api/remote-projects/release-claims');
  assert.ok(contract.REMOTE_RELAY_PEER_ROUTES.includes('POST /api/remote-projects/release-claims'));
  assert.equal(REMOTE_RELAY_ERROR_CODES.projectHomeOffline, 'PROJECT_HOME_OFFLINE');
  assert.equal(REMOTE_RELAY_ERROR_CODES.projectHomeOutdated, 'PROJECT_HOME_OUTDATED');
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /Another session's in_progress slice cannot be claimed \(PROJECT_CLAIMED names the holder\)/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /PROJECT_CONFLICT with the current slice, who changed it and when\); re-read and retry if still valid/);
});

test('the owner page from a paired relay: two peer paths and routes, never a relay_tool action; the op table leaves the home-only steps out', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  assert.equal(contract.REMOTE_RELAY_PROJECT_PEER_PATHS.owner_page, '/api/remote-projects/owner-page');
  assert.equal(contract.REMOTE_RELAY_PROJECT_PEER_PATHS.owner_write, '/api/remote-projects/owner-write');
  for (const action of ['owner_page', 'owner_write']) {
    assert.ok(contract.REMOTE_RELAY_PEER_ROUTES.includes(`POST ${contract.REMOTE_RELAY_PROJECT_PEER_PATHS[action]}`), action);
    assert.equal(REMOTE_RELAY_ACTIONS.includes(action), false, `${action} is no relay_tool action`);
    assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.action.enum.includes(action), false, `${action} is not in the schema`);
    assert.equal(remoteRelayActionPermission(action), undefined, `${action} has no action permission`);
  }
  assert.equal(contract.isRemoteRelayTrackerWriteAction('owner_write'), true);
  assert.equal(contract.isRemoteRelayTrackerWriteAction('owner_page'), false);
  const ops = contract.REMOTE_OWNER_WRITE_OPS;
  assert.ok(Object.isFrozen(ops));
  assert.equal(Object.hasOwn(ops, 'milestone.close'), false, 'closing a milestone stays home-only');
  for (const [op, permission] of Object.entries(ops)) assert.equal(permission, 'prompt', op);
  assert.ok(Object.hasOwn(ops, 'verification.answer') && Object.hasOwn(ops, 'rule_proposal.answer'));
  assert.equal(REMOTE_RELAY_ERROR_CODES.projectHomeNotPaired, 'PROJECT_HOME_NOT_PAIRED');
  assert.equal(contract.REMOTE_OWNER_LEVEL_UNSET, 'owner_level_not_set');
  assert.equal(contract.REMOTE_OWNER_WRITE_ID_MARK, 'owner:');
});

test('the project actions: no relay is left for the tool (the session\'s own project, else this relay), and the shapes are checked', () => {
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'list_projects' }), { ok: true, action: 'list_projects', args: {} });
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'next_slice', relay: 'linux-test', project: 'garden' }),
    { ok: true, action: 'next_slice', args: { relay: 'linux-test', project: 'garden' } }, 'the relay check is the tool\'s');
  const refused = [
    [{ action: 'read_project' }, /needs project/],
    [{ action: 'update_project', project: 'garden' }, /needs something to do/],
    [{ action: 'update_project', project: 'garden', create: true }, /create needs name/],
    [{ action: 'update_project', project: 'garden', slices: { order: ['s1'] } }, /slices\.order needs slices\.milestone/],
    [{ action: 'update_project', project: 'garden', milestones: { add: [{ key: 'm1' }] } }, /milestones\.add\[0\]\.title is required/],
    [{ action: 'update_project', project: 'garden', milestones: 'm1' }, /milestones must be an object/],
    [{ action: 'update_slice', project: 'garden' }, /needs slice/],
    [{ action: 'update_slice', project: 'garden', slice: 's1' }, /needs something to do/],
    [{ action: 'update_slice', project: 'garden', slice: 's1', note: 'why' }, /note goes with state.*Nothing was changed/],
    [{ action: 'update_slice', project: 'garden', slice: 's1', commit: 'abc', check_note: 'ok' }, /commit, check_note go with state/],
    [{ action: 'update_slice', project: 'garden', slice: 's1', state: 'finished' }, /state must be one of/],
    [{ action: 'update_slice', project: 'garden', slice: 's1', link: { kind: 'ftp', ref: 'x' } }, /link\.kind must be one of/],
    [{ action: 'update_slice', project: 'garden', slice: 's1', link: { kind: 'url' } }, /link needs kind and ref/],
  ];
  for (const [input, error] of refused) {
    const result = validateRemoteRelayToolInput(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.error, error, JSON.stringify(input));
  }
  // The scheme of a url link is the service's to check (http or https only,
  // project-service.mjs): the contract passes the link on as it came.
  assert.equal(validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', link: { kind: 'url', ref: 'javascript:void(0)' } }).ok, true);
});

test('update_project takes milestones.park and unpark as lists of text, each at most orderMax long', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  const max = contract.REMOTE_RELAY_PROJECT_LIMITS.orderMax;
  const parked = validateRemoteRelayToolInput({ action: 'update_project', project: 'garden', milestones: { park: [' m2 ', ''], unpark: ['m3'] } });
  assert.equal(parked.ok, true, parked.error);
  assert.equal(parked.ignored, undefined);
  assert.deepEqual(parked.args, { project: 'garden', milestones: { park: ['m2'], unpark: ['m3'] } });
  const refused = [
    [{ milestones: { park: 'm2' } }, /milestones\.park must be a list of text/],
    [{ milestones: { unpark: [3] } }, /milestones\.unpark must be a list of text/],
    [{ milestones: { park: Array.from({ length: max + 1 }, (_, index) => `m${index}`) } }, new RegExp(`milestones\\.park lists at most ${max}`)],
    [{ milestones: { unpark: Array.from({ length: max + 1 }, (_, index) => `m${index}`) } }, new RegExp(`milestones\\.unpark lists at most ${max}`)],
  ];
  for (const [input, error] of refused) {
    const result = validateRemoteRelayToolInput({ action: 'update_project', project: 'garden', ...input });
    assert.equal(result.ok, false, JSON.stringify(input).slice(0, 80));
    assert.match(result.error, error);
  }
  const schema = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.milestones.properties;
  for (const field of ['park', 'unpark']) {
    assert.deepEqual([schema[field].type, schema[field].items.type, schema[field].maxItems], ['array', 'string', max], field);
  }
  assert.ok(contract.REMOTE_RELAY_PROJECT_ERROR_CODES.includes('PROJECT_MILESTONE_PARKED'));
  assert.match(contract.AGENT_RIGHT_DESCRIPTIONS.milestones, /park/);
});

test('update_project takes milestones.update: milestone required with key, title or goal; "" clears the goal; unknown fields named', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  const max = contract.REMOTE_RELAY_PROJECT_LIMITS.addMax;
  const updated = validateRemoteRelayToolInput({
    action: 'update_project',
    project: 'garden',
    milestones: { update: [{ milestone: ' m1 ', key: 'beds', title: 'Beds', state: 'closed' }, { milestone: 'm2', goal: '  ' }] },
  });
  assert.equal(updated.ok, true, updated.error);
  assert.deepEqual(updated.args, { project: 'garden', milestones: { update: [{ milestone: 'm1', key: 'beds', title: 'Beds' }, { milestone: 'm2', goal: '' }] } });
  assert.deepEqual(updated.ignored, ['milestones.update[0].state']);
  const refused = [
    [{ milestones: { update: [{ key: 'beds' }] } }, /milestones\.update\[0\]\.milestone is required/],
    [{ milestones: { update: [{ milestone: 'm1' }] } }, /milestones\.update\[0\] needs key, title or goal/],
    [{ milestones: { update: [{ milestone: 'm1', title: '' }] } }, /milestones\.update\[0\] needs key, title or goal/],
    [{ milestones: { update: { milestone: 'm1' } } }, /milestones\.update must be a list of objects/],
    [{ milestones: { update: Array.from({ length: max + 1 }, (_, index) => ({ milestone: `m${index}`, title: 'x' })) } }, new RegExp(`milestones\\.update takes at most ${max}`)],
  ];
  for (const [input, error] of refused) {
    const result = validateRemoteRelayToolInput({ action: 'update_project', project: 'garden', ...input });
    assert.equal(result.ok, false, JSON.stringify(input).slice(0, 80));
    assert.match(result.error, error);
  }
  const schema = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.milestones.properties.update;
  assert.deepEqual([schema.type, schema.maxItems, schema.items.required], ['array', max, ['milestone']]);
  assert.deepEqual(Object.keys(schema.items.properties), ['milestone', 'key', 'title', 'goal', 'version']);
  assert.match(contract.REMOTE_RELAY_TOOL_DESCRIPTION, /milestones \{add, update, order\}/);
});

test('update_slice takes append_note as text, alone or with a state or link, never with notes', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  const appended = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', append_note: ' Checked. ' });
  assert.equal(appended.ok, true, appended.error);
  assert.deepEqual(appended.args, { project: 'garden', slice: 's1', append_note: 'Checked.' });
  assert.equal(validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', state: 'in_progress', append_note: 'Taking it.' }).ok, true);
  for (const [input, error] of [
    [{ notes: 'All new', append_note: 'More' }, /notes \(replaces them\) or append_note \(adds a paragraph\), not both/],
    [{ append_note: 3 }, /append_note must be text/],
    [{ append_note: '  ' }, /needs something to do: state, notes, append_note, link, merged, target_branch, milestone or depends_on/],
  ]) {
    const result = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', ...input });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.error, error);
  }
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.append_note.type, 'string');
  assert.match(contract.REMOTE_RELAY_TOOL_DESCRIPTION, /append_note adds a dated, signed paragraph/);
});

test('update_slice takes milestone (and after with it) to move the slice; after alone is refused', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  const moved = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', milestone: ' m2 ', after: 'p1', version: 4 });
  assert.equal(moved.ok, true, moved.error);
  assert.deepEqual(moved.args, { project: 'garden', slice: 's1', milestone: 'm2', after: 'p1', version: 4 });
  assert.equal(moved.ignored, undefined);
  assert.equal(validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', milestone: 'm2', state: 'ready' }).ok, true);
  for (const [input, error] of [
    [{ after: 'p1' }, /after goes with milestone.*Nothing was changed/],
    [{ milestone: 7 }, /milestone must be text/],
  ]) {
    const result = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', ...input });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.error, error);
  }
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.after.type, 'string');
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.milestone.description, /update_slice: move the slice to this milestone/);
  assert.match(contract.REMOTE_RELAY_TOOL_DESCRIPTION, /milestone \(after\?\) moves the slice to another milestone/);
});

test('update_slice takes depends_on as a list of keys or ids: trimmed, deduped, [] kept; a blank entry is refused; null is not given', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  const set = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's2', depends_on: [' s1 ', 's1', 'slc_abc'], version: 3 });
  assert.equal(set.ok, true, set.error);
  assert.deepEqual(set.args, { project: 'garden', slice: 's2', depends_on: ['s1', 'slc_abc'], version: 3 });
  assert.equal(set.ignored, undefined);
  const cleared = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's2', depends_on: [] });
  assert.equal(cleared.ok, true, cleared.error);
  assert.deepEqual(cleared.args, { project: 'garden', slice: 's2', depends_on: [] });
  const withState = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's2', state: 'ready', depends_on: null });
  assert.deepEqual(withState.args, { project: 'garden', slice: 's2', state: 'ready' });
  for (const [input, error] of [
    [{ depends_on: 's1' }, /depends_on must be a list of slices of the project/],
    [{ depends_on: ['s1', 4] }, /depends_on must be a list of slices of the project/],
    // A blank entry never clears the list: [""] is refused, not taken as [].
    [{ depends_on: [''] }, /a blank one is refused \(\[\] removes them all\)\. Nothing was changed\./],
    [{ depends_on: ['  '] }, /a blank one is refused/],
    [{ depends_on: ['s1', ' '], state: 'ready' }, /a blank one is refused/],
    [{ depends_on: null }, /needs something to do/],
  ]) {
    const result = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's2', ...input });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.error, error);
  }
  const schema = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.depends_on;
  assert.deepEqual([schema.type, schema.items.type], ['array', 'string']);
  assert.match(schema.description, /^update_slice: the slices it depends on/);
  assert.match(contract.REMOTE_RELAY_TOOL_DESCRIPTION, /depends_on \(right to plan\) replaces its dependencies.*a blank entry or a cycle is refused before any part of the call is made; it is set before state\./);
  assert.ok(contract.REMOTE_RELAY_ACTION_ARGUMENTS.update_slice.includes('depends_on'));
});

test('update_slice takes merged {commit}, alone or with notes or a link, never with state', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  const commit = 'a'.repeat(40);
  const marked = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', merged: { commit: ` ${commit} ` } });
  assert.equal(marked.ok, true, marked.error);
  assert.deepEqual(marked.args, { project: 'garden', slice: 's1', merged: { commit } });
  const extra = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', merged: { commit, branch: 'main' } });
  assert.equal(extra.ok, true, extra.error);
  assert.deepEqual(extra.ignored, ['merged.branch']);
  for (const [input, error] of [
    [{ merged: 'abc' }, /merged must be an object: \{commit\}/],
    [{ merged: { commit: 3 } }, /merged\.commit must be text/],
    [{ merged: { branch: 'main' } }, /merged needs commit/],
    [{ state: 'verified', check_note: 'x', commit, merged: { commit } }, /merged goes without state/],
  ]) {
    const result = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', ...input });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.error, error);
  }
  const schema = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.merged;
  assert.deepEqual([schema.type, schema.required, Object.keys(schema.properties)], ['object', ['commit'], ['commit']]);
  assert.match(contract.REMOTE_RELAY_TOOL_DESCRIPTION, /merged \{commit\} marks the slice merged into the target branch/);
});

test('read_project takes view full or compact and, with compact, states as slice states', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  const compact = validateRemoteRelayToolInput({ action: 'read_project', project: 'garden', view: 'Compact', states: ['ready', 'IN_PROGRESS', 'ready'], milestone: 'm1' });
  assert.equal(compact.ok, true, compact.error);
  assert.deepEqual(compact.args, { project: 'garden', milestone: 'm1', view: 'compact', states: ['ready', 'in_progress'] });
  assert.equal(compact.ignored, undefined);
  const full = validateRemoteRelayToolInput({ action: 'read_project', project: 'garden', view: 'full' });
  assert.deepEqual(full.args, { project: 'garden' });
  for (const [input, error] of [
    [{ view: 'short' }, /view must be one of: full, compact/],
    [{ states: ['ready'] }, /states goes with view "compact"/],
    [{ view: 'full', states: ['ready'] }, /states goes with view "compact"/],
    [{ view: 'compact', states: ['done'] }, /states lists slice states/],
    [{ view: 'compact', states: 'ready' }, /states must be a list of text/],
  ]) {
    const result = validateRemoteRelayToolInput({ action: 'read_project', project: 'garden', ...input });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.error, error);
  }
  const schema = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties;
  assert.deepEqual(schema.view.enum, ['full', 'compact']);
  assert.deepEqual(schema.states.items.enum, [...contract.REMOTE_RELAY_SLICE_STATES]);
  assert.match(contract.REMOTE_RELAY_TOOL_DESCRIPTION, /read_project \{project, milestone\?, view\?, states\?, slice\?\}/);
  assert.match(contract.REMOTE_RELAY_TOOL_DESCRIPTION, /sizeNote/);
});

test('read_project takes slice alone: not with view, states or milestone', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  const one = validateRemoteRelayToolInput({ action: 'read_project', project: 'garden', slice: ' s1 ' });
  assert.equal(one.ok, true, one.error);
  assert.deepEqual(one.args, { project: 'garden', slice: 's1' });
  assert.equal(one.ignored, undefined);
  for (const [input, named] of [[{ view: 'compact' }, 'view'], [{ view: 'full' }, 'view'], [{ milestone: 'm1' }, 'milestone'], [{ view: 'compact', states: ['ready'], milestone: 'm1' }, 'view, states, milestone']]) {
    const result = validateRemoteRelayToolInput({ action: 'read_project', project: 'garden', slice: 's1', ...input });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(result.error, `read_project with slice reads that one slice and takes no ${named}: leave ${named.includes(',') ? 'them' : 'it'} out, or read without slice`);
  }
  assert.match(contract.REMOTE_RELAY_TOOL_DESCRIPTION, /slice \(key or id\) answers that one slice in full/);
  assert.match(contract.REMOTE_RELAY_TOOL_DESCRIPTION, /per slice its key, title, state, version, claimer/);
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.slice.description, /read_project: read only this slice/);
});

test('update_project takes slices.move: slice and milestone required, after optional, at most addMax, unknown fields named and dropped', async () => {
  const contract = await import('./remote-relay-contract.mjs');
  const max = contract.REMOTE_RELAY_PROJECT_LIMITS.addMax;
  const moved = validateRemoteRelayToolInput({ action: 'update_project', project: 'garden', slices: { move: [{ slice: ' s2 ', milestone: 'm2', after: 's1', state: 'ready' }, { slice: 's3', milestone: 'later' }] } });
  assert.equal(moved.ok, true, moved.error);
  assert.deepEqual(moved.args, { project: 'garden', slices: { move: [{ slice: 's2', milestone: 'm2', after: 's1' }, { slice: 's3', milestone: 'later' }] } });
  assert.deepEqual(moved.ignored, ['slices.move[0].state']);
  // An empty list is nothing to do, as an empty slices.add is.
  assert.match(validateRemoteRelayToolInput({ action: 'update_project', project: 'garden', slices: { move: [] } }).error, /needs something to do/);
  const beside = validateRemoteRelayToolInput({ action: 'update_project', project: 'garden', slices: { move: [], add: [{ milestone: 'm1', key: 's9', title: 'Nine' }] } });
  assert.deepEqual([beside.ok, beside.args.slices.move], [true, undefined]);
  const refused = [
    [{ slices: { move: { slice: 's1', milestone: 'm2' } } }, /slices\.move must be a list of objects/],
    [{ slices: { move: ['s1'] } }, /slices\.move must be a list of objects/],
    [{ slices: { move: [{ milestone: 'm2' }] } }, /slices\.move\[0\]\.slice is required/],
    [{ slices: { move: [{ slice: 's1' }] } }, /slices\.move\[0\]\.milestone is required/],
    [{ slices: { move: [{ slice: 's1', milestone: 7 }] } }, /slices\.move\[0\]\.milestone/],
    [{ slices: { move: Array.from({ length: max + 1 }, (_, index) => ({ slice: `s${index}`, milestone: 'm2' })) } }, new RegExp(`slices\\.move takes at most ${max}`)],
  ];
  for (const [input, error] of refused) {
    const result = validateRemoteRelayToolInput({ action: 'update_project', project: 'garden', ...input });
    assert.equal(result.ok, false, JSON.stringify(input).slice(0, 80));
    assert.match(result.error, error);
  }
  const schema = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.slices.properties.move;
  assert.deepEqual([schema.type, schema.maxItems, schema.items.required], ['array', max, ['slice', 'milestone']]);
  assert.deepEqual(Object.keys(schema.items.properties).sort(), ['after', 'milestone', 'slice', 'version']);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /moves slices to another milestone of the project \(move \[\{slice, milestone, after\?\}\]/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /after a move in the same call, order lists that milestone's slices as they are after the move/);
});

test('the project actions name what they do not take, top level and inside lists, and hand none of it on', () => {
  const crafted = { actor: { kind: 'person' }, rights: ['projects'], lineage: ['c-owner'], commitCheck: { status: 'ok' } };
  const result = validateRemoteRelayToolInput({
    action: 'update_project',
    project: 'garden',
    ...crafted,
    milestones: { add: [{ key: 'm1', title: 'Beds', actor: 'person' }], rights: ['milestones'] },
    slices: { add: [{ milestone: 'm1', key: 's1', title: 'Soil', commitCheck: { status: 'ok' } }] },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.ignored.sort(), ['actor', 'commitCheck', 'lineage', 'milestones.add[0].actor', 'milestones.rights', 'rights', 'slices.add[0].commitCheck'].sort());
  assert.deepEqual(result.args, {
    project: 'garden',
    milestones: { add: [{ key: 'm1', title: 'Beds' }] },
    slices: { add: [{ milestone: 'm1', key: 's1', title: 'Soil' }] },
  });
  const slice = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', state: 'verified', check_note: 'ok', ...crafted, link: { kind: 'url', ref: 'https://example.com', actor: 'x' } });
  assert.equal(slice.ok, true);
  assert.deepEqual(slice.ignored.sort(), ['actor', 'commitCheck', 'lineage', 'link.actor', 'rights'].sort());
  for (const key of Object.keys(crafted)) assert.equal(slice.args[key], undefined, key);
  assert.equal(slice.args.link.actor, undefined);
});

test('update_project takes a proposed repository: repo and branch together, as text', () => {
  const both = validateRemoteRelayToolInput({ action: 'update_project', project: 'alpha', repo: 'https://example.com/demo.git', branch: 'main' });
  assert.equal(both.ok, true);
  assert.deepEqual([both.args.repo, both.args.branch], ['https://example.com/demo.git', 'main']);
  assert.equal(both.ignored, undefined, 'no longer ignored');
  const withCreate = validateRemoteRelayToolInput({ action: 'update_project', project: 'alpha', create: true, name: 'Alpha', repo: 'git@example.com:example-org/demo.git', branch: 'main' });
  assert.equal(withCreate.ok, true);
  for (const half of [{ repo: 'https://example.com/demo.git' }, { branch: 'main' }]) {
    const out = validateRemoteRelayToolInput({ action: 'update_project', project: 'alpha', ...half });
    assert.equal(out.ok, false, JSON.stringify(half));
    assert.match(out.error, /repo and branch together/);
  }
  const wrong = validateRemoteRelayToolInput({ action: 'update_project', project: 'alpha', repo: 7, branch: 'main' });
  assert.equal(wrong.ok, false);
});

test('no relay_tool argument decides a repository proposal', () => {
  const out = validateRemoteRelayToolInput({ action: 'update_project', project: 'alpha', repo: 'https://example.com/demo.git', branch: 'main', decision: 'confirm', confirm: true });
  assert.equal(out.ok, true);
  assert.deepEqual([...out.ignored].sort(), ['confirm', 'decision']);
});

test('the tool description tells an agent to propose the repository when it creates a project', () => {
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /create:true[^.]*repo and branch/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /the owner confirms/);
});

test('the repo and branch descriptions name update_project, its full URL and that only the owner makes it active', () => {
  const { repo, branch } = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties;
  assert.match(repo.description, /update_project: [^.]*propos/);
  assert.match(repo.description, /full URL/);
  assert.match(repo.description, /not owner\/repo/, 'create_session takes owner/repo; update_project does not');
  assert.match(repo.description, /owner confirms/);
  assert.match(branch.description, /update_project: /);
  // The create_session and update_slice lines stay.
  assert.match(repo.description, /claude-cloud/);
  assert.match(branch.description, /update_slice with state implemented/);
});

test('browser: op, tab, args as given, the timeout clamped, a link id; anything else ignored', () => {
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'browser', relay: 'this', op: 'Screenshot', tab: '12' }), {
    ok: true,
    action: 'browser',
    args: { relay: 'this', op: 'screenshot', tab: 12, timeout_ms: BROWSER_OP_TIMEOUT_DEFAULT_MS },
  });
  const args = { selector: '#app', depth: 2, nested: { a: [1] } };
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'browser', relay: 'relay-a', op: 'dom', tab: 3, args, timeout_ms: 999_999, browser_link: ' bl_x ' }).args,
    { relay: 'relay-a', op: 'dom', tab: 3, args, timeout_ms: BROWSER_OP_TIMEOUT_MAX_MS, browser_link: 'bl_x' });
  assert.equal(validateRemoteRelayToolInput({ action: 'browser', relay: 'this', op: 'tabs', timeout_ms: 5 }).args.timeout_ms, BROWSER_OP_TIMEOUT_MIN_MS);
  assert.match(validateRemoteRelayToolInput({ action: 'browser', relay: 'this' }).error, /browser needs op, one of: status, tabs/);
  assert.match(validateRemoteRelayToolInput({ action: 'browser', relay: 'this', op: 'drive' }).error, /needs op/);
  assert.match(validateRemoteRelayToolInput({ action: 'browser', op: 'tabs' }).error, /browser needs relay/);
  assert.match(validateRemoteRelayToolInput({ action: 'browser', relay: 'this', op: 'dom', tab: 1.5 }).error, /tab must be a tabId/);
  assert.match(validateRemoteRelayToolInput({ action: 'browser', relay: 'this', op: 'dom', tab: -1 }).error, /tab must be a tabId/);
  assert.match(validateRemoteRelayToolInput({ action: 'browser', relay: 'this', op: 'eval', args: ['1+1'] }).error, /args must be an object/);
  assert.match(validateRemoteRelayToolInput({ action: 'browser', relay: 'this', op: 'eval', args: 'x' }).error, /args must be an object/);
  assert.match(validateRemoteRelayToolInput({ action: 'browser', relay: 'this', op: 'tabs', timeout_ms: 'soon' }).error, /timeout_ms must be/);
  assert.deepEqual(validateRemoteRelayToolInput({ action: 'browser', relay: 'this', op: 'tabs', session: 'conv-a', text: 'hi' }).ignored, ['session', 'text']);
});

test('browser: full permission, the relay\'s refusal codes, its schema properties and a summary line', () => {
  assert.equal(REMOTE_RELAY_ACTION_PERMISSION.browser, 'full');
  assert.deepEqual(REMOTE_RELAY_ACTION_ARGUMENTS.browser, ['op', 'tab', 'args', 'timeout_ms', 'browser_link']);
  for (const code of Object.values(BROWSER_ERROR_CODES)) assert.ok(Object.values(REMOTE_RELAY_ERROR_CODES).includes(code), code);
  const { properties } = REMOTE_RELAY_TOOL_INPUT_SCHEMA;
  assert.deepEqual(properties.op.enum, [...BROWSER_OP_NAMES]);
  assert.equal(properties.tab.type, 'integer');
  assert.equal(properties.args.type, 'object');
  assert.deepEqual([properties.timeout_ms.minimum, properties.timeout_ms.maximum], [BROWSER_OP_TIMEOUT_MIN_MS, BROWSER_OP_TIMEOUT_MAX_MS]);
  assert.equal(properties.browser_link.type, 'string');
  assert.equal(properties.link.type, 'object', 'update_slice keeps its link');
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /Browser: browser \{relay, op, tab\?, args\?, timeout_ms\?, browser_link\?\}/);
  for (const code of Object.values(BROWSER_ERROR_CODES)) assert.ok(REMOTE_RELAY_TOOL_DESCRIPTION.includes(code), code);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /image \{path, width, height, mime, bytes\}: a file on the relay you run on/);
  assert.equal(summarizeRemoteRelayCall({ action: 'browser', relay: 'relay-a', op: 'screenshot', tab: 4 }), 'browser screenshot on relay-a, tab 4');
  assert.equal(summarizeRemoteRelayCall({ action: 'browser', relay: 'this', op: 'tabs' }), 'browser tabs on this');
});

test('read_pipeline and update_pipeline with script: one script of the pipeline; its refusals change nothing', () => {
  const validate = (input) => validateRemoteRelayToolInput(input);
  assert.deepEqual(validate({ action: 'read_pipeline', pipeline: 'demo', script: ' room.py ', rev: 2 }).args, { relay: 'this', pipeline: 'demo', script: 'room.py', rev: 2 });
  assert.deepEqual(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', version: 3, text: 'print(1)\n', note: 'n' }),
    { ok: true, action: 'update_pipeline', args: { relay: 'this', pipeline: 'demo', script: 'room.py', version: 3, note: 'n', text: 'print(1)\n' } });
  assert.deepEqual(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', create: true }).args, { relay: 'this', pipeline: 'demo', script: 'room.py', create: true });
  assert.equal(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', version: 3, name: 'hall.py' }).args.name, 'hall.py');
  assert.equal(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', version: 3, delete: true }).args.delete, true);
  assert.equal(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', version: 3, revert: 1 }).args.revert, 1);
  // Providers that send every property empty: no argument.
  assert.equal(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', version: 3, text: 'x', name: '', state: '', revert: null }).ok, true);
  assert.deepEqual(validate({ action: 'update_pipeline', pipeline: 'demo', version: 3, text: 'x', script: '' }).args, { relay: 'this', pipeline: 'demo', version: 3, text: 'x' });

  assert.match(validate({ action: 'update_pipeline', pipeline: 'demo', version: 3, name: 'hall.py' }).error, /name goes with script/);
  assert.match(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', version: 3, state: 'active' }).error, /takes no state/);
  assert.match(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', text: 'x' }).error, /needs version \(the script's version/);
  assert.match(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', version: 3 }).error, /needs something to do/);
  assert.match(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', version: 3, text: 'x', delete: true }).error, /one thing per call, not text and delete/);
  assert.match(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', version: 3, name: 'b', revert: 1 }).error, /one thing per call, not name and revert/);
  assert.match(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', create: true, version: 1 }).error, /takes no version/);
  assert.match(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', create: true, delete: true }).error, /takes text \(its code\) and note only/);
  assert.match(validate({ action: 'update_pipeline', script: 'room.py', version: 1, text: 'x' }).error, /needs pipeline/);
  assert.match(validate({ action: 'update_pipeline', pipeline: 'demo', script: 'room.py', version: 1, text: 7 }).error, /text must be a string: the whole code of the script/);

  assert.deepEqual(REMOTE_RELAY_ACTION_ARGUMENTS.read_pipeline, ['pipeline', 'script', 'view', 'rev', 'before']);
  assert.deepEqual(REMOTE_RELAY_ACTION_ARGUMENTS.update_pipeline, ['pipeline', 'script', 'create', 'text', 'name', 'state', 'delete', 'revert', 'note', 'version']);
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.script.type, 'string');
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.script.description, /0\.9\.46 or later/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /update_pipeline \{pipeline, script, version, text\? \| name\? \| revert\? \| delete\?, note\?\}/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /read_pipeline \{pipeline, script, rev\?, before\?\}/);
});

test('tools on create_session and update_session: a map of tool keys (true, false, null) or "default"; anything else refused', () => {
  assert.ok(REMOTE_RELAY_ACTION_ARGUMENTS.create_session.includes('tools'));
  assert.ok(REMOTE_RELAY_SESSION_SETTINGS.includes('tools'));
  const update = (tools) => validateRemoteRelayToolInput({ action: 'update_session', relay: 'this', session: 'conv-a', tools });
  const create = (tools) => validateRemoteRelayToolInput({ action: 'create_session', relay: 'this', text: 'Go', tools });
  assert.deepEqual(update({ relay_tool: false, preview: null, 'builtin.shell': true }).args.tools, { relay_tool: false, preview: null, 'builtin.shell': true });
  assert.equal(update(' Default ').args.tools, 'default');
  assert.deepEqual(create({ preview: false }).args.tools, { preview: false });
  assert.equal(create('default').args.tools, 'default');
  // Not named, or an empty map: no tools.
  assert.equal(Object.hasOwn(create(undefined).args, 'tools'), false);
  assert.equal(Object.hasOwn(create({}).args, 'tools'), false);
  assert.match(update({}).error, /update_session needs at least one setting/);
  for (const tools of [{ shell: false }, { preview: 'off' }, { preview: 1 }, 'all', ['preview'], true]) {
    for (const check of [update, create]) {
      const refused = check(tools);
      assert.equal(refused.ok, false, JSON.stringify(tools));
      assert.equal(refused.code, REMOTE_RELAY_ERROR_CODES.invalidInput);
    }
  }
  assert.match(update({ shell: false }).error, /unknown tool key "shell"; known keys: relay_tool, preview, builtin\.shell/);
  // The output is what the check takes again (the worker's tool and the relay both run it).
  const once = update({ preview: null, relay_tool: false }).args;
  assert.deepEqual(update(once.tools).args.tools, once.tools);
});

test('the schema and the description name tools, the ceiling and the older-peer warning', () => {
  const property = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.tools;
  assert.equal(property.type, 'object');
  assert.match(property.description, /relay_tool, preview, builtin\.shell, builtin\.edit, builtin\.read, builtin\.web, builtin\.subagents, builtin\.skills/);
  assert.match(property.description, /"default"/);
  assert.match(property.description, /TOOL_ABOVE_DEFAULT/);
  assert.match(property.description, /toolKeys.*toolsWarning/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /tools \(create_session, update_session\) turns the session's tools on or off within the target relay's defaults, never above them \(TOOL_ABOVE_DEFAULT\); list_sessions and read_session show tools when one is off\./);
});

test('keepAwake: update_session takes it as a boolean, other actions do not; the schema and the text explain it', () => {
  const on = validateRemoteRelayToolInput({ action: 'update_session', relay: 'linux-test', session: 's', keepAwake: true });
  assert.equal(on.ok, true);
  assert.equal(on.args.keepAwake, true);
  assert.equal(validateRemoteRelayToolInput({ action: 'update_session', relay: 'linux-test', session: 's', keepAwake: 'false' }).args.keepAwake, false);
  assert.equal(validateRemoteRelayToolInput({ action: 'update_session', relay: 'linux-test', session: 's', keepAwake: 'soon' }).ok, false);
  assert.equal(validateRemoteRelayToolInput({ action: 'send', relay: 'linux-test', session: 's', text: 'x', keepAwake: true }).ignored?.includes('keepAwake'), true);
  assert.equal(validateRemoteRelayToolInput({ action: 'create_session', relay: 'linux-test', text: 'x', keepAwake: true }).ok, false, 'create_session refuses it');
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.keepAwake.type, 'boolean');
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /keepAwake:true keeps the session's worker running when the relay stops idle workers \(Settings\); list_sessions and read_session show it/);
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /session_idle_stopped \(the relay stopped the session's idle worker; it wakes on its next message\), only when named in events/);
});

test('the MCP family: five actions, list reads, the writes are full; update_mcp_server refuses what it does not take', async () => {
  const { REMOTE_RELAY_MCP_ACTIONS, REMOTE_RELAY_MCP_WRITE_ACTIONS } = await import('./remote-relay-mcp-args.mjs');
  assert.deepEqual([...REMOTE_RELAY_MCP_ACTIONS], ['list_mcp_servers', 'update_mcp_server', 'test_mcp_server', 'accept_mcp_tools', 'set_secret']);
  assert.deepEqual([...REMOTE_RELAY_MCP_WRITE_ACTIONS], ['update_mcp_server', 'test_mcp_server', 'accept_mcp_tools', 'set_secret']);
  assert.deepEqual(REMOTE_RELAY_MCP_ACTIONS.map((action) => REMOTE_RELAY_ACTION_PERMISSION[action]), ['read', 'full', 'full', 'full', 'full']);
  const check = (input) => validateRemoteRelayToolInput(input);
  assert.equal(check({ action: 'list_mcp_servers' }).args.relay, 'this');
  for (const bad of [
    { action: 'update_mcp_server', server: 'docs' },
    { action: 'update_mcp_server', config: { title: 'Docs' } },
    { action: 'update_mcp_server', server: 'docs', create: true, delete: true },
    { action: 'update_mcp_server', server: 'docs', create: true, version: 3, config: { title: 'Docs' } },
    { action: 'update_mcp_server', server: 'docs', delete: true, config: { title: 'Docs' } },
    { action: 'update_mcp_server', server: 'docs', config: { agentsMayManage: true } },
    { action: 'update_mcp_server', server: 'docs', config: { agents_may_add_stdio: true } },
    { action: 'update_mcp_server', server: 'docs', config: { stdio: true } },
    { action: 'update_mcp_server', server: 'docs', config: { title: 'Docs' }, agents_may_manage: true },
    { action: 'accept_mcp_tools', server: 'docs', tools_hash: 'short' },
    { action: 'accept_mcp_tools', server: 'docs' },
    { action: 'test_mcp_server' },
  ]) assert.equal(check(bad).ok, false, JSON.stringify(bad));
  assert.equal(check({ action: 'accept_mcp_tools', server: 'docs', tools_hash: 'A'.repeat(64) }).args.tools_hash, 'a'.repeat(64));
});

test('set_secret\'s activity line names the secret, never its value', () => {
  const value = 'oar_test_value_line_01';
  assert.equal(summarizeRemoteRelayCall({ action: 'set_secret', relay: 'this', name: 'DEMO_TOKEN', value }), 'set_secret → this: DEMO_TOKEN = [secret DEMO_TOKEN]');
  assert.equal(summarizeRemoteRelayCall({ action: 'set_secret', relay: 'this', name: 'DEMO_TOKEN', value_file: '/home/dev/work/t' }), 'set_secret → this: DEMO_TOKEN = [secret DEMO_TOKEN] from a file');
  assert.equal(summarizeRemoteRelayCall({ action: 'set_secret', relay: 'this', name: 'DEMO_TOKEN', delete: true }), 'set_secret → this: DEMO_TOKEN (delete)');
  // Even a value sent as text is never quoted.
  assert.equal(summarizeRemoteRelayCall({ action: 'set_secret', relay: 'this', name: 'DEMO_TOKEN', value, text: value }).includes(value), false);
});

test('update_slice takes repo as external evidence with a state and commit or with merged; alone, with another state or without commit it is refused', () => {
  const commit = 'e'.repeat(39) + '7';
  const repo = 'https://example.com/acme/tool.git';
  const booked = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', state: 'verified', commit, repo, branch: 'main', check_note: 'ran its tests' });
  assert.equal(booked.ok, true, booked.error);
  assert.equal(booked.args.repo, repo);
  const merged = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', merged: { commit }, repo: 'acme-tool', branch: 'main', check_note: 'live there' });
  assert.equal(merged.ok, true, merged.error);
  assert.deepEqual([merged.args.repo, merged.args.branch, merged.args.check_note], ['acme-tool', 'main', 'live there']);
  for (const [input, error] of [
    [{ repo }, /repo \(external evidence\) goes with state implemented or verified and commit, or with merged/],
    [{ repo, notes: 'x' }, /repo \(external evidence\) goes with state implemented or verified and commit, or with merged/],
    [{ repo, state: 'ready', commit }, /repo \(external evidence\) goes with state implemented or verified and commit, or with merged/],
    [{ repo, state: 'verified', check_note: 'x' }, /needs commit/],
  ]) {
    const result = validateRemoteRelayToolInput({ action: 'update_slice', project: 'garden', slice: 's1', ...input });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.error, error);
  }
});

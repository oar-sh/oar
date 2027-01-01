import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn, escapeRe } from './i18n-test-helper.mjs';
import { JSDOM } from 'jsdom';

import {
  ORIGIN_TITLE_MAX,
  ORIGIN_TITLE_MAX_SIDEBAR,
  conversationHeaderOriginShortText,
  conversationOriginInfo,
  isLocalAgentOrigin,
  localAgentOriginModel,
  normalizeRemoteOrigin,
  remoteOriginBadgeText,
  remoteOriginLink,
  renderConversationHeaderOriginHtml,
  renderRemoteOriginBadgeHtml,
  truncateOriginTitle,
} from './remote-relay-origin-view.mjs';

const ORIGIN = {
  kind: 'agent',
  relayId: 'relay-a',
  relayName: 'win-test',
  relayUrl: 'https://relay-a.example.test',
  conversationId: 'conv-a',
  conversationTitle: 'report builder',
  provider: 'claude',
  model: 'claude-sonnet-5',
  hops: 1,
  // What the relay stores when the paired relay signed in with its own key.
  verified: true,
};

function parse(html) {
  return new JSDOM(`<body>${html}</body>`).window.document.body;
}

test('the badge reads "↗ from relay · “title” · model" and links to the source session', () => {
  assert.equal(remoteOriginBadgeText(ORIGIN), `${tEn('relays.origin.from', { relay: 'win-test' })} · “report builder” · claude-sonnet-5`);
  assert.equal(remoteOriginLink(ORIGIN), 'https://relay-a.example.test/?conv=conv-a');
  const body = parse(renderRemoteOriginBadgeHtml(ORIGIN));
  const link = body.querySelector('.msg-origin a.msg-origin-badge');
  assert.ok(link);
  assert.equal(link.getAttribute('href'), 'https://relay-a.example.test/?conv=conv-a');
  assert.equal(link.getAttribute('target'), '_blank');
  assert.match(link.getAttribute('rel'), /noopener/);
  assert.equal(link.textContent, `${tEn('relays.origin.from', { relay: 'win-test' })} · “report builder” · claude-sonnet-5`);
});

test('missing parts are left out', () => {
  assert.equal(remoteOriginBadgeText({ relayName: 'linux-test' }), tEn('relays.origin.from', { relay: 'linux-test' }));
  assert.equal(remoteOriginBadgeText({ relayName: 'linux-test', model: 'gpt-5.6-luna' }), `${tEn('relays.origin.from', { relay: 'linux-test' })} · gpt-5.6-luna`);
  assert.equal(remoteOriginBadgeText({ relayId: 'relay-b', conversationTitle: 'sidebar polish' }), `${tEn('relays.origin.from', { relay: 'relay-b' })} · “sidebar polish”`);
  // No relay URL: a plain badge, no link.
  const body = parse(renderRemoteOriginBadgeHtml({ relayName: 'linux-test', verified: true }));
  assert.equal(body.querySelector('a'), null);
  assert.equal(body.querySelector('span.msg-origin-badge').textContent, tEn('relays.origin.from', { relay: 'linux-test' }));
  // A relay URL without a conversation opens the relay itself.
  assert.equal(remoteOriginLink({ relayName: 'x', relayUrl: 'https://relay-b.example.test/', verified: true }), 'https://relay-b.example.test/');
});

test('an unverified origin is tagged "claimed" and its address is never a link', () => {
  for (const origin of [{ ...ORIGIN, verified: false }, { ...ORIGIN, verified: undefined }]) {
    const body = parse(renderRemoteOriginBadgeHtml(origin));
    assert.equal(body.querySelector('a'), null);
    const badge = body.querySelector('.msg-origin-badge.msg-origin-claimed');
    assert.ok(badge);
    assert.equal(badge.querySelector('.msg-origin-claimed-tag').textContent, tEn('relays.origin.claimed'));
    assert.match(badge.getAttribute('title'), new RegExp(escapeRe(tEn('relays.origin.claimedTooltip'))));
    assert.equal(remoteOriginLink(origin), '');
  }
  assert.equal(conversationOriginInfo({ id: 'c1', origin: { ...ORIGIN, verified: false } }).label, tEn('relays.origin.menuStartedClaimed', { relay: 'win-test' }));
});

test('no badge without an origin that names a relay', () => {
  for (const origin of [null, undefined, 'x', [], {}, { model: 'm' }]) {
    assert.equal(renderRemoteOriginBadgeHtml(origin), '');
    assert.equal(normalizeRemoteOrigin(origin), null);
  }
});

test('the shared view gets the badge without the link', () => {
  const body = parse(renderRemoteOriginBadgeHtml(ORIGIN, { linkable: false }));
  assert.equal(body.querySelector('a'), null);
  assert.equal(body.querySelector('.msg-origin-badge').textContent, remoteOriginBadgeText(ORIGIN));
});

test('only http(s) relay URLs become links, and every field renders inertly', () => {
  const hostile = {
    relayName: '<img src=x onerror=alert(1)>',
    relayUrl: 'javascript:alert(1)',
    conversationTitle: '"><script>alert(1)</script>',
    model: '<b>m</b>',
  };
  const body = parse(renderRemoteOriginBadgeHtml(hostile));
  assert.equal(body.querySelector('a'), null);
  assert.equal(body.querySelector('img'), null);
  assert.equal(body.querySelector('script'), null);
  assert.equal(body.querySelector('b'), null);
  assert.match(body.textContent, /<img src=x onerror=alert\(1\)>/);

  const quoted = parse(renderRemoteOriginBadgeHtml({ relayName: 'a', relayUrl: 'https://relay-b.example.test', conversationId: '" onclick="x', verified: true }));
  const link = quoted.querySelector('a');
  assert.equal(link.getAttribute('onclick'), null);
  assert.equal(link.getAttribute('href'), 'https://relay-b.example.test/?conv=%22%20onclick%3D%22x');
});

test('the sidebar ⓘ line names the relay that started the conversation and links to its session', () => {
  assert.deepEqual(conversationOriginInfo({ id: 'c1', title: 'report builder', origin: ORIGIN }), {
    kind: 'remote',
    label: tEn('relays.origin.menuStartedOnRelay', { relay: 'win-test' }),
    href: 'https://relay-a.example.test/?conv=conv-a',
  });
  // No relay URL, or the shared view: the line without a link.
  assert.equal(conversationOriginInfo({ id: 'c1', origin: { relayName: 'linux-test' } }).href, '');
  assert.equal(conversationOriginInfo({ id: 'c1', origin: ORIGIN }, { linkable: false }).href, '');
  assert.equal(conversationOriginInfo({ id: 'c1', origin: { ...ORIGIN, relayUrl: 'javascript:alert(1)' } }).href, '');
  assert.equal(conversationOriginInfo({ id: 'c2', title: 'local' }), null);
  assert.equal(conversationOriginInfo(null), null);
});

// ─── An agent on this relay (origin.local) ───────────────────────────────────

// What the relay stores for a conversation an agent on it created: the paired
// relay's fields may ride along, `local` is what tells the two apart.
const LOCAL_ORIGIN = {
  kind: 'agent',
  local: true,
  relayId: 'relay-a',
  relayName: 'win-test',
  relayUrl: 'https://relay-a.example.test',
  conversationId: 'conv-lead',
  conversationTitle: 'release checklist',
  provider: 'claude',
  model: 'claude-sonnet-5',
};
const CREATED = { id: 'conv-made', title: 'docs pass', origin: LOCAL_ORIGIN };
const LIST = {
  'conv-lead': { id: 'conv-lead', title: 'release checklist' },
  'conv-made': CREATED,
};

test('only `local: true` makes an origin a local one', () => {
  assert.equal(isLocalAgentOrigin(LOCAL_ORIGIN), true);
  assert.equal(isLocalAgentOrigin({ local: true }), true);
  for (const origin of [ORIGIN, { ...ORIGIN, local: false }, { ...ORIGIN, local: 'true' }, { ...ORIGIN, local: 1 }, null, undefined, 'x', [], {}]) {
    assert.equal(isLocalAgentOrigin(origin), false);
    assert.equal(localAgentOriginModel(origin, { conversations: LIST }), null);
  }
});

test('an origin without `local` renders exactly as before, whatever else is passed', () => {
  const conversation = { id: 'c1', title: 'report builder', origin: ORIGIN };
  const list = { 'conv-a': { id: 'conv-a', title: 'report builder' } };
  assert.deepEqual(
    conversationOriginInfo(conversation, { conversations: list }),
    conversationOriginInfo(conversation),
  );
  assert.equal(conversationOriginInfo(conversation).kind, 'remote');
  assert.equal(renderRemoteOriginBadgeHtml(ORIGIN, { conversations: list }), renderRemoteOriginBadgeHtml(ORIGIN));
  assert.equal(remoteOriginBadgeText(ORIGIN, { conversations: list }), remoteOriginBadgeText(ORIGIN));
  assert.equal(renderConversationHeaderOriginHtml(conversation, { conversations: list }), '');
});

test('titles are cut to one line with an ellipsis', () => {
  assert.equal(truncateOriginTitle('release checklist'), 'release checklist');
  assert.equal(truncateOriginTitle('  release\n  checklist  '), 'release checklist');
  assert.equal(truncateOriginTitle('release checklist', 10), 'release c…');
  // No blank before the ellipsis.
  assert.equal(truncateOriginTitle('release checklist', 9), 'release…');
  assert.equal(truncateOriginTitle('abcdefghij', 10), 'abcdefghij');
  // By code point: no half emoji.
  assert.equal(truncateOriginTitle('📦📦📦📦📦', 3), '📦📦…');
  assert.equal(truncateOriginTitle(null), '');
  const long = 'x'.repeat(200);
  assert.equal(Array.from(truncateOriginTitle(long)).length, ORIGIN_TITLE_MAX);
  assert.equal(Array.from(truncateOriginTitle(long, ORIGIN_TITLE_MAX_SIDEBAR)).length, ORIGIN_TITLE_MAX_SIDEBAR);
});

test('the local model links only while the orchestrating conversation is in the list', () => {
  const linked = localAgentOriginModel(LOCAL_ORIGIN, { conversations: LIST });
  assert.deepEqual(linked, {
    conversationId: 'conv-lead',
    fullTitle: 'release checklist',
    title: 'release checklist',
    model: 'claude-sonnet-5',
    text: tEn('relays.origin.viaAgentTitle', { title: 'release checklist' }),
    linkable: true,
  });
  // Gone from the list, no list at all, or told not to link: plain text.
  assert.equal(localAgentOriginModel(LOCAL_ORIGIN, { conversations: {} }).linkable, false);
  assert.equal(localAgentOriginModel(LOCAL_ORIGIN).linkable, false);
  assert.equal(localAgentOriginModel(LOCAL_ORIGIN, { conversations: LIST, linkable: false }).linkable, false);
  // Never a link to the conversation the marker sits on, or to an object's own members.
  assert.equal(localAgentOriginModel(LOCAL_ORIGIN, { conversations: LIST, ownId: 'conv-lead' }).linkable, false);
  assert.equal(localAgentOriginModel({ local: true, conversationId: 'constructor' }, { conversations: LIST }).linkable, false);
  assert.equal(localAgentOriginModel({ local: true }, { conversations: LIST }).linkable, false);
});

test('the marker shows the orchestrating conversation\'s current title', () => {
  // Renamed since the session was created: the list knows better.
  const renamed = { ...LIST, 'conv-lead': { id: 'conv-lead', title: 'release 2 checklist' } };
  assert.equal(localAgentOriginModel(LOCAL_ORIGIN, { conversations: renamed }).text, tEn('relays.origin.viaAgentTitle', { title: 'release 2 checklist' }));
  // Deleted: the title it had when the session was created.
  assert.equal(localAgentOriginModel(LOCAL_ORIGIN, { conversations: {} }).text, tEn('relays.origin.viaAgentTitle', { title: 'release checklist' }));
  // No title anywhere.
  assert.equal(localAgentOriginModel({ local: true, conversationId: 'conv-lead' }).text, tEn('relays.origin.viaAgent'));
  const long = localAgentOriginModel({ ...LOCAL_ORIGIN, conversationTitle: 'y'.repeat(90) }, { maxTitleLength: 12 });
  assert.equal(long.text, tEn('relays.origin.viaAgentTitle', { title: `${'y'.repeat(11)}…` }));
  assert.equal(long.fullTitle, 'y'.repeat(90));
});

test('the sidebar ⓘ line of a local origin opens the orchestrating conversation', () => {
  assert.deepEqual(conversationOriginInfo(CREATED, { conversations: LIST }), {
    kind: 'local',
    label: tEn('relays.origin.menuStartedInTitle', { title: 'release checklist' }),
    conversationId: 'conv-lead',
    linkable: true,
  });
  // No link to another relay, even with a relay URL in the origin.
  assert.equal('href' in conversationOriginInfo(CREATED, { conversations: LIST }), false);
});

test('the sidebar ⓘ line is plain text once the orchestrating conversation is gone', () => {
  for (const options of [{ conversations: { 'conv-made': CREATED } }, {}, { conversations: LIST, linkable: false }]) {
    const info = conversationOriginInfo(CREATED, options);
    assert.equal(info.linkable, false);
    assert.equal(info.label, tEn('relays.origin.menuStartedInTitle', { title: 'release checklist' }));
  }
  assert.equal(conversationOriginInfo({ id: 'c9', origin: { local: true } }).label, tEn('relays.origin.menuStartedInOther'));
  // Never a link to the conversation the line sits on.
  assert.equal(conversationOriginInfo({ id: 'conv-lead', origin: LOCAL_ORIGIN }, { conversations: LIST }).linkable, false);
});

test('the ⓘ line carries the whole title; the header cuts it, its tooltip does not, the phone\'s label cuts it shorter', () => {
  const title = 'a rather long conversation title that would push the date out of the row and further';
  assert.ok(title.length > ORIGIN_TITLE_MAX, 'long enough to be cut anywhere it is cut');
  const list = { ...LIST, 'conv-lead': { id: 'conv-lead', title } };
  const sidebar = conversationOriginInfo(CREATED, { conversations: list }).label;
  // The full title is reachable from the ⓘ menu: its line is not cut.
  assert.equal(sidebar, tEn('relays.origin.menuStartedInTitle', { title }));
  const marker = parse(renderConversationHeaderOriginHtml(CREATED, { conversations: list })).querySelector('button.conv-origin-agent');
  assert.equal(marker.querySelector('.chat-meta-long').textContent, tEn('relays.origin.viaAgentTitle', { title: truncateOriginTitle(title, ORIGIN_TITLE_MAX) }));
  // The tooltip carries the whole title.
  assert.equal(marker.getAttribute('title'), tEn('relays.origin.opensConversation', { tooltip: tEn('relays.origin.startedInTitle', { title }) }));
  assert.equal(marker.querySelector('.chat-meta-short').textContent, `↗ ${truncateOriginTitle(title, ORIGIN_TITLE_MAX_SIDEBAR)}`);
  // A title stored with the origin (its conversation gone) is whole too.
  const gone = conversationOriginInfo({ ...CREATED, origin: { ...LOCAL_ORIGIN, conversationTitle: title } }, {});
  assert.equal(gone.label, tEn('relays.origin.menuStartedInTitle', { title }));
});

test('the header marker exists for a local origin only', () => {
  const header = parse(renderConversationHeaderOriginHtml(CREATED, { conversations: LIST })).querySelector('button.conv-origin-agent');
  // A long label (desktop) and a short one (the phone's meta row); CSS picks.
  assert.equal(header.querySelector('.chat-meta-long').textContent, tEn('relays.origin.viaAgentTitle', { title: 'release checklist' }));
  assert.equal(header.querySelector('.chat-meta-short').textContent, '↗ release checklist');
  assert.equal(header.dataset.originConversationId, 'conv-lead');
  assert.equal(header.classList.contains('conv-origin-marker'), false);
  const gone = parse(renderConversationHeaderOriginHtml(CREATED, { conversations: {} }));
  assert.equal(gone.querySelector('button'), null);
  assert.equal(gone.querySelector('span.conv-origin-agent .chat-meta-long').textContent, tEn('relays.origin.viaAgentTitle', { title: 'release checklist' }));
  assert.equal(gone.querySelector('span.conv-origin-agent .chat-meta-short').textContent, '↗ release checklist');
  for (const conversation of [null, {}, { id: 'c1' }, { id: 'c1', origin: null }, { id: 'c1', origin: ORIGIN }]) {
    assert.equal(renderConversationHeaderOriginHtml(conversation, { conversations: LIST }), '');
  }
});

test('the short header label is "↗ title", or "↗ agent" without a title', () => {
  assert.equal(conversationHeaderOriginShortText(localAgentOriginModel(LOCAL_ORIGIN, { conversations: LIST })), '↗ release checklist');
  assert.equal(conversationHeaderOriginShortText(localAgentOriginModel({ local: true })), tEn('relays.origin.shortAgent'));
  assert.equal(conversationHeaderOriginShortText(null), '');
  // Escaped like the long one.
  const html = renderConversationHeaderOriginHtml({ id: 'c2', origin: { local: true, conversationTitle: '<b>x</b>' } }, { conversations: {} });
  assert.ok(html.includes('↗ &lt;b&gt;x&lt;/b&gt;'));
  assert.ok(!html.includes('<b>'));
});

test('a local agent\'s message badge reads "via agent" and opens the conversation', () => {
  assert.equal(remoteOriginBadgeText(LOCAL_ORIGIN), `${tEn('relays.origin.viaAgentTitle', { title: 'release checklist' })} · claude-sonnet-5`);
  assert.equal(remoteOriginBadgeText({ local: true }), tEn('relays.origin.viaAgent'));
  const body = parse(renderRemoteOriginBadgeHtml(LOCAL_ORIGIN, { conversations: LIST }));
  const badge = body.querySelector('.msg-origin button.msg-origin-badge.msg-origin-agent');
  assert.ok(badge);
  assert.equal(body.querySelector('a'), null, 'no link to another relay, even with a relay URL in the origin');
  assert.equal(badge.textContent, `${tEn('relays.origin.viaAgentTitle', { title: 'release checklist' })} · claude-sonnet-5`);
  assert.equal(badge.dataset.originConversationId, 'conv-lead');
  assert.equal(badge.getAttribute('title'), tEn('relays.origin.opensConversation', { tooltip: tEn('relays.origin.sentInTitle', { title: 'release checklist' }) }));
  // The shared view, or a conversation that is gone: the same text, inert.
  for (const options of [{ conversations: LIST, linkable: false }, { conversations: {} }, {}]) {
    const plain = parse(renderRemoteOriginBadgeHtml(LOCAL_ORIGIN, options));
    assert.equal(plain.querySelector('button'), null);
    assert.equal(plain.querySelector('a'), null);
    assert.equal(plain.querySelector('span.msg-origin-badge').textContent, `${tEn('relays.origin.viaAgentTitle', { title: 'release checklist' })} · claude-sonnet-5`);
  }
});

test('every field of a local origin renders inertly', () => {
  const hostile = {
    local: true,
    conversationId: '" onclick="alert(1)',
    conversationTitle: '"><script>alert(1)</script><img src=x onerror=alert(1)>',
    model: '<b>m</b>',
  };
  const list = { [hostile.conversationId]: { id: hostile.conversationId, title: '<i>live</i> "title"' } };
  // The ⓘ line is plain text (the menu sets it as text): the id stays the id.
  assert.equal(conversationOriginInfo({ id: 'c1', origin: hostile }, { conversations: list }).conversationId, hostile.conversationId);
  for (const html of [
    renderConversationHeaderOriginHtml({ id: 'c1', origin: hostile }, { conversations: list }),
    renderRemoteOriginBadgeHtml(hostile, { conversations: list }),
    renderConversationHeaderOriginHtml({ id: 'c1', origin: hostile }),
    renderRemoteOriginBadgeHtml(hostile),
  ]) {
    const body = parse(html);
    for (const tag of ['script', 'img', 'b', 'i']) assert.equal(body.querySelector(tag), null);
    const button = body.querySelector('button');
    if (button) {
      // The id stays one attribute value; the only handler is the app's own.
      assert.equal(button.dataset.originConversationId, hostile.conversationId);
      assert.equal(button.getAttribute('onclick'), 'openOriginConversation(event, this)');
      assert.match(button.textContent, /<i>live<\/i> "title"/);
    } else {
      assert.match(body.textContent, /<script>alert\(1\)<\/script>/);
    }
  }
});

test('a pipeline executor session shows its pipeline, run and step in the header and the row\'s ⓘ, linking the run', () => {
  const pipelineRef = { pipelineId: 'ppl_1', pipelineKey: 'nightly', runId: 'run_9', run: 3, stepId: 'stp_2', segment: 'review' };
  // Its origin is the relay's own (local, conversation "pipelines"): the pipeline line stands in for "via agent".
  const conversation = { id: 'c1', origin: { local: true, conversationId: 'pipelines' }, pipelineRef };
  assert.deepEqual(conversationOriginInfo(conversation), {
    kind: 'pipeline', label: 'Pipeline nightly, run 3, step review', pipelineId: 'ppl_1', runId: 'run_9', href: '/?pipeline=ppl_1&run=run_9', // i18n-ignore: protocol values, not shown
  });
  assert.equal(conversationOriginInfo(conversation, { linkable: false }).href, '');
  const header = parse(renderConversationHeaderOriginHtml(conversation)).querySelector('a.conv-origin-pipeline');
  assert.equal(header.getAttribute('href'), '/?pipeline=ppl_1&run=run_9');
  assert.equal(header.dataset.pipelineId, 'ppl_1');
  assert.equal(header.querySelector('.chat-meta-long').textContent, 'Pipeline nightly, run 3, step review');
  assert.equal(header.querySelector('.chat-meta-short').textContent, '⚙ nightly #3');
  assert.match(header.title, new RegExp(`^${escapeRe(tEn('relays.origin.opensPipeline', { tooltip: tEn('relays.origin.pipelineStartedFor', { key: 'nightly', step: `${tEn('relays.origin.pipelineRun', { run: 3 })}, ${tEn('relays.origin.pipelineStep', { segment: 'review' })}` }) }))}$`));
  // The shared view: the same words, no link.
  const shared = parse(renderConversationHeaderOriginHtml(conversation, { linkable: false }));
  assert.equal(shared.querySelector('a'), null);
  assert.equal(shared.querySelector('span.conv-origin-pipeline .chat-meta-long').textContent, 'Pipeline nightly, run 3, step review');
  // Without a reference (or a broken one) the origin shows as before.
  assert.equal(conversationOriginInfo({ id: 'c1', origin: conversation.origin, pipelineRef: { pipelineKey: 'x' } }).kind, 'local');
  // Every field renders inertly.
  const hostile = parse(renderConversationHeaderOriginHtml({ id: 'c1', pipelineRef: { ...pipelineRef, pipelineKey: '<img src=x onerror=alert(1)>', pipelineId: '" onclick="alert(1)' } }));
  assert.equal(hostile.querySelector('img'), null);
  assert.equal(hostile.querySelector('a').dataset.pipelineId, '" onclick="alert(1)');
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { ROUTE, PREFERENCES, agentHeaders, loopbackHeaders, setup } from './sessions-routes-session-settings-test-harness.mjs';

// Keep awake: the owner's toggle in the 🧠 settings (PATCH …/preferences)
// and update_session's keepAwake (PATCH …/settings) under the rule every
// other setting has. The list and the detail payload show it. Against the
// REAL schema; titles are fictional.

test('update_session keepAwake: free for the conversation that started the session, the Allow for one it did not', async () => {
  const fx = setup();
  const { lead, child } = await fx.agentMade();
  assert.equal(fx.row(child).keep_awake, null, 'off unless set');
  const set = await fx.asLocalAgent(child, { settings: { keepAwake: true } }, { caller: lead });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.changed, ['keepAwake']);
  assert.equal(set.body.settings.keepAwake, true);
  assert.equal(fx.row(child).keep_awake, 1);
  assert.equal(fx.events('conversation_preferences_updated').at(-1).keepAwake, true);
  assert.deepEqual((await fx.asLocalAgent(child, { settings: { keepAwake: true } }, { caller: lead })).body.changed, []);

  // A session the owner started: refused without the Allow, written with it.
  const owned = await fx.owned();
  const dry = await fx.asLocalAgent(owned, { settings: { keepAwake: true }, dry_run: true }, { caller: lead });
  assert.equal(dry.body.approvalNeeded, true);
  const refused = await fx.asLocalAgent(owned, { settings: { keepAwake: true } }, { caller: lead });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'REMOTE_RELAY_PERMISSION');
  assert.equal(fx.row(owned).keep_awake, null);
  const paired = await fx.asPairedAgent(owned, { settings: { keepAwake: true } });
  assert.equal(paired.status, 403);
  const allowed = await fx.asLocalAgent(owned, { settings: { keepAwake: true }, owner_approved: true }, { caller: lead });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(fx.row(owned).keep_awake, 1);

  // Not a boolean: refused, nothing written.
  const typed = await fx.asLocalAgent(child, { settings: { keepAwake: 'yes' } }, { caller: lead });
  assert.equal(typed.status, 400);
  assert.equal(fx.row(child).keep_awake, 1);
  const off = await fx.asLocalAgent(child, { settings: { keepAwake: false } }, { caller: lead });
  assert.deepEqual(off.body.changed, ['keepAwake']);
  assert.equal(fx.row(child).keep_awake, 0);
});

test('the owner toggles keep awake in the 🧠 settings; agents never through that route; the list and the detail show it', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const on = await fx.call(PREFERENCES, { params: { id: child }, body: { clientId: 'client-a', keepAwake: true } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.keepAwake, true);
  assert.equal(fx.row(child).keep_awake, 1);
  assert.equal(fx.events('conversation_preferences_updated').at(-1).keepAwake, true);
  const list = await fx.call('GET /api/conversations', { query: {} });
  const row = list.body.conversations.find((entry) => entry.id === child);
  assert.equal(row.keepAwake, true);
  assert.equal(row.idleStopExempt, 'flag');
  const detail = await fx.call('GET /api/conversation/:id', { params: { id: child }, query: {} });
  assert.equal(detail.body.keepAwake, true);
  assert.equal(detail.body.idleStopExempt, 'flag');
  // Another preference write leaves it alone.
  await fx.call(PREFERENCES, { params: { id: child }, body: { thinkingEnabled: false } });
  assert.equal(fx.row(child).keep_awake, 1);
  for (const headers of [agentHeaders, loopbackHeaders]) {
    const refused = await fx.call(PREFERENCES, { params: { id: child }, body: { keepAwake: false }, headers, loopback: headers === loopbackHeaders });
    assert.equal(refused.status, 403);
  }
  assert.equal(fx.row(child).keep_awake, 1);
  assert.equal((await fx.call(PREFERENCES, { params: { id: child }, body: { keepAwake: 'yes' } })).status, 400);
  const off = await fx.call(PREFERENCES, { params: { id: child }, body: { keepAwake: false } });
  assert.equal(off.body.keepAwake, false);
  const after = (await fx.call('GET /api/conversations', { query: {} })).body.conversations.find((entry) => entry.id === child);
  assert.equal(after.keepAwake, false);
  assert.equal(after.idleStopExempt, null);
  // The owner's update_session-shaped write is free too.
  assert.equal((await fx.call(ROUTE, { params: { id: child }, body: { settings: { keepAwake: true } } })).status, 200);
  assert.equal(fx.row(child).keep_awake, 1);
});

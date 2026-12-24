import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bootstrappedConversationRow,
  withBootstrappedRow,
  firstDefinedPreference,
  beginPreferenceAnswer,
  endPreferenceAnswer,
  nearestSupportedReasoningEffort,
  notePreferencePicks,
  notePreferencesFromElsewhere,
  noteTakenPreferences,
  readRelayPreferences,
  relayPreferenceChanges,
  settlePreferenceWrite,
  withPreferencePicks,
  normalizePreferenceValue,
  resolveComposerReasoningEffort,
  resolveConversationComposerSelection,
} from './conversation-preferences.mjs';

test('blank preferences fall through to the next source', () => {
  assert.equal(firstDefinedPreference('', '   ', 'agent'), 'agent');
  assert.equal(firstDefinedPreference(null, undefined, ''), '');
  assert.equal(normalizePreferenceValue('  grok-4.5 '), 'grok-4.5');
  assert.equal(normalizePreferenceValue(null), '');
});

test('a preferred model wins over the currently selected one', () => {
  const selection = resolveConversationComposerSelection({
    preferredRelayMode: 'plan',
    preferredModel: 'grok-4.5',
    selectedMode: 'agent',
    selectedModel: 'claude-opus-5',
    supportedModes: ['agent', 'plan'],
    supportedModels: ['grok-4.5', 'composer-2.5'],
  });
  assert.equal(selection.mode, 'plan');
  assert.equal(selection.model, 'grok-4.5');
});

test('a case-variant preferred model resolves to the catalog entry', () => {
  const selection = resolveConversationComposerSelection({
    preferredModel: 'grok-4.5',
    supportedModels: ['composer-2.5', 'Grok-4.5'],
  });
  assert.equal(selection.model, 'Grok-4.5');
});

test('the conversation effort outranks whatever the previous chat left selected', () => {
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'high',
    storedEffort: 'low',
    currentEffort: 'low',
    supportedEfforts: ['none', 'low', 'medium', 'high'],
  }), 'high');
});

test('an unsupported effort falls through to storage, then to the current value', () => {
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'max',
    storedEffort: 'medium',
    currentEffort: 'low',
    supportedEfforts: ['none', 'low', 'medium'],
  }), 'medium');
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'max',
    storedEffort: 'xhigh',
    currentEffort: 'low',
    supportedEfforts: ['none', 'low'],
  }), 'low');
});

test('with nothing usable the first non-off tier is chosen', () => {
  assert.equal(resolveComposerReasoningEffort({ supportedEfforts: ['none', 'low', 'high'] }), 'low');
  assert.equal(resolveComposerReasoningEffort({ supportedEfforts: ['none'] }), 'none');
  assert.equal(resolveComposerReasoningEffort({ supportedEfforts: [] }), '');
});

test('the fallback tier is the lowest by rung, whatever order the list comes in', () => {
  assert.equal(resolveComposerReasoningEffort({ supportedEfforts: ['high', 'medium', 'none', 'low'] }), 'low');
  assert.equal(resolveComposerReasoningEffort({ supportedEfforts: ['max', 'xhigh'] }), 'xhigh');
  // Off-ladder names (image qualities) keep the list's own order.
  assert.equal(resolveComposerReasoningEffort({ supportedEfforts: ['auto', 'low', 'high'] }), 'auto');
});

test('a caller\'s own fallback replaces the default when no candidate matches', () => {
  assert.equal(nearestSupportedReasoningEffort(['ultracode'], ['none', 'low', 'high'], { fallback: '' }), '');
  assert.equal(nearestSupportedReasoningEffort([], ['none', 'low'], { fallback: 'none' }), 'none');
  // A candidate that clamps still wins over it.
  assert.equal(nearestSupportedReasoningEffort(['max'], ['none', 'low', 'high'], { fallback: '' }), 'high');
});

test('a dropped rung clamps to the highest supported level below it', () => {
  const miniLadder = ['none', 'low', 'medium', 'high', 'xhigh'];
  // gpt-5.6-terra@max → gpt-5.4-mini (no max): xhigh, not the floor.
  assert.equal(resolveComposerReasoningEffort({
    storedEffort: 'max',
    currentEffort: 'max',
    supportedEfforts: miniLadder,
  }), 'xhigh');
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'xhigh',
    supportedEfforts: ['minimal', 'low', 'medium', 'high'],
  }), 'high');
  // 'none' never counts as "below": high → gemini's minimal/low/medium/high keeps high,
  // and low on a model whose ladder is none+medium+high goes UP to medium.
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'low',
    supportedEfforts: ['none', 'medium', 'high'],
  }), 'medium');
  // A remembered 'minimal' on a model whose floor is low lands on low.
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'minimal',
    supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
  }), 'low');
  // 'minimal' is an ordinary rung when the model has it.
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'minimal',
    supportedEfforts: ['minimal', 'low', 'medium', 'high'],
  }), 'minimal');
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'none',
    supportedEfforts: ['minimal', 'low', 'medium', 'high'],
  }), 'minimal', 'a remembered off-switch on a model without one takes the floor');
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'none',
    supportedEfforts: ['none', 'low'],
  }), 'none', 'exact matches still win, including none');
  // Off-ladder values only ever match exactly.
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'hd',
    supportedEfforts: ['low', 'medium', 'high'],
  }), 'low');
});

test('the higher-priority candidate is clamped before a lower one is consulted', () => {
  // Conversation says max (unsupported), the DOM still shows low: the
  // conversation's own tier, clamped, beats what the last chat left behind.
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'max',
    currentEffort: 'low',
    supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
  }), 'xhigh');
});

test('ultracode follows a preference but is never the fallback tier', () => {
  const claudeLadder = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'ultracode',
    supportedEfforts: claudeLadder,
  }), 'ultracode');
  // Nothing stored: the expensive top rung must not be a silent default.
  assert.equal(resolveComposerReasoningEffort({ supportedEfforts: claudeLadder }), 'low');
  // Model switch to a non-xhigh model drops the remembered ultracode cleanly.
  assert.equal(resolveComposerReasoningEffort({
    preferredEffort: 'ultracode',
    supportedEfforts: ['none', 'low', 'medium', 'high'],
  }), 'low');
});

test('a new chat without a list row takes its preferences from the bootstrap answer', () => {
  const answer = {
    selectedProviderType: 'claude',
    selectedModel: 'claude-opus-5',
    preferredModel: 'claude-opus-5',
    preferredRelayMode: 'plan',
    preferredReasoningEffort: 'low',
    conversation: { title: 'Jar count' },
  };
  assert.deepEqual(bootstrappedConversationRow('c-1', answer, { provider: 'github', model: 'gpt-5.4-mini' }), {
    id: 'c-1',
    title: 'Jar count',
    archived: false,
    messageCount: 0,
    runtimeProviderType: 'claude',
    preferredRelayMode: 'plan',
    preferredModel: 'claude-opus-5',
    preferredReasoningEffort: 'low',
    planOnly: false,
  });
  // An answer without them: the new chat's defaults, never what was on screen.
  const bare = bootstrappedConversationRow('c-2', {}, { provider: 'claude', model: 'claude-sonnet-5' });
  assert.equal(bare.title, 'New Conversation');
  assert.equal(bare.runtimeProviderType, 'claude');
  assert.equal(bare.preferredModel, 'claude-sonnet-5');
  assert.equal(bare.preferredRelayMode, 'agent');
  assert.equal(bare.preferredReasoningEffort, '');
});

test('a stub left by an earlier socket update keeps its fields and gets the answer\'s preferences', () => {
  const answerRow = bootstrappedConversationRow('c-3', {
    selectedProviderType: 'claude', preferredModel: 'claude-opus-5', preferredRelayMode: 'plan', preferredReasoningEffort: 'high',
  });
  // The working folder came first (conversation_workspace_root_updated).
  const stub = { id: 'c-3', archived: false, messageCount: 0, currentWorkspaceRootPath: '/home/dev/kiln', title: '' };
  const merged = withBootstrappedRow(stub, answerRow);
  assert.equal(merged.currentWorkspaceRootPath, '/home/dev/kiln');
  assert.equal(merged.title, 'New Conversation');
  assert.equal(merged.runtimeProviderType, 'claude');
  assert.equal(merged.preferredModel, 'claude-opus-5');
  assert.equal(merged.preferredRelayMode, 'plan');
  assert.equal(merged.preferredReasoningEffort, 'high');
  // A list row wins in every field it has, its empty effort included.
  const listRow = { id: 'c-3', title: 'Jar count', runtimeProviderType: 'claude', preferredModel: 'claude-sonnet-5', preferredRelayMode: 'ask', preferredReasoningEffort: null };
  const kept = withBootstrappedRow(listRow, answerRow);
  assert.equal(kept.title, 'Jar count');
  assert.equal(kept.preferredModel, 'claude-sonnet-5');
  assert.equal(kept.preferredRelayMode, 'ask');
  assert.equal(kept.preferredReasoningEffort, null);
  assert.equal(withBootstrappedRow(undefined, answerRow).preferredModel, 'claude-opus-5');
});

test('a pick made after the answer was asked wins over it, in that field and chat only', () => {
  const answer = { id: 'jar-1', preferredModel: 'claude-sonnet-5', preferredRelayMode: 'agent', preferredReasoningEffort: 'low', title: 'Glaze log' };
  const asked = beginPreferenceAnswer();
  notePreferencePicks('jar-1', { preferredModel: 'claude-opus-5' });
  const kept = withPreferencePicks('jar-1', answer, asked);
  assert.equal(kept.preferredModel, 'claude-opus-5');
  assert.equal(kept.preferredRelayMode, 'agent');
  assert.equal(kept.preferredReasoningEffort, 'low');
  assert.equal(kept.title, 'Glaze log');
  // The answer itself is not changed (the page cache may hold it).
  assert.equal(answer.preferredModel, 'claude-sonnet-5');
  // Another chat's answer is the relay's.
  assert.equal(withPreferencePicks('jar-2', { preferredModel: 'claude-sonnet-5' }, asked).preferredModel, 'claude-sonnet-5');
  // While the pick's write is out, an answer asked after it may still be older than the write.
  const later = { preferredModel: 'claude-haiku-5' };
  const laterMark = beginPreferenceAnswer();
  assert.equal(withPreferencePicks('jar-1', later, laterMark).preferredModel, 'claude-opus-5');
  endPreferenceAnswer(laterMark);
  endPreferenceAnswer(asked);
});

test('a billing switch keeps its provider over an older answer, its runtime session too', () => {
  const asked = beginPreferenceAnswer();
  noteTakenPreferences('kiln-1', { runtimeProviderType: 'claude-api', billing: { provider: 'claude-api' } });
  const kept = withPreferencePicks('kiln-1', {
    runtimeProviderType: 'claude', runtimeSession: { providerType: 'claude', model: 'claude-opus-5' }, billing: { provider: 'claude' },
  }, asked);
  endPreferenceAnswer(asked);
  assert.equal(kept.runtimeProviderType, 'claude-api');
  assert.deepEqual(kept.runtimeSession, { providerType: 'claude-api', model: 'claude-opus-5' });
  assert.deepEqual(kept.billing, { provider: 'claude-api' });
  // Nothing was out before it any more: nothing is kept.
  const later = { runtimeProviderType: 'claude' };
  assert.equal(withPreferencePicks('kiln-1', later, 0), later);
});

// A page and a relay for one chat. Every write sends all the page's fields,
// as the composer's does; the relay takes or refuses it when it arrives (at
// once) and the answer comes back when the test says. Reads go the same way.
function pageAndRelay(id, start = { preferredRelayMode: 'agent', preferredReasoningEffort: 'medium' }) {
  const relay = { ...start };
  const page = { ...start };
  const take = (values) => {
    for (const [field, value] of Object.entries(values || {})) if (value) page[field] = value;
  };
  const reads = [];
  const ask = () => {
    const mark = beginPreferenceAnswer();
    reads.push({ mark, said: { ...relay } });
  };
  const answerRead = (read) => {
    take(withPreferencePicks(id, read.said, read.mark));
    endPreferenceAnswer(read.mark);
  };
  return {
    relay,
    page,
    pick(fields, taken) {
      const before = { ...page };
      Object.assign(page, fields);
      const seq = notePreferencePicks(id, fields, before);
      const sent = { ...page };
      if (taken) Object.assign(relay, sent);
      const held = taken ? { ...relay } : null;
      return () => {
        const { apply, ask: needed } = settlePreferenceWrite(id, seq, held, sent, before);
        take(apply);
        if (needed) ask();
      };
    },
    load() {
      const mark = beginPreferenceAnswer();
      const said = { ...relay };
      return () => {
        take(withPreferencePicks(id, said, mark));
        endPreferenceAnswer(mark);
      };
    },
    elsewhere(values) {
      Object.assign(relay, values);
      const said = { ...relay };
      return () => {
        const { apply, ask: needed } = notePreferencesFromElsewhere(id, said);
        take(apply);
        if (needed) ask();
      };
    },
    reads,
    answerRead,
    answerReads() {
      while (reads.length) answerRead(reads.shift());
    },
  };
}

function orders(items, before) {
  if (!items.length) return [[]];
  const out = [];
  for (const item of items) {
    if ((before[item] || []).some((other) => items.includes(other))) continue;
    for (const rest of orders(items.filter((other) => other !== item), before)) out.push([item, ...rest]);
  }
  return out;
}

test('two picks, taken or refused, a held load and another device: the page ends on what the relay holds, in every order', () => {
  // Effort picked, then mode; the other device sets effort max. A2 (the second
  // write's answer) comes after its pick, S (the broadcast) after the change.
  // Also without the load and without the other device, whose broadcast makes
  // the page ask in any case.
  let cases = 0;
  for (const [withLoad, withOther] of [[true, true], [true, false], [false, true], [false, false]]) {
    const steps = ['A1', 'P2', 'A2', ...(withLoad ? ['L'] : []), ...(withOther ? ['X', 'S'] : [])];
    const sequences = orders(steps, { A2: ['P2'], S: ['X'] });
    assert.equal(sequences.length, withLoad ? (withOther ? 180 : 12) : (withOther ? 30 : 3));
    for (const readsAtOnce of [false, true]) {
      for (const takes of [[true, true], [true, false], [false, true], [false, false]]) {
        for (const sequence of sequences) {
          const id = `table-${cases++}`;
          const chat = pageAndRelay(id);
          const answers = withLoad ? { L: chat.load() } : {};
          answers.A1 = chat.pick({ preferredReasoningEffort: 'high' }, takes[0]);
          for (const step of sequence) {
            if (step === 'P2') answers.A2 = chat.pick({ preferredRelayMode: 'plan' }, takes[1]);
            else if (step === 'X') answers.S = chat.elsewhere({ preferredReasoningEffort: 'max' });
            else answers[step]();
            if (readsAtOnce) chat.answerReads();
          }
          chat.answerReads();
          const label = `${sequence.join(' ')} takes=${takes} readsAtOnce=${readsAtOnce}`;
          assert.deepEqual(chat.page, chat.relay, label);
          // Settled: nothing of it is kept, an old answer is the relay's again.
          const old = { preferredReasoningEffort: 'low' };
          assert.equal(withPreferencePicks(id, old, 0), old, label);
        }
      }
    }
  }
  assert.equal(cases, (180 + 12 + 30 + 3) * 8);
});

test('effort picked, then mode while the first write is out; the first refused, the second taken: the page keeps the new effort the second write carried', () => {
  for (const order of [['A1', 'A2'], ['A2', 'A1']]) {
    const chat = pageAndRelay(`vase-${order.join('')}`);
    const answers = {};
    answers.A1 = chat.pick({ preferredReasoningEffort: 'high' }, false);
    answers.A2 = chat.pick({ preferredRelayMode: 'plan' }, true);
    for (const step of order) answers[step]();
    assert.equal(chat.reads.length, 1, `${order}: the page asks once its writes are answered`);
    chat.answerReads();
    assert.deepEqual(chat.page, { preferredRelayMode: 'plan', preferredReasoningEffort: 'high' }, order.join(' '));
    assert.deepEqual(chat.relay, chat.page);
  }
});

test('medium taken, another device sets max, high refused here: the page shows max, as the relay holds', () => {
  const chat = pageAndRelay('urn-1', { preferredRelayMode: 'agent', preferredReasoningEffort: 'low' });
  chat.pick({ preferredReasoningEffort: 'medium' }, true)();
  chat.elsewhere({ preferredReasoningEffort: 'max' })();
  assert.equal(chat.page.preferredReasoningEffort, 'max');
  chat.pick({ preferredReasoningEffort: 'high' }, false)();
  // Before the read answers, the refused value is gone already (a Send now
  // stores what the relay was last known to hold).
  assert.equal(chat.page.preferredReasoningEffort, 'max');
  chat.answerReads();
  assert.deepEqual(chat.page, chat.relay);
  // The other device's change lands while high is out, and high is refused.
  const late = pageAndRelay('urn-2', { preferredRelayMode: 'agent', preferredReasoningEffort: 'low' });
  late.pick({ preferredReasoningEffort: 'medium' }, true)();
  const refused = late.pick({ preferredReasoningEffort: 'high' }, false);
  late.elsewhere({ preferredReasoningEffort: 'max' })();
  assert.equal(late.page.preferredReasoningEffort, 'high', 'the open pick stays while it is out');
  refused();
  assert.equal(late.page.preferredReasoningEffort, 'max');
  late.answerReads();
  assert.deepEqual(late.page, late.relay);
});

test('the relay\'s answer to a write wins over what the write sent', () => {
  const before = { preferredRelayMode: 'agent', preferredReasoningEffort: 'medium' };
  const sent = { ...before, preferredReasoningEffort: 'xhigh' };
  const seq = notePreferencePicks('glaze-1', { preferredReasoningEffort: 'xhigh' }, before);
  const { apply, ask } = settlePreferenceWrite('glaze-1', seq, { ...sent, preferredReasoningEffort: 'high' }, sent, before);
  assert.deepEqual(apply, { preferredRelayMode: 'agent', preferredReasoningEffort: 'high' });
  assert.equal(ask, false);
});

test('a taken answer that comes while a later write is out does not move that write\'s pick', () => {
  const chat = pageAndRelay('glaze-2');
  const first = chat.pick({ preferredReasoningEffort: 'high' }, true);
  const second = chat.pick({ preferredRelayMode: 'plan' }, true);
  first();
  assert.deepEqual(chat.page, { preferredRelayMode: 'plan', preferredReasoningEffort: 'high' });
  second();
  assert.equal(chat.reads.length, 0);
  assert.deepEqual(chat.page, chat.relay);
});

test('a refused pick goes back to the newest value the relay was known to hold, also when an older answer came last', () => {
  const chat = pageAndRelay('glaze-3');
  // Another device sets max; its news is still on the way. A load asked now says max.
  const news = chat.elsewhere({ preferredReasoningEffort: 'max' });
  const load = chat.load();
  // Mode and then model picked here; the mode write stores this page's medium.
  const mode = chat.pick({ preferredRelayMode: 'plan' }, true);
  const model = chat.pick({ preferredModel: 'clay-2' }, true);
  mode();
  load();
  assert.equal(chat.page.preferredReasoningEffort, 'max', 'the load asked before the mode write');
  chat.pick({ preferredReasoningEffort: 'high' }, false)();
  assert.equal(chat.page.preferredReasoningEffort, 'medium', 'the mode write\'s answer is newer than the load');
  model();
  news();
  chat.answerReads();
  assert.deepEqual(chat.page, chat.relay);
});

test('a read that fails leaves the relay\'s last known value; the next answer corrects the page', () => {
  const chat = pageAndRelay('bowl-1');
  chat.pick({ preferredReasoningEffort: 'high' }, false)();
  assert.equal(chat.page.preferredReasoningEffort, 'medium');
  // The read failed (offline): it ends without an answer.
  endPreferenceAnswer(chat.reads.shift().mark);
  chat.relay.preferredReasoningEffort = 'max';
  chat.load()();
  assert.deepEqual(chat.page, chat.relay);
});

test('a pick made while the read is out wins over its answer; one in another chat does not count', () => {
  const chat = pageAndRelay('bowl-2');
  chat.pick({ preferredReasoningEffort: 'high' }, false)();
  const answered = chat.pick({ preferredRelayMode: 'plan' }, true);
  chat.answerReads();
  assert.equal(chat.page.preferredRelayMode, 'plan');
  answered();
  chat.answerReads();
  assert.deepEqual(chat.page, chat.relay);
  const other = pageAndRelay('bowl-3');
  notePreferencePicks('bowl-4', { preferredReasoningEffort: 'high' });
  other.load()();
  assert.deepEqual(other.page, other.relay);
});

test('news without any preference field asks nothing, also while a write is out', () => {
  assert.deepEqual(notePreferencesFromElsewhere('shelf-1', { preferredRelayMode: undefined, preferredModel: '', preferredReasoningEffort: null }), { apply: {}, ask: false });
  assert.deepEqual(notePreferencesFromElsewhere('shelf-1', undefined), { apply: {}, ask: false });
  const seq = notePreferencePicks('shelf-2', { preferredReasoningEffort: 'high' }, { preferredReasoningEffort: 'low' });
  assert.deepEqual(notePreferencesFromElsewhere('shelf-2', { preferredModel: undefined }), { apply: {}, ask: false });
  // The write is taken in order: no read-back is due from the empty news.
  const { ask } = settlePreferenceWrite('shelf-2', seq, { preferredReasoningEffort: 'high' }, { preferredReasoningEffort: 'high' });
  assert.equal(ask, false);
  // With a field the page asks.
  assert.equal(notePreferencesFromElsewhere('shelf-1', { preferredModel: 'clay-9' }).ask, true);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('two read-backs of one chat that cross: only the newest one applies', async () => {
  for (const newestFirst of [true, false]) {
    const older = deferred();
    const newer = deferred();
    const first = readRelayPreferences('urn-read', () => older.promise);
    const second = readRelayPreferences('urn-read', () => newer.promise);
    // Another chat's read-back does not count.
    const other = readRelayPreferences('urn-other', async () => ({ preferredModel: 'clay-5' }));
    if (newestFirst) {
      newer.resolve({ preferredReasoningEffort: 'max' });
      await Promise.resolve();
      older.resolve({ preferredReasoningEffort: 'low' });
    } else {
      older.resolve({ preferredReasoningEffort: 'low' });
      await Promise.resolve();
      newer.resolve({ preferredReasoningEffort: 'max' });
    }
    assert.equal(await first, null, `newestFirst=${newestFirst}`);
    assert.deepEqual(await second, { preferredReasoningEffort: 'max' }, `newestFirst=${newestFirst}`);
    assert.deepEqual(await other, { preferredModel: 'clay-5' });
  }
  // A failed read-back answers null; the next one applies again.
  assert.equal(await readRelayPreferences('urn-read', async () => { throw new Error('offline'); }), null);
  assert.equal(await readRelayPreferences('urn-read', () => { throw new Error('offline'); }), null);
  assert.deepEqual(await readRelayPreferences('urn-read', async () => ({ preferredModel: 'clay-6' })), { preferredModel: 'clay-6' });
});

test('the relay\'s values that differ from the record: an empty one is taken, a missing one keeps the page\'s', () => {
  const record = { preferredRelayMode: 'plan', preferredModel: 'clay-1', preferredReasoningEffort: 'high' };
  assert.deepEqual(relayPreferenceChanges(record, { preferredReasoningEffort: '', preferredModel: 'clay-1' }), { preferredReasoningEffort: '' });
  assert.deepEqual(relayPreferenceChanges(record, { preferredModel: null, preferredRelayMode: 'agent' }), { preferredModel: '', preferredRelayMode: 'agent' });
  assert.equal(relayPreferenceChanges(record, { preferredModel: 'clay-1', title: 'Glaze log' }), null);
  assert.equal(relayPreferenceChanges({ preferredReasoningEffort: null }, { preferredReasoningEffort: '' }), null);
  assert.equal(relayPreferenceChanges(record, null), null);
  assert.equal(relayPreferenceChanges(undefined, { preferredModel: 'clay-2' }), null);
});

test('a refused older write does not revert a newer pick of the same field', () => {
  for (const order of [['older', 'newer'], ['newer', 'older']]) {
    const id = `bowl-refused-${order[0]}`;
    const first = notePreferencePicks(id, { preferredReasoningEffort: 'high' }, { preferredReasoningEffort: 'low' });
    const second = notePreferencePicks(id, { preferredReasoningEffort: 'xhigh' }, { preferredReasoningEffort: 'high' });
    const settled = {
      older: () => settlePreferenceWrite(id, first, null, { preferredReasoningEffort: 'high' }, { preferredReasoningEffort: 'low' }),
      newer: () => settlePreferenceWrite(id, second, { preferredReasoningEffort: 'xhigh' }, { preferredReasoningEffort: 'xhigh' }, { preferredReasoningEffort: 'high' }),
    };
    const answers = {};
    for (const step of order) answers[step] = settled[step]();
    assert.equal(Object.hasOwn(answers.older.apply, 'preferredReasoningEffort'), false, order.join(' '));
    // While the newer write is out, an answer keeps its pick.
    if (order[0] === 'older') assert.equal(answers.newer.ask, true);
  }
  const id = 'bowl-refused-out';
  const mark = beginPreferenceAnswer();
  const first = notePreferencePicks(id, { preferredReasoningEffort: 'high' }, { preferredReasoningEffort: 'low' });
  notePreferencePicks(id, { preferredReasoningEffort: 'xhigh' }, { preferredReasoningEffort: 'high' });
  assert.deepEqual(settlePreferenceWrite(id, first, null, { preferredReasoningEffort: 'high' }, { preferredReasoningEffort: 'low' }).apply, {});
  assert.equal(withPreferencePicks(id, { preferredReasoningEffort: 'low' }, mark).preferredReasoningEffort, 'xhigh');
  endPreferenceAnswer(mark);
});

test('an answer asked after a field\'s last touch teaches the relay\'s value: a later refusal goes back to it', () => {
  const id = 'vase-learn';
  const held = beginPreferenceAnswer();
  const taken = notePreferencePicks(id, { preferredReasoningEffort: 'high' }, { preferredReasoningEffort: 'medium' });
  settlePreferenceWrite(id, taken, { preferredReasoningEffort: 'high' }, { preferredReasoningEffort: 'high' });
  // The relay moved to max with no news here; a load asked now says so.
  const asked = beginPreferenceAnswer();
  assert.equal(withPreferencePicks(id, { preferredReasoningEffort: 'max' }, asked).preferredReasoningEffort, 'max');
  // An answer asked before it stays behind what the page learnt.
  assert.equal(withPreferencePicks(id, { preferredReasoningEffort: 'low' }, held).preferredReasoningEffort, 'max');
  const refused = notePreferencePicks(id, { preferredReasoningEffort: 'xhigh' }, { preferredReasoningEffort: 'max' });
  assert.deepEqual(settlePreferenceWrite(id, refused, null, { preferredReasoningEffort: 'xhigh' }, { preferredReasoningEffort: 'high' }).apply, { preferredReasoningEffort: 'max' });
  endPreferenceAnswer(asked);
  endPreferenceAnswer(held);
});

test('pruning while a read-back is still due keeps a pick made after it was asked, and drops what it will answer', () => {
  const chat = pageAndRelay('jar-prune');
  chat.pick({ preferredReasoningEffort: 'high' }, false)();
  assert.equal(chat.reads.length, 1, 'the refusal asks');
  // Other answers end while the read-back is out: each prunes.
  chat.load()();
  // The refused field is no longer kept: the read-back's answer is the relay's.
  assert.equal(withPreferencePicks('jar-prune', { preferredReasoningEffort: 'low' }, chat.reads[0].mark).preferredReasoningEffort, 'low');
  const kept = chat.pick({ preferredRelayMode: 'plan' }, true);
  kept();
  chat.load()();
  assert.equal(chat.page.preferredRelayMode, 'plan');
  // The pick made after the read-back was asked, and the values its write's
  // answer carried, win over the read-back's answer.
  const stale = withPreferencePicks('jar-prune', { preferredRelayMode: 'agent', preferredReasoningEffort: 'low' }, chat.reads[0].mark);
  assert.equal(stale.preferredRelayMode, 'plan');
  assert.equal(stale.preferredReasoningEffort, 'medium');
  chat.answerReads();
  assert.deepEqual(chat.page, chat.relay);
  // Once it answered, nothing of the chat is kept.
  const old = { preferredRelayMode: 'agent' };
  assert.equal(withPreferencePicks('jar-prune', old, 0), old);
});

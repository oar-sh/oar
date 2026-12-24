const DEFAULT_FALLBACK_MODE = 'agent';

// Stored preferences arrive as '' when unset, so `??` would treat them as real
// values and block every fallback behind them.
export function normalizePreferenceValue(value) {
  return String(value ?? '').trim();
}

export function firstDefinedPreference(...values) {
  for (const value of values) {
    const normalized = normalizePreferenceValue(value);
    if (normalized) return normalized;
  }
  return '';
}

// A new chat with no list row yet (the archived view is open, or the list did
// not answer): its bootstrap answer stands in for the row, so the composer gets
// the new chat's provider, model, mode and effort, never those of the chat
// before it. What the answer lacks falls back to the new chat's defaults.
export function bootstrappedConversationRow(conversationId, answer = {}, { provider = '', model = '' } = {}) {
  return {
    id: conversationId,
    title: firstDefinedPreference(answer?.conversation?.title) || 'New Conversation',
    archived: false,
    messageCount: 0,
    runtimeProviderType: firstDefinedPreference(answer?.selectedProviderType, provider),
    preferredRelayMode: firstDefinedPreference(answer?.preferredRelayMode) || DEFAULT_FALLBACK_MODE,
    preferredModel: firstDefinedPreference(answer?.preferredModel, answer?.selectedModel, model),
    preferredReasoningEffort: firstDefinedPreference(answer?.preferredReasoningEffort),
    planOnly: answer?.planOnly === true,
  };
}

// conversations[id] may already hold a stub when the answer arrives: socket
// updates for the title or the working folder come before it. The stub keeps
// what it has, and gets what it lacks from the answer. A list row has every
// field; its own empty effort is a value and stays.
export function withBootstrappedRow(row, answerRow) {
  const merged = { ...answerRow, ...(row || {}) };
  for (const [key, value] of Object.entries(answerRow)) {
    const own = row?.[key];
    if (key === 'preferredReasoningEffort' ? own === undefined : (own == null || own === '')) merged[key] = value;
  }
  return merged;
}

// Picks made on this page (a model, mode or effort; a billing switch), per chat
// and field, numbered in one sequence with the answers that carry preferences.
// An answer asked before a field was last touched here does not know it, so
// withPreferencePicks puts the page's value in its place: the picker stays as
// picked, and the next Send does not store the older value again. A pick in
// one chat never touches another chat's answer.
// The page cannot tell what the relay holds from its own history once a write
// was refused, failed or timed out, answers came out of order, or another
// device changed the chat while a write was out: then, when the chat's last
// write is answered, it asks (settlePreferenceWrite answers `ask`). Until that
// read answers, a refused field shows the relay's value as last known, never
// the refused one. What is kept per chat goes once its writes are answered and
// no answer asked before its last touch is still out.
let tick = 0;
const chats = new Map();
const answersOut = new Map();

function chatOf(conversationId) {
  const id = normalizePreferenceValue(conversationId);
  if (!chats.has(id)) chats.set(id, { fields: new Map(), open: new Set(), lastAnswered: 0, ask: false });
  return chats.get(id);
}

function entryOf(chat, field) {
  if (!chat.fields.has(field)) chat.fields.set(field, { pick: 0, touched: 0 });
  return chat.fields.get(field);
}

// What the relay was last known to hold, and the mark it is known at.
function setRelay(entry, value, mark) {
  if (entry.knowsRelay && mark < entry.relayMark) return;
  Object.assign(entry, { relay: value, relayMark: mark, knowsRelay: true });
}

function prune() {
  const oldestOut = answersOut.size ? Math.min(...answersOut.keys()) : Infinity;
  for (const [id, chat] of chats) {
    if (chat.open.size || chat.ask) continue;
    for (const [field, entry] of chat.fields) if (entry.touched <= oldestOut) chat.fields.delete(field);
    if (!chat.fields.size) chats.delete(id);
  }
}

/** A transcript, poll or preference read is sent: its mark, held until endPreferenceAnswer. */
export function beginPreferenceAnswer() {
  answersOut.set(tick, (answersOut.get(tick) || 0) + 1);
  return tick;
}

export function endPreferenceAnswer(mark) {
  const left = (answersOut.get(mark) || 0) - 1;
  if (left > 0) answersOut.set(mark, left);
  else answersOut.delete(mark);
  prune();
}

/** A preference write is sent. `fields`: field → value picked; `before`: the values before it. Answers the write's number. */
export function notePreferencePicks(conversationId, fields = {}, before = {}) {
  const seq = ++tick;
  const chat = chatOf(conversationId);
  chat.open.add(seq);
  for (const [field, value] of Object.entries(fields)) {
    const entry = entryOf(chat, field);
    if (!entry.knowsRelay && Object.hasOwn(before || {}, field)) setRelay(entry, before[field], 0);
    Object.assign(entry, { pick: seq, value, touched: seq });
  }
  return seq;
}

/** A change the relay already took (a billing switch): older answers do not put the value before it back. */
export function noteTakenPreferences(conversationId, fields = {}) {
  const seq = ++tick;
  const chat = chatOf(conversationId);
  for (const [field, value] of Object.entries(fields)) {
    Object.assign(entryOf(chat, field), { value, touched: seq });
  }
  prune();
}

// The chat's preferences as another device set them (a socket broadcast): news
// of the relay, but maybe older than the answer to a write of this page (the
// two come by different ways). Answers `apply`, the fields the page takes now
// (those with no write of this page out), and `ask`: the relay is asked once
// no write is out, so a broadcast that came late does not stand.
// News without any preference field says nothing of them: no read-back.
export function notePreferencesFromElsewhere(conversationId, values = {}) {
  if (!Object.values(values || {}).some(Boolean)) return { apply: {}, ask: false };
  const seq = ++tick;
  const chat = chatOf(conversationId);
  const apply = {};
  for (const [field, value] of Object.entries(values)) {
    if (!value) continue;
    const entry = entryOf(chat, field);
    setRelay(entry, value, seq);
    if (chat.open.has(entry.pick)) continue;
    Object.assign(entry, { value, touched: seq });
    apply[field] = value;
  }
  if (chat.open.size) chat.ask = true;
  prune();
  return { apply, ask: !chat.open.size };
}

// A write answered: `held` is the relay's answer (null when refused, failed or
// timed out), `sent` what it sent, `before` the values before its picks.
// Answers `apply` (field → value for the record and pickers) and `ask` (read
// the chat's preferences from the relay now).
export function settlePreferenceWrite(conversationId, seq, held, sent = {}, before = {}) {
  const chat = chats.get(normalizePreferenceValue(conversationId));
  if (!chat?.open.has(seq)) return { apply: {}, ask: false };
  chat.open.delete(seq);
  const settled = ++tick;
  const inOrder = seq > chat.lastAnswered;
  chat.lastAnswered = Math.max(chat.lastAnswered, seq);
  if (!held || !inOrder) chat.ask = true;
  const apply = {};
  if (held) {
    for (const field of Object.keys(sent)) {
      const value = held[field] || sent[field];
      if (!value) continue;
      const entry = entryOf(chat, field);
      if (inOrder) setRelay(entry, value, settled);
      if (entry.pick === seq) entry.touched = settled;
      if (chat.open.size || chat.ask) continue;
      Object.assign(entry, { value, touched: settled });
      apply[field] = value;
    }
  } else {
    for (const [field, entry] of chat.fields) {
      if (entry.pick !== seq) continue;
      const value = entry.knowsRelay ? entry.relay : before?.[field];
      Object.assign(entry, { value, touched: settled });
      apply[field] = value;
    }
  }
  const ask = !chat.open.size && chat.ask;
  if (ask) chat.ask = false;
  prune();
  return { apply, ask };
}

/** The answer with the page's values for fields touched after `askedMark` or with a write still out. */
export function withPreferencePicks(conversationId, answer, askedMark) {
  const chat = chats.get(normalizePreferenceValue(conversationId));
  if (!chat || !answer || typeof answer !== 'object') return answer;
  let kept = null;
  for (const [field, entry] of chat.fields) {
    const said = field === 'runtimeProviderType' ? answer.runtimeSession?.providerType ?? answer.runtimeProviderType : answer[field];
    if (entry.touched <= askedMark && !chat.open.has(entry.pick)) {
      // Newer news than what the page had: an answer asked before stays behind it.
      if (said) {
        entry.value = said;
        setRelay(entry, said, askedMark);
      }
      continue;
    }
    kept ||= { ...answer };
    if (field === 'runtimeProviderType' && answer.runtimeSession) kept.runtimeSession = { ...answer.runtimeSession, providerType: entry.value };
    kept[field] = entry.value;
  }
  return kept || answer;
}

// The chat's preferences read back from the relay: `load` answers them, null
// when the read failed or a newer read-back of the chat was sent meanwhile
// (only the newest one applies, however the answers cross).
let readBacks = 0;
const newestReadBack = new Map();
export async function readRelayPreferences(conversationId, load) {
  const id = normalizePreferenceValue(conversationId);
  const mine = ++readBacks;
  newestReadBack.set(id, mine);
  const answer = await Promise.resolve().then(load).catch(() => null);
  if (newestReadBack.get(id) !== mine) return null;
  newestReadBack.delete(id);
  return answer;
}

const READ_BACK_FIELDS = ['preferredRelayMode', 'preferredModel', 'preferredReasoningEffort'];

/** The relay's values that differ from the record's (an empty one counts, a missing one does not), or null. */
export function relayPreferenceChanges(record, values) {
  if (!record || !values || typeof values !== 'object') return null;
  const changes = {};
  for (const field of READ_BACK_FIELDS) {
    if (values[field] === undefined) continue;
    const value = normalizePreferenceValue(values[field]);
    if (value !== normalizePreferenceValue(record[field])) changes[field] = value;
  }
  return Object.keys(changes).length ? changes : null;
}

function normalizeModeList(modes = []) {
  return Array.isArray(modes)
    ? modes.map((mode) => String(mode || '').trim()).filter(Boolean)
    : [];
}

function normalizeModelList(models = []) {
  return Array.isArray(models)
    ? models.map((model) => String(model || '').trim()).filter(Boolean)
    : [];
}

export function resolveConversationComposerSelection({
  preferredRelayMode = '',
  preferredModel = '',
  selectedMode = '',
  selectedModel = '',
  supportedModes = [],
  supportedModels = [],
  fallbackMode = DEFAULT_FALLBACK_MODE,
  fallbackModel = '',
} = {}) {
  const allowedModes = normalizeModeList(supportedModes);
  const allowedModels = normalizeModelList(supportedModels);
  const modeFallback = allowedModes.includes(fallbackMode)
    ? fallbackMode
    : (allowedModes[0] || DEFAULT_FALLBACK_MODE);
  const preferredMode = String(preferredRelayMode || '').trim();
  const nextMode = allowedModes.includes(preferredMode)
    ? preferredMode
    : (allowedModes.includes(String(selectedMode || '').trim())
      ? String(selectedMode || '').trim()
      : modeFallback);

  const modelCandidates = [
    String(preferredModel || '').trim(),
    String(selectedModel || '').trim(),
    String(fallbackModel || '').trim(),
    allowedModels[0] || '',
  ].filter(Boolean);
  // Provider catalogs own their casing, so a stored id that only differs in
  // case still resolves to the catalog entry instead of dropping to a fallback.
  const matchAllowedModel = (candidate) => allowedModels.find(
    (allowed) => allowed === candidate || allowed.toLowerCase() === candidate.toLowerCase(),
  );
  const nextModel = allowedModels.length
    ? (modelCandidates.map(matchAllowedModel).find(Boolean) || allowedModels[0])
    : (modelCandidates[0] || '');

  return {
    mode: nextMode,
    model: nextModel,
  };
}

// Every effort rung any provider speaks, lowest first. 'ultracode' sits on top
// but is a Claude mode rather than "more thinking", so it is never a clamp
// target and a remembered ultracode does not degrade to xhigh (it falls
// through to the next candidate — the existing "drops cleanly" rule).
export const REASONING_EFFORT_LADDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];

function normalizeEffortList(efforts = []) {
  return (Array.isArray(efforts) ? efforts : [])
    .map((effort) => String(effort || '').trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Clamp rule, per candidate in priority order:
 *   1. the candidate itself when the model supports it;
 *   2. else the highest supported rung BELOW it, ignoring 'none'
 *      (gpt-5.6-terra@max → gpt-5.4-mini lands on xhigh);
 *   3. else the lowest supported rung ABOVE it, ignoring 'none'
 *      (a remembered 'minimal' on a model whose floor is 'low' → low);
 *   4. else the next candidate.
 * With no candidate usable: the lowest non-'none' rung the model offers (by
 * rung, whatever the list order), or 'none' when that is all there is; a
 * list with names off the ladder keeps its own order there. A caller with a
 * default of its own passes `fallback`, returned instead in that case.
 * Effort names off the ladder (image quality values, unknown providers) only
 * ever match exactly.
 */
export function nearestSupportedReasoningEffort(candidates = [], supportedEfforts = [], { fallback } = {}) {
  const options = normalizeEffortList(supportedEfforts);
  if (!options.length) return '';
  const rungOf = (effort) => REASONING_EFFORT_LADDER.indexOf(effort);
  const ranked = options
    .filter((option) => option !== 'none' && rungOf(option) >= 0)
    .sort((left, right) => rungOf(left) - rungOf(right));
  for (const candidate of normalizeEffortList(candidates)) {
    if (options.includes(candidate)) return candidate;
    const rung = rungOf(candidate);
    if (rung < 0 || candidate === 'ultracode') continue;
    const below = ranked.filter((option) => rungOf(option) < rung);
    if (below.length) return below[below.length - 1];
    const above = ranked.find((option) => rungOf(option) > rung && option !== 'ultracode');
    if (above) return above;
  }
  if (fallback !== undefined) return fallback;
  const lowest = ranked.find((option) => option !== 'ultracode');
  if (lowest && options.every((option) => rungOf(option) >= 0)) return lowest;
  return options.find((option) => option !== 'none') || options[0];
}

// Priority: an explicit request (conversation preference, or the effort being
// carried across a user model change) beats what the previous conversation left
// in the DOM. Reversing those two is what let a New Chat "high" become "low".
export function resolveComposerReasoningEffort({
  preferredEffort = '',
  storedEffort = '',
  currentEffort = '',
  supportedEfforts = [],
} = {}) {
  return nearestSupportedReasoningEffort(
    [preferredEffort, storedEffort, currentEffort],
    supportedEfforts,
  );
}

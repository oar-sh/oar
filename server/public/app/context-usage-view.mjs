/**
 * Renders the context-usage modal body from the provider-neutral payload that
 * `/api/context` returns (see `server/services/context-usage-view.mjs`).
 *
 * Kept DOM-free and dependency-light so it can be unit tested directly.
 */

import {
  AUTO_COMPACT_WINDOW_STOPS,
  autoCompactWindowToIndex,
  formatAutoCompactWindowLabel,
  parseAutoCompactWindow,
} from './auto-compact-window-options.mjs';
import { thinkingControlFor } from './claude-thinking-options.mjs';
import { fmtDate, fmtPercentText, t, tHtml } from './i18n-core.mjs';

// The SDK labels categories with names, not CSS. Anything unmapped falls back
// to a neutral swatch rather than rendering an invalid color.
const CATEGORY_COLORS = Object.freeze({
  gray: '#6e7681',
  grey: '#6e7681',
  blue: '#3b82f6',
  green: '#3fb950',
  orange: '#e3b341',
  yellow: '#e3b341',
  red: '#f85149',
  purple: '#a371f7',
  magenta: '#db61a2',
  cyan: '#39c5cf',
  white: '#c9d1d9',
});
const FALLBACK_CATEGORY_COLOR = '#6e7681';

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// `Number(null)` and `Number('')` are 0, not NaN, so a plain isFinite check
// would render "absent" as a real zero.
function toNullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function categoryColor(name) {
  const key = String(name || '').trim().toLowerCase();
  return CATEGORY_COLORS[key] || FALLBACK_CATEGORY_COLOR;
}

/**
 * 4823 → "4.8k", 221340 → "221.3k", 1000000 → "1.0M". Matches the compact
 * token formatting used by Claude Code's own context display.
 */
export function formatCompactTokens(value) {
  const n = toNullableNumber(value);
  if (n === null) return '—';
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  if (abs < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatUsagePercent(value, { digits = 1 } = {}) {
  const n = toNullableNumber(value);
  if (n === null) return '—';
  return fmtPercentText(n, { digits, useGrouping: false });
}

function renderBarSegments(categories, maxTokens) {
  const max = toNullableNumber(maxTokens);
  if (max === null || max <= 0) return '';
  return categories
    .map((category) => {
      const percent = toNullableNumber(category.percent);
      if (percent === null || percent <= 0) return '';
      return `<span class="ctx-usage-bar-seg" style="width:${percent}%;background:${categoryColor(category.color)}" title="${escapeHtml(category.name)}"></span>`; // i18n-ignore: markup, the name is the runtime's
    })
    .join('');
}

// Estimate wording keyed by the snapshot's estimate_kind; the fallback covers
// kinds added server-side before this file learns about them.
const ESTIMATE_NOTES = Object.freeze({
  'assistant-output-lower-bound':
    () => t('media.usage.estimateLowerBound', 'Estimated lower bound — this runtime does not report a full breakdown.'),
  'cursor-per-call-average':
    () => t('media.usage.estimateCursor', 'Estimated from the turn’s aggregate token usage — the Cursor runtime does not report context occupancy directly.'),
});

function estimateNoteText(estimateKind) {
  const kind = String(estimateKind || '').trim();
  if (Object.hasOwn(ESTIMATE_NOTES, kind)) return ESTIMATE_NOTES[kind]();
  return t('media.usage.estimate', 'Estimated — this runtime does not report context occupancy directly.');
}

function formatCapturedAt(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const stamp = new Date(raw);
  if (Number.isNaN(stamp.getTime())) return '';
  // The fields toLocaleString() shows: numeric date, time with seconds.
  return fmtDate(stamp, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
}

function renderRow({ name, tokens, percent, color, muted = false }) {
  const swatch = color === null
    ? '<span class="ctx-usage-swatch ctx-usage-swatch-empty"></span>'
    : `<span class="ctx-usage-swatch" style="background:${categoryColor(color)}"></span>`; // i18n-ignore: markup
  return `
    <tr class="${muted ? 'ctx-usage-row-muted' : ''}">
      <td class="ctx-usage-cat">${swatch}${escapeHtml(name)}</td>
      <td class="ctx-usage-num">${escapeHtml(formatCompactTokens(tokens))}</td>
      <td class="ctx-usage-num ctx-usage-pct">${escapeHtml(formatUsagePercent(percent))}</td>
    </tr>
  `;
}

// How the CLI describes where the effective threshold came from. Unknown
// sources are rendered verbatim rather than dropped, so a new CLI vocabulary
// still tells the user something.
const AUTOCOMPACT_SOURCE_LABELS = Object.freeze({
  auto: () => t('media.autocompact.source.auto', 'auto (model-tuned)'),
  'model-default': () => t('media.autocompact.source.modelDefault', 'model default'),
  settings: () => t('media.autocompact.source.settings', 'from settings'),
  env: () => t('media.autocompact.source.env', 'from {name}', { name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW' }),
  clientdata: () => t('media.autocompact.source.clientData', 'from client data'),
});

function autocompactSourceLabel(source) {
  const key = String(source || '').trim();
  if (!key) return '';
  const known = key.toLowerCase();
  return Object.hasOwn(AUTOCOMPACT_SOURCE_LABELS, known) ? AUTOCOMPACT_SOURCE_LABELS[known]() : key;
}

// The slider's notes. The window is read by the CLI only when it starts, so
// a new value takes effect through one session restart before a message, as
// soon as nothing is running.
export const AUTO_COMPACT_NOTE_TEXT = Object.freeze({
  get compactNext() { return t('media.autocompact.compactNext', 'The conversation will be compacted on the next message.'); },
  get afterTurn() { return t('media.autocompact.afterTurn', 'Applies after the current turn.'); },
  get afterBackground() { return t('media.autocompact.afterBackground', 'Applies when background work has finished.'); },
  get nextMessage() { return t('media.autocompact.nextMessage', 'Applies on the next message (the session restarts once).'); },
});

function normalizeDeferred(value) {
  const key = String(value || '').trim().toLowerCase();
  return key === 'turn' || key === 'background' || key === 'next-message' ? key : null;
}

/**
 * Which notes sit under the slider.
 *
 * - `warning`: the draft is a fixed window below the tokens already in use, so
 *   the next message starts with a compaction.
 * - `pending`: what is on the slider is not what the running session uses
 *   yet — an unsaved draft, a stored value the session was not started with
 *   (`activeWindow`, known only as a number), or a change the relay reports
 *   as held back (`deferred`). Worded by what it waits for. Payloads without
 *   the session fields only ever compare draft and stored.
 *
 * @returns {{ warning: string, pending: string }}
 */
export function autoCompactWindowNotes({
  draftWindow,
  storedWindow = null,
  activeWindow = null,
  deferred = null,
  turnRunning = false,
  usedTokens = null,
} = {}) {
  const stored = parseAutoCompactWindow(storedWindow);
  const draft = draftWindow === undefined ? stored : parseAutoCompactWindow(draftWindow);
  const active = toNullableNumber(activeWindow);
  const held = normalizeDeferred(deferred);
  const used = toNullableNumber(usedTokens);
  const warning = draft !== null && used !== null && draft < used ? AUTO_COMPACT_NOTE_TEXT.compactNext : '';
  const differs = draft !== stored
    || (active !== null && parseAutoCompactWindow(active) !== stored)
    || held !== null;
  let pending = '';
  if (differs) {
    if (held === 'turn' || turnRunning) pending = AUTO_COMPACT_NOTE_TEXT.afterTurn;
    else if (held === 'background') pending = AUTO_COMPACT_NOTE_TEXT.afterBackground;
    else pending = AUTO_COMPACT_NOTE_TEXT.nextMessage;
  }
  return { warning, pending };
}

/** The notes block's inner HTML (re-rendered live while the slider moves). */
export function renderAutoCompactNotesHtml(options = {}) {
  const { warning, pending } = autoCompactWindowNotes(options);
  return [
    warning
      ? `<div class="ctx-autocompact-note ctx-autocompact-warning" data-autocompact-note="compact-next">${escapeHtml(warning)}</div>`
      : '',
    pending
      ? `<div class="ctx-autocompact-note" data-autocompact-note="pending">${escapeHtml(pending)}</div>`
      : '',
  ].join('');
}

/**
 * The Claude-only auto-compact window control: a snap-stop slider over
 * AUTO_COMPACT_WINDOW_STOPS plus the measured effective threshold.
 *
 * No stop is annotated as out of the model's reach: the payload carries no
 * trustworthy model-limit field. `rawMaxTokens` tracks the ACTIVE setting, not
 * the model's own window (probed on claude-opus-5[1m]: no setting → 1000000,
 * setting 100000 → 100000), so annotating from it told a user who had just
 * pinned 100k that every larger stop was pointless.
 *
 * The slider is a draft while the modal is open (`draftWindow`, defaulting to
 * the stored window); the caller saves it when the modal closes.
 *
 * `isAutoCompactEnabled` is tri-state on purpose: `null`/`undefined` means the
 * runtime has not reported yet (no context-usage snapshot exists before the
 * first turn) and must not be read as "disabled" — auto-compact is on by
 * default, so claiming otherwise next to an unknown threshold is a lie.
 *
 * @returns {string} HTML, or '' when there is nothing to control
 */
export function renderAutoCompactControlHtml({
  autoCompactWindow = null,
  autoCompactThreshold = null,
  autocompactSource = null,
  isAutoCompactEnabled = null,
  maxTokens = null,
  draftWindow = undefined,
  activeAutoCompactWindow = null,
  autoCompactWindowDeferred = null,
  turnRunning = false,
  usedTokens = null,
} = {}) {
  const stored = parseAutoCompactWindow(autoCompactWindow);
  const window = draftWindow === undefined ? stored : parseAutoCompactWindow(draftWindow);
  const index = autoCompactWindowToIndex(window);
  const notesHtml = renderAutoCompactNotesHtml({
    draftWindow: window,
    storedWindow: stored,
    activeWindow: activeAutoCompactWindow,
    deferred: autoCompactWindowDeferred,
    turnRunning,
    usedTokens,
  });

  const threshold = toNullableNumber(autoCompactThreshold);
  const sourceLabel = autocompactSourceLabel(autocompactSource);
  const compactsAt = toNullableNumber(maxTokens) === null
    ? tHtml('media.autocompact.compactsAt', 'compacts at {threshold} tokens', { threshold: formatCompactTokens(threshold) })
    : tHtml('media.autocompact.compactsAtOf', 'compacts at {threshold} of {max} tokens', {
      threshold: formatCompactTokens(threshold),
      max: formatCompactTokens(maxTokens),
    });
  const effective = threshold === null
    ? `<span class="ctx-autocompact-muted">— ${tHtml('media.autocompact.unknown', '(known after the first turn)')}</span>`
    : `${compactsAt}${sourceLabel ? ` · ${escapeHtml(sourceLabel)}` : ''}`;

  // No toggle by design: the window is the only thing this control owns. Only
  // an explicit `false` from a real snapshot renders the note — unknown stays
  // silent rather than contradicting the "known after the first turn" line.
  const disabledNote = isAutoCompactEnabled === false
    ? `<div class="ctx-autocompact-note">${tHtml('media.autocompact.disabled', 'Auto-compact is disabled for this session.')}</div>`
    : '';

  return `
    <div class="ctx-autocompact">
      <div class="ctx-autocompact-row">
        <label for="ctx-autocompact-slider">${tHtml('media.autocompact.windowLabel', 'Auto-compact window:')}</label>
        <b id="ctx-autocompact-value">${escapeHtml(formatAutoCompactWindowLabel(window))}</b>
      </div>
      <input
        id="ctx-autocompact-slider"
        class="ctx-autocompact-slider"
        type="range"
        min="0"
        max="${AUTO_COMPACT_WINDOW_STOPS.length - 1}"
        step="1"
        value="${index}"
        aria-label="${escapeHtml(t('media.autocompact.window', 'Auto-compact window'))}"
      >
      <div class="ctx-autocompact-effective">${tHtml('media.autocompact.effective', 'Effective:')} ${effective}</div>
      ${disabledNote}
      <div id="ctx-autocompact-notes" class="ctx-autocompact-notes">${notesHtml}</div>
    </div>
  `;
}

// Wire value ↔ segmented-button value. Two states per axis: the relay's
// defaults are On + Summarized, and an unset conversation reads back as those,
// so a third "host default" button could not be stored distinctly from unset.
// Labels are functions, so each reads the active language.
const onLabel = () => t('common.choice.on', 'On');
const offLabel = () => t('common.choice.off', 'Off');
const THINKING_ENABLED_CHOICES = Object.freeze([
  { key: 'on', label: onLabel },
  { key: 'off', label: offLabel },
]);
const THINKING_DISPLAY_CHOICES = Object.freeze([
  { key: 'summarized', label: () => t('media.thinking.summarized', 'Summarized') },
  { key: 'omitted', label: () => t('media.thinking.hidden', 'Hidden') },
]);

/** Anything but an explicit off is on — the relay default. */
export function thinkingEnabledToKey(enabled) {
  return enabled === false ? 'off' : 'on';
}

export function thinkingEnabledFromKey(key) {
  return key !== 'off';
}

function renderThinkingButtons(axis, choices, activeKey) {
  return choices.map(({ key, label }) => `
        <button
          type="button"
          class="ctx-thinking-btn${key === activeKey ? ' is-active' : ''}"
          data-thinking-axis="${axis}"
          data-thinking-value="${key}"
          aria-pressed="${key === activeKey ? 'true' : 'false'}"
        >${escapeHtml(label())}</button>`).join('');
}

/**
 * Thinking control, rendered under the auto-compact slider for the providers
 * THINKING_CONTROL_PROVIDERS names (providerType left out: Claude's). One
 * whose model reasons anyway shows only the text row.
 *
 * Two axes with different application semantics (probed 2026-08-26, see
 * docs/plans/claude-thinking-control.md): display changes and turning
 * thinking ON apply on the next message; turning it OFF only applies when the
 * CLI process next starts — the CLI silently ignores mid-session disabling —
 * so the note states both rather than pretending one uniform rule.
 *
 * @returns {string} HTML
 */
export function renderThinkingControlHtml({ thinkingEnabled = true, thinkingDisplay = null, providerType = 'claude' } = {}) {
  const control = thinkingControlFor(providerType);
  if (!control) return '';
  const enabledKey = thinkingEnabledToKey(thinkingEnabled);
  const displayKey = String(thinkingDisplay || '').trim().toLowerCase() === 'omitted'
    ? 'omitted'
    : 'summarized';
  const enabledRow = control.toggle ? `
      <div class="ctx-thinking-row">
        <span class="ctx-thinking-label">${tHtml('media.thinking.label', 'Thinking:')}</span>
        <div class="ctx-thinking-group" role="group" aria-label="${escapeHtml(t('media.thinking.group', 'Thinking'))}">
${renderThinkingButtons('enabled', THINKING_ENABLED_CHOICES, enabledKey)}
        </div>
      </div>` : '';
  const note = control.toggle
    ? tHtml('media.thinking.noteToggle', 'Defaults are On and Summarized. Text changes and turning thinking on apply on the next message; turning it off applies to the next CLI session. Hiding the text does not reduce thinking or cost — it only keeps it out of the transcript.')
    : tHtml('media.thinking.noteText', 'Default is Summarized. The model reasons either way; Hidden leaves its thoughts out of the transcript from the next message on.');
  return `
    <div class="ctx-thinking">${enabledRow}
      <div class="ctx-thinking-row">
        <span class="ctx-thinking-label">${tHtml('media.thinking.textLabel', 'Thinking text:')}</span>
        <div class="ctx-thinking-group" role="group" aria-label="${escapeHtml(t('media.thinking.textGroup', 'Thinking text'))}">
${renderThinkingButtons('display', THINKING_DISPLAY_CHOICES, displayKey)}
        </div>
      </div>
      <div class="ctx-thinking-note">${note}</div>
    </div>
  `;
}

const THOUGHTS_EXPANDED_CHOICES = Object.freeze([
  { key: 'on', label: () => t('media.thoughts.expanded', 'Expanded') },
  { key: 'off', label: () => t('media.thoughts.collapsed', 'Collapsed') },
]);

/**
 * The mirror of Settings › Appearance "Expand thoughts while an agent works", for
 * every provider. A setting of this browser, so nothing goes to the relay:
 * the buttons write thoughts-preference.mjs and both places follow it.
 *
 * @returns {string} HTML
 */
export function renderThoughtsPreferenceHtml({ expanded = true } = {}) {
  const activeKey = expanded === false ? 'off' : 'on';
  const buttons = THOUGHTS_EXPANDED_CHOICES.map(({ key, label }) => `
          <button
            type="button"
            class="ctx-thoughts-btn${key === activeKey ? ' is-active' : ''}"
            data-thoughts-expanded="${key}"
            aria-pressed="${key === activeKey ? 'true' : 'false'}"
          >${escapeHtml(label())}</button>`).join('');
  return `
    <div class="ctx-thinking ctx-thoughts">
      <div class="ctx-thinking-row">
        <span class="ctx-thinking-label">💭 ${tHtml('media.thoughts.label', 'Thoughts')}</span>
        <div class="ctx-thinking-group" role="group" aria-label="${escapeHtml(t('media.thoughts.group', 'Thoughts while an agent works'))}">
${buttons}
        </div>
      </div>
      <div class="ctx-thinking-note">${tHtml('media.thoughts.note', 'Whether thoughts open while an agent works, in sub-agent bubbles and in the sub-agent viewer. A thought you fold or open by hand stays that way. Saved in this browser.')}</div>
    </div>
  `;
}

const STREAM_VIEW_CHOICES = Object.freeze([
  { key: 'on', label: onLabel },
  { key: 'off', label: offLabel },
]);

/**
 * The mirror of Settings › Appearance "Stream view", for every provider. A
 * setting of this browser (stream-view-preference.mjs); nothing goes to the
 * relay.
 *
 * @returns {string} HTML
 */
export function renderStreamViewPreferenceHtml({ on = false } = {}) {
  const activeKey = on === true ? 'on' : 'off';
  const buttons = STREAM_VIEW_CHOICES.map(({ key, label }) => `
          <button
            type="button"
            class="ctx-thoughts-btn ctx-stream-view-btn${key === activeKey ? ' is-active' : ''}"
            data-stream-view="${key}"
            aria-pressed="${key === activeKey ? 'true' : 'false'}"
          >${escapeHtml(label())}</button>`).join('');
  return `
    <div class="ctx-thinking ctx-stream-view">
      <div class="ctx-thinking-row">
        <span class="ctx-thinking-label">🧵 ${tHtml('media.streamView.label', 'Stream view')}</span>
        <div class="ctx-thinking-group" role="group" aria-label="${escapeHtml(t('media.streamView.group', 'Stream view'))}">
${buttons}
        </div>
      </div>
      <div class="ctx-thinking-note">${tHtml('media.streamView.note', 'Thoughts, tool calls and the reply of a turn as one list in the order they happened. Turns recorded before this version keep the grouped layout. Saved in this browser.')}</div>
    </div>
  `;
}

/**
 * The owner's switch for a session an agent started: may its agents start
 * sessions themselves (the relay_tool's one-level rule lifted for it)?
 * Only the owner sets it; no agent can.
 */
export function renderAgentSessionsControlHtml({ conversationId = '', mayCreateSessions = false } = {}) {
  return `
    <div class="ctx-agent-sessions">
      <label class="ctx-agent-sessions-row">
        <input type="checkbox" id="ctx-may-create-sessions" data-conversation-id="${escapeHtml(conversationId)}"${mayCreateSessions === true ? ' checked' : ''}>
        <span>${tHtml('media.agentSessions.label', 'Agents in this conversation may start sessions (even though an agent started it)')}</span>
      </label>
      <div class="ctx-thinking-note">${tHtml('media.agentSessions.note', 'An agent started this session, so its agents cannot start sessions of their own unless you allow it here. The limit of sessions at work, your Allow for the first one and the relay\'s "Agents may start and use sessions" setting still apply.')}</div>
    </div>
  `;
}

// Keep awake (keep-awake-control.mjs): its switch here, beside plan-only.
export { changeKeepAwake, renderKeepAwakeControlHtml } from './keep-awake-control.mjs';

/**
 * The owner's plan-only switch, for every session: agents cannot take it out
 * of plan mode while it is on (the owner still changes the mode freely).
 */
export function renderPlanOnlyControlHtml({ conversationId = '', planOnly = false } = {}) {
  return `
    <div class="ctx-agent-sessions ctx-plan-only">
      <label class="ctx-agent-sessions-row">
        <input type="checkbox" id="ctx-plan-only" data-conversation-id="${escapeHtml(conversationId)}"${planOnly === true ? ' checked' : ''}>
        <span>${tHtml('media.planOnly.label', 'Plan only: agents can\'t take this session out of plan mode')}</span>
      </label>
      <div class="ctx-thinking-note">${tHtml('media.planOnly.note', 'While this is on, an agent\'s message or settings change that names another mode is refused; you can still change the mode yourself. "Approve plan" runs one turn with write access and the session plans again after it. Agents may switch it off.')}</div>
    </div>
  `;
}

// A model limit is a round figure: 1M rather than 1.0M.
function formatModelLimit(value) {
  const n = toNullableNumber(value);
  if (n === null) return '—';
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  return formatCompactTokens(n);
}

/**
 * The headline of a Claude session, whose snapshot max is the compaction
 * window rather than the model's limit:
 * `60.9k used · compaction window 100.0k · model limit 1M` (the limit only
 * when known).
 */
export function formatCompactionWindowHeadline({ totalTokens, maxTokens, modelContextLimit = null } = {}) {
  if (toNullableNumber(totalTokens) === null || toNullableNumber(maxTokens) === null) return '';
  const parts = [
    t('media.usage.used', '{tokens} used', { tokens: formatCompactTokens(totalTokens) }),
    t('media.usage.compactionWindow', 'compaction window {tokens}', { tokens: formatCompactTokens(maxTokens) }),
  ];
  if (toNullableNumber(modelContextLimit) !== null && Number(modelContextLimit) > 0) {
    parts.push(t('media.usage.modelLimit', 'model limit {tokens}', { tokens: formatModelLimit(modelContextLimit) }));
  }
  return parts.join(' · ');
}

/**
 * @param {object|null} usage the `contextUsage` field of an /api/context response
 * @param {object} [options]
 * @param {boolean} [options.compactionWindow] the max is a compaction window
 *   (Claude): the headline names it, plus `modelContextLimit` when known
 * @returns {string} modal body HTML, or '' when there is nothing to render
 */
export function renderContextUsageHtml(usage, { compactionWindow = false, modelContextLimit = null } = {}) {
  if (!usage || typeof usage !== 'object') return '';
  const categories = Array.isArray(usage.categories) ? usage.categories : [];
  const hasTotals = toNullableNumber(usage.totalTokens) !== null
    && toNullableNumber(usage.maxTokens) !== null;
  if (!categories.length && !hasTotals) return '';

  let headline = '';
  if (hasTotals) {
    headline = compactionWindow
      ? formatCompactionWindowHeadline({
        totalTokens: usage.totalTokens,
        maxTokens: usage.maxTokens,
        modelContextLimit,
      })
      : t('media.usage.headline', '{used} / {max} tokens ({percent})', {
        used: formatCompactTokens(usage.totalTokens),
        max: formatCompactTokens(usage.maxTokens),
        percent: formatUsagePercent(usage.percentage, { digits: 0 }),
      });
  }

  const rows = categories.map((category) => renderRow(category)).join('');
  const freeRow = toNullableNumber(usage.freeTokens) !== null
    ? renderRow({
      name: t('media.usage.free', 'Free space'),
      tokens: usage.freeTokens,
      percent: usage.freePercent,
      color: null,
      muted: true,
    })
    : '';
  // Unused window the conversation may not occupy: without its own row the
  // reserve would just be missing from the table, since free space has it
  // subtracted out.
  const bufferRow = toNullableNumber(usage.bufferTokens) !== null && Number(usage.bufferTokens) > 0
    ? renderRow({
      name: t('media.usage.reserve', 'Auto-compact reserve'),
      tokens: usage.bufferTokens,
      percent: usage.bufferPercent,
      color: null,
      muted: true,
    })
    : '';

  // Deferred tool definitions are listed by the SDK but left out of
  // totalTokens, so the category rows legitimately sum higher than the
  // headline. Without this the table reads as an arithmetic error.
  const deferredNote = categories.some((category) => category.isDeferred === true)
    ? `<div class="ctx-usage-note">${tHtml('media.usage.deferred', 'Deferred tools are listed but not loaded, so they are not counted in the total.')}</div>`
    : '';

  const estimateNote = usage.isEstimate
    ? `<div class="ctx-usage-note">${escapeHtml(estimateNoteText(usage.estimateKind))}</div>`
    : '';
  const capturedNote = formatCapturedAt(usage.capturedAt)
    ? `<div class="ctx-usage-note">${usage.model
      ? tHtml('media.usage.asOfOn', 'As of the last completed turn ({time} on {model}).', { time: formatCapturedAt(usage.capturedAt), model: usage.model })
      : tHtml('media.usage.asOf', 'As of the last completed turn ({time}).', { time: formatCapturedAt(usage.capturedAt) })}</div>`
    : '';

  return `
    <div class="ctx-usage">
      ${usage.model ? `<div class="ctx-usage-model">${escapeHtml(usage.model)}</div>` : ''}
      ${headline ? `<div class="ctx-usage-headline">${escapeHtml(headline)}</div>` : ''}
      <div class="ctx-usage-bar">${renderBarSegments(categories, usage.maxTokens)}</div>
      ${estimateNote}
      ${deferredNote}
      ${capturedNote}
      <table class="ctx-usage-table">
        <thead>
          <tr><th>${tHtml('media.usage.category', 'Category')}</th><th class="ctx-usage-num">${tHtml('media.usage.tokens', 'Tokens')}</th><th class="ctx-usage-num">${tHtml('media.usage.usage', 'Usage')}</th></tr>
        </thead>
        <tbody>${rows}${freeRow}${bufferRow}</tbody>
      </table>
    </div>
  `;
}

// Pure helpers for Settings → Relays → Agent sessions: whether agents may
// start and use sessions on this relay, the longest time one relay_tool
// call may wait, and the loop guard (after how many prompts between agents
// the user is asked, and the conversations it is off for), and the agent
// rights (each right's level, and the sessions it is allowed for). DOM-free on purpose, like claude-cloud-ui.mjs: the section
// (agent-sessions-settings-ui.js) owns the elements, this module the decisions.
//
// One payload shape everywhere — GET and POST /api/settings/agent-sessions and
// the `agent_sessions_settings_updated` socket event:
//   { enabled, maxWaitSeconds, agentPromptsBeforeAsking, loopGuard: { off: [{ conversationId, title, since }] },
//     rights: { levels: { <right>: 'ask' | 'always' }, grants: [{ conversationId, title, right, since }] },
//     limits: { minWaitSeconds, maxWaitSeconds, stepSeconds, minAgentPrompts, maxAgentPrompts, agentPromptsStep },
//     maxActiveSessions }
// The relay stores seconds; the slider works in seconds too and only its label
// speaks minutes.

import { t } from './i18n-core.mjs';

export const AGENT_SESSIONS_SOCKET_EVENT = 'agent_sessions_settings_updated';

// What the relay enforces when it says nothing else; the markup starts there.
export const AGENT_SESSIONS_DEFAULT_WAIT_SECONDS = 600;
export const AGENT_SESSIONS_DEFAULT_AGENT_PROMPTS = 30;
export const AGENT_SESSIONS_DEFAULT_LIMITS = Object.freeze({
  minWaitSeconds: 120,
  maxWaitSeconds: 3600,
  stepSeconds: 60,
  minAgentPrompts: 10,
  maxAgentPrompts: 500,
  agentPromptsStep: 10,
});

function positiveNumber(value) {
  // No coercion of null, '' or true into a number.
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** The slider's range and step in seconds; anything unusable falls back. */
export function normalizeAgentSessionsLimits(raw, fallback = AGENT_SESSIONS_DEFAULT_LIMITS) {
  const minWaitSeconds = positiveNumber(raw?.minWaitSeconds) ?? fallback.minWaitSeconds;
  const maxCandidate = positiveNumber(raw?.maxWaitSeconds) ?? fallback.maxWaitSeconds;
  const minAgentPrompts = positiveNumber(raw?.minAgentPrompts) ?? fallback.minAgentPrompts ?? AGENT_SESSIONS_DEFAULT_LIMITS.minAgentPrompts;
  const maxAgentPrompts = positiveNumber(raw?.maxAgentPrompts) ?? fallback.maxAgentPrompts ?? AGENT_SESSIONS_DEFAULT_LIMITS.maxAgentPrompts;
  return {
    minWaitSeconds,
    maxWaitSeconds: Math.max(minWaitSeconds, maxCandidate),
    stepSeconds: positiveNumber(raw?.stepSeconds) ?? fallback.stepSeconds,
    minAgentPrompts,
    maxAgentPrompts: Math.max(minAgentPrompts, maxAgentPrompts),
    agentPromptsStep: positiveNumber(raw?.agentPromptsStep) ?? fallback.agentPromptsStep ?? AGENT_SESSIONS_DEFAULT_LIMITS.agentPromptsStep,
  };
}

/**
 * A loop guard limit the relay will accept: 0 (never ask), or inside the
 * limits on a step. Below the minimum it goes to whichever of 0 and the
 * minimum is nearer; something that is not a number becomes `fallback`.
 */
export function clampAgentPrompts(value, limits = AGENT_SESSIONS_DEFAULT_LIMITS, fallback = AGENT_SESSIONS_DEFAULT_AGENT_PROMPTS) {
  const { minAgentPrompts: min, maxAgentPrompts: max, agentPromptsStep: step } = normalizeAgentSessionsLimits(limits);
  const usable = (candidate) => (typeof candidate === 'number' || (typeof candidate === 'string' && candidate.trim())) && Number.isFinite(Number(candidate));
  const wanted = usable(value) ? Number(value) : (usable(fallback) ? Number(fallback) : AGENT_SESSIONS_DEFAULT_AGENT_PROMPTS);
  if (wanted < min) return wanted < min / 2 ? 0 : min;
  const stepped = min + Math.round((Math.min(max, wanted) - min) / step) * step;
  return stepped > max ? min + Math.floor((max - min) / step) * step : stepped;
}

/** 0 → "Never ask", 30 → "Ask after 30 prompts". */
export function formatAgentPromptsLabel(value) {
  return Number(value) === 0 ? t('claude.loopGuard.never', 'Never ask') : t('claude.loopGuard.askAfter', 'Ask after {count} prompts', { count: Number(value) });
}

function nonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** The off-list as the relay sent it: entries with a conversation id. */
function normalizeLoopGuardOff(raw) {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((entry) => entry && typeof entry === 'object' && typeof entry.conversationId === 'string' && entry.conversationId.trim())
    .map((entry) => ({
      conversationId: entry.conversationId.trim(),
      title: typeof entry.title === 'string' ? entry.title : '',
      since: typeof entry.since === 'string' ? entry.since : '',
    }));
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

// A translated line as HTML with its {name} in <strong>: text and value escaped.
function withStrong(template, name, value) {
  return escapeHtml(template).replace(`{${name}}`, () => `<strong>${escapeHtml(value)}</strong>`);
}

const revokeText = () => t('claude.right.revoke', 'Revoke');

/**
 * The off-list's rows: "Loop guard off for: <title> · Revoke", escaped. The
 * Revoke button carries the conversation id (data-loop-guard-revoke).
 */
export function loopGuardOffListHtml(entries = [], { disabled = false } = {}) {
  return (Array.isArray(entries) ? entries : []).map((entry) => {
    const title = entry.title || t('claude.loopGuard.sessionId', 'session {id}', { id: entry.conversationId.slice(0, 8) });
    return `<div class="agent-sessions-loop-guard-off-row"><span>${withStrong(t('claude.loopGuard.offFor', 'Loop guard off for: {title}'), 'title', title)}</span>`
      + ` <button type="button" class="preview-close agent-sessions-loop-guard-revoke" data-loop-guard-revoke="${escapeHtml(entry.conversationId)}"`
      + ` aria-label="${escapeHtml(t('claude.loopGuard.revokeLabel', 'Revoke: ask again for {title}', { title }))}"${disabled ? ' disabled' : ''}>${escapeHtml(revokeText())}</button></div>`;
  }).join('');
}

// ─── Agent rights ────────────────────────────────────────────────────────────
// What an agent may do only with the owner's say. The relay sends the rights
// Settings lists as the keys of `rights.levels`; the section draws those, in
// that order, and nothing else. Labels and help lines mirror AGENT_RIGHTS of
// shared/remote-relay-contract.mjs, which the browser cannot import (a test
// keeps them in step); a right missing here shows its id and a generic line.
export const AGENT_RIGHT_LABELS = Object.freeze({
  groups: t('claude.right.groups', 'Create session groups'),
  projects: t('claude.right.projects', 'Create projects'),
  slices: t('claude.right.slices', 'Plan milestones and slices'),
  milestones: t('claude.right.milestones', 'Close, park and unpark milestones'),
  pipelines: t('claude.right.pipelines', 'Create pipelines'),
});
export const AGENT_RIGHT_HELP = Object.freeze({
  groups: t('claude.right.groupsHelp', 'every agent on this relay may create session groups and place sessions in them without asking'),
  projects: t('claude.right.projectsHelp', 'every agent on this relay may create a project without asking'),
  slices: t('claude.right.slicesHelp', 'every agent on this relay may plan a project: add, change, reorder and drop its milestones and slices without asking'),
  milestones: t('claude.right.milestonesHelp', 'every agent on this relay may close, park and unpark a milestone without asking'),
  pipelines: t('claude.right.pipelinesHelp', 'every agent on this relay may create a pipeline without asking'),
});
const AGENT_RIGHT_HELP_FALLBACK = t('claude.right.fallbackHelp', 'every agent on this relay may do this without asking');
const AGENT_RIGHT_LEVEL_VALUES = ['ask', 'always'];
// A right's id as the relay names them; anything else is not drawn.
const AGENT_RIGHT_ID = /^[a-z][a-z0-9_-]{0,39}$/;

export function agentRightLabel(right) {
  return Object.hasOwn(AGENT_RIGHT_LABELS, right) ? AGENT_RIGHT_LABELS[right] : String(right ?? '');
}

function agentRightHelp(right) {
  return Object.hasOwn(AGENT_RIGHT_HELP, right) ? AGENT_RIGHT_HELP[right] : AGENT_RIGHT_HELP_FALLBACK;
}

function plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * `{ levels: { <right>: 'ask'|'always' }, grants: [{ conversationId, title,
 * right, since }] }` from the payload's `rights`, grants newest first; a
 * part the payload leaves out keeps `previous`'s. null when the payload has
 * no `rights` (an older relay): the caller keeps what it had.
 */
export function normalizeAgentRights(raw, previous = null) {
  if (!plainObject(raw)) return null;
  const levels = plainObject(raw.levels)
    ? Object.fromEntries(Object.entries(raw.levels)
      .filter(([right]) => AGENT_RIGHT_ID.test(right))
      .map(([right, level]) => [right, AGENT_RIGHT_LEVEL_VALUES.includes(level) ? level : 'ask']))
    : (previous?.levels ?? {});
  const grants = Array.isArray(raw.grants)
    ? raw.grants
      .filter((grant) => plainObject(grant)
        && typeof grant.conversationId === 'string' && grant.conversationId.trim()
        && typeof grant.right === 'string' && AGENT_RIGHT_ID.test(grant.right))
      .map((grant) => ({
        conversationId: grant.conversationId.trim(),
        title: typeof grant.title === 'string' ? grant.title : '',
        right: grant.right,
        since: typeof grant.since === 'string' ? grant.since : '',
      }))
      .sort((a, b) => b.since.localeCompare(a.since))
    : (previous?.grants ?? []);
  return { levels, grants };
}

/**
 * One block per right: its label, the two-state control (radios named per
 * right, labelled by the right's label) and what "Always allow" means.
 * `disabled` while a save runs.
 */
export function agentRightLevelsHtml(levels = {}, { disabled = false } = {}) {
  return Object.entries(plainObject(levels) ? levels : {}).map(([right, level]) => {
    const id = escapeHtml(right);
    const label = escapeHtml(agentRightLabel(right));
    const radio = (value, text) => `<label class="agent-sessions-right-choice"><input type="radio" name="agent-right-level-${id}" value="${value}"`
      + ` data-agent-right="${id}"${level === value ? ' checked' : ''}${disabled ? ' disabled' : ''}> ${text}</label>`;
    return `<div class="agent-sessions-right" data-agent-right-row="${id}">`
      + `<div class="settings-row agent-sessions-right-row settings-gap-xs" role="radiogroup" aria-labelledby="agent-right-label-${id}">`
      + `<span class="agent-sessions-right-label" id="agent-right-label-${id}">${label}</span>`
      + `<span class="agent-sessions-right-choices">${radio('ask', escapeHtml(t('claude.right.ask', 'Ask')))}${radio('always', escapeHtml(t('claude.right.always', 'Always allow')))}</span></div>`
      + `<div class="settings-help settings-gap-xs">${escapeHtml(t('claude.right.alwaysHelp', 'Always allow: {help}.', { help: agentRightHelp(right) }))}</div></div>`;
  }).join('');
}

/**
 * The grants' rows: "<right> allowed for: <title> · Revoke", escaped; a grant
 * without a title shows its conversation id. Revoke carries the conversation
 * id and the right (data-agent-right-revoke, data-agent-right-revoke-right).
 */
export function agentRightGrantsHtml(grants = [], { disabled = false } = {}) {
  return (Array.isArray(grants) ? grants : []).map((grant) => {
    const title = grant.title || grant.conversationId;
    const label = agentRightLabel(grant.right);
    return `<div class="agent-sessions-loop-guard-off-row agent-sessions-right-grant"><span>${withStrong(t('claude.right.allowedFor', '{right} allowed for: {title}', { right: label }), 'title', title)}</span>`
      + ` <button type="button" class="preview-close agent-sessions-right-revoke" data-agent-right-revoke="${escapeHtml(grant.conversationId)}"`
      + ` data-agent-right-revoke-right="${escapeHtml(grant.right)}"`
      + ` aria-label="${escapeHtml(t('claude.right.revokeLabel', 'Revoke: {right} asks again for {title}', { right: label, title }))}"${disabled ? ' disabled' : ''}>${escapeHtml(revokeText())}</button></div>`;
  }).join('');
}

/** The status line after a right's level was saved. */
export function agentRightLevelSavedText(right, level) {
  const label = agentRightLabel(right);
  return level === 'always'
    ? t('claude.right.savedAlways', '{right}: always allowed. Every agent on this relay may do it without asking.', { right: label })
    : t('claude.right.savedAsk', '{right}: agents ask first.', { right: label });
}

/** The status line after a grant was revoked. */
export function agentRightRevokedText(right) {
  return t('claude.right.revoked', '{right}: that session asks again.', { right: agentRightLabel(right) });
}

/**
 * A wait the relay will accept: inside the limits and on a step counted from
 * the minimum. Something that is not a number becomes `fallback`, clamped the
 * same way.
 */
export function clampWaitSeconds(value, limits = AGENT_SESSIONS_DEFAULT_LIMITS, fallback = AGENT_SESSIONS_DEFAULT_WAIT_SECONDS) {
  const { minWaitSeconds: min, maxWaitSeconds: max, stepSeconds: step } = normalizeAgentSessionsLimits(limits);
  const wanted = positiveNumber(value) ?? positiveNumber(fallback) ?? min;
  const bounded = Math.min(max, Math.max(min, wanted));
  const stepped = min + Math.round((bounded - min) / step) * step;
  // The last step may overshoot a maximum that is not on the grid.
  return stepped > max ? min + Math.floor((max - min) / step) * step : stepped;
}

/** 600 → "10 min", 150 → "2.5 min"; '' for something that is not a duration. */
export function formatWaitMinutesLabel(seconds) {
  const value = positiveNumber(seconds);
  if (value === null) return '';
  return t('claude.wait.minutes', '{minutes} min', { minutes: Math.round((value / 60) * 10) / 10 });
}

/**
 * The section's state from a payload. A field the payload does not carry keeps
 * what `previous` had (the first payload falls back to "off" and the defaults).
 */
export function normalizeAgentSessionsSettings(payload, previous = null) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return previous;
  const limits = payload.limits && typeof payload.limits === 'object'
    ? normalizeAgentSessionsLimits(payload.limits)
    : (previous?.limits || { ...AGENT_SESSIONS_DEFAULT_LIMITS });
  const maxActive = positiveNumber(payload.maxActiveSessions);
  return {
    enabled: typeof payload.enabled === 'boolean' ? payload.enabled : previous?.enabled === true,
    maxWaitSeconds: positiveNumber(payload.maxWaitSeconds)
      ?? previous?.maxWaitSeconds
      ?? AGENT_SESSIONS_DEFAULT_WAIT_SECONDS,
    agentPromptsBeforeAsking: nonNegativeInteger(payload.agentPromptsBeforeAsking)
      ?? previous?.agentPromptsBeforeAsking
      ?? AGENT_SESSIONS_DEFAULT_AGENT_PROMPTS,
    loopGuardOff: normalizeLoopGuardOff(payload.loopGuard?.off) ?? previous?.loopGuardOff ?? [],
    // null until a payload carried them: an older relay has none to show.
    rights: normalizeAgentRights(payload.rights, previous?.rights) ?? previous?.rights ?? null,
    limits,
    maxActiveSessions: maxActive !== null ? Math.floor(maxActive) : (previous?.maxActiveSessions ?? null),
  };
}

/**
 * What an answer to the GET means for the section:
 *   'loaded'      — the settings; show the section.
 *   'unsupported' — an older relay without the route (404, or a 200 that is not
 *                   the settings); hide the section.
 *   'failed'      — the relay could not be asked (offline, paused, 5xx); keep
 *                   what is shown.
 */
export function classifyAgentSessionsLoad(result) {
  if (!result || typeof result !== 'object') return 'failed';
  if (result.ok === true) return typeof result.enabled === 'boolean' ? 'loaded' : 'unsupported';
  return Number(result.status) === 404 ? 'unsupported' : 'failed';
}

/**
 * Everything the section draws, from its state. `settings` is null until the
 * relay answered; `unsupported` hides the section for good; `loadFailed` shows
 * it switched off with a note when the very first read failed.
 */
export function agentSessionsViewModel({ settings = null, unsupported = false, loadFailed = false, saving = false } = {}) {
  const known = !!settings && !unsupported;
  const limits = normalizeAgentSessionsLimits(settings?.limits);
  const value = positiveNumber(settings?.maxWaitSeconds) ?? AGENT_SESSIONS_DEFAULT_WAIT_SECONDS;
  const cap = positiveNumber(settings?.maxActiveSessions);
  return {
    hidden: unsupported || (!settings && !loadFailed),
    toggle: {
      checked: known && settings.enabled === true,
      disabled: !known || saving,
    },
    slider: {
      min: limits.minWaitSeconds,
      max: limits.maxWaitSeconds,
      step: limits.stepSeconds,
      value,
      label: formatWaitMinutesLabel(value),
      // Not tied to the switch: the limit also governs waits on paired relays.
      disabled: !known || saving,
    },
    capText: known && cap !== null
      ? t('claude.sessions.cap', 'At most {count} of them work at the same time per conversation.', { count: Math.floor(cap) })
      : '',
    // The loop guard: 0 or the range, so the input's own step runs from 0.
    agentPrompts: {
      min: 0,
      max: limits.maxAgentPrompts,
      step: limits.agentPromptsStep,
      value: nonNegativeInteger(settings?.agentPromptsBeforeAsking) ?? AGENT_SESSIONS_DEFAULT_AGENT_PROMPTS,
      label: formatAgentPromptsLabel(nonNegativeInteger(settings?.agentPromptsBeforeAsking) ?? AGENT_SESSIONS_DEFAULT_AGENT_PROMPTS),
      disabled: !known || saving,
    },
    loopGuardOff: {
      html: known ? loopGuardOffListHtml(settings.loopGuardOff, { disabled: saving }) : '',
      hidden: !known || !settings.loopGuardOff?.length,
    },
    rights: agentRightsView(known ? settings.rights : null, saving),
  };
}

/**
 * The rights' part: hidden without rights to list. `levels` (`[{ right,
 * level }]`) and `signature` (the rights listed, in order) let the section
 * keep its controls and only move them when the same rights come again.
 */
function agentRightsView(rights, saving) {
  const levels = plainObject(rights?.levels) ? rights.levels : {};
  const listed = Object.keys(levels);
  const grants = listed.length && Array.isArray(rights?.grants) ? rights.grants : [];
  return {
    hidden: !listed.length,
    signature: listed.join(' '),
    levels: listed.map((right) => ({ right, level: levels[right] })),
    levelsHtml: agentRightLevelsHtml(levels, { disabled: saving }),
    disabled: saving,
    grantsHtml: agentRightGrantsHtml(grants, { disabled: saving }),
    grantsHidden: !grants.length,
  };
}

/** The status line after a save the relay accepted. */
export function agentSessionsSavedText(change, settings) {
  if (change === 'enabled') {
    return settings?.enabled === true
      ? t('claude.sessions.enabled', 'Agents may start and use sessions on this relay now.')
      : t('claude.sessions.disabled', 'Agents can no longer start or use sessions on this relay.');
  }
  if (change === 'agentPromptsBeforeAsking') {
    return Number(settings?.agentPromptsBeforeAsking) === 0
      ? t('claude.loopGuard.savedNever', 'The loop guard never asks now.')
      : t('claude.loopGuard.saved', 'The loop guard asks after {count} prompts between agents.', { count: Number(settings?.agentPromptsBeforeAsking) });
  }
  if (change === 'loopGuardOff') return t('claude.loopGuard.revoked', 'The loop guard asks in that session again.');
  return t('claude.wait.saved', 'Agents may wait up to {wait} per tool call.', { wait: formatWaitMinutesLabel(settings?.maxWaitSeconds) });
}

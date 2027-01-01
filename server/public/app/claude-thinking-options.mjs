// Mirrors shared/claude-thinking.mjs, which the browser cannot import (only
// server/public is served). shared/claude-thinking.test.mjs asserts the two
// stay identical.
//
// Relay defaults: thinking ON, thoughts VISIBLE (summarized). Two states per
// axis — there is no "host default", because it could only be stored as SQL
// NULL, which is indistinguishable from "never set" once NULL means the relay
// default. Turning thinking off applies at the next CLI spawn (the CLI ignores
// a mid-session disable); everything else applies on the next message.

import { t } from './i18n-core.mjs';

export const DEFAULT_THINKING_ENABLED = true;

export const DEFAULT_THINKING_DISPLAY = 'summarized';

export const THINKING_DISPLAY_MODES = Object.freeze(['summarized', 'omitted']);

// The providers whose context settings modal shows the thinking control.
// toggle: the control can turn thinking off (the Claude CLI); without it the
// model reasons anyway and only its text can be hidden (Codex's reasoning
// summary, Gemini's thought summaries, agy's thought chunks).
export const THINKING_CONTROL_PROVIDERS = Object.freeze({
  claude: Object.freeze({ toggle: true }),
  'claude-api': Object.freeze({ toggle: true }),
  'openai-codex': Object.freeze({ toggle: false }),
  'codex-plan': Object.freeze({ toggle: false }),
  gemini: Object.freeze({ toggle: false }),
  'gemini-plan': Object.freeze({ toggle: false }),
});

/** The provider's thinking control ({toggle}), or null when it has none. */
export function thinkingControlFor(providerType) {
  const key = String(providerType || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(THINKING_CONTROL_PROVIDERS, key) ? THINKING_CONTROL_PROVIDERS[key] : null;
}

export function parseThinkingEnabled(value) {
  if (value === false || value === 0) return false;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'false' || text === '0' || text === 'off') return false;
    if (text === 'true' || text === '1' || text === 'on') return true;
    return DEFAULT_THINKING_ENABLED;
  }
  if (value === true || value === 1) return true;
  return DEFAULT_THINKING_ENABLED;
}

export function parseThinkingDisplay(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return text === 'omitted' ? 'omitted' : DEFAULT_THINKING_DISPLAY;
}

export function formatThinkingLabel({ enabled = DEFAULT_THINKING_ENABLED, display = DEFAULT_THINKING_DISPLAY } = {}) {
  const on = parseThinkingEnabled(enabled);
  if (parseThinkingDisplay(display) === 'omitted') {
    return on ? t('claude.thinking.onHidden', 'On · hidden') : t('claude.thinking.offHidden', 'Off · hidden');
  }
  return on ? t('claude.thinking.onVisible', 'On · visible') : t('claude.thinking.offVisible', 'Off · visible');
}

// The composer's settings label ("🔒 Opus 5.5 · high · Auto · 1M · Code").
// Pure and DOM-free: composer-settings-ui.js reads the selects' shown option
// texts and the billing toggle and hands them in.

export const COMPOSER_LABEL_SEPARATOR = ' · ';
export const COMPOSER_LOCK_GLYPH = '🔒';

// The effort select's placeholder when a model has no effort choice.
const UNAVAILABLE_EFFORT = 'unavailable';

// Values of the context-window select that are its default: the model's base
// window, or "auto" when the select is the image-size picker.
const DEFAULT_TIER_VALUES = new Set(['', 'default', 'auto']);

// Mode names the label shortens; the panel's select keeps the full name.
const SHORT_MODE_NAMES = new Map([['autopilot', 'Auto']]);

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

// The billing word that ends the label, by the billing toggle's value.
const BILLING_WORDS = Object.freeze({
  claude: Object.freeze({ text: 'Code', title: 'Billing: Claude subscription' }),
  'claude-api': Object.freeze({ text: 'API', title: 'Billing: API key' }),
});

/**
 * The billing word at the end of the label, from the billing toggle's state:
 * `{ visible, billing, text, title }`. Not shown when the toggle is hidden
 * or says no billing.
 */
export function composerBillingWord({ toggleVisible = false, billing = '' } = {}) {
  const value = clean(billing).toLowerCase();
  const word = toggleVisible ? BILLING_WORDS[value] : null;
  if (!word) return { visible: false, billing: '', text: '', title: '' };
  return { visible: true, billing: value, text: word.text, title: word.title };
}

/**
 * The label's parts, in order: model, effort, mode, context window, billing.
 * Each is `{ field, text }`; `field` names the panel field a tap on it opens
 * ('model' | 'effort' | 'mode' | 'tier' | 'billing'). The model part carries
 * `locked`, the billing part `billing` and `title`.
 *
 * - `cloud`: a cloud chat has no mode, effort or context window.
 * - an effort with no value or "Unavailable" is left out.
 * - the context window shows only when it is not the default.
 * - a hidden field (`hidden.mode` etc.) is left out.
 * - `billing` ('claude' | 'claude-api') adds the billing word; the caller
 *   passes it only while the billing toggle shows.
 */
export function composerSettingsLabelParts({
  model = '',
  locked = false,
  effort = '',
  effortValue = undefined,
  mode = '',
  tier = '',
  tierValue = '',
  billing = '',
  cloud = false,
  hidden = {},
} = {}) {
  const parts = [];
  const modelText = clean(model);
  if (modelText && !hidden.model) {
    parts.push({ field: 'model', text: modelText, locked: locked === true });
  }
  if (!cloud && !hidden.effort) {
    const effortText = clean(effort);
    const effortEmpty = effortValue !== undefined && clean(effortValue) === '';
    if (effortText && !effortEmpty && effortText.toLowerCase() !== UNAVAILABLE_EFFORT) {
      parts.push({ field: 'effort', text: effortText });
    }
  }
  if (!cloud && !hidden.mode) {
    const modeText = clean(mode);
    if (modeText) parts.push({ field: 'mode', text: SHORT_MODE_NAMES.get(modeText.toLowerCase()) || modeText });
  }
  if (!cloud && !hidden.tier) {
    const tierText = clean(tier);
    const value = clean(tierValue).toLowerCase();
    if (tierText && !DEFAULT_TIER_VALUES.has(value)) parts.push({ field: 'tier', text: tierText });
  }
  const word = composerBillingWord({ toggleVisible: true, billing });
  if (word.visible) parts.push({ field: 'billing', text: word.text, billing: word.billing, title: word.title });
  return parts;
}

/**
 * The label's two lines when it is tight: the model on top, the rest
 * ("effort · mode · Code") below. On one line they read as one.
 */
export function composerSettingsLabelLines(parts = []) {
  const list = Array.isArray(parts) ? parts : [];
  return {
    model: list.filter((part) => part.field === 'model'),
    rest: list.filter((part) => part.field !== 'model'),
  };
}

/** A part as it reads in the label: the model gets the lock in front. */
export function composerSettingsPartText(part) {
  if (!part) return '';
  return part.field === 'model' && part.locked ? `${COMPOSER_LOCK_GLYPH} ${part.text}` : part.text;
}

/** The whole label as one string, e.g. "🔒 Opus 5.5 · high · Autopilot · 1M". */
export function composerSettingsLabelText(input = {}) {
  const parts = Array.isArray(input) ? input : composerSettingsLabelParts(input);
  return parts.map(composerSettingsPartText).filter(Boolean).join(COMPOSER_LABEL_SEPARATOR);
}

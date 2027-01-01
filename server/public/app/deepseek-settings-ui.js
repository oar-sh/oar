// Settings → Providers → DeepSeek: the key (written, never read back), the
// switch, the commit attribution, the monthly budget for the usage card with
// its currency, the starting balance its balance bar measures from and, under
// Advanced, the base URL. The relay discovers the models when a key is saved.
// Below them, the import of DeepSeek's usage export (two CSV files) for the
// usage card.

import { importDeepSeekUsageExport as postDeepSeekUsageExport, loadDeepSeekSettings, updateDeepSeekSettings } from './api-client.js';
import { t, tp } from './i18n-core.mjs';
import { showTransientRelayNotice } from './store.js';

const DEFAULT_BASE_URL = 'https://api.deepseek.com';

let updateInFlight = false;
let inputsDirty = false;
// The starting balance field was typed in since the tab was filled.
let startingBalanceEdited = false;
let state = {
  configured: false,
  enabled: false,
  baseUrl: DEFAULT_BASE_URL,
  attribution: 'oar',
  monthlyBudget: null,
  // 'USD' or 'CNY'; null for a budget saved before the currency was stored
  // (the card reads it in the balance's currency), or no budget.
  monthlyBudgetCurrency: null,
  startingBalance: null,
  // What the relay says of the starting balance (for example that a later
  // top-up has replaced it), or null.
  startingBalanceNote: null,
};

const BUDGET_CURRENCIES = ['USD', 'CNY'];

const CONTROL_IDS = [
  'deepseek-api-key-input',
  'deepseek-attribution-select',
  'deepseek-monthly-budget-input',
  'deepseek-monthly-budget-currency-select',
  'deepseek-starting-balance-input',
  'deepseek-base-url-input',
  'deepseek-enabled-toggle',
  'deepseek-save-btn',
  'deepseek-remove-btn',
];

function element(id) {
  return document.getElementById(id);
}

function ensureInputTracking() {
  for (const id of ['deepseek-api-key-input', 'deepseek-attribution-select', 'deepseek-monthly-budget-input', 'deepseek-monthly-budget-currency-select', 'deepseek-starting-balance-input', 'deepseek-base-url-input']) {
    const input = element(id);
    if (!input || input.dataset.deepseekDirtyTracking === '1') continue;
    input.dataset.deepseekDirtyTracking = '1';
    input.addEventListener(input.tagName === 'SELECT' ? 'change' : 'input', () => {
      inputsDirty = true;
      if (id === 'deepseek-starting-balance-input') startingBalanceEdited = true;
    });
  }
}

function setControlsDisabled(disabled) {
  for (const id of CONTROL_IDS) {
    const control = element(id);
    if (control) control.disabled = disabled;
  }
}

export function applyDeepSeekSettingsState(settings = {}, { resetInputs = false } = {}) {
  ensureInputTracking();
  state = {
    configured: settings?.configured === true,
    enabled: settings?.configured === true && settings?.enabled === true,
    baseUrl: String(settings?.baseUrl || DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL,
    attribution: settings?.attribution === 'off' ? 'off' : 'oar',
    monthlyBudget: Number.isFinite(Number(settings?.monthlyBudget)) && Number(settings.monthlyBudget) > 0 ? Number(settings.monthlyBudget) : null,
    monthlyBudgetCurrency: BUDGET_CURRENCIES.includes(String(settings?.monthlyBudgetCurrency || '').toUpperCase())
      ? String(settings.monthlyBudgetCurrency).toUpperCase()
      : null,
    startingBalance: Number.isFinite(Number(settings?.startingBalance)) && Number(settings.startingBalance) > 0 ? Number(settings.startingBalance) : null,
    startingBalanceNote: String(settings?.startingBalanceNote || '').trim() || null,
  };
  const keepInputs = inputsDirty && !resetInputs;
  const keyInput = element('deepseek-api-key-input');
  if (keyInput && !keepInputs) {
    keyInput.value = '';
    keyInput.placeholder = state.configured
      ? t('providers.deepseek.keySavedPlaceholder', 'Saved API key (enter to replace)')
      : t('providers.deepseek.keyPlaceholder', 'DeepSeek API key…');
  }
  const attributionSelect = element('deepseek-attribution-select');
  if (attributionSelect && !keepInputs) attributionSelect.value = state.attribution;
  const budgetInput = element('deepseek-monthly-budget-input');
  if (budgetInput && !keepInputs) budgetInput.value = state.monthlyBudget === null ? '' : String(state.monthlyBudget);
  const budgetCurrencySelect = element('deepseek-monthly-budget-currency-select');
  // A new budget is in dollars unless chosen otherwise; a budget saved
  // without a currency stays in the balance's until one is chosen.
  if (budgetCurrencySelect && !keepInputs) budgetCurrencySelect.value = state.monthlyBudgetCurrency || (state.monthlyBudget === null ? 'USD' : '');
  const startingInput = element('deepseek-starting-balance-input');
  if (startingInput && !keepInputs) startingInput.value = state.startingBalance === null ? '' : String(state.startingBalance);
  const startingStatus = element('deepseek-starting-balance-status');
  if (startingStatus) {
    startingStatus.textContent = state.startingBalanceNote || '';
    startingStatus.hidden = !state.startingBalanceNote;
  }
  const baseUrlInput = element('deepseek-base-url-input');
  if (baseUrlInput && !keepInputs) baseUrlInput.value = state.baseUrl === DEFAULT_BASE_URL ? '' : state.baseUrl;
  if (resetInputs) {
    inputsDirty = false;
    startingBalanceEdited = false;
  }
  const toggle = element('deepseek-enabled-toggle');
  if (toggle) {
    toggle.checked = state.enabled;
    toggle.disabled = updateInFlight || !state.configured;
  }
  const removeButton = element('deepseek-remove-btn');
  if (removeButton) removeButton.disabled = updateInFlight || !state.configured;
  const status = element('deepseek-settings-status');
  if (status) {
    status.textContent = state.enabled
      ? t('providers.deepseek.statusEnabled', 'DeepSeek is enabled. Select DeepSeek in New Chat to use it.')
      : (state.configured
          ? t('providers.deepseek.statusDisabled', 'API key saved but currently disabled. Enable it to allow DeepSeek selection in New Chat.')
          : t('providers.deepseek.statusNotConfigured', 'Not configured.'));
    status.dataset.state = state.enabled ? 'active' : (state.configured ? 'saved' : 'unconfigured');
  }
  window.syncAutoModelAvailability?.();
  return state;
}

export async function refreshDeepSeekSettingsState() {
  const settings = await loadDeepSeekSettings();
  if (!settings) return null;
  return applyDeepSeekSettingsState(settings);
}

/** Called when the Settings modal opens. */
export async function syncDeepSeekSettingsInputs() {
  inputsDirty = false;
  startingBalanceEdited = false;
  ensureInputTracking();
  const status = element('deepseek-settings-status');
  const settings = await refreshDeepSeekSettingsState();
  if (!settings && status) {
    status.textContent = t('providers.deepseek.loadFailed', 'Unable to load DeepSeek settings.');
    status.dataset.state = 'error';
  }
}

async function runUpdate(payload, { successText, failureText, resetInputs = false }) {
  if (updateInFlight) return null;
  updateInFlight = true;
  setControlsDisabled(true);
  try {
    const result = await updateDeepSeekSettings(payload);
    if (!result) throw new Error(failureText);
    applyDeepSeekSettingsState(result, { resetInputs });
    const text = typeof successText === 'function' ? successText(result) : successText;
    showTransientRelayNotice(result.warning ? `${text} ${result.warning}` : text, result.warning ? 8000 : 4000);
    return result;
  } catch (error) {
    // A refused key removal (409) names the conversations in its message.
    alert(error?.message || failureText);
    return null;
  } finally {
    updateInFlight = false;
    setControlsDisabled(false);
    applyDeepSeekSettingsState(state);
  }
}

export async function saveDeepSeekSettings() {
  const apiKey = String(element('deepseek-api-key-input')?.value || '').trim();
  if (!apiKey && !state.configured) {
    alert(t('providers.deepseek.enterKey', 'Enter a DeepSeek API key.'));
    return;
  }
  const baseUrlText = String(element('deepseek-base-url-input')?.value || '').trim();
  const budgetText = String(element('deepseek-monthly-budget-input')?.value || '').trim();
  const monthlyBudget = budgetText ? Number(budgetText) : null;
  if (budgetText && !(Number.isFinite(monthlyBudget) && monthlyBudget >= 0)) {
    alert(t('providers.deepseek.budgetInvalid', 'The monthly budget must be an amount of zero or more, or empty for no budget bar.'));
    return;
  }
  const startingText = String(element('deepseek-starting-balance-input')?.value || '').trim();
  const startingBalance = startingText ? Number(startingText) : null;
  if (startingText && !(Number.isFinite(startingBalance) && startingBalance >= 0)) {
    alert(t('providers.deepseek.startingBalanceInvalid', 'The starting balance must be an amount of zero or more, or empty to measure from the balance after the last top-up.'));
    return;
  }
  await runUpdate({
    apiKey,
    attribution: String(element('deepseek-attribution-select')?.value || state.attribution),
    // Empty is DeepSeek's own endpoint.
    baseUrl: baseUrlText || null,
    // Empty (or zero) is no budget bar on the usage card. The currency goes
    // with the amount; empty is the balance's currency.
    monthlyBudget,
    monthlyBudgetCurrency: String(element('deepseek-monthly-budget-currency-select')?.value || '').trim() || null,
    // Empty (or zero): the balance bar measures from the balance after the
    // last top-up the relay has seen (before one, the highest balance read).
    startingBalance,
    // Typed in since the tab was filled: only then does the relay set a
    // starting balance a top-up has replaced anew (the same amount too). The
    // relay decides "replaced" itself, so a tab opened before a top-up was
    // seen does not bring the old amount back when another field is saved.
    startingBalanceEdited,
    enabled: state.configured ? state.enabled : true,
  }, {
    successText: t('providers.deepseek.saved', 'DeepSeek settings saved.'),
    failureText: t('providers.deepseek.saveFailed', 'Failed to save DeepSeek settings.'),
    resetInputs: true,
  });
}

export async function toggleDeepSeekProvider(enabled) {
  if (enabled && !state.configured) {
    applyDeepSeekSettingsState(state);
    alert(t('providers.deepseek.saveKeyFirst', 'Save a DeepSeek API key before enabling DeepSeek.'));
    return;
  }
  await runUpdate({ enabled: enabled === true }, {
    successText: (result) => (result.enabled
      ? t('providers.deepseek.enabled', 'DeepSeek enabled.')
      : t('providers.deepseek.disabled', 'DeepSeek disabled.')),
    failureText: t('providers.deepseek.updateFailed', 'Failed to update the DeepSeek provider.'),
  });
}

export async function removeDeepSeekSettings() {
  if (!state.configured) return;
  if (!confirm(t('providers.deepseek.removeConfirm', 'Remove the saved DeepSeek API key?'))) return;
  await runUpdate({ remove: true }, {
    successText: t('providers.deepseek.removed', 'DeepSeek API key removed.'),
    failureText: t('providers.deepseek.removeFailed', 'Failed to remove DeepSeek settings.'),
    resetInputs: true,
  });
}

// The export's times keep its offset: "2026-10-26T00:00:00+01:00" reads
// "2026-10-26 00:00 (UTC+01:00)".
function exportTimeLabel(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(String(value || ''));
  if (!match) return String(value || '');
  const zone = !match[3] || match[3] === 'Z' ? 'UTC' : `UTC${match[3]}`;
  return `${match[1]} ${match[2]} (${zone})`;
}

function listText(items) {
  if (items.length <= 1) return items.join('');
  return t('providers.deepseek.listAnd', '{list} and {last}', { list: items.slice(0, -1).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })), last: items.at(-1) });
}

/** The import's answer, in the panel. */
export function deepseekUsageImportSummaryText(summary = {}) {
  const days = Array.isArray(summary.days) ? summary.days : [];
  const models = Array.isArray(summary.models) ? summary.models : [];
  const keys = Array.isArray(summary.keys) ? summary.keys : [];
  const rows = Number(summary.rows) || 0;
  const parts = [];
  if (!rows) {
    parts.push(t('providers.deepseek.importNothing', 'Nothing to import: the export has no period that has ended.'));
  } else {
    const span = days.length > 1 ? t('providers.deepseek.importDaySpan', '{from} to {to}', { from: days[0], to: days.at(-1) }) : (days[0] || '');
    const params = { count: rows, span, models: models.length ? listText(models) : '' };
    if (span && models.length) {
      parts.push(tp('providers.deepseek.importedSpanModels', { one: 'Imported {count} row for {span}: {models}.', other: 'Imported {count} rows for {span}: {models}.' }, params));
    } else if (span) {
      parts.push(tp('providers.deepseek.importedSpan', { one: 'Imported {count} row for {span}.', other: 'Imported {count} rows for {span}.' }, params));
    } else if (models.length) {
      parts.push(tp('providers.deepseek.importedModels', { one: 'Imported {count} row: {models}.', other: 'Imported {count} rows: {models}.' }, params));
    } else {
      parts.push(tp('providers.deepseek.imported', { one: 'Imported {count} row.', other: 'Imported {count} rows.' }, params));
    }
  }
  const skipped = Array.isArray(summary.skippedPeriods) ? summary.skippedPeriods.length : 0;
  if (skipped) {
    parts.push(tp('providers.deepseek.importSkipped', { one: '{count} period not ended yet left out.', other: '{count} periods not ended yet left out.' }, { count: skipped }));
  }
  const currencies = Array.isArray(summary.currencies) ? summary.currencies : [];
  const cardCurrency = summary.cardCurrency || '';
  const exportCurrency = currencies.length ? listText(currencies) : '';
  if (rows && summary.savedKeyMatched && summary.currencyMatched === false) {
    parts.push(exportCurrency
      ? t('providers.deepseek.importCurrencyMismatch', 'The export is in {exportCurrency}, the usage card in {cardCurrency} (the balance\'s): the card does not use these figures and stays estimated.', { exportCurrency, cardCurrency })
      : t('providers.deepseek.importOtherCurrency', 'The export is in another currency, the usage card in {cardCurrency} (the balance\'s): the card does not use these figures and stays estimated.', { cardCurrency }));
  } else if (rows && summary.savedKeyMatched) {
    const through = exportTimeLabel(summary.through);
    parts.push(exportCurrency
      ? t('providers.deepseek.importUsedInCurrency', 'The usage card shows the saved key\'s figures ({currency}) on the export\'s days through {through}, estimated on the others.', { currency: exportCurrency, through })
      : t('providers.deepseek.importUsed', 'The usage card shows the saved key\'s figures on the export\'s days through {through}, estimated on the others.', { through }));
    if (!cardCurrency && exportCurrency) {
      parts.push(t('providers.deepseek.importUsedWhileBalance', 'It uses them while the balance is in {currency}.', { currency: exportCurrency }));
    }
  } else if (rows && summary.savedKeyFp) {
    parts.push(keys.length
      ? t('providers.deepseek.importKeyNotInExportOnly', 'The saved key ({fingerprint}) is not in this export, only {keys}; the usage card stays estimated.', { fingerprint: summary.savedKeyFp, keys: listText(keys.map((key) => key.keyFp)) })
      : t('providers.deepseek.importKeyNotInExport', 'The saved key ({fingerprint}) is not in this export; the usage card stays estimated.', { fingerprint: summary.savedKeyFp }));
  } else if (rows) {
    parts.push(t('providers.deepseek.importNoKey', 'No DeepSeek key is saved: save the key this export belongs to and the usage card shows its figures.'));
  }
  return parts.join(' ');
}

let importInFlight = false;

function setImportStatus(text, stateName) {
  const status = element('deepseek-usage-import-status');
  if (!status) return;
  status.textContent = text;
  status.dataset.state = stateName;
}

export async function importDeepSeekUsageExport() {
  if (importInFlight) return null;
  const amountFile = element('deepseek-usage-amount-input')?.files?.[0] || null;
  const costFile = element('deepseek-usage-cost-input')?.files?.[0] || null;
  if (!amountFile || !costFile) {
    setImportStatus(t('providers.deepseek.importChooseFiles', 'Choose both files of the export: the amount file and the cost file.'), 'error');
    return null;
  }
  const button = element('deepseek-usage-import-btn');
  importInFlight = true;
  if (button) button.disabled = true;
  setImportStatus(t('providers.deepseek.importing', 'Importing…'), 'saved');
  try {
    const [amount, cost] = await Promise.all([amountFile.text(), costFile.text()]);
    const result = await postDeepSeekUsageExport({ amount, cost });
    if (!result?.ok) throw new Error(t('providers.deepseek.importUnreachable', 'The relay could not be reached.'));
    const used = result.summary?.savedKeyMatched && result.summary?.currencyMatched !== false;
    setImportStatus(deepseekUsageImportSummaryText(result.summary), used ? 'active' : 'saved');
    return result;
  } catch (error) {
    setImportStatus(String(error?.message || t('providers.deepseek.importFailed', 'The import failed.')), 'error');
    return null;
  } finally {
    importInFlight = false;
    if (button) button.disabled = false;
  }
}

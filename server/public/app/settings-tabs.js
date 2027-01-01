import { keepSelectedTabInView, revealSelectedTabs, sortTabsByLabel, watchTabStripFades } from './tab-strip-fade.mjs';
import { getProviderReadiness } from './provider-readiness.mjs';
import { t } from './i18n-core.mjs';

const SETTINGS_TAB_STORAGE_KEY = 'copilot_settings_tab';
export const SETTINGS_TAB_SHOWN_EVENT = 'oar:settings-tab-shown';
const SETTINGS_PROVIDER_TAB_STORAGE_KEY = 'copilot_settings_provider_tab';

// General leads: `SETTINGS_TABS[0]` is the tab a first-time visitor lands on.
// A remembered tab or a deep link to General still lands there after its
// Appearance block got a tab of its own.
export const SETTINGS_TABS = ['general', 'appearance', 'providers', 'tools', 'mcp-servers', 'relays', 'security', 'browser-link', 'previews', 'shares', 'notifications', 'bots'];
// The provider sub-tabs. The strip shows them A to Z by label
// (sortProviderTabStrip), hidden ones in their place. A first-time visitor
// lands on Copilot's while it is on, else on the first provider that is on.
const SETTINGS_PROVIDER_TABS = ['copilot', 'openai', 'codex', 'claude', 'claude-api', 'claude-cloud', 'grok', 'cursor', 'deepseek', 'gemini', 'qwen'];

let settingsTabsBound = false;

function readLocalStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorage(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function normalizeTab(raw, allowed) {
  const value = String(raw || '').trim().toLowerCase();
  return allowed.includes(value) ? value : '';
}

function storedSettingsTab() {
  return normalizeTab(readLocalStorage(SETTINGS_TAB_STORAGE_KEY), SETTINGS_TABS) || SETTINGS_TABS[0];
}

/** The provider strip and its buttons A to Z by label; none without the dialog. */
function sortedProviderTabs(root) {
  const strip = root?.querySelector?.('#settings-modal .settings-subtab-strip');
  const buttons = strip ? Array.from(strip.querySelectorAll('[data-settings-provider-tab]')) : [];
  return { strip, buttons: sortTabsByLabel(buttons, (button) => button.textContent) };
}

/** Puts the provider strip in label order; returns the tab ids as shown. */
export function sortProviderTabStrip(root = globalThis.document) {
  const { strip, buttons } = sortedProviderTabs(root);
  if (strip) strip.append(...buttons);
  return buttons.map((button) => button.dataset.settingsProviderTab);
}

/**
 * Copilot's tab while it is on (by its switch), else the first tab in strip
 * order whose provider is on; Copilot's with none. `order`: the tab ids as
 * shown, the strip's by default.
 */
export function firstEnabledProviderTab(readiness = getProviderReadiness(), order = null) {
  // Native OpenAI's and Codex's sections are in the OpenAI tab.
  // Gemini's providers (the plan and the API key) share the Gemini tab.
  const tabOf = { github: 'copilot', 'openai-api': 'openai', 'openai-codex': 'openai', 'codex-plan': 'codex', 'gemini-plan': 'gemini' };
  const on = new Set((readiness?.ready || []).map((id) => tabOf[id] || id));
  if (readiness && readiness.copilot !== 'off') on.add('copilot');
  if (on.has('copilot')) return 'copilot';
  const tabs = order || sortedProviderTabs(globalThis.document).buttons.map((button) => button.dataset.settingsProviderTab);
  return tabs.find((tab) => on.has(tab)) || 'copilot';
}

function storedProviderTab() {
  return normalizeTab(readLocalStorage(SETTINGS_PROVIDER_TAB_STORAGE_KEY), SETTINGS_PROVIDER_TABS)
    || firstEnabledProviderTab();
}

function settingsElements(attribute) {
  return Array.from(document.querySelectorAll(`#settings-modal [${attribute}]`));
}

// One strip + its panels: mark the selected button/panel and hide the rest.
function applyTabState(buttonAttribute, panelAttribute, active) {
  const buttons = settingsElements(buttonAttribute);
  if (!buttons.length) return false;
  for (const button of buttons) {
    const selected = button.getAttribute(buttonAttribute) === active;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-selected', selected ? 'true' : 'false');
    button.tabIndex = selected ? 0 : -1;
  }
  for (const panel of settingsElements(panelAttribute)) {
    const selected = panel.getAttribute(panelAttribute) === active;
    panel.classList.toggle('active', selected);
    panel.hidden = !selected;
  }
  return true;
}

function focusTabByOffset(strip, current, offset) {
  const buttons = Array.from(strip.querySelectorAll('[data-settings-tab], [data-settings-provider-tab]'))
    .filter((button) => !button.disabled && !button.hidden);
  if (!buttons.length) return;
  const index = buttons.indexOf(current);
  const next = offset === 'home'
    ? buttons[0]
    : offset === 'end'
      ? buttons[buttons.length - 1]
      : buttons[(index + offset + buttons.length) % buttons.length];
  if (!next) return;
  next.focus();
  next.click();
}

function handleTabKeydown(event) {
  const button = event.target?.closest?.('[data-settings-tab], [data-settings-provider-tab]');
  if (!button) return;
  const strip = button.closest('.settings-tab-strip');
  if (!strip) return;
  const offset = {
    ArrowRight: 1,
    ArrowDown: 1,
    ArrowLeft: -1,
    ArrowUp: -1,
    Home: 'home',
    End: 'end',
  }[event.key];
  if (offset === undefined) return;
  event.preventDefault();
  focusTabByOffset(strip, button, offset);
}

function handleTabClick(event) {
  const topTab = event.target?.closest?.('[data-settings-tab]');
  if (topTab) {
    selectSettingsTab(topTab.dataset.settingsTab);
    return;
  }
  const providerTab = event.target?.closest?.('[data-settings-provider-tab]');
  if (providerTab) selectSettingsTab(null, providerTab.dataset.settingsProviderTab);
}

export function ensureSettingsTabsBound() {
  if (settingsTabsBound) return;
  const modal = document.getElementById('settings-modal');
  if (!modal) return;
  settingsTabsBound = true;
  sortProviderTabStrip();
  watchTabStripFades();
  modal.addEventListener('click', handleTabClick);
  modal.addEventListener('keydown', handleTabKeydown);
}

// `tab` / `providerTab` are optional: anything omitted (or unknown) falls back
// to the last selection persisted in localStorage.
export function selectSettingsTab(tab, providerTab) {
  ensureSettingsTabsBound();
  const nextTab = normalizeTab(tab, SETTINGS_TABS) || storedSettingsTab();
  const nextProviderTab = normalizeTab(providerTab, SETTINGS_PROVIDER_TABS) || storedProviderTab();
  const previousTab = document.querySelector('#settings-modal [data-settings-tab][aria-selected="true"]')?.dataset.settingsTab;
  if (applyTabState('data-settings-tab', 'data-settings-panel', nextTab)) {
    writeLocalStorage(SETTINGS_TAB_STORAGE_KEY, nextTab);
    // A tab switched to re-reads what it shows (Relays: the relay name).
    if (nextTab !== previousTab && typeof window !== 'undefined' && window.CustomEvent) {
      window.dispatchEvent(new window.CustomEvent(SETTINGS_TAB_SHOWN_EVENT, { detail: { tab: nextTab } }));
    }
  }
  if (applyTabState('data-settings-provider-tab', 'data-settings-provider-panel', nextProviderTab)) {
    writeLocalStorage(SETTINGS_PROVIDER_TAB_STORAGE_KEY, nextProviderTab);
  }
  // The selected tabs whole, clear of the strips' fades (a closed dialog
  // is not laid out: openSettingsModal does it again once it shows).
  revealSettingsTabs();
  return { tab: nextTab, providerTab: nextProviderTab };
}

/** Each Settings strip: its selected tab scrolled into view, its fade marked. */
export function revealSettingsTabs() {
  const modal = document.getElementById('settings-modal');
  if (modal) revealSelectedTabs(modal);
}

/**
 * A quiet dot on a top tab (agent auth §13.2, 3b: "Recommended" on Security
 * while a new relay token is recommended), or none. No count, no motion.
 */
export function setSettingsTabDot(tab, on, label = t('settingsPickers.tabDot.recommended', 'Recommended')) {
  const name = normalizeTab(tab, SETTINGS_TABS);
  const button = name ? document.querySelector(`#settings-modal [data-settings-tab="${name}"]`) : null;
  if (!button) return false;
  // The dot widens its tab: the selected tab stays in view if it was.
  const strip = button.closest('.settings-tab-strip');
  const change = () => {
    let dot = button.querySelector('.settings-tab-dot');
    if (!on) {
      dot?.remove();
      return false;
    }
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'settings-tab-dot';
      dot.setAttribute('role', 'img');
      button.append(dot);
    }
    dot.setAttribute('aria-label', label);
    dot.title = label;
    return true;
  };
  return strip ? keepSelectedTabInView(strip, change) : change();
}

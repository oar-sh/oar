/**
 * The figures of a Check Usage card outside its charts, under the card's
 * Cost / Tokens switch (plan-usage-chart-window.mjs).
 *
 * A figure (a fact note, a detail row) with a token twin (`tokens: { value,
 * hint? }`, plan-usage-contract.mjs) is drawn twice, the money and the
 * tokens, and the switch shows one of the two. An amount of money without a
 * twin (a cap, a budget, a balance, vendor dollars) stays as it is in both
 * modes and gets a small "money" mark in Tokens mode: `money: true` from the
 * relay, or a value that reads as money, so a card kept from before the
 * relay sent either field is marked too and never shows an empty token
 * figure. Everything is in the markup; the switch only hides and shows.
 */

import { escapeHtml } from './context-usage-view.mjs';
import { t } from './i18n-core.mjs';

const MONEY_UNITS = Object.freeze(['usd', 'cny']);

/**
 * Whether a figure's text is an amount of money: "$1.23", "¥0.0042", "USD 1.23",
 * a locale's "1,23 $", "12,50 US$" or "12,50 $US", or a currency code before the
 * number ("CNY 2.00"; only ISO codes, so "GPT 4" or "CPU 2" is not money). Keep it
 * in line with the relay's looksLikeMoney (server/services/plan-usage-contract.mjs).
 */
export function looksLikeMoney(value) {
  return /\p{Sc}\s?\d|\d\s?[A-Z]{0,3}\p{Sc}|\b(?:USD|CNY|JPY|EUR)\s?\d/u.test(String(value ?? ''));
}

/** A figure's token twin as `{ value, hint }` (`hint` null when it keeps the figure's), or null. */
export function figureTokens(figure) {
  const value = String(figure?.tokens?.value ?? '').trim();
  if (!value) return null;
  const hint = String(figure.tokens.hint ?? '').trim();
  return { value, hint: hint || null };
}

/** A fact note or detail row that is money in both modes. */
export function figureIsMoney(figure) {
  return !figureTokens(figure) && (figure?.money === true || looksLikeMoney(figure?.value));
}

/** A meter whose amounts are money. */
export function meterIsMoney(meter) {
  return meter?.money === true || MONEY_UNITS.includes(String(meter?.unit ?? ''));
}

/** Whether a card has a figure the switch flips (so it needs the switch). */
export function cardHasTokenFigures(card) {
  const notes = Array.isArray(card?.notes) ? card.notes : [];
  const rows = (Array.isArray(card?.details) ? card.details : []).flatMap((section) => (Array.isArray(section?.rows) ? section.rows : []));
  return [...notes, ...rows].some((figure) => figureTokens(figure) !== null);
}

const shownIn = (mode, unit) => ` data-figure-unit="${mode}"${mode === unit ? '' : ' hidden'}`;

/** The mark of an amount that stays money, shown in Tokens mode only. */
export function moneyMarkHtml(unit) {
  return `<span class="plan-usage-flag plan-usage-money-mark"${shownIn('tokens', unit)} title="${escapeHtml(t('usage.figure.moneyTitle', 'An amount of money; there is no token count for it'))}">${escapeHtml(t('usage.figure.money', 'money'))}</span>`;
}

/**
 * One piece of a figure in both units: `render(text)` gives the markup of a
 * text, `className` the class of the two spans.
 */
export function figureUnitHtml(costText, tokensText, unit, { className = '', render = escapeHtml } = {}) {
  const classAttr = className ? ` class="${className}"` : '';
  return `<span${classAttr}${shownIn('cost', unit)}>${render(costText ?? '')}</span><span${classAttr}${shownIn('tokens', unit)}>${render(tokensText)}</span>`;
}

/**
 * Show the figures under `root` in `unit`: of every figure drawn in both
 * units the one of the other unit is hidden, and so is the "money" mark
 * outside Tokens mode.
 */
export function applyFigureUnit(root, unit) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  for (const element of root.querySelectorAll('[data-figure-unit]')) {
    element.hidden = element.getAttribute('data-figure-unit') !== unit;
  }
}

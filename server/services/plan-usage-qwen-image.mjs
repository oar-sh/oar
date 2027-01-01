'use strict';

/**
 * The "Qwen images" row of the Check Usage image card
 * (plan-usage-openai-image.mjs): the Qwen spend state of
 * shared/qwen-image-spend.mjs against its own daily cap, beside the OpenAI
 * figures. The browser redraws it from the card's `imageSpend.qwen`; these
 * meters and notes are what a reader without it sees.
 */

import { buildMeter, roundCurrency, toFiniteNumber } from './plan-usage-contract.mjs';
import { OPENAI_IMAGE_CAP_WARN_RATIO, formatOpenAIImageUsd } from '../../shared/openai-image-spend.mjs';
import { QWEN_IMAGE_CAP_PLACE } from '../../shared/qwen-image-spend.mjs';
import { tServer } from '../i18n.mjs';

/** The row's name, also the card's label on a relay with Qwen images only. */
export function qwenImageRowLabel(locale = 'en') {
  return tServer(locale, 'planUsage.qwenImage.rowLabel', 'Qwen images');
}
export const QWEN_IMAGE_ROW_LABEL = qwenImageRowLabel('en');

// The ids of the row's meter and figures (the browser replaces them).
export const QWEN_IMAGE_ROW_IDS = Object.freeze({
  meter: 'qwen-images-daily-cap',
  today: 'qwen-images-today',
  month: 'qwen-images-month',
  chat: 'qwen-images-this-chat',
  unavailable: 'qwen-images-unavailable',
});

const usd = (value) => Math.max(0, toFiniteNumber(value) ?? 0);

/**
 * The row: `{ meters, notes, messages }`, or null when there is nothing to
 * show (Qwen is not set up and nothing was booked this month). `qwen` is
 * `{ state, error, configured }`; `locale` is the reader's UI locale.
 */
export function buildQwenImageRow(qwen = null, { locale = 'en' } = {}) {
  if (!qwen || typeof qwen !== 'object') return null;
  const { state = null, error = null, configured = false } = qwen;
  if (!state) {
    if (!configured || !error) return null;
    return {
      meters: [],
      notes: [{ id: QWEN_IMAGE_ROW_IDS.unavailable, text: tServer(locale, 'planUsage.qwenImage.unavailable', 'This relay\'s Qwen image spend could not be read: {error}.', { error }) }],
      messages: [],
    };
  }
  const spent = usd(state.spentUsd);
  const reserved = usd(state.reservedUsd);
  const month = usd(state.monthUsd);
  if (!configured && month <= 0 && spent <= 0 && reserved <= 0) return null;

  const capUsd = toFiniteNumber(state.capUsd);
  const hasCap = capUsd !== null && capUsd > 0;
  const used = roundCurrency(spent + reserved);
  const allowed = state.allowedToday === true;
  const messages = [];
  if (hasCap && state.reached === true) {
    messages.push(allowed
      ? tServer(locale, 'planUsage.qwenImage.reachedAllowed', 'Today\'s Qwen image spend has reached its daily cap of {cap}; Qwen image turns run anyway, because the owner allowed them for today.', { cap: formatOpenAIImageUsd(capUsd) })
      : tServer(locale, 'planUsage.qwenImage.reached', 'Today\'s Qwen image spend has reached its daily cap of {cap}: new Qwen image turns are refused until tomorrow (relay time), or until the owner allows more for today ({place}).', { cap: formatOpenAIImageUsd(capUsd), place: QWEN_IMAGE_CAP_PLACE }));
  } else if (hasCap && state.warning === true) {
    messages.push(tServer(locale, 'planUsage.qwenImage.warning', 'Today\'s Qwen image spend is at {percent} % of its daily cap of {cap}.', { percent: Math.round((used / capUsd) * 100), cap: formatOpenAIImageUsd(capUsd) }));
  }
  const day = state.day || tServer(locale, 'planUsage.qwenImage.relayTime', 'relay time');

  const meters = hasCap
    ? [buildMeter({
      id: QWEN_IMAGE_ROW_IDS.meter,
      label: tServer(locale, 'planUsage.qwenImage.cap.label', 'Qwen images: daily cap'),
      unit: 'usd',
      used,
      allowance: capUsd,
      remaining: roundCurrency(Math.max(0, capUsd - used)),
      estimated: true,
      severity: state.reached === true ? 'reached' : (state.warning === true ? 'warning' : null),
      note: allowed
        ? tServer(locale, 'planUsage.qwenImage.cap.noteAllowed', 'This relay\'s Qwen image spend today ({day}), against its own cap: OpenAI images do not count toward it. A warning from {warn} %, and at the cap new Qwen image turns are refused (allowed for today by the owner).', { day, warn: Math.round(OPENAI_IMAGE_CAP_WARN_RATIO * 100) })
        : tServer(locale, 'planUsage.qwenImage.cap.note', 'This relay\'s Qwen image spend today ({day}), against its own cap: OpenAI images do not count toward it. A warning from {warn} %, and at the cap new Qwen image turns are refused.', { day, warn: Math.round(OPENAI_IMAGE_CAP_WARN_RATIO * 100) }),
    })].filter(Boolean)
    : [];
  const estimated = usd(state.estimatedUsd);
  const notes = [
    {
      id: QWEN_IMAGE_ROW_IDS.today,
      label: tServer(locale, 'planUsage.qwenImage.today.label', 'Qwen images today'),
      value: hasCap
        ? tServer(locale, 'planUsage.qwenImage.today.valueOfCap', '{used} of {cap}', { used: formatOpenAIImageUsd(used), cap: formatOpenAIImageUsd(capUsd) })
        : tServer(locale, 'planUsage.qwenImage.today.valueNoCap', '{used} (no cap)', { used: formatOpenAIImageUsd(used) }),
      hint: [
        reserved > 0 ? tServer(locale, 'planUsage.qwenImage.today.inProgress', '{amount} in progress', { amount: formatOpenAIImageUsd(reserved) }) : '',
        estimated > 0 ? tServer(locale, 'planUsage.qwenImage.today.estimated', '{amount} estimated', { amount: formatOpenAIImageUsd(estimated) }) : '',
        allowed ? tServer(locale, 'planUsage.qwenImage.today.allowed', 'allowed past the cap today') : '',
      ].filter(Boolean).join(' · ') || null,
      text: hasCap
        ? tServer(locale, 'planUsage.qwenImage.today.text', 'Qwen image spend today: {used} of its daily cap of {cap}.', { used: formatOpenAIImageUsd(used), cap: formatOpenAIImageUsd(capUsd) })
        : tServer(locale, 'planUsage.qwenImage.today.textNoCap', 'Qwen image spend today: {used}, no daily cap.', { used: formatOpenAIImageUsd(used) }),
    },
    {
      id: QWEN_IMAGE_ROW_IDS.month,
      label: tServer(locale, 'planUsage.qwenImage.month.label', 'Qwen images this month'),
      value: formatOpenAIImageUsd(month),
      text: tServer(locale, 'planUsage.qwenImage.month.text', 'Qwen image spend this month: {amount}.', { amount: formatOpenAIImageUsd(month) }),
    },
  ];
  const conversation = state.conversation && typeof state.conversation === 'object' ? state.conversation : null;
  if (conversation && (toFiniteNumber(conversation.tries) ?? 0) > 0) {
    notes.push({
      id: QWEN_IMAGE_ROW_IDS.chat,
      label: tServer(locale, 'planUsage.qwenImage.chat.label', 'Qwen images in this chat'),
      value: formatOpenAIImageUsd(usd(conversation.costUsd)),
      text: tServer(locale, 'planUsage.qwenImage.chat.text', 'Qwen images in this chat: {amount}.', { amount: formatOpenAIImageUsd(usd(conversation.costUsd)) }),
    });
  }
  return { meters, notes, messages };
}

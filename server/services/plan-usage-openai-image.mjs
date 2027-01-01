'use strict';

/**
 * OpenAI images on the Check Usage modal (provider `openai`, the booking's
 * provider, so the Tokens sections of plan-usage-tokens.mjs land on it).
 *
 * The figures are the spend state of shared/openai-image-spend.mjs: today
 * and this month in the relay's local days, booked by OAR from its price
 * table, estimates and the stand-in price of an unknown model included (they
 * count toward the cap on purpose). The card shows the daily cap as a meter,
 * the warning share, the owner's "Allow for today", and how much of today is
 * estimated. The raw state rides along as `imageSpend` for the browser's cap
 * bar.
 *
 * Qwen images, against their own cap, are a row on the same card
 * (plan-usage-qwen-image.mjs); their state rides along as `imageSpend.qwen`.
 */

import {
  SOURCE_WORKER,
  STATUS_OK,
  STATUS_UNAVAILABLE,
  buildMeter,
  buildProviderCard,
  roundCurrency,
  toFiniteNumber,
} from './plan-usage-contract.mjs';
import {
  OPENAI_IMAGE_BOOKING_PROVIDER,
  OPENAI_IMAGE_CAP_WARN_RATIO,
  formatOpenAIImageUsd,
} from '../../shared/openai-image-spend.mjs';
import { buildQwenImageRow, qwenImageRowLabel } from './plan-usage-qwen-image.mjs';
import { QWEN_IMAGE_USAGE_FIELD } from '../../shared/qwen-image-spend.mjs';
import { tServer, tpServer } from '../i18n.mjs';

const cardLabel = (locale = 'en') => tServer(locale, 'planUsage.openaiImage.cardLabel', 'OpenAI images');
export const OPENAI_IMAGE_CARD_LABEL = cardLabel('en');

const OPENAI_USAGE_URL = 'https://platform.openai.com/usage';

const usd = (value) => Math.max(0, toFiniteNumber(value) ?? 0);

/**
 * The card, or null when there is nothing to show: neither OpenAI nor Qwen
 * is set up and nothing was booked this month. `state` is the OpenAI spend
 * state; `error` replaces it when it could not be read. `qwen` is `{ state,
 * error, configured }` of the Qwen row.
 */
export function buildOpenAIImagePlanCard({ state = null, error = null, configured = false, qwen = null, locale = 'en' } = {}) {
  const links = [{ label: tServer(locale, 'planUsage.openaiImage.usageLink', 'OpenAI usage'), url: OPENAI_USAGE_URL }];
  const qwenRow = buildQwenImageRow(qwen, { locale });
  // OpenAI not set up and nothing booked on it this month (or its state
  // unread): a Qwen-only relay's card is Qwen's row alone, under Qwen's
  // label, with no USD 0.00 OpenAI meter.
  const openAIIdle = !state || [state.spentUsd, state.reservedUsd, state.monthUsd].every((value) => usd(value) <= 0);
  if (qwenRow && !configured && openAIIdle) {
    const card = buildProviderCard({
      provider: OPENAI_IMAGE_BOOKING_PROVIDER,
      label: qwenImageRowLabel(locale),
      status: STATUS_OK,
      message: qwenRow.messages.join(' ') || null,
      source: SOURCE_WORKER,
      meters: qwenRow.meters,
      notes: qwenRow.notes,
    });
    if (!card || !state) return card;
    const qwenState = qwen?.state || null;
    return { ...card, imageSpend: qwenState ? { ...state, [QWEN_IMAGE_USAGE_FIELD]: qwenState } : state };
  }
  if (!state) {
    if (!configured) return null;
    return buildProviderCard({
      provider: OPENAI_IMAGE_BOOKING_PROVIDER,
      label: cardLabel(locale),
      status: STATUS_UNAVAILABLE,
      message: error
        ? tServer(locale, 'planUsage.openaiImage.unreadError', 'This relay\'s OpenAI image spend could not be read: {error}.', { error })
        : tServer(locale, 'planUsage.openaiImage.unread', 'This relay\'s OpenAI image spend could not be read.'),
      source: SOURCE_WORKER,
      ...(qwenRow ? { meters: qwenRow.meters, notes: qwenRow.notes } : {}),
      links,
    });
  }
  const spent = usd(state.spentUsd);
  const reserved = usd(state.reservedUsd);
  const month = usd(state.monthUsd);
  if (!configured && month <= 0 && spent <= 0 && reserved <= 0 && !qwenRow) return null;

  const capUsd = toFiniteNumber(state.capUsd);
  const hasCap = capUsd !== null && capUsd > 0;
  const used = roundCurrency(spent + reserved);
  const allowed = state.allowedToday === true;
  const percent = hasCap ? Math.round((used / capUsd) * 100) : null;

  const messages = [];
  if (hasCap && state.reached === true) {
    messages.push(allowed
      ? tServer(locale, 'planUsage.openaiImage.reachedAllowed', 'Today\'s image spend has reached the daily cap of {cap}; image turns run anyway, because the owner allowed them for today.', { cap: formatOpenAIImageUsd(capUsd) })
      : tServer(locale, 'planUsage.openaiImage.reached', 'Today\'s image spend has reached the daily cap of {cap}: new image turns are refused until tomorrow (relay time), or until the owner allows more for today (Settings → Providers → OpenAI API).', { cap: formatOpenAIImageUsd(capUsd) }));
  } else if (hasCap && state.warning === true) {
    messages.push(tServer(locale, 'planUsage.openaiImage.warning', 'Today\'s image spend is at {percent} % of the daily cap of {cap}.', { percent, cap: formatOpenAIImageUsd(capUsd) }));
  }
  if (!hasCap) messages.push(tServer(locale, 'planUsage.openaiImage.noCap', 'No daily cap is set for OpenAI images on this relay.'));
  if (qwenRow) messages.push(...qwenRow.messages);

  const meters = [];
  if (hasCap) {
    meters.push(buildMeter({
      id: 'openai-images-daily-cap',
      label: tServer(locale, 'planUsage.openaiImage.cap.label', 'Daily cap'),
      unit: 'usd',
      used,
      allowance: capUsd,
      remaining: roundCurrency(Math.max(0, capUsd - used)),
      estimated: true,
      severity: state.reached === true ? 'reached' : (state.warning === true ? 'warning' : null),
      note: allowed
        ? tServer(locale, 'planUsage.openaiImage.cap.noteAllowed', 'This relay\'s image spend today ({day}), images in progress included; a warning from {warn} %, and at the cap new image turns are refused (allowed for today by the owner). It starts over at midnight, relay time.', { day: state.day || tServer(locale, 'planUsage.openaiImage.relayTime', 'relay time'), warn: Math.round(OPENAI_IMAGE_CAP_WARN_RATIO * 100) })
        : tServer(locale, 'planUsage.openaiImage.cap.note', 'This relay\'s image spend today ({day}), images in progress included; a warning from {warn} %, and at the cap new image turns are refused. It starts over at midnight, relay time.', { day: state.day || tServer(locale, 'planUsage.openaiImage.relayTime', 'relay time'), warn: Math.round(OPENAI_IMAGE_CAP_WARN_RATIO * 100) }),
    }));
  }

  const estimated = usd(state.estimatedUsd);
  const unknown = usd(state.unknownPriceUsd);
  const notes = [
    {
      id: 'openai-images-today',
      label: tServer(locale, 'planUsage.openaiImage.today.label', 'Today'),
      value: formatOpenAIImageUsd(used),
      hint: [
        reserved > 0 ? tServer(locale, 'planUsage.openaiImage.today.inProgress', '{amount} in progress', { amount: formatOpenAIImageUsd(reserved) }) : '',
        estimated > 0 ? tServer(locale, 'planUsage.openaiImage.today.estimated', '{amount} estimated', { amount: formatOpenAIImageUsd(estimated) }) : '',
        unknown > 0 ? tServer(locale, 'planUsage.openaiImage.today.unknownPrice', '{amount} at an unknown model\'s stand-in price', { amount: formatOpenAIImageUsd(unknown) }) : '',
      ].filter(Boolean).join(' · ') || null,
      text: reserved > 0
        ? tServer(locale, 'planUsage.openaiImage.today.textInProgress', 'OpenAI image spend today: {amount}, of it {reserved} in progress.', { amount: formatOpenAIImageUsd(used), reserved: formatOpenAIImageUsd(reserved) })
        : tServer(locale, 'planUsage.openaiImage.today.text', 'OpenAI image spend today: {amount}.', { amount: formatOpenAIImageUsd(used) }),
    },
    {
      id: 'openai-images-month',
      label: tServer(locale, 'planUsage.openaiImage.month.label', 'This month'),
      value: formatOpenAIImageUsd(month),
      text: tServer(locale, 'planUsage.openaiImage.month.text', 'OpenAI image spend this month: {amount}.', { amount: formatOpenAIImageUsd(month) }),
    },
    {
      id: 'openai-images-override',
      label: tServer(locale, 'planUsage.openaiImage.override.label', 'Allow for today'),
      value: allowed ? tServer(locale, 'planUsage.openaiImage.override.on', 'on') : tServer(locale, 'planUsage.openaiImage.override.off', 'off'),
      hint: allowed && state.allowedAt ? tServer(locale, 'planUsage.openaiImage.override.since', 'since {time}', { time: state.allowedAt }) : null,
      text: allowed
        ? tServer(locale, 'planUsage.openaiImage.override.textOn', 'The owner allowed image turns past the cap for today; it ends at midnight, relay time.')
        : tServer(locale, 'planUsage.openaiImage.override.textOff', 'Past the cap, image turns are refused unless the owner allows them for today.'),
    },
  ];
  const conversation = state.conversation && typeof state.conversation === 'object' ? state.conversation : null;
  if (conversation) {
    const images = Math.max(0, Math.trunc(toFiniteNumber(conversation.images) ?? 0));
    notes.push({
      id: 'openai-images-this-chat',
      label: tServer(locale, 'planUsage.openaiImage.chat.label', 'This chat'),
      value: formatOpenAIImageUsd(usd(conversation.costUsd)),
      hint: tpServer(locale, 'planUsage.openaiImage.chat.images', { one: '{count} image', other: '{count} images' }, { count: images }),
      text: tpServer(locale, 'planUsage.openaiImage.chat.text', { one: 'OpenAI images in this chat: {amount} ({count} image).', other: 'OpenAI images in this chat: {amount} ({count} images).' }, { count: images, amount: formatOpenAIImageUsd(usd(conversation.costUsd)) }),
    });
  }
  if (qwenRow) {
    meters.push(...qwenRow.meters);
    notes.push(...qwenRow.notes);
  }
  notes.push({
    id: 'openai-images-estimate',
    text: tServer(locale, 'planUsage.openaiImage.estimate', 'Priced by OAR from its own table of OpenAI image prices, for the image turns of this relay; a try that may have been billed without a usage report counts at its estimate. OpenAI\'s usage page has every request on the key.'),
  });

  const card = buildProviderCard({
    provider: OPENAI_IMAGE_BOOKING_PROVIDER,
    label: cardLabel(locale),
    status: STATUS_OK,
    message: messages.join(' ') || null,
    source: SOURCE_WORKER,
    meters: meters.filter(Boolean),
    notes,
    links,
  });
  if (!card) return null;
  const qwenState = qwenRow && qwen?.state ? qwen.state : null;
  return { ...card, imageSpend: qwenState ? { ...state, [QWEN_IMAGE_USAGE_FIELD]: qwenState } : state };
}

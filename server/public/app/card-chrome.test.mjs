import test from 'node:test';
import assert from 'node:assert/strict';

import {
  approvalVariantLabel,
  cardChoiceLabel,
  cardChrome,
  cardHeaderLabel,
  cardKindLabel,
  holdOptionLabel,
  isOarWordedCard,
  planActionLabel,
  planTitleLabel,
  recommendedAriaLabel,
  recommendedLine,
  recommendedTag,
} from './card-chrome.mjs';
import { setActiveLocale } from './i18n-core.mjs';
import { englishCatalog, tEn } from './i18n-test-helper.mjs';
import { INBOX_APPROVAL_VARIANT_LABELS } from './inbox-view.mjs';
import { PLAN_BOARD_LABELS } from '../../../shared/plan-board-actions.mjs';
import { AGENT_RIGHT_ANSWERS } from '../../../shared/remote-relay-contract.mjs';
import { AUDIO_HOLD_KIND, IMAGE_HOLD_KIND, IMAGE_HOLD_RETRY, IMAGE_HOLD_STOP, imageHoldLabels } from '../../services/pipeline-image-hold.mjs';
import { PERMISSION_APPROVE_CHOICE, PERMISSION_DENY_CHOICE } from '../../copilot-worker/copilot-question-bridge.mjs';

const approval = { kind: 'approval', variant: 'agent_right' };
const hold = { kind: 'ask', system: 'pipeline_hold' };
const agentAsk = { kind: 'ask_user', context: { source: 'AskUserQuestion' } };

// A fixture catalog (never real translations): every cards key a test reads.
const FIXTURE = {
  'cards.choice.allowOnce': 'Einmal erlauben',
  'cards.choice.deny': 'Ablehnen',
  'cards.choice.stopRun': 'Lauf stoppen',
  'cards.choice.sendBack': 'Zurück an {segment}',
  'cards.choice.retrySegment': '{segment} wiederholen',
  'cards.header.safetyCheck': 'Sicherheitsprüfung',
  'cards.kind.approval': 'Freigabe',
  'serverCommon.approval.agentRight': 'Agentenrecht',
  'cards.plan.autopilot': 'Im Autopilot umsetzen',
  'cards.plan.title': 'Plan zur Prüfung bereit',
  'cards.recommended.tag': 'empfohlen',
  'cards.recommended.line': 'Empfohlen: {choice}',
};

function inGerman(fn) {
  setActiveLocale('de', FIXTURE);
  try { return fn(); } finally { setActiveLocale('en'); }
}

test('the English labels match the texts the relay sends', () => {
  for (const [variant, english] of Object.entries(INBOX_APPROVAL_VARIANT_LABELS)) assert.equal(approvalVariantLabel(variant), english, variant);
  for (const [id, english] of Object.entries(PLAN_BOARD_LABELS)) assert.equal(planActionLabel(id), english, id);
  const oarChoices = [...Object.values(AGENT_RIGHT_ANSWERS), IMAGE_HOLD_STOP, IMAGE_HOLD_RETRY, PERMISSION_APPROVE_CHOICE, PERMISSION_DENY_CHOICE];
  for (const choice of oarChoices) assert.equal(cardChoiceLabel(choice, approval), choice, choice);
});

test('every choice constant of the relay has a cards.choice key: under a catalog with all of them, none shows as its English', () => {
  // Each cards.choice key gets a marked value, so a constant the module has
  // no key for (renamed on the relay, or never added) shows unchanged and fails.
  const catalog = Object.fromEntries(Object.keys(englishCatalog()).filter((key) => key.startsWith('cards.choice.')).map((key) => [key, `⟨${key}⟩`]));
  const constants = {
    ...Object.fromEntries(Object.entries(AGENT_RIGHT_ANSWERS).map(([name, choice]) => [`AGENT_RIGHT_ANSWERS.${name}`, choice])),
    IMAGE_HOLD_STOP,
    IMAGE_HOLD_RETRY,
    PERMISSION_APPROVE_CHOICE,
    PERMISSION_DENY_CHOICE,
  };
  setActiveLocale('de', catalog);
  try {
    for (const [name, choice] of Object.entries(constants)) {
      const shown = cardChoiceLabel(choice, approval);
      assert.notEqual(shown, choice, `${name} ("${choice}") has no cards.choice key`);
      assert.match(shown, /^⟨cards\.choice\.[A-Za-z]+⟩$/, name);
    }
  } finally {
    setActiveLocale('en');
  }
});

test('the image and audio hold labels with amounts stay English (the relay parses them back)', () => {
  const catalog = Object.fromEntries(Object.keys(englishCatalog()).filter((key) => key.startsWith('cards.')).map((key) => [key, `⟨${key}⟩`]));
  const crossings = [
    { limit: 'images_per_run', used: 3, asking: 2, max: 4 },
    { limit: 'spend_per_day', used: 1.5, asking: 0.25, max: 1.6 },
  ];
  setActiveLocale('de', catalog);
  try {
    for (const what of [IMAGE_HOLD_KIND, AUDIO_HOLD_KIND]) {
      for (const crossed of crossings) {
        const labels = imageHoldLabels({ ...crossed, limit: crossed.limit === 'images_per_run' ? what.names.imagesPerRun : 'spend_per_day' }, what);
        for (const label of [labels.allow, labels.raise]) {
          assert.equal(cardChoiceLabel(label, hold), label, label);
          assert.equal(holdOptionLabel({ label, action: 'image_allow' }), label, label);
        }
      }
    }
  } finally {
    setActiveLocale('en');
  }
});

test('in English every label is the relay\'s own text', () => {
  assert.equal(cardKindLabel('approval'), tEn('cards.kind.approval'));
  assert.equal(cardKindLabel('ask_user'), tEn('cards.kind.question'));
  assert.equal(cardKindLabel('something-new'), tEn('cards.kind.question'));
  assert.equal(approvalVariantLabel('not-a-variant'), '');
  assert.equal(recommendedTag(), tEn('cards.recommended.tag'));
  assert.equal(recommendedAriaLabel('X'), tEn('cards.recommended.aria', { choice: 'X' }));
  assert.equal(planTitleLabel(''), tEn('cards.plan.title'));
});

test('which cards OAR words itself', () => {
  assert.equal(isOarWordedCard(approval), true);
  assert.equal(isOarWordedCard(hold), true);
  assert.equal(isOarWordedCard({ kind: 'ask', system: 'loop_guard' }), true);
  assert.equal(isOarWordedCard({ kind: 'ask_user', context: { source: 'ClaudeSafetyCheck' } }), true);
  assert.equal(isOarWordedCard({ kind: 'ask_user', source: 'onPermissionRequest' }), true);
  // An agent's question, an agent's relay ask and a pipeline author's gate are not.
  assert.equal(isOarWordedCard(agentAsk), false);
  assert.equal(isOarWordedCard({ kind: 'ask' }), false);
  assert.equal(isOarWordedCard({ kind: 'ask', system: 'pipeline_gate' }), false);
  assert.equal(isOarWordedCard(null), false);
});

test('a translated card: OAR\'s chrome in the person\'s language, the agent\'s text as written', () => inGerman(() => {
  const allowOnce = tEn('cards.choice.allowOnce');
  const deny = tEn('cards.choice.deny');
  assert.equal(cardChoiceLabel(allowOnce, approval), 'Einmal erlauben');
  assert.equal(cardChoiceLabel(deny, { kind: 'ask_user', context: { source: 'ClaudeSafetyCheck' } }), 'Ablehnen');
  // The same words on an agent's own question stay as the agent wrote them.
  assert.equal(cardChoiceLabel(deny, agentAsk), deny);
  assert.equal(cardChoiceLabel('Blue', approval), 'Blue');
  // Headers: OAR's on its card, never an agent's header.
  const safety = tEn('cards.header.safetyCheck');
  assert.equal(cardHeaderLabel(safety, { kind: 'ask_user', context: { source: 'ClaudeSafetyCheck' } }), 'Sicherheitsprüfung');
  assert.equal(cardHeaderLabel(safety, agentAsk), safety);
  assert.equal(cardHeaderLabel('Colour', approval), 'Colour');
  assert.equal(cardKindLabel('approval'), 'Freigabe');
  assert.equal(approvalVariantLabel('agent_right'), 'Agentenrecht');
  assert.equal(recommendedTag(), 'empfohlen');
  assert.equal(recommendedLine(tEn('cards.choice.stopRun'), hold), 'Empfohlen: Lauf stoppen');
  assert.equal(recommendedLine('Ship it', { kind: 'ask' }), 'Empfohlen: Ship it');
}));

test('pipeline hold options: by action, segments kept as written', () => inGerman(() => {
  assert.equal(holdOptionLabel({ label: tEn('cards.choice.stopRun'), action: 'stop' }), 'Lauf stoppen');
  assert.equal(holdOptionLabel({ label: 'Send back to draft', action: 'send_back', segment: 'draft' }), 'Zurück an draft');
  assert.equal(holdOptionLabel({ label: 'Retry review', action: 'retry_step', step: 'stp_1' }), 'review wiederholen');
  assert.equal(holdOptionLabel({ label: 'Something else', action: 'unknown' }), 'Something else');
  // From the Inbox, where a hold card has labels only.
  assert.equal(cardChoiceLabel('Send back to draft', hold), 'Zurück an draft');
  assert.equal(cardChoiceLabel('Retry review', hold), 'review wiederholen');
  // An approval has no segment choices.
  assert.equal(cardChoiceLabel('Retry review', approval), 'Retry review');
}));

test('plan cards: actions by id, OAR\'s default title only', () => inGerman(() => {
  assert.equal(planActionLabel('autopilot'), 'Im Autopilot umsetzen');
  assert.equal(planActionLabel('AUTOPILOT'), 'Im Autopilot umsetzen');
  assert.equal(planActionLabel('keep_planning', 'Keep planning'), 'Keep planning');
  assert.equal(planTitleLabel(tEn('cards.plan.title')), 'Plan zur Prüfung bereit');
  assert.equal(planTitleLabel('Refactor the parser'), 'Refactor the parser');
}));

test('cardChrome picks the label by kind, variant and action', () => inGerman(() => {
  assert.equal(cardChrome('plan', '', 'autopilot'), 'Im Autopilot umsetzen');
  assert.equal(cardChrome('approval', 'agent_right'), 'Agentenrecht');
  assert.equal(cardChrome('approval', 'not-a-variant', null, 'Fallback'), 'Fallback');
  assert.equal(cardChrome('approval'), 'Freigabe');
  assert.equal(cardChrome('hold', '', { label: 'x', action: 'stop' }), 'Lauf stoppen');
  assert.equal(cardChrome('relay_notice', '', null, 'As sent'), 'As sent');
}));

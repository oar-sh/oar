import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';
import {
  deriveComposerControlState,
  hasComposerDraft,
  countUploadingAttachments,
  hasUploadingAttachments,
  SETUP_REQUIRED_TEXT,
  PLAN_BOUNDARY_QUEUE_TITLE,
} from './composer-control-state.mjs';

test('a draft exists when there is text or an attachment', () => {
  assert.equal(hasComposerDraft({ text: 'hi' }), true);
  assert.equal(hasComposerDraft({ text: '   ' }), false);
  assert.equal(hasComposerDraft({ text: '', attachmentCount: 1 }), true);
  assert.equal(hasComposerDraft({}), false);
});

test('idle composer offers an enabled Send', () => {
  const state = deriveComposerControlState({});
  assert.equal(state.action, 'send');
  assert.equal(state.disabled, false);
});

test('an active turn with a draft offers Queue on a serial provider', () => {
  const state = deriveComposerControlState({ hasActiveTurn: true, hasDraft: true });
  assert.equal(state.action, 'queue');
  assert.equal(state.label, tEn('composer.queue'));
  assert.equal(state.title, tEn('composer.queueTitle'));
  assert.equal(state.disabled, false);
});

test('an active turn with a draft offers Steer where the provider steers', () => {
  const state = deriveComposerControlState({ hasActiveTurn: true, hasDraft: true, steeringSupported: true });
  assert.equal(state.action, 'steer');
  assert.equal(state.label, tEn('composer.steer'));
  assert.equal(state.title, tEn('composer.steerTitle'));
  assert.equal(state.disabled, false);
});

// The composer never doubles as Stop: stopping lives on the message bubbles.
// An active turn with an empty composer is a disabled Send that re-enables on
// typing (Steer) or when the turn ends (Send).
test('no state ever produces a stop action', () => {
  const combos = [];
  for (const hasActiveTurn of [false, true]) {
    for (const hasDraft of [false, true]) {
      for (const steeringSupported of [false, true]) {
        for (const sendInFlight of [false, true]) {
          for (const steeringHeld of [false, true]) {
            for (const attachmentsUploading of [false, true]) {
              for (const steeringHoldReason of [null, 'question', 'compaction', 'adoption', 'delivery', 'tool']) {
                combos.push({
                  hasActiveTurn, hasDraft, steeringSupported, sendInFlight,
                  steeringHeld, attachmentsUploading, steeringHoldReason,
                });
              }
            }
          }
        }
      }
    }
  }
  for (const combo of combos) {
    const state = deriveComposerControlState(combo);
    assert.notEqual(state.action, 'stop', JSON.stringify(combo));
    assert.notEqual(state.label, tEn('common.action.stop'), JSON.stringify(combo));
  }
});

test('an active turn with an empty composer is a disabled Send, not Stop', () => {
  const state = deriveComposerControlState({ hasActiveTurn: true, steeringSupported: true });
  assert.equal(state.action, 'send');
  assert.equal(state.label, tEn('composer.send'));
  assert.equal(state.disabled, true);
});

test('the label reverts to Send when the turn ends with text still drafted', () => {
  const during = deriveComposerControlState({ hasActiveTurn: true, hasDraft: true, steeringSupported: true });
  assert.equal(during.label, tEn('composer.steer'));
  const after = deriveComposerControlState({ hasActiveTurn: false, hasDraft: true, steeringSupported: true });
  assert.equal(after.label, tEn('composer.send'));
  assert.equal(after.disabled, false);
});

test('a steering hold keeps the button enabled as Queue and explains why', () => {
  const question = deriveComposerControlState({
    hasActiveTurn: true, hasDraft: true, steeringSupported: true,
    steeringHeld: true, steeringHoldReason: 'question',
  });
  assert.equal(question.action, 'queue');
  assert.equal(question.label, tEn('composer.queue'));
  assert.equal(question.disabled, false);
  assert.equal(question.title, tEn('composer.hold.question'));

  const compaction = deriveComposerControlState({
    hasActiveTurn: true, hasDraft: true, steeringSupported: true,
    steeringHeld: true, steeringHoldReason: 'compaction',
  });
  assert.equal(compaction.label, tEn('composer.queue'));
  assert.equal(compaction.disabled, false);
  assert.equal(compaction.title, tEn('composer.hold.compaction'));

  const tool = deriveComposerControlState({
    hasActiveTurn: true, hasDraft: true, steeringSupported: true,
    steeringHeld: true, steeringHoldReason: 'tool',
  });
  assert.equal(tool.label, tEn('composer.queue'));
  assert.equal(tool.disabled, false);
  assert.equal(tool.title, tEn('composer.hold.tool'));

  const unknown = deriveComposerControlState({
    hasActiveTurn: true, hasDraft: true, steeringSupported: true,
    steeringHeld: true, steeringHoldReason: 'something-new',
  });
  assert.equal(unknown.label, tEn('composer.queue'));
  assert.equal(unknown.disabled, false);
  assert.equal(unknown.title, tEn('composer.hold.other'));
});

test('the held Queue wording carries through the send-in-flight and uploading windows', () => {
  const base = {
    hasActiveTurn: true, hasDraft: true, steeringSupported: true,
    steeringHeld: true, steeringHoldReason: 'question',
  };
  const inFlight = deriveComposerControlState({ ...base, sendInFlight: true });
  assert.equal(inFlight.label, tEn('composer.queue'));
  assert.equal(inFlight.disabled, true);
  const uploading = deriveComposerControlState({ ...base, attachmentsUploading: true });
  assert.equal(uploading.label, tEn('composer.queue'));
  assert.equal(uploading.disabled, true);
});

// The full matrix: a held Claude turn with a draft is the only place Queue
// replaces Steer, and holding never disables a sendable draft.
test('steering hold matrix', () => {
  for (const hasDraft of [false, true]) {
    for (const steeringSupported of [false, true]) {
      for (const steeringHeld of [false, true]) {
        const state = deriveComposerControlState({ hasActiveTurn: true, hasDraft, steeringSupported, steeringHeld });
        const combo = JSON.stringify({ hasDraft, steeringSupported, steeringHeld });
        if (!hasDraft) {
          assert.equal(state.label, tEn('composer.send'), combo);
          assert.equal(state.disabled, true, combo);
          continue;
        }
        assert.equal(state.disabled, false, combo);
        assert.equal(state.label, steeringSupported && !steeringHeld ? tEn('composer.steer') : tEn('composer.queue'), combo);
      }
    }
  }
});

test('a steering hold is inert for serial (queue) providers', () => {
  const state = deriveComposerControlState({
    hasActiveTurn: true, hasDraft: true, steeringSupported: false, steeringHeld: true,
  });
  assert.equal(state.action, 'queue');
  assert.equal(state.disabled, false);
});

test('a steering hold is inert without an active turn', () => {
  const state = deriveComposerControlState({
    hasDraft: true, steeringSupported: true, steeringHeld: true,
  });
  assert.equal(state.action, 'send');
  assert.equal(state.disabled, false);
});

test('the steer wording carries through the send-in-flight and uploading windows', () => {
  const inFlight = deriveComposerControlState({
    hasActiveTurn: true, hasDraft: true, steeringSupported: true, sendInFlight: true,
  });
  assert.equal(inFlight.label, tEn('composer.steer'));
  assert.equal(inFlight.disabled, true);
  const uploading = deriveComposerControlState({
    hasActiveTurn: true, hasDraft: true, steeringSupported: true, attachmentsUploading: true,
  });
  assert.equal(uploading.label, tEn('composer.steer'));
  assert.equal(uploading.disabled, true);
});

test('steeringSupported is inert without an active turn or draft', () => {
  assert.equal(deriveComposerControlState({ steeringSupported: true }).label, tEn('composer.send'));
  const activeEmpty = deriveComposerControlState({ hasActiveTurn: true, steeringSupported: true });
  assert.equal(activeEmpty.action, 'send');
  assert.equal(activeEmpty.disabled, true);
});

test('send is disabled while attachments are uploading', () => {
  const state = deriveComposerControlState({ hasDraft: true, attachmentsUploading: true });
  assert.equal(state.disabled, true);
  assert.equal(state.action, 'send');
  assert.equal(state.title, tEn('composer.uploading'));
});

test('uploading keeps the Queue label when a turn is running', () => {
  const state = deriveComposerControlState({
    hasActiveTurn: true,
    hasDraft: true,
    attachmentsUploading: true,
  });
  assert.equal(state.action, 'queue');
  assert.equal(state.disabled, true);
});

test('send is re-enabled once uploads finish', () => {
  const state = deriveComposerControlState({ hasDraft: true, attachmentsUploading: false });
  assert.equal(state.disabled, false);
});

test('blocked model metadata still takes priority over uploading', () => {
  const state = deriveComposerControlState({ modelMetadataBlocked: true, attachmentsUploading: true });
  assert.equal(state.title, tEn('composer.metadataBlocked'));
  assert.equal(state.disabled, true);
});

test('a failed upload does not wedge the send button', () => {
  const attachments = [{ uploadState: 'error' }, { uploadState: 'uploaded' }];
  assert.equal(hasUploadingAttachments(attachments), false);
  const state = deriveComposerControlState({
    hasDraft: true,
    attachmentsUploading: hasUploadingAttachments(attachments),
  });
  assert.equal(state.disabled, false, 'the user must be able to send or retry after a failure');
});

test('pending and uploading attachments both count as in flight', () => {
  assert.equal(countUploadingAttachments([
    { uploadState: 'pending' },
    { uploadState: 'uploading' },
    { uploadState: 'uploaded' },
    { uploadState: 'error' },
  ]), 2);
  assert.equal(countUploadingAttachments([]), 0);
  assert.equal(countUploadingAttachments(null), 0);
});

test('a send already in flight disables the button', () => {
  assert.equal(deriveComposerControlState({ sendInFlight: true }).disabled, true);
  const activeEmpty = deriveComposerControlState({ hasActiveTurn: true, sendInFlight: true });
  assert.equal(activeEmpty.action, 'send');
  assert.equal(activeEmpty.disabled, true);
});

// No conversation open and no provider known to be ready (a fresh install):
// the composer is locked with a placeholder that says what to do, so a send
// cannot create a Copilot chat that would not run.
test('the setup state locks the composer and carries its placeholder', () => {
  const state = deriveComposerControlState({ setupRequired: true, hasDraft: true });
  assert.equal(state.action, 'send');
  assert.equal(state.label, tEn('composer.send'));
  assert.equal(state.disabled, true);
  assert.equal(state.composerDisabled, true);
  assert.equal(state.placeholder, SETUP_REQUIRED_TEXT);
  assert.equal(state.title, SETUP_REQUIRED_TEXT);
  assert.equal(state.placeholder, tEn('composer.setupRequired'));
  // It outranks every other input: nothing else applies with nothing open.
  assert.equal(deriveComposerControlState({ setupRequired: true, archived: true }).composerDisabled, true);
  // Every other state leaves the textarea alone.
  for (const input of [{}, { hasActiveTurn: true, hasDraft: true }, { archived: true }, { sendInFlight: true }]) {
    assert.equal(deriveComposerControlState(input).composerDisabled, undefined);
  }
});

// The relay queues a message whose mode is on the other side of plan
// mode from the live turn's instead of steering it in, so the control says so.
test('a draft across plan mode from the live turn reads Queue, not Steer', () => {
  const state = deriveComposerControlState({ hasActiveTurn: true, hasDraft: true, steeringSupported: true, crossesPlanMode: true });
  assert.equal(state.action, 'queue');
  assert.equal(state.label, tEn('composer.queue'));
  assert.equal(state.title, PLAN_BOUNDARY_QUEUE_TITLE);
  assert.equal(state.disabled, false);
  // Without a live turn the flag means nothing.
  assert.equal(deriveComposerControlState({ hasDraft: true, steeringSupported: true, crossesPlanMode: true }).action, 'send');
  // On the same side it steers as before.
  assert.equal(deriveComposerControlState({ hasActiveTurn: true, hasDraft: true, steeringSupported: true, crossesPlanMode: false }).action, 'steer');
});
test('a Copilot chat while Copilot is off: the composer is locked and the button opens Copilot settings', async () => {
  const { COPILOT_SWITCHED_OFF_TEXT } = await import('./composer-control-state.mjs');
  for (const extra of [{}, { hasDraft: true }, { hasActiveTurn: true }, { archived: true }]) {
    assert.deepEqual(deriveComposerControlState({ setupRequired: 'copilot-off', ...extra }), {
      action: 'open-copilot-settings',
      label: tEn('composer.copilotSettings'),
      title: COPILOT_SWITCHED_OFF_TEXT,
      disabled: false,
      composerDisabled: true,
      placeholder: COPILOT_SWITCHED_OFF_TEXT,
    });
  }
  assert.equal(COPILOT_SWITCHED_OFF_TEXT, tEn('composer.copilotOff'));
  // 'setup' is the fresh-install lock, as `true` was.
  assert.equal(deriveComposerControlState({ setupRequired: 'setup' }).composerDisabled, true);
  assert.equal(deriveComposerControlState({ setupRequired: 'setup' }).action, 'send');
});

test('the send button opens Copilot settings when that is its action, and sends otherwise', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<button id="send-btn" onclick="this\.dataset\.action === 'open-copilot-settings' \? openSettingsModal\('providers', 'copilot'\) : \(this\.dataset\.action === 'open-new-chat' \? newConversation\(\) : sendMessage\(\)\)" data-i18n="shell\.composer\.send">Send<\/button>/);
  const view = fs.readFileSync(new URL('./conversation-view.js', import.meta.url), 'utf8');
  assert.match(view, /setupRequired: composerLockReason\(\{ conversationId: currentConvId, providerType: conversations\[String\(currentConvId \|\| ''\)\.trim\(\)\]\?\.runtimeProviderType \}\)/);
});

test('no chat open while Copilot is off: the composer is locked and its button opens New Chat', async () => {
  const { NEW_CHAT_FIRST_TEXT } = await import('./composer-control-state.mjs');
  for (const extra of [{}, { hasDraft: true }]) {
    assert.deepEqual(deriveComposerControlState({ setupRequired: 'new-chat', ...extra }), {
      action: 'open-new-chat',
      label: tEn('composer.newChat'),
      title: NEW_CHAT_FIRST_TEXT,
      disabled: false,
      composerDisabled: true,
      placeholder: NEW_CHAT_FIRST_TEXT,
    });
  }
  assert.doesNotMatch(NEW_CHAT_FIRST_TEXT, /Copilot/, 'neutral');
});

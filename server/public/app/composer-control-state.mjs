import { t } from './i18n-core.mjs';

export function hasComposerDraft({ text = '', attachmentCount = 0 } = {}) {
  return String(text || '').trim().length > 0 || Math.max(0, Number(attachmentCount) || 0) > 0;
}

/**
 * Counts attachments that are actively being uploaded. Failed uploads are
 * deliberately excluded: treating them as in-flight would leave Send disabled
 * forever with no way out except reloading the page.
 */
export function countUploadingAttachments(attachments = []) {
  const list = Array.isArray(attachments) ? attachments : [];
  return list.filter((attachment) => {
    const state = String(attachment?.uploadState || '').trim();
    return state === 'pending' || state === 'uploading';
  }).length;
}

export function hasUploadingAttachments(attachments = []) {
  return countUploadingAttachments(attachments) > 0;
}

// A message whose mode is on the other side of plan mode from the live turn's.
export const PLAN_BOUNDARY_QUEUE_TITLE = t('composer.planBoundaryQueue', 'Queued behind the running turn: plan mode and the writing modes do not steer into each other');

// Why a message sent right now queues instead of steering — worker-reported
// hold reasons mapped to a human title. Stopping a turn lives on the message
// bubbles, never here, so every state below is a Send/Steer/Queue shape.
export const SETUP_REQUIRED_TEXT = t('composer.setupRequired', 'Set up a provider to start chatting');
export const NEW_CHAT_FIRST_TEXT = t('composer.newChatFirst', 'Start a chat with + New Chat: it asks for the provider and the model.');
export const COPILOT_SWITCHED_OFF_TEXT = t('composer.copilotOff', 'Copilot is switched off on this relay. Switch it on in Settings → Providers → Copilot to continue this chat.');

const sendLabel = () => t('composer.send', 'Send');
const sendTitle = () => t('composer.sendTitle', 'Send message');

const STEERING_HOLD_TITLES = Object.freeze({
  question: t('composer.hold.question', 'Will steer in after you answer the question'),
  compaction: t('composer.hold.compaction', 'Will steer in once the conversation finishes compacting'),
  adoption: t('composer.hold.adoption', 'Will steer in once the compaction recovery finishes'),
  delivery: t('composer.hold.delivery', 'Will steer in once the current delivery lands'),
  tool: t('composer.hold.tool', 'Will steer in once the running tool call finishes'),
});

export function deriveComposerControlState({
  hasActiveTurn = false,
  hasDraft = false,
  sendInFlight = false,
  modelMetadataBlocked = false,
  attachmentsUploading = false,
  // The conversation's session worker delivers a message typed during a live
  // turn INTO that turn (mid-turn steering, advertised on its heartbeat
  // snapshot) rather than queueing it behind — so the control says "Steer",
  // not "Queue". Workers that do not advertise it keep the queue wording.
  steeringSupported = false,
  // The worker reports steering as momentarily held (open question card or
  // plan approval, compaction, post-compaction adoption, a running tool call
  // that a steer would cut short). A send stays allowed and reads "Queue":
  // the relay holds the message and it steers in once the hold clears.
  steeringHeld = false,
  steeringHoldReason = null,
  // The composer's mode is on the other side of plan mode from the live turn's:
  // the relay queues such a message behind the turn instead of steering it in
  // (a steer would switch what the running turn may do).
  crossesPlanMode = false,
  // An archived conversation: its worker is stopped and it is out of the
  // live list; sending would start it again behind the user's back.
  archived = false,
  // No conversation open and no provider known to be ready (a fresh install):
  // a send here would create a chat that cannot run. The composer is locked,
  // with a placeholder that says what to do, until readiness flips. The lock
  // reason (provider-readiness.mjs composerLockReason) can also be
  // 'copilot-off': a Copilot chat while Copilot is switched off, whose send
  // the relay refuses. The button then opens Copilot's settings instead. Or
  // 'new-chat': no chat open while Copilot is off; the button opens New Chat.
  setupRequired = false,
} = {}) {
  if (setupRequired === 'new-chat') {
    return {
      action: 'open-new-chat',
      label: t('composer.newChat', 'New chat'),
      title: NEW_CHAT_FIRST_TEXT,
      disabled: false,
      composerDisabled: true,
      placeholder: NEW_CHAT_FIRST_TEXT,
    };
  }
  if (setupRequired === 'copilot-off') {
    return {
      action: 'open-copilot-settings',
      label: t('composer.copilotSettings', 'Copilot settings'),
      title: COPILOT_SWITCHED_OFF_TEXT,
      disabled: false,
      composerDisabled: true,
      placeholder: COPILOT_SWITCHED_OFF_TEXT,
    };
  }
  if (setupRequired) {
    return {
      action: 'send',
      label: sendLabel(),
      title: SETUP_REQUIRED_TEXT,
      disabled: true,
      composerDisabled: true,
      placeholder: SETUP_REQUIRED_TEXT,
    };
  }
  if (archived) {
    return {
      action: 'send',
      label: sendLabel(),
      title: t('composer.archived', 'This conversation is archived. Unarchive it to continue.'),
      disabled: true,
    };
  }
  const active = !!hasActiveTurn;
  const draft = !!hasDraft;
  const metadataBlocked = !!modelMetadataBlocked;
  const uploading = !!attachmentsUploading;
  const held = active && !!steeringSupported && !!steeringHeld;
  // The label/title/action for a draft typed during a live turn: steer into it
  // where the provider supports that (queued while steering is held), queue
  // behind it otherwise.
  const crossing = active && !!crossesPlanMode;
  const steerNow = !!steeringSupported && !held && !crossing;
  const midTurnAction = steerNow ? 'steer' : 'queue';
  const midTurnLabel = steerNow ? t('composer.steer', 'Steer') : t('composer.queue', 'Queue');
  const midTurnTitle = crossing
    ? PLAN_BOUNDARY_QUEUE_TITLE
    : held
    ? (STEERING_HOLD_TITLES[String(steeringHoldReason || '').trim()]
      || t('composer.hold.other', 'Will steer in once steering resumes'))
    : (steeringSupported
      ? t('composer.steerTitle', 'Steer message into the running turn')
      : t('composer.queueTitle', 'Queue message behind current turn'));

  if (metadataBlocked && !active) {
    return {
      action: 'send',
      label: sendLabel(),
      title: t('composer.metadataBlocked', 'Refresh model metadata to send'),
      disabled: true,
    };
  }

  // Uploads are eager, so the blocking window is short. The control keeps its
  // Send/Steer/Queue meaning while it waits.
  if (uploading) {
    const midTurn = active && draft;
    return {
      action: midTurn ? midTurnAction : 'send',
      label: midTurn ? midTurnLabel : sendLabel(),
      title: t('composer.uploading', 'Waiting for attachments to finish uploading'),
      disabled: true,
    };
  }

  if (sendInFlight) {
    return {
      action: active && draft ? midTurnAction : 'send',
      label: active && draft ? midTurnLabel : sendLabel(),
      title: active && draft ? midTurnTitle : sendTitle(),
      disabled: true,
    };
  }

  if (active && draft) {
    return {
      action: midTurnAction,
      label: midTurnLabel,
      title: midTurnTitle,
      disabled: false,
    };
  }

  if (active) {
    // Empty composer during a live turn: nothing to send, nothing to steer.
    // The label stays "Send" (it only reads "Steer" with text present) and
    // re-enables the moment the user types or the turn ends.
    return {
      action: 'send',
      label: sendLabel(),
      title: t('composer.typeToSend', 'Type a message to send'),
      disabled: true,
    };
  }

  return {
    action: 'send',
    label: sendLabel(),
    title: sendTitle(),
    disabled: false,
  };
}

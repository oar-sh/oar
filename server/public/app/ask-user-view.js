import {
  conversations,
  currentConvId,
  fmtDate,
  escHtml,
  relayQuestions,
  relayQuestionDrafts,
  scrollBottom,
} from './store.js';
import { loadRelayQuestions as loadRelayQuestionsApi, answerRelayQuestion, answerRelayQuestionStructured } from './api-client.js';
import { enqueueOutboxRequest, registerOutboxSync } from './sync-outbox.mjs';
import { renderLinkedPlainText } from './router.js';
import { fillLinkSlots, linkSlotsHtml } from './linkify.mjs';
import { schemaFieldsFromQuestion } from './question-schema-view.mjs';
import { composeMultiSelectAnswer, isMultiSelectQuestion, offersMultiSelectToggle } from './question-multi-select.mjs';
import { isChatInteractionHeld } from './selection-guard.mjs';
import { questionCardHeadLabel } from './conversation-provider-indicator.mjs';
import { questionAcceptsFreeText } from './question-answer-rule.mjs';
import { beginOwnSend, followsTranscriptEnd, refreshJumpButton, scrollAfterOwnSend } from './transcript-jump-bottom-view.mjs';
import { renderQuestionStubs } from './questions-panel-ui.js';
import { isConversationAutoOpenHeld } from './session-history-ui.js';
import { t, tp, activeLocale, SOURCE_LOCALE } from './i18n-core.mjs';

/** The mode word of a message or question label: raw in English, else the mode picker's word; an unknown mode stays raw. */
export function messageModeText(mode) {
  const raw = String(mode ?? '');
  if (activeLocale() === SOURCE_LOCALE) return raw;
  return ({
    agent: t('app.mode.agent', 'Agent'),
    ask: t('app.mode.ask', 'Ask'),
    plan: t('app.mode.plan', 'Plan'),
    autopilot: t('app.mode.autopilot', 'Autopilot'),
  })[raw] || raw;
}

let relayQuestionRenderHash = '';
let renderedRelayQuestionIds = new Set();
const relayQuestionStructuredDrafts = new Map();
// Ticked choices of a multi-select card (question id → Set of labels), kept
// across re-renders until the card is answered.
const relayQuestionMultiDrafts = new Map();
// The "Select several" switch position per card (question id → boolean) on
// cards that offer it (Copilot); absent = the provider's flag decides.
const relayQuestionMultiMode = new Map();
// Views read with no session open: a waiting question does not open over them.
const READ_VIEW_CLASSES = ['inbox-view-active', 'status-view-active', 'media-view-active', 'projects-view-active', 'pipelines-view-active'];

function multiModeFor(question) {
  return question ? relayQuestionMultiMode.get(question.id) : undefined;
}

function captureFocusedQuestionControl(messagesEl) {
  const active = document.activeElement;
  if (!active || typeof active.closest !== 'function') return null;
  if (!messagesEl?.contains(active)) return null;
  const questionNode = active.closest('.relay-question-container');
  if (!questionNode) return null;
  const questionId = String(questionNode.dataset.questionId || '').trim();
  if (!questionId) return null;
  return {
    questionId,
    controlId: String(active.id || '').trim(),
    controlName: String(active.getAttribute?.('name') || '').trim(),
    controlKey: String(active.dataset?.relayFocusKey || '').trim(),
    tagName: String(active.tagName || '').toLowerCase(),
    type: String(active.type || '').toLowerCase(),
    selectionStart: Number.isInteger(active.selectionStart) ? active.selectionStart : null,
    selectionEnd: Number.isInteger(active.selectionEnd) ? active.selectionEnd : null,
  };
}

function restoreFocusedQuestionControl(messagesEl, snapshot) {
  if (!messagesEl || !snapshot?.questionId) return;
  const questionNode = messagesEl.querySelector(`.relay-question-container[data-question-id="${CSS.escape(snapshot.questionId)}"]`);
  if (!questionNode) return;
  let target = null;
  if (snapshot.controlId) {
    target = questionNode.querySelector(`#${CSS.escape(snapshot.controlId)}`);
  }
  if (!target && snapshot.controlName) {
    target = questionNode.querySelector(`[name="${CSS.escape(snapshot.controlName)}"]`);
  }
  if (!target && snapshot.controlKey) {
    target = questionNode.querySelector(`[data-relay-focus-key="${CSS.escape(snapshot.controlKey)}"]`);
  }
  if (!target) return;
  if (typeof target.focus === 'function') {
    target.focus({ preventScroll: true });
  }
  const isTextControl = target.tagName === 'TEXTAREA' || (target.tagName === 'INPUT' && ['text', 'email', 'url', 'search', 'tel'].includes(String(target.type || '').toLowerCase()));
  if (!isTextControl) return;
  const hasSelection = Number.isInteger(snapshot.selectionStart) && Number.isInteger(snapshot.selectionEnd);
  if (!hasSelection || typeof target.setSelectionRange !== 'function') return;
  const max = String(target.value || '').length;
  const start = Math.max(0, Math.min(snapshot.selectionStart, max));
  const end = Math.max(0, Math.min(snapshot.selectionEnd, max));
  target.setSelectionRange(start, end);
}

export function upsertRelayQuestion(question) {
  if (!question || !question.id) return;
  relayQuestions.set(question.id, question);
  updatePendingQuestionBanner();
  window.renderConvList?.();
  // A question opening or settling flips the composer's steering hold.
  window.syncComposerButtonState?.();
  renderRelayQuestions();
}

export async function loadRelayQuestions(conversationId) {
  const pendingRes = await loadRelayQuestionsApi('pending');
  if (!pendingRes) return;
  const pending = Array.isArray(pendingRes?.questions) ? pendingRes.questions.filter((q) => q && q.id) : [];
  const next = new Map(pending.map((q) => [q.id, q]));
  for (const [id, q] of relayQuestions.entries()) {
    if (q.status === 'answered' && !next.has(id)) next.set(id, q);
  }
  for (const questionId of relayQuestionDrafts.keys()) {
    const question = next.get(questionId);
    if (!question || question.status !== 'pending') {
      relayQuestionDrafts.delete(questionId);
    }
  }
  for (const questionId of relayQuestionStructuredDrafts.keys()) {
    const question = next.get(questionId);
    if (!question || question.status !== 'pending') {
      relayQuestionStructuredDrafts.delete(questionId);
    }
  }
  // Multi-select ticks and the "Select several" switch position die with the
  // card, whoever settled it (this device, another one, a timeout).
  for (const draftMap of [relayQuestionMultiDrafts, relayQuestionMultiMode]) {
    for (const questionId of draftMap.keys()) {
      const question = next.get(questionId);
      if (!question || question.status !== 'pending') draftMap.delete(questionId);
    }
  }
  relayQuestions.clear();
  for (const [id, q] of next.entries()) relayQuestions.set(id, q);
  updatePendingQuestionBanner();
  window.renderConvList?.();
  window.syncComposerButtonState?.();

  // Nothing open: the latest question's conversation opens. Not from the
  // Inbox, Status, Media, Projects or Pipelines, which show nothing open too:
  // they are being read. And in place of the empty screen, not as a step of
  // its own in history. Nor after a link the relay did not know: its notice
  // keeps the screen empty until the reader opens something. Not the
  // person's open (`automatic`): the start's link, if still to come, opens
  // over it.
  const readingAView = READ_VIEW_CLASSES.some((name) => document.body?.classList?.contains(name));
  if (!conversationId && pending.length && !readingAView && !isConversationAutoOpenHeld()) {
    const latest = pending
      .slice()
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0];
    const targetConversationId = String(latest?.conversationId || '').trim();
    if (targetConversationId && targetConversationId !== currentConvId && conversations[targetConversationId]) {
      await window.openConversation?.(targetConversationId, { history: 'replace', automatic: true });
      return;
    }
  }

  renderRelayQuestions();
}

export function getPendingRelayQuestions() {
  return Array.from(relayQuestions.values())
    .filter((q) => q && q.id && q.status === 'pending')
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
}

export function getPendingQuestionCountsByConversation() {
  const counts = Object.create(null);
  for (const question of getPendingRelayQuestions()) {
    const conversationId = String(question?.conversationId || '').trim();
    if (!conversationId) continue;
    counts[conversationId] = (counts[conversationId] || 0) + 1;
  }
  return counts;
}

export function updatePendingQuestionBanner() {
  const banner = document.getElementById('pending-question-banner');
  if (!banner) return;
  const pending = getPendingRelayQuestions();
  if (!pending.length) {
    banner.textContent = '';
    banner.classList.remove('visible');
    banner.disabled = true;
    return;
  }

  const latest = pending[pending.length - 1];
  const targetConversationId = String(latest?.conversationId || '').trim();
  banner.dataset.targetConversationId = targetConversationId;
  banner.dataset.targetQuestionId = String(latest?.id || '').trim();
  const count = pending.length;
  const currentCount = currentConvId ? pending.filter((q) => q?.conversationId === currentConvId).length : 0;
  const rawTitle = String(conversations[targetConversationId]?.title || targetConversationId || t('inbox.askUser.conversation', 'conversation'));
  const countText = tp('inbox.askUser.openQuestions', { one: '❓ {count} open question', other: '❓ {count} open questions' }, { count });
  const tailText = currentCount > 0 ? '' : ` ${t('inbox.askUser.latestIn', '· latest in {title}', { title: rawTitle })}`;
  // The full text, and the compact chip "❓ N" the header fit switches to
  // (data-compact) where the row is short. Either way the button's name and
  // tooltip are the full text.
  banner.innerHTML = `<span class="pending-question-full"><span class="pending-question-count">${escHtml(countText)}</span>${tailText ? `<span class="pending-question-tail">${escHtml(tailText)}</span>` : ''}</span>`
    + `<span class="pending-question-compact" aria-hidden="true">❓ ${count}</span>`;
  banner.title = `${countText}${tailText}`;
  banner.setAttribute('aria-label', `${countText}${tailText}`);
  banner.classList.add('visible');
  banner.disabled = false;
}

export async function openPendingQuestionFromBanner() {
  const banner = document.getElementById('pending-question-banner');
  if (!banner) return;
  const targetConversationId = String(banner.dataset.targetConversationId || '').trim();
  const pending = getPendingRelayQuestions();
  const fallbackConversationId = String(pending[pending.length - 1]?.conversationId || '').trim();
  const nextConversationId = targetConversationId || fallbackConversationId;
  if (!nextConversationId) return;
  if (nextConversationId !== currentConvId) {
    if (!conversations[nextConversationId]) {
      await window.refreshConversations?.();
    }
    await window.openConversation?.(nextConversationId);
    if (String(currentConvId || '').trim() !== nextConversationId) {
      window.showTransientRelayNotice?.(t('inbox.askUser.openFailed', 'Could not open the latest question conversation yet. Try again in a moment.'));
    }
    return;
  }
  renderRelayQuestions();
  // The reader asked for the question: it waits at the end.
  scrollBottom();
}

// Scoped to #messages on purpose: scrollIntoView walks every ancestor
// scroller, and when a short last card cannot align to the container's top the
// leftover scroll spills onto the page root — shifting the header off-screen
// with no user-visible way back (the body hides its scrollbar).
function scrollQuestionCardIntoMessages(el, target) {
  if (!el || !target) return;
  if (isChatInteractionHeld()) return;
  const top = target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
  el.scrollTop = Math.max(0, Math.min(top, el.scrollHeight - el.clientHeight));
}

export function renderRelayQuestions() {
  const el = document.getElementById('messages');
  if (!el) return;
  // The questions that don't block: their 📓 stubs, in their turns' bubbles
  // or standing alone before the cards a turn waits on.
  renderQuestionStubs();
  const previousScrollTop = el.scrollTop;
  // A card is shown to a reader who is at the end. Anyone further up stays
  // where they are; the jump-to-bottom button says that a question waits.
  const shouldAutoScroll = followsTranscriptEnd();
  const focusedControl = captureFocusedQuestionControl(el);
  const questions = Array.from(relayQuestions.values())
    .filter((q) => q && q.conversationId === currentConvId && q.status === 'pending')
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const firstNewQuestionId = questions.find((question) => !renderedRelayQuestionIds.has(question.id))?.id || '';
  const nextRenderedQuestionIds = new Set(questions.map((question) => question.id));

  const nextHash = JSON.stringify(
    questions.map((q) => ({
      id: q.id,
      status: q.status,
      prompt: q.prompt || '',
      answer: q.answer || '',
      answeredAt: q.answeredAt || '',
      createdAt: q.createdAt || '',
      choices: Array.isArray(q.choices) ? q.choices : [],
      multiSelect: isMultiSelectQuestion(q, multiModeFor(q)),
      schema: q.requestSchema || null,
    }))
  );
  const existingCards = el.querySelectorAll('.relay-question-container');
  if (relayQuestionRenderHash === nextHash && existingCards.length === questions.length) return;
  relayQuestionRenderHash = nextHash;

  for (const node of existingCards) {
    const questionId = String(node?.dataset?.questionId || '').trim();
    const question = relayQuestions.get(questionId);
    const fields = schemaFieldsFromQuestion(question);
    if (!questionId || !fields.length) continue;
    relayQuestionStructuredDrafts.set(questionId, collectStructuredAnswer(question));
  }
  existingCards.forEach((node) => node.remove());
  if (!questions.length) {
    renderedRelayQuestionIds = nextRenderedQuestionIds;
    if (!shouldAutoScroll) el.scrollTop = previousScrollTop;
    refreshJumpButton();
    return;
  }

  for (const question of questions) {
    const wrapper = document.createElement('div');
    wrapper.className = 'msg relay-question-container';
    wrapper.dataset.questionId = question.id;

    const modeTag = question.mode ? ` <span class="msg-mode">${escHtml(messageModeText(question.mode))}</span>` : '';
    const contextText = String(question?.context?.rationale || '').trim();
    // The card's http(s) URLs: a slot each in the HTML, the link put in after it (linkify.mjs).
    const cardLinks = [];
    const contextHtml = contextText ? `<div class="relay-question-context">${linkSlotsHtml(contextText, renderLinkedPlainText, cardLinks)}</div>` : '';
    // The card's own title ("Agent sessions", "Remote relay", a Claude
    // question's header), above the question.
    const headerText = String(question?.context?.header || '').trim();
    const headerHtml = headerText ? `<div class="relay-question-header">${escHtml(headerText)}</div>` : '';
    const fields = schemaFieldsFromQuestion(question);
    const structuredQuestion = fields.length > 0;

    let interactiveHtml = '';
    if (structuredQuestion) {
      interactiveHtml = renderMultiFieldForm(question, cardLinks);
    } else {
      const choices = Array.isArray(question.choices) ? question.choices : [];
      // A multi-select card (the provider said several may be picked) offers
      // checkmarks and ONE Reply; ticking never answers by itself.
      const multiSelect = isMultiSelectQuestion(question, multiModeFor(question));
      const ticked = relayQuestionMultiDrafts.get(question.id) || new Set();
      // Copilot cards: a switch between one-click answers and checkmarks,
      // pre-set from the model's flag or the question's wording.
      const toggleHtml = question.status === 'pending' && offersMultiSelectToggle(question)
        ? `<label class="relay-question-multi-toggle"><input type="checkbox" data-relay-focus-key="multi-toggle"${multiSelect ? ' checked' : ''} onchange="setRelayQuestionMultiMode('${question.id}', this.checked)"> ${escHtml(t('inbox.askUser.selectSeveral', 'Select several'))}</label>`
        : '';
      let choiceHtml = '';
      if (choices.length && question.status === 'pending' && multiSelect) {
        choiceHtml = `<div class="relay-question-choices relay-question-multi" id="relay-question-multi-${question.id}">${
          choices.map((choice) => `<label class="relay-question-choice relay-question-choice-check"><input type="checkbox" data-choice-value="${escHtml(choice)}" data-relay-focus-key="multi-${escHtml(choice)}"${ticked.has(choice) ? ' checked' : ''} onchange="onRelayQuestionMultiSelectChange('${question.id}', this.dataset.choiceValue, this.checked)"> ${escHtml(choice)}</label>`).join('')
        }</div>`;
      } else if (choices.length && question.status === 'pending') {
        choiceHtml = `<div class="relay-question-choices">${
          choices.map((choice) => `<button class="relay-question-choice" data-choice="${escHtml(choice)}" data-relay-focus-key="choice-${escHtml(choice)}" onclick="submitRelayQuestionChoice('${question.id}', this.dataset.choice)">${escHtml(choice)}</button>`).join('')
        }</div>`;
      } else if (choices.length) {
        choiceHtml = `<div class="relay-question-choices">${
          choices.map((choice) => `<button class="relay-question-choice" disabled>${escHtml(choice)}</button>`).join('')
        }</div>`;
      }
      // A card that takes no typed text (approval and permission cards) is
      // answered by its choices alone: no reply box, and a multi-select one
      // keeps only its "Reply with selection".
      const freeText = questionAcceptsFreeText(question);
      const showReplyControls = question.status === 'pending' && (freeText || multiSelect);
      const draftText = String(relayQuestionDrafts.get(question.id) || '');
      const replyPlaceholder = multiSelect
        ? t('inbox.askUser.placeholderMulti', 'Add another answer or a note (optional)… (Ctrl/Cmd+Enter to send)')
        : t('inbox.askUser.placeholder', 'Type a reply… (Ctrl/Cmd+Enter to send)');
      const replyInputHtml = freeText
        ? `<textarea id="relay-question-input-${question.id}" placeholder="${escHtml(replyPlaceholder)}" onkeydown="handleRelayQuestionKey(event, '${question.id}')" oninput="onRelayQuestionDraftInput('${question.id}', this.value)">${escHtml(draftText)}</textarea>`
        : '';
      const replyHtml = showReplyControls
        ? `<div class="relay-question-reply">
            ${replyInputHtml}
            <button class="relay-question-submit" onclick="${multiSelect ? 'submitRelayQuestionMultiSelect' : 'submitRelayQuestionAnswer'}('${question.id}')">${escHtml(multiSelect ? t('inbox.askUser.replySelection', 'Reply with selection') : t('inbox.askUser.reply', 'Reply'))}</button>
          </div>`
        : '';
      interactiveHtml = `${choiceHtml}${toggleHtml}${replyHtml}`;
    }

    const answeredHtml = question.status === 'answered' && question.answer
      ? `<div class="relay-question-context"><strong>${escHtml(t('inbox.askUser.yourAnswer', 'Your answer:'))}</strong> ${escHtml(question.answer)}</div>`
      : '';
    const statusText = escHtml(question.status === 'answered'
      ? (question.answeredAt ? t('inbox.askUser.answeredAt', 'Answered · {when}', { when: fmtDate(question.answeredAt) }) : t('inbox.askUser.answered', 'Answered'))
      : (question.expiresAt
        ? t('inbox.askUser.waitingExpires', 'Expires {when} · Waiting for your answer', { when: fmtDate(question.expiresAt) })
        : t('inbox.askUser.waiting', 'Waiting for your answer')));

    wrapper.innerHTML = `
      <div class="relay-question-card${question.status === 'timed_out' ? ' relay-question-timed-out' : ''}">
        <div class="relay-question-head">${questionCardHeadLabel(conversations[question.conversationId])}${modeTag} · ${fmtDate(question.createdAt)}</div>
        ${headerHtml}
        <div class="relay-question-body">${linkSlotsHtml(question.prompt || '', renderLinkedPlainText, cardLinks)}</div>
        ${contextHtml}
        ${answeredHtml}
        ${interactiveHtml}
        <div class="relay-question-status">${statusText}</div>
      </div>`;
    fillLinkSlots(wrapper, cardLinks, document);

    el.appendChild(wrapper);
  }

  renderedRelayQuestionIds = nextRenderedQuestionIds;
  restoreFocusedQuestionControl(el, focusedControl);
  if (!shouldAutoScroll) {
    el.scrollTop = previousScrollTop;
  } else if (firstNewQuestionId) {
    const target = el.querySelector(`.relay-question-container[data-question-id="${CSS.escape(firstNewQuestionId)}"]`);
    scrollQuestionCardIntoMessages(el, target);
  } else {
    scrollBottom();
  }
  refreshJumpButton();
}

function fieldDomId(questionId, index) {
  return `relay-field-${questionId}-${index}`;
}

function renderMultiFieldForm(question, cardLinks) {
  const fields = schemaFieldsFromQuestion(question);
  if (!fields.length) return '';
  const disabled = question.status !== 'pending';
  const draft = relayQuestionStructuredDrafts.get(question.id);
  const submitted = question.structuredAnswer && typeof question.structuredAnswer === 'object'
    ? question.structuredAnswer
    : {};
  const hasSubmitted = Object.keys(submitted).length > 0;
  const sourceValues = hasSubmitted && question.status !== 'pending'
    ? submitted
    : (draft && typeof draft === 'object' ? draft : submitted);

  const fieldHtml = fields.map((field, index) => {
    const id = fieldDomId(question.id, index);
    const current = Object.prototype.hasOwnProperty.call(sourceValues, field.name)
      ? sourceValues[field.name]
      : (field.hasDefault ? field.default : undefined);
    const requiredMark = field.required ? ' <span class="relay-field-required">*</span>' : '';
    const descHtml = field.description
      ? `<div class="relay-field-desc">${linkSlotsHtml(field.description, escHtml, cardLinks)}</div>`
      : '';
    const control = renderFieldControl(field, id, current, disabled);
    return `<div class="relay-field" data-field-name="${escHtml(field.name)}" data-field-type="${escHtml(field.type)}" data-field-id="${id}">
        <label class="relay-field-label" for="${id}">${escHtml(field.title)}${requiredMark}</label>
        ${descHtml}
        ${control}
      </div>`;
  }).join('');

  const submitHtml = disabled
    ? ''
    : `<div class="relay-question-reply">
        <div class="relay-field-error" id="relay-form-error-${question.id}"></div>
        <button class="relay-question-submit" onclick="submitRelayStructuredAnswer('${question.id}')">${escHtml(t('inbox.askUser.submit', 'Submit'))}</button>
      </div>`;

  return `<form class="relay-question-form" data-question-id="${question.id}" onsubmit="return false;">${fieldHtml}${submitHtml}</form>`;
}

function renderFieldControl(field, id, current, disabled) {
  const dis = disabled ? ' disabled' : '';
  if (field.type === 'boolean') {
    const checked = current === true || String(current).toLowerCase() === 'true' ? ' checked' : '';
    return `<label class="relay-field-check"><input type="checkbox" id="${id}"${checked}${dis}> ${escHtml(t('inbox.askUser.yes', 'Yes'))}</label>`;
  }
  if (field.isMultiSelect && field.choices.length) {
    const selected = Array.isArray(current) ? current.map(String) : [];
    return `<div class="relay-field-multi" id="${id}">${
      field.choices.map((choice, ci) => {
        const checked = selected.includes(String(choice.value)) ? ' checked' : '';
        const focusKey = `multi-${field.name}-${choice.value}`;
        return `<label class="relay-field-check"><input type="checkbox" data-choice-value="${escHtml(String(choice.value))}" data-relay-focus-key="${escHtml(focusKey)}" value="${escHtml(String(choice.value))}"${checked}${dis}> ${escHtml(choice.label)}</label>`;
      }).join('')
    }</div>`;
  }
  if (field.choices.length) {
    const currentStr = current === undefined || current === null ? '' : String(current);
    const options = [`<option value=""${currentStr === '' ? ' selected' : ''}>${escHtml(field.required ? t('inbox.askUser.select', 'Select…') : t('inbox.askUser.none', '(none)'))}</option>`]
      .concat(field.choices.map((choice) => {
        const value = String(choice.value);
        const sel = value === currentStr ? ' selected' : '';
        return `<option value="${escHtml(value)}"${sel}>${escHtml(choice.label)}</option>`;
      }));
    return `<select id="${id}"${dis}>${options.join('')}</select>`;
  }
  if (field.type === 'number' || field.type === 'integer') {
    const val = current === undefined || current === null ? '' : escHtml(String(current));
    const step = field.type === 'integer' ? ' step="1"' : '';
    return `<input type="number" id="${id}" value="${val}"${step}${dis}>`;
  }
  const val = current === undefined || current === null ? '' : escHtml(String(current));
  const inputType = field.format === 'email' ? 'email' : (field.format === 'uri' || field.format === 'url' ? 'url' : 'text');
  return `<input type="${inputType}" id="${id}" value="${val}"${dis}>`;
}

function collectStructuredAnswer(question) {
  const fields = schemaFieldsFromQuestion(question);
  const answer = {};
  fields.forEach((field, index) => {
    const id = fieldDomId(question.id, index);
    if (field.type === 'boolean') {
      const el = document.getElementById(id);
      if (el) answer[field.name] = !!el.checked;
      return;
    }
    if (field.isMultiSelect && field.choices.length) {
      const container = document.getElementById(id);
      const checked = container ? Array.from(container.querySelectorAll('input[type="checkbox"]:checked')) : [];
      const values = checked.map((el) => el.getAttribute('data-choice-value'));
      if (values.length) answer[field.name] = values;
      return;
    }
    const el = document.getElementById(id);
    if (!el) return;
    const raw = String(el.value || '').trim();
    if (!raw) return;
    if (field.type === 'number' || field.type === 'integer') {
      const num = Number(raw);
      if (Number.isFinite(num)) answer[field.name] = field.type === 'integer' ? Math.trunc(num) : num;
      return;
    }
    answer[field.name] = raw;
  });
  return answer;
}

function resolveSingleFieldStructuredAnswer(question, answerText) {
  const fields = schemaFieldsFromQuestion(question);
  if (fields.length !== 1) return null;
  const field = fields[0];
  const raw = String(answerText || '').trim();
  if (!raw) return null;
  if (!field.choices.length) {
    return { [field.name]: raw };
  }

  const exact = field.choices.find((choice) => String(choice.value) === raw || String(choice.label) === raw);
  if (exact) return { [field.name]: String(exact.value) };

  const lowered = raw.toLowerCase();
  const insensitive = field.choices.find((choice) => (
    String(choice.value).toLowerCase() === lowered
    || String(choice.label).toLowerCase() === lowered
  ));
  if (insensitive) return { [field.name]: String(insensitive.value) };

  return { [field.name]: raw };
}

export async function submitRelayStructuredAnswer(questionId) {
  const question = relayQuestions.get(questionId) || null;
  if (!question) return;
  const errorEl = document.getElementById(`relay-form-error-${questionId}`);
  if (errorEl) errorEl.textContent = '';

  const structuredAnswer = collectStructuredAnswer(question);
  const card = document.querySelector(`.relay-question-container[data-question-id="${questionId}"]`);
  const controls = card ? card.querySelectorAll('button, input, select, textarea') : [];
  controls.forEach((el) => { el.disabled = true; });
  const send = beginOwnSend();

  try {
    const sdkSessionId = String(question?.sdkSessionId || '').trim();
    const r = await answerRelayQuestionStructured(questionId, structuredAnswer, sdkSessionId || null);
    if (!r?.ok) {
      const queued = await enqueueRelayAnswerForSync(questionId, {
        structuredAnswer,
        sdk_session_id: sdkSessionId || undefined,
      });
      if (queued) return;
      controls.forEach((el) => { el.disabled = false; });
      const fieldErrors = Array.isArray(r?.fields) ? r.fields.map((f) => f.message).join('; ') : '';
      const message = fieldErrors || r?.error || t('inbox.askUser.submitFailed', 'Failed to submit answer');
      if (errorEl) errorEl.textContent = message;
      else alert(message);
      return;
    }
    relayQuestionDrafts.delete(questionId);
    relayQuestionStructuredDrafts.delete(questionId);
    if (r.question) relayQuestions.set(questionId, r.question);
    updatePendingQuestionBanner();
    window.renderConvList?.();
    window.syncComposerButtonState?.();
    renderRelayQuestions();
    scrollAfterOwnSend(send);
    window.showTransientRelayNotice?.(t('inbox.askUser.received', '✅ Answer received · Agent continuing…'), 7000);
  } catch (e) {
    controls.forEach((el) => { el.disabled = false; });
    if (errorEl) errorEl.textContent = e.message || t('inbox.askUser.submitFailed', 'Failed to submit answer');
    else alert(e.message || t('inbox.askUser.submitFailed', 'Failed to submit answer'));
  }
}

export async function submitRelayQuestionChoice(questionId, choice) {
  await submitRelayQuestionAnswer(questionId, choice);
}

/** Ticked labels of a multi-select card, in the card's own order. */
function tickedMultiSelectLabels(questionId) {
  const container = document.getElementById(`relay-question-multi-${questionId}`);
  if (!container) return [...(relayQuestionMultiDrafts.get(questionId) || [])];
  return Array.from(container.querySelectorAll('input[type="checkbox"]:checked'))
    .map((el) => String(el.getAttribute('data-choice-value') || ''));
}

/**
 * The "Select several" switch: flip the card between one-click answers and
 * checkmarks. Ticks made so far are kept, and the card re-renders in place.
 */
export function setRelayQuestionMultiMode(questionId, enabled) {
  const id = String(questionId || '');
  if (!id) return;
  relayQuestionMultiMode.set(id, enabled === true);
  renderRelayQuestions();
}

export function onRelayQuestionMultiSelectChange(questionId, label, checked) {
  const id = String(questionId || '');
  const set = relayQuestionMultiDrafts.get(id) || new Set();
  if (checked) set.add(String(label || ''));
  else set.delete(String(label || ''));
  relayQuestionMultiDrafts.set(id, set);
}

/**
 * Answer a multi-select card: every ticked choice, plus whatever was typed as
 * an extra answer, joined the way the provider's own UI would ("A, C").
 */
export async function submitRelayQuestionMultiSelect(questionId) {
  const input = document.getElementById(`relay-question-input-${questionId}`);
  const answer = composeMultiSelectAnswer(tickedMultiSelectLabels(questionId), input?.value || '');
  if (!answer) return;
  await submitRelayQuestionAnswer(questionId, answer);
}

// Offline fallback: park the answer in the durable outbox so Background Sync
// (or the next page load) delivers it. A replay against an already-answered
// or expired question gets a 4xx and is dropped, so this cannot double-answer.
async function enqueueRelayAnswerForSync(questionId, body) {
  if (navigator.onLine !== false) return false;
  const queued = await enqueueOutboxRequest({
    kind: 'question-answer',
    path: `/api/relay-question/${encodeURIComponent(questionId)}/answer`,
    body: JSON.stringify(body),
  });
  if (queued) {
    void registerOutboxSync();
    window.showTransientRelayNotice?.(t('inbox.askUser.queued', 'You are offline. Answer queued — it will send when the connection returns.'), 7000);
  }
  return queued;
}

// The relay's reason for refusing an answer (a card that takes only its
// choices names them), or '' when it gave none.
function relayAnswerRefusalText(refusal) {
  const reason = String(refusal?.error || '').trim();
  if (!reason) return '';
  const choices = Array.isArray(refusal?.choices) ? refusal.choices.map((choice) => String(choice)).filter(Boolean) : [];
  return choices.length ? t('inbox.askUser.refusalChoices', '{reason}. Choices: {choices}.', { reason, choices: choices.reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) }) : reason;
}

export async function submitRelayQuestionAnswer(questionId, presetAnswer = null) {
  const input = document.getElementById(`relay-question-input-${questionId}`);
  // Ctrl/Cmd+Enter in a multi-select card's text field sends the ticked
  // choices along with the typed text, exactly like its Reply button.
  const pendingQuestion = relayQuestions.get(questionId) || null;
  const composed = presetAnswer == null && isMultiSelectQuestion(pendingQuestion, multiModeFor(pendingQuestion))
    ? composeMultiSelectAnswer(tickedMultiSelectLabels(questionId), input?.value || '')
    : null;
  const answer = String(presetAnswer != null ? presetAnswer : (composed ?? (input?.value || ''))).trim();
  if (!answer) return;

  const card = document.querySelector(`.relay-question-container[data-question-id="${questionId}"]`);
  const controls = card ? card.querySelectorAll('button, textarea') : [];
  controls.forEach((el) => { el.disabled = true; });
  const send = beginOwnSend();

  try {
    const question = relayQuestions.get(questionId) || null;
    const sdkSessionId = String(question?.sdkSessionId || '').trim();
    const singleFieldStructuredAnswer = resolveSingleFieldStructuredAnswer(question, answer);
    let refusal = null;
    const r = singleFieldStructuredAnswer
      ? await answerRelayQuestionStructured(questionId, singleFieldStructuredAnswer, sdkSessionId || null)
      : await answerRelayQuestion(questionId, answer, sdkSessionId || null, {
        onErrorResponse: async (response) => { refusal = await response.json().catch(() => null); },
      });
    if (!r?.question) {
      const queued = await enqueueRelayAnswerForSync(questionId, singleFieldStructuredAnswer
        ? { structuredAnswer: singleFieldStructuredAnswer, sdk_session_id: sdkSessionId || undefined }
        : { answer, sdk_session_id: sdkSessionId || undefined });
      if (queued) return;
      throw new Error(relayAnswerRefusalText(refusal) || t('inbox.askUser.relaySubmitFailed', 'Failed to submit relay question answer'));
    }
    relayQuestionDrafts.delete(questionId);
    relayQuestionStructuredDrafts.delete(questionId);
    relayQuestionMultiDrafts.delete(questionId);
    relayQuestionMultiMode.delete(questionId);
    relayQuestions.set(questionId, r.question);
    updatePendingQuestionBanner();
    window.renderConvList?.();
    window.syncComposerButtonState?.();
    renderRelayQuestions();
    scrollAfterOwnSend(send);
    window.showTransientRelayNotice?.(t('inbox.askUser.receivedAnswer', '✅ Answer received: {answer} · Agent continuing…', { answer }), 7000);
  } catch (e) {
    controls.forEach((el) => { el.disabled = false; });
    alert(e.message || t('inbox.askUser.relaySubmitFailed', 'Failed to submit relay question answer'));
  }
}

export function onRelayQuestionDraftInput(questionId, value) {
  relayQuestionDrafts.set(String(questionId || ''), String(value || ''));
}

export function handleRelayQuestionKey(e, questionId) {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    submitRelayQuestionAnswer(questionId);
  }
}

'use strict';

/**
 * Who hears every event this relay records, whether a subscription wants it
 * or not (relay-event-service.mjs `observeEvents`): the pipelines' event
 * triggers (pipeline-triggers.mjs). An observer gets
 * `{ type, sessionId, detail }` (sessionId '' for project and pipeline
 * events) and must not throw into the recording; one that throws changes
 * nothing there. A project_changed an agent of this relay caused also
 * carries `actorSessionId`, that agent's conversation, for the triggers'
 * self and chain check only: it is in no event a subscriber gets.
 *
 * Session events come from the service's record(); bot_message_received
 * from recordBotMessage (botMessages); question_answered,
 * project_changed and pipeline_changed (run level) from wrapping the
 * service's entries, for this relay's own events only (a paired relay's
 * answer or copy is not this relay's event).
 */

import { createBotMessageEventApi } from './bot-message-events.mjs';

const text = (value) => String(value ?? '').trim();
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function createRelayEventObservers() {
  const observers = [];

  function tell(type, sessionId, detail, actorSessionId = '') {
    const actor = text(actorSessionId);
    for (const fn of observers) {
      try {
        fn({ type, sessionId: text(sessionId), detail: isMap(detail) ? detail : {}, ...(actor ? { actorSessionId: actor } : {}) });
      } catch {}
    }
  }

  return {
    tell,
    add(fn) {
      if (typeof fn === 'function') observers.push(fn);
    },
    /** The project hooks' api with recordProjectChanged told too; `actorSessionId` goes to the observers only. */
    project(api) {
      const record = api.recordProjectChanged;
      return {
        ...api,
        recordProjectChanged: (detail = {}, given = {}) => {
          const { actorSessionId = '', ...options } = isMap(given) ? given : {};
          tell('project_changed', '', detail, actorSessionId);
          return record(detail, options);
        },
      };
    },
    /** The pipeline hooks' api with run-level recordPipelineChanged told too. */
    pipeline(api) {
      const record = api.recordPipelineChanged;
      return {
        ...api,
        recordPipelineChanged: (detail = {}, options = {}) => {
          if ((options?.level || 'run') === 'run') tell('pipeline_changed', '', detail);
          return record(detail, options);
        },
      };
    },
    /** recordBotMessage (bot-message-events.mjs): a linked bot chat's message, told and recorded. */
    botMessages(args) {
      return createBotMessageEventApi({ ...args, tell });
    },
    /** noteQuestionAnswered with a local answer told too (the detail as the event carries it). */
    answered(noteQuestionAnswered) {
      return (args = {}) => {
        const remoteId = text(args?.relay?.id);
        const detail = isMap(args?.detail) ? args.detail : {};
        if ((!remoteId || remoteId === 'self') && text(args?.sessionId) && text(detail.questionId)) {
          tell('question_answered', args.sessionId, {
            questionId: text(detail.questionId),
            ...(detail.dismissed === true ? { dismissed: true } : { answer: String(detail.answer ?? '').slice(0, 2000), choice: text(detail.choice).slice(0, 200) }),
            kind: 'ask',
          });
        }
        return noteQuestionAnswered(args);
      };
    },
  };
}

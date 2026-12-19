import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createRelayEventObservers } from './relay-event-observers.mjs';
import { createRelayEventService } from './relay-event-service.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';

test('observers hear project, run-level pipeline and local answers; a throwing observer changes nothing', () => {
  const observers = createRelayEventObservers();
  const heard = [];
  observers.add(() => { throw new Error('boom'); });
  observers.add((event) => heard.push(event));
  const project = observers.project({ recordProjectChanged: (detail) => `p:${detail.projectId}`, other: 1 });
  const pipeline = observers.pipeline({ recordPipelineChanged: (detail, options) => `r:${options.level}` });
  const answered = observers.answered((args) => `a:${args.sessionId}`);
  assert.equal(project.other, 1);
  assert.equal(project.recordProjectChanged({ projectId: 'prj_1' }), 'p:prj_1');
  assert.equal(pipeline.recordPipelineChanged({ runId: 'run_1' }, { level: 'run' }), 'r:run');
  assert.equal(pipeline.recordPipelineChanged({ runId: 'run_1' }, { level: 'step' }), 'r:step');
  assert.equal(answered({ sessionId: 'conv-1', detail: { questionId: 'ask_1', answer: 'yes', choice: 'yes' } }), 'a:conv-1');
  answered({ sessionId: 'conv-2', relay: { id: 'relay-b' }, detail: { questionId: 'ask_2', answer: 'no' } });
  assert.deepEqual(heard.map((event) => [event.type, event.sessionId]), [
    ['project_changed', ''],
    ['pipeline_changed', ''],
    ['question_answered', 'conv-1'],
  ]);
  assert.deepEqual(heard[2].detail, { questionId: 'ask_1', answer: 'yes', choice: 'yes', kind: 'ask' });
});

test('a project change\'s acting session reaches the observers only, never the recording', () => {
  const observers = createRelayEventObservers();
  const heard = [];
  observers.add((event) => heard.push(event));
  const recorded = [];
  const project = observers.project({ recordProjectChanged: (detail, options) => { recorded.push([detail, options]); return 1; } });
  assert.equal(project.recordProjectChanged({ projectId: 'prj_1' }, { paired: false, actorSessionId: 'conv-agent' }), 1);
  project.recordProjectChanged({ projectId: 'prj_2' }, { paired: true });
  assert.deepEqual(recorded, [[{ projectId: 'prj_1' }, { paired: false }], [{ projectId: 'prj_2' }, { paired: true }]]);
  assert.deepEqual(heard, [
    { type: 'project_changed', sessionId: '', detail: { projectId: 'prj_1' }, actorSessionId: 'conv-agent' },
    { type: 'project_changed', sessionId: '', detail: { projectId: 'prj_2' } },
  ]);
});

test('the relay event service tells observers of a session event even with no subscription', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const service = createRelayEventService({ db, stmts: createMessageRepository(db), logger: { log() {}, warn() {} } });
  const heard = [];
  service.observeEvents((event) => heard.push(event));
  service.record('task_failed', 'conv-1', { description: 'tests' });
  assert.deepEqual(heard, [{ type: 'task_failed', sessionId: 'conv-1', detail: { description: 'tests' } }]);
});

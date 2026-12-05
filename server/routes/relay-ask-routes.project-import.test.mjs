import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { markRemoteRelayLoopbackRequest } from '../services/remote-relay-inbound.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, asAgent, asOwner, asPeer, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { createProjectParts } from '../services/project-tool.mjs';
import { createSessionProjectRefs } from '../services/session-project-ref.mjs';
import { PROJECT_IMPORT_DECIDED, PROJECT_IMPORT_KIND, PROJECT_IMPORT_NOT_PROPOSED } from '../services/project-import.mjs';
import { INBOX_REMOTE_CHANGED_EVENT } from '../../shared/relay-asks.mjs';
import { registerRelayAskRoutes } from './relay-ask-routes.mjs';

// The owner's card for a project import: its Inbox item (this relay's own
// Inbox only) and POST /api/projects/:projectId/import/answer (Confirm or
// Discard, the person's alone). Relays, projects and sessions are invented.

const SELF = 'instance-self';
const IMPORTER = 'conv-import-walnut';
const OTHER_CHAT = 'conv-plain';
const NOW = '2026-03-02T10:00:00.000Z';
const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };
const FROM_PAIRED = { 'x-oar-remote-origin': PAIRED.relayId, 'x-oar-remote-hops': '1' };
const ANSWER = '/api/projects/:projectId/import/answer';
const owner = { kind: 'person' };

function formatQuestionRow(row) {
  return row ? { id: row.id, conversationId: row.conversation_id, prompt: row.prompt, choices: [], status: row.status, createdAt: row.created_at } : null;
}

function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const [id, title] of [[IMPORTER, 'Project import: walnut'], [OTHER_CHAT, 'Plain chat']]) {
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, title, NOW, NOW);
  }
  // Every event to the browsers, and whether it went out inside a transaction.
  const emitted = [];
  const parts = createProjectParts({
    db,
    selfRelayId: SELF,
    relayEvents: {},
    emit: (event, payload) => emitted.push({ event, payload, inTransaction: db.inTransaction }),
    logger: { warn() {} },
  });
  const service = parts.service();
  // The draft walnut and its import session, as the start leaves them.
  const walnut = service.createProject(owner, { key: 'walnut', name: 'Walnut tracker', state: 'draft' });
  service.addMilestone(owner, 'walnut', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's1', title: 'One' });
  service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's2', title: 'Two' });
  const refs = createSessionProjectRefs({ db, selfRelayId: () => SELF });
  assert.equal(refs.writeImport(IMPORTER, walnut.projectId), true);
  // A draft with no import session that never proposed: no card.
  service.createProject(owner, { key: 'pecan', name: 'Pecan', state: 'draft' });
  emitted.length = 0;

  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete']) {
    app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  }
  registerRelayAskRoutes(app, {
    auth: (_req, _res, next) => next(),
    db,
    stmts: createQuestionRepository(db),
    formatQuestionRow,
    remoteRelayInbound: { listRelays: () => [PAIRED], selfNames: () => ['bench-relay'], inboundEnabled: () => true },
    remoteRelayRegistry: { selfName: () => 'bench-relay', list: () => [], get: () => null },
    projects: parts,
  });
  async function call(method, path, { body = {}, headers = {}, params = {}, query = {}, principal = undefined, loopback = false } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    const req = { body, headers, params, query };
    const fromPaired = headers['x-oar-remote-origin'] === PAIRED.relayId;
    if (principal !== undefined) withPrincipal(req, principal);
    else if (loopback) asAgent(markRemoteRelayLoopbackRequest(req), IMPORTER);
    else if (fromPaired) asPeer(req, PAIRED);
    else asOwner(req);
    await handler(req, res);
    await new Promise((resolve) => setImmediate(resolve));
    return captured;
  }
  const importItems = async () => (await call('GET', '/api/inbox')).body.relays[0].items.filter((item) => item.kind === PROJECT_IMPORT_KIND);
  const pairedItems = async () => (await call('GET', '/api/relay-asks/remote/inbox', { headers: FROM_PAIRED, query: { kinds: `owner_verify,${PROJECT_IMPORT_KIND}` } })).body.items;
  const answer = (decision, opts = {}) => call('POST', ANSWER, { params: { projectId: walnut.projectId }, body: { decision }, ...opts });
  const project = () => db.prepare('SELECT * FROM projects WHERE id = ?').get(walnut.projectId) || null;
  const conversation = (id = IMPORTER) => db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
  const importer = { kind: 'agent', relayId: SELF, conversationId: IMPORTER, relayName: 'bench-relay', rights: [], importer: true, importProjectId: walnut.projectId, lineage: [{ relayId: SELF, conversationId: IMPORTER }] };
  return { db, parts, service, refs, emitted, call, importItems, pairedItems, answer, project, conversation, importer, projectId: walnut.projectId };
}

const events = (fx, name) => fx.emitted.filter((entry) => entry.event === name);

// ─── The card ────────────────────────────────────────────────────────────────

test('the Inbox lists one import item per draft with an import session, with its counts; propose marks it, still one; never for a paired relay', async () => {
  const fx = boot();
  const items = await fx.importItems();
  assert.equal(items.length, 1, 'pecan (no session, no propose) has none');
  const [item] = items;
  assert.equal(item.id, `project-import:${fx.projectId}`);
  assert.equal(item.projectId, fx.projectId);
  assert.equal(item.key, 'walnut');
  assert.equal(item.name, 'Walnut tracker');
  assert.equal(item.status, 'pending');
  assert.equal(item.conversationId, IMPORTER);
  assert.equal(item.proposed, false);
  assert.deepEqual(item.counts, { milestones: 1, slices: 2, verified: 0, implemented: 0, in_progress: 0, ready: 0, planned: 2, dropped: 0 });

  const proposed = fx.service.imports.propose(fx.importer, 'walnut', {});
  assert.equal(proposed.proposed, true);
  const after = await fx.importItems();
  assert.equal(after.length, 1);
  assert.equal(after[0].proposed, true);

  // A draft that proposed without an import session left still has its card.
  fx.db.prepare('UPDATE conversations SET project_ref_json = NULL WHERE id = ?').run(IMPORTER);
  const orphan = await fx.importItems();
  assert.deepEqual(orphan.map((entry) => [entry.key, entry.proposed, entry.conversationId]), [['walnut', true, null]]);

  // A paired relay never gets it, not even when it names the kind.
  assert.equal((await fx.pairedItems()).some((entry) => entry.kind === PROJECT_IMPORT_KIND), false);
  const plain = await fx.call('GET', '/api/relay-asks/remote/inbox', { headers: FROM_PAIRED });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(plain.body.items.some((entry) => entry.kind === PROJECT_IMPORT_KIND), false);
});

// ─── Confirm and Discard ─────────────────────────────────────────────────────

test('the item says where the import stands: stopped, working, asking, proposed', async () => {
  const fx = boot();
  const state = async () => (await fx.importItems())[0].state;
  assert.equal(await state(), 'stopped', 'no turn queued or running, nothing proposed');
  fx.db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-1', ?, 'go on', 'processing', ?)`).run(IMPORTER, NOW);
  assert.equal(await state(), 'working');
  fx.db.prepare(`INSERT INTO relay_questions (id, queue_id, conversation_id, message_id, prompt, status, created_at, expires_at) VALUES ('rq-1', 'q-1', ?, 'm-1', 'Which folder?', 'pending', ?, ?)`).run(IMPORTER, NOW, NOW);
  assert.equal(await state(), 'asking');
  fx.db.prepare(`UPDATE relay_questions SET status = 'answered'`).run();
  fx.db.prepare(`UPDATE queue SET status = 'done'`).run();
  assert.equal(await state(), 'stopped', 'the turn ended without propose');
  fx.service.imports.propose(fx.importer, 'walnut', {});
  assert.equal(await state(), 'proposed');
});

test('Confirm before the import proposed is refused with nothing changed; Discard still goes', async () => {
  const fx = boot();
  const before = { project: fx.project(), conversation: fx.conversation() };
  const out = await fx.answer('confirm');
  assert.equal(out.status, 409, JSON.stringify(out.body));
  assert.equal(out.body.code, PROJECT_IMPORT_NOT_PROPOSED);
  assert.deepEqual(fx.project(), before.project);
  assert.deepEqual(fx.conversation(), before.conversation);
  assert.equal(fx.refs.importerOf(IMPORTER), fx.projectId);
  assert.deepEqual(fx.emitted, []);
  assert.equal((await fx.answer('discard')).status, 200);
});

test('Confirm makes the draft active, clears the marker, renames the session after the commit, and the item goes; a second answer is decided already', async () => {
  const fx = boot();
  fx.service.imports.propose(fx.importer, 'walnut', {});
  fx.emitted.length = 0;
  const out = await fx.answer('confirm');
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual(out.body, { ok: true, decision: 'confirm', conversationId: IMPORTER, title: 'Project import: walnut · confirmed' });
  assert.equal(fx.project().state, 'active');
  const ref = JSON.parse(fx.conversation().project_ref_json);
  assert.equal(ref.importer, undefined, 'the marker is gone');
  assert.equal(ref.projectId, fx.projectId, 'the session keeps its project');
  assert.equal(fx.refs.importerOf(IMPORTER), '');
  assert.equal(fx.conversation().title, 'Project import: walnut · confirmed');
  assert.equal(fx.conversation(OTHER_CHAT).title, 'Plain chat');

  const renamed = events(fx, 'conversation_title_updated');
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0].payload.conversationId, IMPORTER);
  assert.equal(renamed[0].payload.title, 'Project import: walnut · confirmed');
  assert.equal(renamed[0].inTransaction, false, 'renamed after the commit');
  assert.ok(events(fx, INBOX_REMOTE_CHANGED_EVENT).length >= 1, 'the Inbox reloads');
  for (const entry of fx.emitted) assert.equal(entry.inTransaction, false, `${entry.event} after the commit`);
  assert.deepEqual(await fx.importItems(), []);

  const before = { project: fx.project(), conversation: fx.conversation(), emitted: fx.emitted.length };
  for (const decision of ['confirm', 'discard']) {
    const again = await fx.answer(decision);
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.equal(again.body.code, PROJECT_IMPORT_DECIDED);
  }
  assert.deepEqual(fx.project(), before.project);
  assert.deepEqual(fx.conversation(), before.conversation);
  assert.equal(fx.emitted.length, before.emitted, 'nothing announced');
});

test('Discard deletes the draft with its tombstone, clears the marker, renames the session, the item goes and the Inbox is told', async () => {
  const fx = boot();
  const out = await fx.answer('discard');
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual(out.body, { ok: true, decision: 'discard', conversationId: IMPORTER, title: 'Project import: walnut · discarded' });
  assert.equal(fx.project(), null);
  const tombstone = fx.db.prepare('SELECT * FROM project_tombstones WHERE id = ?').get(fx.projectId);
  assert.ok(tombstone, 'the tombstone stays');
  assert.equal(tombstone.key, 'walnut');
  assert.equal(fx.refs.importerOf(IMPORTER), '');
  assert.equal(JSON.parse(fx.conversation().project_ref_json || 'null')?.importer, undefined);
  assert.equal(fx.conversation().title, 'Project import: walnut · discarded');
  assert.deepEqual(await fx.importItems(), []);
  const inbox = events(fx, INBOX_REMOTE_CHANGED_EVENT);
  assert.ok(inbox.length >= 1, 'the Inbox reloads');
  for (const entry of fx.emitted) assert.equal(entry.inTransaction, false, `${entry.event} after the commit`);
  assert.equal(events(fx, 'conversation_title_updated').length, 1);
  const again = await fx.answer('discard');
  assert.equal(again.status, 409);
  assert.equal(again.body.code, PROJECT_IMPORT_DECIDED);
});

// ─── Who answers, and with what ──────────────────────────────────────────────

test('the answer is the person\'s: the importer\'s token, the cli token, this relay\'s relay_tool and a paired relay get 403, and nothing changes', async () => {
  const fx = boot();
  const before = { project: fx.project(), conversation: fx.conversation() };
  const callers = [
    ['the importer', { principal: agentPrincipal(IMPORTER) }],
    ['another session', { principal: agentPrincipal(OTHER_CHAT) }],
    ['the cli token', { principal: CLI_AGENT_PRINCIPAL }],
    ['relay_tool', { loopback: true, headers: { 'x-oar-remote-origin': 'self', 'x-oar-remote-hops': '0' } }],
    ['a paired relay', { principal: peerPrincipal(PAIRED), headers: FROM_PAIRED }],
    ['nobody', { principal: null }],
  ];
  for (const [who, opts] of callers) {
    for (const decision of ['confirm', 'discard']) {
      const out = await fx.answer(decision, opts);
      assert.equal(out.status, 403, `${who} ${decision}: ${JSON.stringify(out.body)}`);
    }
  }
  assert.deepEqual(fx.project(), before.project);
  assert.deepEqual(fx.conversation(), before.conversation);
  assert.equal(fx.refs.importerOf(IMPORTER), fx.projectId);
  assert.deepEqual(fx.emitted, []);
  assert.equal((await fx.importItems()).length, 1);
});

test('an unknown decision is refused with 400 and changes nothing', async () => {
  const fx = boot();
  const before = { project: fx.project(), conversation: fx.conversation() };
  for (const decision of ['approve', '', undefined, 'CONFIRM']) {
    const out = await fx.answer(decision);
    assert.equal(out.status, 400, `${decision}: ${JSON.stringify(out.body)}`);
  }
  assert.deepEqual(fx.project(), before.project);
  assert.deepEqual(fx.conversation(), before.conversation);
  assert.deepEqual(fx.emitted, []);
});

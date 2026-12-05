import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';

import { startRelayServer } from '../tests/relay-server-harness.mjs';
import { createFakeWorker, stopFakeWorkers } from '../tests/helpers/fake-worker.mjs';
import { readRelaySecretsFile, relaySecretsPath } from './services/owner-secret-store.mjs';
import { mintAgentTokenWithKey } from '../shared/relay-credentials.mjs';
import { permissionModeForRelayMode } from './claude-worker/claude-sdk-adapter.mjs';
import { resolveDatabaseFile } from './services/database-file.mjs';

// One import on a scratch relay (tests/relay-server-harness.mjs: its own
// state root, home and data folder; no agent CLI starts), its session's
// worker played by the test (tests/helpers/fake-worker.mjs), its relay_tool
// calls made with the session's own agent token, all over the relay's real
// routes. No model runs. Names are invented.

const KEY = 'orchard';

test('an import runs in agent mode: its turn reaches the worker read-only, writes and proposes its draft, and is confirmed', { timeout: 180_000 }, async (t) => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-import-run-')));
  fs.writeFileSync(path.join(folder, 'README.md'), '# Orchard rows\n');
  const relay = await startRelayServer({ token: randomUUID() });
  t.after(async () => {
    stopFakeWorkers();
    await relay.stop();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  async function api(route, { method = 'GET', body } = {}) {
    const response = await fetch(`${relay.baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${relay.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, payload: await response.json().catch(() => null) };
  }
  // The session's own agent token, as its worker gets it.
  function agentToken(conversationId) {
    const { secrets } = readRelaySecretsFile(relaySecretsPath(relay.dataDir));
    assert.ok(secrets?.agentKey, 'the scratch relay has an agent key');
    return mintAgentTokenWithKey(secrets.agentKey, { kind: 'session', subject: conversationId });
  }
  async function asImporter(conversationId, action, args = {}) {
    const response = await fetch(`${relay.baseUrl}/api/remote-relays/tool`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken(conversationId)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId, action, args }),
    });
    return { status: response.status, payload: await response.json().catch(() => null) };
  }
  const importItem = async (projectId) => {
    const inbox = await api('/api/inbox');
    return inbox.payload.relays[0].items.find((item) => item.kind === 'project_import' && item.projectId === projectId) || null;
  };
  const pageState = async (projectId) => (await api(`/api/projects/${encodeURIComponent(projectId)}`)).payload?.importState;
  const confirm = (projectId) => api(`/api/projects/${encodeURIComponent(projectId)}/import/answer`, { method: 'POST', body: { decision: 'confirm' } });

  assert.equal((await api('/api/settings/agent-sessions', { method: 'POST', body: { enabled: true } })).status, 200);

  // The composer in plan, plan only: the import starts in agent mode all the same.
  const started = await api('/api/conversation/bootstrap', {
    method: 'POST',
    body: { title: 'Import', cwd: folder, model: 'gpt-5.4-mini', relayMode: 'plan', planOnly: true, projectImport: { key: KEY, name: 'Orchard rows' } },
  });
  assert.equal(started.status, 200, JSON.stringify(started.payload));
  assert.equal(started.payload.planOnly, false);
  assert.equal(started.payload.preferredRelayMode, 'agent');
  const { conversationId } = started.payload;
  const { projectId } = started.payload.projectImport;

  // The worker's claim: read-only, agent mode, which the Claude CLI runs in its normal permission mode.
  const worker = createFakeWorker({ baseUrl: relay.baseUrl, token: relay.token, sessionId: conversationId, conversationId });
  const first = await worker.take();
  assert.equal(first.readOnlyImport, true);
  assert.equal(first.relayMode, 'agent');
  assert.equal(permissionModeForRelayMode(first.relayMode), 'default');
  assert.equal(await pageState(projectId), 'working');
  assert.equal((await importItem(projectId))?.state, 'working');

  // relay_tool: anything but its project actions on this relay is refused, nothing done.
  for (const [action, args] of [
    ['create_session', { relay: 'this', text: 'Count the rows', cwd: folder }],
    ['send', { relay: 'this', session: conversationId, text: 'x' }],
    ['update_session', { relay: 'this', session: conversationId, mode: 'plan' }],
    ['schedule', { relay: 'this', text: 'x', every_minutes: 60 }],
    ['list_projects', { relay: 'all' }],
  ]) {
    const refused = await asImporter(conversationId, action, args);
    assert.equal(refused.status, 403, `${action}: ${JSON.stringify(refused.payload)}`);
    assert.equal(refused.payload?.code, 'PROJECT_IMPORT_ONLY', action);
  }
  assert.equal((await asImporter(conversationId, 'list_relays')).status, 200);

  // The draft: one milestone, one slice. No Confirm before propose.
  const planned = await asImporter(conversationId, 'update_project', {
    relay: 'this',
    project: KEY,
    milestones: { add: [{ key: 'm1', title: 'First rows' }] },
    slices: { add: [{ milestone: 'm1', key: 'plant', title: 'Plant the rows' }] },
  });
  assert.equal(planned.status, 200, JSON.stringify(planned.payload));
  const early = await confirm(projectId);
  assert.equal(early.status, 409);
  assert.equal(early.payload?.code, 'PROJECT_IMPORT_NOT_PROPOSED');

  // The turn ends without a propose: the import waits on the owner, still with no Confirm.
  const ended = await worker.respond(first.id, { text: 'Read the files.', mode: 'agent' });
  assert.equal(ended.ok, true, JSON.stringify(ended.payload));
  assert.equal(await pageState(projectId), 'stopped');
  assert.equal((await importItem(projectId))?.state, 'stopped');
  assert.equal((await confirm(projectId)).status, 409);

  // An importer started before agent mode (plan only, its mode plan), told to go on with plan
  // named: its next turn still reaches the worker in agent mode, read-only.
  const db = new Database(resolveDatabaseFile(relay.dataDir).path);
  try {
    db.pragma('busy_timeout = 5000');
    // A Copilot session: its worker offers relay_tool without asking first, so
    // the refusals above are all that holds its relay_tool calls.
    assert.equal(db.prepare('SELECT provider_type FROM runtime_sessions WHERE conversation_id = ?').get(conversationId)?.provider_type, 'github');
    db.prepare("UPDATE conversations SET plan_only = 1, preferred_relay_mode = 'plan' WHERE id = ?").run(conversationId);
  } finally {
    db.close();
  }
  const goOn = await api('/api/message', { method: 'POST', body: { conversationId, text: 'Go on and propose the draft.', relayMode: 'plan', model: 'gpt-5.4-mini' } });
  assert.equal(goOn.status, 200, JSON.stringify(goOn.payload));
  const second = await worker.take(goOn.payload.messageId);
  assert.equal(second.readOnlyImport, true);
  assert.equal(second.relayMode, 'agent');
  assert.equal(permissionModeForRelayMode(second.relayMode), 'default');

  const proposed = await asImporter(conversationId, 'update_project', { relay: 'this', project: KEY, propose: true });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.payload));
  assert.equal((await worker.respond(second.id, { text: 'Proposed.', mode: 'agent' })).ok, true);
  assert.equal(await pageState(projectId), 'proposed');
  assert.equal((await importItem(projectId))?.state, 'proposed');

  const draft = await asImporter(conversationId, 'read_project', { relay: 'this', project: KEY });
  assert.equal(draft.status, 200, JSON.stringify(draft.payload));
  const text = JSON.stringify(draft.payload);
  assert.match(text, /"m1"/);
  assert.match(text, /"plant"/);

  const confirmed = await confirm(projectId);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.payload));
  assert.equal((await api(`/api/projects/${encodeURIComponent(projectId)}`)).payload?.project?.state, 'active');
  // Confirmed, the marker is gone: the session's relay_tool calls are a plain agent's again.
  const after = await asImporter(conversationId, 'list_projects', { relay: 'all' });
  assert.equal(after.status, 200, JSON.stringify(after.payload));
});

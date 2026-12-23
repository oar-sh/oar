import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPreviewLane } from './preview-lane.mjs';

const PREVIEW_ENV = Object.keys(process.env).filter((key) => key.startsWith('COPILOT_PREVIEWS_'));

// The lane over fakes: an in-memory database, and io and the workspace
// helpers that throw if read while the lane is made. No port is bound:
// making the lane starts nothing.
function harness(previews = {}) {
  const saved = Object.fromEntries(PREVIEW_ENV.map((key) => [key, process.env[key]]));
  for (const key of PREVIEW_ENV) delete process.env[key];
  const db = new Database(':memory:');
  applySchema(db);
  const emitted = [];
  const lines = [];
  const runtimeState = {};
  const deps = {
    config: { port: 4444, publicHostnames: ['relay.example.test'], previews },
    runtimeLogPrefix: () => '[test] ',
    db,
    stmts: {
      getConvAnyStatus: { get: () => undefined },
      getConvBySdkSessionId: { get: () => undefined },
      getLatestProcessingQueueByConversation: { get: () => undefined },
    },
    ownerSecretStore: { verifyOwnerToken: () => false },
    runtimeState,
  };
  let io = { emit: (event, payload) => emitted.push({ event, payload }) };
  let making = true;
  const guarded = {
    io: () => io,
    resolveConversationWorkspaceState: () => ({ conversationId }) => (conversationId === 'c-1' ? { currentWorkspaceRootPath: '/home/dev/project' } : null),
    currentWorkspaceRootPath: () => () => '/home/dev/workspace',
  };
  for (const [name, read] of Object.entries(guarded)) {
    Object.defineProperty(deps, name, {
      get() {
        if (making) throw new Error(`${name} read while the lane was made`);
        return read();
      },
      configurable: true,
    });
  }
  const original = console.warn;
  console.warn = (line) => lines.push(String(line));
  let lane;
  try {
    lane = createPreviewLane(deps);
  } finally {
    console.warn = original;
    making = false;
    for (const [key, value] of Object.entries(saved)) process.env[key] = value;
  }
  return { db, lane, emitted, lines, runtimeState, setIo: (next) => { io = next; } };
}

test('makes the lane off by default, with the runtime state', () => {
  const { db, lane, lines, runtimeState } = harness();
  try {
    assert.deepEqual(Object.keys(lane).sort(), ['previewHealthProbe', 'previewProxyServer', 'previewRegistry', 'previewsConfig', 'resolvePreviewWorkspaceRoot']);
    assert.equal(lane.previewsConfig.enabled, false);
    assert.equal(runtimeState.previewLane.enabled, false);
    assert.equal(runtimeState.previewLane.listening, lane.previewProxyServer.listening);
    assert.equal(runtimeState.previewLane.count, lane.previewRegistry.size);
    assert.deepEqual(runtimeState.previewLane.errors, lane.previewsConfig.errors);
    assert.deepEqual(lines, []);
  } finally {
    db.close();
  }
});

test('a config error is one warning line, with the log prefix', () => {
  const { db, lane, lines } = harness({ enabled: true, publicBaseUrl: 'not a url' });
  try {
    assert.ok(lane.previewsConfig.errors.length > 0);
    assert.equal(lines.length, lane.previewsConfig.errors.length);
    for (const line of lines) assert.match(line, /^\[test\] PREVIEW LANE disabled: /);
  } finally {
    db.close();
  }
});

test('a published preview is announced through the io of the moment', () => {
  const { db, lane, emitted, setIo } = harness({ enabled: true, port: 4455, publicBaseUrl: 'https://preview.example.test' });
  try {
    assert.deepEqual(lane.previewsConfig.errors, []);
    const later = [];
    setIo({ emit: (event, payload) => later.push({ event, payload }) });
    const created = lane.previewRegistry.create({ port: 5555, label: 'lane test' });
    assert.ok(created?.token || created?.preview?.token, 'a preview is made');
    assert.deepEqual(emitted, []);
    assert.equal(later.length, 1);
    assert.equal(later[0].event, 'previews');
    assert.equal(later[0].payload.previews.length, 1);
  } finally {
    db.close();
  }
});

test("the static previews' root is the conversation's, else the server-wide one", () => {
  const { db, lane } = harness();
  try {
    assert.equal(lane.resolvePreviewWorkspaceRoot('c-1'), '/home/dev/project');
    assert.equal(lane.resolvePreviewWorkspaceRoot('c-2'), '/home/dev/workspace');
    assert.equal(lane.resolvePreviewWorkspaceRoot(''), '/home/dev/workspace');
  } finally {
    db.close();
  }
});

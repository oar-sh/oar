// The attachment, reference-token and upload-store helpers reach the routes
// only through the runtime's deps objects, and the route tests pass fakes for
// them. This test starts the real runtime (tests/helpers/runtime-boot.mjs, a
// scratch state root with its own HOME, temp and upload folders, no agent CLI)
// and calls through the routes that use them: an upload and its content, a
// send that carries the upload, an inline image and @file: references, the
// conversation read that hydrates them (from a stored row whose upload path
// is stale, as after a data folder move), and the delete that removes the
// upload no other message references. A helper that loses its wiring in the runtime
// fails here, not in a route test.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const INLINE_DATA_URL = `data:image/png;base64,${PNG.toString('base64')}`;
// Where a stored row says the upload is after a data folder move.
const STALE_UPLOAD_PATH = '/moved/data/uploads/route-path.png';

describe('message attachments through the real runtime routes', () => {
  let handle;
  const seen = {};

  before(async () => {
    handle = await bootRuntime();
    const auth = { Authorization: `Bearer ${handle.token}` };
    const json = (body) => ({ ...auth, 'Content-Type': 'application/json', body: JSON.stringify(body) });
    const post = (route, body) => {
      const { body: payload, ...headers } = json(body);
      return fetch(`${handle.baseUrl}${route}`, { method: 'POST', headers, body: payload });
    };

    const upload = await fetch(`${handle.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/octet-stream', 'x-file-name': 'route-path.png', 'x-file-type': 'image/png' },
      body: PNG,
    });
    seen.upload = { status: upload.status, body: await upload.json() };
    const attachment = seen.upload.body?.attachment || {};

    const content = await fetch(`${handle.baseUrl}${attachment.contentUrl}`, { headers: auth });
    seen.content = { status: content.status, bytes: Buffer.from(await content.arrayBuffer()) };
    seen.badId = (await fetch(`${handle.baseUrl}/api/upload/not-a-sha/content`, { headers: auth })).status;

    // The workspace root of the scratch relay is its state root: one file
    // there by its workspace path, one by its absolute path (a drive path on
    // Windows, resolved under the workspace root elsewhere).
    fs.writeFileSync(path.join(handle.stateRoot, 'ref-workspace.png'), PNG);
    const absoluteRef = path.join(handle.stateRoot, 'ref-absolute.png');
    fs.writeFileSync(absoluteRef, Buffer.concat([PNG, Buffer.from([0])]));
    seen.absoluteRef = absoluteRef;

    // A scratch relay starts with Copilot switched off; no worker starts
    // (agent CLI spawning is disabled), so the message stays queued.
    seen.copilotOn = (await post('/api/settings/copilot', { enabled: true })).status;
    const send = await post('/api/message', {
      newConversation: true,
      model: 'gpt-5.4-mini',
      text: `route path check @file:ref-workspace.png \`@file:${absoluteRef.split(path.sep).join('/')}\``,
      attachments: [
        { sha256: attachment.sha256, name: 'route-path.png', type: 'image/png' },
        { name: 'inline.png', type: 'image/png', dataUrl: INLINE_DATA_URL },
      ],
    });
    seen.send = { status: send.status, body: await send.json() };
    const conversationId = seen.send.body?.conversationId;

    // The stored rows keep the upload's path, reference and content address
    // from when it was sent; a read takes them from its sha256, not the row.
    // Make them stale, as a data folder that moved since leaves them.
    const db = new Database(handle.databasePath);
    try {
      db.pragma('busy_timeout = 5000');
      const stale = (raw) => JSON.stringify(JSON.parse(raw).map((item) => (item?.sha256 === attachment.sha256
        ? { ...item, path: STALE_UPLOAD_PATH, reference: `@${STALE_UPLOAD_PATH}`, contentUrl: '/api/upload/stale/content' }
        : item)));
      seen.staleRows = 0;
      for (const table of ['messages', 'queue']) {
        const rows = db.prepare(`SELECT rowid AS rid, attachments FROM ${table} WHERE conversation_id = ? AND attachments LIKE ?`).all(conversationId, `%${attachment.sha256}%`);
        for (const row of rows) {
          db.prepare(`UPDATE ${table} SET attachments = ? WHERE rowid = ?`).run(stale(row.attachments), row.rid);
          seen.staleRows += 1;
        }
      }
    } finally {
      db.close();
    }

    const read = await fetch(`${handle.baseUrl}/api/conversation/${conversationId}`, { headers: auth });
    seen.read = { status: read.status, body: await read.json() };

    const removed = await fetch(`${handle.baseUrl}/api/conversation/${conversationId}`, { method: 'DELETE', headers: auth });
    seen.remove = { status: removed.status, body: await removed.text() };
    for (let i = 0; i < 50 && attachment.path && fs.existsSync(attachment.path); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    seen.uploadOnDiskAfterDelete = !!attachment.path && fs.existsSync(attachment.path);
    seen.contentAfterDelete = (await fetch(`${handle.baseUrl}${attachment.contentUrl}`, { headers: auth })).status;
  });

  after(async () => {
    if (!handle) return;
    try { await handle.shutdown(); } finally { handle.cleanup(); }
  });

  const why = () => handle?.output?.() || '';
  const userAttachments = () => {
    const messages = Array.isArray(seen.read?.body?.messages) ? seen.read.body.messages : [];
    return messages.find((message) => Array.isArray(message.attachments) && message.attachments.length)?.attachments || [];
  };

  it('stores an upload in the upload folder and serves its bytes', () => {
    assert.equal(seen.upload.status, 200, JSON.stringify(seen.upload.body));
    const { attachment } = seen.upload.body;
    assert.match(attachment.sha256, /^[a-f0-9]{64}$/);
    assert.equal(attachment.type, 'image/png');
    assert.equal(attachment.contentUrl, `/api/upload/${attachment.sha256}/content`);
    assert.equal(attachment.reference, `@${attachment.path}`);
    assert.equal(path.basename(attachment.path), attachment.sha256);
    assert.equal(seen.content.status, 200);
    assert.deepEqual(seen.content.bytes, PNG);
    assert.equal(seen.badId, 400);
  });

  it('queues a message with the upload, the inline image and a workspace @file: reference', () => {
    assert.equal(seen.copilotOn, 200, why());
    assert.equal(seen.send.status, 200, JSON.stringify(seen.send.body));
    assert.ok(seen.send.body.conversationId, JSON.stringify(seen.send.body));
  });

  it('reads the message back with every attachment hydrated', () => {
    assert.equal(seen.read.status, 200, JSON.stringify(seen.read.body).slice(0, 500));
    const attachments = userAttachments();
    const { attachment } = seen.upload.body;
    const stored = attachments.find((item) => item.sha256 === attachment.sha256);
    assert.ok(stored, JSON.stringify(attachments));
    assert.ok(seen.staleRows >= 1, 'the stored row was made stale');
    assert.equal(stored.path, attachment.path);
    assert.equal(stored.contentUrl, attachment.contentUrl);
    assert.equal(stored.reference, `@${attachment.path}`);
    const inline = attachments.find((item) => item.name === 'inline.png');
    assert.ok(inline, JSON.stringify(attachments));
    assert.equal(inline.dataUrl, INLINE_DATA_URL);
    const workspaceRef = attachments.find((item) => item.referenceToken === '@file:ref-workspace.png');
    assert.ok(workspaceRef, JSON.stringify(attachments));
    assert.equal(workspaceRef.source, 'reference');
    assert.equal(workspaceRef.type, 'image/png');
    assert.equal(workspaceRef.size, PNG.length);
    assert.equal(workspaceRef.contentUrl, '/api/files/ref-workspace.png');
  });

  it('resolves an absolute drive path in an @file: reference', { skip: process.platform !== 'win32' && 'drive paths exist on Windows only' }, () => {
    const ref = userAttachments().find((item) => item.path === seen.absoluteRef);
    assert.ok(ref, JSON.stringify(userAttachments()));
    assert.equal(ref.source, 'reference');
    assert.equal(ref.size, PNG.length + 1);
    assert.match(ref.contentUrl, /^\/api\/drives\/file\?path=/);
    assert.match(ref.referenceToken, /^@file:[A-Za-z]:\//);
  });

  it('does not attach an absolute path as a drive reference off Windows', { skip: process.platform === 'win32' && 'a drive path is resolved on Windows' }, () => {
    // Only a drive letter makes a token a drive path; this one is read as a
    // path under the workspace root, where no such file is, so it attaches nothing.
    const attachments = userAttachments();
    assert.ok(attachments.length >= 3, JSON.stringify(attachments));
    assert.equal(attachments.some((item) => item.path === seen.absoluteRef), false, JSON.stringify(attachments));
    assert.equal(attachments.some((item) => /^\/api\/drives\//.test(String(item.contentUrl || ''))), false, JSON.stringify(attachments));
    assert.deepEqual(attachments.filter((item) => item.source === 'reference').map((item) => item.referenceToken), ['@file:ref-workspace.png']);
  });

  it('removes the upload with the conversation that alone referenced it', () => {
    assert.equal(seen.remove.status, 200, seen.remove.body);
    assert.equal(seen.uploadOnDiskAfterDelete, false);
    assert.equal(seen.contentAfterDelete, 404);
  });
});

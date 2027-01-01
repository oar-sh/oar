import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// Agents' tags and groups of pipelines in the Inbox against the real
// index.html: Undo and OK post the owner's answer; an answered card goes.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
window.openConversation = async () => {};
window.renderConvList = () => {};

const item = (id, lastChangeId) => ({
  id, lastChangeId, kind: 'pipeline_org', status: 'pending', session: { id: 'conv-docs', title: 'Docs pass', startedBy: 'agent' },
  question: 'Tagged 1 pipeline', lines: ['demo-sync: +nightly'], createdAt: new Date(Date.now() - 60_000).toISOString(),
});
let selfItems = [item('pc_1', 'pc_4'), item('pc_9')];
const posts = [];
let refuse = false;
let skipped = 0;
globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  let status = 200;
  let body = {};
  if (url.pathname.endsWith('/api/inbox')) {
    body = { relays: [{ id: 'self', name: 'bench-relay', self: true, reachable: true, items: selfItems }] };
  } else if (String(opts.method) === 'POST') {
    const sent = JSON.parse(opts.body);
    posts.push([url.pathname, sent]);
    if (refuse) ({ status, body } = { status: 409, body: { error: 'this notice was answered already' } });
    else {
      selfItems = selfItems.filter((entry) => !url.pathname.endsWith(`/${entry.id}`));
      body = sent.answer === 'undo' ? { ok: true, undone: 1, skipped } : { ok: true, seen: 1 };
    }
  }
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./inbox-ui.js');
const messages = document.getElementById('messages');
const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 5; i += 1) await wait(); };
const card = (id) => messages.querySelector(`.inbox-pipeline-org[data-item-id="${id}"]`);
const press = (id, label) => [...card(id).querySelectorAll('button')].find((node) => node.textContent === label).click();

test('Undo and OK post the answer for the notice up to the card\'s newest change; the answered card goes; a refusal keeps it with its buttons', async () => {
  ui.startInbox();
  await ui.toggleInboxView();
  assert.ok(card('pc_1') && card('pc_9'));
  press('pc_1', tEn('common.action.undo'));
  await settle();
  press('pc_9', tEn('inbox.pipelineOrg.ok'));
  await settle();
  assert.deepEqual(posts, [
    ['/api/pipeline-organizer/agent-changes/pc_1', { answer: 'undo', lastChangeId: 'pc_4' }],
    ['/api/pipeline-organizer/agent-changes/pc_9', { answer: 'ok' }],
  ]);
  assert.deepEqual([card('pc_1'), card('pc_9')], [null, null]);
  selfItems = [item('pc_5')];
  await ui.toggleInboxView();
  await ui.toggleInboxView();
  await settle();
  refuse = true;
  press('pc_5', tEn('inbox.pipelineOrg.ok'));
  await settle();
  assert.ok(card('pc_5'));
  assert.ok([...card('pc_5').querySelectorAll('button')].every((node) => !node.disabled));
});

test('Undo that skipped changes says how many were left as they are; none skipped, or OK, says nothing', async () => {
  refuse = false;
  const toast = document.getElementById('relay-toast');
  const undoWith = async (id, count) => {
    skipped = count;
    toast.textContent = '';
    selfItems = [item(id)];
    await ui.toggleInboxView();
    await ui.toggleInboxView();
    await settle();
    press(id, tEn('common.action.undo'));
    await settle();
    return toast.textContent;
  };
  assert.equal(await undoWith('pc_20', 2), tEn('inbox.pipelineOrg.leftAsIs', { count: 2 }));
  assert.equal(await undoWith('pc_21', 1), tEn('inbox.pipelineOrg.leftAsIs', { count: 1 }));
  assert.equal(await undoWith('pc_22', 0), '');
  skipped = 3;
  toast.textContent = '';
  selfItems = [item('pc_23')];
  await ui.toggleInboxView();
  await ui.toggleInboxView();
  await settle();
  press('pc_23', tEn('inbox.pipelineOrg.ok'));
  await settle();
  assert.equal(toast.textContent, '');
});

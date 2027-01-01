import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// The relay's switch-off card (an agent's save turned a pipeline's "Agents
// may run" off): its Show diff opens that revision on the pipeline's page and
// answers nothing; Turn on again answers the card.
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

const ITEM = {
  id: 'ask_off001', kind: 'ask', system: 'pipeline_access', session: { id: '', title: null, startedBy: 'owner' },
  question: 'An agent\'s change to pipeline demo (rev 3) turned Agents may run off',
  options: ['Turn on again', 'Show diff'], status: 'pending', createdAt: new Date().toISOString(),
  pipeline: { id: 'ppl_1', key: 'demo', rev: 3, baseRev: 1 },
};
const requests = [];
globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  requests.push({ method: String(opts.method || 'GET').toUpperCase(), path: url.pathname, body: opts.body ? JSON.parse(opts.body) : null });
  const body = url.pathname.endsWith('/api/inbox')
    ? { relays: [{ id: 'self', name: 'bench-relay', self: true, reachable: true, items: [ITEM] }], pairedAnswers: false }
    : { ok: true, question: { ...ITEM, status: 'answered' } };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
window.openConversation = async () => {};
window.renderConvList = () => {};
const opened = [];
window.togglePipelinesView = async (options) => { opened.push(options); return null; };

const ui = await import('./inbox-ui.js');
const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };

test('Show diff on a switch-off card opens the pipeline at that revision, compared with the card\'s base, and sends nothing', async () => {
  ui.startInbox();
  await ui.toggleInboxView();
  await settle();
  const diff = document.querySelector('[data-item-id="ask_off001"] [data-inbox-action="pipeline-diff"]');
  assert.ok(diff, 'the Show diff button is drawn');
  requests.length = 0;
  diff.click();
  await settle();
  assert.deepEqual(opened, [{ focus: 'ppl_1', rev: 3, baseRev: 1, script: '', scriptRev: null }]);
  assert.equal(requests.filter((entry) => entry.method === 'POST').length, 0, 'the card is not answered');
});

test('Turn on again answers the card with that choice', async () => {
  opened.length = 0;
  assert.ok(ui.isInboxViewActive(), 'the Inbox is still open');
  const turnOn = document.querySelector('[data-item-id="ask_off001"] [data-inbox-action="choice"][data-choice="Turn on again"]');
  assert.ok(turnOn, 'the Turn on again button is drawn');
  requests.length = 0;
  turnOn.click();
  await settle();
  const posts = requests.filter((entry) => entry.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/api/relay-question/ask_off001/answer');
  assert.equal(posts[0].body.choice, 'Turn on again');
  assert.deepEqual(opened, []);
});

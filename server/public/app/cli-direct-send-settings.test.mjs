import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// Settings → Security → Direct prompts from host scripts renders into markup
// that lives in index.html, so this runs against the real file.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

// The relay double: the switch, and whether its next save fails.
const relay = { enabled: false, failNext: false };
const requests = [];
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ method, path: url.pathname, body });
  if (url.pathname !== '/api/settings/cli-direct-send') return reply(200, {});
  if (method === 'GET') return reply(200, { ok: true, enabled: relay.enabled, default: false });
  if (method === 'POST') {
    if (relay.failNext) {
      relay.failNext = false;
      return reply(500, { ok: false, error: 'The setting could not be saved on this relay; see its server log.' });
    }
    relay.enabled = body.enabled === true;
    return reply(200, { ok: true, enabled: relay.enabled, default: false });
  }
  return reply(405, {});
};

const settings = await import('./cli-direct-send-settings.js');
const el = (id) => document.getElementById(id);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('the section sits in the Security panel, after the pipeline folder, with its title, switch and text', () => {
  const panel = el('settings-panel-security');
  assert.ok(panel.contains(el('cli-direct-send-section')));
  assert.ok(el('pipeline-folder-section').compareDocumentPosition(el('cli-direct-send-section')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(el('cli-direct-send-title').textContent, tEn('shell.settings.security.directPromptsHostScripts'));
  const toggle = el('cli-direct-send-toggle');
  assert.equal(toggle.type, 'checkbox');
  assert.equal(toggle.checked, false, 'off in the markup');
  const help = el('cli-direct-send-help').textContent;
  for (const part of [/oar agent-token/, /POST \/api\/message/, /loop guard, the hop and rate limits, the ask-mode card and the model check/, /An agent with a shell on this machine can print a CLI token too\./, /Off by default\./]) {
    assert.match(help, part);
  }
  // No warning banner and no confirm dialog in the section.
  assert.equal(el('cli-direct-send-section').querySelectorAll('dialog, [role="alert"], .warning, .banner').length, 0);
});

test('the person switches it on and off; the box follows the relay', async () => {
  settings.resetCliDirectSendSettingsForTest();
  await settings.refreshCliDirectSendSection();
  const toggle = el('cli-direct-send-toggle');
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, false);
  const confirms = [];
  window.confirm = (text) => { confirms.push(text); return true; };
  toggle.checked = true;
  toggle.dispatchEvent(new Event('change'));
  // While it saves, the box shows what was asked for and takes no second click.
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, true);
  await flush();
  await flush();
  assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/settings/cli-direct-send', body: { enabled: true } });
  assert.equal(relay.enabled, true);
  assert.equal(toggle.checked, true);
  assert.equal(await settings.setCliDirectSend(false), false);
  assert.equal(toggle.checked, false);
  assert.deepEqual(confirms, [], 'no confirm dialog');
});

test('a failed save puts the box back and says why', async () => {
  settings.resetCliDirectSendSettingsForTest();
  relay.enabled = false;
  await settings.refreshCliDirectSendSection();
  relay.failNext = true;
  assert.equal(await settings.setCliDirectSend(true), null);
  assert.equal(el('cli-direct-send-toggle').checked, false);
  assert.equal(relay.enabled, false);
  const status = el('cli-direct-send-status');
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /could not be saved/);
});

test('before it loaded, the box is disabled and no save is sent', async () => {
  settings.resetCliDirectSendSettingsForTest();
  settings.renderCliDirectSend();
  assert.equal(el('cli-direct-send-toggle').disabled, true);
  const before = requests.length;
  assert.equal(await settings.setCliDirectSend(true), null);
  assert.equal(requests.length, before);
});

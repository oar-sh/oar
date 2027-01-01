import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { createServerI18n, errorCodeKey as serverErrorCodeKey, readBundles } from '../i18n.mjs';
import { englishCatalog } from '../public/app/i18n-test-helper.mjs';
import { CLI_ROW_NOTE_CODES } from './cli-install-service.mjs';
import { CLI_SPAWN_DISABLED_CODE, CLI_SPAWN_DISABLED_ERROR } from './cli-process-runner.mjs';
import { OPENAI_CODEX_NOT_INSTALLED_CODE, resolveCodexBinary } from '../openai-codex/codex-binary.mjs';
import { loadAreas, writeBundles } from '../../scripts/i18n-tools.mjs';

// The codes a person reads a relay text by: each maps (as the UI and the bots
// map it) to an errors.* key whose English is the text the relay sends.
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
const core = await import('../public/app/i18n-core.mjs');
const { errorCodeKey, errorText } = await import('../public/app/api-client.js');

const PENDING = 'pending I18N-API-CODES';
const SEND = 'Composer send; Telegram "Not sent to …"';
const SEND_SHOWN = 'api-client.js sendMessage onRefused';
const CLI_ROW = 'Settings › Providers › CLI row';
const CLI_NOTE = 'CLI row note (server/public/app/cli-install-ui.js)';
const PAIRING = 'Browser extension pairing';

// Every code the relay registers under errors.*: the field it travels in, the
// screen a person reads it on and what shows it there. A new code adds a row
// here; its English goes in at the write site as tServer('en', key, English).
const CODES = Object.freeze([
  { code: 'CLI_SPAWNS_DISABLED', field: 'blockedReasonCode', screen: CLI_ROW, display: CLI_NOTE },
  { code: 'COPILOT_CLI_INSTALL_THEN_LOGIN', field: 'hintCode', screen: CLI_ROW, display: CLI_NOTE },
  { code: 'COPILOT_CLI_LOGIN_IN_TERMINAL', field: 'hintCode', screen: CLI_ROW, display: CLI_NOTE },
  { code: 'OPENAI_CODEX_NOT_INSTALLED', field: 'reasonCode', screen: 'Settings › Providers › OpenAI API, Codex status', display: 'openai-codex-settings-ui.js status line (openai-codex-picker.mjs)' },
  { code: 'BROWSER_LINK_UNAVAILABLE', field: 'code', screen: 'Settings › Browser link', display: 'server/public/app/browser-link-settings.js' },
  { code: 'BROWSER_LINK_CODE_INVALID', field: 'code', screen: PAIRING, display: PENDING },
  { code: 'BROWSER_LINK_NOT_LOCAL', field: 'code', screen: PAIRING, display: PENDING },
  { code: 'BROWSER_LINK_ORIGIN', field: 'code', screen: PAIRING, display: PENDING },
  { code: 'AUTO_MODEL_REQUIRES_NEW_CONVERSATION', field: 'code', screen: SEND, display: SEND_SHOWN },
  { code: 'CLAUDE_API_REQUIRES_NEW_CONVERSATION', field: 'code', screen: SEND, display: SEND_SHOWN },
  { code: 'CLAUDE_CLOUD_REQUIRES_NEW_CONVERSATION', field: 'code', screen: SEND, display: SEND_SHOWN },
  { code: 'CURSOR_MODEL_REQUIRES_NEW_CONVERSATION', field: 'code', screen: SEND, display: SEND_SHOWN },
  { code: 'DEEPSEEK_MODEL_REQUIRES_NEW_CONVERSATION', field: 'code', screen: SEND, display: SEND_SHOWN },
  { code: 'OPENAI_SESSION_MODEL_LOCKED', field: 'code', screen: SEND, display: SEND_SHOWN },
  { code: 'IMAGE_TARGET_REQUIRES_IMAGE_MODEL', field: 'code', screen: SEND, display: PENDING },
  { code: 'CONVERSATION_MODEL_REQUIRED', field: 'code', screen: SEND, display: SEND_SHOWN },
  { code: 'CLAUDE_BILLING_UNAVAILABLE', field: 'code', screen: 'Usage-limit banner › Switch to the API key; Composer billing switch', display: 'usage-limit-ui.js runPauseAction; claude-billing-toggle-ui.js switchClaudeBilling' },
  { code: 'CODEX_BILLING_UNAVAILABLE', field: 'code', screen: 'Settings › Providers › Codex billing switch', display: 'codex-billing-toggle-ui.js switch' },
  // IMAGE_PROVIDER_DISABLED: no send answers it, so the composer never reads it. A Qwen Image chat
  // switched off gets it as the image turn's terminal error or the worker's launch note: turn text,
  // which agents read too, so it stays as the relay wrote it.
  { code: 'IMAGE_PROVIDER_DISABLED', field: 'code', screen: 'Settings › Providers › Qwen Image', display: PENDING },
  { code: 'qwen-not-ready', field: 'code', screen: 'Settings › Providers › Qwen Image', display: 'qwen-image-settings-ui.js save' },
  { code: 'claude_cloud_repo_invalid', field: 'code', screen: 'New Chat › Claude Cloud', display: 'claude-cloud-ui.mjs cloudBootstrapErrorModel (journal-view.js)' },
  { code: 'claude_cloud_login_missing', field: 'code', screen: 'Settings › Providers › Claude Cloud', display: 'claude-cloud-settings-ui.js inline error' },
  { code: 'codex-plan.browser_not_local', field: 'code', screen: 'Settings › Providers › Codex sign-in', display: 'openai-codex-settings-ui.js planStep' },
  { code: 'refresh-in-progress', field: 'code', screen: 'Conversation history refresh', display: PENDING },
  { code: 'shutting-down', field: 'code', screen: 'Conversation history refresh', display: PENDING },
  { code: 'draft-version-conflict', field: 'code', screen: 'Composer draft save', display: PENDING },
  { code: 'worker-not-connected', field: 'code', screen: 'Task output', display: PENDING },
  { code: 'task-not-found', field: 'code', screen: 'Task output', display: PENDING },
  // SELF: the add form answers it with its own text (remote-relays-settings.js), and a pair-back
  // refusal reaches this relay as pairBackError text without its code, so no screen reads it by code.
  { code: 'SELF', field: 'code', screen: 'Settings › Relays › pairing', display: PENDING },
  { code: 'unknown-id', field: 'code', screen: 'Settings › Relays › Renew key', display: 'remote-relays-settings.js renew row note' },
]);

test('the code table: every row\'s key is in the catalog, and every errors.* key has its row', () => {
  const catalog = englishCatalog();
  const keys = new Set();
  for (const row of CODES) {
    assert.ok(['code', 'reasonCode', 'hintCode', 'blockedReasonCode'].includes(row.field), row.code);
    assert.ok(row.screen && row.display, row.code);
    const key = errorCodeKey(row.code);
    assert.ok(key && Object.hasOwn(catalog, key), `${row.code} → ${key}`);
    assert.equal(serverErrorCodeKey(row.code), key, `the relay maps ${row.code} as the UI does`);
    keys.add(key);
  }
  assert.equal(keys.size, CODES.length, 'one row per key');
  const registered = Object.keys(catalog).filter((key) => key.startsWith('errors.'));
  assert.deepEqual(registered.filter((key) => !keys.has(key)), [], 'a registered key without a row');
});

test('every code a CLI row sends as hintCode or blockedReasonCode has its row and key', () => {
  const rows = new Map(CODES.map((row) => [row.code, row]));
  assert.ok(CLI_ROW_NOTE_CODES.length >= 3);
  for (const code of CLI_ROW_NOTE_CODES) assert.ok(['hintCode', 'blockedReasonCode'].includes(rows.get(code)?.field), code);
  assert.equal(englishCatalog()[errorCodeKey(CLI_SPAWN_DISABLED_CODE)], CLI_SPAWN_DISABLED_ERROR);
});

test('the Codex not-installed refusal carries its status code, and the key holds its English', () => {
  const refused = resolveCodexBinary({ storeDir: null });
  assert.equal(refused.reasonCode, OPENAI_CODEX_NOT_INSTALLED_CODE);
  assert.equal(englishCatalog()[errorCodeKey(refused.reasonCode)], refused.message);
});

test('a translation of an errors.* key reaches the bundle, and from it the screen and the relay', async () => {
  // A throwaway root: the real errors area with one fixture de translation.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-errors-bundle-'));
  try {
    const area = (await loadAreas()).find((entry) => entry.key === 'errors');
    assert.ok(area, 'the errors area');
    const dir = path.join(root, 'server', 'i18n', 'errors');
    fs.mkdirSync(dir, { recursive: true });
    const english = CLI_SPAWN_DISABLED_ERROR;
    fs.writeFileSync(path.join(dir, 'en.json'), JSON.stringify({ 'errors.cliSpawnsDisabled': english }));
    fs.writeFileSync(path.join(dir, 'de.json'), JSON.stringify({ 'errors.cliSpawnsDisabled': 'fixture-de' }));
    await writeBundles(root, [area]);
    const distDir = path.join(root, 'server', 'public', 'app', 'i18n', 'dist');
    const de = JSON.parse(fs.readFileSync(path.join(distDir, 'de.json'), 'utf8'));
    assert.equal(de['errors.cliSpawnsDisabled'], 'fixture-de');
    // The client's errorText and the relay's tError read the same bundle.
    core.setActiveLocale('de', de);
    try {
      assert.equal(errorText({ code: CLI_SPAWN_DISABLED_CODE, message: english }), 'fixture-de');
    } finally {
      core.setActiveLocale('en');
    }
    const relay = createServerI18n(await readBundles(distDir));
    assert.equal(relay.tError('de', { code: CLI_SPAWN_DISABLED_CODE, message: english }), 'fixture-de');
    assert.equal(relay.tError('fr', { code: CLI_SPAWN_DISABLED_CODE, message: english }), english, 'no translation: English');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

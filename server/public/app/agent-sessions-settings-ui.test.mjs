import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

// Settings → Relays → Agent sessions renders into markup that lives in
// index.html, so this runs against the real file: a renamed or dropped id
// fails here instead of in the browser. JSDOM does not run the page's scripts
// or inline handlers, so the handlers bootstrap.js exposes are called directly.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const LIMITS = { minWaitSeconds: 120, maxWaitSeconds: 3600, stepSeconds: 60 };
const DEFAULTS = Object.freeze({ enabled: false, maxWaitSeconds: 600, limits: LIMITS, maxActiveSessions: 4 });

// ─── A scripted relay ────────────────────────────────────────────────────────
// GET answers `getResponder`, POST answers `postResponder`; each returns
// [status, body], or throws for a connection that fails.
const requests = [];
let relayState = { ...DEFAULTS };
let getResponder = () => [200, relayState];
let postResponder = (body) => {
  relayState = { ...relayState, ...body };
  return [200, { ok: true, ...relayState }];
};
globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ method, path: url.pathname, body });
  const [status, payload] = method === 'POST' ? await postResponder(body) : await getResponder();
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      // An older relay's 404 page is not JSON.
      if (payload === undefined) throw new SyntaxError('Unexpected token <');
      return payload;
    },
  };
};

const ui = await import('./agent-sessions-settings-ui.js');

const el = (id) => document.getElementById(id);
const section = () => el('agent-sessions-section');
const toggle = () => el('agent-sessions-enabled-toggle');
const slider = () => el('agent-sessions-max-wait-slider');
const sliderLabel = () => el('agent-sessions-max-wait-value');
const status = () => el('agent-sessions-status');

async function freshSection(state = {}) {
  ui.resetAgentSessionsSettingsForTests();
  relayState = { ...DEFAULTS, ...state };
  getResponder = () => [200, relayState];
  postResponder = (body) => {
    relayState = { ...relayState, ...body };
    return [200, { ok: true, ...relayState }];
  };
  requests.length = 0;
  slider().blur();
  await ui.refreshAgentSessionsSection();
  requests.length = 0;
}

test('the markup ships hidden, switched off, at the default wait', () => {
  assert.equal(section().hasAttribute('hidden'), true);
  assert.equal(section().closest('[data-settings-panel]').dataset.settingsPanel, 'relays');
  assert.equal(toggle().checked, false);
  assert.equal(toggle().disabled, true);
  assert.equal(slider().type, 'range');
  assert.deepEqual([slider().min, slider().max, slider().step, slider().value], ['120', '3600', '60', '600']);
  assert.equal(slider().disabled, true);
  assert.equal(sliderLabel().textContent, '10 min');
  assert.equal(status().hasAttribute('hidden'), true);
  // The inline handlers name what bootstrap.js puts on window.
  assert.equal(toggle().getAttribute('onchange'), 'toggleAgentSessions(this.checked)');
  assert.equal(slider().getAttribute('oninput'), 'previewAgentSessionsMaxWait(this.value)');
  assert.equal(slider().getAttribute('onchange'), 'saveAgentSessionsMaxWait(this.value)');
});

test('the text says whose accounts are used and that the first session asks', () => {
  assert.equal(section().querySelector('label:not([for])').textContent.trim(), tEn('shell.settings.relays.agentSessions'));
  assert.equal(
    document.querySelector('label[for="agent-sessions-enabled-toggle"]').textContent.trim(),
    'Agents may start and use sessions on this relay',
  );
  assert.match(document.querySelector('label[for="agent-sessions-max-wait-slider"]').textContent, new RegExp('^' + escapeRe(tEn('shell.settings.relays.longestWaitPerTool'))));
  const help = el('agent-sessions-cap').parentElement.textContent;
  assert.match(help, /use this relay's accounts/);
  assert.match(help, /first one in a conversation asks for your approval/);
});

test('a relay without the route keeps the section hidden', async () => {
  ui.resetAgentSessionsSettingsForTests();
  getResponder = () => [404, undefined];
  requests.length = 0;
  const state = await ui.refreshAgentSessionsSection();
  assert.equal(state, null);
  assert.deepEqual(requests, [{ method: 'GET', path: '/api/settings/agent-sessions', body: null }]);
  assert.equal(section().hidden, true);
  assert.equal(status().hidden, true);

  // A JSON 404 reads the same.
  getResponder = () => [404, { error: 'Not found' }];
  await ui.refreshAgentSessionsSection();
  assert.equal(section().hidden, true);

  // The relay was updated: the next open shows the section.
  getResponder = () => [200, relayState];
  await ui.refreshAgentSessionsSection();
  assert.equal(section().hidden, false);
});

test('a relay that had the section and lost it hides it again', async () => {
  await freshSection({ enabled: true });
  assert.equal(section().hidden, false);
  getResponder = () => [404, undefined];
  await ui.refreshAgentSessionsSection();
  assert.equal(section().hidden, true);
  assert.equal(ui.getAgentSessionsSettings(), null);
});

test('a read that fails is not an older relay', async () => {
  // Never loaded: the section shows, switched off, with the reason.
  ui.resetAgentSessionsSettingsForTests();
  getResponder = () => [500, { error: 'boom' }];
  await ui.refreshAgentSessionsSection();
  assert.equal(section().hidden, false);
  assert.equal(toggle().disabled, true);
  assert.equal(slider().disabled, true);
  assert.equal(status().hidden, false);
  assert.equal(status().dataset.state, 'error');
  assert.match(status().textContent, /Could not load/);

  // Loaded before: one failed refresh changes nothing.
  await freshSection({ enabled: true, maxWaitSeconds: 900 });
  getResponder = () => { throw new Error('connection reset'); };
  const errors = test.mock.method(console, 'error', () => {});
  try {
    await ui.refreshAgentSessionsSection();
  } finally {
    errors.mock.restore();
  }
  assert.equal(section().hidden, false);
  assert.equal(toggle().checked, true);
  assert.equal(slider().value, '900');
  assert.equal(status().hidden, true);
});

test('the loaded settings fill the switch and the slider', async () => {
  await freshSection({ enabled: true, maxWaitSeconds: 1800 });
  assert.equal(section().hidden, false);
  assert.equal(toggle().checked, true);
  assert.equal(toggle().disabled, false);
  assert.equal(slider().disabled, false);
  assert.equal(slider().value, '1800');
  assert.equal(sliderLabel().textContent, '30 min');
  assert.equal(slider().getAttribute('aria-valuetext'), '30 min');
  assert.equal(el('agent-sessions-cap').hidden, false);
  assert.equal(el('agent-sessions-cap').textContent, tEn('claude.sessions.cap', { count: 4 }));
  assert.equal(status().hidden, true);
});

test('range and step come from the relay', async () => {
  await freshSection({ enabled: true, maxWaitSeconds: 300, limits: { minWaitSeconds: 60, maxWaitSeconds: 900, stepSeconds: 30 } });
  assert.deepEqual([slider().min, slider().max, slider().step, slider().value], ['60', '900', '30', '300']);
  assert.equal(sliderLabel().textContent, '5 min');
});

test('the slider stays usable while the switch is off (the wait also governs paired relays), and shows the stored wait', async () => {
  await freshSection({ enabled: false, maxWaitSeconds: 1200 });
  assert.equal(toggle().checked, false);
  assert.equal(toggle().disabled, false);
  assert.equal(slider().disabled, false);
  assert.equal(slider().value, '1200');
  assert.equal(sliderLabel().textContent, '20 min');
});

test('switching on saves, enables the slider and reports it in the status line', async () => {
  await freshSection({ enabled: false });
  let during = null;
  const answer = postResponder;
  postResponder = (body) => {
    // In flight: the switch stays where it was put, nothing can be changed.
    during = { checked: toggle().checked, toggleDisabled: toggle().disabled, sliderDisabled: slider().disabled, status: status().textContent };
    return answer(body);
  };
  await ui.toggleAgentSessions(true);
  assert.deepEqual(requests, [{ method: 'POST', path: '/api/settings/agent-sessions', body: { enabled: true } }]);
  assert.deepEqual(during, { checked: true, toggleDisabled: true, sliderDisabled: true, status: tEn('claude.sessions.saving') });
  assert.equal(toggle().checked, true);
  assert.equal(toggle().disabled, false);
  assert.equal(slider().disabled, false);
  assert.equal(status().hidden, false);
  assert.equal(status().dataset.state, 'active');
  assert.equal(status().textContent, tEn('claude.sessions.enabled'));

  await ui.toggleAgentSessions(false);
  assert.equal(toggle().checked, false);
  assert.equal(slider().disabled, false);
  assert.equal(status().textContent, tEn('claude.sessions.disabled'));
});

test('a refused switch goes back and the status line says why', async () => {
  await freshSection({ enabled: false });
  postResponder = () => [400, { error: 'Agent sessions need an enabled provider.' }];
  toggle().checked = true;
  await ui.toggleAgentSessions(true);
  assert.equal(toggle().checked, false);
  assert.equal(toggle().disabled, false);
  assert.equal(slider().disabled, false);
  assert.equal(status().dataset.state, 'error');
  assert.equal(status().textContent, 'Agent sessions need an enabled provider.');
});

test('dragging previews the minutes; releasing saves the seconds', async () => {
  await freshSection({ enabled: true, maxWaitSeconds: 600 });
  slider().value = '1500';
  ui.previewAgentSessionsMaxWait(slider().value);
  assert.equal(sliderLabel().textContent, '25 min');
  assert.equal(slider().getAttribute('aria-valuetext'), '25 min');
  assert.deepEqual(requests, [], 'a preview saves nothing');

  let during = null;
  const answer = postResponder;
  postResponder = (body) => {
    during = { value: slider().value, label: sliderLabel().textContent, disabled: slider().disabled };
    return answer(body);
  };
  await ui.saveAgentSessionsMaxWait(slider().value);
  assert.deepEqual(requests, [{ method: 'POST', path: '/api/settings/agent-sessions', body: { maxWaitSeconds: 1500 } }]);
  // The thumb stays where it was dropped while the save runs.
  assert.deepEqual(during, { value: '1500', label: '25 min', disabled: true });
  assert.equal(slider().value, '1500');
  assert.equal(slider().disabled, false);
  assert.equal(sliderLabel().textContent, '25 min');
  assert.equal(status().dataset.state, 'active');
  assert.equal(status().textContent, tEn('claude.wait.saved', { wait: tEn('claude.wait.minutes', { minutes: 25 }) }));

  // Released where it started: nothing to save.
  requests.length = 0;
  await ui.saveAgentSessionsMaxWait('1500');
  assert.deepEqual(requests, []);
});

test('what is sent is inside the limits; what the relay answers is what shows', async () => {
  await freshSection({ enabled: true, maxWaitSeconds: 600 });
  await ui.saveAgentSessionsMaxWait('99999');
  assert.deepEqual(requests[0].body, { maxWaitSeconds: 3600 });
  assert.equal(sliderLabel().textContent, '60 min');

  // The relay clamps lower than asked.
  postResponder = () => {
    relayState = { ...relayState, maxWaitSeconds: 900 };
    return [200, { ok: true, ...relayState }];
  };
  await ui.saveAgentSessionsMaxWait('1800');
  assert.equal(slider().value, '900');
  assert.equal(sliderLabel().textContent, '15 min');
  assert.equal(status().textContent, tEn('claude.wait.saved', { wait: tEn('claude.wait.minutes', { minutes: 15 }) }));
});

test('a refused wait puts the slider back and the status line says why', async () => {
  await freshSection({ enabled: true, maxWaitSeconds: 600 });
  postResponder = () => [400, { error: 'maxWaitSeconds must be between 120 and 3600' }];
  slider().value = '2400';
  ui.previewAgentSessionsMaxWait('2400');
  await ui.saveAgentSessionsMaxWait('2400');
  assert.equal(slider().value, '600');
  assert.equal(sliderLabel().textContent, '10 min');
  assert.equal(slider().disabled, false);
  assert.equal(status().dataset.state, 'error');
  assert.equal(status().textContent, 'maxWaitSeconds must be between 120 and 3600');

  // No answer at all: a plain sentence.
  postResponder = () => [500, undefined];
  await ui.saveAgentSessionsMaxWait('2400');
  assert.equal(slider().value, '600');
  assert.equal(status().dataset.state, 'error');
  assert.match(status().textContent, /Request failed \(500\)/);
});

test('the socket event updates the section, without moving a slider in use', async () => {
  await freshSection({ enabled: true, maxWaitSeconds: 600 });
  ui.applyAgentSessionsSettingsState({ ...DEFAULTS, enabled: true, maxWaitSeconds: 1200 });
  assert.equal(slider().value, '1200');
  assert.equal(sliderLabel().textContent, '20 min');
  assert.deepEqual(requests, [], 'an event needs no read');

  // The user holds the slider: the value from elsewhere waits for the blur.
  slider().focus();
  slider().value = '2400';
  ui.previewAgentSessionsMaxWait('2400');
  ui.applyAgentSessionsSettingsState({ ...DEFAULTS, enabled: true, maxWaitSeconds: 300 });
  assert.equal(slider().value, '2400');
  assert.equal(sliderLabel().textContent, '40 min');
  slider().blur();
  assert.equal(slider().value, '300');
  assert.equal(sliderLabel().textContent, '5 min');

  // Switched off on another device.
  ui.applyAgentSessionsSettingsState({ ...DEFAULTS, enabled: false, maxWaitSeconds: 300 });
  assert.equal(toggle().checked, false);
  assert.equal(slider().disabled, false);

  // An event also brings the section up on a page that had hidden it.
  ui.resetAgentSessionsSettingsForTests();
  getResponder = () => [404, undefined];
  await ui.refreshAgentSessionsSection();
  assert.equal(section().hidden, true);
  ui.applyAgentSessionsSettingsState({ ...DEFAULTS, enabled: true });
  assert.equal(section().hidden, false);
  assert.equal(toggle().checked, true);
});

test('reopening the modal clears the last status line', async () => {
  await freshSection({ enabled: false });
  await ui.toggleAgentSessions(true);
  assert.equal(status().hidden, false);
  await ui.refreshAgentSessionsSection();
  assert.equal(status().hidden, true);
  assert.equal(status().textContent, '');
});

// bootstrap.js, settings-modal.js and socket-handlers.js cannot be loaded here
// as a whole, so the three places that wire this section into the app are
// checked in their source.
test('the app wires the section: window handlers, the modal refresh, the socket event', async () => {
  const source = async (name) => readFile(fileURLToPath(new URL(name, import.meta.url)), 'utf8');
  const bootstrap = await source('./bootstrap.js');
  for (const handler of ['toggleAgentSessions', 'previewAgentSessionsMaxWait', 'saveAgentSessionsMaxWait']) {
    assert.equal(typeof ui[handler], 'function');
    assert.ok(bootstrap.includes(`window.${handler} = ${handler};`), `${handler} is exposed on window`);
  }
  assert.match(await source('./settings-modal.js'), /void refreshAgentSessionsSection\(\);/);
  const sockets = await source('./socket-handlers.js');
  assert.match(sockets, /socket\.on\(AGENT_SESSIONS_SOCKET_EVENT, /);
  assert.match(sockets, /applyAgentSessionsSettingsState\(payload\)/);
});

// ─── The loop guard ──────────────────────────────────────────────────────────

const loopInput = () => el('agent-sessions-loop-guard-input');
const loopLabel = () => el('agent-sessions-loop-guard-value');
const offList = () => el('agent-sessions-loop-guard-off');

test('the loop guard number shows the stored limit, saves a change, and says "Never ask" at 0', async () => {
  await freshSection({ agentPromptsBeforeAsking: 30, loopGuard: { off: [] }, limits: { ...LIMITS, minAgentPrompts: 10, maxAgentPrompts: 500, agentPromptsStep: 10 } });
  assert.equal(loopInput().type, 'number');
  assert.equal(loopInput().value, '30');
  assert.equal(loopInput().min, '0');
  assert.equal(loopInput().step, '10');
  assert.equal(loopInput().disabled, false);
  assert.equal(loopLabel().textContent, tEn('claude.loopGuard.askAfter', { count: 30 }));
  assert.equal(offList().hidden, true);

  loopInput().value = '0';
  loopInput().dispatchEvent(new window.Event('change'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(requests, [{ method: 'POST', path: '/api/settings/agent-sessions', body: { agentPromptsBeforeAsking: 0 } }]);
  assert.equal(loopLabel().textContent, tEn('claude.loopGuard.never'));
  assert.equal(status().textContent, tEn('claude.loopGuard.savedNever'));

  // Off the step: what is sent is a value the relay takes.
  requests.length = 0;
  await ui.saveAgentSessionsAgentPrompts('47');
  assert.deepEqual(requests.map((request) => request.body), [{ agentPromptsBeforeAsking: 50 }]);
  assert.equal(loopInput().value, '50');
});

test('the off-list renders escaped titles with Revoke, and Revoke asks the relay to drop that session', async () => {
  const off = [{ conversationId: 'c-lead', title: '<b>Lead</b>', since: '2026-11-14T10:00:00.000Z' }];
  await freshSection({ agentPromptsBeforeAsking: 30, loopGuard: { off } });
  postResponder = (body) => {
    relayState = { ...relayState, loopGuard: { off: relayState.loopGuard.off.filter((entry) => !body.loopGuardOff.revoke.includes(entry.conversationId)) } };
    return [200, { ok: true, ...relayState }];
  };
  assert.equal(offList().hidden, false);
  assert.equal(offList().querySelector('strong').textContent, '<b>Lead</b>', 'the title is text, not markup');
  offList().querySelector('[data-loop-guard-revoke]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(requests, [{ method: 'POST', path: '/api/settings/agent-sessions', body: { loopGuardOff: { revoke: ['c-lead'] } } }]);
  assert.equal(offList().hidden, true);
  assert.equal(status().textContent, tEn('claude.loopGuard.revoked'));

  // A socket event lists a new one.
  ui.applyAgentSessionsSettingsState({ ...relayState, loopGuard: { off: [{ conversationId: 'c-2', title: 'Second' }] } });
  assert.equal(offList().hidden, false);
  assert.match(offList().textContent, /Loop guard off for: Second/);
});

test('the api-client sends only the whitelisted fields', async () => {
  const { updateAgentSessionsSettings } = await import('./api-client.js');
  requests.length = 0;
  postResponder = () => [200, { ok: true, ...relayState }];
  await updateAgentSessionsSettings({ agentPromptsBeforeAsking: 20, loopGuardOff: { revoke: ['c-1', '', 3] }, extra: 'dropped' });
  await updateAgentSessionsSettings({ agentPromptsBeforeAsking: '20', loopGuardOff: { revoke: 'c-1' } });
  // Agent rights: a level, a revoke, junk dropped, nothing empty sent.
  await updateAgentSessionsSettings({ rights: { levels: { groups: 'always' } } });
  await updateAgentSessionsSettings({ rights: { revoke: [{ conversationId: 'c-1', right: 'groups', extra: 1 }] } });
  await updateAgentSessionsSettings({
    enabled: true,
    rights: {
      levels: { groups: 'sometimes', later: 'ask', other: 1 },
      revoke: [{ conversationId: '', right: 'groups' }, { conversationId: 'c-2', right: '' }, { conversationId: 'c-3' }, null, 'c-4', { conversationId: 'c-5', right: 'groups' }],
      extra: 'dropped',
    },
  });
  await updateAgentSessionsSettings({ maxWaitSeconds: 600, rights: { levels: { groups: 'never' }, revoke: [{ conversationId: ' ', right: 'groups' }] } });
  await updateAgentSessionsSettings({ rights: { levels: ['always'], revoke: 'c-1' } });
  await updateAgentSessionsSettings({ rights: {} });
  await updateAgentSessionsSettings({ rights: 'groups' });
  assert.deepEqual(requests.map((request) => request.body), [
    { agentPromptsBeforeAsking: 20, loopGuardOff: { revoke: ['c-1'] } },
    {},
    { rights: { levels: { groups: 'always' } } },
    { rights: { revoke: [{ conversationId: 'c-1', right: 'groups' }] } },
    { enabled: true, rights: { levels: { later: 'ask' }, revoke: [{ conversationId: 'c-5', right: 'groups' }] } },
    { maxWaitSeconds: 600 },
    {},
    {},
    {},
  ]);
});

// ─── Agent rights ────────────────────────────────────────────────────────────

const rightsPart = () => el('agent-sessions-rights');
const rightsLevels = () => el('agent-sessions-rights-levels');
const grantsList = () => el('agent-sessions-rights-grants');
const radio = (level, right = 'groups') => rightsLevels().querySelector(`input[name="agent-right-level-${right}"][value="${level}"]`);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const GRANTS = [
  { conversationId: 'c-old', title: 'Older lead', right: 'groups', since: '2026-12-01T08:00:00.000Z' },
  { conversationId: 'c-new', title: '<b>New lead</b>', right: 'groups', since: '2026-12-02T08:00:00.000Z' },
];

/** A relay that applies rights patches as the real one does. */
function rightsRelay() {
  postResponder = (body) => {
    const rights = relayState.rights;
    const levels = { ...rights.levels, ...(body.rights?.levels || {}) };
    const revoked = (grant) => (body.rights?.revoke || []).some((entry) => entry.conversationId === grant.conversationId && entry.right === grant.right);
    relayState = { ...relayState, rights: { levels, grants: rights.grants.filter((grant) => !revoked(grant)) } };
    return [200, { ok: true, ...relayState }];
  };
}

test('a relay without rights shows no rights part', async () => {
  await freshSection({ enabled: true });
  assert.equal(section().hidden, false);
  assert.equal(rightsPart().hidden, true);
  assert.equal(grantsList().hidden, true);
});

test('each right the relay lists gets its label and Ask / Always allow; the grants list newest first, escaped', async () => {
  await freshSection({ enabled: true, rights: { levels: { groups: 'ask' }, grants: GRANTS } });
  assert.equal(rightsPart().hidden, false);
  assert.equal(rightsPart().querySelector('label').textContent.trim(), tEn('shell.settings.relays.agentRights'));
  assert.equal(el('agent-right-label-groups').textContent, tEn('claude.right.groups'));
  assert.equal(radio('ask').checked, true);
  assert.equal(radio('always').checked, false);
  assert.equal(radio('ask').disabled, false);
  assert.equal(radio('always').closest('[role="radiogroup"]').getAttribute('aria-labelledby'), 'agent-right-label-groups');
  assert.match(rightsLevels().textContent, /Always allow: every agent on this relay may create session groups and place sessions in them without asking\./);
  assert.equal(grantsList().hidden, false);
  const rows = [...grantsList().querySelectorAll('.agent-sessions-right-grant')];
  assert.deepEqual(rows.map((row) => row.querySelector('span').textContent), [
    tEn('claude.right.allowedFor', { right: tEn('claude.right.groups'), title: '<b>New lead</b>' }),
    tEn('claude.right.allowedFor', { right: tEn('claude.right.groups'), title: 'Older lead' }),
  ]);
  assert.equal(grantsList().querySelector('b'), null, 'the title is text, not markup');

  // A later right the relay lists shows without a change here.
  ui.applyAgentSessionsSettingsState({ ...relayState, rights: { levels: { groups: 'ask', later_right: 'always' }, grants: [] } });
  assert.equal(radio('always', 'later_right').checked, true);
  assert.equal(el('agent-right-label-later_right').textContent, 'later_right');
  assert.equal(grantsList().hidden, true);
});

test('picking Always allow posts the level; the control stays put and is off while it saves', async () => {
  await freshSection({ enabled: true, rights: { levels: { groups: 'ask' }, grants: [] } });
  rightsRelay();
  let during = null;
  const answer = postResponder;
  postResponder = (body) => {
    during = { always: radio('always').checked, ask: radio('ask').checked, disabled: radio('always').disabled && radio('ask').disabled, status: status().textContent };
    return answer(body);
  };
  radio('always').click();
  await settle();
  assert.deepEqual(requests, [{ method: 'POST', path: '/api/settings/agent-sessions', body: { rights: { levels: { groups: 'always' } } } }]);
  assert.deepEqual(during, { always: true, ask: false, disabled: true, status: tEn('claude.sessions.saving') });
  assert.equal(radio('always').checked, true);
  assert.equal(radio('always').disabled, false);
  assert.equal(status().dataset.state, 'active');
  assert.equal(status().textContent, tEn('claude.right.savedAlways', { right: tEn('claude.right.groups') }));

  requests.length = 0;
  radio('ask').click();
  await settle();
  assert.deepEqual(requests.map((request) => request.body), [{ rights: { levels: { groups: 'ask' } } }]);
  assert.equal(radio('ask').checked, true);
  assert.equal(status().textContent, tEn('claude.right.savedAsk', { right: tEn('claude.right.groups') }));

  // The level it already has: nothing to save.
  requests.length = 0;
  await ui.saveAgentRightLevel('groups', 'ask');
  await ui.saveAgentRightLevel('not_listed', 'always');
  assert.deepEqual(requests, []);
});

test('a socket event while a level saves does not flip the control back', async () => {
  await freshSection({ enabled: true, rights: { levels: { groups: 'ask' }, grants: [] } });
  rightsRelay();
  let during = null;
  const answer = postResponder;
  postResponder = (body) => {
    // Another device's event, still with the old level, lands mid-save.
    ui.applyAgentSessionsSettingsState({ ...relayState, rights: { levels: { groups: 'ask' }, grants: [GRANTS[0]] } });
    during = { always: radio('always').checked, grants: grantsList().hidden ? 0 : grantsList().querySelectorAll('[data-agent-right-revoke]').length };
    return answer(body);
  };
  await ui.saveAgentRightLevel('groups', 'always');
  assert.deepEqual(during, { always: true, grants: 1 });
  assert.equal(radio('always').checked, true);
});

test('a level changed elsewhere moves the control, after this page saved one and after a fresh load', async () => {
  await freshSection({ enabled: true, rights: { levels: { groups: 'ask' }, grants: [] } });
  rightsRelay();
  const answer = postResponder;
  postResponder = (body) => {
    const reply = answer(body);
    // The relay's own event for this save lands before its answer.
    ui.applyAgentSessionsSettingsState({ ...relayState });
    return reply;
  };
  radio('always').click();
  await settle();
  assert.equal(radio('always').checked, true);

  // Another device sets it back: only the level differs.
  ui.applyAgentSessionsSettingsState({ ...relayState, rights: { levels: { groups: 'ask' }, grants: [] } });
  assert.equal(radio('ask').checked, true);
  assert.equal(radio('always').checked, false);

  // A page that loaded with Always allow follows the same event.
  await freshSection({ enabled: true, rights: { levels: { groups: 'always' }, grants: [] } });
  assert.equal(radio('always').checked, true);
  ui.applyAgentSessionsSettingsState({ ...relayState, rights: { levels: { groups: 'ask' }, grants: [] } });
  assert.equal(radio('ask').checked, true);
  assert.equal(radio('always').checked, false);
});

test('a grant revoked elsewhere leaves the list', async () => {
  await freshSection({ enabled: true, rights: { levels: { groups: 'ask' }, grants: GRANTS } });
  assert.equal(grantsList().querySelectorAll('[data-agent-right-revoke]').length, 2);
  ui.applyAgentSessionsSettingsState({ ...relayState, rights: { levels: { groups: 'ask' }, grants: [GRANTS[0]] } });
  assert.deepEqual([...grantsList().querySelectorAll('[data-agent-right-revoke]')].map((button) => button.dataset.agentRightRevoke), ['c-old']);
  ui.applyAgentSessionsSettingsState({ ...relayState, rights: { levels: { groups: 'ask' }, grants: [] } });
  assert.equal(grantsList().hidden, true);
});

test('a change whose event came before the socket connected shows once it connects', async () => {
  // Loaded with Always allow and a grant each; set back and revoked elsewhere
  // while this page's socket was not connected yet.
  await freshSection({ enabled: true, rights: { levels: { groups: 'always' }, grants: GRANTS } });
  status().textContent = 'kept';
  status().hidden = false;
  // The rest of the section changed elsewhere too.
  relayState = {
    ...relayState,
    enabled: false,
    maxWaitSeconds: 1800,
    loopGuard: { off: [{ conversationId: 'c-loop', title: 'Looping pair', since: '2026-12-02T09:00:00.000Z' }] },
    rights: { levels: { groups: 'ask' }, grants: [GRANTS[0]] },
  };
  await ui.resyncAgentSessionsSection();
  assert.deepEqual(requests, [{ method: 'GET', path: '/api/settings/agent-sessions', body: null }]);
  assert.equal(radio('ask').checked, true);
  assert.equal(radio('always').checked, false);
  assert.deepEqual([...grantsList().querySelectorAll('[data-agent-right-revoke]')].map((button) => button.dataset.agentRightRevoke), ['c-old']);
  assert.equal(toggle().checked, false);
  assert.equal(slider().value, '1800');
  assert.deepEqual([...el('agent-sessions-loop-guard-off').querySelectorAll('[data-loop-guard-revoke]')].map((button) => button.dataset.loopGuardRevoke), ['c-loop']);
  assert.equal(status().textContent, 'kept', 'a reconnect leaves the status line');
  assert.equal(status().hidden, false);

  // While a save runs, the reconnect reads nothing: the save's answer is the truth.
  requests.length = 0;
  let resyncDuringSave = null;
  postResponder = (body) => {
    resyncDuringSave = ui.resyncAgentSessionsSection();
    relayState = { ...relayState, ...body };
    return [200, { ok: true, ...relayState }];
  };
  await ui.toggleAgentSessions(true);
  await resyncDuringSave;
  assert.deepEqual(requests.map((request) => request.method), ['POST']);
  assert.equal(toggle().checked, true);
  getResponder = () => [200, relayState];

  // An event that lands while the read runs is newer than its answer.
  const stale = { ...relayState, rights: { levels: { groups: 'always' }, grants: [] } };
  getResponder = () => {
    ui.applyAgentSessionsSettingsState({ ...relayState, rights: { levels: { groups: 'ask' }, grants: [] } });
    return [200, stale];
  };
  await ui.resyncAgentSessionsSection();
  assert.equal(radio('ask').checked, true);

  // A read that fails keeps what is shown.
  getResponder = () => [500, { error: 'boom' }];
  await ui.resyncAgentSessionsSection();
  assert.equal(radio('ask').checked, true);
  assert.equal(section().hidden, false);

  // A page that never showed the section reads nothing.
  ui.resetAgentSessionsSettingsForTests();
  requests.length = 0;
  await ui.resyncAgentSessionsSection();
  assert.deepEqual(requests, []);

  // The socket's connect handler asks for it.
  const sockets = await readFile(fileURLToPath(new URL('./socket-handlers.js', import.meta.url)), 'utf8');
  const start = sockets.indexOf("socket.on('connect', () => {");
  assert.ok(start > 0);
  assert.match(sockets.slice(start, sockets.indexOf('\n  });', start)), /void resyncAgentSessionsSection\(\);/);
});

test('a refused level goes back and the status line says why', async () => {
  await freshSection({ enabled: true, rights: { levels: { groups: 'ask' }, grants: [] } });
  postResponder = () => [400, { error: 'rights.levels.groups must be "ask" or "always"' }];
  radio('always').click();
  await settle();
  assert.equal(radio('ask').checked, true);
  assert.equal(radio('always').checked, false);
  assert.equal(radio('always').disabled, false);
  assert.equal(status().dataset.state, 'error');
  assert.equal(status().textContent, 'rights.levels.groups must be "ask" or "always"');
});

test('Revoke posts the session and right; the list redraws from the relay\'s answer', async () => {
  await freshSection({ enabled: true, rights: { levels: { groups: 'always' }, grants: GRANTS } });
  rightsRelay();
  let disabledDuring = null;
  const answer = postResponder;
  postResponder = (body) => {
    disabledDuring = [...grantsList().querySelectorAll('button')].every((button) => button.disabled);
    return answer(body);
  };
  grantsList().querySelector('[data-agent-right-revoke="c-new"]').click();
  await settle();
  assert.deepEqual(requests, [{ method: 'POST', path: '/api/settings/agent-sessions', body: { rights: { revoke: [{ conversationId: 'c-new', right: 'groups' }] } } }]);
  assert.equal(disabledDuring, true);
  assert.deepEqual([...grantsList().querySelectorAll('[data-agent-right-revoke]')].map((button) => button.dataset.agentRightRevoke), ['c-old']);
  assert.equal(status().textContent, tEn('claude.right.revoked', { right: tEn('claude.right.groups') }));
  assert.equal(radio('always').checked, true, 'a revoke leaves the level');

  // The relay answers with its own list, not a local delete: one it still holds stays.
  postResponder = () => [200, { ok: true, ...relayState, rights: { levels: { groups: 'always' }, grants: [GRANTS[0], { conversationId: 'c-3', title: 'Third', right: 'groups', since: '2026-12-03T00:00:00.000Z' }] } }];
  grantsList().querySelector('[data-agent-right-revoke="c-old"]').click();
  await settle();
  assert.deepEqual([...grantsList().querySelectorAll('[data-agent-right-revoke]')].map((button) => button.dataset.agentRightRevoke), ['c-3', 'c-old']);

  // The last one goes: the list hides.
  postResponder = () => [200, { ok: true, ...relayState, rights: { levels: { groups: 'always' }, grants: [] } }];
  grantsList().querySelector('[data-agent-right-revoke="c-3"]').click();
  await settle();
  assert.equal(grantsList().hidden, true);
});

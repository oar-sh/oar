import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { tEn } from './i18n-test-helper.mjs';

// Settings › General reads as headed groups. Rendered against the real
// index.html: the seven sections in order, every control in exactly one of
// them, nothing loose in the panel.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const { document } = new JSDOM(indexHtml).window;

const panel = () => document.getElementById('settings-panel-general');

const EXPECTED = [
  ['reading', tEn('shell.settings.general.reading'), ['scroll-on-send-toggle', 'conversation-window-retention-slider']],
  ['turns', tEn('shell.settings.general.turnsTasks'), [
    'turn-ceiling-slider',
    'background-task-timeout-slider',
    'task-stall-minutes-slider',
    'subagent-record-retention-select',
  ]],
  ['models', tEn('shell.settings.general.models'), ['model-refresh-auto-toggle', 'model-refresh-interval-select', 'model-refresh-providers']],
  ['projects', tEn('shell.settings.general.projects'), ['project-new-milestones-select', 'project-new-slices-select']],
  ['pipelines', tEn('shell.settings.general.pipelines'), ['pipeline-agents-organize-toggle']],
  ['computer', tEn('shell.settings.general.computer'), [
    'default-session-workspace-root-input',
    'windows-autostart-setting',
    'agent-sdk-koffi-row',
  ]],
  ['updates', tEn('shell.settings.general.updates'), ['update-auto-check-toggle', 'update-check-now-btn', 'update-available-card', 'update-outcome']],
];

test('General holds the seven sections in order, each with its title', () => {
  const sections = [...panel().children];
  assert.deepEqual(sections.map((el) => el.id), EXPECTED.map(([name]) => `settings-section-${name}`));
  for (const [index, [name, title]] of EXPECTED.entries()) {
    const section = sections[index];
    assert.equal(section.tagName, 'SECTION');
    assert.equal(section.className, 'settings-section');
    const heading = section.firstElementChild;
    assert.equal(heading.tagName, 'H3');
    assert.equal(heading.className, 'settings-section-title');
    assert.equal(heading.textContent, title);
    assert.equal(section.getAttribute('aria-labelledby'), heading.id);
    assert.equal(heading.id, `settings-section-${name}-title`);
  }
});

test('every control sits in its section, in order, and in exactly one', () => {
  for (const [name, , ids] of EXPECTED) {
    const section = document.getElementById(`settings-section-${name}`);
    const found = ids.map((id) => {
      assert.equal(document.querySelectorAll(`#settings-modal [id="${id}"]`).length, 1, `${id} once in the modal`);
      const el = document.getElementById(id);
      assert.equal(el.closest('.settings-section'), section, `${id} in ${name}`);
      return el;
    });
    for (let i = 1; i < found.length; i += 1) {
      const order = found[i - 1].compareDocumentPosition(found[i]);
      assert.ok(order & document.defaultView.Node.DOCUMENT_POSITION_FOLLOWING, `${ids[i - 1]} before ${ids[i]}`);
    }
  }
});

test('no row, help line or control sits outside a section', () => {
  for (const el of panel().querySelectorAll('[id], .settings-row, .settings-help, input, select, button')) {
    assert.ok(el.closest('.settings-section'), `${el.id || el.className} inside a section`);
  }
});

test('relay rows say whose setting they are', () => {
  const relayRows = [
    'turn-ceiling-slider',
    'background-task-timeout-slider',
    'task-stall-minutes-slider',
    'subagent-record-retention-select',
    'pwa-app-name-input',
    'restart-resume-toggle',
    'relay-restart-max-wait-select',
    'default-session-workspace-root-input',
    'update-auto-check-toggle',
  ];
  for (const id of relayRows) {
    const row = document.getElementById(id).closest('.settings-row');
    const help = row.querySelector('.settings-help') || row.nextElementSibling;
    assert.ok(help.classList.contains('settings-help'), `${id} has a help line`);
    assert.match(help.textContent, /a setting of this relay\.$/i, id);
  }
  // Per-browser rows outside the Appearance tab, whose one line says it for all.
  for (const id of ['scroll-on-send-toggle', 'conversation-window-retention-slider']) {
    assert.match(document.getElementById(id).closest('.settings-row').nextElementSibling.textContent, /Saved in this browser\.$/, id);
  }
  // Models: one help line under the switch, the interval and the providers.
  const modelsHelp = document.getElementById('model-refresh-providers').nextElementSibling;
  assert.ok(modelsHelp.classList.contains('settings-help'), 'the Models section has a help line');
  assert.match(modelsHelp.textContent, /a setting of this relay\.$/i);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { renderSessionMcpGroupHtml, renderSessionToolsTabHtml, renderToolsMatrixHtml } from './session-tools-view.mjs';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

test('the session tab: an MCP servers group with on, unwired and disabled rows', () => {
  const html = renderSessionToolsTabHtml({
    conversationId: 'c1',
    provider: 'claude',
    tools: { relay_tool: true },
    mcp: [
      { name: 'docs', on: true, available: true },
      { name: 'mail', on: false, available: false, reason: 'disabled' },
      { name: 'feed', on: false, available: false, reason: 'down' },
    ],
  });
  assert.match(html, /<h4 class="ctx-tools-group">MCP servers<\/h4>/);
  assert.match(html, /data-session-tool="mcp\.docs" data-conversation-id="c1" checked>/);
  assert.match(html, /<s>mail<\/s>.*disabled in Settings.*data-session-tool="mcp\.mail"[^>]*disabled>/s);
  assert.match(html, new RegExp(escapeRe(tEn('tasks.tools.mcp.down'))));
  assert.match(html, /on from the next turn/);
  const unwired = renderSessionMcpGroupHtml({ conversationId: 'c2', provider: 'github', mcp: [{ name: 'docs', on: false, available: false, reason: 'not_wired' }] });
  assert.match(unwired, /not wired for Copilot sessions yet/);
  assert.match(unwired, /data-session-tool="mcp\.docs"[^>]*disabled>/);
  assert.equal(renderSessionMcpGroupHtml({ mcp: [] }), '');
  assert.doesNotMatch(renderSessionToolsTabHtml({ provider: 'claude', tools: {} }), new RegExp(escapeRe(tEn('tasks.tools.mcpGroup'))));
});

test('the matrix: an MCP row is off globally unless set, and a dash where the provider is not wired', () => {
  const payload = {
    keys: ['relay_tool', 'mcp.docs'],
    global: {},
    providers: { claude: {}, github: {} },
    switchable: { claude: ['relay_tool', 'mcp.docs'], github: ['relay_tool'] },
  };
  const html = renderToolsMatrixHtml(payload, ['claude', 'github']);
  const row = html.slice(html.indexOf('data-tools-row="mcp.docs"'));
  assert.match(row, /data-tools-scope="global" data-tools-key="mcp\.docs"[^>]*><option value="on">On<\/option><option value="off" selected>/);
  assert.match(row, /data-tools-scope="claude" data-tools-key="mcp\.docs"/);
  assert.match(row.slice(row.indexOf('data-tools-scope="claude"')), /tools-not-switchable/);
  const relayRow = html.slice(html.indexOf('data-tools-row="relay_tool"'));
  assert.match(relayRow, /<option value="on" selected>/, 'a built-in key stays on by default');
});

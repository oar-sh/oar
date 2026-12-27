import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CODEX_COMMAND_REQUESTS,
  CODEX_FILE_REQUESTS,
  CodexRequestRefused,
  codexTurnSettings,
  createCodexApprovalPolicy,
  decideCodexServerRequest,
  isPlanReadOnlyCommand,
} from './codex-approvals.mjs';

const MODES = ['plan', 'ask', 'agent', 'autopilot'];

// The shapes the real 0.174.0 app-server sends (seen against a fake upstream).
function commandRequest(inner, actions) {
  return {
    kind: 'command', threadId: 't', turnId: 'u', itemId: 'call_1', environmentId: 'local',
    command: `/bin/bash -lc ${/\s/.test(inner) ? `'${inner}'` : inner}`,
    cwd: '/w',
    commandActions: actions || [{ type: 'unknown', command: inner }],
    proposedExecpolicyAmendment: inner.split(' '),
    availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: inner.split(' ') } }, 'cancel'],
  };
}
const READ_LS = commandRequest('ls', [{ type: 'listFiles', command: 'ls', path: null }]);
const TOUCH = commandRequest('touch made.txt');
const FILE_CHANGE = { threadId: 't', turnId: 'u', itemId: 'fc_1', reason: null, grantRoot: null };
function mcpRequest(tool, params = {}, server = 'oar') {
  return {
    threadId: 't', turnId: 'u', serverName: server, environmentId: null, mode: 'form',
    _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: tool, tool_description: '', tool_params: params },
    message: `Allow the ${server} MCP server to run tool "${tool}"?`,
    requestedSchema: { type: 'object', properties: {} },
  };
}

test('§3.1: the sandbox, approval policy and collaboration mode of every row', () => {
  assert.deepEqual(codexTurnSettings({ mode: 'plan' }), { sandbox: 'read-only', approvalPolicy: 'untrusted', collaborationMode: 'plan', sandboxPolicy: { type: 'readOnly', networkAccess: false } });
  for (const mode of ['ask', 'agent', 'autopilot']) {
    assert.deepEqual(codexTurnSettings({ mode }), { sandbox: 'danger-full-access', approvalPolicy: 'never', collaborationMode: 'default', sandboxPolicy: { type: 'dangerFullAccess' } }, mode);
    assert.equal(codexTurnSettings({ mode, tools: { 'builtin.shell': false } }).approvalPolicy, 'untrusted', `${mode} shell off`);
    assert.equal(codexTurnSettings({ mode, tools: { 'builtin.edit': false } }).approvalPolicy, 'untrusted', `${mode} edit off`);
    assert.equal(codexTurnSettings({ mode, tools: { 'builtin.web': false } }).approvalPolicy, 'never', `${mode} web off needs no gate`);
  }
  assert.equal(codexTurnSettings({ mode: 'plan', tools: { 'builtin.shell': false } }).sandbox, 'read-only');
  for (const toolsPolicy of ['decision', 'none']) {
    for (const mode of MODES) {
      assert.deepEqual(codexTurnSettings({ mode, toolsPolicy }), { sandbox: 'read-only', approvalPolicy: 'untrusted', collaborationMode: 'default', sandboxPolicy: { type: 'readOnly', networkAccess: false } }, `${toolsPolicy} ${mode}`);
    }
  }
  assert.equal(codexTurnSettings({ mode: 'weird' }).approvalPolicy, 'never', 'an unknown mode is agent');
});

test('plan mode holds through OAR\'s answers alone: no write command, no file change, whatever the sandbox does (6b condition 4)', () => {
  const plan = { mode: 'plan', tools: null, platform: 'linux', sandboxAvailable: true };
  for (const method of CODEX_FILE_REQUESTS) {
    const decided = decideCodexServerRequest(method, FILE_CHANGE, plan);
    assert.equal(decided.allow, false, method);
    assert.deepEqual(decided.result, method === 'applyPatchApproval' ? { decision: 'denied' } : { decision: 'decline' });
  }
  for (const method of CODEX_COMMAND_REQUESTS) {
    assert.deepEqual(decideCodexServerRequest(method, TOUCH, plan).result, method === 'execCommandApproval' ? { decision: 'denied' } : { decision: 'decline' });
  }
  assert.deepEqual(decideCodexServerRequest('item/commandExecution/requestApproval', READ_LS, plan).result, { decision: 'accept' });
  // The same requests in agent mode are accepted once.
  assert.deepEqual(decideCodexServerRequest('item/fileChange/requestApproval', FILE_CHANGE, { mode: 'agent' }).result, { decision: 'accept' });
  assert.deepEqual(decideCodexServerRequest('item/commandExecution/requestApproval', TOUCH, { mode: 'agent' }).result, { decision: 'accept' });
  // Extra permissions are never granted, in any mode.
  for (const mode of MODES) {
    assert.deepEqual(decideCodexServerRequest('item/permissions/requestApproval', { permissions: { fileSystem: { write: ['/'] } } }, { mode }).result, { permissions: {}, scope: 'turn' });
  }
});

test('plan mode\'s read-only check: one read/list/search action, a known reader, no shell syntax, no writing flag', () => {
  const ok = (inner, type = 'read') => isPlanReadOnlyCommand(commandRequest(inner, [{ type, command: inner }]));
  for (const inner of ['ls', 'ls -la src', 'cat README.md', 'head -n 20 a.txt', 'rg -n foo src', 'grep -rn foo .', 'find . -name "*.mjs"', 'sed -n 1,40p a.txt', 'git status', 'git log --oneline -5', 'git diff HEAD~1', 'wc -l a b', 'pwd']) {
    assert.equal(ok(inner), true, inner);
  }
  for (const inner of [
    'touch x', 'rm -rf x', 'cat a > b', 'cat a >> b', 'ls; rm x', 'ls && rm x', 'ls | sh', 'cat $(rm x)', 'cat `rm x`', 'echo hi > f',
    'find . -delete', 'find . -exec rm {} ;', 'find . -fprint out', 'sed -i s/a/b/ f', 'sed -n w/out/ f', 'sed e f', 'git commit -m x', 'git branch -D x',
    'git -c core.pager=sh log', 'git diff --output=x', 'git grep -O foo', 'rg --pre sh foo', 'tail -f log', 'python3 -c 1', 'node a.js', 'npm test', 'ls\\nrm x',
  ]) {
    assert.equal(ok(inner), false, inner);
  }
  assert.equal(ok('ls', 'unknown'), false, 'Codex\'s parse must call it a read');
  assert.equal(isPlanReadOnlyCommand({ ...READ_LS, commandActions: [READ_LS.commandActions[0], READ_LS.commandActions[0]] }), false, 'one action only');
  assert.equal(isPlanReadOnlyCommand({ ...READ_LS, command: "/bin/bash -lc 'ls; rm -rf x'" }), false, 'the line Codex runs decides, not the parse');
  assert.equal(isPlanReadOnlyCommand({ ...READ_LS, additionalPermissions: { network: true } }), false);
  assert.equal(isPlanReadOnlyCommand({ ...READ_LS, command: 'powershell.exe -Command ls' }), false, 'Windows: no read-only line known');
});

test('tool keys: builtin.shell or builtin.edit off declines that kind and accepts the other once', () => {
  const shellOff = { mode: 'agent', tools: { 'builtin.shell': false } };
  assert.equal(decideCodexServerRequest('item/commandExecution/requestApproval', READ_LS, shellOff).allow, false);
  assert.equal(decideCodexServerRequest('item/fileChange/requestApproval', FILE_CHANGE, shellOff).allow, true);
  const editOff = { mode: 'autopilot', tools: { 'builtin.edit': false } };
  assert.equal(decideCodexServerRequest('item/fileChange/requestApproval', FILE_CHANGE, editOff).allow, false);
  assert.equal(decideCodexServerRequest('item/commandExecution/requestApproval', TOUCH, editOff).allow, true);
  assert.equal(decideCodexServerRequest('item/commandExecution/requestApproval', READ_LS, { mode: 'plan', tools: { 'builtin.shell': false } }).allow, false);
});

test('MCP calls: only OAR\'s server and tools; a tool the session has off is declined; the step policy allows step_result to this relay alone', () => {
  const agent = { mode: 'agent' };
  assert.deepEqual(decideCodexServerRequest('mcpServer/elicitation/request', mcpRequest('relay_tool', { action: 'send' }), agent).result, { action: 'accept', content: {} });
  assert.deepEqual(decideCodexServerRequest('mcpServer/elicitation/request', mcpRequest('preview', {}), { mode: 'plan' }).result, { action: 'accept', content: {} });
  assert.deepEqual(decideCodexServerRequest('mcpServer/elicitation/request', mcpRequest('relay_tool', {}), { mode: 'agent', tools: { relay_tool: false } }).result, { action: 'decline' });
  assert.equal(decideCodexServerRequest('mcpServer/elicitation/request', mcpRequest('relay_tool', {}, 'other'), agent).allow, false);
  assert.equal(decideCodexServerRequest('mcpServer/elicitation/request', mcpRequest('shell', {}), agent).allow, false);
  const plain = { ...mcpRequest('relay_tool'), _meta: null, mode: 'url', url: 'https://example.com' };
  assert.deepEqual(decideCodexServerRequest('mcpServer/elicitation/request', plain, agent).result, { action: 'decline' });
  for (const toolsPolicy of ['decision', 'none']) {
    const step = { mode: 'agent', toolsPolicy };
    for (const relay of [undefined, '', 'this', 'self', 'THIS']) {
      assert.equal(decideCodexServerRequest('mcpServer/elicitation/request', mcpRequest('relay_tool', { action: 'step_result', ...(relay === undefined ? {} : { relay }) }), step).allow, true, String(relay));
    }
    assert.equal(decideCodexServerRequest('mcpServer/elicitation/request', mcpRequest('relay_tool', { action: 'step_result', relay: 'other-relay' }), step).allow, false);
    assert.equal(decideCodexServerRequest('mcpServer/elicitation/request', mcpRequest('relay_tool', { action: 'send' }), step).allow, false);
    assert.equal(decideCodexServerRequest('mcpServer/elicitation/request', mcpRequest('preview', {}), step).allow, false);
    assert.equal(decideCodexServerRequest('item/commandExecution/requestApproval', READ_LS, step).allow, false);
    assert.equal(decideCodexServerRequest('item/fileChange/requestApproval', FILE_CHANGE, step).allow, false);
  }
});

test('never a lasting answer: no acceptForSession, no amendment, no persisted MCP approval, in any mode or selection', () => {
  const contexts = [];
  for (const mode of MODES) {
    for (const tools of [null, { 'builtin.shell': false }, { 'builtin.edit': false }, { relay_tool: false }]) {
      for (const toolsPolicy of ['', 'decision']) contexts.push({ mode, tools, toolsPolicy });
    }
  }
  const requests = [
    ...CODEX_COMMAND_REQUESTS.flatMap((method) => [[method, READ_LS], [method, TOUCH]]),
    ...CODEX_FILE_REQUESTS.map((method) => [method, FILE_CHANGE]),
    ['mcpServer/elicitation/request', mcpRequest('relay_tool', { action: 'step_result' })],
    ['mcpServer/elicitation/request', mcpRequest('preview')],
    ['item/permissions/requestApproval', {}],
    ['item/tool/requestUserInput', { questions: [{ id: 'q' }] }],
    ['item/tool/call', { tool: 'x' }],
  ];
  const allowed = new Set(['accept', 'decline', 'approved', 'denied']);
  for (const context of contexts) {
    for (const [method, params] of requests) {
      const { result } = decideCodexServerRequest(method, params, context);
      const text = JSON.stringify(result);
      assert.doesNotMatch(text, /acceptForSession|approved_for_session|Amendment|amendment|persist|always|session"/, `${method} ${JSON.stringify(context)}`);
      if (result.decision !== undefined) assert.ok(allowed.has(result.decision), `${method}: ${result.decision}`);
      if (result.action !== undefined) assert.ok(['accept', 'decline'].includes(result.action));
      if (result.action === 'accept') assert.deepEqual(result, { action: 'accept', content: {} });
    }
  }
});

test('user input, dynamic tools and anything unknown: no answers, a failed call, an RPC error', () => {
  assert.deepEqual(decideCodexServerRequest('item/tool/requestUserInput', { questions: [] }, {}).result, { answers: {} });
  assert.deepEqual(decideCodexServerRequest('item/tool/call', {}, {}).result, { success: false, errorMessage: 'OAR registers no dynamic tools' });
  for (const method of ['account/chatgptAuthTokens/refresh', 'attestation/generate', 'something/new', '']) {
    assert.throws(() => decideCodexServerRequest(method, {}, {}), CodexRequestRefused, method);
  }
  const logs = [];
  const policy = createCodexApprovalPolicy({ getContext: () => ({ mode: 'plan' }), dbg: (...parts) => logs.push(parts.join(' ')) });
  assert.deepEqual(policy('item/fileChange/requestApproval', FILE_CHANGE), { decision: 'decline' });
  assert.throws(() => policy('attestation/generate', {}), CodexRequestRefused);
  assert.ok(logs.some((line) => /decline plan mode: no edits/.test(line)));
});

test('plan mode fails closed: win32 and a failed sandbox self-test decline every command; stdin, human checkpoints, extra permissions and ended turns are declined', () => {
  const linux = { mode: 'plan', platform: 'linux', sandboxAvailable: true };
  const ask = (params, context) => decideCodexServerRequest('item/commandExecution/requestApproval', params, context);
  assert.equal(ask(READ_LS, linux).allow, true);
  assert.equal(ask(READ_LS, { ...linux, sandboxAvailable: null }).allow, true, 'not yet known: the allow-list decides');
  const win = ask(READ_LS, { ...linux, platform: 'win32' });
  assert.deepEqual([win.allow, win.result], [false, { decision: 'decline' }]);
  assert.match(win.reason, /Windows/);
  const noSandbox = ask(READ_LS, { ...linux, sandboxAvailable: false });
  assert.deepEqual([noSandbox.allow, noSandbox.result], [false, { decision: 'decline' }]);
  for (const kind of ['writeStdin', 'humanCommand']) {
    assert.equal(ask({ ...READ_LS, kind }, linux).allow, false, kind);
    assert.equal(ask({ ...READ_LS, kind }, { ...linux, mode: 'agent', toolsPolicy: 'decision' }).allow, false, `${kind} step-only`);
  }
  assert.equal(ask({ ...READ_LS, additionalPermissions: { fileSystem: { write: ['/'] } } }, linux).allow, false);
  assert.equal(ask({ ...READ_LS, networkApprovalContext: { host: 'example.com' } }, linux).allow, false);
  assert.equal(ask({ ...READ_LS, proposedNetworkPolicyAmendments: [{ host: 'example.com', action: 'allow' }] }, linux).allow, false);
  // Agent mode on win32 runs as before (no sandbox there in any mode).
  assert.equal(ask(TOUCH, { mode: 'agent', platform: 'win32' }).allow, true);
  // A request that names a turn that has ended is decided under no running turn's context.
  const ended = { ...linux, mode: 'agent', settledTurnIds: new Set(['u']) };
  assert.equal(ask(TOUCH, ended).allow, false);
  assert.equal(decideCodexServerRequest('item/fileChange/requestApproval', FILE_CHANGE, ended).allow, false);
  assert.equal(decideCodexServerRequest('mcpServer/elicitation/request', mcpRequest('relay_tool', {}), ended).allow, false);
  assert.equal(ask({ ...TOUCH, turnId: 'v' }, ended).allow, true, 'another, running turn');
});

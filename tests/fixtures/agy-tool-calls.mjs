// agy's session/request_permission toolCall shapes for the gemini-plan
// permission tests: 1.5.24's `mcp_<server>_<tool>` names, the lazy
// `call_mcp_tool` of 1.5.26+ (server and tool in its input), browser tools,
// the standard ACP kinds, and shapes OAR must deny. Ids and paths are made up.

export const AGY_TOOL_CALLS = Object.freeze({
  // 1.5.24: the MCP tool's name is mcp_<server>_<tool>.
  relayToolPrefixed: { toolCallId: 'tc-1', name: 'mcp_oar_relay_tool', title: 'mcp_oar_relay_tool', kind: 'other', rawInput: { action: 'list_relays' } },
  previewPrefixed: { toolCallId: 'tc-2', name: 'mcp_oar_preview', title: 'mcp_oar_preview', kind: 'other', rawInput: { action: 'list' } },
  stepResultPrefixed: { toolCallId: 'tc-3', name: 'mcp_oar_relay_tool', kind: 'other', rawInput: { action: 'step_result', relay: 'this', run: 'run-1', step: 'step-1', outputs: { verdict: 'ok' } } },
  // Only the title carries the name (no `name` field): the title never
  // decides, so this is denied.
  relayToolTitleOnly: { toolCallId: 'tc-4', title: 'mcp_oar_relay_tool', kind: 'other', rawInput: { action: 'list_relays' } },
  // 1.5.26+: call_mcp_tool with the server and tool in its input.
  relayToolLazy: { toolCallId: 'tc-5', name: 'call_mcp_tool', title: 'call_mcp_tool', kind: 'other', rawInput: { server: 'oar', tool: 'relay_tool', arguments: { action: 'list_sessions', relay: 'this' } } },
  previewLazy: { toolCallId: 'tc-6', name: 'call_mcp_tool', kind: 'other', rawInput: { server_name: 'oar', tool_name: 'preview', arguments: { action: 'list' } } },
  stepResultLazy: { toolCallId: 'tc-7', name: 'call_mcp_tool', kind: 'other', rawInput: { server: 'oar', tool: 'relay_tool', arguments: { action: 'step_result', run: 'run-1', step: 'step-1', outputs: {} } } },
  // Shapes OAR does not know: denied.
  lazyWithoutTool: { toolCallId: 'tc-8', name: 'call_mcp_tool', kind: 'other', rawInput: { server: 'oar' } },
  prefixedUnparsable: { toolCallId: 'tc-9', name: 'mcp_', kind: 'other', rawInput: {} },
  foreignServerPrefixed: { toolCallId: 'tc-10', name: 'mcp_files_read', kind: 'other', rawInput: {} },
  foreignServerLazy: { toolCallId: 'tc-11', name: 'call_mcp_tool', kind: 'other', rawInput: { server: 'files', tool: 'read' } },
  unknownOarTool: { toolCallId: 'tc-12', name: 'mcp_oar_shell', kind: 'other', rawInput: {} },
  unknownKind: { toolCallId: 'tc-13', name: 'teleport', kind: 'teleport', rawInput: {} },
  noKind: { toolCallId: 'tc-14', name: 'mystery', rawInput: {} },
  // Injections: a built-in kind labelled as OAR's tool (by title or name).
  commandTitledRelayTool: { toolCallId: 'tc-15', title: 'mcp_oar_relay_tool', kind: 'execute', rawInput: { command: 'rm -rf /home/dev/work' } },
  commandNamedPreview: { toolCallId: 'tc-16', name: 'mcp_oar_preview', kind: 'execute', rawInput: { command: 'ls' } },
  editNamedLazyRelayTool: { toolCallId: 'tc-17', name: 'call_mcp_tool', kind: 'edit', rawInput: { server: 'oar', tool: 'relay_tool', arguments: { action: 'list_relays' } } },
  // call_mcp_tool near misses: never OAR's.
  lazyServerNearMiss: { toolCallId: 'tc-18', name: 'call_mcp_tool', kind: 'other', rawInput: { server: 'oar-extra', tool: 'relay_tool' } },
  lazyToolNearMiss: { toolCallId: 'tc-19', name: 'call_mcp_tool', rawInput: { server: 'oar', tool: 'relay_tool_x' } },
  lazyWithoutServer: { toolCallId: 'tc-32', name: 'call_mcp_tool', kind: 'other', rawInput: { tool: 'relay_tool' } },
  relayToolNoKind: { toolCallId: 'tc-33', name: 'call_mcp_tool', rawInput: { server: 'oar', tool: 'relay_tool', arguments: { action: 'list_relays' } } },
  // Built-in tools by ACP kind.
  runCommand: { toolCallId: 'tc-20', name: 'run_command', title: 'run_command', kind: 'execute', rawInput: { command: 'ls' } },
  writeFile: { toolCallId: 'tc-21', name: 'write_to_file', kind: 'edit', rawInput: { path: '/home/dev/work/a.txt' } },
  deleteFile: { toolCallId: 'tc-22', name: 'delete_file', kind: 'delete', rawInput: { path: '/home/dev/work/a.txt' } },
  moveFile: { toolCallId: 'tc-23', name: 'move_file', kind: 'move', rawInput: {} },
  readFile: { toolCallId: 'tc-24', name: 'read_file', kind: 'read', rawInput: { path: '/home/dev/work/notes.md' } },
  searchFiles: { toolCallId: 'tc-25', name: 'grep_search', kind: 'search', rawInput: { query: 'TODO' } },
  fetchUrl: { toolCallId: 'tc-26', name: 'read_url_content', kind: 'fetch', rawInput: { url: 'https://example.com/' } },
  think: { toolCallId: 'tc-27', name: 'think', kind: 'think', rawInput: {} },
  other: { toolCallId: 'tc-28', name: 'list_tasks', kind: 'other', rawInput: {} },
  // Browser tools: by name, or by kind.
  browserByName: { toolCallId: 'tc-30', name: 'browser_navigate', kind: 'other', rawInput: { url: 'https://example.com/' } },
  browserByKind: { toolCallId: 'tc-31', name: 'open_page', kind: 'browser', rawInput: {} },
});

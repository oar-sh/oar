// The MCP server actions' arguments of relay_tool (shared/remote-relay-contract.mjs,
// which imports this and re-exports the lists): this relay's agents list,
// add, edit, delete, test and accept the tools of its MCP servers, and store
// the secrets they name (server/services/mcp-agent-tool.mjs). SDK-free and
// side-effect free.

export const REMOTE_RELAY_MCP_ACTIONS = Object.freeze(['list_mcp_servers', 'update_mcp_server', 'test_mcp_server', 'accept_mcp_tools', 'set_secret']);
// A test notes the tools it saw, so it is a write like the others.
export const REMOTE_RELAY_MCP_WRITE_ACTIONS = Object.freeze(['update_mcp_server', 'test_mcp_server', 'accept_mcp_tools', 'set_secret']);

// The owner's switches: no agent sets them, under any spelling.
const OWNER_SWITCH_KEY = /^(agents?_?may|manage$|stdio$)/i;
const SERVER_NAME_MAX = 64;
const TOOLS_HASH_PATTERN = /^[0-9a-f]{64}$/;
// As the relay's secret store has them (relay-secret-service.mjs).
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRET_VALUE_MAX = 8192;
const SECRET_DESCRIPTION_MAX = 200;
const PATH_MAX = 4096;
// An absolute path: POSIX (/x), a Windows drive (C:\x, C:/x) or a share
// (\\server\share\x); never a device path (\\?\, \\.\, //./ such as a pipe).
const ABSOLUTE_PATH = /^(?:\/(?![\\/][?.][\\/])|[A-Za-z]:[\\/]|\\\\(?![?.][\\/])[^\\/?*:<>|"]+[\\/][^\\/])/;

// The MCP actions' own properties of relay_tool's input schema (create,
// delete and version are the contract's, shared with the project and
// pipeline actions).
export const REMOTE_RELAY_MCP_TOOL_PROPERTIES = Object.freeze({
  server: { type: 'string', description: 'update_mcp_server / test_mcp_server / accept_mcp_tools: the MCP server, by its name (list_mcp_servers lists them; with create, the new one\'s name).' },
  config: {
    type: 'object',
    description: 'update_mcp_server: the server\'s fields to set, as list_mcp_servers shows them (title, transport, url, allowInsecure, command, args, cwdMode, cwd, env, auth, headers, '
      + 'enabled, pipelines, timeoutMs, maxResultBytes); the others stay. A secret is named, never sent: {"secret": "NAME"}.',
  },
  tools_hash: { type: 'string', description: 'accept_mcp_tools: the toolsHash test_mcp_server answered for the tool set you looked at; refused (MCP_TOOLS_CHANGED) when the tools changed since.' },
  value: { type: 'string', description: 'set_secret: the value to store (1 to 8192 characters). It stays in your CLI\'s own transcript: prefer value_file.' },
  value_file: {
    type: 'string',
    description: 'set_secret: instead of value, an absolute path inside your session\'s working folder holding the value (e.g. written by a shell redirect, '
      + 'never printed); the relay reads it, stores it and deletes that source file (a plain file, no link). One trailing newline is dropped. '
      + 'Any agent session may replace or delete an agent-made secret; values under 8 characters are not scrubbed from worker posts.',
  },
  description: { type: 'string', description: 'set_secret: the secret\'s note (which bot, which platform), at most 200 characters; left out keeps it.' },
});

export const REMOTE_RELAY_MCP_ACTION_ARGUMENTS = Object.freeze({
  list_mcp_servers: Object.freeze([]),
  update_mcp_server: Object.freeze(['server', 'create', 'delete', 'version', 'config']),
  test_mcp_server: Object.freeze(['server']),
  accept_mcp_tools: Object.freeze(['server', 'tools_hash']),
  set_secret: Object.freeze(['name', 'value', 'value_file', 'description', 'delete']),
});

function validateSetSecret(input, args, invalid) {
  const name = toText(input?.name);
  if (!SECRET_NAME.test(name)) return invalid('set_secret needs name: a capital letter, then up to 63 capital letters, digits or _');
  args.name = name;
  if (given(input?.delete) && typeof input.delete !== 'boolean') return invalid('delete is true or false');
  const hasValue = input?.value !== undefined && input?.value !== null;
  const hasFile = input?.value_file !== undefined && input?.value_file !== null;
  const hasDescription = input?.description !== undefined;
  if (input?.delete === true) {
    if (hasValue || hasFile || hasDescription) return invalid('set_secret with delete takes no value, value_file or description');
    args.delete = true;
    return { ok: true, action: 'set_secret', args };
  }
  if (hasValue === hasFile) return invalid('set_secret needs value or value_file (one of them)');
  if (hasValue) {
    if (typeof input.value !== 'string' || !input.value.length || input.value.length > SECRET_VALUE_MAX) return invalid(`value is 1 to ${SECRET_VALUE_MAX} characters`);
    args.value = input.value;
  } else {
    const file = typeof input.value_file === 'string' ? input.value_file.trim() : '';
    if (!ABSOLUTE_PATH.test(file) || file.length > PATH_MAX || file.includes('\0')) return invalid('value_file is an absolute path inside your session\'s working folder');
    args.value_file = file;
  }
  if (hasDescription) {
    if (input.description !== null && typeof input.description !== 'string') return invalid('description is text');
    if (typeof input.description === 'string' && input.description.trim().length > SECRET_DESCRIPTION_MAX) return invalid(`description is at most ${SECRET_DESCRIPTION_MAX} characters`);
    args.description = input.description;
  }
  return { ok: true, action: 'set_secret', args };
}

const toText = (value) => String(value ?? '').trim();
const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const given = (value) => value !== undefined && value !== null && value !== '' && value !== false;

/** `{ ok, action, args }` or the contract's `invalid(message)`. */
export function validateMcpArgs(action, input, args, { invalid }) {
  if (action === 'list_mcp_servers') return { ok: true, action, args };
  if (action === 'set_secret') return validateSetSecret(input, args, invalid);
  const server = toText(input?.server);
  if (!server) return invalid(`${action} needs server (its name from list_mcp_servers)`);
  if (server.length > SERVER_NAME_MAX) return invalid(`server is at most ${SERVER_NAME_MAX} characters`);
  args.server = server;
  if (action === 'test_mcp_server') return { ok: true, action, args };
  if (action === 'accept_mcp_tools') {
    const hash = toText(input?.tools_hash).toLowerCase();
    if (!TOOLS_HASH_PATTERN.test(hash)) return invalid('accept_mcp_tools needs tools_hash: the toolsHash test_mcp_server answered (64 hex)');
    args.tools_hash = hash;
    return { ok: true, action, args };
  }
  // update_mcp_server
  const create = input?.create === true;
  const remove = input?.delete === true;
  if (given(input?.create) && typeof input.create !== 'boolean') return invalid('create is true or false');
  if (given(input?.delete) && typeof input.delete !== 'boolean') return invalid('delete is true or false');
  if (create && remove) return invalid('update_mcp_server takes create or delete, not both');
  if (given(input?.version)) {
    if (!Number.isSafeInteger(input.version) || input.version < 0) return invalid('version is the integer list_mcp_servers showed for the server');
    if (create) return invalid('update_mcp_server with create takes no version');
    args.version = input.version;
  }
  const config = input?.config;
  if (given(config) && !isPlainObject(config)) return invalid('config must be a JSON object of the server\'s fields');
  const keys = isPlainObject(config) ? Object.keys(config) : [];
  const owners = keys.filter((key) => OWNER_SWITCH_KEY.test(key));
  if (owners.length) return invalid(`update_mcp_server cannot set ${owners.join(', ')}: whether agents may manage MCP servers or add local ones is the owner's setting alone, in Settings → MCP servers. Nothing was changed.`);
  if (remove) {
    if (keys.length) return invalid('update_mcp_server with delete takes no config');
    args.delete = true;
    return { ok: true, action, args };
  }
  if (!keys.length) return invalid(create ? 'update_mcp_server with create needs config (at least transport and url or command)' : 'update_mcp_server needs config (the fields to change), create or delete');
  if (create) args.create = true;
  args.config = config;
  return { ok: true, action, args };
}

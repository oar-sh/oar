'use strict';

// Settings → MCP servers: the relay's MCP server registry
// (mcp-server-registry.mjs). For this relay's user only: an agent token and
// another relay's request are refused. A server names its secrets; no
// route answers a secret's value.
//
//   GET    /api/settings/mcp-servers         the servers, with the secret names each uses
//   POST   /api/settings/mcp-servers         add one (201); it starts disabled
//   PATCH  /api/settings/mcp-servers/:name   change the fields sent (enabled, pipelines, …); the name never changes.
//                                            A server is switched on only once its tools are accepted.
//   DELETE /api/settings/mcp-servers/:name   delete (404 when there is none)
//   POST   /api/settings/mcp-servers/:name/test  connect, initialize, tools/list through the
//                                                gateway (no tools/call): the tools, the latency
//                                                or the error, and the last calls
//   POST   /api/settings/mcp-servers/:name/accept-tools  { toolsHash }: accept the tools seen last, as
//                                                the person saw them (409 MCP_TOOLS_CHANGED when they
//                                                changed since)
//   POST   /api/settings/mcp-servers/:name/package/install  install the server's npm package (scripts off);
//                                                it stays unchecked
//   POST   /api/settings/mcp-servers/:name/package/confirm  { integrity }: the person confirms it as they saw it
//   POST   /api/settings/mcp-servers/:name/package/check-note  { note }: the person's note on how the package was checked
//   GET    /api/settings/mcp-servers/:name/logs   a stdio server's last stderr lines (secrets removed)
//   POST   /api/settings/mcp-servers/:name/owner  { decision: accept | reject, ownerHash }: a server an
//                                                agent pointed at the owner's secrets, as the person saw it
//                                                (mcp-server-owner-gate.mjs; 409 MCP_SERVER_OWNER_CHANGED when
//                                                it changed since). Accept: it connects. Reject: it is switched
//                                                off and no longer names their secrets
//   PUT    /api/settings/mcp-servers/agent-access  { manage?, stdio? }: the owner's switches
//                                                "Agents may manage MCP servers" and "Agents may add
//                                                local (stdio) servers" (mcp-agent-access.mjs); answers both

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { MCP_ERRORS, McpServerError } from '../services/mcp-server-registry.mjs';
import { McpPackageError } from '../services/mcp-package-spec.mjs';

export const MCP_SERVER_ROUTE_PATHS = Object.freeze({
  list: '/api/settings/mcp-servers',
  one: '/api/settings/mcp-servers/:name',
  test: '/api/settings/mcp-servers/:name/test',
  acceptTools: '/api/settings/mcp-servers/:name/accept-tools',
  packageInstall: '/api/settings/mcp-servers/:name/package/install',
  packageConfirm: '/api/settings/mcp-servers/:name/package/confirm',
  packageCheckNote: '/api/settings/mcp-servers/:name/package/check-note',
  logs: '/api/settings/mcp-servers/:name/logs',
  owner: '/api/settings/mcp-servers/:name/owner',
  agentAccess: '/api/settings/mcp-servers/agent-access',
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {object} app      express app (or a test double)
 * @param {object} options
 * @param {Function} options.auth
 * @param {Function} options.registry   () => the registry, made on first use (null without a database)
 * @param {Function} [options.gateway]   () => the running MCP gateway (health, Test), or null
 * @param {Function} [options.testGateway]   () => a gateway that does not listen, for a Test while none runs (closed after it), or null
 * @param {object} [options.remoteRelayInbound]
 */
function routeKit({ registry, gateway = () => null, remoteRelayInbound = null, logger = console } = {}) {
  const currentGateway = () => (typeof gateway === 'function' ? gateway() : null);
  // An edited or deleted server's upstream sessions end and its health starts again.
  const dropped = (name) => { try { currentGateway()?.dropServer(name); } catch {} };

  function store() {
    const service = typeof registry === 'function' ? registry() : null;
    if (!service) throw new McpServerError(MCP_ERRORS.unavailable, 'MCP servers are not available on this relay.', 503);
    return service;
  }

  function handle(what, run) {
    return async (req, res) => {
      const request = readRemoteRelayRequest(req, remoteRelayInbound || {});
      if (notPerson(req, request)) {
        res.status(403).json({ ok: false, error: 'MCP servers are set by this relay\'s user in Settings.', code: REMOTE_RELAY_ERROR_CODES.forbidden });
        return;
      }
      try {
        const { status = 200, body } = await run(req);
        res.status(status).json(body);
      } catch (error) {
        if (error instanceof McpServerError || error instanceof McpPackageError) {
          res.status(error.status).json({ ok: false, error: error.message, code: error.code, details: error.details });
          return;
        }
        // Only a code: an error's text may quote what was sent.
        try { logger?.warn?.(`[mcp-servers] ${what} failed: ${String(error?.code || error?.name || 'error')}`); } catch {}
        res.status(500).json({ ok: false, error: 'The change failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      }
    };
  }

  const body = (req) => {
    if (!isPlainObject(req.body)) throw new McpServerError(MCP_ERRORS.invalid, 'Send the server as a JSON object.', 400, { field: 'body' });
    return req.body;
  };

  return { currentGateway, dropped, store, handle, body };
}

export function registerMcpServerRoutes(app, options = {}) {
  const { auth, testGateway = () => null, agentAccess = () => null } = options;
  const { currentGateway, dropped, store, handle, body } = routeKit(options);
  const access = () => (typeof agentAccess === 'function' ? agentAccess() : null);

  app.get(MCP_SERVER_ROUTE_PATHS.list, auth, handle('list', () => {
    const health = currentGateway();
    const servers = store().list().map((server) => ({ ...server, health: health ? health.health(server.name) : null }));
    return { body: { ok: true, servers, agentAccess: access()?.read() ?? null } };
  }));

  app.post(MCP_SERVER_ROUTE_PATHS.list, auth, handle('create', (req) => ({ status: 201, body: { ok: true, server: store().create(body(req)) } })));

  app.patch(MCP_SERVER_ROUTE_PATHS.one, auth, handle('update', (req) => {
    const server = store().update(String(req.params.name || ''), body(req));
    dropped(server.name);
    return { body: { ok: true, server } };
  }));

  app.delete(MCP_SERVER_ROUTE_PATHS.one, auth, handle('delete', (req) => {
    const name = String(req.params.name || '');
    store().remove(name);
    dropped(name);
    return { body: { ok: true } };
  }));

  app.post(MCP_SERVER_ROUTE_PATHS.test, auth, handle('test', async (req) => {
    const name = String(req.params.name || '');
    // The registry's 404 for a name it does not have.
    store().get(name);
    // No server enabled: the gateway does not run, so a Test gets one that does not listen.
    const running = currentGateway();
    const service = running ?? (typeof testGateway === 'function' ? testGateway() : null);
    if (!service) throw new McpServerError(MCP_ERRORS.unavailable, 'The MCP gateway is not running on this relay.', 503);
    try {
      const test = await service.test(name);
      if (!test) throw new McpServerError(MCP_ERRORS.notFound, 'No such MCP server on this relay.', 404);
      // The test noted the tools it saw: the server answers with them and what changed.
      return { body: { ok: true, test, server: { ...store().get(name), health: service.health(name) }, health: service.health(name), calls: service.calls(name) } };
    } finally {
      if (!running) await service.close();
    }
  }));

  // The person accepts the tools seen last; `toolsHash` is the set they looked
  // at (the Test's toolsHash, the server's tools.digest). Answers the server
  // with its tools compared again.
  app.post(MCP_SERVER_ROUTE_PATHS.acceptTools, auth, handle('accept-tools', (req) => {
    const { toolsHash } = body(req);
    return { body: { ok: true, server: store().acceptTools(String(req.params.name || ''), toolsHash) } };
  }));

  // The person decides on a server that waits for them, as they saw it (`ownerHash`: its ownerGate.hash).
  app.post(MCP_SERVER_ROUTE_PATHS.owner, auth, handle('owner', (req) => {
    const { decision, ownerHash } = body(req);
    const name = String(req.params.name || '');
    if (decision !== 'accept' && decision !== 'reject') throw new McpServerError(MCP_ERRORS.invalid, 'The decision is accept or reject.', 400, { field: 'decision' });
    const server = decision === 'accept' ? store().acceptOwner(name, ownerHash) : store().rejectOwner(name, ownerHash);
    dropped(server.name);
    return { body: { ok: true, server } };
  }));

  // The owner's switches for agents (person-only, like every route here).
  app.put(MCP_SERVER_ROUTE_PATHS.agentAccess, auth, handle('agent-access', (req) => {
    const service = access();
    if (!service) throw new McpServerError(MCP_ERRORS.unavailable, 'MCP servers are not available on this relay.', 503);
    try {
      return { body: { ok: true, agentAccess: service.write(body(req)) } };
    } catch (error) {
      if (error instanceof TypeError) throw new McpServerError(MCP_ERRORS.invalid, error.message, 400, { field: 'agentAccess' });
      throw error;
    }
  }));

  registerStdioRoutes(app, options);
}

/**
 * The stdio routes: the package's install, confirm and check note, and the
 * server's stderr log. Part of registerMcpServerRoutes, same options.
 */
function registerStdioRoutes(app, options) {
  const { auth, testGateway = () => null } = options;
  const { currentGateway, dropped, store, handle, body } = routeKit(options);

  // A package is installed before its server can be switched on, so while no
  // server is on the install goes through a gateway that does not listen.
  async function withGateway(run) {
    const live = currentGateway();
    const service = live ?? (typeof testGateway === 'function' ? testGateway() : null);
    if (!service) throw new McpServerError(MCP_ERRORS.unavailable, 'The MCP gateway is not running on this relay.', 503);
    try { return await run(service); } finally { if (!live) await service.close(); }
  }

  app.post(MCP_SERVER_ROUTE_PATHS.packageInstall, auth, handle('package-install', async (req) => {
    const name = String(req.params.name || '');
    const server = store().get(name);
    if (!server.package) throw new McpServerError(MCP_ERRORS.invalid, `MCP server ${name} runs no package.`, 400, { field: 'package' });
    const record = await withGateway((service) => service.packages().install(server.package));
    const updated = store().recordPackageInstall(name, record);
    dropped(name);
    return { body: { ok: true, server: updated } };
  }));

  app.post(MCP_SERVER_ROUTE_PATHS.packageConfirm, auth, handle('package-confirm', (req) => {
    const { integrity } = body(req);
    return { body: { ok: true, server: store().confirmPackage(String(req.params.name || ''), integrity) } };
  }));

  app.post(MCP_SERVER_ROUTE_PATHS.packageCheckNote, auth, handle('package-check-note', (req) => {
    const { note = null } = body(req);
    return { body: { ok: true, server: store().notePackageCheck(String(req.params.name || ''), note) } };
  }));

  app.get(MCP_SERVER_ROUTE_PATHS.logs, auth, handle('logs', (req) => {
    const name = String(req.params.name || '');
    store().get(name);
    const service = currentGateway();
    return { body: { ok: true, lines: service ? service.logs(name) : [] } };
  }));
}

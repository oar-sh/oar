'use strict';

// Remote relays API (plan §5.1, §5.4, §5.6): this relay's identity, the list
// of paired relays, adding/pairing, self settings and the single endpoint all
// agent tool calls converge on. Everything is behind `auth` — including the
// inbound pairing call, which another relay makes with a token that works here.
//
// No response carries a stored token: the registry's public views drop it, and
// the pairing service's answers never contain one.

import {
  REMOTE_RELAY_BROWSER_CALL_PATH,
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_INBOUND_KEY_PATH,
  REMOTE_RELAY_PEER_KEY_PATHS,
  REMOTE_RELAY_PIPELINE_FILE_PATHS,
  REMOTE_RELAY_PIPELINE_PEER_PATH,
  REMOTE_RELAY_PROJECT_PEER_PATHS,
  normalizeRemoteRelayPermission,
} from '../../shared/remote-relay-contract.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';
import { REMOTE_INBOUND_DISABLED_RESPONSE, readRemoteRelayRequest, remoteRelayInboundEnabled } from '../services/remote-relay-inbound.mjs';
import { currentPeerPairing, principalOf } from '../services/relay-principal.mjs';
import { createLocalRequestCheck, isCliOverLoopback } from '../services/request-boundary.mjs';
import { reportedTunnelBase } from '../services/oar-cli-url.mjs';
const AUTH_TERMINAL_ONLY_CODE = 'AUTH_TERMINAL_ONLY'; // auth-routes.mjs, the sign-in twin
import { createSessionToolGate } from '../services/session-tool-gate.mjs';
import { REMOTE_RELAY_NOTIFY_ACTION } from '../../shared/remote-relay-notify.mjs';
import { importRelayRefusal } from '../services/project-import.mjs';
import { createSessionProjectRefs } from '../services/session-project-ref.mjs';

/**
 * The conversation a relay_tool call acts for. A session's agent token (and
 * a step token) is bound to its conversation: a call that names another one
 * is refused (null), and one that names none acts for the token's. Every
 * other caller (the person, the cli token) names it in the body, as before.
 */
export function relayToolConversationOf(req) {
  const declared = String(req?.body?.conversationId ?? '').trim();
  const principal = principalOf(req);
  const bindsConversation = (principal?.kind === 'agent' && principal.agentKind === 's') || principal?.kind === 'step';
  if (!bindsConversation) return { conversationId: req?.body?.conversationId };
  const bound = String(principal.conversationId || '').trim();
  if (!bound || (declared && declared !== bound)) return null;
  return { conversationId: bound };
}

/** A step token's call is step_result on this relay or nothing: true to refuse. */
export function stepTokenRefusal(req) {
  if (principalOf(req)?.kind !== 'step') return false;
  const relay = String(req?.body?.args?.relay ?? '').trim().replace(/^@/, '').toLowerCase();
  return req?.body?.action !== 'step_result' || !['', 'this', 'self'].includes(relay);
}

// A paired relay's address for `oar relays`: scheme, host and path alone,
// never a user name, password, query or fragment an older entry kept.
function plainAddressOf(url) {
  try {
    const parsed = new URL(String(url ?? ''));
    return ['http:', 'https:'].includes(parsed.protocol) ? `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}` : '';
  } catch {
    return '';
  }
}

function sendResult(res, result, fallbackStatus = 400) {
  const { status, ...payload } = result || {};
  const code = Number.isInteger(status) ? status : (payload.ok === false ? fallbackStatus : 200);
  return res.status(code).json(payload);
}

function internalError(res, error, what) {
  return res.status(500).json({ error: `${what} failed: ${String(error?.message || error)}` });
}

export function registerRemoteRelayRoutes(app, deps) {
  const {
    auth,
    registry,
    pairing,
    // The remote action dispatcher: `{ dispatch({ conversationId, action, args, req }) →
    // Promise<{ status, body }>, inflight(conversationId) → number }`.
    dispatcher = null,
    // The inbound facts (remote-relay-inbound.mjs): which requests come from
    // another relay.
    remoteRelayInbound = null,
    // Peer keys (remote-relay-peer-keys.mjs): delivery, check, request, and
    // the owner's Renew, Revoke, confirm and the refusal notice.
    peerKeys = null,
    // Pipeline files for a paired relay (pipeline-file-copy.mjs): `peerStat`,
    // `peerOpen`.
    pipelineFileCopy = null,
    // The relay database: a session's agent token is refused for a tool its
    // stored selection has off (session-tool-gate.mjs).
    db = null,
    sessionToolRefusal = createSessionToolGate(db),
    // relay_tool notify (telegram-bot-notify.mjs): `{ call({ conversationId, args }) → Promise<{ status, body }> }`.
    botNotify = null,
    // Straight over loopback (request-boundary.mjs): GET /api/remote-relays/local-list.
    isTrulyLocalRequest = createLocalRequestCheck().isTrulyLocal,
    // The ready banner's data and the remote path: the tunnel address a
    // pairing code's link uses when no public URL is set.
    readyBanner = () => null,
    remotePath = '',
    logger = console,
  } = deps;
  // An import session's marker (session-project-ref.mjs): notify is refused there, as the dispatcher refuses its other actions.
  const projectRefs = db ? createSessionProjectRefs({ db, selfRelayId: () => registry?.instanceId?.() }) : null;

  function peerKeysUnavailable(res) {
    if (peerKeys) return false;
    res.status(503).json({ error: 'Peer keys are not available on this relay right now', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    return true;
  }

  // Static paths first: Express would otherwise hand them to /:id.

  // GET /api/relay/identity — who this relay is, for other relays' probes.
  app.get('/api/relay/identity', auth, (_req, res) => {
    res.json(registry.selfIdentity());
  });

  app.get('/api/remote-relays', auth, (_req, res) => {
    res.json({
      relays: registry.listPublic(),
      // Relays that added this one one way and hold an inbound-only key:
      // never called from here, shown in Settings → Relays with Remove.
      inbound: registry.listInboundPublic?.() || [],
      self: registry.selfPayload(),
    });
  });

  // `oar relays` (a tray reads `oar relays --json`): the cli agent token
  // straight over loopback only; every other caller is refused, the person
  // included (their list is GET /api/remote-relays). Built field by field:
  // no token, key or secret of any relay.
  app.get('/api/remote-relays/local-list', auth, (req, res) => {
    if (!isCliOverLoopback(principalOf(req), req, { isTrulyLocal: isTrulyLocalRequest })) {
      return res.status(403).json({ error: 'Only the oar command on this machine lists the paired relays here; the web UI has Settings → Relays.' });
    }
    const relays = (registry.listPublic() || []).filter((relay) => !relay?.inboundOnly).map((relay) => ({
      name: String(relay?.name ?? ''),
      url: plainAddressOf(relay?.url),
      online: relay?.lastStatus === 'online',
      lastSeenAt: typeof relay?.lastSeenAt === 'string' ? relay.lastSeenAt : null,
    }));
    res.json({ relays });
  });

  // Workers ask at start whether to register the relay_tool at all:
  // when a relay is paired (`count`), when this relay's own sessions are
  // open to its agents (`localEnabled`, the local target), or when its owner
  // lets agents use the browsers linked to it and one is (`browser`).
  app.get('/api/remote-relays/summary', auth, (_req, res) => {
    const relays = registry.listPublic();
    let browser = false;
    try {
      browser = dispatcher?.browserOffered?.() === true;
    } catch {}
    res.json({
      count: relays.length,
      online: relays.filter((relay) => relay.lastStatus === 'online').length,
      localEnabled: registry.getAgentSessionsSettings?.().enabled === true,
      browser,
    });
  });

  // The Grok inactivity hold asks whether a tool call is still running.
  app.get('/api/remote-relays/inflight', auth, (req, res) => {
    const conversationId = String(req.query?.conversationId || '').trim();
    let inflight = 0;
    try {
      inflight = Number(dispatcher?.inflight?.(conversationId)) || 0;
    } catch {}
    res.json({ inflight });
  });

  // POST /api/remote-relays — add a relay from a pasted link (and pair back).
  app.post('/api/remote-relays', auth, async (req, res) => {
    try {
      // The page's own origin (through the trust-proxy setting): pasting
      // this relay's address is refused before any probe.
      const host = typeof req.get === 'function' ? req.get('host') : req.headers?.host;
      const requestOrigin = req.protocol && host ? `${req.protocol}://${host}` : '';
      sendResult(res, await pairing.addFromLink(req.body || {}, { requestOrigin }));
    } catch (error) {
      internalError(res, error, 'Adding the remote relay');
    }
  });

  // ─── Peer keys ────────────────────────────────────────────────────────────
  // Static paths, before /:id.

  // POST /api/remote-relays/peer-key — a paired relay delivers a key it made
  // for this relay `{ issuer, seq, key, proof? }`; kept only after the check
  // at that relay's stored address agrees.
  app.post(REMOTE_RELAY_PEER_KEY_PATHS.deliver, auth, async (req, res) => {
    if (peerKeysUnavailable(res)) return;
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await peerKeys.handleDelivery(principalOf(req), req.body || {});
      res.status(result.status).json(result.body);
    } catch (error) {
      internalError(res, error, 'The key delivery');
    }
  });

  // GET /api/remote-relays/peer-key/check — the holder of a key just
  // delivered asks, with that key, who issued it to whom.
  app.get(REMOTE_RELAY_PEER_KEY_PATHS.check, auth, (req, res) => {
    if (peerKeysUnavailable(res)) return;
    res.setHeader('Cache-Control', 'no-store');
    const result = peerKeys.handleCheck(principalOf(req));
    res.status(result.status).json(result.body);
  });

  // POST /api/remote-relays/peer-key/request — a paired relay asks for a
  // (new) key; it is delivered to that relay's stored address, never here.
  app.post(REMOTE_RELAY_PEER_KEY_PATHS.request, auth, async (req, res) => {
    if (peerKeysUnavailable(res)) return;
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await peerKeys.handleRequest(principalOf(req), req.body || {});
      res.status(result.status).json(result.body);
    } catch (error) {
      internalError(res, error, 'The key request');
    }
  });

  // POST /api/remote-relays/peer-key/inbound — a relay that adds this one
  // one way asks, with the owner token from this relay's pairing link, for a
  // key of its own: it is listed here as inbound only (never called), and
  // the key is in the answer. Person-only in the route policy: an agent
  // token or a paired relay's key gets 403.
  app.post(REMOTE_RELAY_INBOUND_KEY_PATH, auth, (req, res) => {
    if (peerKeysUnavailable(res)) return;
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = peerKeys.mintInbound(principalOf(req), req.body || {});
      res.status(result.status).json(result.body);
    } catch (error) {
      internalError(res, error, 'The inbound-only key');
    }
  });

  // POST /api/remote-relays/pair — another relay introduces itself.
  app.post('/api/remote-relays/pair', auth, async (req, res) => {
    try {
      sendResult(res, await pairing.acceptPairing(req.body || {}, principalOf(req)));
    } catch (error) {
      internalError(res, error, 'Pairing');
    }
  });

  // `oar url --pair`: the cli agent token, straight over loopback, gets this
  // relay's address with a pairing code for another relay's Add a relay. The
  // address is the public URL set in Settings → Relays, else the tunnel's;
  // never one from the request's headers. A new code replaces the open one.
  app.post('/api/remote-relays/pair-codes/terminal', auth, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const principal = principalOf(req);
    if (principal?.kind === 'owner' || principal?.kind === 'browser') {
      return res.status(403).json({ error: 'Pairing codes are for the oar command on the relay\'s host (oar url --pair). In the web UI, add the other relay with its link in Settings → Relays.', code: AUTH_TERMINAL_ONLY_CODE });
    }
    if (!isCliOverLoopback(principal, req, { isTrulyLocal: isTrulyLocalRequest })) {
      logger?.warn?.('[remote-relays] a pairing code was refused: not the oar command straight over loopback.');
      return res.status(403).json({ error: 'Only the oar command, straight over loopback with no proxy in between, makes pairing codes (oar url --pair).', code: AUTH_ERROR_CODES.personRequired });
    }
    const pairCodes = pairing?.pairCodes;
    if (!pairCodes) return res.status(503).json({ error: 'Pairing codes are unavailable' });
    const address = pairCodeAddress();
    if (!address) {
      return res.status(409).json({ error: 'This relay has no address another relay reaches: set its public URL in Settings → Relays, or start a tunnel.', code: 'no-address' });
    }
    const minted = pairCodes.mint();
    if (minted.limited) {
      res.setHeader('Retry-After', String(minted.retryAfterSeconds));
      logger?.warn?.('[remote-relays] a pairing code was refused: more than 3 in 10 minutes.');
      return res.status(429).json({ error: `At most 3 pairing codes in 10 minutes. Try again in ${minted.retryAfterSeconds} s.`, retryAfterSeconds: minted.retryAfterSeconds });
    }
    logger?.log?.(`[remote-relays] a pairing code was made by the oar command (single use, until ${minted.expiresAt})`);
    const url = new URL(address);
    url.searchParams.set('token', minted.code);
    res.json({ url: url.href, expiresAt: minted.expiresAt });
  });

  function pairCodeAddress() {
    const publicUrl = String(registry.getSelfSettings?.()?.publicUrl || '').trim();
    if (publicUrl) return publicUrl;
    try {
      return reportedTunnelBase({ readyBanner: readyBanner(), remotePath });
    } catch {
      return '';
    }
  }

  // POST /api/remote-relays/tool — every provider adapter's relay_tool call.
  app.post('/api/remote-relays/tool', auth, async (req, res) => {
    if (!dispatcher) return res.status(503).json({ error: 'Remote relay dispatcher unavailable' });
    // The tool acts for one of this relay's conversations: another relay
    // never calls it (it would act, or subscribe, for a conversation it does
    // not host). Its agents reach this relay through the routes it calls.
    if (readRemoteRelayRequest(req, remoteRelayInbound).remote) {
      return res.status(403).json({
        error: 'The relay_tool of this relay is for its own sessions; another relay cannot call it.',
        code: REMOTE_RELAY_ERROR_CODES.forbidden,
      });
    }
    if (stepTokenRefusal(req)) {
      return res.status(403).json({
        error: 'A step token reports this session\'s step_result to this relay and does nothing else.',
        code: REMOTE_RELAY_ERROR_CODES.forbidden,
      });
    }
    const target = relayToolConversationOf(req);
    if (!target) {
      return res.status(403).json({
        error: 'This agent token belongs to another session: relay_tool acts only for the session the token was made for.',
        code: AUTH_ERROR_CODES.conversationMismatch,
      });
    }
    const switchedOff = sessionToolRefusal(req, 'relay_tool');
    if (switchedOff) return res.status(switchedOff.status).json(switchedOff.body);
    // A worker that gives up on the call (turn stopped, worker gone) closes
    // the request: withdraw its approval card and stop waiting for the reply.
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    try {
      // notify goes to the Telegram bots (telegram-bot-notify.mjs), never to
      // another relay, for the session the token is bound to (never a body field).
      const notify = req.body?.action === REMOTE_RELAY_NOTIFY_ACTION && botNotify;
      const result = notify
        ? (await importRelayRefusal({ projectRefs, registry }, target.conversationId, REMOTE_RELAY_NOTIFY_ACTION, req.body?.args || {}))
          || await botNotify.call({ conversationId: target.conversationId, args: req.body?.args || {} })
        : await dispatcher.dispatch({
          conversationId: target.conversationId,
          action: req.body?.action,
          args: req.body?.args || {},
          req,
          signal: controller.signal,
        });
      if (controller.signal.aborted) return;
      res.status(Number.isInteger(result?.status) ? result.status : 200).json(result?.body ?? {});
    } catch (error) {
      internalError(res, error, 'The remote relay call');
    }
  });

  // POST /api/remote-projects/… — a paired relay's agent works on this
  // relay's projects (project-peer.mjs): only with a current pairing's key.
  for (const [action, path] of Object.entries(REMOTE_RELAY_PROJECT_PEER_PATHS)) {
    app.post(path, auth, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!dispatcher?.projectPeer) {
        return res.status(503).json({ ok: false, error: 'The project tracker is not available on this relay right now', code: REMOTE_RELAY_ERROR_CODES.unsupported });
      }
      try {
        const result = await dispatcher.projectPeer({ action, req, inbound: remoteRelayInbound });
        res.status(result.status).json(result.body);
      } catch (error) {
        internalError(res, error, 'The project call');
      }
    });
  }

  // POST /api/remote-pipelines/call — a paired relay's agent works on this
  // relay's pipelines (pipeline-tool.mjs peer): only with a current
  // pairing's key; the calling relay asked its owner for the rights.
  app.post(REMOTE_RELAY_PIPELINE_PEER_PATH, auth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!dispatcher?.pipelinePeer) {
      return res.status(503).json({ ok: false, error: 'Pipelines are not available on this relay right now', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    }
    // A caller that hangs up stops a run_pipeline's wait.
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    try {
      const result = await dispatcher.pipelinePeer({ req, inbound: remoteRelayInbound, signal: controller.signal });
      if (controller.signal.aborted) return;
      res.status(result.status).json(result.body);
    } catch (error) {
      internalError(res, error, 'The pipeline call');
    }
  });

  // A file of a pipeline run for a paired relay that runs a step of it, or
  // whose run a step here works for (pipeline-file-copy.mjs): its size and
  // sha256, then its bytes. Only with a current pairing's key, and only for a
  // relay this one gives full permission: the bytes are this relay's files.
  function pipelineFileCaller(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (!pipelineFileCopy) {
      res.status(503).json({ ok: false, error: 'Pipeline files are not available on this relay right now', code: REMOTE_RELAY_ERROR_CODES.unsupported });
      return null;
    }
    const pairing = currentPeerPairing(registry, principalOf(req));
    if (!pairing) {
      res.status(403).json({ ok: false, code: REMOTE_RELAY_ERROR_CODES.peerKeyRequired, error: 'This route takes calls only with the key of a current pairing with this relay. Nothing was read.' });
      return null;
    }
    if (!remoteRelayInboundEnabled(remoteRelayInbound)) {
      res.status(403).json({ ok: false, ...REMOTE_INBOUND_DISABLED_RESPONSE });
      return null;
    }
    const permission = normalizeRemoteRelayPermission(pairing.entry?.permission);
    if (permission !== 'full') {
      res.status(403).json({ ok: false, code: REMOTE_RELAY_ERROR_CODES.forbidden, error: `This relay gives yours the permission "${permission}"; pipeline files need "full". Nothing was read.`, permission, needed: 'full' });
      return null;
    }
    return pairing.relayId;
  }

  app.post(REMOTE_RELAY_PIPELINE_FILE_PATHS.stat, auth, async (req, res) => {
    const caller = pipelineFileCaller(req, res);
    if (!caller) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
      const result = await pipelineFileCopy.peerStat({ caller, run: body.run, fileId: body.fileId, path: body.path });
      res.status(result.status).json(result.body);
    } catch (error) {
      internalError(res, error, 'The pipeline file stat');
    }
  });

  app.get(REMOTE_RELAY_PIPELINE_FILE_PATHS.content, auth, async (req, res) => {
    const caller = pipelineFileCaller(req, res);
    if (!caller) return;
    const one = (value) => (typeof value === 'string' ? value : '');
    let result;
    try {
      result = await pipelineFileCopy.peerOpen({ caller, run: one(req.query?.run), fileId: one(req.query?.fileId), path: one(req.query?.path), sha256: one(req.query?.sha256) });
    } catch (error) {
      return internalError(res, error, 'The pipeline file read');
    }
    if (!result.stream) return res.status(result.status).json(result.body);
    res.status(200);
    res.setHeader('Content-Type', result.mime);
    res.setHeader('Content-Length', String(result.bytes));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.on('close', () => result.stream.destroy());
    result.stream.on('error', () => res.destroy());
    result.stream.pipe(res);
  });

  // POST /api/remote-browser/call — a paired relay's agent calls a browser
  // linked to this relay (browser-link-tool.mjs): only with a current
  // pairing's key, for a relay the owner lets use them. A request that goes
  // away cancels the call.
  app.post(REMOTE_RELAY_BROWSER_CALL_PATH, auth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!dispatcher?.browserPeer) {
      return res.status(503).json({ ok: false, error: 'Linked browsers are not available on this relay right now', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    }
    const controller = new AbortController();
    const cancel = () => {
      if (!res.writableEnded && !res.writableFinished) controller.abort();
    };
    res.on('close', cancel);
    try {
      const result = await dispatcher.browserPeer({ req, inbound: remoteRelayInbound, signal: controller.signal });
      if (!res.writableEnded && !controller.signal.aborted) res.status(result.status).json(result.body);
    } catch (error) {
      if (!controller.signal.aborted) internalError(res, error, 'The browser call');
    } finally {
      res.off?.('close', cancel);
    }
  });

  app.get('/api/settings/remote-relays', auth, (_req, res) => {
    res.json(registry.getSelfSettings());
  });

  app.post('/api/settings/remote-relays', auth, (req, res) => {
    sendResult(res, registry.setSelfSettings(req.body || {}));
  });

  // Agent sessions: whether this relay's agents may start and use sessions on
  // it, and the longest wait of one tool call. POST takes
  // `{ enabled?, maxWaitSeconds? }` and answers the GET shape plus `ok`.
  app.get('/api/settings/agent-sessions', auth, (_req, res) => {
    res.json(registry.getAgentSessionsSettings());
  });

  app.post('/api/settings/agent-sessions', auth, (req, res) => {
    sendResult(res, registry.setAgentSessionsSettings(req.body || {}));
  });

  // PATCH /api/remote-relays/:id — { permission, url, token, tokenMode }.
  app.patch('/api/remote-relays/:id', auth, (req, res) => {
    sendResult(res, registry.update(req.params?.id, req.body || {}));
  });

  // DELETE /api/remote-relays/:id — local only; the other side keeps its entry.
  app.delete('/api/remote-relays/:id', auth, (req, res) => {
    sendResult(res, registry.remove(req.params?.id), 404);
  });

  app.post('/api/remote-relays/:id/check', auth, async (req, res) => {
    try {
      const relay = await registry.check(req.params?.id);
      if (!relay) return res.status(404).json({ error: 'Unknown remote relay' });
      res.json({ ok: true, relay });
    } catch (error) {
      internalError(res, error, 'The check');
    }
  });

  // POST /api/remote-relays/:id/repair — one click: probe the stored
  // address, pair back without rewriting the entry, keys both ways. A relay
  // below protocol 2, or one that refuses the stored credential, answers
  // `needsLink: true` (paste its pairing link, as for Add a relay).
  app.post('/api/remote-relays/:id/repair', auth, async (req, res) => {
    try {
      sendResult(res, await pairing.repair(req.params?.id, { confirmIdentity: req.body?.confirmIdentity === true }), 400);
    } catch (error) {
      internalError(res, error, 'Re-pair');
    }
  });

  app.post('/api/remote-relays/:id/renew-key', auth, async (req, res) => {
    if (peerKeysUnavailable(res)) return;
    try {
      const result = await peerKeys.renew(req.params?.id);
      sendResult(res, result.ok ? { ok: true, relay: registry.publicOf(registry.get(req.params?.id)) } : { ...result, status: result.status || 409 });
    } catch (error) {
      internalError(res, error, 'Renew key');
    }
  });

  app.post('/api/remote-relays/:id/revoke-key', auth, (req, res) => {
    if (peerKeysUnavailable(res)) return;
    const result = peerKeys.revoke(req.params?.id);
    sendResult(res, result.ok ? { ok: true, relay: registry.publicOf(registry.get(req.params?.id)) } : result, 404);
  });

  // The owner confirms a held identity change (new address or relay id):
  // the pinned fields follow, and keys can be issued again.
  app.post('/api/remote-relays/:id/confirm-identity', auth, async (req, res) => {
    if (peerKeysUnavailable(res)) return;
    const result = peerKeys.confirmIdentity(req.params?.id);
    if (!result.ok) return sendResult(res, result, 404);
    res.json({ ok: true, relay: registry.publicOf(registry.get(req.params?.id)) });
  });

  app.post('/api/remote-relays/:id/refusal-notice/dismiss', auth, (req, res) => {
    if (peerKeysUnavailable(res)) return;
    sendResult(res, peerKeys.dismissRefusalNotice(req.params?.id), 404);
  });
}

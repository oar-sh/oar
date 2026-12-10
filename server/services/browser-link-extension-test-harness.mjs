'use strict';

// Test harness for the browser link (not shipped: *-test-harness.mjs): a
// fake browser extension that speaks the socket's frames over a real `ws`
// client with an extension's Origin, a loopback HTTP server for the
// service's socket, a manual clock for its timers, and a pairing shortcut.
//
//   const relay = await startBrowserLinkTestRelay({ db });
//   const { key } = pairFakeExtension(relay.service);
//   const ext = await startFakeExtension({ url: relay.socketUrl, key, onCall: (call) => ({ ok: true, result: 1 }) });
//   await ext.welcome;            // the verified welcome (null if refused)
//   const { code } = await closedWithin(ext);     // its close, or an error within 5 s
//   await untilDetached(relay.service, linkId);  // the relay's side has let go too
//
// Every value here is made up for tests; nothing reads a real browser.

import http from 'node:http';
import Database from 'better-sqlite3';
import WebSocket from 'ws';

import { migrateBrowserLinks } from '../migrations/0051-browser-links.mjs';
import { createBrowserLinkService } from './browser-link-service.mjs';
import { browserLinkKeyHash, extensionProof, newBrowserLinkNonce, relayProof } from './browser-link-crypto.mjs';
import {
  BROWSER_LINK_PROTOCOL_VERSION,
  BROWSER_LINK_SOCKET_PATH,
  extensionOrigin,
} from '../../shared/browser-link-protocol.mjs';

export const FAKE_EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
export const OTHER_FAKE_EXTENSION_ID = 'ponmlkjihgfedcbaponmlkjihgfedcba';
export const FAKE_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

/**
 * A clock and timers the test moves by hand: `advance(ms)` runs every timer
 * that falls due, in order. Pass `timers` and `now` to createBrowserLinkService.
 */
export function createManualTimers(startMs = Date.parse('2026-12-01T10:00:00.000Z')) {
  let current = startMs;
  let seq = 0;
  const due = new Map();
  const timers = {
    setTimeout(fn, ms) {
      seq += 1;
      const id = seq;
      due.set(id, { at: current + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      due.delete(id);
    },
  };
  function advance(ms) {
    const until = current + ms;
    for (;;) {
      let next = null;
      for (const [id, entry] of due) {
        if (entry.at <= until && (!next || entry.at < next.entry.at || (entry.at === next.entry.at && id < next.id))) next = { id, entry };
      }
      if (!next) break;
      due.delete(next.id);
      current = Math.max(current, next.entry.at);
      next.entry.fn();
    }
    current = until;
  }
  return { timers, now: () => current, advance, pending: () => due.size };
}

/** A new link for the fake extension, made the way Settings and the extension make it. */
export function pairFakeExtension(service, { extensionId = FAKE_EXTENSION_ID, label = 'Test browser', userAgent = FAKE_USER_AGENT } = {}) {
  const { code } = service.createPairingCode();
  const result = service.pair({ code, extensionId, label, userAgent });
  if (!result.ok) throw new Error(`pairing failed: ${result.code}`);
  return { key: result.key, linkId: result.linkId };
}

/**
 * The service on a loopback HTTP server of its own, with an in-memory
 * database unless one is given. `serviceOptions` go to createBrowserLinkService.
 */
export async function startBrowserLinkTestRelay({ db = null, pathPrefix = '', serviceOptions = {} } = {}) {
  const database = db || new Database(':memory:');
  if (!db) migrateBrowserLinks(database);
  const service = createBrowserLinkService({
    db: database,
    pathPrefix,
    relayIdentity: () => ({ id: 'relay-a-id', name: 'relay A' }),
    logger: { log() {}, warn() {} },
    ...serviceOptions,
  });
  const server = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  service.attach(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    db: database,
    service,
    server,
    port,
    socketUrl: `ws://127.0.0.1:${port}${pathPrefix}${BROWSER_LINK_SOCKET_PATH}`,
    async close() {
      service.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * A fake extension on the socket. `hello` is merged into the hello frame
 * (`{ proof: '…' }` for a wrong one, `{ key: '…' }` for a refused one);
 * `autoHello: false` sends none. `onCall(frame)` answers each `call` frame
 * with `{ ok, result | code, error }` (or nothing: the test answers with
 * `ext.result(...)` itself).
 */
export function startFakeExtension({
  url,
  key = '',
  extensionId = FAKE_EXTENSION_ID,
  origin = extensionOrigin(extensionId),
  hello = {},
  autoHello = true,
  version = '1.0.0',
  userAgent = FAKE_USER_AGENT,
  onCall = null,
  headers = {},
} = {}) {
  const keyHash = key ? browserLinkKeyHash(key) : '';
  const extNonce = newBrowserLinkNonce();
  const frames = [];
  const calls = [];
  const cancels = [];
  const waiters = [];
  let welcomeVerified = false;
  const ws = new WebSocket(url, { origin: origin || undefined, headers });

  let resolveWelcome;
  const welcome = new Promise((resolve) => { resolveWelcome = resolve; });
  const closed = new Promise((resolve) => {
    ws.on('close', (code, reason) => {
      resolveWelcome(null);
      resolve({ code, reason: String(reason || '') });
    });
  });
  const opened = new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('unexpected-response', (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { statusCode: res.statusCode })));
    ws.on('error', reject);
  });
  opened.catch(() => {});

  function send(frame) {
    ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  ws.on('message', (data) => {
    let frame;
    try { frame = JSON.parse(String(data)); } catch { return; }
    frames.push(frame);
    for (const waiter of [...waiters]) {
      if (waiter.type === frame.type) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(frame);
      }
    }
    if (frame.type === 'challenge' && autoHello) {
      send({
        type: 'hello',
        protocol: BROWSER_LINK_PROTOCOL_VERSION,
        nonce: extNonce,
        proof: keyHash ? extensionProof(keyHash, frame.nonce) : '',
        extension: { id: extensionId, version },
        browser: { product: 'Chrome/130.0.0.0', userAgent },
        ...hello,
      });
    } else if (frame.type === 'welcome') {
      welcomeVerified = !!keyHash && frame.proof === relayProof(keyHash, extNonce);
      resolveWelcome(frame);
    } else if (frame.type === 'call') {
      calls.push(frame);
      if (typeof onCall === 'function') {
        Promise.resolve(onCall(frame)).then((answer) => {
          if (answer && ws.readyState === WebSocket.OPEN) send({ type: 'result', id: frame.id, ...answer });
        }).catch(() => {});
      }
    } else if (frame.type === 'cancel') {
      cancels.push(frame);
    }
  });

  return {
    ws,
    opened,
    welcome,
    closed,
    frames,
    calls,
    cancels,
    extensionNonce: extNonce,
    welcomeVerified: () => welcomeVerified,
    /** The next frame of a type that has not arrived yet. */
    next: (type) => new Promise((resolve) => waiters.push({ type, resolve })),
    send,
    sendState: (tabs) => send({ type: 'state', tabs }),
    ping: () => send({ type: 'ping' }),
    result: (id, answer) => send({ type: 'result', id, ...answer }),
    bye: () => send({ type: 'bye' }),
    close: () => { try { ws.close(); } catch {} return closed; },
  };
}

/**
 * Waits until the relay no longer holds a socket for the link. The fake
 * extension's `close()` and `closed` settle when its own side has closed;
 * the relay's side may close after that (it does on Windows), so a test that
 * reads the relay's state after a close waits here first. Real time, at most
 * `timeoutMs`, whatever clock the service runs on.
 */
export async function untilDetached(service, linkId, { timeoutMs = 5_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (service.tabsOf(linkId) !== null) {
    if (Date.now() >= deadline) throw new Error(`link ${linkId} still has a socket after ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * The fake extension's close (`{ code, reason }`), or the test's own error
 * after `timeoutMs` of real time: a socket the relay should have closed but
 * kept open fails here, not at node's test timeout.
 */
export async function closedWithin(ext, { timeoutMs = 5_000 } = {}) {
  let timer = null;
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`the socket is still open after ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([ext.closed, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** One shared tab, as the extension's `state` frame carries it. */
export function fakeTab(tabId, overrides = {}) {
  return {
    tabId,
    url: `https://example.com/page-${tabId}`,
    title: `Example page ${tabId}`,
    site: 'example.com',
    mode: 'look',
    paused: false,
    expiresAt: null,
    ...overrides,
  };
}

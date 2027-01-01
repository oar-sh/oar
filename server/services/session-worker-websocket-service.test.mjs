import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import {
  WORKER_SOCKET_LIVENESS_MAX_SILENCE_MS,
  createSessionWorkerWebSocketService,
} from './session-worker-websocket-service.mjs';

let lastWss = null;

class FakeWebSocketServer extends EventEmitter {
  constructor() {
    super();
    this.closeCalls = 0;
    this.sockets = [];
    lastWss = this;
  }

  handleUpgrade(_req, _socket, _head, done) {
    const ws = new FakeSocket();
    this.sockets.push(ws);
    done(ws);
  }

  close() {
    this.closeCalls += 1;
  }
}

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.OPEN = 1;
    this.readyState = 1;
    this.sent = [];
    this.closeCalls = 0;
  }

  send(payload) {
    this.sent.push(String(payload));
  }

  close() {
    this.closeCalls += 1;
    this.readyState = 3;
  }
}

test('worker websocket service authenticates upgrade requests', () => {
  const httpServer = new EventEmitter();
  const rawSocket = {
    wrote: '',
    destroyed: false,
    write(value) { this.wrote += String(value); },
    destroy() { this.destroyed = true; },
  };
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
  });

  const handled = service.handleUpgrade(
    { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer wrong' } },
    rawSocket,
    Buffer.alloc(0),
  );
  assert.equal(handled, true);
  assert.match(rawSocket.wrote, /401 Unauthorized/);
  assert.equal(rawSocket.destroyed, true);
});

test('worker websocket service accepts both root and prefixed worker websocket paths', () => {
  const httpServer = new EventEmitter();
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    pathPrefix: '/cpr2',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
  });

  const rootHandled = service.handleUpgrade(
    { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );
  const prefixedHandled = service.handleUpgrade(
    { url: '/cpr2/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );

  assert.equal(rootHandled, true);
  assert.equal(prefixedHandled, true);
  // platform-agnostic: these are HTTP route paths, not filesystem paths — a URL
  // prefix is joined with '/' on every platform, never with the host separator.
  assert.deepEqual(service.status().acceptedPaths, ['/api/session-worker/ws', '/cpr2/api/session-worker/ws']);
});

test('worker websocket service notifies connected clients on queue changes', async () => {
  const httpServer = new EventEmitter();
  let pendingCount = 0;
  let touchCalls = 0;
  let requestCalls = 0;
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount, processingCount: 0, parkedCount: 0 }),
    touchCli: () => { touchCalls += 1; },
    requestWork: async ({ sessionId }) => {
      requestCalls += 1;
      return {
        message: {
          id: 'm1',
          conversationId: 'c1',
          ownerSessionId: sessionId,
        },
      };
    },
  });

  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws?sessionId=sdk-1&pid=99', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );

  assert.equal(service.status().connectedCount, 1);
  const socket = lastWss?.sockets?.[0] || null;
  assert.ok(socket);
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'test' }));
  await new Promise((resolve) => setImmediate(resolve));
  pendingCount = 3;
  const event = service.emitQueueChanged('test');
  assert.equal(event.pendingCount, 3);
  assert.equal(touchCalls >= 1, true);
  assert.equal(requestCalls >= 1, true);
  assert.equal(socket.sent.some((payload) => payload.includes('"type":"queue.deliver"')), true);
  service.stop();
});

test('worker websocket service uses session identity from ready payload', async () => {
  const httpServer = new EventEmitter();
  let requestSessionId = null;
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    requestWork: async ({ sessionId }) => {
      requestSessionId = sessionId;
      return {
        message: {
          id: 'm-ready',
          conversationId: 'c-ready',
          ownerSessionId: sessionId,
        },
      };
    },
  });

  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );

  const socket = lastWss?.sockets?.[0] || null;
  assert.ok(socket);
  socket.emit('message', JSON.stringify({ type: 'worker.ready', sessionId: 'sdk-ready', pid: 123 }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(requestSessionId, 'sdk-ready');
  assert.equal(socket.sent.some((payload) => payload.includes('"type":"queue.deliver"')), true);
  service.stop();
});

test('worker websocket service treats hello as readiness for delivery', async () => {
  const httpServer = new EventEmitter();
  let requestSessionId = null;
  let requestPid = null;
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    requestWork: async ({ sessionId, pid }) => {
      requestSessionId = sessionId;
      requestPid = pid;
      return {
        message: {
          id: 'm-hello',
          conversationId: 'c-hello',
          ownerSessionId: sessionId,
        },
      };
    },
  });

  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );

  const socket = lastWss?.sockets?.[0] || null;
  assert.ok(socket);
  socket.emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'sdk-hello', pid: 456 }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(requestSessionId, 'sdk-hello');
  assert.equal(requestPid, 456);
  assert.equal(socket.sent.some((payload) => payload.includes('"type":"queue.deliver"')), true);
  service.stop();
});

test('worker websocket service records websocket heartbeat pings', async () => {
  const httpServer = new EventEmitter();
  const heartbeats = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    noteWorkerHeartbeat: (sessionId, details) => {
      heartbeats.push({ sessionId, details });
    },
  });

  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );

  const socket = lastWss?.sockets?.[0] || null;
  assert.ok(socket);
  socket.emit('message', JSON.stringify({ type: 'worker.ping', sessionId: 'sdk-ping', pid: 789, reason: 'readiness-refresh' }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(heartbeats.length, 1);
  assert.equal(heartbeats[0].sessionId, 'sdk-ping');
  assert.equal(heartbeats[0].details.pid, 789);
  assert.equal(socket.sent.some((payload) => payload.includes('"type":"server.pong"')), true);
  service.stop();
});

test('worker websocket service preserves readiness and closes on delivery send failure', async () => {
  const httpServer = new EventEmitter();
  let requestCalls = 0;
  const sendFailures = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    requestWork: async ({ sessionId }) => {
      requestCalls += 1;
      return {
        message: {
          id: `m-fail-${requestCalls}`,
          conversationId: 'c-fail',
          ownerSessionId: sessionId,
        },
      };
    },
    onDeliverySendFailed: async (details) => {
      sendFailures.push(details);
    },
    logger: { warn: () => {}, debug: () => {} },
  });

  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws?sessionId=sdk-fail', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );

  const socket = lastWss?.sockets?.[0] || null;
  assert.ok(socket);
  const originalSend = socket.send.bind(socket);
  socket.send = (payload) => {
    if (String(payload).includes('"type":"queue.deliver"')) {
      throw new Error('simulated send failure');
    }
    return originalSend(payload);
  };
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'send-failure-test' }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(requestCalls, 1);
  assert.equal(sendFailures.length, 1);
  assert.equal(sendFailures[0].pending.message.id, 'm-fail-1');
  assert.equal(sendFailures[0].sessionId, 'sdk-fail');
  assert.equal(socket.closeCalls, 1);
  service.stop();
});

test('a ready check from a killed worker socket never asks for work', async () => {
  // The socket outlives the process it belongs to: killing a worker blocks the
  // relay's event loop, so this service's delivery timer runs before the socket
  // close lands. Requesting work there is what respawned the killed session.
  const httpServer = new EventEmitter();
  const requestedSessions = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    isWorkerProcessAlive: (pid) => Number(pid) !== 4242,
    requestWork: async ({ sessionId }) => {
      requestedSessions.push(sessionId);
      return { message: null };
    },
  });

  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws?sessionId=sdk-dead&pid=4242', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );
  const socket = lastWss?.sockets?.[0] || null;
  assert.ok(socket);
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'test' }));
  await new Promise((resolve) => setImmediate(resolve));
  service.emitQueueChanged('test');
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(requestedSessions, [], 'a dead worker process must not be handed work');
  service.stop();
});

test('a live worker socket still gets work through the liveness probe', async () => {
  const httpServer = new EventEmitter();
  const requestedSessions = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    isWorkerProcessAlive: () => true,
    requestWork: async ({ sessionId }) => {
      requestedSessions.push(sessionId);
      return { message: null };
    },
  });

  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws?sessionId=sdk-live&pid=4242', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );
  const socket = lastWss?.sockets?.[0] || null;
  assert.ok(socket);
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'test' }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(requestedSessions, ['sdk-live']);
  service.stop();
});

test('worker.unready withdraws a standing readiness so a hold draws no work', async () => {
  // Readiness is sticky until the next delivery; a ready sent while the
  // worker could steer must not survive the question hold that followed it.
  const httpServer = new EventEmitter();
  const requestedSessions = [];
  let offerWork = false;
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    requestWork: async ({ sessionId }) => {
      requestedSessions.push(sessionId);
      return offerWork ? { message: { id: 'm-held', conversationId: 'c1' } } : { message: null };
    },
  });

  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws?sessionId=sdk-unready&pid=4242', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );
  const socket = lastWss?.sockets?.[0] || null;
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'steering-ready' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.status().readyCount, 1, 'nothing to deliver: readiness stands');

  socket.emit('message', JSON.stringify({ type: 'worker.unready', reason: 'steering-held' }));
  assert.equal(service.status().readyCount, 0);
  offerWork = true;
  const before = requestedSessions.length;
  service.emitQueueChanged('new-message');
  // A ping keeps the socket live but is not readiness either.
  socket.emit('message', JSON.stringify({ type: 'worker.ping', reason: 'readiness-refresh' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requestedSessions.length, before, 'a held worker is not asked for work');
  assert.equal(socket.sent.some((payload) => payload.includes('"type":"queue.deliver"')), false);

  // Both server.hello frames advertise the protocol a new worker relies on.
  const hellos = socket.sent.map((payload) => JSON.parse(payload)).filter((frame) => frame.type === 'server.hello');
  assert.ok(hellos.length >= 1);
  for (const hello of hellos) assert.deepEqual(hello.capabilities, ['worker-unready', 'steering-held', 'idle-keepalive']);

  // A held worker's hello binds identity without re-arming readiness.
  socket.emit('message', JSON.stringify({ type: 'worker.hello', reason: 'ws-open', ready: false }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.status().readyCount, 0);
  assert.equal(requestedSessions.length, before);

  // The hold ends: ready draws the held message.
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'steering-resumed' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(socket.sent.some((payload) => payload.includes('"type":"queue.deliver"')), true);
  service.stop();
});

test('a worker socket closing invokes the death-detection hook with its identity', async () => {
  const httpServer = new EventEmitter();
  const closedEvents = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    onWorkerSocketClosed: (payload) => { closedEvents.push(payload); },
  });
  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws?sessionId=sdk-dead&pid=4242', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );
  const ws = lastWss.sockets[lastWss.sockets.length - 1];
  assert.ok(ws);
  assert.equal(service.hasWorkerSocket('sdk-dead'), true);
  ws.emit('close');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(closedEvents.length, 1);
  assert.equal(closedEvents[0].sessionId, 'sdk-dead');
  assert.equal(closedEvents[0].pid, 4242);
  assert.equal(closedEvents[0].reason, 'close');
  assert.equal(service.hasWorkerSocket('sdk-dead'), false);
});

test('a frame claiming a different session identity closes the socket', async () => {
  // Identity binds once. Rebinding mid-connection would let one socket drain
  // deliveries for two sessions, so the offending socket is dropped instead.
  const httpServer = new EventEmitter();
  const closedEvents = [];
  const requestedSessions = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    onWorkerSocketClosed: (payload) => { closedEvents.push(payload); },
    requestWork: async ({ sessionId }) => {
      requestedSessions.push(sessionId);
      return { message: null };
    },
    logger: { warn: () => {}, debug: () => {} },
  });
  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws?sessionId=sdk-original&pid=101', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );
  const socket = lastWss?.sockets?.[0] || null;
  assert.ok(socket);
  socket.emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'sdk-hijacker', pid: 101 }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(socket.closeCalls, 1, 'the rebinding socket is closed');
  assert.equal(service.hasWorkerSocket('sdk-original'), false);
  assert.equal(service.hasWorkerSocket('sdk-hijacker'), false);
  assert.deepEqual(requestedSessions, [], 'the rejected frame never asks for work');
  assert.equal(closedEvents.length, 1);
  assert.equal(closedEvents[0].sessionId, 'sdk-original');
  assert.equal(closedEvents[0].reason, 'identity-rebind');
  service.stop();
});

test('a newer socket for a session supersedes and closes the prior one', async () => {
  const httpServer = new EventEmitter();
  const closedEvents = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    onWorkerSocketClosed: (payload) => { closedEvents.push(payload); },
    logger: { warn: () => {}, debug: () => {} },
  });
  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws?sessionId=sdk-gen&pid=201', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws?sessionId=sdk-gen&pid=202', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );
  await new Promise((resolve) => setImmediate(resolve));

  const [first, second] = lastWss.sockets;
  assert.ok(first && second);
  assert.equal(first.closeCalls, 1, 'the prior generation is closed');
  assert.equal(second.closeCalls, 0, 'the new generation stays open');
  assert.equal(service.status().connectedCount, 1);
  assert.equal(service.hasWorkerSocket('sdk-gen'), true);
  assert.equal(closedEvents.length, 1);
  assert.equal(closedEvents[0].sessionId, 'sdk-gen');
  assert.equal(closedEvents[0].pid, 201);
  assert.equal(closedEvents[0].reason, 'superseded');
  service.stop();
});

test('a stale socket no longer counts as live without a fresh heartbeat or live pid', async () => {
  const httpServer = new EventEmitter();
  let currentMs = 100_000;
  let pidAlive = false;
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    isWorkerProcessAlive: () => pidAlive,
    nowMs: () => currentMs,
  });
  service.start();
  httpServer.emit('upgrade',
    { url: '/api/session-worker/ws?sessionId=sdk-stale&pid=301', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );
  const socket = lastWss?.sockets?.[0] || null;
  assert.ok(socket);
  socket.emit('message', JSON.stringify({ type: 'worker.ping', sessionId: 'sdk-stale', pid: 301 }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(service.hasLiveWorkerSocket('sdk-stale'), true, 'fresh heartbeat counts as live');

  // An idle worker beats every 30 s: a socket heard from 89 s ago is live.
  currentMs += 89_000;
  assert.equal(service.hasLiveWorkerSocket('sdk-stale'), true, 'inside the 90 s window');
  // Three missed 30 s idle beats: retention alone must stop counting as life.
  currentMs += 1_001;
  assert.equal(service.hasLiveWorkerSocket('sdk-stale'), false, 'stale socket with a dead pid is not live');
  assert.equal(service.hasWorkerSocket('sdk-stale'), true, 'the socket itself is still retained');

  pidAlive = true;
  assert.equal(service.hasLiveWorkerSocket('sdk-stale'), true, 'a verified pid keeps a silent socket live');

  socket.emit('message', JSON.stringify({ type: 'worker.ping', sessionId: 'sdk-stale', pid: 301 }));
  pidAlive = false;
  assert.equal(service.hasLiveWorkerSocket('sdk-stale'), true, 'a new heartbeat restores socket-backed liveness');
  service.stop();
});

test('a worker\'s stated kind rides every delivery request from its socket, and is reported once', async () => {
  const httpServer = new EventEmitter();
  const requests = [];
  const kinds = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    requestWork: async (request) => { requests.push(request); return { message: null }; },
    onWorkerKind: (sessionId, kind, pid) => kinds.push({ sessionId, kind, pid }),
  });
  service.start();
  httpServer.emit('upgrade', { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } }, {}, Buffer.alloc(0));
  const socket = lastWss.sockets.at(-1);
  socket.emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'sdk-kind', pid: 77, kind: 'claude-api' }));
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit('message', JSON.stringify({ type: 'worker.ready', sessionId: 'sdk-kind', pid: 77, kind: 'claude-api' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(requests.length >= 2);
  assert.ok(requests.every((request) => request.workerKind === 'claude-api'));
  assert.deepEqual(kinds, [{ sessionId: 'sdk-kind', kind: 'claude-api', pid: 77 }]);
  // A worker that says no kind asks without one.
  httpServer.emit('upgrade', { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } }, {}, Buffer.alloc(0));
  const quiet = lastWss.sockets.at(-1);
  quiet.emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'sdk-quiet', pid: 78 }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.at(-1).workerKind, null);
  service.stop();
});

test('both server.hello frames carry the relay build id, and leave the key out when it is unknown', async () => {
  const httpServer = new EventEmitter();
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    buildId: '0.9.21+0123456789ab',
  });
  service.start();
  httpServer.emit('upgrade', { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } }, {}, Buffer.alloc(0));
  const socket = lastWss.sockets.at(-1);
  socket.emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'sdk-build', pid: 90 }));
  await new Promise((resolve) => setImmediate(resolve));
  const hellos = socket.sent.map((payload) => JSON.parse(payload)).filter((frame) => frame.type === 'server.hello');
  assert.deepEqual(hellos.map((hello) => hello.reason), ['connected', 'ack']);
  for (const hello of hellos) assert.equal(hello.buildId, '0.9.21+0123456789ab');
  service.stop();

  const bare = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
  });
  bare.start();
  httpServer.emit('upgrade', { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } }, {}, Buffer.alloc(0));
  const bareHello = JSON.parse(lastWss.sockets.at(-1).sent.find((payload) => payload.includes('"type":"server.hello"')));
  assert.equal(Object.hasOwn(bareHello, 'buildId'), false);
  bare.stop();
});

test('a worker\'s stated build id is reported once per change, and a malformed one is ignored', async () => {
  const httpServer = new EventEmitter();
  const reports = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    onWorkerBuildId: (sessionId, buildId, pid) => reports.push({ sessionId, buildId, pid }),
  });
  service.start();
  httpServer.emit('upgrade', { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } }, {}, Buffer.alloc(0));
  const socket = lastWss.sockets.at(-1);
  const send = async (frame) => {
    socket.emit('message', JSON.stringify({ sessionId: 'sdk-build', pid: 91, ...frame }));
    await new Promise((resolve) => setImmediate(resolve));
  };
  await send({ type: 'worker.hello', buildId: ' 0.9.20+aaaaaaaaaaaa ' });
  assert.deepEqual(reports, [{ sessionId: 'sdk-build', buildId: '0.9.20+aaaaaaaaaaaa', pid: 91 }]);
  // The same value again, from a ready or a repeated hello, reports nothing.
  await send({ type: 'worker.ready', buildId: '0.9.20+aaaaaaaaaaaa' });
  await send({ type: 'worker.hello', buildId: '0.9.20+aaaaaaaaaaaa' });
  assert.equal(reports.length, 1);
  // Malformed values are dropped and do not displace the known one.
  await send({ type: 'worker.ready', buildId: '0.9.20 plus spaces' });
  await send({ type: 'worker.ready', buildId: 'x'.repeat(81) });
  await send({ type: 'worker.ready', buildId: 42 });
  assert.equal(reports.length, 1);
  // A changed value is reported.
  await send({ type: 'worker.ready', buildId: '0.9.21+bbbbbbbbbbbb' });
  assert.deepEqual(reports.at(-1), { sessionId: 'sdk-build', buildId: '0.9.21+bbbbbbbbbbbb', pid: 91 });
  assert.equal(reports.length, 2);

  // A worker that states no build id reports nothing.
  httpServer.emit('upgrade', { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } }, {}, Buffer.alloc(0));
  const quiet = lastWss.sockets.at(-1);
  quiet.emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'sdk-old', pid: 92 }));
  quiet.emit('message', JSON.stringify({ type: 'worker.ready', sessionId: 'sdk-old', pid: 92 }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reports.length, 2);
  service.stop();
});

test('every worker hello is reported with the socket\'s identity, kind and build id before the hello asks for work', async () => {
  const httpServer = new EventEmitter();
  const order = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    requestWork: async (request) => { order.push(['work', request.sessionId]); return { message: null }; },
    onWorkerHello: (hello) => order.push(['hello', hello]),
  });
  service.start();
  httpServer.emit('upgrade', { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } }, {}, Buffer.alloc(0));
  const socket = lastWss.sockets.at(-1);
  socket.emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'sdk-hello-hook', pid: 93, kind: 'cursor', buildId: '0.9.20+aaaaaaaaaaaa' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, [
    ['hello', { sessionId: 'sdk-hello-hook', pid: 93, kind: 'cursor', buildId: '0.9.20+aaaaaaaaaaaa' }],
    ['work', 'sdk-hello-hook'],
  ]);
  // A ready reports no hello; a repeated hello reports again.
  socket.emit('message', JSON.stringify({ type: 'worker.ready', sessionId: 'sdk-hello-hook', pid: 93 }));
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'sdk-hello-hook', pid: 93 }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(order.filter(([step]) => step === 'hello').length, 2);
  assert.deepEqual(order.filter(([step]) => step === 'hello').at(-1)[1], { sessionId: 'sdk-hello-hook', pid: 93, kind: 'cursor', buildId: '0.9.20+aaaaaaaaaaaa' });
  // A worker that states nothing reports nulls; a hook that throws costs
  // the hello nothing.
  const throwing = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    requestWork: async (request) => { order.push(['work', request.sessionId]); return { message: null }; },
    onWorkerHello: (hello) => { order.push(['hello', hello]); throw new Error('boom'); },
  });
  throwing.start();
  httpServer.emit('upgrade', { url: '/api/session-worker/ws', headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } }, {}, Buffer.alloc(0));
  lastWss.sockets.at(-1).emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'sdk-bare', pid: 94 }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order.slice(-2), [['hello', { sessionId: 'sdk-bare', pid: 94, kind: null, buildId: null }], ['work', 'sdk-bare']]);
  service.stop();
  throwing.stop();
});

test('the liveness window is 90 s, three missed idle beats', () => {
  assert.equal(WORKER_SOCKET_LIVENESS_MAX_SILENCE_MS, 90_000);
});

test('the socket count is reported on connect, close and stop', () => {
  const httpServer = new EventEmitter();
  const counts = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    onSocketCountChange: (count) => counts.push(count),
  });
  service.start();
  for (const sid of ['sdk-a', 'sdk-b']) {
    httpServer.emit('upgrade',
      { url: `/api/session-worker/ws?sessionId=${sid}&pid=7`, headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
      {},
      Buffer.alloc(0),
    );
  }
  assert.deepEqual(counts, [1, 2]);
  lastWss.sockets[0].emit('close');
  assert.deepEqual(counts, [1, 2, 1]);
  lastWss.sockets[0].emit('error');
  assert.deepEqual(counts, [1, 2, 1], 'a socket already gone is not counted twice');
  service.stop();
  assert.deepEqual(counts, [1, 2, 1, 0]);
});

function connectWorker(httpServer, sessionId) {
  httpServer.emit('upgrade',
    { url: `/api/session-worker/ws?sessionId=${sessionId}&pid=7`, headers: { host: 'localhost:3333', authorization: 'Bearer secret-token' } },
    {},
    Buffer.alloc(0),
  );
  return lastWss.sockets.at(-1);
}

const sentTypes = (socket) => socket.sent.map((frame) => JSON.parse(frame).type);
const flushMicrotasks = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };

test('notifyQueueChanged hands a row to a ready socket at once and tells only the others', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const httpServer = new EventEmitter();
  let pendingCount = 0;
  const offers = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount, processingCount: 0, parkedCount: 0 }),
    requestWork: async ({ sessionId }) => {
      if (sessionId !== 'sdk-ready') return null;
      const message = offers.shift();
      return message ? { message } : null;
    },
    pollIntervalMs: 10_000,
  });
  service.start();
  const ready = connectWorker(httpServer, 'sdk-ready');
  const busy = connectWorker(httpServer, 'sdk-busy');
  ready.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'ws-open' }));
  await flushMicrotasks();
  ready.sent.length = 0;
  busy.sent.length = 0;

  offers.push({ id: 'q-1' });
  pendingCount = 1;
  await service.notifyQueueChanged('insert');
  assert.deepEqual(sentTypes(ready), ['queue.deliver'], 'the ready socket gets the row, no announcement');
  assert.deepEqual(sentTypes(busy), ['queue.changed'], 'the other socket is told');
  service.stop();
});

test('sendControlToAllSessions sends one control to each connected session and names the sessions it reached', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const httpServer = new EventEmitter();
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    requestWork: async () => null,
    pollIntervalMs: 10_000,
  });
  service.start();
  assert.deepEqual(service.sendControlToAllSessions({ type: 'stop_worker' }), [], 'no worker, nobody reached');
  const a = connectWorker(httpServer, 'sdk-a');
  const b = connectWorker(httpServer, 'sdk-b');
  await flushMicrotasks();
  a.sent.length = 0;
  b.sent.length = 0;
  assert.deepEqual(service.sendControlToAllSessions({ type: 'stop_worker' }).sort(), ['sdk-a', 'sdk-b']);
  for (const socket of [a, b]) {
    const frames = socket.sent.map((frame) => JSON.parse(frame));
    assert.deepEqual(frames.map(({ type, control }) => [type, control?.type]), [['worker.control', 'stop_worker']]);
  }
  service.stop();
});

test('the backstop tries no dequeue while nothing is pending', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const httpServer = new EventEmitter();
  let pendingCount = 0;
  let requests = 0;
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount, processingCount: 0, parkedCount: 0 }),
    requestWork: async () => { requests += 1; return null; },
    pollIntervalMs: 10_000,
  });
  service.start();
  const socket = connectWorker(httpServer, 'sdk-idle');
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'ws-open' }));
  await flushMicrotasks();
  const afterReady = requests;
  t.mock.timers.tick(60_000);
  await flushMicrotasks();
  assert.equal(requests, afterReady, 'six idle polls, no dequeue');
  pendingCount = 1;
  t.mock.timers.tick(10_000);
  await flushMicrotasks();
  assert.equal(requests, afterReady + 1, 'a pending row: the poll tries the ready socket');
  service.stop();
});

test('a keepalive ready with nothing pending draws no dequeue; with a row pending it does', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const httpServer = new EventEmitter();
  let pendingCount = 0;
  const reasons = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount, processingCount: 0, parkedCount: 0 }),
    requestWork: async ({ reason }) => { reasons.push(reason); return null; },
    pollIntervalMs: 10_000,
  });
  service.start();
  const socket = connectWorker(httpServer, 'sdk-refresh');
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'readiness-refresh' }));
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'delivery-complete' }));
  await flushMicrotasks();
  assert.deepEqual(reasons, ['delivery-complete']);
  pendingCount = 2;
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'readiness-refresh' }));
  await flushMicrotasks();
  assert.deepEqual(reasons, ['delivery-complete', 'readiness-refresh']);
  service.stop();
});

function dueSetup(t, { dueAtMs = () => null } = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const httpServer = new EventEmitter();
  const dues = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    nextDueAtMs: () => dueAtMs(),
    onDue: (reason) => dues.push({ reason, at: Date.now() }),
    pollIntervalMs: 10_000,
  });
  return { service, dues };
}

test('the due timer fires at the retry time, once', async (t) => {
  let due = 1_000_000 + 2_000;
  const { service, dues } = dueSetup(t, { dueAtMs: () => (due > Date.now() ? due : null) });
  service.start();
  // Arming again (a wake, a notify) keeps one timer.
  await service.notifyQueueChanged('insert');
  await service.notifyQueueChanged('insert');
  t.mock.timers.tick(1_999);
  assert.deepEqual(dues, []);
  t.mock.timers.tick(1);
  assert.deepEqual(dues, [{ reason: 'retry-due', at: 1_002_000 }]);
  t.mock.timers.tick(60_000);
  assert.equal(dues.length, 1, 'nothing further due, no timer');
  due = Date.now() + 500;
  await service.notifyQueueChanged('requeue');
  t.mock.timers.tick(500);
  assert.equal(dues.length, 2);
  service.stop();
});

test('a retry far away is re-read every minute, and fires on time', async (t) => {
  const due = 1_000_000 + 150_000;
  const { service, dues } = dueSetup(t, { dueAtMs: () => (due > Date.now() ? due : null) });
  service.start();
  t.mock.timers.tick(60_000);
  t.mock.timers.tick(60_000);
  assert.deepEqual(dues, [], 'the minute re-reads do not wake');
  t.mock.timers.tick(29_999);
  assert.deepEqual(dues, []);
  t.mock.timers.tick(1);
  assert.equal(dues.length, 1);
  service.stop();
});

// `clock.lag = 1` once the timer is armed puts the service's clock 1 ms
// behind the timers: the due timer fires at retryAt − 1, as a real one can.
// The query reads "future" rows only (nextPendingAttemptAt's
// `next_attempt_at > ?`).
function earlyDueSetup(t, { nextDueAtMs, onDue, requestWork, queueCounts }) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const clock = { lag: 0 };
  const nowMs = () => Date.now() - clock.lag;
  const httpServer = new EventEmitter();
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: queueCounts || (() => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 })),
    ...(requestWork ? { requestWork } : {}),
    nextDueAtMs: () => nextDueAtMs(nowMs()),
    onDue: (reason) => onDue(reason, { service, clock, nowMs }),
    pollIntervalMs: 10_000,
    nowMs,
  });
  return { service, clock, nowMs, httpServer };
}

test('a due timer that fires a millisecond early still delivers the retry when the clock passes its time before the re-arm', async (t) => {
  const retryAt = 1_000_000 + 2_000;
  const claims = [];
  const delivered = () => claims.some((claim) => claim.granted);
  let ctx = null;
  ctx = earlyDueSetup(t, {
    queueCounts: () => ({ pendingCount: delivered() ? 0 : 1, processingCount: 0, parkedCount: 0 }),
    // The claim's own rule: a row in backoff only from its retry time on.
    requestWork: async ({ reason }) => {
      const at = ctx.nowMs();
      const granted = at >= retryAt && !delivered();
      claims.push({ reason, at, granted });
      // The clock passes the retry time between the refused claim and the
      // timer's re-arm.
      if (!granted && reason === 'retry-due') ctx.clock.lag = 0;
      return granted ? { message: { id: 'q-retry' } } : null;
    },
    nextDueAtMs: (now) => (!delivered() && retryAt > now ? retryAt : null),
    onDue: (reason, { service }) => { void service.notifyQueueChanged(reason); },
  });
  const { service, clock, httpServer } = ctx;
  service.start();
  clock.lag = 1;
  const socket = connectWorker(httpServer, 'sdk-early');
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'ws-open' }));
  await flushMicrotasks();
  t.mock.timers.tick(2_000);
  await flushMicrotasks();
  assert.deepEqual(claims.filter((claim) => claim.reason === 'retry-due'), [
    { reason: 'retry-due', at: retryAt - 1, granted: false },
  ], 'the early wake is refused');
  t.mock.timers.tick(50);
  await flushMicrotasks();
  const deliveries = socket.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === 'queue.deliver');
  assert.equal(deliveries.length, 1, 'delivered by the due timer, not at the next poll');
  assert.equal(deliveries[0].reason, 'retry-due');
  assert.equal(deliveries[0].pending.message.id, 'q-retry');
  assert.deepEqual(claims.at(-1), { reason: 'retry-due', at: retryAt + 50, granted: true });
  service.stop();
});

test('the owed time of an early due timer outlives re-arms that read no future row', async (t) => {
  const retryAt = 1_000_000 + 2_000;
  const dues = [];
  const { service, clock, nowMs } = earlyDueSetup(t, {
    nextDueAtMs: (now) => (retryAt > now ? retryAt : null),
    onDue: (reason, { service: svc, clock, nowMs: now }) => {
      dues.push(now());
      clock.lag = 0;
      // A wake whose own re-arm (after its await) reads at retryAt: nothing.
      void svc.notifyQueueChanged(reason);
    },
  });
  service.start();
  clock.lag = 1;
  t.mock.timers.tick(2_000);
  assert.deepEqual(dues, [retryAt - 1]);
  await flushMicrotasks();
  // Another re-arm in the same instant (a queue write, a poll): still nothing
  // in the future.
  assert.equal(nowMs(), retryAt);
  await service.notifyQueueChanged('insert');
  t.mock.timers.tick(49);
  assert.deepEqual(dues, [retryAt - 1]);
  t.mock.timers.tick(1);
  assert.deepEqual(dues, [retryAt - 1, retryAt + 50], 'the owed timer fires once more');
  t.mock.timers.tick(5_000);
  assert.equal(dues.length, 2, 'and is not owed again');
  service.stop();
});

test('an early due timer is re-armed for its own time when the due query throws', async (t) => {
  const retryAt = 1_000_000 + 2_000;
  const dues = [];
  const { service, clock } = earlyDueSetup(t, {
    nextDueAtMs: (now) => {
      if (now >= retryAt) throw new Error('the due query broke');
      return retryAt;
    },
    onDue: (_reason, { clock, nowMs }) => {
      dues.push(nowMs());
      clock.lag = 0;
    },
  });
  service.start();
  clock.lag = 1;
  t.mock.timers.tick(2_000);
  assert.deepEqual(dues, [retryAt - 1]);
  t.mock.timers.tick(50);
  assert.deepEqual(dues, [retryAt - 1, retryAt + 50]);
  t.mock.timers.tick(5_000);
  assert.equal(dues.length, 2);
  service.stop();
});

test('a due timer that fires on time is owed nothing, even when its claim is refused', async (t) => {
  const retryAt = 1_000_000 + 2_000;
  const claims = [];
  let ctx = null;
  ctx = earlyDueSetup(t, {
    // A worker busy elsewhere: every claim is refused.
    requestWork: async ({ reason }) => { claims.push({ reason, at: ctx.nowMs() }); return null; },
    nextDueAtMs: (now) => (retryAt > now ? retryAt : null),
    onDue: (reason, { service }) => { void service.notifyQueueChanged(reason); },
  });
  const { service, httpServer } = ctx;
  service.start();
  const socket = connectWorker(httpServer, 'sdk-busy');
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'ws-open' }));
  await flushMicrotasks();
  t.mock.timers.tick(2_000);
  await flushMicrotasks();
  for (let i = 0; i < 50; i += 1) {
    t.mock.timers.tick(100);
    await flushMicrotasks();
  }
  assert.deepEqual(claims.filter((claim) => claim.reason === 'retry-due'), [{ reason: 'retry-due', at: retryAt }],
    'one due wake over 5 s, no re-arm chain');
  assert.deepEqual(claims.map((claim) => claim.reason), ['ws-open', 'retry-due']);
  service.stop();
});

test('stop clears the due timer and nothing re-arms it', async (t) => {
  const due = 1_000_000 + 5_000;
  const { service, dues } = dueSetup(t, { dueAtMs: () => due });
  service.start();
  service.stop();
  await service.notifyQueueChanged('late');
  t.mock.timers.tick(120_000);
  assert.deepEqual(dues, []);
});

test('with the due timer lost, the backstop still hands out a matured retry', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const httpServer = new EventEmitter();
  const retryAt = 1_000_000 + 3_000;
  const delivered = [];
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    // The row is claimable only from its retry time on.
    requestWork: async () => (Date.now() >= retryAt && !delivered.length ? { message: { id: 'q-retry' } } : null),
    nextDueAtMs: () => { throw new Error('the due query broke'); },
    pollIntervalMs: 10_000,
  });
  service.start();
  const socket = connectWorker(httpServer, 'sdk-retry');
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'ws-open' }));
  await flushMicrotasks();
  t.mock.timers.tick(9_999);
  await flushMicrotasks();
  assert.equal(sentTypes(socket).includes('queue.deliver'), false);
  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.equal(sentTypes(socket).filter((type) => type === 'queue.deliver').length, 1);
  service.stop();
});

test('notifyQueueChanged with nothing pending tries no dequeue and tells nobody', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const httpServer = new EventEmitter();
  let requests = 0;
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authToken: 'secret-token',
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    requestWork: async () => { requests += 1; return null; },
    pollIntervalMs: 10_000,
  });
  service.start();
  const socket = connectWorker(httpServer, 'sdk-idle');
  socket.emit('message', JSON.stringify({ type: 'worker.ready', reason: 'ws-open' }));
  await flushMicrotasks();
  const before = requests;
  socket.sent.length = 0;
  await service.notifyQueueChanged('settle');
  assert.equal(requests, before);
  assert.deepEqual(socket.sent, []);
  service.stop();
});

// ─── Agent tokens (agent auth: the worker socket is bound to the token's session)

function boundService() {
  const httpServer = new EventEmitter();
  // The relay's rule (server-runtime.mjs): an agent token opens only its own
  // session's socket; a legacy owner token any. Read on every upgrade.
  let ownerToken = 'owner-before-upgrade';
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer,
    authorizeUpgrade: ({ token }) => {
      if (token.startsWith('agent-of:')) {
        const conversation = token.slice('agent-of:'.length);
        return (sessionId) => sessionId === conversation;
      }
      return token === ownerToken;
    },
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
  });
  service.start();
  // `token=` here is the test's shorthand: it goes in the Authorization
  // header, the one place the relay reads it.
  const upgrade = (query) => {
    const rawSocket = { wrote: '', destroyed: false, write(value) { this.wrote += String(value); }, destroy() { this.destroyed = true; } };
    const before = lastWss?.sockets?.length || 0;
    const params = new URLSearchParams(query);
    const token = params.get('token');
    params.delete('token');
    service.handleUpgrade({ url: `/api/session-worker/ws?${params}`, headers: { host: 'localhost:3333', ...(token ? { authorization: `Bearer ${token}` } : {}) } }, rawSocket, Buffer.alloc(0));
    const opened = (lastWss?.sockets?.length || 0) > before ? lastWss.sockets.at(-1) : null;
    return { rawSocket, ws: opened };
  };
  return { service, upgrade, rotate: (next) => { ownerToken = next; } };
}

test('an agent token opens its own session\'s worker socket only; another session\'s is refused', (t) => {
  const { service, upgrade } = boundService();
  t.after(() => service.stop());
  const own = upgrade('token=agent-of:conv-x&sessionId=conv-x&pid=7');
  assert.ok(own.ws, 'conversation X on X');
  assert.equal(own.rawSocket.wrote, '');
  const other = upgrade('token=agent-of:conv-x&sessionId=conv-y&pid=8');
  assert.equal(other.ws, null, 'X\'s token on Y\'s worker socket');
  assert.match(other.rawSocket.wrote, /401 Unauthorized/);
});

test('an agent-token socket opened without a session binds only to its own session', (t) => {
  const { service, upgrade } = boundService();
  t.after(() => service.stop());
  const { ws } = upgrade('token=agent-of:conv-x&pid=7');
  assert.ok(ws);
  ws.emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'conv-y', pid: 7 }));
  assert.equal(ws.closeCalls, 1, 'claiming another session closes the socket');
  const second = upgrade('token=agent-of:conv-x&pid=9').ws;
  second.emit('message', JSON.stringify({ type: 'worker.hello', sessionId: 'conv-x', pid: 9 }));
  assert.equal(second.closeCalls, 0);
});

test('a worker from before the upgrade still opens its socket with the owner token, until a rotation', (t) => {
  const { service, upgrade, rotate } = boundService();
  t.after(() => service.stop());
  assert.ok(upgrade('token=owner-before-upgrade&sessionId=conv-z&pid=7').ws);
  rotate('owner-after-rotation');
  const refused = upgrade('token=owner-before-upgrade&sessionId=conv-z&pid=8');
  assert.equal(refused.ws, null, 'read live: the old token fails at once');
  assert.ok(upgrade('token=agent-of:conv-z&sessionId=conv-z&pid=9').ws, 'agent tokens survive the rotation');
});

test('the worker socket: the token from the Authorization header; never the browser cookie; never a ?token=', (t) => {
  for (const request of [
    { url: '/api/session-worker/ws?sessionId=sdk-c&pid=7', headers: { host: 'localhost:3333', cookie: 'copilot_auth=secret-token' } },
    { url: '/api/session-worker/ws?sessionId=sdk-e&pid=7', headers: { host: 'localhost:3333', authorization: 'Bearer' } },
  ]) {
    const service = createSessionWorkerWebSocketService({
      WebSocketServerImpl: FakeWebSocketServer,
      httpServer: new EventEmitter(),
      authToken: 'secret-token',
      queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    });
    const rawSocket = { wrote: '', destroyed: false, write(value) { this.wrote += String(value); }, destroy() { this.destroyed = true; } };
    assert.equal(service.handleUpgrade(request, rawSocket, Buffer.alloc(0)), true);
    assert.match(rawSocket.wrote, /401 Unauthorized/, JSON.stringify(request.headers));
    assert.equal(rawSocket.destroyed, true);
  }
  const { service } = boundService();
  t.after(() => service.stop());
  const raw = (url, headers = {}) => {
    const rawSocket = { wrote: '', destroyed: false, write(value) { this.wrote += String(value); }, destroy() { this.destroyed = true; } };
    const before = lastWss?.sockets?.length || 0;
    service.handleUpgrade({ url, headers: { host: 'localhost:3333', ...headers } }, rawSocket, Buffer.alloc(0));
    return { rawSocket, opened: (lastWss?.sockets?.length || 0) > before };
  };
  // A ?token= opens nothing: an agent token for its own session, the owner token.
  for (const url of [
    '/api/session-worker/ws?token=agent-of:conv-x&sessionId=conv-x&pid=7',
    '/api/session-worker/ws?token=owner-before-upgrade&sessionId=conv-z&pid=8',
  ]) {
    const inUrl = raw(url);
    assert.equal(inUrl.opened, false, url);
    assert.match(inUrl.rawSocket.wrote, /401 Unauthorized/);
  }
  // The same credentials in the header open the socket.
  assert.equal(raw('/api/session-worker/ws?sessionId=conv-x&pid=9', { authorization: 'Bearer agent-of:conv-x' }).opened, true);
  assert.equal(raw('/api/session-worker/ws?sessionId=conv-z&pid=10', { authorization: 'Bearer owner-before-upgrade' }).opened, true);
});

test('a rotation closes the worker sockets opened with the owner token; agent-token sockets stay', (t) => {
  const { service, upgrade, rotate } = boundService();
  t.after(() => service.stop());
  const legacy = upgrade('token=owner-before-upgrade&sessionId=conv-z&pid=7').ws;
  const agent = upgrade('token=agent-of:conv-x&sessionId=conv-x&pid=8').ws;
  rotate('owner-after-rotation');
  assert.equal(service.dropOwnerTokenSockets(), 1);
  assert.equal(legacy.closeCalls, 1);
  assert.equal(agent.closeCalls, 0);
  assert.equal(service.dropOwnerTokenSockets(), 1, 'counted until its close event comes; closing again is harmless');
});

test('the worker socket\'s ?token= is never read: the owner and agent tokens there are refused and logged without their value; the URL loses the value before anything can log it; the header still opens', async (t) => {
  const crypto = await import('node:crypto');
  const { redactTokenQuery } = await import('./session-worker-websocket-service.mjs');
  // Made at run time; compared, never printed.
  const ownerToken = `oaro1_${crypto.randomBytes(32).toString('base64url')}`;
  const legacyOwner = crypto.randomUUID();
  const agentToken = `oara1_s.${crypto.randomBytes(8).toString('base64url')}.${crypto.randomBytes(16).toString('base64url')}`;
  const sessionCookie = `oars1_${crypto.randomBytes(32).toString('base64url')}`;
  const secrets = [ownerToken, legacyOwner, agentToken, sessionCookie];
  const lines = [];
  const logger = { warn: (line) => lines.push(String(line)), debug: (line) => lines.push(String(line)), log: (line) => lines.push(String(line)) };
  const service = createSessionWorkerWebSocketService({
    WebSocketServerImpl: FakeWebSocketServer,
    httpServer: new EventEmitter(),
    authorizeUpgrade: ({ token }) => {
      if (token === agentToken) return (sessionId) => sessionId === 'conv-a';
      return token === ownerToken || token === legacyOwner;
    },
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    logger,
  });
  service.start();
  t.after(() => service.stop());
  const upgrade = (url, headers = {}) => {
    const req = { url, headers: { host: 'localhost:3333', ...headers } };
    const rawSocket = { wrote: '', destroyed: false, write(value) { this.wrote += String(value); }, destroy() { this.destroyed = true; } };
    const before = lastWss?.sockets?.length || 0;
    service.handleUpgrade(req, rawSocket, Buffer.alloc(0));
    return { req, rawSocket, opened: (lastWss?.sockets?.length || 0) > before };
  };

  // The owner token in the URL (a worker from before agent tokens): refused, logged, the URL redacted.
  const old = upgrade(`/api/session-worker/ws?sessionId=conv-o&token=${encodeURIComponent(ownerToken)}&pid=7`);
  assert.equal(old.opened, false);
  assert.match(old.rawSocket.wrote, /401 Unauthorized/);
  assert.equal(old.req.url, '/api/session-worker/ws?sessionId=conv-o&token=[redacted]&pid=7');
  assert.equal(service.hasWorkerSocket('conv-o'), false);
  assert.match(lines.at(-1), /worker conv-o pid=7 refused: a \?token= in the URL is not read/);
  assert.equal(upgrade(`/api/session-worker/ws?token=${legacyOwner}&sessionId=conv-l&pid=8`).opened, false);

  // An agent token in the URL, its own session's too: refused and logged once.
  const before = lines.length;
  const agentInUrl = upgrade(`/api/session-worker/ws?sessionId=conv-a&pid=9&token=${agentToken}`);
  assert.equal(agentInUrl.opened, false);
  assert.match(agentInUrl.rawSocket.wrote, /401 Unauthorized/);
  assert.equal(agentInUrl.req.url, '/api/session-worker/ws?sessionId=conv-a&pid=9&token=[redacted]');
  assert.equal(lines.length, before + 1);

  // The header with a stale ?token= beside it: the header counts, the URL is still redacted.
  const both = upgrade(`/api/session-worker/ws?sessionId=conv-o&pid=12&token=${encodeURIComponent(ownerToken)}`, { authorization: `Bearer ${ownerToken}` });
  assert.equal(both.opened, true);
  assert.equal(both.req.url, '/api/session-worker/ws?sessionId=conv-o&pid=12&token=[redacted]');

  // The cookie opens nothing, a session's or the owner token's.
  for (const value of [sessionCookie, ownerToken]) {
    const viaCookie = upgrade('/api/session-worker/ws?sessionId=conv-c&pid=10', { cookie: `copilot_auth=${value}` });
    assert.equal(viaCookie.opened, false);
    assert.match(viaCookie.rawSocket.wrote, /401 Unauthorized/);
  }
  // The header: no warning.
  const count = lines.length;
  assert.equal(upgrade('/api/session-worker/ws?sessionId=conv-a&pid=11', { authorization: `Bearer ${agentToken}` }).opened, true);
  assert.equal(lines.length, count);

  // A rotation closes the socket the owner token opened (from the header).
  assert.equal(service.dropOwnerTokenSockets(), 1);

  assert.ok(lines.length >= 3);
  assert.ok(lines.every((line) => secrets.every((secret) => !line.includes(secret))), 'no log line holds a credential');
  assert.equal(redactTokenQuery('/x?a=1&TOKEN=abc#f'), '/x?a=1&TOKEN=[redacted]#f');
});

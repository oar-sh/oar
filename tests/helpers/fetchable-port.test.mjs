import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";

import { FETCH_BAD_PORTS, isFetchBlockedPort, listenOnFetchablePort } from "./fetchable-port.mjs";

test("isFetchBlockedPort: a blocked port, a free one, and both edges of 6665-6669", () => {
  assert.equal(isFetchBlockedPort(6000), true);
  assert.equal(isFetchBlockedPort(10080), true);
  assert.equal(isFetchBlockedPort(41234), false);
  assert.equal(isFetchBlockedPort(6664), false);
  assert.equal(isFetchBlockedPort(6665), true);
  assert.equal(isFetchBlockedPort(6669), true);
  assert.equal(isFetchBlockedPort(6670), false);
});

/** A server whose listen(0) draws `ports` in turn. */
function drawingServer(ports) {
  const server = new EventEmitter();
  const drawn = [...ports];
  let current = null;
  server.closed = [];
  server.listen = (port, host, callback) => {
    assert.equal(port, 0);
    current = drawn.shift();
    setImmediate(callback);
  };
  server.address = () => ({ address: "127.0.0.1", family: "IPv4", port: current });
  server.close = (callback) => {
    server.closed.push(current);
    current = null;
    setImmediate(callback);
  };
  return server;
}

test("a drawn bad port is closed and another one drawn", async () => {
  const server = drawingServer([6666, 6000, 41234]);
  assert.equal(await listenOnFetchablePort(server, "127.0.0.1"), 41234);
  assert.deepEqual(server.closed, [6666, 6000]);
});

test("only bad ports drawn: an error after the tries, nothing left listening", async () => {
  const server = drawingServer([6666, 6667, 6668]);
  await assert.rejects(listenOnFetchablePort(server, "127.0.0.1", { attempts: 3 }), /no port fetch calls after 3 tries \(last: 6668\)/);
  assert.deepEqual(server.closed, [6666, 6667, 6668]);
});

test("the list is fetch's: each port on it is refused as a bad port, and the port drawn is called", async (t) => {
  for (const port of FETCH_BAD_PORTS) {
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`), (error) => error.cause?.message === "bad port", `port ${port}`);
  }
  const server = http.createServer((req, res) => res.end("ok"));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = await listenOnFetchablePort(server, "127.0.0.1");
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "ok");
});

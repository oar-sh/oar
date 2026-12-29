/**
 * A listening port that fetch will call.
 *
 * fetch refuses the ports of the Fetch standard's "bad port" list (X11,
 * IRC, SMTP, …) with `TypeError: fetch failed` (cause: `bad port`). A test
 * server on `listen(0)` usually lands above them, but where the system's
 * dynamic range starts at 1024 it can draw 6000 or 6666 now and then. This
 * listens again until the port is one fetch calls.
 */

// Source: the Fetch standard's "bad port" list, https://fetch.spec.whatwg.org/#bad-port (as Node 22 and 24 apply it).
export const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

/** Whether fetch refuses `port` as a bad port. */
export function isFetchBlockedPort(port) {
  return FETCH_BAD_PORTS.has(port);
}

/**
 * Listens `server` on a free port of `host` that fetch does not refuse, and
 * returns that port. A drawn bad port is closed and another one drawn, up to
 * `attempts` times.
 */
export async function listenOnFetchablePort(server, host, { attempts = 10 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    await new Promise((resolve, reject) => {
      const fail = (error) => reject(error);
      server.once("error", fail);
      server.listen(0, host, () => {
        server.off("error", fail);
        resolve();
      });
    });
    const { port } = server.address();
    if (!isFetchBlockedPort(port)) return port;
    await new Promise((resolve) => server.close(() => resolve()));
    if (attempt >= attempts) throw new Error(`no port fetch calls after ${attempts} tries (last: ${port})`);
  }
}

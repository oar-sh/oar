import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";
import { expect } from "@playwright/test";

import { startRelayServer } from "./relay-server-harness.mjs";
import { createProjectService } from "../server/services/project-service.mjs";

/**
 * Projects made the way their person makes them (the service, as person), in
 * a relay's database while the relay is stopped: `seeded()` stops the relay,
 * waits until the process that holds `oar.db` is gone, writes, and starts the
 * relay again on the same state.
 */

const BUSY = /^SQLITE_(BUSY|IOERR|LOCKED)/;
const tries = 5;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The pid in the relay's lock file: the runtime, which holds the database (0 when there is none). */
function runtimePid(relay) {
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(relay.state.dataDir, "relay-server.lock"), "utf8"));
    return Number.isInteger(lock?.pid) && lock.pid > 0 ? lock.pid : 0;
  } catch {
    return 0;
  }
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Resolves once the relay's process is gone (`kill()` may resolve first, on a timer). */
async function exited(relay) {
  const proc = relay.proc;
  const gone = () => !proc || proc.exitCode !== null || proc.signalCode !== null;
  if (gone()) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 15_000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  expect(gone(), "the relay's process has exited").toBe(true);
}

/** Waits for the runtime under the relay's process, which may outlive it for a moment. */
async function runtimeGone(pid) {
  const until = Date.now() + 15_000;
  while (alive(pid) && Date.now() < until) await pause(100);
  expect(alive(pid), "the relay's runtime has exited").toBe(false);
}

/** `write(db)` in one transaction; a database still busy is tried again a few times. */
async function writeWithRetry(file, write) {
  for (let attempt = 1; ; attempt += 1) {
    let db = null;
    try {
      db = new Database(file);
      db.transaction(() => write(db))();
      return;
    } catch (error) {
      if (attempt >= tries || !BUSY.test(String(error?.code || ""))) throw error;
      await pause(200 * attempt);
    } finally {
      db?.close();
    }
  }
}

/** The relay's `/api/...` routes with its token. */
export function apiOf(relay) {
  return async (route, { method = "GET", body } = {}) => {
    const response = await fetch(`${relay.baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${relay.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, payload: await response.json().catch(() => null) };
  };
}

/**
 * Stops the relay, lets `seed(service, db)` write in its database (one
 * transaction, tried again while the file is busy), starts it again on the
 * same state.
 */
export async function seeded(relay, seed) {
  const { payload } = await apiOf(relay)("/api/projects?scope=self");
  const selfRelayId = payload?.relays?.[0]?.relayId;
  expect(selfRelayId, JSON.stringify(payload)).toBeTruthy();
  const pid = runtimePid(relay);
  await relay.kill();
  await exited(relay);
  await runtimeGone(pid);
  await writeWithRetry(path.join(relay.state.dataDir, "oar.db"), (db) => seed(createProjectService({ db, selfRelayId }), db, selfRelayId));
  return startRelayServer({ token: relay.token, port: relay.port, state: relay.state });
}

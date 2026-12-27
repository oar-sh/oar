import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { spawnSync } from "child_process";
import { createRequire } from "module";

import { agentSdkFromCheckout, findReadyAgentSdkDir, writeAgentSdkLease } from "./agent-sdk-paths.mjs";

// An EPERM is a process this user may not signal: alive.
export function defaultIsProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

let processTimes;
// koffi for the kernel call: a copy installed by hand into a checkout's
// node_modules, else the copy the relay installs on demand in its store (any
// installed version will do; never a checkout's test SDK folder). Throws while
// there is none. The folder is leased once loaded: its binary stays mapped
// for the life of the process.
export function loadRelayKoffi({ env = process.env, fromCheckout = agentSdkFromCheckout("koffi", { env }) } = {}) {
  if (fromCheckout) return createRequire(import.meta.url)("koffi");
  const dir = findReadyAgentSdkDir("koffi", { env, anyVersion: true });
  if (!dir) throw Object.assign(new Error("koffi is not installed yet"), { code: "ERR_MODULE_NOT_FOUND" });
  const entry = path.join(dir, "entry.cjs");
  const koffi = createRequire(entry)(entry);
  writeAgentSdkLease(dir, { bootId: currentBootId() });
  return koffi;
}

// When a process started, in ms, or null when that cannot be told. Windows
// asks the kernel (GetProcessTimes through koffi): PowerShell fails in
// ConstrainedLanguage mode and with a broken TEMP. Elsewhere `ps`. Without
// koffi (Windows, until the relay installed it) null, which the lock checks
// meet with unknownStartMayRun.
export function processStartedAt(pid, { platform = process.platform, loadKoffi = loadRelayKoffi } = {}) {
  try {
    if (platform !== "win32") {
      // `lstart`, the full date; LC_ALL=C to parse; unparsable: cannot tell.
      const result = spawnSync("ps", ["-o", "lstart=", "-p", String(Number(pid))], { encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" } });
      const ms = Date.parse(String(result.stdout || "").trim());
      return Number.isFinite(ms) ? ms : null;
    }
    if (processTimes?.loadKoffi !== loadKoffi) {
      const koffi = loadKoffi();
      const kernel32 = koffi.load("kernel32.dll");
      processTimes = {
        loadKoffi,
        open: kernel32.func("void * __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)"),
        times: kernel32.func("bool __stdcall GetProcessTimes(void *h, _Out_ uint64_t *a, _Out_ uint64_t *b, _Out_ uint64_t *c, _Out_ uint64_t *d)"),
        close: kernel32.func("bool __stdcall CloseHandle(void *h)"),
      };
    }
    const handle = processTimes.open(0x1000, false, Number(pid)); // PROCESS_QUERY_LIMITED_INFORMATION
    if (!handle) return null;
    try {
      const created = [0n];
      if (!processTimes.times(handle, created, [0n], [0n], [0n])) return null;
      return Number(BigInt(created[0]) / 10000n) - 11644473600000; // FILETIME: 100 ns since 1601
    } finally {
      processTimes.close(handle);
    }
  } catch {
    return null;
  }
}

let lockFileCalls;
// Windows: a handle on a file that shares reading and writing but not
// deleting, so no other process can unlink or rename the file while it is
// open (EPERM/EBUSY there). Throws without koffi or when the file cannot be
// opened. close() ends it; so does the process's end.
export function openDenyDeleteHandle(filePath, { loadKoffi = loadRelayKoffi } = {}) {
  if (lockFileCalls?.loadKoffi !== loadKoffi) {
    const kernel32 = loadKoffi().load("kernel32.dll");
    lockFileCalls = {
      loadKoffi,
      open: kernel32.func("intptr_t __stdcall CreateFileW(str16 name, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *template)"),
      lastError: kernel32.func("uint32_t __stdcall GetLastError()"),
      close: kernel32.func("bool __stdcall CloseHandle(intptr_t h)"),
    };
  }
  const calls = lockFileCalls;
  // GENERIC_READ; FILE_SHARE_READ | FILE_SHARE_WRITE, no FILE_SHARE_DELETE;
  // OPEN_EXISTING; FILE_ATTRIBUTE_NORMAL.
  const handle = calls.open(path.resolve(String(filePath)), 0x80000000, 0x1 | 0x2, null, 3, 0x80, null);
  if (handle === -1 || handle === -1n || !handle) {
    throw Object.assign(new Error(`CreateFileW failed (error ${calls.lastError()})`), { code: "ELOCKHANDLE" });
  }
  let open = true;
  return {
    close() {
      if (!open) return;
      open = false;
      calls.close(handle);
    },
  };
}

let bootId;
// Linux's id of the running boot, '' elsewhere or when unreadable.
export function currentBootId({ platform = process.platform, readFile = fs.readFileSync } = {}) {
  if (platform !== "linux") return "";
  try {
    bootId ??= String(readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    return bootId;
  } catch {
    return "";
  }
}

/**
 * Who held a stale lock, for the recovery line: its pid, its start and how
 * long before this start that was. With the runtime's exit line (or its
 * absence) this tells a stop from a kill or a native abort.
 */
export function staleHolderText(lock, nowMs = Date.now()) {
  if (!lock) return "holder unknown: the lock could not be read";
  const pid = Number.isInteger(lock.pid) ? lock.pid : "unknown";
  const started = typeof lock.startedAt === "string" && lock.startedAt ? lock.startedAt : "";
  const startedMs = Date.parse(started);
  const minutes = Number.isFinite(startedMs) ? Math.max(0, Math.round((nowMs - startedMs) / 60_000)) : null;
  const age = minutes === null ? "" : `, ${minutes} min ago`;
  return `holder pid=${pid}, started ${started || "unknown"}${age}, ended uncleanly`;
}

/**
 * A process's start as the system keeps it, which no later clock step moves:
 * Windows' creation time (exact), Linux's start in ticks since boot with the
 * boot id, elsewhere `ps` (to the second). Null when it cannot be told.
 * `loadKoffi` names where Windows takes koffi from (default: the relay's store).
 */
export function processIdentity(pid, { platform = process.platform, readFile = fs.readFileSync, loadKoffi } = {}) {
  try {
    if (platform === "linux") {
      const stat = String(readFile(`/proc/${Number(pid)}/stat`, "utf8"));
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]; // field 22, starttime
      return /^\d+$/.test(ticks) ? { start: `ticks:${ticks}`, bootId: currentBootId({ platform, readFile }) } : null;
    }
    const ms = processStartedAt(pid, { platform, ...(loadKoffi ? { loadKoffi } : {}) });
    if (ms === null) return null;
    return { start: platform === "win32" ? `win:${ms}` : ms };
  } catch {
    return null;
  }
}

// Exact for the kernel's own values, to the second for `ps`.
function sameStart(a, b) {
  return typeof a === "number" && typeof b === "number" ? Math.abs(a - b) <= 1000 : a === b;
}

// A Windows process's image name in lower case ("node.exe"), or null when it
// cannot be told. tasklist, not PowerShell (see processStartedAt).
export function processImageName(pid, { spawnSyncImpl = spawnSync } = {}) {
  try {
    const result = spawnSyncImpl("tasklist", ["/FI", `PID eq ${Number(pid)}`, "/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 5000, windowsHide: true });
    const row = String(result?.stdout || "").split(/\r?\n/).find((line) => line.startsWith('"'));
    const fields = (row?.match(/"[^"]*"/g) || []).map((field) => field.slice(1, -1));
    if (fields.length < 2 || Number(fields[1]) !== Number(pid)) return null;
    return fields[0].toLowerCase() || null;
  } catch {
    return null;
  }
}

// The image names a relay runs as: node.exe, or the Node it was started with.
export function relayImageNames({ execPath = process.execPath, env = process.env } = {}) {
  return new Set(["node.exe", path.win32.basename(String(execPath || "")), path.win32.basename(String(env?.COPILOT_WEB_RELAY_NODE || ""))]
    .map((name) => name.toLowerCase())
    .filter(Boolean));
}

// A live pid whose start cannot be told (Windows while koffi is not
// installed): on Windows a lock written before the last boot, or whose pid
// now runs another program than Node, is stale; else the pid holds it.
// Without these a lock a crash or a reboot left behind, whose pid Windows
// has handed on, would keep the relay from starting.
function unknownStartMayRun(lock, pid, { platform, bootTime, imageNameOf, relayImages }) {
  if (platform !== "win32") return true;
  const lockedAt = Date.parse(String(lock?.startedAt || ""));
  if (Number.isFinite(lockedAt) && lockedAt < bootTime) return false;
  const image = imageNameOf(pid);
  return !image || relayImages.has(image);
}

/**
 * Whether the relay a lock names may still run; true when that cannot be
 * told: better a refused start than two relays. A lock this version wrote
 * (format 2) never goes by the clock: a live pid (EPERM counts) holds it
 * when its start matches the recorded holder, or when either start is
 * unknown; it is stale when the pid's start differs, or when the boot id it
 * recorded (Linux) is not the running one. Only a lock without the format
 * (0.9.13's) goes by the clock, the one case a clock step can mislead:
 * written before the last boot, or older than the pid's process by more
 * than 5 s (a reused pid), it is stale. A start that cannot be told goes
 * through unknownStartMayRun.
 */
export function lockHolderMayRun({
  lock,
  isProcessAlive = defaultIsProcessAlive,
  identityOf = processIdentity,
  bootIdOf = currentBootId,
  startedAtOf = processStartedAt,
  bootTime = Date.now() - os.uptime() * 1000,
  platform = process.platform,
  imageNameOf = processImageName,
  relayImages = relayImageNames(),
}) {
  const pid = Number.parseInt(String(lock?.pid ?? ""), 10);
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return false;
  const unknownStart = { platform, bootTime, imageNameOf, relayImages };
  if (lock?.format >= 2 || lock?.holder) {
    const current = lock.holder ? identityOf(pid) : null;
    const recordedBoot = lock.holder?.bootId || lock.bootId;
    const runningBoot = current?.bootId || bootIdOf();
    if (recordedBoot && runningBoot && recordedBoot !== runningBoot) return false;
    return current ? sameStart(lock.holder.start, current.start) : unknownStartMayRun(lock, pid, unknownStart);
  }
  const lockedAt = Date.parse(String(lock?.startedAt || ""));
  if (Number.isFinite(lockedAt) && lockedAt < bootTime) return false;
  const startedAt = startedAtOf(pid);
  if (startedAt === null) return unknownStartMayRun(lock, pid, unknownStart);
  if (Number.isFinite(lockedAt) && startedAt > lockedAt + 5000) return false;
  return true;
}

/**
 * Whether the process a record names is known to be the one recorded: the
 * record carries a holder identity, the pid's identity can be told now and
 * its start (and on Linux its boot) is the recorded one. The reverse of
 * lockHolderMayRun's reading of an unknown start: what a kill needs, where
 * a guess must mean "leave it" (no koffi, tasklist failed, a pid reused by
 * another node.exe). Liveness is the caller's.
 */
export function holderIdentityKnown({ record, identityOf = processIdentity, bootIdOf = currentBootId }) {
  const pid = Number.parseInt(String(record?.pid ?? ""), 10);
  const holder = record?.holder;
  if (!Number.isInteger(pid) || pid <= 1 || !holder || holder.start === undefined || holder.start === null) return false;
  let current = null;
  try { current = identityOf(pid); } catch { return false; }
  if (!current || current.start === undefined || current.start === null) return false;
  let runningBoot = current.bootId || "";
  if (!runningBoot) try { runningBoot = bootIdOf(); } catch {}
  const recordedBoot = holder.bootId || record.bootId;
  if (recordedBoot && runningBoot && recordedBoot !== runningBoot) return false;
  return sameStart(holder.start, current.start);
}

// How long a relay's boot waits for the lock's holder to end: on Windows a
// relay just ended (its supervisor killed) can answer kill(0) for a while.
// Elsewhere, and for the other locks, nothing waits.
export function bootHolderExitWaitMs(platform = process.platform) {
  return platform === "win32" ? 5000 : 0;
}

function hashToken(value) {
  const token = String(value || "").trim();
  if (!token) return "";
  return crypto.createHash("sha256").update(token).digest("hex");
}

function safeReadLock(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    // Prefer the hashed field; fall back to hashing a legacy plaintext `token`
    // so a lock written by an older build still matches (and is rewritten 0600).
    const tokenHash = typeof parsed?.tokenHash === "string" && parsed.tokenHash
      ? parsed.tokenHash
      : hashToken(parsed?.token);
    return {
      pid: Number.parseInt(String(parsed?.pid ?? ""), 10),
      tokenHash,
      startedAt: typeof parsed?.startedAt === "string" ? parsed.startedAt : null,
      holder: parsed?.holder && typeof parsed.holder === "object" ? parsed.holder : null,
      format: Number(parsed?.format) || 0,
      bootId: typeof parsed?.bootId === "string" ? parsed.bootId : "",
    };
  } catch {
    return null;
  }
}

export function createRelaySingletonGuard({
  lockPath,
  pid,
  // The owner token's SHA-256 hex (owner-secret-store), or the plain token
  // (older callers and tests), hashed here the same way.
  tokenHash = '',
  token = '',
  now = () => new Date().toISOString(),
  isProcessAlive,
  // When a pid's process started, and when the machine booted (lockHolderMayRun).
  identityOf = processIdentity,
  bootIdOf = currentBootId,
  startedAtOf = processStartedAt,
  bootTime = Date.now() - os.uptime() * 1000,
  // What a pid runs, when its start cannot be told (unknownStartMayRun).
  platform = process.platform,
  imageNameOf = processImageName,
  relayImages = relayImageNames(),
  // How long a holder that may still run is watched before the lock counts
  // as held (the relay's boot: bootHolderExitWaitMs); 0, not at all.
  holderExitWaitMs = 0,
  // An unreadable lock is read again for `readRetryMs`; still unreadable,
  // it is stale only when its time is more than `unreadableStaleMs` off.
  readRetryMs = 2000,
  unreadableStaleMs = 10_000,
  clock = Date.now,
  sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  logger = console,
  // Windows: hold the lock open against deletion while it is ours (the
  // relay's own lock), so that no other process, an older build included,
  // can delete or move it aside. Without koffi one log line, and no handle.
  denyDelete = false,
  openDenyDelete = openDenyDeleteHandle,
}) {
  const lockFilePath = path.resolve(String(lockPath || ""));
  const currentPid = Number.parseInt(String(pid || process.pid), 10);
  const currentTokenHash = /^[0-9a-f]{64}$/.test(String(tokenHash || '')) ? String(tokenHash) : hashToken(token);
  const processAlive = typeof isProcessAlive === "function" ? isProcessAlive : defaultIsProcessAlive;

  // The whole lock goes into a file of its own, linked into place (fails
  // when a lock is there): no start ever reads one half written. Where the
  // folder takes no hard links (FAT, exFAT), created and written in place.
  function writeLock() {
    fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
    const payload = {
      pid: currentPid,
      // Store only a hash of the auth token: the guard needs equality for the
      // self-ownership check, never the token itself. Keeps the master
      // credential out of a file that has historically been world-readable.
      tokenHash: currentTokenHash,
      startedAt: now(),
      // The holder, as lockHolderMayRun tells it without the clock (null:
      // unknown, which then holds the lock while its pid lives).
      format: 2,
      holder: identityOf(currentPid) || null,
      ...(bootIdOf() ? { bootId: bootIdOf() } : {}),
    };
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    const staged = `${lockFilePath}.${currentPid}-${crypto.randomBytes(4).toString("hex")}.tmp`;
    let linked = false;
    let written = false;
    try {
      fs.writeFileSync(staged, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      written = true;
      fs.linkSync(staged, lockFilePath);
      linked = true;
    } catch (error) {
      if (written && error?.code === "EEXIST") throw error;
    } finally {
      if (written) try { fs.unlinkSync(staged); } catch {}
    }
    if (!linked) {
      const fd = fs.openSync(lockFilePath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, text, "utf8");
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
    }
    return payload;
  }

  // Read again for a while (an antivirus scan, a lock written in place);
  // still unreadable: stale when its time is far off, else held.
  function readLockWithRetry() {
    const deadline = clock() + readRetryMs;
    for (;;) {
      const lock = safeReadLock(lockFilePath);
      if (lock || clock() >= deadline) return lock;
      sleep(100);
    }
  }
  function unreadableLockIsStale() {
    try {
      return Math.abs(clock() - fs.statSync(lockFilePath).mtimeMs) > unreadableStaleMs;
    } catch {
      return true;
    }
  }

  const held = (message) => Object.assign(new Error(message), { code: "ERELAYLOCKED" });
  const RENAME_RETRY_MS = [50, 100, 200, 400, 800];

  // Whether the lock's holder may run still, asked again every 100 ms for
  // `holderExitWaitMs`: one that ends meanwhile leaves a stale lock. Answers
  // how long it waited, for the refusal.
  function holderRunsOn(lock) {
    const mayRun = () => lockHolderMayRun({ lock, isProcessAlive: processAlive, identityOf, bootIdOf, startedAtOf, bootTime, platform, imageNameOf, relayImages });
    if (!mayRun()) return { runs: false };
    const started = clock();
    while (clock() - started < holderExitWaitMs) {
      sleep(100);
      if (!mayRun()) {
        logger?.warn?.(`[server] The relay lock's holder (pid=${lock.pid}) ended after this start waited ${clock() - started} ms.`);
        return { runs: false };
      }
    }
    return { runs: true, waitedMs: holderExitWaitMs };
  }

  // The lock as judged: its fields, or for one that cannot be read its size
  // and time, which a moved-aside file must still have to be the same lock.
  function sameLock(file, judged) {
    try {
      const lock = safeReadLock(file);
      if (judged.lock) return !!lock && ["pid", "tokenHash", "startedAt"].every((key) => Object.is(lock[key], judged.lock[key]));
      const stat = fs.statSync(file);
      return !lock && stat.size === judged.size && stat.mtimeMs === judged.mtimeMs;
    } catch {
      return false;
    }
  }

  // A lock put back after it turned out fresh: linked, else (no hard links)
  // created with its content; a lock there by then wins, the file stays.
  function putBack(moved) {
    try {
      try {
        fs.linkSync(moved, lockFilePath);
      } catch (error) {
        if (error?.code === "EEXIST") throw error;
        fs.writeFileSync(lockFilePath, fs.readFileSync(moved), { flag: "wx", mode: 0o600 });
      }
      fs.unlinkSync(moved);
    } catch (error) {
      logger?.warn?.(`[server] A relay lock moved aside could not be put back (${error?.code || error}); it is in ${moved}.`);
    }
  }

  // Files a crashed recovery or write left beside the lock (`.stale-<pid>-`,
  // `.<pid>-….tmp`), never read: removed once their process is gone.
  function removeLeftovers() {
    const base = path.basename(lockFilePath);
    let names = [];
    try { names = fs.readdirSync(path.dirname(lockFilePath)); } catch {}
    for (const name of names) {
      if (!name.startsWith(`${base}.`)) continue;
      const leftPid = Number(/^\.(?:stale-)?(\d+)-[0-9a-f]+(?:\.tmp)?$/.exec(name.slice(base.length))?.[1]);
      if (leftPid && leftPid !== currentPid && !processAlive(leftPid)) try { fs.unlinkSync(path.join(path.dirname(lockFilePath), name)); } catch {}
    }
  }

  let deleteBlock = null;
  function holdAgainstDelete() {
    if (!denyDelete || platform !== "win32") return;
    try {
      deleteBlock = openDenyDelete(lockFilePath);
    } catch (error) {
      logger?.warn?.(`[server] The relay lock ${lockFilePath} is not held open (${error?.code === "ERR_MODULE_NOT_FOUND" ? "koffi is not installed yet" : error?.message || error}): an older relay could still delete it.`);
    }
  }

  function acquire() {
    const payload = takeLock();
    removeLeftovers();
    holdAgainstDelete();
    return payload;
  }

  // A stale lock is moved aside, never unlinked unseen: the file moved must
  // be the one judged, else another start took the lock meanwhile and it
  // goes back. Gone already (another start recovered it): from the top, at
  // most three times.
  function takeLock() {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return writeLock();
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }

      const existingLock = readLockWithRetry();
      let judged = { lock: existingLock };
      if (!existingLock) {
        if (!unreadableLockIsStale()) {
          throw held(`A relay lock that cannot be read yet is there, written in the last ${unreadableStaleMs / 1000} s (lock ${lockFilePath}). If no relay is starting, delete it.`);
        }
        try {
          const stat = fs.statSync(lockFilePath);
          judged = { lock: null, size: stat.size, mtimeMs: stat.mtimeMs };
        } catch {
          if (attempt < 3) continue;
          throw held(`The relay lock ${lockFilePath} keeps changing.`);
        }
      }
      const existingPid = Number.isInteger(existingLock?.pid) ? existingLock.pid : null;
      const existingTokenHash = typeof existingLock?.tokenHash === "string" ? existingLock.tokenHash : "";
      const existingStartedAt = existingLock?.startedAt || "unknown";

      // A lock from before the last boot, or whose pid now belongs to a
      // process started after it, is stale (a crash, a power loss, a forced
      // reboot), or whose holder ends while this start waits: recovered below.
      const holder = existingPid ? holderRunsOn(existingLock) : { runs: false };
      if (holder.runs) {
        const owner = existingTokenHash && existingTokenHash === currentTokenHash
          ? "Relay already running"
          : "Relay appears to be owned by another live process";
        const waited = holder.waitedMs ? `, still running after this start waited ${holder.waitedMs / 1000} s` : "";
        // Delete the lock only when its holder cannot be told to be a relay.
        const known = existingLock.holder && identityOf(existingPid);
        throw held(`${owner} (pid=${existingPid}, startedAt=${existingStartedAt}${waited}; lock ${lockFilePath}). ${known
          ? `It is held by relay process ${existingPid}: oar stop, or end process ${existingPid}.`
          : `If no relay is running, end process ${existingPid} or delete the lock.`}`);
      }

      const moved = `${lockFilePath}.stale-${currentPid}-${crypto.randomBytes(4).toString("hex")}`;
      for (let retry = 0; ; retry += 1) {
        try {
          fs.renameSync(lockFilePath, moved);
          break;
        } catch (error) {
          if (error?.code === "ENOENT") break;
          // Held open (an antivirus scan): briefly, then counted as held.
          if (retry < RENAME_RETRY_MS.length && ["EBUSY", "EPERM", "EACCES"].includes(error?.code)) {
            sleep(RENAME_RETRY_MS[retry]);
            continue;
          }
          throw held(`The stale relay lock ${lockFilePath} could not be moved aside (${error?.code || error}); delete it if no relay is running.`);
        }
      }
      if (!fs.existsSync(moved)) {
        if (attempt < 3) continue;
        throw held(`The relay lock ${lockFilePath} keeps changing.`);
      }
      if (!sameLock(moved, judged)) {
        putBack(moved);
        throw held(`Another relay took the lock ${lockFilePath} while this one recovered it.`);
      }
      try { fs.unlinkSync(moved); } catch {}
      logger?.warn?.(`[server] Recovered stale singleton lock: ${lockFilePath} (${staleHolderText(judged.lock, clock())})`);
      try {
        return writeLock();
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        if (attempt >= 3) throw held(`The relay lock ${lockFilePath} keeps changing.`);
      }
    }
  }

  function release() {
    // Closed first: the open handle would refuse this process's own unlink too.
    try { deleteBlock?.close(); } catch {}
    deleteBlock = null;
    const existingLock = safeReadLock(lockFilePath);
    if (!existingLock) return false;
    if (existingLock.pid !== currentPid) return false;
    if (String(existingLock.tokenHash || "") !== currentTokenHash) return false;
    try {
      fs.unlinkSync(lockFilePath);
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") return true;
      throw error;
    }
  }

  return {
    lockFilePath,
    acquire,
    release,
  };
}

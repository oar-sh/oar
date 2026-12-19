import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  OWNER_ALERT_SETTING_KEY,
  OWNER_HASH_SETTING_KEY,
  RELAY_SECRETS_UNREADABLE,
  ROTATED_VIA,
  announceGeneratedToken,
  createOwnerSecretStore,
  relaySecretsPath,
  writeRelaySecretsFile,
} from './owner-secret-store.mjs';
import { createRelaySingletonGuard } from './relay-singleton-guard.mjs';
import {
  AGENT_TOKEN_PREFIX,
  OWNER_TOKEN_PREFIX,
  STEP_TOKEN_PREFIX,
  hashOwnerToken,
  isRelayCredential,
  mintAgentTokenWithKey,
  mintStepTokenWithKey,
  parseAgentToken,
  redactRelayCredentials,
  verifyAgentTokenWithKey,
  verifyStepTokenWithKey,
} from '../../shared/relay-credentials.mjs';

// Values built at run time: no credential-shaped literal lives in the source.
const LEGACY_TOKEN = crypto.randomUUID();
const quiet = { log() {}, warn() {} };

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-owner-secrets-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(dir, 'config.json');
  const previousPath = path.join(dataDir, 'relay-previous.json');
  return { dir, dataDir, configPath, previousPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function settingsStore() {
  const values = new Map();
  return {
    values,
    readSetting: (key) => values.get(key) ?? '',
    writeSetting: (key, value) => { values.set(key, value); },
  };
}

function captureLogger() {
  const lines = [];
  return { lines, log: (line) => lines.push(String(line)), warn: (line) => lines.push(String(line)) };
}

test('first start: the token leaves config.json and relay-previous.json, only its hash is stored, and it still signs in', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN, port: 4321, localhostOnly: true });
    writeJson(env.previousPath, { port: 4320, authToken: LEGACY_TOKEN });
    const logger = captureLogger();
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger });
    const boot = store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath, previousPath: env.previousPath });

    assert.equal(boot.change, 'migrated');
    assert.equal(boot.generatedToken, '');
    const config = readJson(env.configPath);
    assert.equal(config.authToken, undefined, 'no authToken in the config');
    assert.equal(config.port, 4321, 'the rest of the config is kept');
    assert.equal(readJson(env.previousPath).authToken, undefined, 'no token in relay-previous.json');
    assert.equal(readJson(env.previousPath).port, 4320);

    const raw = fs.readFileSync(relaySecretsPath(env.dataDir), 'utf8');
    assert.ok(!raw.includes(LEGACY_TOKEN), 'the secrets file holds no plain token');
    const secrets = JSON.parse(raw);
    assert.equal(secrets.version, 1);
    assert.equal(secrets.owner.hash, hashOwnerToken(LEGACY_TOKEN));
    assert.equal(secrets.owner.legacyPlaintext, true);
    assert.equal(secrets.owner.rotatedAt, null);
    assert.ok(secrets.agentKey.length >= 43);
    if (process.platform !== 'win32') { // host-platform: POSIX file modes exist only off Windows
      assert.equal(fs.statSync(relaySecretsPath(env.dataDir)).mode & 0o777, 0o600);
    }

    assert.equal(store.verifyOwnerToken(LEGACY_TOKEN), true, 'the old token still signs in');
    assert.equal(store.verifyOwnerToken(`${LEGACY_TOKEN}x`), false);
    assert.equal(store.verifyOwnerToken(''), false);
    assert.equal(store.legacyTokenThisBoot(), LEGACY_TOKEN, 'known on this boot only (pairing conversion)');
    assert.equal(store.migratedOwnerToken(), LEGACY_TOKEN, 'the migration boot converts the `own` pairings');
    assert.ok(logger.lines.every((line) => !line.includes(LEGACY_TOKEN)), 'never logged');

    // The next start reads the file and needs nothing from the config.
    const next = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    assert.equal(next.bootstrap({ config: readJson(env.configPath), configPath: env.configPath }).change, 'loaded');
    assert.equal(next.verifyOwnerToken(LEGACY_TOKEN), true);
    assert.equal(next.legacyTokenThisBoot(), '');
  } finally {
    env.cleanup();
  }
});

test('a config that cannot be rewritten: the relay runs on the hash with a warning', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN, port: 4321 });
    const logger = captureLogger();
    const fsImpl = {
      ...fs,
      renameSync(from, to) {
        if (path.resolve(to) === path.resolve(env.configPath)) {
          const error = new Error('read-only');
          error.code = 'EROFS';
          throw error;
        }
        return fs.renameSync(from, to);
      },
    };
    const store = createOwnerSecretStore({ dataDir: env.dataDir, fsImpl, logger });
    store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    assert.equal(store.verifyOwnerToken(LEGACY_TOKEN), true);
    assert.ok(fs.existsSync(relaySecretsPath(env.dataDir)));
    assert.ok(logger.lines.some((line) => /config\.json still holds the token/.test(line)));
  } finally {
    env.cleanup();
  }
});

test('a secrets file that cannot be written: in-memory hash, config left alone, one warning', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN, port: 4321 });
    const logger = captureLogger();
    const fsImpl = {
      ...fs,
      writeFileSync(file, ...rest) {
        if (String(file).includes('relay-secrets.json')) {
          const error = new Error('no space');
          error.code = 'ENOSPC';
          throw error;
        }
        return fs.writeFileSync(file, ...rest);
      },
    };
    const store = createOwnerSecretStore({ dataDir: env.dataDir, fsImpl, logger });
    const boot = store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    assert.equal(boot.persisted, false);
    assert.equal(store.isPersisted(), false);
    assert.equal(store.verifyOwnerToken(LEGACY_TOKEN), true);
    assert.equal(readJson(env.configPath).authToken, LEGACY_TOKEN, 'no lockout: the config keeps the token');
    assert.equal(logger.lines.filter((line) => /could not be written/.test(line)).length, 1);
  } finally {
    env.cleanup();
  }
});

test('a secrets file that exists but cannot be read stops the start; nothing is written over it', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN });
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    const file = relaySecretsPath(env.dataDir);
    const before = fs.readFileSync(file, 'utf8');

    for (const code of ['EACCES', 'EBUSY', 'EPERM']) {
      const writes = [];
      const fsImpl = {
        ...fs,
        readFileSync(target, ...rest) {
          if (path.resolve(String(target)) === path.resolve(file)) throw Object.assign(new Error(code), { code });
          return fs.readFileSync(target, ...rest);
        },
        writeFileSync(target, ...rest) { writes.push(String(target)); return fs.writeFileSync(target, ...rest); },
        renameSync(from, to) { writes.push(String(to)); return fs.renameSync(from, to); },
      };
      const next = createOwnerSecretStore({ dataDir: env.dataDir, fsImpl, logger: quiet });
      assert.throws(
        () => next.bootstrap({ config: {}, configPath: env.configPath, argvToken: crypto.randomUUID() }),
        (error) => error.code === RELAY_SECRETS_UNREADABLE && error.message.includes(file) && error.message.includes(code),
      );
      assert.deepEqual(writes, [], `${code}: nothing written`);
      assert.equal(next.hasOwner(), false, 'no token in force');
      assert.throws(() => next.rotateOwnerToken({ reason: 'test' }), 'no rotation over it either');
      assert.deepEqual(writes, []);
    }
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'the file is untouched');

    // The same holds for a folder where the file should be (EISDIR).
    const odd = scratch();
    try {
      fs.mkdirSync(relaySecretsPath(odd.dataDir));
      const store2 = createOwnerSecretStore({ dataDir: odd.dataDir, logger: quiet });
      assert.throws(() => store2.bootstrap({ config: {}, configPath: odd.configPath }), { code: RELAY_SECRETS_UNREADABLE });
      assert.equal(fs.statSync(relaySecretsPath(odd.dataDir)).isDirectory(), true);
    } finally {
      odd.cleanup();
    }
  } finally {
    env.cleanup();
  }
});

test('the secrets file is written to a temp file, synced to disk, then renamed', () => {
  const env = scratch();
  try {
    const calls = [];
    const fsImpl = {
      ...fs,
      writeFileSync(target, ...rest) { calls.push(['write', path.basename(String(target))]); return fs.writeFileSync(target, ...rest); },
      fsyncSync(fd) { calls.push(['fsync']); return fs.fsyncSync(fd); },
      renameSync(from, to) { calls.push(['rename', path.basename(String(to))]); return fs.renameSync(from, to); },
    };
    const file = relaySecretsPath(env.dataDir);
    writeRelaySecretsFile(file, { version: 1, owner: { hash: hashOwnerToken(LEGACY_TOKEN) }, agentKey: '' }, { fsImpl });
    const write = calls.findIndex(([kind]) => kind === 'write');
    const fsync = calls.findIndex(([kind]) => kind === 'fsync');
    const rename = calls.findIndex(([kind]) => kind === 'rename');
    assert.ok(write >= 0 && fsync > write && rename > fsync, `write, fsync, rename in that order: ${JSON.stringify(calls)}`);
    assert.match(calls[write][1], /\.tmp$/);
    assert.equal(calls[rename][1], 'relay-secrets.json');
    assert.equal(readJson(file).owner.hash, hashOwnerToken(LEGACY_TOKEN));
  } finally {
    env.cleanup();
  }
});

test('fresh install: an oaro1_ token is generated once, only its hash is written', () => {
  const env = scratch();
  try {
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    const boot = store.bootstrap({ config: {}, configPath: env.configPath });
    assert.equal(boot.change, 'generated');
    assert.ok(boot.generatedToken.startsWith(OWNER_TOKEN_PREFIX));
    assert.equal(boot.generatedToken.length, OWNER_TOKEN_PREFIX.length + 43);
    assert.ok(!fs.readFileSync(relaySecretsPath(env.dataDir), 'utf8').includes(boot.generatedToken));
    assert.equal(store.verifyOwnerToken(boot.generatedToken), true);
    assert.equal(readJson(relaySecretsPath(env.dataDir)).owner.legacyPlaintext, false);
  } finally {
    env.cleanup();
  }
});

test('--token: taken on the first start only; once relay-secrets.json exists it is ignored with a warning', () => {
  const env = scratch();
  try {
    // First start with no config token: the command line's token moves in.
    const first = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    assert.equal(first.bootstrap({ config: {}, configPath: env.configPath, argvToken: LEGACY_TOKEN }).change, 'migrated');
    assert.equal(first.verifyOwnerToken(LEGACY_TOKEN), true);
    assert.equal(first.argvTokenGiven(), true);

    const other = crypto.randomUUID();
    const logger = captureLogger();
    const second = createOwnerSecretStore({ dataDir: env.dataDir, logger });
    second.bootstrap({ config: {}, configPath: env.configPath, argvToken: other });
    assert.equal(second.verifyOwnerToken(other), false, 'argv never overrides the stored hash');
    assert.equal(second.verifyOwnerToken(LEGACY_TOKEN), true);
    assert.equal(second.ownerTokenHash(), hashOwnerToken(LEGACY_TOKEN));
    assert.equal(second.storedOwnerHash(), hashOwnerToken(LEGACY_TOKEN));
    assert.equal(second.legacyTokenThisBoot(), '', 'an ignored value is no legacy token');
    assert.equal(second.argvTokenGiven(), true, 'the person is told to stop and start once');
    assert.ok(logger.lines.some((line) => /visible to other processes/.test(line)));
    assert.ok(logger.lines.some((line) => /is ignored/.test(line)));
    assert.ok(logger.lines.every((line) => !line.includes(other)), 'never logged');

    // The same value as stored: a warning only.
    const same = captureLogger();
    const third = createOwnerSecretStore({ dataDir: env.dataDir, logger: same });
    third.bootstrap({ config: {}, configPath: env.configPath, argvToken: LEGACY_TOKEN });
    assert.equal(third.verifyOwnerToken(LEGACY_TOKEN), true);
    assert.ok(!same.lines.some((line) => /is ignored/.test(line)));

    // A file that is there but malformed is not a first start either.
    fs.writeFileSync(relaySecretsPath(env.dataDir), '{ not json');
    const fourth = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    fourth.bootstrap({ config: {}, configPath: env.configPath, argvToken: other });
    assert.equal(fourth.verifyOwnerToken(other), false);
  } finally {
    env.cleanup();
  }
});

test('B1: --token of an earlier supervisor + rotate + self-restart: the new token stays valid, the old one is refused', () => {
  const env = scratch();
  try {
    // 0.9.26's launcher: the token in config.json and on the supervisor's argv.
    writeJson(env.configPath, { authToken: LEGACY_TOKEN });
    const boot = (argvToken) => {
      const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
      store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath, argvToken });
      return store;
    };
    const updated = boot(LEGACY_TOKEN);
    const { token } = updated.rotateOwnerToken({ reason: 'test', via: ROTATED_VIA.relay });
    // The old supervisor relaunches the runtime with its own argv (exit 75).
    const restarted = boot(LEGACY_TOKEN);
    assert.equal(restarted.verifyOwnerToken(token), true, 'the new token stays valid');
    assert.equal(restarted.verifyOwnerToken(LEGACY_TOKEN), false, 'the old token is refused');
    assert.equal(restarted.argvTokenGiven(), true);
  } finally {
    env.cleanup();
  }
});

test('agent tokens: per session and cli, derived from agentKey, tampered or foreign ones refused', () => {
  const env = scratch();
  try {
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({ config: {}, configPath: env.configPath });
    const session = store.mintAgentToken({ kind: 's', subject: 'conv-123' });
    const cli = store.mintAgentToken({ kind: 'c' });
    assert.ok(session.startsWith(`${AGENT_TOKEN_PREFIX}s.`));
    assert.ok(cli.startsWith(`${AGENT_TOKEN_PREFIX}c.`));
    assert.deepEqual(store.verifyAgentToken(session), { kind: 's', subject: 'conv-123' });
    assert.deepEqual(store.verifyAgentToken(cli), { kind: 'c', subject: 'cli' });
    assert.equal(store.mintAgentToken({ kind: 's', subject: 'conv-123' }), session, 'derived: the same every time');

    // Tampering: another subject with the same MAC, a flipped MAC byte, another kind.
    const parsed = parseAgentToken(session);
    const otherSubject = `${AGENT_TOKEN_PREFIX}s.${Buffer.from('conv-999').toString('base64url')}.${parsed.mac.toString('base64url')}`;
    assert.equal(store.verifyAgentToken(otherSubject), null);
    const flipped = session.slice(0, -2) + (session.at(-2) === 'A' ? 'B' : 'A') + session.at(-1);
    assert.equal(store.verifyAgentToken(flipped), null);
    // The MAC's last character carries two unused bits: setting them spells
    // the same bytes another way, and is refused. One token, one spelling.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(session.at(-1));
    assert.equal(last & 3, 0, 'a minted MAC is canonical');
    for (const unused of [1, 2, 3]) {
      const respelled = `${session.slice(0, -1)}${alphabet[last | unused]}`;
      assert.deepEqual(Buffer.from(respelled.split('.').at(-1), 'base64url'), parsed.mac, 'the same bytes');
      assert.equal(parseAgentToken(respelled), null);
      assert.equal(store.verifyAgentToken(respelled), null);
    }
    assert.equal(store.verifyAgentToken(session.replace(`${AGENT_TOKEN_PREFIX}s.`, `${AGENT_TOKEN_PREFIX}c.`)), null);
    assert.equal(store.verifyAgentToken('oara1_s.x.y'), null);
    assert.equal(store.verifyAgentToken(''), null);
    // A token of another relay (another key) is not ours.
    const foreignKey = crypto.randomBytes(32);
    assert.equal(store.verifyAgentToken(mintAgentTokenWithKey(foreignKey, { kind: 's', subject: 'conv-123' })), null);
    assert.deepEqual(verifyAgentTokenWithKey(foreignKey, mintAgentTokenWithKey(foreignKey, { kind: 's', subject: 'a' })), { kind: 's', subject: 'a' });
    // An agent token is never an owner token.
    assert.equal(store.verifyOwnerToken(session), false);
  } finally {
    env.cleanup();
  }
});

test('rotateOwnerToken: the old token fails at once, the new one works, agent tokens and listeners carry on', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN });
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    const agentToken = store.mintAgentToken({ kind: 's', subject: 'conv-1' });
    const events = [];
    store.onRotate((event) => events.push(event));

    const { token, rotatedAt } = store.rotateOwnerToken({ reason: 'test', via: ROTATED_VIA.relay });
    assert.ok(token.startsWith(OWNER_TOKEN_PREFIX));
    assert.equal(store.verifyOwnerToken(LEGACY_TOKEN), false, 'the old token is refused at once');
    assert.equal(store.verifyOwnerToken(token), true);
    assert.deepEqual(store.verifyAgentToken(agentToken), { kind: 's', subject: 'conv-1' }, 'agentKey does not rotate');
    assert.equal(events.length, 1);
    assert.equal(events[0].reason, 'test');
    const secrets = readJson(relaySecretsPath(env.dataDir));
    assert.equal(secrets.owner.hash, hashOwnerToken(token));
    assert.equal(secrets.owner.rotatedAt, rotatedAt);
    assert.equal(secrets.owner.legacyPlaintext, false);
    assert.ok(!JSON.stringify(secrets).includes(token));

    // A process started after the rotation agrees.
    const later = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    later.load();
    assert.equal(later.verifyOwnerToken(token), true);
    assert.equal(later.verifyOwnerToken(LEGACY_TOKEN), false);
  } finally {
    env.cleanup();
  }
});

test('a rotation whose write fails leaves the old token working', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN });
    let failWrites = false;
    const fsImpl = {
      ...fs,
      writeFileSync(file, ...rest) {
        if (failWrites && String(file).includes('relay-secrets.json')) throw Object.assign(new Error('disk'), { code: 'EIO' });
        return fs.writeFileSync(file, ...rest);
      },
    };
    const store = createOwnerSecretStore({ dataDir: env.dataDir, fsImpl, logger: quiet });
    store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    failWrites = true;
    assert.throws(() => store.rotateOwnerToken({ reason: 'test' }));
    assert.equal(store.verifyOwnerToken(LEGACY_TOKEN), true);
  } finally {
    env.cleanup();
  }
});

test('changed outside OAR: a hand-written owner hash raises the alert; a CLI rotation that records itself does not', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN });
    const settings = settingsStore();
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    assert.deepEqual(store.reconcileWithSettings(settings), { alert: null });
    assert.equal(JSON.parse(settings.values.get(OWNER_HASH_SETTING_KEY)).hash, hashOwnerToken(LEGACY_TOKEN));

    // `oar setup --new-token` rotates through the same store, from the CLI.
    const cli = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    cli.load();
    const rotated = cli.rotateOwnerToken({ reason: 'oar setup --new-token', via: ROTATED_VIA.cli });
    assert.equal(cli.recordOwnerHash(settings), true, 'the CLI writes the database copy itself');
    const afterCli = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    afterCli.bootstrap({ config: {}, configPath: env.configPath });
    assert.equal(afterCli.reconcileWithSettings(settings).alert, null);
    assert.equal(afterCli.verifyOwnerToken(rotated.token), true);

    // A process writes its own owner hash into the file.
    const file = relaySecretsPath(env.dataDir);
    const tampered = readJson(file);
    tampered.owner.hash = hashOwnerToken(crypto.randomUUID());
    delete tampered.owner.rotatedVia;
    writeJson(file, tampered);
    const logger = captureLogger();
    const afterTamper = createOwnerSecretStore({ dataDir: env.dataDir, logger });
    afterTamper.bootstrap({ config: {}, configPath: env.configPath });
    const { alert } = afterTamper.reconcileWithSettings(settings);
    assert.equal(alert?.reason, 'file');
    assert.ok(logger.lines.some((line) => /changed outside OAR/.test(line)));
    assert.equal(JSON.parse(settings.values.get(OWNER_ALERT_SETTING_KEY)).reason, 'file', 'kept until acknowledged');

    // The alert stays on the next boot, until it is cleared.
    const nextBoot = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    nextBoot.bootstrap({ config: {}, configPath: env.configPath });
    assert.equal(nextBoot.reconcileWithSettings(settings).alert?.reason, 'file');
    nextBoot.clearAlert(settings);
    assert.equal(nextBoot.ownerTokenAlert(), null);
  } finally {
    env.cleanup();
  }
});

test('an authToken that reappears in config.json becomes the owner token, is moved out again and reported', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN });
    const settings = settingsStore();
    const first = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    first.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    first.reconcileWithSettings(settings);

    const handEdited = crypto.randomUUID();
    writeJson(env.configPath, { ...readJson(env.configPath), authToken: handEdited });
    const second = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    const boot = second.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    assert.equal(boot.change, 'config-reappeared');
    assert.equal(second.verifyOwnerToken(handEdited), true);
    assert.equal(second.verifyOwnerToken(LEGACY_TOKEN), false);
    assert.equal(readJson(env.configPath).authToken, undefined);
    assert.equal(second.reconcileWithSettings(settings).alert?.reason, 'config');
  } finally {
    env.cleanup();
  }
});

test('the singleton guard accepts a pre-upgrade lock by the stored hash', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN });
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    const lockPath = path.join(env.dataDir, 'relay-server.lock');
    // An older build's lock: the plain token.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999, token: LEGACY_TOKEN, startedAt: 'x' }));
    const guard = createRelaySingletonGuard({ lockPath, pid: 1000, tokenHash: store.ownerTokenHash(), isProcessAlive: () => true });
    assert.throws(() => guard.acquire(), /already running/, 'the same owner hash: the same relay');
    // A lock written with the hash releases for the same pid and hash.
    fs.rmSync(lockPath);
    createRelaySingletonGuard({ lockPath, pid: 5, token: LEGACY_TOKEN, isProcessAlive: () => false }).acquire();
    assert.equal(createRelaySingletonGuard({ lockPath, pid: 5, tokenHash: store.ownerTokenHash(), isProcessAlive: () => false }).release(), true);
  } finally {
    env.cleanup();
  }
});

test('credential prefixes are redacted by shape and recognised for the preview proxy', () => {
  const owner = `${OWNER_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const agent = mintAgentTokenWithKey(crypto.randomBytes(32), { kind: 's', subject: 'conv-1' });
  const proof = `oark1_${crypto.randomBytes(32).toString('base64url')}`;
  const text = `owner=${owner} agent ${agent} key ${proof} done`;
  const redacted = redactRelayCredentials(text);
  assert.ok(!redacted.includes(owner) && !redacted.includes(agent) && !redacted.includes(proof));
  assert.equal(redacted, 'owner=[token] agent [token] key [token] done');
  assert.equal(isRelayCredential(owner), true);
  assert.equal(isRelayCredential(agent), true);
  assert.equal(isRelayCredential(proof), true, 'a browser session\'s proof key too');
  assert.equal(isRelayCredential(LEGACY_TOKEN), false);
});

test('a fresh headless first start prints no token; a terminal sees it once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-headless-'));
  try {
    const store = createOwnerSecretStore({ dataDir: path.join(dir, 'data'), logger: quiet });
    const boot = store.bootstrap({ config: {}, configPath: path.join(dir, 'config.json') });
    assert.ok(boot.generatedToken.startsWith(OWNER_TOKEN_PREFIX));
    // No terminal: stdout goes to a log file agents can read.
    const written = [];
    const logged = [];
    assert.equal(announceGeneratedToken(boot.generatedToken, { isTTY: false, write: (text) => written.push(text), log: (line) => logged.push(line) }), 'withheld');
    assert.deepEqual(written, []);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].includes(boot.generatedToken), false);
    assert.match(logged[0], /oar setup --new-token/);
    // A terminal: shown once.
    const shown = [];
    assert.equal(announceGeneratedToken(boot.generatedToken, { isTTY: true, write: (text) => shown.push(text), log: () => assert.fail('no log line') }), 'shown');
    assert.equal(shown.length, 1);
    assert.ok(shown[0].includes(boot.generatedToken));
    // A start that made no token says nothing.
    assert.equal(announceGeneratedToken('', { isTTY: true, write: () => assert.fail(), log: () => assert.fail() }), 'none');
    // Recovery with no browser session: a new token (oar setup --new-token
    // goes through rotateOwnerToken); the agent key, and with it every agent
    // token, survives it.
    const agentKeyBefore = JSON.parse(fs.readFileSync(relaySecretsPath(path.join(dir, 'data')), 'utf8')).agentKey;
    const rotated = store.rotateOwnerToken({ reason: 'oar setup --new-token', via: ROTATED_VIA.cli });
    assert.notEqual(rotated.token, boot.generatedToken);
    assert.equal(store.verifyOwnerToken(boot.generatedToken), false);
    assert.equal(store.verifyOwnerToken(rotated.token), true);
    assert.equal(JSON.parse(fs.readFileSync(relaySecretsPath(path.join(dir, 'data')), 'utf8')).agentKey, agentKeyBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S6: a rotatedVia "cli" in the file is not believed; only a recorded rotation is', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN });
    const settings = settingsStore();
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    store.reconcileWithSettings(settings);

    // A process writes its own hash and says the CLI did it, just now.
    const file = relaySecretsPath(env.dataDir);
    const forged = readJson(file);
    forged.owner = { ...forged.owner, hash: hashOwnerToken(crypto.randomUUID()), rotatedVia: ROTATED_VIA.cli, rotatedAt: new Date(Date.now() + 60_000).toISOString() };
    writeJson(file, forged);
    const next = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    next.bootstrap({ config: {}, configPath: env.configPath });
    assert.equal(next.reconcileWithSettings(settings).alert?.reason, 'file', 'the alarm is raised');
  } finally {
    env.cleanup();
  }
});

test('S6: a relay that stopped between the file and the database copy raises no alarm; an older relay rotation does', () => {
  const env = scratch();
  try {
    writeJson(env.configPath, { authToken: LEGACY_TOKEN });
    const settings = settingsStore();
    let clock = Date.parse('2026-11-01T10:00:00.000Z');
    const now = () => new Date(clock);
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet, now });
    store.bootstrap({ config: readJson(env.configPath), configPath: env.configPath });
    store.reconcileWithSettings(settings);

    // Rotation by the relay; the copy is never written (a crash, a database
    // that refused the write).
    clock += 60_000;
    const { token } = store.rotateOwnerToken({ reason: 'test', via: ROTATED_VIA.relay });
    const logger = captureLogger();
    clock += 60_000;
    const restarted = createOwnerSecretStore({ dataDir: env.dataDir, logger, now });
    restarted.bootstrap({ config: {}, configPath: env.configPath });
    assert.equal(restarted.reconcileWithSettings(settings).alert, null, 'no false alarm');
    assert.equal(JSON.parse(settings.values.get(OWNER_HASH_SETTING_KEY)).hash, hashOwnerToken(token), 'the copy is brought up to date');
    assert.ok(logger.lines.some((line) => /rotated by this relay after the database last recorded it/.test(line)));

    // A "relay" rotation older than the copy (a database restored from a
    // backup newer than the file, or a forged file) is not one.
    const file = relaySecretsPath(env.dataDir);
    const older = readJson(file);
    older.owner = { ...older.owner, hash: hashOwnerToken(crypto.randomUUID()), rotatedVia: ROTATED_VIA.relay, rotatedAt: '2026-01-01T00:00:00.000Z' };
    writeJson(file, older);
    const third = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet, now });
    third.bootstrap({ config: {}, configPath: env.configPath });
    assert.equal(third.reconcileWithSettings(settings).alert?.reason, 'file');
  } finally {
    env.cleanup();
  }
});

test('S6: a failed database copy is logged, not swallowed', () => {
  const env = scratch();
  try {
    const logger = captureLogger();
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger });
    store.bootstrap({ config: {}, configPath: env.configPath });
    assert.equal(store.recordOwnerHash({ writeSetting: () => { throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' }); } }), false);
    assert.ok(logger.lines.some((line) => /could not be written \(SQLITE_BUSY\)/.test(line)));
  } finally {
    env.cleanup();
  }
});

const BOT_TOKEN = '123456:TEST-not-a-real-token';
const OTHER_BOT_TOKEN = '654321:TEST-also-not-a-real-token';

test('bot tokens: stored in relay-secrets.json under the bot id, kept by the next start and by an owner rotation', () => {
  const env = scratch();
  try {
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({});
    const ownerHash = store.ownerTokenHash();
    const saved = store.setBotToken('bot_1', ` ${BOT_TOKEN} `);
    assert.equal(saved.botId, 'bot_1');
    assert.equal(saved.createdAt, saved.updatedAt);
    assert.equal(store.botToken('bot_1'), BOT_TOKEN);
    assert.equal(store.hasBotToken('bot_1'), true);
    assert.equal(store.hasBotToken('bot_2'), false);
    assert.equal(store.botToken('bot_2'), '');
    assert.deepEqual(readJson(relaySecretsPath(env.dataDir)).bots, { bot_1: { token: BOT_TOKEN, createdAt: saved.createdAt, updatedAt: saved.updatedAt } });

    store.setBotToken('bot_2', OTHER_BOT_TOKEN);
    const replaced = store.setBotToken('bot_1', OTHER_BOT_TOKEN);
    assert.equal(replaced.createdAt, saved.createdAt, 'a new token keeps when the bot came');
    assert.deepEqual(store.botTokenIds().sort(), ['bot_1', 'bot_2']);

    store.rotateOwnerToken({ reason: 'test' });
    assert.notEqual(store.ownerTokenHash(), ownerHash);
    const next = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    assert.equal(next.bootstrap({}).change, 'loaded');
    assert.equal(next.botToken('bot_1'), OTHER_BOT_TOKEN);
    assert.equal(next.botToken('bot_2'), OTHER_BOT_TOKEN);
    assert.equal(next.verifyAgentToken(next.mintAgentToken({ subject: 'conv-a' }))?.subject, 'conv-a', 'the agent key is untouched');

    assert.equal(next.deleteBotToken('bot_1'), true);
    assert.equal(next.deleteBotToken('bot_1'), false);
    assert.equal(next.botToken('bot_1'), '');
    assert.deepEqual(Object.keys(readJson(relaySecretsPath(env.dataDir)).bots), ['bot_2']);
    next.deleteBotToken('bot_2');
    assert.equal('bots' in readJson(relaySecretsPath(env.dataDir)), false, 'no empty bots entry is left');
  } finally {
    env.cleanup();
  }
});

test('bot tokens: a bad id or token is refused and nothing is written', () => {
  const env = scratch();
  try {
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({});
    const before = fs.readFileSync(relaySecretsPath(env.dataDir), 'utf8');
    for (const id of ['', '__proto__', 'a b', 'x'.repeat(65), '-lead']) {
      assert.throws(() => store.setBotToken(id, BOT_TOKEN), /bot id/, id);
    }
    for (const token of ['', 'TEST-not-a-real-token', '123456:short']) {
      assert.throws(() => store.setBotToken('bot_1', token), /bot token/);
    }
    assert.equal(fs.readFileSync(relaySecretsPath(env.dataDir), 'utf8'), before);
    assert.equal(store.botToken('__proto__'), '');
    assert.equal(store.botToken('constructor'), '');
    assert.equal(store.deleteBotToken('__proto__'), false);
  } finally {
    env.cleanup();
  }
});

test('bot tokens: a write keeps an owner rotation another process made on disk', () => {
  const env = scratch();
  try {
    const relay = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    relay.bootstrap({});
    relay.setBotToken('bot_1', BOT_TOKEN);
    // `oar setup --new-token` while the relay runs: its own store, same file.
    const cli = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    cli.load();
    const { token } = cli.rotateOwnerToken({ reason: 'test', via: ROTATED_VIA.cli });
    const rotatedHash = hashOwnerToken(token);
    assert.equal(readJson(relaySecretsPath(env.dataDir)).bots.bot_1.token, BOT_TOKEN, 'the rotation keeps the bot tokens');

    relay.setBotToken('bot_2', OTHER_BOT_TOKEN);
    const onDisk = readJson(relaySecretsPath(env.dataDir));
    assert.equal(onDisk.owner.hash, rotatedHash, 'the relay did not write its older owner hash back');
    assert.deepEqual(Object.keys(onDisk.bots).sort(), ['bot_1', 'bot_2']);
    assert.equal(relay.botToken('bot_2'), OTHER_BOT_TOKEN);
  } finally {
    env.cleanup();
  }
});

test('bot tokens: malformed entries are dropped on read; an unreadable file refuses the write', () => {
  const env = scratch();
  try {
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({});
    const file = relaySecretsPath(env.dataDir);
    const secrets = readJson(file);
    writeJson(file, { ...secrets, bots: { bot_1: { token: BOT_TOKEN }, 'bad id': { token: BOT_TOKEN }, bot_3: { token: 'nope' }, bot_4: 'x' } });
    const next = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    next.bootstrap({});
    assert.deepEqual(next.botTokenIds(), ['bot_1']);

    const fsImpl = { ...fs, readFileSync(target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(file)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return fs.readFileSync(target, ...rest);
    } };
    const locked = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet, fsImpl });
    assert.throws(() => locked.setBotToken('bot_2', OTHER_BOT_TOKEN), /could not be read/);
    assert.equal(readJson(file).bots.bot_2, undefined);
  } finally {
    env.cleanup();
  }
});

test('bot webhook secret hash: kept beside the token, lowercased, kept by a new token, cleared, and gone with the bot', () => {
  const env = scratch();
  try {
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({});
    const hash = 'AB'.repeat(32);
    assert.throws(() => store.setBotWebhookSecretHash('bot_1', hash), /no token/);
    store.setBotToken('bot_1', BOT_TOKEN);
    assert.equal(store.botWebhookSecretHash('bot_1'), '');
    for (const bad of ['', 'ab', 'g'.repeat(64), 'a'.repeat(65)]) {
      assert.throws(() => store.setBotWebhookSecretHash('bot_1', bad), /64 hex/);
    }
    assert.equal(store.setBotWebhookSecretHash('bot_1', hash), true);
    assert.equal(store.botWebhookSecretHash('bot_1'), hash.toLowerCase());
    assert.equal(readJson(relaySecretsPath(env.dataDir)).bots.bot_1.webhookSecretHash, hash.toLowerCase());
    store.setBotToken('bot_1', BOT_TOKEN.replace('token', 'token-new'));
    const next = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    next.bootstrap({});
    assert.equal(next.botWebhookSecretHash('bot_1'), hash.toLowerCase(), 'kept by a new token and by the next start');
    next.setBotWebhookSecretHash('bot_1', null);
    assert.equal(next.botWebhookSecretHash('bot_1'), '');
    assert.equal('webhookSecretHash' in readJson(relaySecretsPath(env.dataDir)).bots.bot_1, false);
    next.setBotWebhookSecretHash('bot_1', hash);
    next.deleteBotToken('bot_1');
    assert.equal(next.botWebhookSecretHash('bot_1'), '');
    const file = relaySecretsPath(env.dataDir);
    writeJson(file, { ...readJson(file), bots: { bot_2: { token: BOT_TOKEN, webhookSecretHash: 'not-hex' } } });
    const third = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    third.bootstrap({});
    assert.equal(third.botToken('bot_2'), BOT_TOKEN);
    assert.equal(third.botWebhookSecretHash('bot_2'), '', 'a malformed hash is dropped, the token kept');
  } finally {
    env.cleanup();
  }
});

// ─── Step tokens (S3.7) ───────────────────────────────────────────────────────

const STEP_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** A step token built by hand: the same MAC the relay makes, for any id (also one it refuses to mint). */
function handMadeStepToken(key, id) {
  const mac = crypto.createHmac('sha256', key).update(Buffer.concat([Buffer.from('step\u0000', 'utf8'), Buffer.from(id, 'utf8')])).digest();
  return `${STEP_TOKEN_PREFIX}${Buffer.from(id, 'utf8').toString('base64url')}.${mac.toString('base64url')}`;
}

/** `value` with the unused low bits of the character at `index` set: the same bytes, another spelling. */
function respell(value, index, unused) {
  const at = STEP_ALPHABET.indexOf(value[index]);
  return `${value.slice(0, index)}${STEP_ALPHABET[at | unused]}${value.slice(index + 1)}`;
}

test('step tokens: minted by the store, verified back to their conversation; another key, a tampered MAC or id refused (S3.7)', () => {
  const env = scratch();
  try {
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({ config: {}, configPath: env.configPath });
    const token = store.mintStepToken('conv-123');
    assert.ok(token.startsWith(STEP_TOKEN_PREFIX));
    assert.equal(token.split('.').length, 2);
    assert.deepEqual(store.verifyStepToken(token), { conversationId: 'conv-123' });
    assert.equal(store.mintStepToken('conv-123'), token, 'derived: the same every time');
    assert.notEqual(store.mintStepToken('conv-124'), token);

    // Another subject with this MAC, a flipped MAC character.
    const [idPart, macPart] = token.slice(STEP_TOKEN_PREFIX.length).split('.');
    const otherId = `${STEP_TOKEN_PREFIX}${Buffer.from('conv-999').toString('base64url')}.${macPart}`;
    assert.equal(store.verifyStepToken(otherId), null);
    const middle = token.length - 20;
    const flipped = `${token.slice(0, middle)}${token[middle] === 'A' ? 'B' : 'A'}${token.slice(middle + 1)}`;
    assert.equal(store.verifyStepToken(flipped), null);
    // Shape: one dot, no padding, no third part, nothing at all.
    for (const bad of [`${token}.x`, `${STEP_TOKEN_PREFIX}${idPart}`, `${STEP_TOKEN_PREFIX}${idPart}=.${macPart}`, `${STEP_TOKEN_PREFIX}.${macPart}`, `${token.slice(0, -1)}`, STEP_TOKEN_PREFIX, '']) {
      assert.equal(store.verifyStepToken(bad), null);
    }
    // A step token of another relay (another key) is not ours, and verifies under its own key.
    const foreignKey = crypto.randomBytes(32);
    const foreign = mintStepTokenWithKey(foreignKey, 'conv-123');
    assert.notEqual(foreign, token);
    assert.equal(store.verifyStepToken(foreign), null);
    assert.deepEqual(verifyStepTokenWithKey(foreignKey, foreign), { conversationId: 'conv-123' });
    assert.equal(verifyStepTokenWithKey(crypto.randomBytes(32), foreign), null);
    // A step token is never an owner token.
    assert.equal(store.verifyOwnerToken(token), false);
  } finally {
    env.cleanup();
  }
});

test('step tokens: one spelling only; a MAC or id with its unused base64url bits set is refused (S3.7)', () => {
  const key = crypto.randomBytes(32);
  // 8 bytes of id and 32 of MAC: each part's last character carries two unused bits.
  const token = mintStepTokenWithKey(key, 'conv-123');
  assert.deepEqual(verifyStepTokenWithKey(key, token), { conversationId: 'conv-123' });
  const [idPart, macPart] = token.slice(STEP_TOKEN_PREFIX.length).split('.');
  assert.equal(STEP_ALPHABET.indexOf(macPart.at(-1)) & 3, 0, 'a minted MAC is canonical');
  assert.equal(STEP_ALPHABET.indexOf(idPart.at(-1)) & 3, 0, 'a minted id is canonical');
  const idEnd = STEP_TOKEN_PREFIX.length + idPart.length - 1;
  for (const unused of [1, 2, 3]) {
    const macRespelled = respell(token, token.length - 1, unused);
    assert.deepEqual(Buffer.from(macRespelled.split('.').at(-1), 'base64url'), Buffer.from(macPart, 'base64url'), 'the same MAC bytes');
    assert.equal(verifyStepTokenWithKey(key, macRespelled), null, `MAC respelled (${unused})`);
    const idRespelled = respell(token, idEnd, unused);
    const respelledIdPart = idRespelled.slice(STEP_TOKEN_PREFIX.length).split('.')[0];
    assert.equal(Buffer.from(respelledIdPart, 'base64url').toString('utf8'), 'conv-123', 'the same id bytes');
    assert.equal(verifyStepTokenWithKey(key, idRespelled), null, `id respelled (${unused})`);
  }
  // Standard base64 in place of base64url is another spelling too.
  const slashed = mintStepTokenWithKey(key, 'ÿÿÿ');
  assert.match(slashed.slice(STEP_TOKEN_PREFIX.length).split('.')[0], /[-_]/, 'this id needs a base64url-only character');
  const standard = `${STEP_TOKEN_PREFIX}${Buffer.from('ÿÿÿ', 'utf8').toString('base64')}.${slashed.split('.')[1]}`;
  assert.equal(verifyStepTokenWithKey(key, standard), null);
});

test('step tokens and agent tokens never stand for each other under one key (S3.7)', () => {
  const key = crypto.randomBytes(32);
  const step = mintStepTokenWithKey(key, 'conv-1');
  const agent = mintAgentTokenWithKey(key, { kind: 's', subject: 'conv-1' });
  assert.equal(verifyAgentTokenWithKey(key, step), null);
  assert.equal(verifyStepTokenWithKey(key, agent), null);
  assert.equal(parseAgentToken(step), null);
  // Their MACs differ, and neither one in the other's frame verifies.
  const [stepId, stepMac] = step.slice(STEP_TOKEN_PREFIX.length).split('.');
  const [, agentSubject, agentMac] = agent.slice(AGENT_TOKEN_PREFIX.length).split('.');
  assert.equal(stepId, agentSubject, 'the same id, the same spelling');
  assert.notEqual(stepMac, agentMac);
  assert.equal(verifyAgentTokenWithKey(key, `${AGENT_TOKEN_PREFIX}s.${stepId}.${stepMac}`), null);
  assert.equal(verifyAgentTokenWithKey(key, `${AGENT_TOKEN_PREFIX}c.${stepId}.${stepMac}`), null);
  assert.equal(verifyStepTokenWithKey(key, `${STEP_TOKEN_PREFIX}${agentSubject}.${agentMac}`), null);
  // The cli token's MAC neither.
  const cli = mintAgentTokenWithKey(key, { kind: 'c' });
  const [, cliSubject, cliMac] = cli.slice(AGENT_TOKEN_PREFIX.length).split('.');
  assert.equal(verifyStepTokenWithKey(key, `${STEP_TOKEN_PREFIX}${cliSubject}.${cliMac}`), null);
  // No agent subject signs a step token's bytes ('s' + 'tep\0' + id = 'step\0' + id): a control character is refused at the mint.
  assert.throws(() => mintAgentTokenWithKey(key, { kind: 's', subject: 'tep\u0000conv-1' }), /Invalid agent token subject/);
  assert.throws(() => mintAgentTokenWithKey(key, { kind: 's', subject: 'conv\n1' }), /Invalid agent token subject/);

  // Through the store: its own tokens of each kind, each refused as the other.
  const env = scratch();
  try {
    const store = createOwnerSecretStore({ dataDir: env.dataDir, logger: quiet });
    store.bootstrap({ config: {}, configPath: env.configPath });
    const ownStep = store.mintStepToken('conv-a');
    const ownAgent = store.mintAgentToken({ kind: 's', subject: 'conv-a' });
    assert.equal(store.verifyAgentToken(ownStep), null);
    assert.equal(store.verifyStepToken(ownAgent), null);
    assert.equal(store.verifyStepToken(store.mintAgentToken({ kind: 'c' })), null);
  } finally {
    env.cleanup();
  }
});

test('step tokens: an id with control characters, an empty or overlong one is neither minted nor accepted (S3.7)', () => {
  const key = crypto.randomBytes(32);
  // The hand-made token is the relay's own construction.
  assert.equal(handMadeStepToken(key, 'conv-1'), mintStepTokenWithKey(key, 'conv-1'));
  for (const id of ['conv\n1', 'a\u0000b', 'tab\there', '\u001fx', '\u0001']) {
    assert.throws(() => mintStepTokenWithKey(key, id), /Invalid step token conversation/, JSON.stringify(id));
    assert.equal(verifyStepTokenWithKey(key, handMadeStepToken(key, id)), null, `a genuine MAC over ${JSON.stringify(id)} is refused`);
  }
  for (const id of ['', '   ', null, undefined]) {
    assert.throws(() => mintStepTokenWithKey(key, id), /Invalid step token conversation/);
  }
  assert.throws(() => mintStepTokenWithKey(key, 'x'.repeat(201)), /Invalid step token conversation/);
  assert.equal(verifyStepTokenWithKey(key, handMadeStepToken(key, 'x'.repeat(201))), null);
  assert.deepEqual(verifyStepTokenWithKey(key, mintStepTokenWithKey(key, 'x'.repeat(200))), { conversationId: 'x'.repeat(200) });
  // No usable key: nothing minted, nothing verified.
  assert.throws(() => mintStepTokenWithKey('', 'conv-1'), /No agent key/);
  assert.throws(() => mintStepTokenWithKey(crypto.randomBytes(8), 'conv-1'), /No agent key/);
  assert.equal(verifyStepTokenWithKey('', mintStepTokenWithKey(key, 'conv-1')), null);
});

test('a step token is a relay credential: recognised and redacted by its prefix (S3.7)', () => {
  const step = mintStepTokenWithKey(crypto.randomBytes(32), 'conv-1');
  assert.equal(isRelayCredential(step), true);
  assert.equal(isRelayCredential(`${STEP_TOKEN_PREFIX}${'k'.repeat(20)}`), true);
  assert.equal(isRelayCredential(`oarx1_${'k'.repeat(20)}`), false, 'an unknown kind letter is not');
  const text = `OAR_STEP_TOKEN=${step}\nBearer ${step} done`;
  const redacted = redactRelayCredentials(text);
  assert.equal(redacted.includes(step), false);
  assert.equal(redacted.includes(STEP_TOKEN_PREFIX), false);
  assert.equal(redacted, 'OAR_STEP_TOKEN=[token]\nBearer [token] done');
});

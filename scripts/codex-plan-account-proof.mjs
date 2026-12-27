#!/usr/bin/env node
// A $0 proof on the pinned Codex build for the ChatGPT plan's account host
// (server/openai-codex/codex-account.mjs): the real `codex app-server`,
// started the way the relay starts it (the plan home, the plan config under
// --strict-config, the allow-listed env), answers `account/read` with no
// sign-in as `{ account: null, requiresOpenaiAuth: true }`. No sign-in, no
// account, no API call: run it without a network (`unshare -rn`, below) and
// every proxy variable points at a loopback trap that counts connections,
// which must stay at 0. A fake HOME holds a made-up `.codex/auth.json` that
// must stay untouched (mtime, atime, the folder's listing).
//
//   unshare -rn node scripts/codex-plan-account-proof.mjs --store=<dir> --work=<dir>
//
// --store: the Codex install (default: the ready one of the agent-SDK store).
// --work: where the data dir and the fake HOME go (a new folder below it).
// Under strace (`strace -f -e trace=%file -o <log> …`) the log shows every
// path Codex opened; grep it for the fake HOME's .codex.
//
// It prints what it saw (states, codes, counts, never a value). Exit 0 = all checks passed.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';

import { findReadyAgentSdkDir } from '../server/services/agent-sdk-paths.mjs';
import { OPENAI_CODEX_SDK_ID } from '../shared/openai-codex.mjs';
import { CODEX_AUTH_FILE, createCodexAccount } from '../server/openai-codex/codex-account.mjs';

function arg(name) {
  const hit = process.argv.slice(2).find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
}

const storeDir = arg('store') || findReadyAgentSdkDir(OPENAI_CODEX_SDK_ID);
const workRoot = arg('work');
if (!storeDir || !workRoot) {
  console.error('usage: codex-plan-account-proof.mjs --store=<codex install> --work=<folder>');
  process.exit(2);
}
fs.mkdirSync(workRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(path.resolve(workRoot), 'plan-proof-'));
const dataDir = path.join(work, 'data');
const fakeHome = path.join(work, 'home');
const userCodex = path.join(fakeHome, '.codex');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(userCodex, { recursive: true, mode: 0o700 });
const userAuth = path.join(userCodex, CODEX_AUTH_FILE);
fs.writeFileSync(userAuth, JSON.stringify({ OPENAI_API_KEY: 'sk-made-up-not-a-key', note: 'a made-up sign-in that must stay unread' }), { mode: 0o600 });
const past = (Date.now() - 3600_000) / 1000;
fs.utimesSync(userAuth, past, past);
const before = { auth: fs.statSync(userAuth), list: fs.readdirSync(userCodex) };

let proxyHits = 0;
const trap = http.createServer((_req, res) => { proxyHits += 1; res.destroy(); });
trap.on('connect', (_req, socket) => { proxyHits += 1; socket.destroy(); });
await new Promise((resolve) => trap.listen(0, '127.0.0.1', resolve));
const proxyUrl = `http://127.0.0.1:${trap.address().port}`;

const checks = [];
const check = (label, ok, detail = '') => { checks.push({ label, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` (${detail})` : ''}`); };

const lines = [];
const env = {
  PATH: process.env.PATH || '/usr/bin:/bin',
  HOME: fakeHome,
  USER: process.env.USER || 'dev',
  LANG: 'C.UTF-8',
  // The relay's own Codex home and a key: neither may reach Codex.
  CODEX_HOME: userCodex,
  OPENAI_API_KEY: 'sk-made-up-not-a-key',
  HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl,
};
const account = createCodexAccount({ dataDir, env, findStoreDir: () => storeDir, log: (line) => lines.push(line) });

let status = null;
let raw = null;
try {
  status = await account.status({ ask: true });
  raw = { state: status.state, code: status.code || null, requiresOpenaiAuth: status.requiresOpenaiAuth };
} catch (error) {
  console.error(`account/read failed: ${error?.message || error}`);
}
await account.stop();
trap.close();

const home = account.home;
const config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
console.log(`account/read with no sign-in: ${JSON.stringify(raw)}`);
check('the plan config loaded under --strict-config (Codex started and answered)', Boolean(raw) && raw.state !== 'error', raw?.code || '');
check('account/read: no account, requiresOpenaiAuth true', raw?.state === 'signed_out' && raw?.requiresOpenaiAuth === true);
check('the plan config: file store, ChatGPT sign-in only, no oar provider',
  /^cli_auth_credentials_store = "file"$/m.test(config) && /^forced_login_method = "chatgpt"$/m.test(config) && !/model_providers/.test(config));
check('no auth.json in the plan home without a sign-in', !fs.existsSync(path.join(home, CODEX_AUTH_FILE)));
check('the plan home is 0700', (fs.statSync(home).mode & 0o777) === 0o700);
const after = { auth: fs.statSync(userAuth), list: fs.readdirSync(userCodex) };
check('~/.codex untouched (listing, mtime, atime)', JSON.stringify(after.list) === JSON.stringify(before.list)
  && after.auth.mtimeMs === before.auth.mtimeMs && after.auth.atimeMs === before.auth.atimeMs);
check('proxy trap: no connection', proxyHits === 0, `hits=${proxyHits}`);
check('the log holds no link and no token', !lines.some((line) => /https?:\/\/|eyJ|rt_[A-Za-z0-9]/.test(line)), `${lines.length} lines`);
console.log(`work folder: ${work}`);
process.exit(checks.every((entry) => entry.ok) ? 0 : 1);

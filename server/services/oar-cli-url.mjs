// `oar url` and `oar open --sign-in`, and the addresses they build.
// bin/oar.js hands over the context helpers they share with its other
// commands (bindUrlCommands) and re-exports runUrl and runOpen.

import {
  describeRelayAddress, jsonOutput, loopbackSignInLink, openInBrowser, plainTunnelBase, primaryLanAddress, requestPairCode, requestSignInCode,
} from './oar-cli-helpers.mjs';
import { isWslNat } from './oar-cli-wsl.mjs';

let cliContext;
let installPaths;
let findRelay;
let showAddress;
let requireConfig;

/** bin/oar.js's helpers these commands use: { cliContext, installPaths, findRelay, showAddress, requireConfig }. */
export function bindUrlCommands(helpers) {
  ({ cliContext, installPaths, findRelay, showAddress, requireConfig } = helpers);
}

// `--target <name>`: where a sign-in link lands after the sign-in, from this
// list only (no address passes through); the query the web app reads
// (settings-deep-link.mjs), after `?signin=<code>`.
const SIGN_IN_TARGETS = new Map([['add-relay', '&settings=relays&add-relay=1']]);

/**
 * `--target`'s query suffix: `{ suffix }` ('' without --target), or
 * `{ refusal }` with the error printed for any other value or without
 * --sign-in. The value is never echoed.
 */
function signInTarget(ctx) {
  const argv = ctx.argv.map(String);
  const at = argv.findIndex((arg) => arg === '--target' || arg.startsWith('--target='));
  if (at < 0) return { suffix: '' };
  const value = argv[at] === '--target' ? String(argv[at + 1] ?? '') : argv[at].slice('--target='.length);
  if (argv.includes('--sign-in') && SIGN_IN_TARGETS.has(value)) return { suffix: SIGN_IN_TARGETS.get(value) };
  ctx.logger.error(`[oar] --target takes: ${[...SIGN_IN_TARGETS.keys()].join(', ')} (the Add a relay form); no sign-in link.`);
  return { refusal: { code: 2, reason: 'unknown-target' } };
}

/** `HH:MM` of an ISO time, in local time. */
function clockTime(iso) {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return '';
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

/**
 * `oar url --sign-in` (agent auth §13.2, 2c): a single-use sign-in link for
 * one more browser, printed once with its QR code. Only in a terminal (stdin
 * and stdout; `--yes` does not stand in for one) unless `--json` (a tray),
 * never with OAR_AGENT_TOKEN set (an agent's shell), only from a running relay of
 * this install, which makes the code for the cli agent token straight over
 * loopback (POST /api/auth/signin-codes/terminal, 3 per 10 minutes).
 *
 * Friction, not a boundary: a process of the user's can call the route with
 * `oar agent-token` (docs/security.md). Every other browser is told of the
 * new sign-in, by notice and push, "via the terminal".
 */
async function printSignInLink(ctx, paths, json = null, suffix = '') {
  const { logger } = ctx;
  if (!json && (!ctx.stdin?.isTTY || !ctx.stdout?.isTTY)) {
    logger.error('[oar] oar url --sign-in prints a sign-in link only in a terminal (stdin and stdout); --yes does not change that. In the web UI: Settings → Security → Sign in another device.');
    return { code: 1, reason: 'needs-terminal' };
  }
  // The address a phone reaches: the tunnel, else the LAN address, else
  // this machine's (said so). Settled before a code is made: no address, no code.
  let base = null;
  const noAddress = (relay) => {
    base = signInBase(ctx, paths, relay);
    if (base.relayUrl) return null;
    logger.error('[oar] The relay has no address to put in a sign-in link; no sign-in link. Check the tunnel address, or run: oar setup');
    return { code: 1, reason: 'no-address' };
  };
  const minted = await terminalCodeFor(ctx, paths, 'oar url --sign-in', noAddress);
  if (minted.refusal) return minted.refusal;
  const { expiresAt } = minted;
  const { reachable, relayUrl } = base;
  const link = `${relayUrl}?signin=${encodeURIComponent(minted.signInCode)}${suffix}`;
  if (json) {
    json.print({ url: link, relayUrl, code: minted.signInCode, expiresAt });
    return { code: 0, reason: 'sign-in-link' };
  }
  logger.log('');
  logger.log(`[oar] Sign-in link: ${link}`);
  const qr = reachable ? await ctx.qrImpl(link) : null;
  if (qr) logger.log(qr);
  if (!reachable) logger.log('[oar] That address is this machine\'s only; a phone needs LAN access (oar setup --lan) or a tunnel.');
  logger.log(`[oar] Works once, until ${clockTime(expiresAt)}; a new code replaces this one. Anyone who sees this can sign in as you.`);
  return { code: 0, reason: 'sign-in-link' };
}

/**
 * `oar url --pair`: this relay's address with a relay pairing code, for Add a
 * relay on another relay. The same refusals as --sign-in (a terminal unless
 * `--json`, never in an agent's shell, a running relay of this install); the
 * relay makes the code and picks the address (its public URL, else its
 * tunnel), 3 per 10 minutes. A new one replaces the open code; a relay
 * restart voids it. Friction, not a boundary (docs/security.md).
 */
async function printPairLink(ctx, paths, json = null) {
  const { logger } = ctx;
  if (!json && (!ctx.stdin?.isTTY || !ctx.stdout?.isTTY)) {
    logger.error('[oar] oar url --pair prints a pairing link only in a terminal (stdin and stdout); --yes does not change that.');
    return { code: 1, reason: 'needs-terminal' };
  }
  const minted = await terminalCodeFor(ctx, paths, 'oar url --pair', () => null, {
    request: requestPairCode,
    what: 'pairing link',
    elsewhere: 'pair by hand with the relay token',
    minted: (answer) => answer.pairUrl,
  });
  if (minted.refusal) return minted.refusal;
  const { pairUrl, expiresAt } = minted;
  if (json) {
    json.print({ url: pairUrl, expiresAt });
    return { code: 0, reason: 'pair-link' };
  }
  logger.log('');
  logger.log(`[oar] Pairing link: ${pairUrl}`);
  logger.log(`[oar] Works for one pairing, until ${clockTime(expiresAt)}; a new code replaces this one. Paste it into Add a relay on the other relay. Anyone who has it can pair a relay with this one until then.`);
  return { code: 0, reason: 'pair-link' };
}

/**
 * The tunnel base a running relay reports: its tunnel address with the
 * relay's remotePath joined to the path, without credentials, query or
 * fragment; '' for none or one that is not an http(s) address.
 */
export function reportedTunnelBase(status) {
  const base = plainTunnelBase(String(status?.readyBanner?.remoteUrl || '').trim());
  if (!base) return '';
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${String(status.remotePath || '').replace(/\/+$/, '')}`;
  return url.href.replace(/\/+$/, '');
}

/**
 * The address of a sign-in link: `{ reachable, relayUrl }`, reachable the
 * tunnel or LAN address a phone reaches (else null), relayUrl the plain base
 * the code goes after (null when there is none to build).
 */
function signInBase(ctx, paths, relay) {
  const lan = paths.config.localhostOnly === false;
  const address = describeRelayAddress({
    config: paths.config,
    lanAddress: primaryLanAddress(ctx.interfaces),
    wslNat: lan && isWslNat(ctx),
    tunnelBase: reportedTunnelBase(relay.status),
  });
  const reachable = address.tunnelUrl || address.qrUrl;
  const chosen = String(reachable || address.url || '').replace(/\/+$/, '');
  return { reachable, relayUrl: chosen ? plainTunnelBase(`${chosen}/`) : null };
}

/**
 * The checks of `oar url --sign-in`, `oar url --pair` and `oar open
 * --sign-in` before a code is made (never in an agent's shell; a running
 * relay of this install), then the code: `{ relay, ...answer }` (a sign-in
 * code's `{ signInCode, expiresAt }` by default; `request` and `minted` pick
 * another), or `{ refusal }` with the error printed. `check(relay)` may
 * refuse before the code is made.
 */
async function terminalCodeFor(ctx, paths, command, check = () => null, { request = requestSignInCode, what = 'sign-in link', elsewhere = 'use Settings → Security → Sign in another device', minted: made = (answer) => answer.signInCode } = {}) {
  const { logger } = ctx;
  if (String(ctx.env?.OAR_AGENT_TOKEN || '').trim()) {
    logger.error(`[oar] OAR_AGENT_TOKEN is set: this looks like an agent's shell. Run ${command} in a terminal of your own, or ${elsewhere}.`);
    return { refusal: { code: 1, reason: 'agent-env' } };
  }
  const relay = await findRelay(ctx, paths);
  if (relay.answer !== 'oar') {
    logger.error(relay.answer === 'taken'
      ? `[oar] Port ${relay.endpoint.port} is in use by another program, or by a relay with another token; no ${what}.`
      : `[oar] The relay is not running, so it cannot make a ${what}. Start it with: oar start`);
    return { refusal: { code: 1, reason: relay.answer === 'taken' ? 'port-taken' : 'not-running' } };
  }
  if (relay.stale) {
    logger.error('[oar] The relay runs with its earlier settings; restart it first (oar restart), then ask for the link again.');
    return { refusal: { code: 1, reason: 'relay-stale' } };
  }
  const refusal = check(relay);
  if (refusal) return { refusal };
  const minted = await request({ ...relay.endpoint, fetchImpl: ctx.fetchImpl });
  if (!made(minted)) {
    logger.error(minted.line);
    return { refusal: { code: 1, reason: minted.reason } };
  }
  return { relay, ...minted };
}

/**
 * `oar open --sign-in [--json]` (for a tray): a single-use sign-in link to the
 * loopback address only, opened in this machine's browser and never printed,
 * so no terminal is needed; never in an agent's shell. `--json`: `{ opened:
 * true, expiresAt }` once the handler started, else `{ opened: false, error }`.
 * `--target add-relay`: the page opens at Settings → Relays → Add a relay.
 */
export async function runOpen(options = {}) {
  const ctx = cliContext(options);
  const json = jsonOutput(ctx);
  const paths = installPaths(ctx);
  const failed = (result) => {
    json?.print({ opened: false, error: result.reason });
    return result;
  };
  if (!ctx.argv.includes('--sign-in')) {
    ctx.logger.error('[oar] oar open takes --sign-in: oar open --sign-in [--json]');
    return { code: 2, reason: 'usage' };
  }
  const target = signInTarget(ctx);
  if (target.refusal) return failed(target.refusal);
  const missing = requireConfig(ctx, paths);
  if (missing) return failed(missing);
  const noLoopback = (relay) => (loopbackSignInLink(Number(relay.endpoint?.port), 'x') ? null : { code: 1, reason: 'no-loopback' });
  const minted = await terminalCodeFor(ctx, paths, 'oar open --sign-in', noLoopback);
  if (minted.refusal) {
    if (minted.refusal.reason === 'no-loopback') ctx.logger.error('[oar] The relay has no address on this machine to open; no sign-in link.');
    return failed(minted.refusal);
  }
  const bare = loopbackSignInLink(Number(minted.relay.endpoint.port), minted.signInCode);
  const link = bare && `${bare}${target.suffix}`;
  const result = link ? await openInBrowser(link, { platform: ctx.platform, spawnImpl: ctx.spawnImpl }) : { opened: false, error: 'no-loopback' };
  if (!result.opened) {
    ctx.logger.error(`[oar] Could not open the browser (${result.error}); the link is not shown. Try again, or use: oar url --sign-in`);
    return failed({ code: 1, reason: result.error });
  }
  json?.print({ opened: true, expiresAt: minted.expiresAt });
  ctx.logger.log(`[oar] Opened a sign-in link in your browser; it works once${minted.expiresAt ? `, until ${clockTime(minted.expiresAt)}` : ''}.`);
  return { code: 0, reason: 'opened' };
}

/**
 * `oar url` — the relay URL, a QR code where a phone can reach it, and the
 * tunnel address a running relay reports. Never a token link (no file holds
 * the token); `--sign-in` prints a single-use sign-in link instead, with
 * the same refusals with `--json` (no terminal, OAR_AGENT_TOKEN set).
 * `--json`: `{ url, expiresAt }` (null but for a sign-in link) and the
 * tunnel address a running relay reports (`tunnelUrl`, or null); a refusal
 * is `{ error }`, with the same exit code.
 */
export async function runUrl(options = {}) {
  const ctx = cliContext(options);
  const json = jsonOutput(ctx);
  const paths = installPaths(ctx);
  const refused = (result) => {
    if (json && result.code !== 0) json.print({ error: result.reason });
    return result;
  };
  if (ctx.argv.includes('--pair') && ctx.argv.includes('--sign-in')) {
    ctx.logger.error('[oar] --pair and --sign-in make different links; give one: oar url --pair [--json], or oar url --sign-in [--json]');
    return refused({ code: 2, reason: 'usage' });
  }
  const target = signInTarget(ctx);
  if (target.refusal) return refused(target.refusal);
  const missing = requireConfig(ctx, paths);
  if (missing) return refused(missing);
  if (ctx.argv.includes('--pair')) return refused(await printPairLink(ctx, paths, json));
  if (ctx.argv.includes('--sign-in')) return refused(await printSignInLink(ctx, paths, json, target.suffix));
  const relay = await findRelay(ctx, paths);
  const tunnelBase = reportedTunnelBase(relay.status);
  if (json) {
    const lan = paths.config.localhostOnly === false;
    const address = describeRelayAddress({
      config: paths.config, lanAddress: primaryLanAddress(ctx.interfaces), wslNat: lan && isWslNat(ctx), tunnelBase,
    });
    json.print({ url: address.url, expiresAt: null, tunnelUrl: plainTunnelBase(address.tunnelUrl) });
    return { code: 0, reason: 'url' };
  }
  await showAddress(ctx, paths, { qr: true, tunnelBase });
  if (relay.stale) ctx.logger.log('[oar] The relay runs with its earlier settings until it restarts: oar restart');
  else if (relay.answer !== 'oar') ctx.logger.log('[oar] The relay is not running. Start it with: oar start');
  return { code: 0, reason: 'url' };
}

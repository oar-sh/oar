import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { BROWSER_LINKS_TABLE, migrateBrowserLinks } from '../migrations/0051-browser-links.mjs';
import { browserLinkKeyHash } from './browser-link-crypto.mjs';
import {
  BROWSER_LINK_LOCKOUT_LIMIT,
  browserLinkLabelFromUserAgent,
  createBrowserLinkCodes,
  createBrowserLinkService,
} from './browser-link-service.mjs';
import { BROWSER_LINK_CODE_TTL_MS, BROWSER_LINK_LOCKED_CODE } from '../../shared/browser-link-protocol.mjs';

const EXT_A = 'abcdefghijklmnopabcdefghijklmnop';
const EXT_B = 'ponmlkjihgfedcbaponmlkjihgfedcba';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

function makeService({ clock = { now: Date.parse('2026-12-01T10:00:00.000Z') } } = {}) {
  const db = new Database(':memory:');
  migrateBrowserLinks(db);
  const linked = [];
  const logs = [];
  const logger = { log: (line) => logs.push(line), warn: (line) => logs.push(line) };
  const service = createBrowserLinkService({ db, onLinked: (link) => linked.push(link), now: () => clock.now, logger });
  return { db, service, clock, linked, logs };
}

test('codes: single use, expire after 10 min, a new one replaces the last', () => {
  const clock = { now: 1_000_000 };
  const codes = createBrowserLinkCodes({ now: () => clock.now });
  const first = codes.mint();
  assert.match(first.code, /^oarbc1_[A-Za-z0-9_-]{43}$/);
  assert.equal(Date.parse(first.expiresAt), clock.now + BROWSER_LINK_CODE_TTL_MS);
  assert.equal(codes.consume('oarbc1_wrong'), false, 'a wrong code leaves the right one usable');
  assert.equal(codes.consume(first.code), true);
  assert.equal(codes.consume(first.code), false, 'single use');

  const old = codes.mint();
  const replacement = codes.mint();
  assert.equal(codes.consume(old.code), false, 'replaced');
  assert.equal(codes.consume(replacement.code), true);

  const late = codes.mint();
  clock.now += BROWSER_LINK_CODE_TTL_MS;
  assert.equal(codes.consume(late.code), false, 'expired');
  assert.equal(codes.consume('not-a-code'), false);
});

test('pair: a key oarb1_ and a link bl_; only the key hash is stored; the notice is told', () => {
  const { db, service, linked } = makeService();
  const { code } = service.createPairingCode();
  const result = service.pair({ code, extensionId: EXT_A, userAgent: UA });
  assert.equal(result.ok, true);
  assert.match(result.key, /^oarb1_[A-Za-z0-9_-]{43}$/);
  assert.match(result.linkId, /^bl_[A-Za-z0-9_-]{16}$/);
  const row = db.prepare(`SELECT * FROM ${BROWSER_LINKS_TABLE}`).get();
  assert.equal(row.id, result.linkId);
  assert.equal(row.key_hash, browserLinkKeyHash(result.key));
  assert.ok(!Object.values(row).includes(result.key), 'the key itself is never stored');
  assert.equal(row.label, 'Chrome on Linux');
  assert.equal(row.user_agent, UA);
  assert.deepEqual(linked, [{ id: result.linkId, label: 'Chrome on Linux', extensionId: EXT_A, userAgent: UA }]);
  const [info] = service.list();
  assert.deepEqual(Object.keys(info).sort(), ['connected', 'createdAt', 'extensionId', 'id', 'label', 'lastSeenAt', 'tabs', 'userAgent']);
  assert.equal(info.connected, false);
  assert.deepEqual(info.tabs, []);
  assert.equal(JSON.stringify(service.list()).includes(row.key_hash), false, 'no key hash in the list');
  // The code was used.
  assert.equal(service.pair({ code, extensionId: EXT_A }).status, 401);
});

test('pair: an own label wins; a bad extension id is refused before the code is looked at', () => {
  const { service } = makeService();
  const { code } = service.createPairingCode();
  assert.equal(service.pair({ code, extensionId: 'not-an-id' }).status, 400);
  const result = service.pair({ code, extensionId: EXT_A, label: '  Work laptop\u0007 ' });
  assert.equal(result.ok, true, 'the code is still good after a refused extension id');
  assert.equal(service.list()[0].label, 'Work laptop');
});

test('re-pairing the same extension replaces its link; another extension keeps its own', () => {
  const { service } = makeService();
  const first = service.pair({ code: service.createPairingCode().code, extensionId: EXT_A });
  const other = service.pair({ code: service.createPairingCode().code, extensionId: EXT_B });
  const second = service.pair({ code: service.createPairingCode().code, extensionId: EXT_A });
  assert.ok(first.ok && other.ok && second.ok);
  assert.deepEqual(service.list().map((link) => link.id).sort(), [other.linkId, second.linkId].sort());
});

test('revoke deletes the row; an unknown id is false', () => {
  const { db, service } = makeService();
  const { linkId } = service.pair({ code: service.createPairingCode().code, extensionId: EXT_A });
  assert.equal(service.revoke('bl_unknown'), false);
  assert.equal(service.revoke(linkId), true);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${BROWSER_LINKS_TABLE}`).get().n, 0);
  assert.equal(service.revoke(linkId), false);
});

test('lockout: 10 wrong codes a minute lock pairing (429 BROWSER_LINK_LOCKED) even for the right code, then it opens again', () => {
  const { service, clock } = makeService();
  const { code } = service.createPairingCode();
  for (let i = 0; i < BROWSER_LINK_LOCKOUT_LIMIT - 1; i += 1) {
    const answer = service.pair({ code: `oarbc1_wrong-${i}`, extensionId: EXT_A });
    assert.equal(answer.status, 401, `attempt ${i}`);
  }
  const tenth = service.pair({ code: 'oarbc1_wrong-last', extensionId: EXT_A });
  assert.equal(tenth.status, 429);
  assert.equal(tenth.code, BROWSER_LINK_LOCKED_CODE);
  assert.ok(tenth.retryAfterSeconds >= 1 && tenth.retryAfterSeconds <= 60);
  const locked = service.pair({ code, extensionId: EXT_A });
  assert.equal(locked.status, 429, 'the right code waits too');
  clock.now += 60_000;
  assert.equal(service.pair({ code, extensionId: EXT_A }).ok, true, 'the code survived the lockout');
});

test('the same wrong code twice counts once', () => {
  const { service } = makeService();
  service.createPairingCode();
  for (let i = 0; i < BROWSER_LINK_LOCKOUT_LIMIT + 5; i += 1) {
    assert.equal(service.pair({ code: 'oarbc1_same-wrong', extensionId: EXT_A }).status, 401);
  }
});

test('nothing logged carries the key or its hash', () => {
  const { service, logs } = makeService();
  const { key } = service.pair({ code: service.createPairingCode().code, extensionId: EXT_A });
  const text = logs.join('\n');
  assert.ok(logs.length > 0);
  assert.equal(text.includes(key), false);
  assert.equal(text.includes(browserLinkKeyHash(key)), false);
});

test('labels from user agents', () => {
  assert.equal(browserLinkLabelFromUserAgent(UA), 'Chrome on Linux');
  assert.equal(browserLinkLabelFromUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Edg/130.0'), 'Edge on Windows');
  assert.equal(browserLinkLabelFromUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/130.0'), 'Chrome on macOS');
  assert.equal(browserLinkLabelFromUserAgent(''), 'Browser');
});

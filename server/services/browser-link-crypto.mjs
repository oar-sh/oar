'use strict';

// Browser link handshake crypto (docs/browser-link.md): the key never
// travels after pairing. The relay stores the lowercase hex SHA-256 of the
// key (keyHash); both sides prove they know it with HMAC-SHA256 keyed with
// that 64-character hex text as UTF-8 bytes:
//   challenge {nonce}          relay → extension
//   hello {nonce, proof}       proof = hex(HMAC(keyHash, "ext:" + relayNonce))
//   welcome {proof}            proof = hex(HMAC(keyHash, "relay:" + extNonce))
// keyHash is therefore the credential itself: never log, export or answer it.

import crypto from 'node:crypto';

export function newBrowserLinkNonce() {
  return crypto.randomBytes(32).toString('base64url');
}

/** Lowercase hex SHA-256 of the key: what the relay stores, and the HMAC key. */
export function browserLinkKeyHash(key) {
  return crypto.createHash('sha256').update(String(key), 'utf8').digest('hex');
}

function hmacHex(keyHash, text) {
  return crypto.createHmac('sha256', Buffer.from(String(keyHash), 'utf8')).update(text, 'utf8').digest('hex');
}

/** The extension's proof in `hello`, over the relay's challenge nonce. */
export function extensionProof(keyHash, relayNonce) {
  return hmacHex(keyHash, `ext:${relayNonce}`);
}

/** The relay's proof in `welcome`, over the extension's nonce. */
export function relayProof(keyHash, extensionNonce) {
  return hmacHex(keyHash, `relay:${extensionNonce}`);
}

/** Constant-time compare of two hex proofs. */
export function proofsMatch(expected, given) {
  if (typeof expected !== 'string' || typeof given !== 'string') return false;
  if (!/^[0-9a-f]{64}$/.test(given) || expected.length !== given.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(given, 'utf8'));
}

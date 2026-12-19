// The request of an http segment (plan S4.5), once its url, headers and body
// are filled (shared/pipeline-placeholders.mjs; secrets included):
//
// - http: and https: only.
// - Every address the host resolves to is checked, an IP literal too. A
//   private, local, link-local, multicast or reserved address is refused
//   unless the segment says allow_private: true. IPv6 addresses that carry an
//   IPv4 address (::ffff:a.b.c.d, ::ffff:0:a.b.c.d, 64:ff9b::/96, ::/96,
//   6to4 2002::/16, Teredo 2001::/32: its server and its client) are checked
//   as that IPv4 address; the local-use NAT64 prefix 64:ff9b:1::/48 is
//   refused as a whole.
// - The DNS lookup counts against the request's timeout.
// - The socket connects to the address that was checked (the lookup is
//   pinned), so a second DNS answer cannot swap it (DNS rebinding).
// - Redirects are not followed: a 3xx is a status like any other, so headers
//   that carry a secret never reach another host.
// - The response is read up to 1 MB; past that the request is aborted
//   (response_too_large). A JSON content type is parsed, anything else is
//   text. The outputs are { status, body }.
// - A status outside expect_status (default: any 2xx) is http_status with a
//   500-character excerpt of the body.
// - Every output and every error message passes the secret redactor first
//   (the raw, URL-encoded and JSON-escaped forms of each value), including a
//   URL a network error names.

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

import { HTTP_SEGMENT_METHODS } from '../../shared/pipeline-properties.mjs';
import { redactSecretValues } from './relay-secret-service.mjs';

export const HTTP_STEP_ERRORS = Object.freeze({
  badRequest: 'bad_request',
  privateAddress: 'private_address',
  dns: 'dns_failed',
  timeout: 'timeout',
  tooLarge: 'response_too_large',
  status: 'http_status',
  network: 'network_error',
});
export const HTTP_LIMITS = Object.freeze({ responseMax: 1024 * 1024, excerpt: 500, timeoutDefault: 30, timeoutMax: 300 });
export const HTTP_METHODS = HTTP_SEGMENT_METHODS;

// [first address, prefix length]
const PRIVATE_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, bits]) => [v4Number(base), bits]);

function v4Number(address) {
  return address.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

function v4InRange(number, [base, bits]) {
  const size = 2 ** (32 - bits);
  return number >= base && number < base + size;
}

/** The 8 hextets of an IPv6 address (zone dropped), or null. */
export function ipv6Hextets(address) {
  let text = String(address || '').toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (net.isIPv6(text) === false) return null;
  let tail = [];
  const lastColon = text.lastIndexOf(':');
  if (text.slice(lastColon + 1).includes('.')) {
    // An IPv4 tail (::ffff:1.2.3.4) is the last two hextets.
    const v4 = text.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    const n = v4Number(v4);
    tail = [Math.floor(n / 65536), n % 65536];
    text = text.slice(0, lastColon + 1);
    if (!text.endsWith('::')) text = text.slice(0, -1);
  }
  const [head, rest] = text.includes('::') ? text.split('::') : [text, null];
  const parse = (part) => (part ? part.split(':').map((h) => parseInt(h, 16)) : []);
  const front = parse(head);
  const back = parse(rest);
  const fill = 8 - tail.length - front.length - back.length;
  const hextets = rest === null ? [...front, ...tail] : [...front, ...Array(Math.max(fill, 0)).fill(0), ...back, ...tail];
  return hextets.length === 8 && hextets.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff) ? hextets : null;
}

/** Why an address may not be reached without allow_private (the range), or null. */
export function privateAddressReason(address) {
  const text = String(address || '');
  if (net.isIPv4(text)) {
    const number = v4Number(text);
    const range = PRIVATE_V4.find((entry) => v4InRange(number, entry));
    return range ? `${[24, 16, 8, 0].map((s) => Math.floor(range[0] / 2 ** s) % 256).join('.')}/${range[1]}` : null;
  }
  const h = ipv6Hextets(text);
  if (!h) return 'not an IP address';
  const embedded = (a, b) => `${Math.floor(a / 256)}.${a % 256}.${Math.floor(b / 256)}.${b % 256}`;
  const zeros = (n) => h.slice(0, n).every((x) => x === 0);
  if (zeros(5) && h[5] === 0xffff) return privateAddressReason(embedded(h[6], h[7])); // ::ffff:a.b.c.d
  if (zeros(4) && h[4] === 0xffff && h[5] === 0) return privateAddressReason(embedded(h[6], h[7])); // ::ffff:0:a.b.c.d (SIIT)
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return privateAddressReason(embedded(h[6], h[7])); // 64:ff9b::/96
  // The local-use NAT64 prefix: the network picks where the IPv4 address
  // sits (/48 to /96), so no position can be checked; refused as a whole.
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 1) return '64:ff9b:1::/48';
  if (h[0] === 0x2002) return privateAddressReason(embedded(h[1], h[2])); // 6to4 2002:a.b.c.d::/48
  if (h[0] === 0x2001 && h[1] === 0) {
    // Teredo: the server's IPv4 address, then the client's with every bit flipped.
    return privateAddressReason(embedded(h[2], h[3])) || privateAddressReason(embedded(h[6] ^ 0xffff, h[7] ^ 0xffff));
  }
  if (zeros(6)) return privateAddressReason(embedded(h[6], h[7])); // ::/96 (::, ::1 included)
  if ((h[0] & 0xfe00) === 0xfc00) return 'fc00::/7';
  if ((h[0] & 0xffc0) === 0xfe80) return 'fe80::/10';
  if ((h[0] & 0xffc0) === 0xfec0) return 'fec0::/10'; // the old site-local range
  if ((h[0] & 0xff00) === 0xff00) return 'ff00::/8';
  return null;
}

class HttpStepError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function expected(status, expectStatus) {
  if (expectStatus === undefined || expectStatus === null) return status >= 200 && status < 300;
  const list = Array.isArray(expectStatus) ? expectStatus : [expectStatus];
  return list.some((entry) => Number(entry) === status);
}

function timeoutError(timeoutMs) {
  return new HttpStepError(HTTP_STEP_ERRORS.timeout, `no full answer within ${Math.round(timeoutMs / 1000)} s`);
}

async function resolveHost(hostname, { lookup, allowPrivate, timeoutMs }) {
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  let addresses;
  if (net.isIP(host)) {
    addresses = [{ address: host, family: net.isIP(host) }];
  } else {
    let timer = null;
    try {
      const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(timeoutError(timeoutMs)), timeoutMs); });
      addresses = await Promise.race([lookup(host, { all: true, verbatim: true }), late]);
    } catch (error) {
      if (error instanceof HttpStepError) throw error;
      throw new HttpStepError(HTTP_STEP_ERRORS.dns, `${host} could not be resolved (${error?.code || 'error'})`);
    } finally {
      clearTimeout(timer);
    }
  }
  if (!Array.isArray(addresses) || !addresses.length) throw new HttpStepError(HTTP_STEP_ERRORS.dns, `${host} has no address`);
  if (!allowPrivate) {
    for (const { address } of addresses) {
      const reason = privateAddressReason(address);
      if (reason) throw new HttpStepError(HTTP_STEP_ERRORS.privateAddress, `${host} resolves to a private address (${address}); set allow_private: true to allow it`, { address, range: reason });
    }
  }
  return { address: addresses[0].address, family: Number(addresses[0].family) || net.isIP(addresses[0].address) };
}

function readUrl(raw) {
  let url;
  try { url = new URL(String(raw ?? '')); } catch { throw new HttpStepError(HTTP_STEP_ERRORS.badRequest, 'the url is not a valid URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpStepError(HTTP_STEP_ERRORS.badRequest, 'only http: and https: urls are allowed');
  if (url.username || url.password) throw new HttpStepError(HTTP_STEP_ERRORS.badRequest, 'put credentials in a header, not in the url');
  return url;
}

function requestBody(body, headers) {
  if (body === undefined || body === null || body === '') return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  const hasType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type');
  if (!hasType) headers['content-type'] = 'application/json';
  return Buffer.from(JSON.stringify(body), 'utf8');
}

function readBody(buffer, contentType) {
  const text = buffer.toString('utf8');
  if (/\bjson\b/i.test(String(contentType || ''))) {
    try { return JSON.parse(text); } catch { return text; }
  }
  return text;
}

// timeoutMs: what is left after the lookup; totalMs: the step's whole timeout (for the message).
function send({ url, method, headers, payload, pinned, timeoutMs, totalMs = timeoutMs, responseMax, transports }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? transports.https : transports.http;
    const lookup = (_hostname, options, callback) => {
      if (options?.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
      else callback(null, pinned.address, pinned.family);
    };
    let settled = false;
    const done = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); fn(value); } };
    const req = transport.request(url, { method, headers, lookup, agent: false });
    const timer = setTimeout(() => {
      req.destroy();
      done(reject, timeoutError(totalMs));
    }, timeoutMs);
    req.on('error', (error) => done(reject, new HttpStepError(HTTP_STEP_ERRORS.network, `the request to ${url.href} failed (${error?.code || error?.message || 'error'})`)));
    req.on('response', (res) => {
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > responseMax) {
        res.destroy();
        req.destroy();
        done(reject, new HttpStepError(HTTP_STEP_ERRORS.tooLarge, `the response is larger than ${responseMax} bytes`));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > responseMax) {
          res.destroy();
          req.destroy();
          done(reject, new HttpStepError(HTTP_STEP_ERRORS.tooLarge, `the response is larger than ${responseMax} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => done(resolve, { status: res.statusCode, contentType: res.headers['content-type'], buffer: Buffer.concat(chunks) }));
      res.on('error', (error) => done(reject, new HttpStepError(HTTP_STEP_ERRORS.network, `the response from ${url.href} broke off (${error?.code || 'error'})`)));
    });
    if (payload) req.end(payload); else req.end();
  });
}

/**
 * One http request of a segment. Answers `{ ok: true, outputs: { status,
 * body } }` or `{ ok: false, code, message, details }`, both with every
 * secret value of `secrets` ([{ name, value }]) replaced by `[secret NAME]`.
 *
 * @param {object} request  { method, url, headers, body, timeoutSeconds, expectStatus, allowPrivate }
 * @param {object} [deps]   { secrets, lookup, responseMax, transports } (the last three for tests)
 */
export async function performHttpRequest(request = {}, { secrets = [], lookup = dns.promises.lookup, responseMax = HTTP_LIMITS.responseMax, transports = { http, https } } = {}) {
  const redact = (value) => redactSecretValues(value, secrets);
  try {
    const method = String(request.method || 'GET').toUpperCase();
    if (!HTTP_METHODS.includes(method)) throw new HttpStepError(HTTP_STEP_ERRORS.badRequest, `method ${method} is not one of ${HTTP_METHODS.join(', ')}`);
    const url = readUrl(request.url);
    const headers = {};
    for (const [key, value] of Object.entries(request.headers && typeof request.headers === 'object' ? request.headers : {})) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) throw new HttpStepError(HTTP_STEP_ERRORS.badRequest, `header ${key} is not a valid header name`);
      const text = String(value ?? '');
      if (/[\r\n\0]/.test(text)) throw new HttpStepError(HTTP_STEP_ERRORS.badRequest, `header ${key} holds a line break`);
      headers[key] = text;
    }
    const payload = method === 'GET' || method === 'HEAD' ? null : requestBody(request.body, headers);
    const seconds = Math.min(Math.max(Number(request.timeoutSeconds) || HTTP_LIMITS.timeoutDefault, 1), HTTP_LIMITS.timeoutMax);
    const timeoutMs = seconds * 1000;
    const deadline = Date.now() + timeoutMs;
    const pinned = await resolveHost(url.hostname, { lookup, allowPrivate: request.allowPrivate === true, timeoutMs });
    const answer = await send({ url, method, headers, payload, pinned, timeoutMs: Math.max(deadline - Date.now(), 1), totalMs: timeoutMs, responseMax, transports });
    const body = method === 'HEAD' ? '' : readBody(answer.buffer, answer.contentType);
    if (!expected(answer.status, request.expectStatus)) {
      // Redacted before the cut: a value across the cut would match no form.
      const excerpt = redact(typeof body === 'string' ? body : JSON.stringify(body)).slice(0, HTTP_LIMITS.excerpt);
      throw new HttpStepError(HTTP_STEP_ERRORS.status, `status ${answer.status}: ${excerpt}`, { status: answer.status });
    }
    return { ok: true, outputs: redact({ status: answer.status, body }) };
  } catch (error) {
    if (error instanceof HttpStepError) return { ok: false, code: error.code, message: redact(error.message), details: redact(error.details) };
    return { ok: false, code: HTTP_STEP_ERRORS.network, message: redact(`the request failed (${error?.code || error?.name || 'error'})`), details: null };
  }
}

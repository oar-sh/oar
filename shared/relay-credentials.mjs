// The relay's credential formats, shared by the relay, its workers, the MCP
// server, the Copilot extension and the `oar` CLI. Pure (node:crypto only):
// no file is read or written here (services/owner-secret-store.mjs does that).
//
//   oaro1_<b64url 32 B>                      owner token (the person's sign-in credential)
//   oars1_<b64url 32 B>                      browser session (cookie)
//   oarc1_<b64url 32 B>                      sign-in code (single use)
//   oara1_<k>.<b64url subject>.<b64url mac>  agent token, k = s (one session) | c (cli)
//   oart1_<b64url conversation>.<b64url mac> step token: step_result alone, for a
//                                            session whose only tool that is
//   oarg1_<b64url conversation>.<exp>.<mac> MCP gateway token: a session's calls
//                                            to the OAR MCP gateway, until <exp>
//   oarg2_<b64url conversation>.<server>.<exp>.<mac> MCP bridge token: the agy/Grok
//                                            bridge's calls to one gateway server
//   oarp1_<b64url 32 B>                      peer key (a paired relay)
//   oark1_<b64url 32 B>                      a browser session's proof key (page storage, header)
//   oarb1_<b64url 32 B>                      browser link key (the linked Chrome extension)
//   oarbc1_<b64url 32 B>                     browser link pairing code (single use)
//   oarrc1_<b64url 32 B>                     relay pairing code (one pairing, the pairing routes only)
//
// Owner tokens from before the prefix (a UUID or any other text) stay valid:
// the relay keeps only the SHA-256 of the trimmed value and compares hashes.
// An agent token is never stored: it is an HMAC under the relay's agentKey,
// recomputed and compared in constant time; a step token and a gateway
// token likewise (the gateway token's MAC also covers its expiry).

import crypto from 'node:crypto';

export const OWNER_TOKEN_PREFIX = 'oaro1_';
export const BROWSER_SESSION_PREFIX = 'oars1_';
export const SIGNIN_CODE_PREFIX = 'oarc1_';
export const AGENT_TOKEN_PREFIX = 'oara1_';
export const STEP_TOKEN_PREFIX = 'oart1_';
export const GATEWAY_TOKEN_PREFIX = 'oarg1_';
export const BRIDGE_TOKEN_PREFIX = 'oarg2_';
export const PEER_KEY_PREFIX = 'oarp1_';
export const SESSION_PROOF_PREFIX = 'oark1_';
export const BROWSER_LINK_KEY_PREFIX = 'oarb1_';
export const BROWSER_LINK_CODE_PREFIX = 'oarbc1_';
export const RELAY_PAIR_CODE_PREFIX = 'oarrc1_';
// The header a signed-in page sends its session's proof key in.
export const SESSION_PROOF_HEADER = 'x-oar-session-proof';

export const AGENT_TOKEN_KINDS = Object.freeze({ session: 's', cli: 'c' });
// The subject of the one `c` token: the `oar` CLI and tools started by hand.
export const CLI_AGENT_SUBJECT = 'cli';
// The environment variable every session's processes get.
export const AGENT_TOKEN_ENV = 'OAR_AGENT_TOKEN';
// A step_result-only session's worker: its policy and its step token.
export const TOOLS_POLICY_ENV = 'OAR_TOOLS_POLICY';
export const STEP_TOKEN_ENV = 'OAR_STEP_TOKEN';

// Any prefixed relay credential, for log redaction and the preview proxy.
export const RELAY_CREDENTIAL_PATTERN = /oar(?:[oascpkbtg]1|g2|[br]c1)_[A-Za-z0-9_\-.]+/g;
const RELAY_CREDENTIAL_TEST = /^oar(?:[oascpkbtg]1|g2|[br]c1)_[A-Za-z0-9_\-.]+$/;

const AGENT_SUBJECT_MAX = 200;
const AGENT_KEY_BYTES = 32;

function toText(value) {
  return String(value ?? '').trim();
}

/**
 * `env` with the agent token `sessionEnv` holds: an agent CLI's environment
 * that a backend built without the relay's OAR_* variables (the Claude API
 * and DeepSeek backends) gets the session's token like a CLI that inherits
 * its worker's environment. Null stays null (the CLI inherits the worker's),
 * and without a token in `sessionEnv` it is `env` as it is.
 */
export function withAgentTokenEnv(env, sessionEnv) {
  const token = toText(sessionEnv?.[AGENT_TOKEN_ENV]);
  if (!env || !token) return env;
  return { ...env, [AGENT_TOKEN_ENV]: token };
}

/** True for a value with one of the relay's credential prefixes. */
export function isRelayCredential(value) {
  return RELAY_CREDENTIAL_TEST.test(toText(value));
}

/** Replaces every prefixed relay credential in a text with `replacement`. */
export function redactRelayCredentials(text, replacement = '[token]') {
  return String(text ?? '').replace(RELAY_CREDENTIAL_PATTERN, replacement);
}

/** SHA-256 hex of the trimmed value, '' for an empty one (the singleton lock uses the same). */
export function hashOwnerToken(value) {
  const token = toText(value);
  if (!token) return '';
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Constant-time comparison of two equal-length hex digests; '' never matches. */
export function hashesMatch(left, right) {
  const a = Buffer.from(toText(left), 'utf8');
  const b = Buffer.from(toText(right), 'utf8');
  if (!a.length || !b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Does the presented value hash to `expectedHash`? Constant time. */
export function ownerTokenMatchesHash(presented, expectedHash) {
  const hash = hashOwnerToken(presented);
  // Hash both sides to the same length first, so even an unexpected stored
  // value never short-circuits on its length.
  return !!hash && hashesMatch(hash, toText(expectedHash).toLowerCase());
}

export function mintOwnerToken(randomBytes = crypto.randomBytes) {
  return `${OWNER_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function mintAgentKey(randomBytes = crypto.randomBytes) {
  return randomBytes(AGENT_KEY_BYTES).toString('base64url');
}

/** The agentKey as bytes, or null when it is not a usable key. */
export function agentKeyBytes(value) {
  if (Buffer.isBuffer(value)) return value.length >= 16 ? value : null;
  const text = toText(value);
  if (!/^[A-Za-z0-9_-]{22,}$/.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.length >= 16 ? bytes : null;
}

function normalizeKind(kind) {
  const text = toText(kind);
  if (text === 'session' || text === AGENT_TOKEN_KINDS.session) return AGENT_TOKEN_KINDS.session;
  if (text === 'cli' || text === AGENT_TOKEN_KINDS.cli) return AGENT_TOKEN_KINDS.cli;
  return '';
}

function agentMac(key, kind, subject) {
  return crypto.createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(kind, 'utf8'), Buffer.from(subject, 'utf8')]))
    .digest();
}

/**
 * `oara1_<k>.<b64url subject>.<b64url HMAC-SHA256(agentKey, k‖subject)>`.
 * kind `s` (a session: subject = its conversation id) or `c` (subject `cli`).
 */
export function mintAgentTokenWithKey(agentKey, { kind, subject } = {}) {
  const key = agentKeyBytes(agentKey);
  if (!key) throw new Error('No agent key');
  const k = normalizeKind(kind);
  if (!k) throw new Error('Unknown agent token kind');
  const sub = k === AGENT_TOKEN_KINDS.cli ? (toText(subject) || CLI_AGENT_SUBJECT) : toText(subject);
  // No control character: verify refuses one, and none may sign another kind's bytes (step\0...).
  if (!sub || sub.length > AGENT_SUBJECT_MAX || /[\u0000-\u001f]/.test(sub)) throw new Error('Invalid agent token subject');
  const mac = agentMac(key, k, sub);
  return `${AGENT_TOKEN_PREFIX}${k}.${Buffer.from(sub, 'utf8').toString('base64url')}.${mac.toString('base64url')}`;
}

/** The parts of an agent token (unverified), or null when it does not have the shape. */
export function parseAgentToken(value) {
  const text = toText(value);
  if (!text.startsWith(AGENT_TOKEN_PREFIX)) return null;
  const parts = text.slice(AGENT_TOKEN_PREFIX.length).split('.');
  if (parts.length !== 3) return null;
  const [k, subjectPart, macPart] = parts;
  if (k !== AGENT_TOKEN_KINDS.session && k !== AGENT_TOKEN_KINDS.cli) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(subjectPart) || !/^[A-Za-z0-9_-]{43}$/.test(macPart)) return null;
  const subject = Buffer.from(subjectPart, 'base64url').toString('utf8');
  if (!subject || subject.length > AGENT_SUBJECT_MAX || /[\u0000-\u001f]/.test(subject)) return null;
  // Canonical encoding only: one subject has one token.
  if (Buffer.from(subject, 'utf8').toString('base64url') !== subjectPart) return null;
  // The MAC too: 43 characters carry 258 bits, the last two of them unused.
  // A last character that differs only there decodes to the same bytes, and
  // would be a second spelling of the same token.
  const mac = Buffer.from(macPart, 'base64url');
  if (mac.toString('base64url') !== macPart) return null;
  return { kind: k, subject, mac };
}

/**
 * `{ kind: 's'|'c', subject }` for a genuine agent token under `agentKey`,
 * else null. The MAC is compared in constant time.
 */
export function verifyAgentTokenWithKey(agentKey, value) {
  const key = agentKeyBytes(agentKey);
  const parsed = parseAgentToken(value);
  if (!key || !parsed) return null;
  const expected = agentMac(key, parsed.kind, parsed.subject);
  if (expected.length !== parsed.mac.length || !crypto.timingSafeEqual(expected, parsed.mac)) return null;
  return { kind: parsed.kind, subject: parsed.subject };
}

// The step token's MAC: its own domain under the agentKey ("step", a NUL, the
// conversation id), which no agent token's message (k‖subject, no control
// characters) can equal.
function stepMac(key, conversationId) {
  return crypto.createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from('step\u0000', 'utf8'), Buffer.from(conversationId, 'utf8')]))
    .digest();
}

/** `oart1_<b64url conversation id>.<b64url HMAC-SHA256(agentKey, "step\0"‖id)>`. */
export function mintStepTokenWithKey(agentKey, conversationId) {
  const key = agentKeyBytes(agentKey);
  if (!key) throw new Error('No agent key');
  const id = toText(conversationId);
  if (!id || id.length > AGENT_SUBJECT_MAX || /[\u0000-\u001f]/.test(id)) throw new Error('Invalid step token conversation');
  return `${STEP_TOKEN_PREFIX}${Buffer.from(id, 'utf8').toString('base64url')}.${stepMac(key, id).toString('base64url')}`;
}

/** `{ conversationId }` for a genuine step token under `agentKey`, else null. Canonical spelling only; constant-time MAC. */
export function verifyStepTokenWithKey(agentKey, value) {
  const key = agentKeyBytes(agentKey);
  const text = toText(value);
  if (!key || !text.startsWith(STEP_TOKEN_PREFIX)) return null;
  const parts = text.slice(STEP_TOKEN_PREFIX.length).split('.');
  if (parts.length !== 2) return null;
  const [idPart, macPart] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(idPart) || !/^[A-Za-z0-9_-]{43}$/.test(macPart)) return null;
  const id = Buffer.from(idPart, 'base64url').toString('utf8');
  if (!id || id.length > AGENT_SUBJECT_MAX || /[\u0000-\u001f]/.test(id)) return null;
  if (Buffer.from(id, 'utf8').toString('base64url') !== idPart) return null;
  const mac = Buffer.from(macPart, 'base64url');
  if (mac.toString('base64url') !== macPart) return null;
  const expected = stepMac(key, id);
  if (!crypto.timingSafeEqual(expected, mac)) return null;
  return { conversationId: id };
}

// A gateway token expires GATEWAY_TOKEN_TTL_MS after it is minted. Each
// delivery mints a fresh one, but the CLI keeps the token it was spawned
// with across turns, so the worker respawns it (with resume) at a delivery
// once less than GATEWAY_TOKEN_REFRESH_MS is left (`gatewayTokenFresh`): a
// turn then starts with at least that long, above the highest turn ceiling
// (TURN_CEILING_MAX_MINUTES, 10 h). That respawn waits until the CLI can be
// released (`canReleaseForRespawn`): while it is busy with background agents
// or shells, or in a compaction's replay window, the delivery runs on the old
// process and its token, which may have less left or be expired already; a
// later delivery renews it.
//
// The limit, by choice: a turn with no ceiling (the setting at 0) or one
// that waits on an unanswered question (exempt from the ceiling) can outlive
// its token, at the earliest 12 h after it started (sooner if it started on
// an old process as above). From then on the gateway
// answers that session's calls 401 until its next turn, whose delivery
// respawns the CLI with a fresh token. There is no re-mint on 401: the CLI
// keeps the entry's header from its spawn and a running turn cannot be
// respawned, and a gateway that took an expired token to hand out a new one
// would make the token a refresh credential with no end.
export const GATEWAY_TOKEN_TTL_MS = 24 * 3_600_000;
export const GATEWAY_TOKEN_REFRESH_MS = 12 * 3_600_000;
// The expiry: unix seconds in base 36, canonical (no leading zero).
const GATEWAY_EXPIRY_PART = /^[1-9a-z][0-9a-z]{0,10}$/;

// The MCP gateway token's MAC: its own domain ("mcpgw", a NUL, the
// conversation id, a NUL, the expiry part), apart from the agent and the
// step tokens'. No id has a NUL, so the message splits one way only.
function gatewayMac(key, conversationId, expiryPart) {
  return crypto.createHmac('sha256', key)
    .update(Buffer.from(`mcpgw\u0000${conversationId}\u0000${expiryPart}`, 'utf8'))
    .digest();
}

/**
 * `oarg1_<b64url conversation id>.<expiry, base-36 unix s>.<b64url
 * HMAC-SHA256(agentKey, "mcpgw\0"‖id‖"\0"‖expiry)>`, valid `ttlMs` from `now`.
 */
export function mintGatewayTokenWithKey(agentKey, conversationId, { now = Date.now(), ttlMs = GATEWAY_TOKEN_TTL_MS } = {}) {
  const key = agentKeyBytes(agentKey);
  if (!key) throw new Error('No agent key');
  const id = toText(conversationId);
  if (!id || id.length > AGENT_SUBJECT_MAX || /[\u0000-\u001f]/.test(id)) throw new Error('Invalid gateway token conversation');
  const expiryPart = Math.ceil((Number(now) + Number(ttlMs)) / 1000).toString(36);
  if (!GATEWAY_EXPIRY_PART.test(expiryPart)) throw new Error('Invalid gateway token expiry');
  return `${GATEWAY_TOKEN_PREFIX}${Buffer.from(id, 'utf8').toString('base64url')}.${expiryPart}.${gatewayMac(key, id, expiryPart).toString('base64url')}`;
}

// The expiry (ms) a gateway token's text names, or 0; checks no MAC.
function gatewayTokenExpiryMs(text) {
  const parts = text.startsWith(GATEWAY_TOKEN_PREFIX) ? text.slice(GATEWAY_TOKEN_PREFIX.length).split('.') : [];
  return parts.length === 3 && GATEWAY_EXPIRY_PART.test(parts[1]) ? parseInt(parts[1], 36) * 1000 : 0;
}

/**
 * Whether a delivered gateway token (the worker's, unverified) is still good
 * for a whole turn: more than `marginMs` before its expiry. An old token
 * without an expiry is not.
 */
export function gatewayTokenFresh(value, { now = Date.now(), marginMs = GATEWAY_TOKEN_REFRESH_MS } = {}) {
  return gatewayTokenExpiryMs(toText(value)) > Number(now) + Number(marginMs);
}

/**
 * `{ conversationId }` for a genuine, unexpired gateway token under
 * `agentKey`, else null. Canonical spelling only; constant-time MAC.
 */
export function verifyGatewayTokenWithKey(agentKey, value, { now = Date.now() } = {}) {
  const key = agentKeyBytes(agentKey);
  const text = toText(value);
  if (!key || !text.startsWith(GATEWAY_TOKEN_PREFIX)) return null;
  const parts = text.slice(GATEWAY_TOKEN_PREFIX.length).split('.');
  if (parts.length !== 3) return null;
  const [idPart, expiryPart, macPart] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(idPart) || !GATEWAY_EXPIRY_PART.test(expiryPart) || !/^[A-Za-z0-9_-]{43}$/.test(macPart)) return null;
  const id = Buffer.from(idPart, 'base64url').toString('utf8');
  if (!id || id.length > AGENT_SUBJECT_MAX || /[\u0000-\u001f]/.test(id)) return null;
  if (Buffer.from(id, 'utf8').toString('base64url') !== idPart) return null;
  const mac = Buffer.from(macPart, 'base64url');
  if (mac.toString('base64url') !== macPart) return null;
  if (!crypto.timingSafeEqual(gatewayMac(key, id, expiryPart), mac)) return null;
  if (!(gatewayTokenExpiryMs(text) > Number(now))) return null;
  return { conversationId: id };
}

// The agy/Grok bridge's token (oarg2_): bound to one conversation and one
// gateway server, 24 h. The bridge never makes one: it gets its first by a
// one-time code (mcp-gateway/bridge-handoff.mjs) and renews it at the gateway
// with the current one (`/bridge/renew`), which checks it is not revoked and
// that the session and the server still allow it. Its MAC has its own domain
// ("mcpbr"), so it cannot pass for an oarg1_ token, nor the other way round.
export const BRIDGE_TOKEN_TTL_MS = 24 * 3_600_000;
// The server part: a registry name (mcp-server-registry.mjs), never a dot.
const BRIDGE_SERVER_PART = /^[a-z][a-z0-9_-]{1,23}$/;

function bridgeMac(key, conversationId, server, expiryPart) {
  return crypto.createHmac('sha256', key)
    .update(Buffer.from(`mcpbr\u0000${conversationId}\u0000${server}\u0000${expiryPart}`, 'utf8'))
    .digest();
}

/**
 * `oarg2_<b64url conversation id>.<server>.<expiry, base-36 unix s>.<b64url
 * HMAC-SHA256(agentKey, "mcpbr\0"‖id‖"\0"‖server‖"\0"‖expiry)>`, valid `ttlMs` from `now`.
 */
export function mintBridgeTokenWithKey(agentKey, conversationId, server, { now = Date.now(), ttlMs = BRIDGE_TOKEN_TTL_MS } = {}) {
  const key = agentKeyBytes(agentKey);
  if (!key) throw new Error('No agent key');
  const id = toText(conversationId);
  if (!id || id.length > AGENT_SUBJECT_MAX || /[\u0000-\u001f]/.test(id)) throw new Error('Invalid bridge token conversation');
  const name = toText(server);
  if (!BRIDGE_SERVER_PART.test(name)) throw new Error('Invalid bridge token server');
  const expiryPart = Math.ceil((Number(now) + Number(ttlMs)) / 1000).toString(36);
  if (!GATEWAY_EXPIRY_PART.test(expiryPart)) throw new Error('Invalid bridge token expiry');
  return `${BRIDGE_TOKEN_PREFIX}${Buffer.from(id, 'utf8').toString('base64url')}.${name}.${expiryPart}.${bridgeMac(key, id, name, expiryPart).toString('base64url')}`;
}

/**
 * `{ conversationId, server, expiresAt, mintedAt }` (ms; mintedAt is the
 * expiry less the fixed TTL) for a genuine, unexpired bridge token under
 * `agentKey`, else null. Canonical spelling only; constant-time MAC.
 */
export function verifyBridgeTokenWithKey(agentKey, value, { now = Date.now(), ttlMs = BRIDGE_TOKEN_TTL_MS } = {}) {
  const key = agentKeyBytes(agentKey);
  const text = toText(value);
  if (!key || !text.startsWith(BRIDGE_TOKEN_PREFIX)) return null;
  const parts = text.slice(BRIDGE_TOKEN_PREFIX.length).split('.');
  if (parts.length !== 4) return null;
  const [idPart, server, expiryPart, macPart] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(idPart) || !BRIDGE_SERVER_PART.test(server) || !GATEWAY_EXPIRY_PART.test(expiryPart) || !/^[A-Za-z0-9_-]{43}$/.test(macPart)) return null;
  const id = Buffer.from(idPart, 'base64url').toString('utf8');
  if (!id || id.length > AGENT_SUBJECT_MAX || /[\u0000-\u001f]/.test(id)) return null;
  if (Buffer.from(id, 'utf8').toString('base64url') !== idPart) return null;
  const mac = Buffer.from(macPart, 'base64url');
  if (mac.toString('base64url') !== macPart) return null;
  if (!crypto.timingSafeEqual(bridgeMac(key, id, server, expiryPart), mac)) return null;
  const expiresAt = parseInt(expiryPart, 36) * 1000;
  if (!(expiresAt > Number(now))) return null;
  return { conversationId: id, server, expiresAt, mintedAt: expiresAt - Number(ttlMs) };
}

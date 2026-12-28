'use strict';

// Each MCP server's health, its breaker and its last calls, in memory only
// (plan §3.1: nothing of it is stored).
//
// - state: ok | down | auth | refused | rate_limited | timeout |
//   secret_missing | unknown (never used since the relay started).
// - The breaker: 3 failures that say the server is unreachable (down,
//   timeout) within 60 s open it for 30 s, for every session; while it is
//   open no call goes upstream.
// - The audit ring: the last 50 calls per server (tool, session, duration,
//   outcome, bytes; never arguments or results).

export const MCP_HEALTH_STATES = Object.freeze(['unknown', 'ok', 'down', 'auth', 'refused', 'rate_limited', 'timeout', 'secret_missing']);
export const MCP_BREAKER = Object.freeze({ failures: 3, windowMs: 60_000, openMs: 30_000 });
export const MCP_AUDIT_MAX = 50;
const ERROR_MAX = 300;
// The failures that count towards the breaker: the server did not answer.
const BREAKING = new Set(['down', 'timeout']);

export function createMcpHealth({ now = () => Date.now(), breaker = MCP_BREAKER, auditMax = MCP_AUDIT_MAX } = {}) {
  const servers = new Map();

  function entry(name) {
    let found = servers.get(name);
    if (!found) {
      found = { state: 'unknown', lastOkAt: null, lastError: null, lastErrorAt: null, latencyMs: null, failures: [], openUntil: 0, calls: [] };
      servers.set(name, found);
    }
    return found;
  }

  return {
    /** A call or a list answered: the state is ok and the breaker's count starts again. */
    ok(name, { latencyMs = null } = {}) {
      const found = entry(name);
      found.state = 'ok';
      found.lastOkAt = new Date(now()).toISOString();
      found.latencyMs = latencyMs;
      found.failures = [];
    },

    /** A failure of kind `state` with a short message (never a secret: the caller scrubs it). */
    fail(name, state, message = '') {
      const found = entry(name);
      const at = now();
      found.state = MCP_HEALTH_STATES.includes(state) ? state : 'down';
      found.lastError = String(message || '').slice(0, ERROR_MAX);
      found.lastErrorAt = new Date(at).toISOString();
      if (!BREAKING.has(found.state)) return;
      found.failures = found.failures.filter((time) => at - time < breaker.windowMs);
      found.failures.push(at);
      if (found.failures.length >= breaker.failures) {
        found.openUntil = at + breaker.openMs;
        found.failures = [];
      }
    },

    /** Milliseconds the breaker stays open, 0 when it is closed. */
    breakerOpenFor(name) {
      const found = servers.get(name);
      if (!found) return 0;
      return Math.max(0, found.openUntil - now());
    },

    /** One finished call for the audit ring. */
    record(name, { tool = '', conversationId = '', durationMs = 0, outcome = 'ok', bytes = 0 } = {}) {
      const found = entry(name);
      found.calls.push({ at: new Date(now()).toISOString(), tool, conversationId, durationMs, outcome, bytes });
      if (found.calls.length > auditMax) found.calls.splice(0, found.calls.length - auditMax);
    },

    /** What Settings shows: { state, lastOkAt, lastError, lastErrorAt, latencyMs, breakerOpenMs }. */
    view(name) {
      const found = servers.get(name);
      if (!found) return { state: 'unknown', lastOkAt: null, lastError: null, lastErrorAt: null, latencyMs: null, breakerOpenMs: 0 };
      const { state, lastOkAt, lastError, lastErrorAt, latencyMs } = found;
      return { state, lastOkAt, lastError, lastErrorAt, latencyMs, breakerOpenMs: this.breakerOpenFor(name) };
    },

    /** The last calls, oldest first (copies). */
    calls(name) {
      return (servers.get(name)?.calls || []).map((call) => ({ ...call }));
    },

    /** A server deleted or edited: its health starts again. */
    forget(name) {
      servers.delete(name);
    },
  };
}

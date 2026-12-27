// Errors of the model bridge in Anthropic's shapes, so the CLI reads a
// vendor's failure exactly as it reads one of Anthropic's (its retry rules,
// its "API Error: 429 …" text), and the worker's describeFailure turns that
// text into the provider's own note.
//
// An adapter throws a BridgeUpstreamError (or anything, which mapError of the
// adapter or upstreamErrorFrom here turns into one). The bridge answers it as
// `{type: 'error', error: {type, message}}` with the status: as the HTTP
// response before any event went out, as an `error` event in the stream after.

const TYPE_BY_STATUS = Object.freeze({
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  500: 'api_error',
  502: 'api_error',
  503: 'overloaded_error',
  504: 'timeout_error',
  529: 'overloaded_error',
});

/** Anthropic's error type for an HTTP status. */
export function anthropicErrorType(status) {
  const code = Number(status);
  if (TYPE_BY_STATUS[code]) return TYPE_BY_STATUS[code];
  if (code >= 400 && code < 500) return 'invalid_request_error';
  return 'api_error';
}

export class BridgeUpstreamError extends Error {
  /**
   * @param {object} fields
   * @param {number} fields.status the HTTP status to answer with
   * @param {string} [fields.type] Anthropic's error type (default: by status)
   * @param {string} fields.message what the CLI shows; never a key
   * @param {number|null} [fields.retryAfter] seconds, for a 429 or 529
   * @param {string} [fields.reason] a vendor reason the describer reads (e.g. 'quota')
   */
  constructor({ status = 500, type = '', message = '', retryAfter = null, reason = '' } = {}) {
    super(String(message || 'The model provider failed.'));
    this.name = 'BridgeUpstreamError';
    this.status = Number.isInteger(Number(status)) ? Number(status) : 500;
    this.type = type || anthropicErrorType(this.status);
    this.retryAfter = Number.isFinite(Number(retryAfter)) && retryAfter !== null ? Number(retryAfter) : null;
    this.reason = String(reason || '');
  }
}

/**
 * A BridgeUpstreamError for whatever an adapter threw: its own mapError's
 * answer first, then a BridgeUpstreamError as it is, an abort as 499-like
 * 'request aborted', anything with a numeric `status` by that status, and
 * the rest as a 502. `secrets` are cut out of the message.
 */
export function upstreamErrorFrom(error, { mapError = null, secrets = [] } = {}) {
  let mapped = null;
  if (typeof mapError === 'function') {
    try { mapped = mapError(error); } catch { mapped = null; }
  }
  if (mapped && !(mapped instanceof BridgeUpstreamError)) mapped = new BridgeUpstreamError(mapped);
  if (!mapped && error instanceof BridgeUpstreamError) mapped = error;
  if (!mapped && (error?.name === 'AbortError' || error?.code === 'ABORT_ERR')) {
    mapped = new BridgeUpstreamError({ status: 499, type: 'api_error', message: 'Request aborted.' });
  }
  if (!mapped) {
    const status = Number(error?.status);
    mapped = new BridgeUpstreamError({
      status: Number.isInteger(status) && status >= 400 ? status : 502,
      message: String(error?.message || 'The model provider failed.'),
    });
  }
  mapped.message = redact(mapped.message, secrets);
  return mapped;
}

function redact(text, secrets) {
  let next = String(text || '');
  for (const secret of secrets || []) {
    const value = String(secret || '');
    if (value.length >= 6) next = next.split(value).join('[redacted]');
  }
  return next.slice(0, 2000);
}

/** The JSON body of an Anthropic error. */
export function anthropicErrorBody(error) {
  return { type: 'error', error: { type: error.type || anthropicErrorType(error.status), message: String(error.message || '') } };
}

// The bridge's own refusals (Host, token, session header) start with this, so
// a worker's describeFailure tells them from the vendor's key refusals.
export const BRIDGE_REFUSAL_PREFIX = 'OAR model bridge refused the request:';
// A call the relay's monthly spend cap stopped (402, which the CLI does not
// retry), or one whose cap check failed (503): the message starts with this.
export const BRIDGE_SPEND_CAP_MARK = 'OAR spend cap:';

/**
 * A describeFailure for a bridge provider: `{code, guidance}` for the
 * failures it has advice for (key, billing, rate limit, quota), from the
 * status the result reports or the one the CLI quotes ("API Error: 429 …").
 *
 * @param {object} provider
 * @param {string} provider.codePrefix e.g. 'openai' → 'openai-api-key'
 * @param {string} provider.label shown in the guidance
 * @param {string} provider.settingsPath where the key is set
 * @param {string} [provider.billingUrl]
 */
export function createBridgeFailureDescriber({ codePrefix, label, settingsPath, billingUrl = '' }) {
  return function describeFailure(errorText, { status = null } = {}) {
    const message = String(errorText ?? '').trim();
    const code = Number(status);
    if (message.includes(BRIDGE_REFUSAL_PREFIX)) {
      return {
        code: `${codePrefix}-bridge-refused`,
        guidance: `The relay's local ${label} bridge refused Claude Code's request; the API key was not involved. Send the message again; if it repeats, stop the session's worker and send again.`,
      };
    }
    // The relay's own monthly cap (bridge-server.mjs beforeMessage), before the vendor's quota.
    if (message.includes(BRIDGE_SPEND_CAP_MARK)) {
      return {
        code: `${codePrefix}-spend-cap`,
        guidance: /could not check/i.test(message)
          ? 'Send the message again in a moment.'
          : `Raise the monthly cap in ${settingsPath}, or wait for the next month.`,
      };
    }
    if (/insufficient[_ ]quota|quota[_ ]exceeded|resource[_ ]exhausted|exceeded your current quota/i.test(message)) {
      return {
        code: `${codePrefix}-quota`,
        guidance: `The ${label} account is out of quota.${billingUrl ? ` Check its plan and billing at ${billingUrl},` : ' Check its plan and billing,'} then send the message again.`,
      };
    }
    if (code === 402 || /\b402\b|billing[_ ]error|insufficient[_ ]balance/i.test(message)) {
      return {
        code: `${codePrefix}-billing`,
        guidance: `${label} refused the request for billing.${billingUrl ? ` Check the account at ${billingUrl},` : ' Check the account,'} then send the message again.`,
      };
    }
    if (code === 401 || code === 403 || /\b40[13]\b|authentication[_ ]error|permission[_ ]error|invalid[_ ]api[_ ]key/i.test(message)) {
      return {
        code: `${codePrefix}-api-key`,
        guidance: `${label} did not accept the API key. Check it in ${settingsPath}, then send the message again.`,
      };
    }
    if (code === 429 || /\b429\b|rate[_ ]limit/i.test(message)) {
      return {
        code: `${codePrefix}-rate-limit`,
        guidance: `${label} is at its rate limit for this account. Send the message again in a moment.`,
      };
    }
    return null;
  };
}

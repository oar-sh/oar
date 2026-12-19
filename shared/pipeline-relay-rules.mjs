'use strict';

// Rules of the segments that run on a paired relay, beyond the property
// table (shared/pipeline-properties.mjs checks the kinds and values):
//
// - `offline: skip | fail` is only for a segment that runs on a paired
//   relay: a script whose relay (its own `relay:`, else its executor's, the
//   pipeline's executor under the segment's) is another relay, or a
//   `pipeline` segment with `relay:`. Anywhere else it is a problem
//   (offline_without_relay).
// - A `pipeline` segment with `relay: <paired relay>` calls the pipeline of
//   that key there (remoteCalls); this relay's call checks leave it out.
//
// Which names are paired relays is the relay's to say: the save check adds
// those problems (server/services/pipeline-relay-names.mjs). No Node API,
// so the browser can load this file too.

export const OFFLINE_VALUES = Object.freeze(['fail', 'skip']);
export const RELAY_RULE_PROBLEMS = Object.freeze({
  offlineWithoutRelay: 'offline_without_relay',
});

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const LOCAL_NAMES = Object.freeze(['', 'this', 'self']);

/** Is `name` this relay as a pipeline file can tell (empty, `this`, `self`)? */
export const isLocalRelayWord = (name) => LOCAL_NAMES.includes(text(name).replace(/^@/, '').toLowerCase());

/**
 * The relay a segment runs on as the file names it ('' for this relay): a
 * script's `relay:`, else its executor's, else the pipeline's executor's; a
 * `pipeline` segment's `relay:` only (it runs its pipeline with that
 * pipeline's own executors). Other types: ''.
 */
export function segmentRelayName(model, key) {
  const segment = isMap(model?.segments) ? model.segments[key] : null;
  if (!isMap(segment)) return '';
  let name = '';
  if (segment.type === 'pipeline') name = text(segment.relay);
  else if (segment.type === 'script') name = text(segment.relay) || text(segment.executor?.relay) || text(model?.executor?.relay);
  return isLocalRelayWord(name) ? '' : name;
}

/** The `pipeline` segments that call a pipeline on a paired relay, in segment order: [{ segment, key, relay }]. */
export function remoteCalls(model) {
  if (!isMap(model?.segments)) return [];
  return Object.entries(model.segments)
    .filter(([key, segment]) => isMap(segment) && segment.type === 'pipeline' && text(segment.pipeline) && segmentRelayName(model, key))
    .map(([key, segment]) => ({ segment: key, key: text(segment.pipeline), relay: segmentRelayName(model, key) }));
}

/** The remote calls of `next` that `previous` did not have, as `<key> on <relay>` (relay names case-insensitive). */
export function remoteCallsAdded(previous, next) {
  const label = (call) => `${call.key} on ${call.relay.toLowerCase()}`;
  const had = new Set(remoteCalls(previous).map(label));
  return [...new Set(remoteCalls(next).filter((call) => !had.has(label(call))).map((call) => `${call.key} on ${call.relay}`))];
}

/** The most entries a remote call's `chain` (the calls above it) may have on the wire. */
export const CALL_CHAIN_MAX = 10;

/** A wire `chain`: [{ relayId, pipelineKey }] (at most `max`), [] when absent, null when it is not one. */
export function readCallChain(value, { max = CALL_CHAIN_MAX } = {}) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) return null;
  const out = [];
  for (const entry of value) {
    const relayId = text(entry?.relayId);
    const pipelineKey = text(entry?.pipelineKey);
    if (!relayId || !pipelineKey || relayId.length > 200 || pipelineKey.length > 200) return null;
    out.push({ relayId, pipelineKey });
  }
  return out;
}

/** The calls above a run a paired relay started (its trigger's `chain`, from a pipeline_runs row or a run view); [] for any other run. */
export function remoteChainOf(run) {
  let trigger = isMap(run?.trigger) ? run.trigger : {};
  if (typeof run?.trigger_json === 'string') {
    try { trigger = JSON.parse(run.trigger_json) || {}; } catch { trigger = {}; }
  }
  return isMap(trigger?.calledBy) ? readCallChain(trigger.chain) || [] : [];
}

/** The rules above: [{ code, message, path }]. */
export function relayRuleProblems(model) {
  const out = [];
  if (!isMap(model?.segments)) return out;
  for (const [key, segment] of Object.entries(model.segments)) {
    if (!isMap(segment) || segment.offline === undefined) continue;
    if (segmentRelayName(model, key)) continue;
    out.push({
      code: RELAY_RULE_PROBLEMS.offlineWithoutRelay,
      message: `segment ${key}: offline applies only to a segment that runs on a paired relay (a script or pipeline segment with relay: <paired relay>)`,
      path: ['segments', key, 'offline'],
    });
  }
  return out;
}

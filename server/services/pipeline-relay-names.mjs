'use strict';

// The save check of the paired relays a pipeline file names (the pipeline
// service's `relayCheck`). The file's own rules are shared/pipeline-relay-rules.mjs;
// these need the relay's pairings:
//
// - `offline:` on a segment whose relay is this relay by its own name is
//   offline_without_relay, as with `relay: this`.
// - A branch rule `relay <name> online|offline` names this relay (`this`,
//   its own name) or a paired relay (matched as relay: names are, any case);
//   another name is relay_unknown. A pairing removed after the save reads
//   offline at run time.
// - A `pipeline` segment's `relay:` is a paired relay (relay_unknown), not
//   this one by its name (relay_self). Its key and ports are warned about
//   from that relay's last answer, never refused (remoteCallWarnings).
// - A script segment that runs one of the pipeline's own scripts (`script:`)
//   on another relay (its relay, else its executor's, is not this one by
//   `this`, `self` or its own name) is script_ref_relay. A relay that is a
//   placeholder is known only at the start, which refuses it then.
//
// Answers { problems, warnings }, each with the line of its path.

import { parseRelayCondition } from '../../shared/pipeline-conditions.mjs';
import { parsePipelineText } from '../../shared/pipeline-format.mjs';
import { SCRIPT_REF_RELAY, scriptRefRelayText } from '../../shared/pipeline-local-segments.mjs';
import { RELAY_RULE_PROBLEMS, remoteCalls, segmentRelayName } from '../../shared/pipeline-relay-rules.mjs';
import { isLocalRelayName, pairingOf } from './pipeline-relay-offline.mjs';

export const RELAY_NAME_PROBLEMS = Object.freeze({
  unknown: 'relay_unknown',
  self: 'relay_self',
});
/** The save warnings of a remote call; they never make the pipeline unusable. */
export const REMOTE_CALL_WARNINGS = Object.freeze({
  unchecked: 'call_remote_unchecked',
  refused: 'call_remote_refused',
  missing: 'call_remote_missing',
  unusable: 'call_remote_unusable',
  ports: 'call_remote_ports',
});

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function lineOfText(text) {
  try {
    const parsed = parsePipelineText(text);
    return parsed.ok ? parsed.lineOf : () => null;
  } catch {
    return () => null;
  }
}

/**
 * The warnings of one remote call from what its relay last said (`facts`, see
 * pipeline-remote-calls.mjs factsOf): not asked yet, refused, no such key, a
 * draft or unusable pipeline there, inputs it does not have or needs.
 * Warnings only: that relay can change before a run, which checks again.
 */
export function remoteCallWarnings(call, segment, facts) {
  const at = ['segments', call.segment];
  const where = `pipeline ${call.key} on relay ${call.relay}`;
  const warn = (code, message, path = [...at, 'pipeline']) => ({ code, message: `segment ${call.segment}: ${message}`, path });
  if (!facts) return [warn(REMOTE_CALL_WARNINGS.unchecked, `${where} is checked when a run starts (that relay has not answered yet)`)];
  if (facts.refused) return [warn(REMOTE_CALL_WARNINGS.refused, `${where} could not be checked: ${facts.refused}`)];
  if (!facts.found) return [warn(REMOTE_CALL_WARNINGS.missing, `relay ${call.relay} has no pipeline ${call.key}; a run fails with call_missing_remote until it has`)];
  const out = [];
  if (facts.state !== 'active' || facts.usable === false) out.push(warn(REMOTE_CALL_WARNINGS.unusable, `${where} is ${facts.state !== 'active' ? 'a draft' : 'not usable (it has problems)'}; a run there is skipped`));
  const ports = Array.isArray(facts.inputs) ? facts.inputs : [];
  const wired = isMap(segment?.inputs) ? segment.inputs : {};
  for (const name of Object.keys(wired)) {
    if (!ports.some((port) => port.name === name)) out.push(warn(REMOTE_CALL_WARNINGS.ports, `${where} has no input ${name}`, [...at, 'inputs', name]));
  }
  for (const port of ports) {
    if (port.required !== false && port.default === undefined && !Object.hasOwn(wired, port.name)) {
      out.push(warn(REMOTE_CALL_WARNINGS.ports, `${where} needs its input ${port.name}`, [...at, 'inputs']));
    }
  }
  return out;
}

/**
 * @param {object} options
 * @param {Function} options.selfName  this relay's name
 * @param {object}   [options.registry] the paired relays (resolve)
 * @param {Function} [options.facts]    (relay, key) => what that relay last said of its pipeline, or null
 *
 * relayCheck({ model, text, read }): `read` (a read, not a save) answers the problems only and asks no relay.
 * relayCheck.owns(problem, model): whether a stored problem is one of these, for a read to check again.
 */
export function createRelayNameCheck({ selfName = () => '', registry = null, facts = null } = {}) {
  function relayCheck({ model, text = '', read = false } = {}) {
    const problems = [];
    const warnings = [];
    if (!isMap(model?.segments)) return { problems, warnings };
    const self = String(selfName() || '');
    for (const [key, segment] of Object.entries(model.segments)) {
      if (!isMap(segment) || segment.offline === undefined) continue;
      const name = segmentRelayName(model, key);
      if (name && isLocalRelayName(name, self)) {
        problems.push({
          code: RELAY_RULE_PROBLEMS.offlineWithoutRelay,
          message: `segment ${key}: offline applies only to a segment that runs on a paired relay; ${name} is this relay`,
          path: ['segments', key, 'offline'],
        });
      }
    }
    // A pipeline's own scripts run on its own relay only.
    for (const [key, segment] of Object.entries(model.segments)) {
      if (!isMap(segment) || segment.type !== 'script' || segment.script === undefined) continue;
      const name = segmentRelayName(model, key);
      if (!name || name.includes('{{') || isLocalRelayName(name, self)) continue;
      const field = String(segment.relay ?? '').trim() ? ['relay'] : String(segment.executor?.relay ?? '').trim() ? ['executor', 'relay'] : ['script'];
      problems.push({ code: SCRIPT_REF_RELAY, message: `segment ${key}: ${scriptRefRelayText(name)}`, path: ['segments', key, ...field] });
    }
    // A branch's `relay <name> online|offline`: this relay, or a relay it is paired with.
    for (const [key, segment] of Object.entries(model.segments)) {
      if (!isMap(segment) || segment.type !== 'branch' || !Array.isArray(segment.when)) continue;
      segment.when.forEach((rule, index) => {
        const found = parseRelayCondition(rule?.if);
        if (!found || isLocalRelayName(found.relay, self) || pairingOf(registry, found.relay)) return;
        problems.push({
          code: RELAY_NAME_PROBLEMS.unknown,
          message: `segment ${key}: when ${index + 1} names relay ${found.relay}, which is not paired with this relay`,
          path: ['segments', key, 'when', index, 'if'],
        });
      });
    }
    // A pick's `where: relay <name> online|offline`: the same names as a branch's.
    for (const [key, segment] of Object.entries(model.segments)) {
      if (!isMap(segment) || segment.type !== 'pick') continue;
      const found = parseRelayCondition(segment.where);
      if (!found || isLocalRelayName(found.relay, self) || pairingOf(registry, found.relay)) continue;
      problems.push({
        code: RELAY_NAME_PROBLEMS.unknown,
        message: `segment ${key}: where names relay ${found.relay}, which is not paired with this relay`,
        path: ['segments', key, 'where'],
      });
    }
    // A `pipeline` segment's relay: a paired relay; its key and ports are that relay's to know.
    for (const call of remoteCalls(model)) {
      const at = ['segments', call.segment];
      if (isLocalRelayName(call.relay, self)) {
        problems.push({ code: RELAY_NAME_PROBLEMS.self, message: `segment ${call.segment}: relay ${call.relay} is this relay; leave relay out to call ${call.key} here`, path: [...at, 'relay'] });
        continue;
      }
      if (!pairingOf(registry, call.relay)) {
        problems.push({ code: RELAY_NAME_PROBLEMS.unknown, message: `segment ${call.segment}: relay ${call.relay} is not paired with this relay`, path: [...at, 'relay'] });
        continue;
      }
      if (!read) warnings.push(...remoteCallWarnings(call, model.segments[call.segment], typeof facts === 'function' ? facts(call.relay, call.key) : null));
    }
    const lineOf = problems.length || warnings.length ? lineOfText(text) : () => null;
    const withLine = (entry) => ({ line: lineOf(entry.path), ...entry });
    return { problems: problems.map(withLine), warnings: warnings.map(withLine) };
  }
  // offline_without_relay is the file's own too (no relay, relay: this); these name this relay by its name.
  relayCheck.owns = (problem, model) => problem?.code === RELAY_NAME_PROBLEMS.unknown || problem?.code === RELAY_NAME_PROBLEMS.self || problem?.code === SCRIPT_REF_RELAY
    || (problem?.code === RELAY_RULE_PROBLEMS.offlineWithoutRelay && !!segmentRelayName(model, problem.path?.[1]));
  return relayCheck;
}

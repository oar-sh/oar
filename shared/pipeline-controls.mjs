'use strict';

// A pipeline's controls: values the owner (or an agent with a grant) sets on
// the relay while the pipeline is kept there, not in its file. The file's
// header declares them:
//
//   controls:
//     window:
//       type: switch
//       title: Maintenance window
//       default: off
//
// Keys follow the segment-key rules. Only `switch` is built (on or off); the
// shape takes other types later (a `type` and their own properties). A step
// reads a control through its inputs (`controls.<key>`, a boolean for a
// switch) when it starts; a `wait_control` segment holds the run until a
// control has the value it waits for.
//
// No dependency and no Node API, so the browser can load this file too.

export const CONTROL_TYPES = Object.freeze(['switch']);
/** The segment type that holds a run until a control has a value. */
export const WAIT_CONTROL_TYPE = 'wait_control';
export const SWITCH_VALUES = Object.freeze(['on', 'off']);
// The segment-key rule (shared/pipeline-format.mjs SEGMENT_KEY_RE), as text for the property table.
export const CONTROL_KEY_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$';
export const CONTROL_LIMITS = Object.freeze({ controls: 32, title: 80 });
// The reference a segment input reads a control with: controls.<key>.
export const CONTROL_REFERENCE_PREFIX = 'controls';

const KEY_RE = new RegExp(CONTROL_KEY_PATTERN, 'u');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The controls a model declares that can be used: [{ key, type, title,
 * default }] in file order. A declaration with a bad key or an unknown type
 * is left out (the check names it as a problem).
 */
export function declaredControls(model) {
  const out = [];
  const controls = isMap(model?.controls) ? model.controls : {};
  for (const [key, spec] of Object.entries(controls)) {
    if (!KEY_RE.test(key) || !isMap(spec) || !CONTROL_TYPES.includes(spec.type)) continue;
    const title = typeof spec.title === 'string' && spec.title.trim() ? spec.title.trim() : key;
    out.push({ key, type: spec.type, title, default: 'off' }); // every switch starts off: the owner turns it on, a file cannot
  }
  return out;
}

/** One declared control of a model, or null. */
export function declaredControl(model, key) {
  return declaredControls(model).find((control) => control.key === key) || null;
}

/** A switch value as given (on, off, true, false), as stored: 'on', 'off', or null when it is none. */
export function switchValue(value) {
  if (value === true) return 'on';
  if (value === false) return 'off';
  const word = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SWITCH_VALUES.includes(word) ? word : null;
}

/** What a step's input reads from a switch: true for on. */
export const switchInput = (value) => value === 'on';

/** The wait text of a step held by a wait_control segment. */
export function controlWaitText(control, value) {
  return `waiting: ${control?.title || control?.key || 'control'} is ${value}`;
}

/** The value type a step's input reads from a control of this type (for the wiring check). */
export function controlPortType(type) {
  return type === 'switch' ? 'boolean' : null;
}

'use strict';

// Tool pinning: the owner accepts a server's tool set as it is, and a tool
// that is new, or whose title, description, input schema or hints changed
// since, stays hidden from every session until the owner accepts again. So
// a server cannot add a tool or rewrite a description into an instruction
// after the owner looked at it.
//
// A tool's fingerprint is taken from what the gateway passes on (after
// sanitizeTools): { name, title?, description?, params, hints?, fullSchema,
// descriptionHash, schemaHash }. The texts are kept so Settings can show
// what the owner accepts and what changed: the title, the description, each
// input parameter's name, type, title and description (params), the hints
// (annotations), and fullSchema, the whole input schema and hints exactly as
// schemaHash covers them. The digest covers the two hashes only.

import crypto from 'node:crypto';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** JSON with every object's keys sorted, so equal schemas hash the same. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isMap(value)) {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

// How deep an input schema may nest. The fence hides a deeper tool ("schema
// too deep"), no fingerprint is taken of one, and Settings shows every level
// up to this depth in full (mcp-servers-settings.js mirrors the number), so
// the text the owner accepts is the text the hash covers.
export const MCP_SCHEMA_DEPTH = 32;

/**
 * How many levels `value` nests: a string, number, boolean or null is 0, an
 * object or array is one more than its deepest member (properties, items,
 * anyOf, $defs and every other key alike). Counting stops past `stopAt`.
 */
export function jsonDepth(value, stopAt = MCP_SCHEMA_DEPTH + 1) {
  const walk = (node, level) => {
    if (node === null || typeof node !== 'object') return 0;
    if (level >= stopAt) return 1;
    let deepest = 0;
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      deepest = Math.max(deepest, walk(child, level + 1));
      if (level + 1 + deepest > stopAt) break;
    }
    return 1 + deepest;
  };
  return walk(value, 0);
}

/** Whether an input schema nests deeper than MCP_SCHEMA_DEPTH. */
export function schemaTooDeep(inputSchema) {
  return jsonDepth(inputSchema) > MCP_SCHEMA_DEPTH;
}

const PARAM_DEPTH = 8;
const textOf = (value) => (typeof value === 'string' && value ? value : null);

/**
 * The parameters of an input schema as the owner reads them: each property
 * by its path (a.b, list[]), with its type, title and description, nested
 * objects and array items included, sorted by path.
 */
export function schemaParams(schema) {
  const out = [];
  const walk = (node, prefix, depth) => {
    if (!isMap(node) || depth > PARAM_DEPTH) return;
    if (isMap(node.properties)) {
      const required = new Set(Array.isArray(node.required) ? node.required : []);
      for (const key of Object.keys(node.properties)) {
        const prop = node.properties[key];
        const name = prefix ? `${prefix}.${key}` : key;
        const type = Array.isArray(prop?.type) ? prop.type.join('|') : textOf(prop?.type);
        out.push({
          name,
          ...(type ? { type } : {}),
          ...(required.has(key) ? { required: true } : {}),
          ...(textOf(prop?.title) ? { title: prop.title } : {}),
          ...(textOf(prop?.description) ? { description: prop.description } : {}),
        });
        walk(prop, name, depth + 1);
      }
    }
    if (isMap(node.items)) {
      const name = `${prefix}[]`;
      if (textOf(node.items.description) || textOf(node.items.title)) {
        out.push({ name, ...(textOf(node.items.title) ? { title: node.items.title } : {}), ...(textOf(node.items.description) ? { description: node.items.description } : {}) });
      }
      walk(node.items, name, depth + 1);
    }
  };
  walk(schema, '', 0);
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The fingerprint of one sanitized tool. */
export function toolFingerprint(tool) {
  const title = typeof tool?.title === 'string' && tool.title ? tool.title : null;
  const description = typeof tool?.description === 'string' && tool.description ? tool.description : null;
  // Exactly what schemaHash covers, kept whole so Settings shows all of it
  // (defaults, enums, anyOf, $defs and the rest): nothing hashed stays unseen.
  const fullSchema = { inputSchema: tool?.inputSchema ?? null, annotations: tool?.annotations ?? null };
  return {
    name: String(tool?.name || ''),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    params: schemaParams(tool?.inputSchema),
    ...(isMap(tool?.annotations) ? { hints: tool.annotations } : {}),
    fullSchema,
    descriptionHash: sha256(canonicalJson([title, description])),
    schemaHash: sha256(canonicalJson(fullSchema)),
  };
}

/**
 * The fingerprints of a tool list, sorted by name. A tool whose schema nests
 * deeper than MCP_SCHEMA_DEPTH gets none: Settings could not show all of it,
 * so it is never part of a set the owner accepts.
 */
export function toolFingerprints(tools) {
  return (Array.isArray(tools) ? tools : []).filter((tool) => !schemaTooDeep(tool?.inputSchema)).map(toolFingerprint).filter((entry) => entry.name).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** A stored list as fingerprints, or null when it is not one (none stored, or the MS2 form). */
export function storedFingerprints(stored) {
  if (!Array.isArray(stored)) return null;
  const entries = stored.filter((entry) => isMap(entry) && typeof entry.name === 'string' && typeof entry.descriptionHash === 'string' && typeof entry.schemaHash === 'string');
  return entries.length === stored.length ? entries : null;
}

/** The digest of a fingerprint set: what the owner looked at, sent back with the accept. */
export function toolsDigest(fingerprints) {
  const set = (fingerprints || []).map(({ name, descriptionHash, schemaHash }) => [name, descriptionHash, schemaHash]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256(canonicalJson(set));
}

const sameTool = (a, b) => a.descriptionHash === b.descriptionHash && a.schemaHash === b.schemaHash;

/**
 * The names of `tools` the accepted set lets through: listed under that
 * name with the same description and schema. `accepted` null (nothing
 * accepted yet): none.
 */
export function acceptedToolNames(tools, accepted) {
  const pinned = storedFingerprints(accepted);
  if (!pinned) return new Set();
  const byName = new Map(pinned.map((entry) => [entry.name, entry]));
  const names = new Set();
  for (const fingerprint of toolFingerprints(tools)) {
    const known = byName.get(fingerprint.name);
    if (known && sameTool(known, fingerprint)) names.add(fingerprint.name);
  }
  return names;
}

/**
 * The parameters of a changed schema, before and now: { added (the new
 * entries), changed [{ name, before, now }], removed (names), unknownBefore }.
 * unknownBefore: the accepted entry kept no parameter text (accepted before
 * OAR stored it), so every parameter now is listed as added.
 */
export function diffParams(before, now) {
  const current = Array.isArray(now) ? now : [];
  if (!Array.isArray(before)) return { added: current, changed: [], removed: [], unknownBefore: true };
  const old = new Map(before.map((entry) => [entry.name, entry]));
  const added = [];
  const changed = [];
  for (const entry of current) {
    const was = old.get(entry.name);
    if (!was) added.push(entry);
    else if (canonicalJson(was) !== canonicalJson(entry)) changed.push({ name: entry.name, before: was, now: entry });
  }
  const names = new Set(current.map((entry) => entry.name));
  return { added, changed, removed: before.filter((entry) => !names.has(entry.name)).map((entry) => entry.name), unknownBefore: false };
}

/**
 * What changed between the accepted set and the tools seen last:
 * { state, added, changed, removed, digest }. state is `none_seen` (never
 * listed), `not_accepted` (listed, never accepted), `changed` or `accepted`.
 * A changed entry says which part changed and the texts before and now.
 */
export function compareTools(seen, accepted) {
  const now = storedFingerprints(seen);
  if (!now) return { state: 'none_seen', added: [], changed: [], removed: [], digest: null };
  const digest = toolsDigest(now);
  const pinned = storedFingerprints(accepted);
  if (!pinned) return { state: 'not_accepted', added: now.map((entry) => entry.name), changed: [], removed: [], digest };
  const before = new Map(pinned.map((entry) => [entry.name, entry]));
  const added = [];
  const changed = [];
  for (const entry of now) {
    const old = before.get(entry.name);
    if (!old) { added.push(entry.name); continue; }
    if (sameTool(old, entry)) continue;
    const schema = old.schemaHash !== entry.schemaHash;
    changed.push({
      name: entry.name,
      description: old.descriptionHash !== entry.descriptionHash,
      schema,
      before: { title: old.title ?? null, description: old.description ?? null },
      now: { title: entry.title ?? null, description: entry.description ?? null },
      ...(schema ? {
        params: diffParams(old.params, entry.params),
        hints: { before: old.hints ?? null, now: entry.hints ?? null },
        // null before: accepted before OAR kept the whole schema.
        fullSchema: { before: old.fullSchema ?? null, now: entry.fullSchema ?? null },
      } : {}),
    });
  }
  const names = new Set(now.map((entry) => entry.name));
  const removed = pinned.filter((entry) => !names.has(entry.name)).map((entry) => entry.name);
  const state = added.length || changed.length || removed.length ? 'changed' : 'accepted';
  return { state, added, changed, removed, digest };
}

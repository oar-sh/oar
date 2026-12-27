// How a vendor's reasoning state rides in Claude Code's transcript: in the
// `signature` of a thinking block, which the CLI keeps and sends back byte
// for byte (scripts/model-bridge-cli-proof.mjs). OpenAI's encrypted
// reasoning item and Gemini's thoughtSignature both go there.
//
// - Envelope: `oarb1.<adapter id>.<payload>`. An adapter only ever gets the
//   payload of its own envelopes back (unwrapSignature): a signature of
//   another adapter's, or one of Anthropic's (a transcript from before), is
//   not its to replay.
// - Sidecar: every signature that comes with a tool call is also kept by the
//   tool call's id, in an owner-only JSON-lines file in the worker's state
//   folder. A replayed assistant message that lost its thinking block (the
//   CLI drops empty ones, a compaction rewrites them) gets it back before the
//   adapter sees the request (restoreSignatures), so a Gemini function call
//   is never sent without the thoughtSignature it was made with.

import fs from 'node:fs';
import path from 'node:path';

const PREFIX = 'oarb1';
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
// The sidecar keeps this many entries; older ones are dropped when it is
// rewritten. A session's live tool calls are far fewer.
const SIDECAR_MAX_ENTRIES = 5000;

/** The signature a thinking block carries for `payload` of adapter `adapterId`. */
export function wrapSignature(adapterId, payload) {
  const id = String(adapterId || '');
  if (!ID_PATTERN.test(id)) throw new Error(`model-bridge: bad adapter id for a signature: ${id}`);
  return `${PREFIX}.${id}.${String(payload ?? '')}`;
}

/** The payload of a signature of `adapterId`'s, byte-exact, or null for any other. */
export function unwrapSignature(adapterId, signature) {
  const value = typeof signature === 'string' ? signature : '';
  const head = `${PREFIX}.${adapterId}.`;
  return value.startsWith(head) ? value.slice(head.length) : null;
}

/**
 * The sidecar map of one worker: tool_use id → signature. `file` null keeps
 * it in memory only (tests).
 */
export function createSignatureSidecar({ file = null, maxEntries = SIDECAR_MAX_ENTRIES } = {}) {
  const map = new Map();
  if (file) {
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const entry = JSON.parse(line);
          if (typeof entry?.id === 'string' && typeof entry?.signature === 'string') map.set(entry.id, entry.signature);
        } catch {}
      }
    } catch {}
  }
  let appended = 0;
  function rewrite() {
    while (map.size > maxEntries) map.delete(map.keys().next().value);
    if (!file) return;
    const text = [...map].map(([id, signature]) => JSON.stringify({ id, signature })).join('\n');
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, text ? `${text}\n` : '', { mode: 0o600 });
    fs.renameSync(temp, file);
  }
  return {
    get: (toolUseId) => map.get(String(toolUseId)) ?? null,
    put(toolUseId, signature) {
      const id = String(toolUseId || '');
      if (!id || typeof signature !== 'string' || !signature) return;
      if (map.get(id) === signature) return;
      map.delete(id);
      map.set(id, signature);
      if (map.size > maxEntries) return rewrite();
      if (!file) return;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, `${JSON.stringify({ id, signature })}\n`, { mode: 0o600 });
      appended += 1;
      if (appended > maxEntries) { appended = 0; rewrite(); }
    },
    size: () => map.size,
  };
}

/**
 * The request's messages with every assistant tool call's signature in
 * place: an assistant message that has tool_use blocks with a sidecar entry
 * but no thinking block carrying that signature gets an empty thinking block
 * with it, in front of the first such tool_use. Messages are copied where
 * changed; the request itself is not touched. Returns how many were restored.
 */
export function restoreSignatures(messages, sidecar) {
  if (!Array.isArray(messages) || !sidecar) return { messages, restored: 0 };
  let restored = 0;
  const next = messages.map((message) => {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) return message;
    const carried = new Set(message.content.filter((block) => block?.type === 'thinking' && typeof block.signature === 'string').map((block) => block.signature));
    const content = [];
    let changed = false;
    for (const block of message.content) {
      if (block?.type === 'tool_use') {
        const signature = sidecar.get(block.id);
        if (signature && !carried.has(signature)) {
          content.push({ type: 'thinking', thinking: '', signature });
          carried.add(signature);
          restored += 1;
          changed = true;
        }
      }
      content.push(block);
    }
    return changed ? { ...message, content } : message;
  });
  return { messages: next, restored };
}

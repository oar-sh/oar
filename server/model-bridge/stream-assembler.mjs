// Turns an adapter's events into one Anthropic message: as the SSE events of
// a streamed answer (message_start, content_block_*, message_delta,
// message_stop), or as the JSON body of a plain one.
//
// Blocks open and close as the event type changes. A `signature` event ends
// the thinking block that is open (or carries an empty one of its own), with
// the payload wrapped as this adapter's (signature-carriage.mjs). A tool call
// that follows a signature in the same message has it put in the sidecar.

import crypto from 'node:crypto';

import { wrapSignature } from './signature-carriage.mjs';

const STOP_REASONS = new Set(['end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'refusal', 'pause_turn']);

function messageId() {
  return `msg_bridge_${crypto.randomBytes(12).toString('hex')}`;
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

/**
 * @param {object} options
 * @param {string} options.adapterId
 * @param {string} options.model the id the CLI asked for, as it asked
 * @param {(event: string, data: object) => void} [options.emit] SSE out; none for a plain answer
 * @param {{put(id: string, signature: string): void}|null} [options.sidecar]
 */
export function createStreamAssembler({ adapterId, model, emit = null, sidecar = null }) {
  const content = [];
  let open = null; // { index, type, block, json }
  let started = false;
  let stopReason = null;
  let lastSignature = '';
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  // Counts of the vendor's that Anthropic's usage has no field for
  // (reasoning tokens): kept for the booking, never sent to the CLI.
  const vendorUsage = {};
  const id = messageId();

  function send(event, data) {
    if (emit) emit(event, data);
  }

  function start() {
    if (started) return;
    started = true;
    send('message_start', {
      type: 'message_start',
      message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    });
  }

  function close() {
    if (!open) return;
    if (open.type === 'tool_use') {
      const text = open.json;
      try { open.block.input = text ? JSON.parse(text) : {}; } catch { open.block.input = {}; }
      if (lastSignature && sidecar) sidecar.put(open.block.id, lastSignature);
    }
    send('content_block_stop', { type: 'content_block_stop', index: open.index });
    open = null;
  }

  function openBlock(type, block, startBlock = block) {
    close();
    start();
    const index = content.length;
    content.push(block);
    open = { index, type, block, json: '' };
    send('content_block_start', { type: 'content_block_start', index, content_block: startBlock });
    return open;
  }

  function delta(payload) {
    send('content_block_delta', { type: 'content_block_delta', index: open.index, delta: payload });
  }

  function push(event) {
    switch (event?.type) {
      case 'text': {
        const text = String(event.text ?? '');
        if (!text) return;
        if (open?.type !== 'text') openBlock('text', { type: 'text', text: '' });
        open.block.text += text;
        delta({ type: 'text_delta', text });
        return;
      }
      case 'thinking': {
        const thinking = String(event.thinking ?? '');
        if (open?.type !== 'thinking') openBlock('thinking', { type: 'thinking', thinking: '', signature: '' });
        if (!thinking) return;
        open.block.thinking += thinking;
        delta({ type: 'thinking_delta', thinking });
        return;
      }
      case 'signature': {
        const signature = wrapSignature(adapterId, event.signature);
        if (open?.type !== 'thinking') openBlock('thinking', { type: 'thinking', thinking: '', signature: '' });
        open.block.signature = signature;
        delta({ type: 'signature_delta', signature });
        lastSignature = signature;
        close();
        return;
      }
      case 'tool_use_start': {
        const block = { type: 'tool_use', id: String(event.id), name: String(event.name), input: {} };
        openBlock('tool_use', block, { type: 'tool_use', id: block.id, name: block.name, input: {} });
        return;
      }
      case 'tool_input_delta': {
        if (open?.type !== 'tool_use') return;
        const partial = String(event.partialJson ?? '');
        if (!partial) return;
        open.json += partial;
        delta({ type: 'input_json_delta', partial_json: partial });
        return;
      }
      case 'tool_use': {
        const block = { type: 'tool_use', id: String(event.id), name: String(event.name), input: {} };
        openBlock('tool_use', block, { type: 'tool_use', id: block.id, name: block.name, input: {} });
        const json = JSON.stringify(event.input ?? {});
        open.json = json;
        delta({ type: 'input_json_delta', partial_json: json });
        close();
        return;
      }
      case 'server_tool_use': {
        // A server tool the vendor ran itself (hosted web search).
        const block = { type: 'server_tool_use', id: String(event.id), name: String(event.name), input: event.input ?? {} };
        openBlock('server_tool_use', block, { type: 'server_tool_use', id: block.id, name: block.name, input: {} });
        delta({ type: 'input_json_delta', partial_json: JSON.stringify(block.input) });
        close();
        return;
      }
      case 'web_search_result': {
        const block = { type: 'web_search_tool_result', tool_use_id: String(event.toolUseId), content: Array.isArray(event.content) ? event.content : [] };
        openBlock('web_search_tool_result', block);
        close();
        return;
      }
      case 'usage': {
        for (const key of Object.keys(usage)) if (event[key] != null) usage[key] = count(event[key]);
        for (const [key, value] of Object.entries(event)) {
          if (key === 'type' || Object.hasOwn(usage, key)) continue;
          if (Number.isFinite(Number(value))) vendorUsage[key] = count(value);
        }
        return;
      }
      case 'stop': {
        stopReason = STOP_REASONS.has(event.reason) ? event.reason : 'end_turn';
        return;
      }
      default:
    }
  }

  function finish() {
    close();
    start();
    if (!stopReason) stopReason = content.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn';
    send('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { ...usage } });
    send('message_stop', { type: 'message_stop' });
    return { id, type: 'message', role: 'assistant', model, content, stop_reason: stopReason, stop_sequence: null, usage: { ...usage } };
  }

  return {
    push,
    finish,
    get started() { return started; },
    usage: () => ({ ...usage }),
    vendorUsage: () => ({ ...vendorUsage }),
  };
}

/** The SSE frame of one event. */
export function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

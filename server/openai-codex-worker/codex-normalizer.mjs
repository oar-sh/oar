/**
 * Codex app-server notifications of one OAR turn → the relay's channels.
 *
 * One instance per OAR turn (its steers stream into the same one).
 * `normalize(method, params)` returns `{ channel, payload }` actions:
 *   stream   {text, done}      agent message deltas, all messages of the turn
 *                              joined by a blank line
 *   thought  {reasoningId, text, done}  reasoning summary and raw deltas, one
 *                              block per reasoning item
 *   activity {text}            commands, file changes, MCP calls, web
 *                              searches, plan updates, compaction
 *   context  {used, size}      thread/tokenUsage/updated: the last call's
 *                              input + output against the model's window
 * The caller hands only notifications of this turn's own thread; anything not
 * listed is dropped (one dbg line per method per `seenUnknown` set).
 */
import { capThought } from '../../shared/thought-cap.mjs';
import { shouldEmitStreamUpdate } from '../../shared/stream-emit-gating.mjs';
import { formatToolActivityText } from '../grok-worker/sdk-message-normalizer.mjs';

const MAX_PLAN_LINE = 200;
const SHELL_WRAPPER = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\s+-l?c\s+([\s\S]+)$/;

// Notifications that carry nothing for the transcript.
const QUIET = new Set([
  'thread/started', 'thread/status/changed', 'thread/readState/changed', 'turn/started', 'turn/completed',
  'turn/diff/updated', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta', 'item/fileChange/patchUpdated',
  'item/commandExecution/terminalInteraction', 'item/reasoning/summaryPartAdded', 'item/plan/delta',
  'serverRequest/resolved', 'account/rateLimits/updated', 'mcpServer/startupStatus/updated', 'remoteControl/status/changed',
  'thread/name/updated', 'thread/settings/updated', 'item/mcpToolCall/progress', 'error', 'warning', 'configWarning',
  'deprecationNotice', 'thread/compacted', 'model/rerouted', 'thread/goal/updated', 'thread/goal/cleared', 'skills/changed',
  'process/outputDelta', 'process/exited', 'hook/started', 'hook/completed', 'thread/queue/changed',
]);

function truncate(text, max) {
  const value = String(text || '').trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/** The command line of a commandExecution item, without Codex's `bash -lc` wrapper. */
export function codexCommandText(item = {}) {
  const actions = Array.isArray(item?.commandActions) ? item.commandActions : [];
  if (actions.length === 1 && String(actions[0]?.command || '').trim()) return String(actions[0].command).trim();
  const raw = String(Array.isArray(item?.command) ? item.command.join(' ') : item?.command || '').trim();
  const wrapped = SHELL_WRAPPER.exec(raw);
  if (!wrapped) return raw;
  const inner = wrapped[1].trim();
  return /^'[\s\S]*'$/.test(inner) ? inner.slice(1, -1) : inner;
}

/** `{ used, size }` of thread/tokenUsage/updated, or null. */
export function codexContextFill(params = {}) {
  const usage = params?.tokenUsage;
  const last = usage?.last;
  if (!last) return null;
  const input = count(last.inputTokens);
  if (input === null) return null;
  const used = input + (count(last.outputTokens) || 0);
  const size = count(usage.modelContextWindow);
  return { used, size: size && size > 0 ? size : null };
}

function fileChangeText(item) {
  const changes = Array.isArray(item?.changes) ? item.changes : [];
  const paths = changes.map((change) => String(change?.path || '').trim()).filter(Boolean);
  const kinds = new Set(changes.map((change) => String(change?.kind?.type || change?.kind || '').toLowerCase()));
  const name = kinds.size === 1 && kinds.has('add') ? 'Write' : 'Edit';
  if (!paths.length) return `Tool (${name})`;
  const shown = paths.slice(0, 3).join(', ');
  return truncate(`Tool (${name}): ${shown}${paths.length > 3 ? ` (+${paths.length - 3} more)` : ''}`, 300);
}

function statusSuffix(status) {
  const value = String(status || '').toLowerCase();
  if (value === 'declined') return ' (declined)';
  if (value === 'failed') return ' (failed)';
  return '';
}

export function createCodexNormalizer({ seenUnknown = new Set(), dbg = () => {} } = {}) {
  // The turn's agent messages in order: id → text.
  const messages = new Map();
  let lastEmitted = '';
  const thoughts = new Map();
  let thoughtIndex = 0;
  const startedTools = new Set();

  function streamText() {
    return [...messages.values()].map((text) => text.trim()).filter(Boolean).join('\n\n');
  }

  function emitStream(actions, { force = false } = {}) {
    const text = streamText();
    if (!text) return;
    if (force || !text.startsWith(lastEmitted) || shouldEmitStreamUpdate(text, lastEmitted)) {
      if (text === lastEmitted) return;
      lastEmitted = text;
      actions.push({ channel: 'stream', payload: { text, done: false } });
    }
  }

  function thoughtOf(itemId) {
    const key = String(itemId || 'reasoning');
    let entry = thoughts.get(key);
    if (!entry) {
      entry = { id: `codex-thought-${thoughtIndex}`, text: '', lastEmitted: '', done: false };
      thoughtIndex += 1;
      thoughts.set(key, entry);
    }
    return entry;
  }

  function onThoughtDelta(params, actions) {
    const entry = thoughtOf(params.itemId);
    if (entry.done) return;
    const delta = String(params.delta || '');
    if (!delta) return;
    // A new summary part starts a new paragraph.
    const joiner = entry.text && Number.isFinite(Number(params.summaryIndex)) && entry.summaryIndex !== undefined && entry.summaryIndex !== Number(params.summaryIndex) ? '\n\n' : '';
    if (Number.isFinite(Number(params.summaryIndex))) entry.summaryIndex = Number(params.summaryIndex);
    entry.text = capThought(entry.text + joiner + delta);
    if (!shouldEmitStreamUpdate(entry.text, entry.lastEmitted)) return;
    entry.lastEmitted = entry.text;
    actions.push({ channel: 'thought', payload: { reasoningId: entry.id, text: entry.text, done: false } });
  }

  function closeThought(itemId, item, actions) {
    const entry = thoughtOf(itemId);
    if (entry.done) return;
    entry.done = true;
    if (!entry.text.trim() && item) {
      const parts = [...(Array.isArray(item.summary) ? item.summary : []), ...(entry.text ? [] : (Array.isArray(item.content) ? item.content : []))];
      entry.text = capThought(parts.map((part) => (typeof part === 'string' ? part : String(part?.text || ''))).filter(Boolean).join('\n\n'));
    }
    if (entry.text.trim()) actions.push({ channel: 'thought', payload: { reasoningId: entry.id, text: entry.text, done: true } });
  }

  function toolLine(item, phase) {
    const type = String(item?.type || '');
    switch (type) {
      case 'commandExecution': {
        const text = formatToolActivityText('Bash', { command: codexCommandText(item) });
        return phase === 'started' ? text : `${text}${statusSuffix(item.status)}`;
      }
      case 'fileChange':
        return phase === 'started' ? fileChangeText(item) : `${fileChangeText(item)}${statusSuffix(item.status)}`;
      case 'mcpToolCall': {
        const text = formatToolActivityText(`${item.server}__${item.tool}`, item.arguments || {}, '');
        return phase === 'started' ? text : `${text}${statusSuffix(item.status)}`;
      }
      case 'webSearch': {
        const query = String(item.query || item.action?.query || '').trim();
        return query ? truncate(`Tool (web_search): ${query}`, 300) : 'Tool (web_search)';
      }
      case 'imageView':
        return truncate(`Tool (view_image): ${String(item.path || '')}`, 300);
      case 'contextCompaction':
        return phase === 'completed' ? 'Context compacted' : '';
      case 'plan': {
        const text = String(item.text || '').trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(' · ');
        return phase === 'completed' && text ? truncate(`Plan: ${text}`, MAX_PLAN_LINE) : '';
      }
      default:
        return '';
    }
  }

  function onItem(params, phase, actions) {
    const item = params?.item;
    if (!item || typeof item !== 'object') return;
    const type = String(item.type || '');
    const id = String(item.id || '');
    if (type === 'agentMessage') {
      if (phase === 'started') {
        if (!messages.has(id)) messages.set(id, String(item.text || ''));
      } else {
        // The completed text is the message's whole text.
        messages.set(id, String(item.text ?? messages.get(id) ?? ''));
        emitStream(actions, { force: true });
      }
      return;
    }
    if (type === 'reasoning') {
      if (phase === 'completed') closeThought(id, item, actions);
      return;
    }
    if (type === 'userMessage' || type === 'hookPrompt') return;
    // The started line names the call; the completed one only adds a failure.
    if (phase === 'started') startedTools.add(id);
    const line = toolLine(item, phase);
    if (!line) return;
    if (phase === 'completed' && startedTools.has(id) && !statusSuffix(item.status) && type !== 'contextCompaction' && type !== 'plan') return;
    actions.push({ channel: 'activity', payload: { text: line, toolCall: phase === 'started' } });
  }

  function normalize(method, params = {}) {
    const actions = [];
    switch (method) {
      case 'item/agentMessage/delta': {
        const id = String(params.itemId || '');
        messages.set(id, `${messages.get(id) || ''}${String(params.delta || '')}`);
        emitStream(actions);
        return actions;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        onThoughtDelta(params, actions);
        return actions;
      case 'item/started':
        onItem(params, 'started', actions);
        return actions;
      case 'item/completed':
        onItem(params, 'completed', actions);
        return actions;
      case 'turn/plan/updated': {
        const steps = Array.isArray(params.plan) ? params.plan : [];
        const lines = steps.map((step) => String(step?.step || '').trim()).filter(Boolean);
        if (lines.length) actions.push({ channel: 'activity', payload: { text: truncate(`Plan: ${lines.join(' · ')}`, MAX_PLAN_LINE) } });
        return actions;
      }
      case 'thread/tokenUsage/updated': {
        const fill = codexContextFill(params);
        if (fill) actions.push({ channel: 'context', payload: fill });
        return actions;
      }
      default:
        if (!QUIET.has(method) && !seenUnknown.has(method)) {
          seenUnknown.add(method);
          dbg('codex notification dropped', method || '(none)');
        }
        return actions;
    }
  }

  /** The closing actions: open thoughts, then the final stream text. */
  function finish() {
    const actions = [];
    for (const [key, entry] of thoughts) if (!entry.done) closeThought(key, null, actions);
    const text = streamText();
    if (text) actions.push({ channel: 'stream', payload: { text, done: true } });
    return actions;
  }

  return { normalize, finish, text: () => streamText() };
}

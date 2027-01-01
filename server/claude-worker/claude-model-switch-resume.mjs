import nodeFs from 'node:fs';
import nodePath from 'node:path';
import os from 'node:os';
import { claudeProjectDirSlug, resolveClaudeProjectsRoots } from '../services/claude-session-root-service.mjs';
import { attemptFields } from './claude-turn-publisher.mjs';
import { classifyClaudeResultFailure } from './claude-turn-failure.mjs';

// A Claude session whose model was switched while no CLI ran for it.
//
// A live CLI changes model in-process (setModel, adaptProcess). With none
// running, the next turn spawns `--resume <id> --model <new>`: the CLI loads a
// transcript another model wrote (its thinking blocks are signed by that
// model) and sends it to the new one. Where that cannot go on, every turn
// fails at once (`error_during_execution`, before any output), and does again
// on every retry: the transcript is the same each time.
//
// The relay leaves the transcript as it is (it is the CLI's file, and a
// rewrite of its blocks could break a session that would have worked) and
// tries the resume first. When the first turn of such a resume fails before
// any output, the message goes back to the queue once and runs again in a
// fresh CLI on the new model, with the recent conversation carried over as
// text in front of the message. The old transcript stays where it is.

const TAIL_BYTES = 2 * 1024 * 1024;
const CARRY_OVER_MAX_CHARS = 24_000;
const CARRY_OVER_ENTRY_MAX_CHARS = 4_000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// The codes a transcript the model cannot go on with ends a turn with; an
// account, limit or sign-in failure is no reason to start over.
const FRESH_START_CODES = new Set(['error_during_execution', 'api-error', 'invalid_request', 'turn-error']);
// The CLI's own lines in a transcript, not the conversation.
const CLI_LINE_PATTERN = /^\s*<(command-|local-command-|system-reminder)/;

/**
 * The model id two names share: lower case, without a `[1m]`-style tier and
 * without a date stamp or `-latest` (a transcript records the API's dated id,
 * claude-demo-4-5-20250101, where the session asks for claude-demo-4-5).
 */
export function claudeModelBase(model) {
  return String(model || '').trim().toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/-(\d{8}|latest)$/, '');
}

/** The transcript file of `nativeSessionId` for `cwd`, as the CLI resolves it. */
export function claudeTranscriptPath({ nativeSessionId, cwd, fs = nodeFs, path = nodePath, env = process.env, homedir = os.homedir }) {
  const id = String(nativeSessionId || '').trim();
  if (!SESSION_ID_PATTERN.test(id) || !String(cwd || '').trim()) return '';
  const [root] = resolveClaudeProjectsRoots({ env, homedir, path });
  if (!root) return '';
  let resolved = String(cwd);
  try { resolved = fs.realpathSync(resolved); } catch {}
  return path.join(root, claudeProjectDirSlug(resolved), `${id}.jsonl`);
}

/** The last lines of a transcript (up to TAIL_BYTES), parsed; [] when unreadable. */
export function readTranscriptTail(file, { fs = nodeFs, maxBytes = TAIL_BYTES } = {}) {
  if (!file) return [];
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    // A cut first line is half an entry.
    if (length < size) lines.shift();
    const entries = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch {}
    }
    return entries;
  } catch {
    return [];
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
  }
}

/** The model of the transcript's last main-thread assistant message, or ''. */
export function transcriptModel(entries) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== 'assistant' || entry.isSidechain) continue;
    const model = String(entry.message?.model || '').trim();
    if (model && model !== '<synthetic>') return model;
  }
  return '';
}

function entryText(entry) {
  const content = entry?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  // Text only: thinking, tool calls and tool results stay behind.
  return content.filter((block) => block?.type === 'text').map((block) => String(block.text || '')).join('\n');
}

/**
 * The recent conversation of a transcript as plain text, newest last, at most
 * CARRY_OVER_MAX_CHARS; '' when there is none.
 */
export function carryOverText(entries, { maxChars = CARRY_OVER_MAX_CHARS } = {}) {
  const parts = [];
  let used = 0;
  for (let index = entries.length - 1; index >= 0 && used < maxChars; index -= 1) {
    const entry = entries[index];
    if ((entry?.type !== 'user' && entry?.type !== 'assistant') || entry.isSidechain || entry.isMeta) continue;
    // The CLI's own stand-in replies are no part of the conversation.
    if (entry.message?.model === '<synthetic>') continue;
    let text = entryText(entry).trim();
    if (!text || CLI_LINE_PATTERN.test(text)) continue;
    if (text.length > CARRY_OVER_ENTRY_MAX_CHARS) text = `${text.slice(0, CARRY_OVER_ENTRY_MAX_CHARS)} […]`;
    const part = `${entry.type === 'user' ? 'User' : 'Assistant'}: ${text}`;
    if (used + part.length > maxChars && parts.length) break;
    parts.unshift(part);
    used += part.length;
  }
  return parts.join('\n\n');
}

export function carryOverPreamble({ from, to, text }) {
  return [
    `[Relay note: this conversation ran on ${from} until now. Claude Code could not continue its transcript on ${to}, so this is a fresh session on ${to}. `
      + 'The recent conversation follows as text (tool calls and their results are not included); my new message comes after it.]',
    '',
    text,
    '',
    '[End of the earlier conversation. My new message:]',
  ].join('\n');
}

/**
 * The runner's part of it. `spawnResume` is asked at every spawn, `withCarryOver`
 * for the content of every push, `rearm` before the respawn of a push that
 * raced, `takeFreshStart` at the end of every turn that failed.
 */
export function createModelSwitchResume({
  api,
  postActivity = async () => {},
  requeueFields = () => ({}),
  cwd = '',
  enabled = true,
  readTranscript = (nativeSessionId) => readTranscriptTail(claudeTranscriptPath({ nativeSessionId, cwd })),
  dbg = () => {},
} = {}) {
  // The resume that failed on another model: { nativeSessionId, from, to }.
  let freshStart = null;

  /**
   * The id the spawn resumes ('' for a fresh CLI). Marks `processRef` with
   * `crossModelResume` ({ from, to }) when the transcript was written by
   * another model, or with `carryOver` (the text the first push leads with)
   * when it starts fresh in place of such a resume.
   */
  function spawnResume(processRef, resume, { model, message } = {}) {
    processRef.crossModelResume = null;
    processRef.carryOver = '';
    processRef.freshStartTaken = null;
    const to = claudeModelBase(model);
    if (!enabled || !resume || !to.startsWith('claude-')) return resume;
    const pending = freshStart;
    freshStart = null;
    const entries = readTranscript(resume);
    const from = transcriptModel(entries);
    if (!from || claudeModelBase(from) === to) return resume;
    if (pending?.nativeSessionId !== resume || pending.to !== to) {
      processRef.crossModelResume = { from, to };
      return resume;
    }
    // Kept with the process until its CLI has really started (rearm).
    processRef.freshStartTaken = pending;
    // The respawn of a push that raced (rearm): the content it pushes already
    // leads with the carry-over, and the line below was posted for it.
    if (pending.carriedOver) return '';
    const text = carryOverText(entries);
    processRef.carryOver = text ? carryOverPreamble({ from, to, text }) : '';
    dbg(`model switch ${from} -> ${to}: fresh CLI in place of resuming ${resume}`);
    if (message?.id) {
      void postActivity(message, `Started a fresh Claude session on ${to}: the transcript written by ${from} could not be continued on it. `
        + 'The recent conversation is carried over as text; the earlier transcript stays on disk.');
    }
    return '';
  }

  /** The pushed content, led by the carry-over the first push of a fresh CLI owes. */
  function withCarryOver(processRef, content) {
    const carryOver = processRef?.carryOver;
    if (!carryOver) return content;
    processRef.carryOver = '';
    if (typeof content === 'string') return `${carryOver}\n\n${content}`;
    return [{ type: 'text', text: carryOver }, ...(Array.isArray(content) ? content : [])];
  }

  /**
   * The push into `racedRef` raced its teardown and the caller respawns for
   * the same content. A fresh start that process took is not spent while its
   * CLI never started a session (no init, so no session id of its own): the
   * respawn takes it again, or it would resume the old transcript with the
   * carry-over in front.
   */
  function rearm(racedRef) {
    const taken = racedRef?.freshStartTaken;
    if (!taken || String(racedRef.nativeSessionId || '').trim()) return;
    freshStart = { ...taken, carriedOver: true };
  }

  /**
   * A turn of `processRef` ended with an error result. True when it was the
   * first turn of a resume on another model and failed before any output: the
   * message is back in the queue for a fresh CLI, and the caller ends this
   * process instead of publishing the failure. Any later turn is the
   * process's own: the mark is spent by the first.
   */
  async function takeFreshStart(processRef, ctx, { steered = false } = {}) {
    const cross = processRef?.crossModelResume;
    if (!cross) return false;
    processRef.crossModelResume = null;
    const result = ctx?.state?.result;
    // A steer pushed into the turn is consumed with it: no second run of that.
    if (steered || ctx?.kind !== 'delivered' || !ctx.message?.id || !result?.isError || result.usageLimit) return false;
    // A tool call means the resume worked and the turn may have changed
    // something: the relay never runs such a row again.
    const requeue = requeueFields(ctx.message) || {};
    if (requeue.toolStarted || String(ctx.state.lastStreamedText || '').trim()) return false;
    if (!FRESH_START_CODES.has(classifyClaudeResultFailure(result).code)) return false;
    const nativeSessionId = String(processRef.resumedSessionId || '').trim();
    if (!nativeSessionId) return false;
    // A hand-back (`model-switch`): no retry is counted, so a row at the
    // retry limit gets the run the note promises. The note rides with the
    // hand-back, and the relay writes it once it took the row back under this
    // attempt, so it never lands on a newer attempt's turn (a hand-back
    // without an attempt carries none). It promises no new run: the relay
    // decides that (an older relay ignores the note, and fails a row at its
    // retry limit), and the run says so itself when it starts.
    const attempt = attemptFields(ctx.message);
    const note = `Claude Code could not continue this conversation on ${cross.to}: its transcript was written by ${cross.from}. `
      + `When the message runs again, it starts a fresh session on ${cross.to}.`;
    let answer;
    try {
      answer = await api('POST', '/api/requeue', { messageId: ctx.message.id, ...attempt, ...requeue, class: 'model-switch', ...(attempt.attemptId ? { note } : {}) });
    } catch (error) {
      dbg('model switch requeue failed', error?.message || String(error));
      return false;
    }
    // The relay settled the row itself (failed it, or dropped it): it is not
    // coming back, so no fresh start waits for the next message. Any other
    // answer puts the row back (a relay without the class answers a plain
    // `{ ok: true }` for its requeue), and the fresh start waits for the next
    // spawn on this transcript and model, whichever row it carries: a later
    // row may run first while this one waits out its backoff, and its resume
    // would fail the same way. Such a relay answers `{ ok: true }` too when it
    // failed the row at its retry limit; the next message then starts fresh,
    // and its run says so.
    // Such a row shows the relay's own failure, with no note above it that
    // the message runs again.
    if (answer?.terminal === true || answer?.dropped) return true;
    freshStart = { nativeSessionId, from: cross.from, to: cross.to };
    return true;
  }

  return { spawnResume, withCarryOver, rearm, takeFreshStart };
}

import { stripSteerNote } from '../../shared/steer-note.mjs';
import { stripSlashCommandGuard, stripSlashCommandGuardContent } from '../../shared/slash-command-guard.mjs';

// How the persistent Claude runner (claude-session-process.mjs) recognizes the
// user messages it pushed when the CLI replays them in its stream.

/** The text a user content payload streams as — the replay-matching key. */
export function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text')
    .map((block) => String(block.text || ''))
    .join('\n');
}

/**
 * A turn-opening user message in the SDK stream: top-level (not a subagent's),
 * carrying prompt text rather than tool_result blocks. Both our own pushed
 * messages and the CLI's task-notification continuations replay this way.
 */
export function turnOpeningUserSignature(sdkMessage) {
  if (sdkMessage?.type !== 'user' || sdkMessage?.parent_tool_use_id) return null;
  const content = sdkMessage?.message?.content;
  // A steered push carries the hidden steer note, and a "/x" the slash-command
  // guard (shared/slash-command-guard.mjs); every comparison is against the
  // user's own text, so both are stripped here, once, for all of them.
  if (typeof content === 'string') return stripSteerNote(stripSlashCommandGuard(content));
  if (!Array.isArray(content)) return null;
  if (content.some((block) => block?.type === 'tool_result')) return null;
  // Unlike turnOpeningUserText this keeps '' — an attachment-only message
  // replays with an empty text block, and the absorbed-steering match must
  // still recognize it (expectedText is '' for those too).
  return stripSteerNote(contentText(stripSlashCommandGuardContent(content)));
}

export function turnOpeningUserText(sdkMessage) {
  const text = turnOpeningUserSignature(sdkMessage);
  return text || null;
}

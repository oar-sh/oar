// Relay prompt context for the SDK worker: the mode marker, the mode's
// standing instructions, the relay tool guidance, and the live preview-lane
// block.
//
// This mirrors `createRelayPromptBuilder`
// (`shared/worker-runtime/prompt-context.mjs`, which the removed Copilot CLI
// extension used) and reuses its text verbatim through
// `buildModePrompt`, so a conversation reads the same guidance whichever
// engine ran it. It does NOT reuse that builder
// wholesale for one reason: that builder also composes the message BODY via its
// own `buildPrompt`, which renders attachments as a text note. This worker
// passes real `MessageOptions.attachments` to the runtime
// (`buildCopilotMessageOptions`), so only the PREFIX is wanted here.
//
// Why the relay tool doc applies to this worker at all: `server/relay-tools.md`
// tells the model to ask through `ask_user` rather than in plain prose, and to
// restart the relay through the authenticated localhost API. Both are now true
// on the SDK path — `onUserInputRequest` is bridged to the relay question
// cards. The preview section is the part that must be live rather than static,
// which is exactly what `applyPreviewInstructions` swaps in.
import path from 'path';
import { fileURLToPath } from 'url';

import {
  applyPreviewInstructions,
  createPreviewInstructionsProvider,
} from '../../shared/preview-instructions.mjs';
import { applyMathInstructions } from '../../shared/math-instructions.mjs';
import { applyMediaEmbedInstructions } from '../../shared/media-embed-instructions.mjs';
import { buildModePrompt } from '../../shared/worker-runtime/prompt-context.mjs';
import { loadRelayInstructionsFromFile } from '../../shared/worker-runtime/config-loader.mjs';

export { createPreviewInstructionsProvider, loadRelayInstructionsFromFile };

/**
 * Read `server/relay-tools.md`, honouring the `COPILOT_WEB_RELAY_TOOLS`
 * override.
 *
 * The path is resolved relative to THIS module rather than through
 * `resolveRelayPaths`, whose `../../../server` walk is anchored to the
 * removed extension's directory depth and resolves to the wrong place from
 * `server/copilot-worker/`. A missing file yields '' (the loader swallows the
 * error), which degrades to "no tool guidance", never to a failed turn.
 */
export function loadDefaultRelayToolInstructions({ env = process.env } = {}) {
  const override = String(env.COPILOT_WEB_RELAY_TOOLS || '').trim();
  const toolsPath = override
    || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'relay-tools.md');
  return loadRelayInstructionsFromFile(toolsPath);
}

/**
 * Build the per-turn relay context prefix.
 *
 * The heavy guidance rides along only when the relay mode CHANGED, matching
 * `createRelayPromptBuilder`: repeat turns in one mode stay cheap, and the model is not re-read
 * its standing instructions every message. The mode marker itself is always
 * present.
 *
 * Returns `{ prefix, commit }`, and the mode is recorded as prompted only when
 * the caller invokes `commit()` — AFTER `session.send()` accepted the message
 * (audit #32). Committing at build time was the bug: a failed send meant the
 * runtime never received the guidance, yet the same-mode retry omitted it
 * because the builder believed it had already been delivered. The rare double
 * delivery the late commit allows (two builds racing before either send lands)
 * costs a repeated instruction block, which is harmless; the omission was not.
 *
 * `agentMode` is threaded to the runtime natively as well
 * (`copilotAgentModeForRelayMode`); the text is not a substitute for it but a
 * reinforcement.
 */
export function createCopilotPromptContextBuilder({
  toolInstructions = '',
  getPreviewInstructions = null,
  // The session's tool selection: with `preview` off the guidance leaves the
  // preview section out (Copilot has no preview tool, only the localhost API
  // the relay refuses then), and a change sends the guidance again.
  getSessionTools = () => null,
} = {}) {
  let lastPrompted = null;
  return async function buildRelayContextPrefix(message) {
    const relayMode = String(message?.relayMode || 'agent').trim().toLowerCase() || 'agent';
    const previewOn = getSessionTools()?.preview !== false;
    const prompted = `${relayMode}|${previewOn}`;
    const includeInstructions = lastPrompted !== prompted;
    let instructions = '';
    if (includeInstructions) {
      // Advisory: a preview lookup that fails costs the block, never the turn.
      // An empty block drops the section.
      const previewBlock = previewOn && typeof getPreviewInstructions === 'function'
        ? await Promise.resolve()
          .then(() => getPreviewInstructions({ conversationId: String(message?.conversationId || '') }))
          .catch(() => '')
        : '';
      instructions = applyMathInstructions(applyMediaEmbedInstructions(applyPreviewInstructions(toolInstructions, previewBlock)));
    }
    const prefix = buildModePrompt(relayMode, instructions, { includeInstructions });
    return {
      prefix,
      commit: () => { lastPrompted = prompted; },
    };
  };
}

/** Prepend the relay context prefix to a message body built elsewhere. */
export function withRelayContext(prefix, body) {
  return [String(prefix || '').trim(), String(body || '').trim()].filter(Boolean).join(' ');
}

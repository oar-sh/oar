// The claim checks, as the runtime wires them: whether a Claude API row may
// run (no key, switched off, this month's cap) and whether Copilot is on,
// the handlers for the rows the claim fenced (a Claude chat's billing or
// Claude API refusal, Copilot switched off, no model), and the primer's
// checks that fail a session's waiting rows instead of launching a worker
// that could only refuse them. The runtime makes one, where this code stood.
// Everything it reads is set when it is made and never changes, so it is
// read then.

import { claudeApiRemedyText } from '../routes/messages-worker-output-routes.mjs';
import { normalizeClaudeBilling } from './claude-billing-switch-service.mjs';
import { copilotClaimRefusal, copilotSwitchedOffNoteText, isCopilotProviderType } from './copilot-settings-service.mjs';

export function createWorkerClaimChecks(deps) {
  const {
    stmts,
    runtimeLogPrefix,
    getClaudeApiProviderSettings,
    getClaudeApiCapState,
    isCopilotEnabled,
    failRecoveredRowTerminally,
    claudeBillingSwapService,
  } = deps;

  // A Claude API row must not run while the provider is off, has no key, or
  // this month's cap is reached (getClaudeApiCapState): it is failed closed at
  // the claim, with the way out in its note.
  function claudeApiClaimCheck() {
    const settings = getClaudeApiProviderSettings();
    if (settings?.configured !== true) {
      return { code: 'CLAUDE_API_NOT_CONFIGURED', error: 'Claude API has no key, so this turn did not run.' };
    }
    if (settings?.enabled !== true) {
      return { code: 'CLAUDE_API_NOT_CONFIGURED', error: 'Claude API is switched off, so this turn did not run.', switchedOff: true };
    }
    let cap = null;
    try { cap = getClaudeApiCapState() || null; } catch { cap = { reached: true }; }
    if (cap?.reached === true) {
      return {
        code: 'CLAUDE_API_CAP_REACHED',
        error: `${String(cap.error || '').trim() || 'This month\'s Claude API spend has reached its cap.'} This turn did not run.`,
      };
    }
    return null;
  }

  // A Claude API chat's worker is not launched while Claude API cannot run a
  // turn (no key, switched off, the cap): its waiting rows on the key are
  // failed closed here, as the claim would, instead of a spawn that could only
  // refuse them. True when it was so. The session's runtime row is found as
  // the launch finds it: by its session id, else by the conversation named so
  // (a chat that was never bound).
  function failClaudeApiRowsWithoutLaunch(sdkSessionId) {
    const runtime = stmts.getRuntimeSessionBySdkSessionId.get(sdkSessionId)
      || stmts.getRuntimeSessionByConversation.get(sdkSessionId)
      || null;
    if (normalizeClaudeBilling(runtime?.provider_type) !== 'claude-api') return false;
    // A check that cannot answer fails this session's rows on the key closed,
    // as the claim does (messages-worker-claim-routes.mjs, claudeBillingFence).
    let refusal = null;
    try {
      refusal = claudeApiClaimCheck();
    } catch (error) {
      console.warn(`${runtimeLogPrefix()}Claude API claim check failed for session=${sdkSessionId.slice(0, 8)}: ${error?.message || error} — its rows on the key fail closed`);
      refusal = {
        code: 'CLAUDE_API_NOT_CONFIGURED',
        error: 'The relay could not check Claude API (key, switch, cap), so this turn did not run.',
      };
    }
    if (!refusal) return false;
    for (const row of stmts.listPendingClaudeApiRowsForSession.all(sdkSessionId, 'claude-api')) {
      handleClaudeBillingFence({ reason: 'claude-api-unavailable', messageId: row.id, refusal });
    }
    console.warn(`${runtimeLogPrefix()}WORKER PRIME skipped session=${sdkSessionId.slice(0, 8)} reason=${refusal.code} — no Claude API worker while Claude API cannot run a turn`);
    return true;
  }

  // Copilot switched off: the claim's check (copilotSwitchFence) refuses a
  // Copilot chat's row, and the row fails with the note whose code the
  // transcript turns into a Copilot settings button.
  function copilotClaimCheck() {
    return isCopilotEnabled() ? null : copilotClaimRefusal();
  }

  function handleCopilotFence(fence) {
    failFencedRow(fence, 'copilot-switched-off', {
      failureRecord: {
        kind: 'copilot-switched-off',
        error: 'copilot-switched-off',
        code: 'COPILOT_SWITCHED_OFF',
        stableCode: 'relay.copilot-switched-off',
        failedAt: new Date().toISOString(),
      },
      failureText: copilotSwitchedOffNoteText(),
    });
  }
  // A row the claim fenced (Copilot off, no model) fails with its note while still pending.
  function failFencedRow(fence, reason, failure) {
    const row = stmts.findQById.get(fence?.messageId);
    if (row && String(row.status || '') === 'pending') failRecoveredRowTerminally(row, reason, failure);
  }

  // A Copilot chat's worker is not launched while Copilot is switched off: its
  // waiting rows fail here as the claim would fail them, instead of a spawn of
  // the Copilot CLI that could only refuse them. True when it was so. The
  // session's runtime row is found as the launch finds it; none (a chat from
  // before providers) is Copilot's.
  function failCopilotRowsWithoutLaunch(sdkSessionId) {
    if (isCopilotEnabled()) return false;
    const runtime = stmts.getRuntimeSessionBySdkSessionId.get(sdkSessionId)
      || stmts.getRuntimeSessionByConversation.get(sdkSessionId)
      || null;
    if (!isCopilotProviderType(runtime?.provider_type)) return false;
    for (const row of stmts.listPendingRowsForSession.all(sdkSessionId)) {
      handleCopilotFence({ messageId: row.id });
    }
    console.warn(`${runtimeLogPrefix()}WORKER PRIME skipped session=${sdkSessionId.slice(0, 8)} reason=COPILOT_SWITCHED_OFF — no Copilot worker while Copilot is switched off`);
    return true;
  }

  // The delivery refused a Claude chat's row to the worker that asked
  // (messages-worker-claim-routes.mjs, claudeBillingFence).
  function handleClaudeBillingFence(fence) {
    if (fence?.reason === 'claude-api-unavailable') {
      const row = stmts.findQById.get(fence.messageId);
      if (!row || String(row.status || '') !== 'pending') return;
      const code = String(fence.refusal?.code || 'CLAUDE_API_NOT_CONFIGURED');
      failRecoveredRowTerminally(row, 'claude-api-unavailable', {
        failureRecord: {
          kind: 'claude-api-unavailable',
          error: 'claude-api-unavailable',
          code,
          stableCode: `relay.${code.toLowerCase().replace(/_/g, '-')}`,
          failedAt: new Date().toISOString(),
        },
        // The code ends the note's paragraph, where the transcript's buttons
        // look for it (relay-error-ctas.mjs).
        failureText: `${fence.refusal?.error || 'Claude API is unavailable, so this turn did not run.'} `
          + `${claudeApiRemedyText({ code, switchedOff: fence.refusal?.switchedOff === true })}, then send the message again. `
          + `Error code: relay.${code.toLowerCase().replace(/_/g, '-')}.`,
      });
      return;
    }
    const result = claudeBillingSwapService.request(fence);
    if (result.state === 'swapping') {
      console.log(`${runtimeLogPrefix()}BILLING SWAP session=${String(fence.requesterSessionId || '').slice(0, 8)} conv=${String(fence.conversationId || '').slice(0, 8)} ${fence.workerKind || 'unknown'} → ${fence.rowBilling}`);
    }
  }

  return {
    claudeApiClaimCheck,
    failClaudeApiRowsWithoutLaunch,
    copilotClaimCheck,
    handleCopilotFence,
    failFencedRow,
    failCopilotRowsWithoutLaunch,
    handleClaudeBillingFence,
  };
}

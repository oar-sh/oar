/**
 * The gemini-plan worker's heartbeat steering snapshot. agy takes a second
 * session/prompt into a running turn, so this worker steers: `supported`
 * is true, `canSteer` while a turn runs and nothing holds it (the first
 * prompt not sent yet, a /compact, a stop in progress). A turn holds the
 * release; agy's own background commands are invisible with terminal:false.
 *
 * `runner` is what createGeminiPlanTurnRunner returns.
 */
export function buildGeminiPlanSteeringState(runner) {
  const attempt = runner?.getActiveQueueAttempt?.() || null;
  const messageId = String(attempt?.id || '').trim() || null;
  const turnActive = runner?.isTurnActive?.() === true || Boolean(messageId);
  const canSteer = turnActive && runner?.canSteer?.() === true;
  const hold = turnActive && !canSteer ? (runner?.steeringHold?.() || 'other') : null;
  const tasks = Number(runner?.backgroundTaskCount?.()) || 0;
  const releaseHold = turnActive ? 'turn' : (tasks > 0 ? 'background' : null);
  return {
    turnActive,
    canSteer,
    holdReason: hold,
    messageId,
    supported: true,
    cancellableIds: [],
    releasable: !releaseHold,
    releaseHold,
    backgroundTaskCount: tasks,
  };
}

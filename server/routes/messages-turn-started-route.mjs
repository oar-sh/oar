import { turnStartLedgerFor } from '../services/turn-start-ledger.mjs';

// POST /api/turn-started — a worker says the model turn of a row's attempt
// began (`{ messageId, attemptId }`), and again with `toolStarted: true` at
// its first tool call. Recovery reads it (services/turn-start-ledger.mjs):
// a started turn whose worker is gone runs again only while no tool had
// started.
//
// Answers 200 `{ ok: true }` (also when the row no longer runs: `ignored`),
// 404 for a row that is gone, 409 `stale_attempt` for a superseded attempt.
// The report is kept in memory even when the row's write fails, so the
// answer is 200 then too: the worker has nothing to retry.
export function registerTurnStartedRoute(app, { auth, db, stmts, touchCli = () => {}, staleAttemptLog = null, bind }) {
  const ledger = turnStartLedgerFor(db);
  app.post('/api/turn-started', auth, bind, (req, res) => {
    touchCli();
    const messageId = String(req.body?.messageId || '').trim();
    if (!messageId) return res.status(400).json({ error: 'Missing messageId' });
    const row = stmts.findQById.get(messageId);
    if (!row) return res.status(404).json({ error: 'Queue message not found' });
    const attemptId = String(req.body?.attemptId || '').trim();
    if (attemptId && String(row.attempt_id || '') !== attemptId) {
      staleAttemptLog?.note?.({ messageId, attemptId, currentAttemptId: row.attempt_id, route: 'turn-started', status: row.status });
      return res.status(409).json({ error: 'stale_attempt', currentStatus: String(row.status || 'unknown') });
    }
    if (String(row.status || '') !== 'processing') return res.json({ ok: true, ignored: 'not_processing' });
    ledger.note({ id: row.id, attemptId: row.attempt_id, toolStarted: req.body?.toolStarted === true });
    return res.json({ ok: true });
  });
  return ledger;
}

// POST /api/relay/storage-hold/check: "Check now and resume" on the hold
// banner, and the oar command's own check (services/storage-hold.mjs). It
// runs one probe write now and resumes the relay only when it passes.
import { notPerson, principalOf } from '../services/relay-principal.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';

export const STORAGE_HOLD_CODE = 'RELAY_STORAGE_HOLD';
export const STORAGE_HOLD_CHECK_PATH = '/api/relay/storage-hold/check';

/**
 * @param {object} deps
 * @param {Function} deps.auth
 * @param {{ isHeld: () => boolean, state: () => object|null, checkNow: () => object }} deps.storageHold
 */
export function registerStorageHoldRoutes(app, { auth, storageHold }) {
  app.post(STORAGE_HOLD_CHECK_PATH, auth, (req, res) => {
    // The person, or the oar command's token (the cli kind); no session's agent.
    const principal = principalOf(req);
    const cli = principal?.kind === 'agent' && principal.agentKind === 'c';
    if (notPerson(req) && !cli) {
      return res.status(403).json({ error: 'Only the person (or the oar command) can check the disk and resume the relay.', code: AUTH_ERROR_CODES.personRequired });
    }
    if (!storageHold.isHeld()) return res.json({ ok: true, held: false, resumed: false, hold: null });
    const result = storageHold.checkNow();
    return res.status(result.resumed ? 200 : 503).json({
      ok: result.resumed,
      held: result.held,
      resumed: result.resumed,
      reason: result.ok ? null : (result.reason || 'error'),
      freeBytes: result.freeBytes ?? null,
      hold: storageHold.state(),
      ...(result.resumed ? {} : { code: STORAGE_HOLD_CODE }),
    });
  });
}

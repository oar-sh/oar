// The maintenance hold's two routes (services/relay-maintenance-hold.mjs,
// docs/host-maintenance.md):
//
// POST /api/relay/maintenance-hold/release: the banner's "Release now". The
// person, or the oar command's token; no session's agent, no paired relay.
//
// POST /api/relay/maintenance-hold/reboot { hold_id, dry_run }: the reboot
// action. It needs the hold_id of a live hold that reached idle. The person
// and the oar command's token may call it; a session's agent only when its
// session is a step of the run that holds the relay. A paired relay never.
// There is no route that starts a hold or makes one last longer: only a
// relay_hold gate of a run started on this relay does.
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson, principalOf } from '../services/relay-principal.mjs';
import { MAINTENANCE_HOLD_CODES } from '../services/relay-maintenance-hold.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';

export const MAINTENANCE_HOLD_RELEASE_PATH = '/api/relay/maintenance-hold/release';
export const MAINTENANCE_HOLD_REBOOT_PATH = '/api/relay/maintenance-hold/reboot';

const NO_HOLD_MESSAGE = 'No live maintenance hold with this hold_id: the reboot needs the hold_id of a relay_hold gate that reached idle, before its lease runs out. Nothing was done.';

/** 'person', 'cli', 'agent' (one session's token) or null (anyone else: a paired relay, a step token, a relayed request). */
function callerOf(req, principal) {
  if (!notPerson(req, readRemoteRelayRequest(req, null))) return { kind: 'person' };
  if (principal?.kind !== 'agent') return null;
  if (principal.agentKind === 'c') return { kind: 'cli' };
  const conversationId = String(principal.conversationId || '').trim();
  return conversationId ? { kind: 'agent', conversationId } : null;
}

/**
 * @param {object} deps
 * @param {Function} deps.auth
 * @param {object} deps.hold the maintenance hold
 * @param {(conversationId: string) => string[]} [deps.runsOfSession] the runs a session is a step of
 */
export function registerRelayMaintenanceHoldRoutes(app, { auth, hold, runsOfSession = () => [] }) {
  app.post(MAINTENANCE_HOLD_RELEASE_PATH, auth, (req, res) => {
    const caller = callerOf(req, principalOf(req));
    if (caller?.kind !== 'person' && caller?.kind !== 'cli') {
      return res.status(403).json({ error: 'Only the person (or the oar command) can release the maintenance hold.', code: AUTH_ERROR_CODES.personRequired });
    }
    const released = hold.release('owner');
    return res.json({ ok: true, released, hold: hold.state() });
  });

  app.post(MAINTENANCE_HOLD_REBOOT_PATH, auth, async (req, res) => {
    const caller = callerOf(req, principalOf(req));
    if (!caller) {
      return res.status(403).json({ error: 'Only this relay\'s person, the oar command or a step session of the run that holds the relay can ask for the reboot.', code: AUTH_ERROR_CODES.personRequired });
    }
    const holdId = typeof req.body?.hold_id === 'string' ? req.body.hold_id.trim().slice(0, 200) : '';
    // Only `true` is a dry run and only `false` or nothing a real one: no other value is guessed at.
    const dryRaw = req.body?.dry_run;
    if (dryRaw !== undefined && typeof dryRaw !== 'boolean') {
      return res.status(400).json({ error: 'dry_run must be true or false. Nothing was done.', code: 'INVALID_INPUT' });
    }
    let runId = null;
    if (caller.kind === 'agent') {
      // The hold must be the hold of a run this session is a step of.
      const live = hold.live(holdId);
      let runs = [];
      try { runs = runsOfSession(caller.conversationId) || []; } catch {}
      if (!live || !runs.includes(live.runId)) return res.status(409).json({ error: NO_HOLD_MESSAGE, code: MAINTENANCE_HOLD_CODES.none });
      runId = live.runId;
    }
    const answer = await hold.reboot({ holdId, runId, dryRun: dryRaw === true });
    if (answer.ok) return res.json({ ok: true, dryRun: answer.dryRun === true, command: answer.command });
    const status = answer.code === MAINTENANCE_HOLD_CODES.none || answer.code === MAINTENANCE_HOLD_CODES.notIdle ? 409
      : answer.code === MAINTENANCE_HOLD_CODES.unsupported ? 501 : 500;
    return res.status(status).json({ ok: false, error: answer.message, code: answer.code });
  });
}

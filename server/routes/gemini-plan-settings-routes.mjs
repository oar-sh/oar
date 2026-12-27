// Settings → Gemini → "Google AI plan (agy)": the relay's routes over the
// gemini-plan settings service (server/gemini-plan/gemini-plan-settings-service.mjs).
//
//   GET  /api/settings/gemini-plan          the section's payload (no account, no token)
//   POST /api/settings/gemini-plan          save enabled / agyPath / pinCopy / enabledModels
//   POST /api/settings/gemini-plan/status   check the sign-in now (runs agy once)
//   GET  /api/gemini-plan/auth/status       the sign-in flow's state (no agy run)
//   POST /api/gemini-plan/auth/login/start  a new `agy acp --login`; answers the Google link
//   POST /api/gemini-plan/auth/login/code   the pasted code or landing address, written once
//   POST /api/gemini-plan/auth/login/cancel
//   POST /api/gemini-plan/auth/logout
//   POST /api/gemini-plan/usage/check       "Check quota now": runs `agy usage --json` once
//
// The POSTs are the person's (shared/relay-route-policy.mjs); the GETs are
// read like the other providers' settings. The pasted code is never logged,
// echoed back, broadcast or put into an error: the code route answers the
// flow's state and the service's own message, which names no code.

import { geminiPlanOfferedModels, geminiPlanPickable } from '../gemini-plan/gemini-plan-provider.mjs';

// The section's payload plus what relay_info and create_session read the
// way they read every provider's: `configured` (switched on and agy found and
// verified) and the model ids a chat may name.
async function describe(service, options) {
  const payload = await service.payload(options);
  return { ...payload, configured: geminiPlanPickable(payload), offeredModels: geminiPlanOfferedModels(service.readSettings()) };
}

function unavailable(res) {
  return res.status(501).json({ error: 'Gemini (Google AI plan) settings are unavailable' });
}

/**
 * @param {import('express').Express} app
 * @param {object} deps
 * @param {Function} deps.auth
 * @param {object} [deps.geminiPlanSettingsService]
 */
export function registerGeminiPlanSettingsRoutes(app, { auth, geminiPlanSettingsService = null } = {}) {
  const service = geminiPlanSettingsService;

  app.get('/api/settings/gemini-plan', auth, async (req, res) => {
    if (!service) return unavailable(res);
    // `?probe=1` (Settings open) runs the cached status check; agents read
    // without it and never start agy.
    const probe = String(req.query?.probe || '') === '1';
    return res.json(await describe(service, { probe }));
  });

  app.post('/api/settings/gemini-plan', auth, async (req, res) => {
    if (!service) return unavailable(res);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const result = service.update(body);
    if (!result?.ok) {
      return res.status(Number(result?.status) || 400).json({ error: result?.message || 'Gemini (Google AI plan) settings were not saved', code: result?.error || null });
    }
    return res.json({ ok: true, settings: await describe(service) });
  });

  app.post('/api/settings/gemini-plan/status', auth, async (_req, res) => {
    if (!service) return unavailable(res);
    service.invalidateStatus();
    await service.status({ force: true });
    return res.json({ ok: true, settings: await describe(service) });
  });

  app.get('/api/gemini-plan/auth/status', auth, (_req, res) => {
    if (!service) return unavailable(res);
    return res.json({ login: service.loginState() });
  });

  app.post('/api/gemini-plan/auth/login/start', auth, async (_req, res) => {
    if (!service) return unavailable(res);
    const result = await service.startLogin();
    if (!result?.ok) {
      return res.status(409).json({ error: result?.error || 'The sign-in could not be started', code: result?.code || null, login: service.loginState() });
    }
    return res.json({ ok: true, login: service.loginState() });
  });

  app.post('/api/gemini-plan/auth/login/code', auth, async (req, res) => {
    if (!service) return unavailable(res);
    const input = typeof req.body?.code === 'string' ? req.body.code : '';
    const result = await service.submitLoginCode(input);
    if (!result?.ok) {
      return res.status(Number(result?.status) || 400).json({ error: result?.message || 'The code was not sent', code: result?.error || null, login: service.loginState() });
    }
    return res.json({ ok: true, login: service.loginState() });
  });

  app.post('/api/gemini-plan/auth/login/cancel', auth, async (_req, res) => {
    if (!service) return unavailable(res);
    await service.cancelLogin();
    return res.json({ ok: true, login: service.loginState() });
  });

  // "Check quota now" on the usage card: one `agy usage --json` per request,
  // the person's only. The card shows the answer on its next read.
  app.post('/api/gemini-plan/usage/check', auth, async (_req, res) => {
    if (!service || typeof service.checkQuota !== 'function') return unavailable(res);
    const quota = await service.checkQuota();
    return res.status(quota?.ok ? 200 : 502).json({ ok: quota?.ok === true, quota });
  });

  app.post('/api/gemini-plan/auth/logout', auth, async (_req, res) => {
    if (!service) return unavailable(res);
    const result = await service.logout();
    if (result?.ok === false) {
      return res.status(Number(result?.status) || 500).json({ error: result?.message || 'Sign-out failed', code: result?.error || result?.code || null, login: service.loginState() });
    }
    return res.json({ ok: true, login: result?.login || null, settings: await describe(service) });
  });
}

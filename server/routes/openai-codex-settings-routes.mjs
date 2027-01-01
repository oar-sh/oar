// Settings → Providers → OpenAI API: the Codex provider's state, its switch and the Features
// flag for new bridge chats (openai-codex/codex-provider.mjs). The key and base
// URL are the openai-api provider's and are saved through its own route.
//
//   GET  /api/settings/openai-codex  the state: keyConfigured, enabled, baseUrl,
//        install { installed, verified, code, message }, ready, code, bridgeChats
//        (never the key)
//   POST /api/settings/openai-codex  { enabled?: boolean, bridgeChats?: boolean, enabledModels?: string[] }
//        sets OpenAI API chats' switch (on needs the key), the flag and/or the
//        models Select Models has on ([] = all)
//
// Settings → Codex: the ChatGPT plan's sign-in (openai-codex/codex-account.mjs).
// All four are the person's only (shared/relay-route-policy.mjs): an agent
// token or a paired relay gets 403. The user code and the link go to the
// owner's browser in the answer and nowhere else (no log, no broadcast).
//
//   GET  /api/codex-plan/auth/status        { account: { state, email?, plan?, planType?, code?, message?,
//                                             userCode?, verificationUrl?, authUrl?, expiresAt? } }
//   POST /api/codex-plan/auth/login/start   { variant?: 'device' | 'browser' } ('browser' only from
//                                           a browser on the relay host) → the waiting sign-in
//   POST /api/codex-plan/auth/login/cancel  { loginId? }
//   POST /api/codex-plan/auth/logout
//
// Codex on the plan (codex-plan): its state, switch and Select Models list.
// The sign-in ending stops its running chats (stopWorkers).
//
//   GET  /api/settings/codex-plan  { signedIn, enabled, install, ready, code, models, availableModels }
//   POST /api/settings/codex-plan  { enabled?: boolean, enabledModels?: string[] } (person only)
import { CODEX_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID } from '../../shared/openai-codex.mjs';
import { isStrictlyLocal } from '../services/request-boundary.mjs';
import { tServer } from '../i18n.mjs';

export const OPENAI_CODEX_SETTINGS_ROUTE = `/api/settings/${OPENAI_CODEX_PROVIDER_ID}`;
export const CODEX_PLAN_SETTINGS_ROUTE = `/api/settings/${CODEX_PLAN_PROVIDER_ID}`;

function registerCodexPlanSettingsRoutes(app, { auth, io, openAICodexProvider, onModelsChanged, stopWorkers }) {
  const plan = () => openAICodexProvider?.plan || null;
  // Running plan chats stop when the sign-in ends; their next send is refused
  // at the launch (codex-plan.signed_out). Not awaited: the account's lock is held.
  openAICodexProvider?.onAccountEvent?.((event) => {
    if (event?.type !== 'signed_out') return;
    Promise.resolve().then(() => stopWorkers(CODEX_PLAN_PROVIDER_ID)).catch(() => {});
    try { onModelsChanged(); } catch {}
  });

  app.get(CODEX_PLAN_SETTINGS_ROUTE, auth, (_req, res) => {
    if (!plan()) return res.status(501).json({ error: 'Codex settings are unavailable' });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(plan().state());
  });

  app.post(CODEX_PLAN_SETTINGS_ROUTE, auth, (req, res) => {
    if (!plan()) return res.status(501).json({ error: 'Codex settings are unavailable' });
    const { enabled, enabledModels } = req.body || {};
    const hasEnabled = enabled !== undefined;
    const hasModels = enabledModels !== undefined;
    if (hasEnabled && typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
    if (hasModels && (!Array.isArray(enabledModels) || enabledModels.some((id) => typeof id !== 'string'))) {
      return res.status(400).json({ error: 'enabledModels must be a list of model ids' });
    }
    if (!hasEnabled && !hasModels) return res.status(400).json({ error: 'Nothing to change' });
    try {
      if (hasEnabled) plan().setEnabled(enabled);
      if (hasModels) plan().setEnabledModels(enabledModels);
    } catch (error) {
      return res.status(400).json({ error: String(error?.message || error) });
    }
    if (hasEnabled && enabled === false) Promise.resolve().then(() => stopWorkers(CODEX_PLAN_PROVIDER_ID)).catch(() => {});
    try { onModelsChanged(); } catch {}
    const state = plan().state();
    try { io?.emit?.('codex_plan_settings_updated', { enabled: state.enabled, ready: state.ready }); } catch {}
    return res.json({ ok: true, ...state });
  });
}
export const CODEX_PLAN_AUTH_ROUTES = Object.freeze({
  status: '/api/codex-plan/auth/status',
  start: '/api/codex-plan/auth/login/start',
  cancel: '/api/codex-plan/auth/login/cancel',
  logout: '/api/codex-plan/auth/logout',
});

function registerCodexPlanAuthRoutes(app, { auth, openAICodexProvider, isLocalRequest }) {
  const account = () => {
    try { return openAICodexProvider?.account?.() || null; } catch { return null; }
  };
  const unavailable = (res) => res.status(501).json({ error: 'Codex sign-in is unavailable on this relay' });
  const noStore = (res) => res.setHeader('Cache-Control', 'no-store');

  app.get(CODEX_PLAN_AUTH_ROUTES.status, auth, async (req, res) => {
    const host = account();
    if (!host) return unavailable(res);
    noStore(res);
    return res.json({ account: await host.status(), browserSignIn: isLocalRequest(req) });
  });

  app.post(CODEX_PLAN_AUTH_ROUTES.start, auth, async (req, res) => {
    const host = account();
    if (!host) return unavailable(res);
    noStore(res);
    const variant = req.body?.variant === undefined ? 'device' : req.body.variant;
    if (variant !== 'device' && variant !== 'browser') return res.status(400).json({ error: 'variant must be device or browser' });
    // The browser variant's redirect goes to a loopback port of the relay host.
    if (variant === 'browser' && !isLocalRequest(req)) {
      return res.status(403).json({ error: tServer('en', 'errors.codexPlanBrowserNotLocal', 'Sign in on this machine works only in a browser on the relay host; use the code instead.'), code: 'codex-plan.browser_not_local' });
    }
    const result = await host.startLogin({ variant });
    if (!result?.ok) return res.status(409).json({ error: result?.message || 'The sign-in could not be started', code: result?.code || null });
    return res.json({ ok: true, account: result });
  });

  app.post(CODEX_PLAN_AUTH_ROUTES.cancel, auth, async (req, res) => {
    const host = account();
    if (!host) return unavailable(res);
    const loginId = typeof req.body?.loginId === 'string' ? req.body.loginId : '';
    const result = await host.cancelLogin(loginId);
    if (!result?.ok) return res.status(409).json({ error: result?.message || 'Nothing to cancel', code: result?.code || null });
    return res.json({ ok: true, status: result.status, account: await host.status() });
  });

  app.post(CODEX_PLAN_AUTH_ROUTES.logout, auth, async (_req, res) => {
    const host = account();
    if (!host) return unavailable(res);
    const result = await host.signOut();
    if (!result?.ok) return res.status(500).json({ error: result?.message || 'Sign-out failed', code: result?.code || null, revoked: result?.revoked === true });
    return res.json({ ok: true, revoked: result.revoked === true, account: { state: 'signed_out' } });
  });
}

export function registerOpenAICodexSettingsRoutes(app, { auth, io = null, openAICodexProvider = null, onModelsChanged = () => {}, isLocalRequest = (req) => isStrictlyLocal(req), stopWorkers = async () => {} } = {}) {
  app.get(OPENAI_CODEX_SETTINGS_ROUTE, auth, (_req, res) => {
    if (!openAICodexProvider) return res.status(501).json({ error: 'OpenAI API (Codex engine) settings are unavailable' });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(openAICodexProvider.state());
  });

  app.post(OPENAI_CODEX_SETTINGS_ROUTE, auth, (req, res) => {
    if (typeof openAICodexProvider?.setBridgeChats !== 'function') return res.status(501).json({ error: 'OpenAI API (Codex engine) settings are unavailable' });
    const bridgeChats = req.body?.bridgeChats;
    const enabled = req.body?.enabled;
    const hasEnabled = enabled !== undefined;
    if (hasEnabled && typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
    const enabledModels = req.body?.enabledModels;
    const hasModels = enabledModels !== undefined;
    if (hasModels && (!Array.isArray(enabledModels) || enabledModels.some((id) => typeof id !== 'string'))) {
      return res.status(400).json({ error: 'enabledModels must be a list of model ids' });
    }
    if (typeof bridgeChats !== 'boolean' && !((hasModels || hasEnabled) && bridgeChats === undefined)) return res.status(400).json({ error: 'bridgeChats must be true or false' });
    if (hasEnabled) {
      if (typeof openAICodexProvider.setEnabled !== 'function') return res.status(501).json({ error: 'The OpenAI API switch is unavailable' });
      try { openAICodexProvider.setEnabled(enabled); } catch (error) { return res.status(400).json({ error: String(error?.message || error) }); }
    }
    if (hasModels) {
      if (typeof openAICodexProvider.setEnabledModels !== 'function') return res.status(501).json({ error: 'The Codex engine model selection is unavailable' });
      openAICodexProvider.setEnabledModels(enabledModels);
    }
    if (typeof bridgeChats === 'boolean') openAICodexProvider.setBridgeChats(bridgeChats);
    const state = openAICodexProvider.state();
    // The switch decides whether the catalog lists Codex's rows.
    if (hasModels || hasEnabled) {
      try { onModelsChanged(); } catch {}
    }
    try { io?.emit?.('openai_codex_settings_updated', { bridgeChats: state.bridgeChats, enabled: state.enabled }); } catch {}
    return res.json({ ok: true, ...state });
  });

  registerCodexPlanAuthRoutes(app, { auth, openAICodexProvider, isLocalRequest });
  registerCodexPlanSettingsRoutes(app, { auth, io, openAICodexProvider, onModelsChanged, stopWorkers });
}

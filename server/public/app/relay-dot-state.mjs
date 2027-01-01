/**
 * Resolves the relay status dot's colour and tooltip.
 *
 * The dot's primary meaning is unchanged: grey when the web relay is
 * unreachable, coloured when it answers. Cloudflare Tunnel mode adds a third
 * colour so it is obvious at a glance that the relay is reachable from the
 * internet rather than only from this machine.
 *
 * A managed-but-disconnected tunnel stays green rather than going grey: the
 * relay itself is still reachable, and grey would claim otherwise. The tooltip
 * carries the bad news instead. Note this state is only ever visible locally —
 * a remote browser whose tunnel is down cannot load the page at all. A tunnel
 * that never started because cloudflared is not installed reads "off" there,
 * followed by the relay's sentence on how to install it.
 *
 * `tone` is the same state as `className`, minus the dot's CSS baggage. The
 * mobile burger toggle dyes its bars from it, because the dot itself sits in
 * the off-canvas sidebar and is invisible whenever the conversation list is
 * closed. Both indicators read the one tone so they cannot disagree.
 */

import { t, tp } from './i18n-core.mjs';

function normalizeTunnel(tunnel) {
  if (!tunnel || typeof tunnel !== 'object') return null;
  const mode = String(tunnel.mode || '').trim().toLowerCase();
  const managed = mode === 'managed' || tunnel.enabled === true;
  if (!managed) return null;
  return {
    connected: tunnel.connected === true,
    binaryMissing: tunnel.binaryMissing === true,
    lastError: String(tunnel.lastError || '').trim(),
  };
}

function describeWorkers({ processingCount = 0, errorCount = 0, questionCount = 0 } = {}) {
  if (processingCount > 0) return tp('relays.dot.workersProcessing', { one: '{count} session worker processing', other: '{count} session workers processing' }, { count: processingCount });
  if (errorCount > 0) return tp('relays.dot.workersDegraded', { one: '{count} session worker degraded', other: '{count} session workers degraded' }, { count: errorCount });
  if (questionCount > 0) return tp('relays.dot.workersQuestion', { one: '{count} session worker waiting on a question', other: '{count} session workers waiting on a question' }, { count: questionCount });
  return '';
}

export function resolveRelayDotState({
  relayOnline = false,
  cliOnline = false,
  cloudflaredTunnel = null,
  processingCount = 0,
  errorCount = 0,
  questionCount = 0,
} = {}) {
  if (!relayOnline) {
    return { className: 'offline', tone: 'offline', title: t('relays.dot.unreachable', 'Web relay unreachable') };
  }

  const tunnel = normalizeTunnel(cloudflaredTunnel);
  const tunnelled = !!tunnel && tunnel.connected;
  const tone = tunnelled ? 'tunnelled' : 'online';
  const className = tunnelled ? 'online tunnelled' : 'online';

  let reach = t('relays.dot.reachable', 'Web relay reachable');
  if (tunnelled) {
    reach = t('relays.dot.reachableTunnel', 'Web relay reachable via Cloudflare Tunnel');
  } else if (tunnel?.binaryMissing) {
    reach = tunnel.lastError
      ? t('relays.dot.tunnelOff', 'Web relay reachable; Cloudflare tunnel off: {error}', { error: tunnel.lastError })
      : t('relays.dot.tunnelNotInstalled', 'Web relay reachable; Cloudflare tunnel off: cloudflared is not installed');
  } else if (tunnel) {
    reach = tunnel.lastError
      ? t('relays.dot.tunnelDisconnectedError', 'Web relay reachable; Cloudflare tunnel disconnected ({error})', { error: tunnel.lastError })
      : t('relays.dot.tunnelDisconnected', 'Web relay reachable; Cloudflare tunnel disconnected');
  }

  if (!cliOnline) return { className, tone, title: t('relays.dot.cliOffline', '{reach}; CLI offline', { reach }) };

  const workers = describeWorkers({ processingCount, errorCount, questionCount });
  return { className, tone, title: workers ? t('relays.dot.withWorkers', '{reach}; {workers}', { reach, workers }) : reach };
}

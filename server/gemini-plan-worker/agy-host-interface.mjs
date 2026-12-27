/**
 * The gemini-plan worker's one door to the agy host (shared/gemini-plan.mjs
 * and server/gemini-plan/): every name here is the host's own export, passed
 * on unchanged. Nothing about locating, verifying or launching agy, its
 * arguments or its environment is decided in the worker.
 *
 * The one choice made here is the scrub's link mode: everything of agy's the
 * worker scrubs (stderr, error texts) goes to a log, an error row or the
 * transcript, and no link of agy's is needed there (a sign-in link belongs to
 * the host's login flow), so links are removed. The one exception is OAR's
 * own launch refusal (scrubAgyRefusal), whose links are the official release
 * pages and install command the host put there.
 */
import { scrubAgyText as scrubWithHost } from '../gemini-plan/agy-scrub.mjs';

export {
  AGY_ALLOW_LIST,
  AGY_CLIENT_CAPABILITIES,
  GEMINI_PLAN_CODES as GEMINI_PLAN_ERROR_CODES,
  GEMINI_PLAN_PROVIDER_ID,
  geminiPlanModelNeedsTelemetry,
} from '../../shared/gemini-plan.mjs';
export { assertAgyArgs } from '../gemini-plan/agy-args.mjs';
export { AGY_AUTO_UPDATE_ENV, AGY_AUTO_UPDATE_VALUE } from '../gemini-plan/agy-env.mjs';
export { agyLaunchSpawn, resolveAgyLaunch } from '../gemini-plan/agy-launch.mjs';
export { checkAgentInfo, classifyAgyExit, classifySpawnError } from '../gemini-plan/agy-binary.mjs';

export const AGY_OUTPUT_LINKS = 'remove';

/** agy's text for a log, an error or the transcript: the host's scrub, links removed. */
export function scrubAgyText(text) {
  return scrubWithHost(text, '', { links: AGY_OUTPUT_LINKS });
}

/** A launch refusal the host wrote (not agy's output): scrubbed, its links kept. */
export function scrubAgyRefusal(text) {
  return scrubWithHost(text, '', { links: 'keep' });
}

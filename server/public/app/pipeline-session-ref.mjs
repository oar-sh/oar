// The pipeline step a session works for (conversations.pipeline_ref_json,
// migration 0063; written by server/services/pipeline-executors.mjs): what
// the session list, the session header and read_session show of it. Here
// for the browser; the server's answers import it too.
//
// The answer field (GET /api/conversations rows and the conversation detail
// as `pipelineRef`, read_session and list_sessions as `pipeline`):
//   { pipelineId, pipelineKey, runId, run, stepId, segment, text, link }
// `run` is the run's number in its pipeline, `text` reads
// "Pipeline <key>, run <n>, step <segment>", `link` opens the run
// (`/?pipeline=<id>&run=<runId>`, absolute where the relay's address is known).

export const PIPELINE_RUN_PARAM = 'run';

const text = (value) => (typeof value === 'string' ? value.trim() : (Number.isFinite(value) ? String(value) : ''));

/** The stored reference (its JSON text or the object), or null when it names no run step. */
export function readPipelineSessionRef(value) {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pipelineId = text(raw.pipelineId);
  const runId = text(raw.runId);
  if (!pipelineId || !runId) return null;
  const run = Number(raw.run ?? raw.seq);
  return {
    pipelineId,
    pipelineKey: text(raw.pipelineKey) || pipelineId,
    runId,
    run: Number.isInteger(run) && run > 0 ? run : null,
    stepId: text(raw.stepId),
    segment: text(raw.segment),
  };
}

/** "Pipeline <key>, run <n>, step <segment>" ('' for no reference). */
export function pipelineSessionRefText(ref) {
  if (!ref) return '';
  return [`Pipeline ${ref.pipelineKey}`, ref.run ? `run ${ref.run}` : '', ref.segment ? `step ${ref.segment}` : ''].filter(Boolean).join(', '); // i18n-ignore: also the relay's answer field for agents (read_session, list_sessions)
}

/** The run's link: `/?pipeline=<id>&run=<runId>`, on `base` when given (a relay's address). */
export function pipelineRunLink(ref, base = '') {
  if (!ref) return '';
  const path = `/?pipeline=${encodeURIComponent(ref.pipelineId)}&${PIPELINE_RUN_PARAM}=${encodeURIComponent(ref.runId)}`;
  if (!base) return path;
  try {
    return new URL(path, String(base)).href;
  } catch {
    return path;
  }
}

/** The answer field: the reference with its text and link, or null. */
export function pipelineSessionRefAnswer(value, { base = '' } = {}) {
  const ref = readPipelineSessionRef(value);
  return ref ? { ...ref, text: pipelineSessionRefText(ref), link: pipelineRunLink(ref, base) } : null;
}

/** read_session's and list_sessions' `pipeline` from a session row's `pipelineRef`: `{ pipeline }`, or {} for none. */
export function pipelineSessionField(row, relay = null) {
  const pipeline = pipelineSessionRefAnswer(row?.pipelineRef, { base: typeof relay?.url === 'string' ? relay.url : '' });
  return pipeline ? { pipeline } : {};
}

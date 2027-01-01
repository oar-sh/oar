'use strict';

// The property table of a pipeline file: which properties the header may
// hold, per scope and per segment type, and of what kind each one is. It is
// plain data, so the properties panel can build its fields from it, an
// agent can be shown which properties exist, and the guide's tables can be
// written from it; checkPipelineProperties checks a model against it.
//
// A scope is { properties: { <key>: spec } }. A spec is { kind, ...facts }:
//
//   text      { required, default, placeholders, minLength, maxLength, pattern, condition }
//             `condition`: a branch rule, read by shared/pipeline-conditions.mjs
//             `plainLine`: one line, no {{...}} placeholders
//   number    { integer, minimum, maximum, default, orList }
//             `orList`: a non-empty list of such numbers is taken too
//   boolean   { default, orList }
//             `orList` (what the list names): a non-empty list of texts is taken too
//   choice    { values }                    one of the values
//   list      { items: spec, unique, minItems, maxItems }
//   argv      { placeholders }              a command: a list of texts, at least one
//   map       { scope } | { values: spec, keysFrom, keyPattern, maxKeys }
//             with `scope` the map holds that scope's properties; with `values`
//             any keys, each value of that spec; `keysFrom` names a sibling list
//             whose entries are the only keys allowed (an owner gate's options);
//             `keyPattern` a rule every key must match, `maxKeys` how many
//   segment   { route, also }               a segment's key (`also`: other words allowed)
//   control                                 the key of a control the header declares
//   trigger                                 an entry of `triggers:`: a plain kind
//                                           (`manual`), or a map with one key, the
//                                           kind, whose value holds the properties
//                                           of scope `trigger_<kind>`
//   any                                     not checked here (`values`, `orList`: facts
//                                           for the editor; a script's `program`)
//   ports, wiring, schemas, segments        checked by shared/pipeline-ports.mjs
//                                           and shared/pipeline-format.mjs
//
// `required` with `unless: <sibling>`: required unless that sibling is set,
// so exactly one of the two is written (a script segment's `command` and
// `script`; both at once is checked by shared/pipeline-local-segments.mjs).
//
// `placeholders: true` marks where {{...}} is filled at run time; it is for
// the editor and the engine, nothing here checks it. `secrets: true` marks
// where {{ secret.NAME }} may stand (an http segment's url, header values
// and body); anywhere else, or with a NAME that is no secret name, it is a
// problem (secret_placeholder). A property's label key
// for the UI strings is propertyLabelKey(scope, key).
//
// A segment has the properties of the `segment` scope and those of its type
// (SEGMENT_TYPE_PROPERTIES[type].properties); a type may also have fixed
// output ports (`outputs`). A segment's prompt is the text of its section,
// not a header property, and the pipeline's intro likewise.
//
// The table holds only the properties the plan names so far. Later work adds
// its own here when it builds them; until then such a property is unknown,
// which is a problem: the pipeline may be kept as a draft, not made active.
//
// No dependency but the condition reader and the placeholder names, and no
// Node API, so the browser can load this file too.

import { conditionProblem } from './pipeline-conditions.mjs';
import { CONTROL_KEY_PATTERN, CONTROL_LIMITS, CONTROL_TYPES, SWITCH_VALUES } from './pipeline-controls.mjs';
import { checkLocalSegments, PICK_OUTPUTS, RELAY_HOLD_DEFAULTS, RELAY_HOLD_OUTPUTS, RELAY_REBOOT_OUTPUTS, RESOURCES_OUTPUTS, SCRIPT_NAME_MAX, SCRIPT_PROGRAMS } from './pipeline-local-segments.mjs';
import { PLACEHOLDER_SECRET_NAME, secretPlaceholderNames } from './pipeline-placeholders.mjs';
import { OFFLINE_VALUES, relayRuleProblems } from './pipeline-relay-rules.mjs';
import { executorMcpProblems, executorMcpWarnings, mcpRegistryFindings } from './pipeline-mcp.mjs';

export const SEGMENT_TYPES = Object.freeze(['agent', 'script', 'image', 'audio', 'check', 'owner_gate', 'maintainer_gate', 'branch', 'http', 'fanout', 'join', 'pipeline', 'wait_control', 'resources', 'pick', 'relay_hold', 'relay_reboot']);
export const PROPERTY_KINDS = Object.freeze([
  'text', 'number', 'boolean', 'choice', 'list', 'argv', 'map', 'segment', 'control', 'trigger', 'any', 'ports', 'wiring', 'schemas', 'segments',
]);
// Trigger kinds of `triggers:`. `manual` is written as a plain word and
// is documentation only: the Run button and run_pipeline always work.
// The others are one-key maps with the scope
// `trigger_<kind>`. Chat and mail add theirs later.
export const TRIGGER_KINDS = Object.freeze(['manual', 'schedule', 'webhook', 'event']);
export const PLAIN_TRIGGER_KINDS = Object.freeze(['manual']);
// Relay event types an `event` trigger may name.
export const EVENT_TRIGGER_TYPES = Object.freeze([
  'turn_end', 'error', 'question_asked', 'question_answered', 'task_finished', 'task_failed', 'stalled', 'project_changed', 'pipeline_changed',
  'bot_message_received',
  // The relay's idle stop stopped a session's worker (never a stop by hand,
  // an archive or a crash); its detail names the session, not its text.
  'session_idle_stopped',
]);
export const TRIGGER_LIMITS = Object.freeze({ entries: 32, schedules: 10 });
const TRIGGER_NAME_PATTERN = '^[a-z0-9][a-z0-9_-]{0,39}$';
export const EXECUTOR_KINDS = Object.freeze(['permanent', 'temporary', 'spawned']);
/** The methods an http segment may use (server/services/pipeline-http-request.mjs takes the same). */
export const HTTP_SEGMENT_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
// `tools`: true (the relay's tools), false or decision (step_result alone;
// decision adds the decision footer and a decision-only session row).
export const EXECUTOR_TOOLS = Object.freeze([true, false, 'decision']);
// The providers whose sessions OAR builds with step_result as the only tool (the
// Claude CLI family); `tools` other than true is refused for any other.
export const TOOLS_POLICY_PROVIDERS = Object.freeze(['claude', 'claude-api', 'deepseek', 'openai-api', 'gemini', 'gemini-plan', 'openai-codex', 'codex-plan']);

// What opens a maintainer case: a held step (a failure or route-loop hold), a stalled one.
export const MAINTAINER_CASE_ON = Object.freeze(['held', 'stalled']);
// The maintainer's keys that are no executor settings: changing them needs no new Allow.
export const MAINTAINER_THRESHOLD_KEYS = Object.freeze(['on', 'stalled_minutes', 'give_up_minutes', 'max_cases_per_run']);
// The segment types whose steps run in an executor's session.
export const EXECUTOR_SEGMENT_TYPES = Object.freeze(['agent', 'check', 'image']);

const freeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) freeze(inner);
  }
  return value;
};

// The header's `use` line: one line of plain text, at most this long.
export const USE_LINE_MAX = 200;

const route = { kind: 'segment', route: true };
const routes = { kind: 'map', values: route };
const count = { kind: 'number', integer: true, minimum: 0 };

export const PIPELINE_PROPERTY_SCOPES = freeze({
  pipeline: {
    properties: {
      pipeline: { kind: 'text', required: true, pattern: '^[a-z0-9][a-z0-9_-]{0,39}$' },
      title: { kind: 'text' },
      version: { kind: 'number', integer: true, minimum: 1, maximum: 1, default: 1 },
      executor: { kind: 'map', scope: 'executor' },
      run: { kind: 'map', scope: 'run' },
      limits: { kind: 'map', scope: 'limits' },
      triggers: { kind: 'list', items: { kind: 'trigger' }, maxItems: 32 },
      inputs: { kind: 'ports' },
      // What a run answers when its steps are done, each port with from: <segment>.<port>.
      outputs: { kind: 'ports' },
      segments: { kind: 'segments' },
      schemas: { kind: 'schemas' },
      mirror: { kind: 'text', maxLength: 400 },
      layout: { kind: 'map', values: { kind: 'any' } },
      project: { kind: 'map', scope: 'project' },
      // Values set on the relay, not in the file (shared/pipeline-controls.mjs).
      controls: { kind: 'map', values: { kind: 'map', scope: 'control' }, keyPattern: CONTROL_KEY_PATTERN, maxKeys: CONTROL_LIMITS.controls },
      // For agents: when to run it and with which inputs (list_pipelines, read_pipeline).
      use: { kind: 'text', maxLength: USE_LINE_MAX, plainLine: true },
      // The session prompted first when a step holds or stalls (plan S16). Naming or
      // changing who it is takes effect after the owner's Allow
      // (server/services/pipeline-maintainer.mjs).
      maintainer: { kind: 'map', scope: 'maintainer' },
      // The segment a cancelled or stopped run still runs (cleanup), with the outputs there are so far.
      finally: { kind: 'segment' },
    },
  },
  control: {
    properties: {
      type: { kind: 'choice', values: CONTROL_TYPES, required: true },
      title: { kind: 'text', maxLength: CONTROL_LIMITS.title },
      default: { kind: 'choice', values: SWITCH_VALUES, default: 'off' },
    },
  },
  executor: {
    properties: {
      kind: { kind: 'choice', values: EXECUTOR_KINDS },
      relay: { kind: 'text', minLength: 1 },
      provider: { kind: 'text', minLength: 1 },
      // Filled per step as the cwd is (pipeline-executors.mjs placeExecutor); never from untrusted text.
      model: { kind: 'text', minLength: 1, placeholders: true },
      effort: { kind: 'text', minLength: 1, placeholders: true },
      mode: { kind: 'text', minLength: 1 },
      tools: { kind: 'choice', values: EXECUTOR_TOOLS },
      cwd: { kind: 'text', minLength: 1, placeholders: true },
      title: { kind: 'text' },
      group: { kind: 'text', minLength: 1 },
      auto_compact_window: { kind: 'number', integer: true, minimum: 0 },
      scope: { kind: 'choice', values: ['step', 'run'], default: 'step' },
      // kind permanent: the id of the existing session the steps run in.
      session: { kind: 'text', minLength: 1 },
      // A reused session above this many context tokens is retired before its next step.
      rotate_after_tokens: { kind: 'number', integer: true, minimum: 10000 },
      // The MCP servers its sessions may use (shared/pipeline-mcp.mjs); the shape is checked as mcp_invalid.
      mcp: { kind: 'any' },
    },
  },
  // The executor properties (no inheritance from the pipeline's executor; default
  // kind spawned) and when and how long the maintainer works on a case.
  maintainer: {
    properties: {
      kind: { kind: 'choice', values: EXECUTOR_KINDS, default: 'spawned' },
      relay: { kind: 'text', minLength: 1 },
      provider: { kind: 'text', minLength: 1 },
      model: { kind: 'text', minLength: 1 },
      effort: { kind: 'text', minLength: 1 },
      mode: { kind: 'text', minLength: 1 },
      tools: { kind: 'choice', values: EXECUTOR_TOOLS },
      cwd: { kind: 'text', minLength: 1 },
      title: { kind: 'text' },
      group: { kind: 'text', minLength: 1 },
      auto_compact_window: { kind: 'number', integer: true, minimum: 0 },
      session: { kind: 'text', minLength: 1 },
      rotate_after_tokens: { kind: 'number', integer: true, minimum: 10000 },
      on: { kind: 'list', items: { kind: 'choice', values: MAINTAINER_CASE_ON }, unique: true, minItems: 1, default: MAINTAINER_CASE_ON },
      stalled_minutes: { kind: 'number', integer: true, minimum: 5, maximum: 1440, default: 30 },
      give_up_minutes: { kind: 'number', integer: true, minimum: 10, maximum: 1440, default: 60 },
      max_cases_per_run: { kind: 'number', integer: true, minimum: 0, maximum: 10, default: 3 },
    },
  },
  run: {
    properties: {
      autostart: { kind: 'boolean', default: true },
      paused: { kind: 'boolean', default: false },
      parallel: { kind: 'number', integer: true, minimum: 1, default: 1 },
      queue_cap: { kind: 'number', integer: true, minimum: 0, default: 10 },
      // Steps of one run at once; read from the run's pin.
      max_steps: { kind: 'number', integer: true, minimum: 1, maximum: 16, default: 4 },
    },
  },
  limits: {
    properties: {
      images_per_run: count,
      image_spend_per_day_usd: { kind: 'number', minimum: 0 },
      // Clips the audio steps of one run may make.
      audio_per_run: count,
    },
  },
  project: {
    properties: {
      key: { kind: 'text', required: true, minLength: 1 },
      milestone: { kind: 'text', minLength: 1 },
    },
  },
  failure: {
    properties: {
      retries: { ...count, default: 0 },
      then: { ...route, also: ['stop'], default: 'stop' },
      max_sendbacks: { ...count, default: 2 },
      // After the retries the step ends as skipped (error kept) instead of holding; not together with `then`.
      skip: { kind: 'boolean', default: false },
    },
  },
  when_rule: {
    properties: {
      if: { kind: 'text', required: true, minLength: 1, condition: true },
      then: { ...route, required: true },
    },
  },
  // `map:` of a webhook or event trigger: input name -> where its value is
  // read (`body.<path>`, `event.<path>`); without it the body's (the event
  // detail's) keys are the inputs.
  trigger_schedule: {
    properties: {
      name: { kind: 'text', pattern: TRIGGER_NAME_PATTERN },
      at: { kind: 'text', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?(Z|[+-]\\d{2}:\\d{2})$' },
      every_minutes: { kind: 'number', integer: true, minimum: 5, maximum: 10080 },
      once: { kind: 'boolean' },
      inputs: { kind: 'map', values: { kind: 'any' } },
    },
  },
  trigger_webhook: {
    properties: {
      hook: { kind: 'text', required: true, pattern: TRIGGER_NAME_PATTERN },
      map: { kind: 'map', values: { kind: 'text', minLength: 1 } },
    },
  },
  trigger_event: {
    properties: {
      name: { kind: 'text', pattern: TRIGGER_NAME_PATTERN },
      type: { kind: 'choice', values: EVENT_TRIGGER_TYPES, required: true },
      session: { kind: 'text', minLength: 1 },
      project: { kind: 'text', minLength: 1 },
      slice_state: { kind: 'text', minLength: 1 },
      pipeline: { kind: 'text', minLength: 1 },
      // bot_message_received: only this bot's messages (its id or name).
      bot: { kind: 'text', minLength: 1 },
      match: { kind: 'text', minLength: 1, maxLength: 200 },
      map: { kind: 'map', values: { kind: 'text', minLength: 1 } },
    },
  },
  segment: {
    properties: {
      type: { kind: 'choice', values: SEGMENT_TYPES, required: true },
      inputs: { kind: 'wiring' },
      outputs: { kind: 'ports' },
      failure: { kind: 'map', scope: 'failure' },
      executor: { kind: 'map', scope: 'executor' },
      // A webhook run's caller reads this step's outputs with its run token: all (true) or the ports named.
      hook_visible: { kind: 'boolean', orList: 'port names', default: false },
    },
  },
});

// The step timeout the engine arms when a step starts; a
// step past it is a failed attempt. One range for every type, script's too.
const stepTimeout = { kind: 'number', integer: true, minimum: 1, maximum: 1440 };

export const SEGMENT_TYPE_PROPERTIES = freeze({
  agent: {
    properties: {
      timeout_minutes: stepTimeout,
    },
  },
  script: {
    properties: {
      relay: { kind: 'text', minLength: 1 },
      needs: { kind: 'list', items: { kind: 'choice', values: ['gpu'] }, unique: true },
      // A program on the relay with its arguments, or `script`: one of this pipeline's own scripts by name
      // (never a revision, no placeholder), with `args` and `program` (shared/pipeline-local-segments.mjs).
      command: { kind: 'argv', required: true, unless: 'script', placeholders: true },
      script: { kind: 'text', minLength: 1, maxLength: SCRIPT_NAME_MAX, plainLine: true },
      args: { kind: 'list', items: { kind: 'text' }, placeholders: true },
      // auto (by the file ending), one of the other names, or a list: the program and its own arguments.
      program: { kind: 'any', values: SCRIPT_PROGRAMS, orList: true, default: 'auto', placeholders: true },
      // On a paired relay: skip the step (not fail) when that relay is offline (shared/pipeline-relay-rules.mjs).
      offline: { kind: 'choice', values: OFFLINE_VALUES, default: 'fail' },
      timeout_minutes: stepTimeout,
    },
  },
  image: {
    properties: {
      preset: { kind: 'text', minLength: 1 },
      // Filled as the executor's model is, at the step's start (filledImage, pipeline-executors.mjs).
      size: { kind: 'text', minLength: 1, placeholders: true },
      quality: { kind: 'text', minLength: 1, placeholders: true },
      count: { kind: 'number', integer: true, minimum: 1 },
      timeout_minutes: stepTimeout,
    },
  },
  // Speech from OpenAI's Realtime API (server/services/pipeline-audio-segment.mjs):
  // the prompt is the words, one voice a step.
  audio: {
    properties: {
      model: { kind: 'text', minLength: 1, default: 'gpt-realtime-2.1-mini' },
      voice: { kind: 'text', minLength: 1, default: 'marin' },
      // The Realtime API answers PCM 24 kHz: written as WAV, or raw.
      format: { kind: 'choice', values: ['wav', 'pcm'], default: 'wav' },
      // How to speak (tone, emotion, pace).
      instructions: { kind: 'text', minLength: 1, maxLength: 4096, placeholders: true },
      speed: { kind: 'number', minimum: 0.25, maximum: 1.5 },
      timeout_minutes: stepTimeout,
    },
  },
  check: {
    properties: {
      executor_must_differ_from: { kind: 'segment' },
      on: routes,
      timeout_minutes: stepTimeout,
    },
    outputs: [{ name: 'verdict', type: 'json' }],
  },
  owner_gate: {
    properties: {
      options: { kind: 'list', items: { kind: 'text', minLength: 1 }, unique: true, minItems: 1, required: true },
      on: { ...routes, keysFrom: 'options' },
      // A webhook run's caller may settle this gate with its run token (server/services/pipeline-hook-runs.mjs).
      hook_settle: { kind: 'boolean', default: false },
    },
    // The option the owner picked, and the text they wrote (none: no note).
    outputs: [{ name: 'choice', type: 'text' }, { name: 'note', type: 'text', required: false }],
  },
  // A gate the pipeline's maintainer answers (a `gate` case; the owner may
  // answer it from the run view too). Never a mode of owner_gate, which is
  // the owner's alone. It needs a maintainer named (a problem without one)
  // and allowed (pipeline-service.mjs refuses to make it active before).
  maintainer_gate: {
    properties: {
      options: { kind: 'list', items: { kind: 'text', minLength: 1 }, unique: true, minItems: 1, required: true },
      on: { ...routes, keysFrom: 'options' },
    },
    // The option picked, and the text written with it (none: no note).
    outputs: [{ name: 'choice', type: 'text' }, { name: 'note', type: 'text', required: false }],
  },
  branch: {
    properties: {
      when: { kind: 'list', items: { kind: 'map', scope: 'when_rule' } },
      else: route,
      on: routes,
    },
  },
  http: {
    properties: {
      method: { kind: 'choice', values: HTTP_SEGMENT_METHODS, default: 'GET' },
      url: { kind: 'text', required: true, minLength: 1, placeholders: true, secrets: true },
      headers: { kind: 'map', values: { kind: 'text', placeholders: true, secrets: true } },
      body: { kind: 'any', placeholders: true, secrets: true },
      // The statuses that count as success; without it any 2xx does.
      expect_status: { kind: 'number', integer: true, minimum: 100, maximum: 599, orList: true },
      // How long one request may take, in seconds (the step's timeout_minutes is the whole step).
      request_timeout_seconds: { kind: 'number', integer: true, minimum: 1, maximum: 300, default: 30 },
      // A private, loopback or link-local address is refused unless this is true;
      // turning it on asks the owner (pipeline-segments.mjs:privateAllowAdded).
      allow_private: { kind: 'boolean', default: false },
      timeout_minutes: stepTimeout,
    },
    // The answer's status, and its body: parsed JSON when it is JSON, else its text.
    outputs: [{ name: 'status', type: 'number' }, { name: 'body', type: 'json' }],
  },
  // A fanout runs its body once per item of `items`; its join gathers the
  // body's ports into lists. `item` takes its type from the wired list, so
  // the ports check derives it (pipeline-ports.mjs:segmentOutputPorts).
  fanout: {
    properties: {
      max_parallel: { kind: 'number', integer: true, minimum: 1, maximum: 16, default: 4 },
      max_items: { kind: 'number', integer: true, minimum: 1, maximum: 1000, default: 100 },
    },
    outputs: [{ name: 'item', type: 'json' }, { name: 'index', type: 'number' }],
  },
  join: {
    properties: {
      fanout: { kind: 'segment', required: true },
    },
    outputs: [{ name: 'dropped', type: 'list', items: { type: 'number' } }, { name: 'skipped', type: 'list', items: { type: 'number' } }],
  },
  // A pipeline segment runs another pipeline of this relay; its inputs
  // and outputs are that pipeline's ports (shared/pipeline-calls.mjs).
  pipeline: {
    properties: {
      pipeline: { kind: 'text', required: true, pattern: '^[a-z0-9][a-z0-9_-]{0,39}$' },
      // A paired relay: the pipeline of that key runs there (pipeline-remote-calls.mjs).
      relay: { kind: 'text', minLength: 1 },
      offline: { kind: 'choice', values: OFFLINE_VALUES, default: 'fail' },
      timeout_minutes: stepTimeout,
    },
  },
  // Holds the run until the control has the value it waits for; `value` is
  // the control's value when it let the run on (wire it to order what follows).
  wait_control: {
    properties: {
      control: { kind: 'control', required: true },
      wait_for: { kind: 'choice', values: SWITCH_VALUES, default: 'on' },
    },
    outputs: [{ name: 'value', type: 'boolean' }],
  },
  // What this relay has free now, and with limits whether it is enough
  // (shared/pipeline-local-segments.mjs); the optional `path` input names the disk.
  resources: {
    properties: {
      min_mem_mb: { kind: 'number', minimum: 0 },
      min_disk_mb: { kind: 'number', minimum: 0 },
      max_load: { kind: 'number', minimum: 0 },
      needs_gpu: { kind: 'boolean', default: false },
    },
    outputs: RESOURCES_OUTPUTS,
  },
  // The merge node after branches: its inputs are the candidates, each
  // optional (shared/pipeline-local-segments.mjs pickCandidate).
  pick: {
    properties: {
      where: { kind: 'text', minLength: 1, condition: true },
      order_by: { kind: 'text', minLength: 1 },
      prefer: { kind: 'list', items: { kind: 'text', minLength: 1 }, unique: true },
    },
    outputs: PICK_OUTPUTS,
  },
  // Holds this relay until it is idle, at most until the deadline; the
  // inputs deadline, settle_seconds, lease_minutes and watcher_hours stand in
  // for the properties when wired (shared/pipeline-local-segments.mjs).
  relay_hold: {
    properties: {
      deadline_minutes: { kind: 'number', minimum: 1, maximum: 1440, default: RELAY_HOLD_DEFAULTS.deadline_minutes },
      settle_seconds: { kind: 'number', minimum: 0, maximum: 3600, default: RELAY_HOLD_DEFAULTS.settle_seconds },
      lease_minutes: { kind: 'number', minimum: 1, maximum: 60, default: RELAY_HOLD_DEFAULTS.lease_minutes },
      watcher_hours: { kind: 'number', minimum: 0, default: RELAY_HOLD_DEFAULTS.watcher_hours },
      poll_seconds: { kind: 'number', minimum: 1, maximum: 600, default: RELAY_HOLD_DEFAULTS.poll_seconds },
      // A program on the relay that names more to wait for: it counts as busy until it says it is not.
      busy_command: { kind: 'argv' },
    },
    outputs: RELAY_HOLD_OUTPUTS,
  },
  // Reboots this relay's host under the hold of a relay_hold gate of the same run (input hold_id).
  relay_reboot: {
    properties: {
      dry_run: { kind: 'boolean', default: false },
    },
    outputs: RELAY_REBOOT_OUTPUTS,
  },
});

// Keys of the model that are not header properties: the intro and each segment's prompt.
const MODEL_ONLY = Object.freeze({ pipeline: ['intro'], segment: ['prompt'] });

/**
 * Segment types `finally:` may not name: they wait on the owner, a control
 * or other steps, or only route, so they do no cleanup of their own.
 */
export const FINALLY_REFUSED_TYPES = Object.freeze(['owner_gate', 'maintainer_gate', 'wait_control', 'branch', 'fanout', 'join', 'relay_hold', 'relay_reboot']);

/** How a step's wait on its paused project starts (pipeline-executors.mjs); the engine reads such a stored wait as taking no run.max_steps slot. */
export const PIPELINE_PAUSED_WAIT = 'project paused:';

/** Segment types that route a run with `on:`. */
export const ROUTING_SEGMENT_TYPES = Object.freeze(SEGMENT_TYPES.filter((type) => Object.hasOwn(SEGMENT_TYPE_PROPERTIES[type].properties, 'on')));
/** The output ports a segment type always has. */
export const IMPLICIT_OUTPUTS = Object.freeze(Object.fromEntries(SEGMENT_TYPES
  .filter((type) => SEGMENT_TYPE_PROPERTIES[type].outputs)
  .map((type) => [type, SEGMENT_TYPE_PROPERTIES[type].outputs])));

/**
 * A trigger entry's kind and its properties: { kind, spec } (spec {} for a
 * plain kind), or null for an entry that is no trigger.
 */
export function triggerEntry(entry) {
  if (typeof entry === 'string') return PLAIN_TRIGGER_KINDS.includes(entry) ? { kind: entry, spec: {} } : null;
  if (!isMap(entry)) return null;
  const keys = Object.keys(entry);
  if (keys.length !== 1 || !TRIGGER_KINDS.includes(keys[0]) || PLAIN_TRIGGER_KINDS.includes(keys[0]) || !isMap(entry[keys[0]])) return null;
  return { kind: keys[0], spec: entry[keys[0]] };
}

// Across entries: at most 10 schedules, one webhook entry per hook,
// and names unique within their kind (the name keys the schedule row).
function checkTriggerEntries(list, add) {
  if (!Array.isArray(list)) return;
  const seen = new Map();
  let schedules = 0;
  list.forEach((entry, index) => {
    const found = triggerEntry(entry);
    if (!found) return;
    const path = ['triggers', index, found.kind];
    if (found.kind === 'schedule') {
      schedules += 1;
      if (schedules === TRIGGER_LIMITS.schedules + 1) add('trigger_limit', '', `triggers: at most ${TRIGGER_LIMITS.schedules} schedules`, path);
      if (found.spec.at === undefined && found.spec.every_minutes === undefined) add('property_missing', '', `triggers[${index}].schedule needs at or every_minutes`, path);
      if (found.spec.once === false && found.spec.every_minutes === undefined) add('property_missing', '', `triggers[${index}].schedule repeats, so it needs every_minutes`, path);
    }
    const name = found.kind === 'webhook' ? found.spec.hook : found.spec.name;
    if (typeof name !== 'string' || !name) return;
    const key = `${found.kind}:${name}`;
    if (seen.has(key)) add('property_value', '', `triggers[${index}].${found.kind} ${found.kind === 'webhook' ? 'hook' : 'name'} ${JSON.stringify(name)} is used by triggers[${seen.get(key)}] already`, path);
    else seen.set(key, index);
  });
}

/** The UI string key of a property's label: scope `executor`, `segment` or `segment.<type>`, and so on. */
export function propertyLabelKey(scope, key) {
  return `pipelines.property.${scope}.${key}`;
}

/** A scope's properties ({ key: spec }), or null for an unknown scope. */
export function scopeProperties(scope) {
  return Object.hasOwn(PIPELINE_PROPERTY_SCOPES, scope) ? PIPELINE_PROPERTY_SCOPES[scope].properties : null;
}

/** Every property a segment of this type may have (the common ones first), or null for an unknown type. */
export function segmentProperties(type) {
  if (!SEGMENT_TYPES.includes(type)) return null;
  return { ...PIPELINE_PROPERTY_SCOPES.segment.properties, ...SEGMENT_TYPE_PROPERTIES[type].properties };
}

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const typesWith = (key) => SEGMENT_TYPES.filter((type) => Object.hasOwn(SEGMENT_TYPE_PROPERTIES[type].properties, key));

function nameOf(rel) {
  let out = '';
  for (const part of rel) out += typeof part === 'number' ? `[${part}]` : `${out ? '.' : ''}${part}`;
  return out;
}

function numberText(spec) {
  const base = spec.integer ? 'a whole number' : 'a number';
  const { minimum: min, maximum: max } = spec;
  if (min !== undefined && max !== undefined) return min === max ? `${min}` : `${base} from ${min} to ${max}`;
  if (min !== undefined) return `${base}, ${min} or more`;
  if (max !== undefined) return `${base}, at most ${max}`;
  return base;
}

function regexOf(pattern) {
  try {
    return new RegExp(pattern, 'u');
  } catch {
    return null;
  }
}

/**
 * Checks a pipeline model against the property table: unknown properties,
 * properties of another segment type, missing required ones, values of the
 * wrong kind or out of bounds, and segment keys that name no segment.
 * Answers [{ code, message, path }], `path` into the model. The ports, the
 * wiring and the schemas are left to shared/pipeline-ports.mjs. `context`:
 * what the model alone does not tell ({ scripts, platform }: the pipeline's
 * own scripts and where they run, shared/pipeline-local-segments.mjs); null
 * leaves out the checks that need it.
 */
export function checkPipelineProperties(model, context = null) {
  const out = [];
  if (!isMap(model)) return out;
  const segmentKeys = new Set(isMap(model.segments) ? Object.keys(model.segments) : []);
  const controlKeys = new Set(isMap(model.controls) ? Object.keys(model.controls) : []);

  // `where` is the owner's label ('' for the pipeline, 'segment <key>'), `rel` the path below it.
  const add = (code, where, message, path) => {
    out.push({ code, message: where ? `${where}: ${message}` : message, path });
  };

  function checkValue(spec, value, { path, rel, where, parent }) {
    const name = nameOf(rel);
    const wrong = (expect) => add('property_kind', where, `${name} must be ${expect}`, path);
    switch (spec.kind) {
      case 'text': {
        if (typeof value !== 'string') return wrong('text');
        if (spec.minLength !== undefined && value.trim().length < spec.minLength) return add('property_value', where, `${name} must not be empty`, path);
        if (spec.maxLength !== undefined && [...value].length > spec.maxLength) return add('property_value', where, `${name} is longer than ${spec.maxLength} characters`, path);
        if (spec.plainLine && /[\r\n]/.test(value)) return add('property_value', where, `${name} must be one line`, path);
        if (spec.plainLine && value.includes('{{')) return add('property_value', where, `${name} is plain text: no {{...}} placeholders`, path);
        const pattern = spec.pattern === undefined ? null : regexOf(spec.pattern);
        if (pattern && !pattern.test(value)) add('property_value', where, `${name} must match ${spec.pattern}`, path);
        const problem = spec.condition ? conditionProblem(value) : null;
        if (problem) add('property_value', where, `${name}: ${problem}`, path);
        return undefined;
      }
      case 'number': {
        if (spec.orList && Array.isArray(value)) {
          if (!value.length) return add('property_value', where, `${name} needs at least 1 entry`, path);
          const one = { ...spec, orList: false };
          value.forEach((item, index) => checkValue(one, item, { path: [...path, index], rel: [...rel, index], where, parent: value }));
          return undefined;
        }
        const fits = typeof value === 'number' && Number.isFinite(value) && (!spec.integer || Number.isInteger(value));
        if (!fits) return wrong(spec.orList ? `${numberText(spec)}, or a list of them` : numberText(spec));
        if ((spec.minimum !== undefined && value < spec.minimum) || (spec.maximum !== undefined && value > spec.maximum)) {
          add('property_value', where, `${name} must be ${numberText(spec)}`, path);
        }
        return undefined;
      }
      case 'boolean':
        if (spec.orList && Array.isArray(value)) {
          if (!value.length) return add('property_value', where, `${name} needs at least 1 entry`, path);
          value.forEach((item, index) => {
            if (typeof item !== 'string' || !item.trim()) add('property_kind', where, `${name} must list ${spec.orList}`, [...path, index]);
          });
          return undefined;
        }
        if (typeof value !== 'boolean') wrong(spec.orList ? `true or false, or a list of ${spec.orList}` : 'true or false');
        return undefined;
      case 'choice':
        if (!spec.values.includes(value)) add(typeof value === 'string' || typeof value === 'number' ? 'property_value' : 'property_kind', where, `${name} must be one of ${spec.values.join(', ')}`, path);
        return undefined;
      case 'list': {
        if (!Array.isArray(value)) return wrong('a list');
        if (spec.minItems !== undefined && value.length < spec.minItems) add('property_value', where, `${name} needs at least ${spec.minItems} ${spec.minItems === 1 ? 'entry' : 'entries'}`, path);
        if (spec.maxItems !== undefined && value.length > spec.maxItems) add('property_value', where, `${name} has more than ${spec.maxItems} entries`, path);
        value.forEach((item, index) => checkValue(spec.items, item, { path: [...path, index], rel: [...rel, index], where, parent: value }));
        if (spec.unique) {
          const seen = new Set();
          value.forEach((item, index) => {
            const key = JSON.stringify(item);
            if (seen.has(key)) add('property_value', where, `${name} has ${key} twice`, [...path, index]);
            seen.add(key);
          });
        }
        return undefined;
      }
      case 'argv':
        if (!Array.isArray(value) || !value.length || !value.every((part) => typeof part === 'string')) {
          wrong('a list of texts, the command and its arguments (at least the command)');
        } else if (!value[0].trim()) {
          add('property_value', where, `${name} must start with the command`, [...path, 0]);
        }
        return undefined;
      case 'map': {
        if (!isMap(value)) return wrong('a map (key: value lines)');
        if (spec.scope) return checkScope(PIPELINE_PROPERTY_SCOPES[spec.scope].properties, value, { path, rel, where, scope: spec.scope });
        const allowed = spec.keysFrom && Array.isArray(parent?.[spec.keysFrom]) ? parent[spec.keysFrom] : null;
        const keyRule = spec.keyPattern === undefined ? null : regexOf(spec.keyPattern);
        if (spec.maxKeys !== undefined && Object.keys(value).length > spec.maxKeys) add('property_value', where, `${name} has more than ${spec.maxKeys} entries`, path);
        for (const [key, inner] of Object.entries(value)) {
          if (allowed && !allowed.includes(key)) {
            add('route_unknown_option', where, `${nameOf([...rel, key])} is not among its ${spec.keysFrom} (${allowed.join(', ')})`, [...path, key]);
          }
          if (keyRule && !keyRule.test(key)) add('property_value', where, `${name}: the key ${JSON.stringify(key)} must match ${spec.keyPattern}`, [...path, key]);
          checkValue(spec.values, inner, { path: [...path, key], rel: [...rel, key], where, parent: value });
        }
        return undefined;
      }
      case 'trigger': {
        if (typeof value === 'string') {
          if (!PLAIN_TRIGGER_KINDS.includes(value)) add('property_value', where, `${name} must be ${PLAIN_TRIGGER_KINDS.join(' or ')}, or a map with one of ${TRIGGER_KINDS.filter((kind) => !PLAIN_TRIGGER_KINDS.includes(kind)).join(', ')}`, path);
          return undefined;
        }
        const keys = isMap(value) ? Object.keys(value) : [];
        const kind = keys[0];
        if (keys.length !== 1 || PLAIN_TRIGGER_KINDS.includes(kind) || !TRIGGER_KINDS.includes(kind)) {
          return wrong(`${PLAIN_TRIGGER_KINDS.join(' or ')}, or a map with one key, one of ${TRIGGER_KINDS.filter((one) => !PLAIN_TRIGGER_KINDS.includes(one)).join(', ')}`);
        }
        return checkValue({ kind: 'map', scope: `trigger_${kind}` }, value[kind], { path: [...path, kind], rel: [...rel, kind], where, parent: value });
      }
      case 'segment':
        if ((spec.also || []).includes(value) || (typeof value === 'string' && segmentKeys.has(value))) return undefined;
        add(spec.route ? 'route_unknown_segment' : 'segment_unknown', where,
          `${name} names ${JSON.stringify(value)}, which is no segment${spec.also ? ` (nor ${spec.also.join(', ')})` : ''}`, path);
        return undefined;
      case 'control':
        if (typeof value === 'string' && controlKeys.has(value)) return undefined;
        add('control_unknown', where, `${name} names ${JSON.stringify(value)}, which is no control of this pipeline${controlKeys.size ? ` (controls: ${[...controlKeys].join(', ')})` : ' (it declares none under controls:)'}`, path);
        return undefined;
      default:
        return undefined;
    }
  }

  function checkScope(properties, value, { path, rel, where, segmentType = null, skip = [], scope = null }) {
    // Planned but not built: named as such, not as unknown or of the wrong kind.
    const notBuilt = new Set();
    for (const [key, rule] of Object.entries(NOT_BUILT_PROPERTIES[scope] || {})) {
      if (value[key] === undefined || (rule.values && !rule.values.includes(value[key]))) continue;
      notBuilt.add(key);
      add('property_not_built', where, `${nameOf([...rel, key])}${rule.values ? `: ${value[key]}` : ''} is not built yet (${rule.slice})`, [...path, key]);
    }
    for (const key of Object.keys(value)) {
      if (notBuilt.has(key) || skip.includes(key) || Object.hasOwn(properties, key)) continue;
      const others = segmentType ? typesWith(key) : [];
      if (others.length) {
        add('property_type', where, `${nameOf([...rel, key])} is a property of ${others.join(', ')} segments, not of ${segmentType}`, [...path, key]);
      } else {
        add('property_unknown', where, `unknown property ${JSON.stringify(nameOf([...rel, key]))} (known: ${Object.keys(properties).join(', ')})`, [...path, key]);
      }
    }
    for (const [key, spec] of Object.entries(properties)) {
      if (notBuilt.has(key)) continue;
      if (value[key] === undefined) {
        if (spec.required && !(spec.unless && value[spec.unless] !== undefined)) {
          add('property_missing', where, `${spec.unless ? `${nameOf([...rel, spec.unless])} or ` : ''}${nameOf([...rel, key])} is required`, path);
        }
        continue;
      }
      checkValue(spec, value[key], { path: [...path, key], rel: [...rel, key], where, parent: value });
    }
  }

  checkScope(PIPELINE_PROPERTY_SCOPES.pipeline.properties, model, { path: [], rel: [], where: '', skip: MODEL_ONLY.pipeline });
  checkTriggerEntries(model.triggers, add);
  checkExecutorRules(model, add, context);
  checkMaintainerRules(model, add);
  checkLocalSegments(model, add, context);
  out.push(...relayRuleProblems(model));
  for (const [key, segment] of Object.entries(isMap(model.segments) ? model.segments : {})) {
    if (!isMap(segment)) continue;
    const path = ['segments', key];
    const where = `segment ${key}`;
    const properties = segmentProperties(segment.type);
    if (!properties) {
      if (!Object.hasOwn(segment, 'type')) add('property_missing', where, `type is required (one of ${SEGMENT_TYPES.join(', ')})`, path);
      else add('property_value', where, `type must be one of ${SEGMENT_TYPES.join(', ')}`, [...path, 'type']);
      continue;
    }
    checkScope(properties, segment, { path, rel: [], where, segmentType: segment.type, skip: MODEL_ONLY.segment });
    // failure.skip and failure.then exclude each other: shown at both, so the editor marks each field.
    if (isMap(segment.failure) && segment.failure.skip === true && segment.failure.then !== undefined) {
      const why = 'skip ends the step as skipped after its retries, then sends the work back';
      add('failure_skip_with_then', where, `failure.skip cannot be set together with failure.then: ${why}`, [...path, 'failure', 'skip']);
      add('failure_skip_with_then', where, `failure.then cannot be set together with failure.skip: ${why}`, [...path, 'failure', 'then']);
    }
  }

  // {{ secret.NAME }}: only where the table allows it, and only with a secret name.
  function scanSecrets(value, { path, rel, where, allowed }) {
    if (typeof value === 'string') {
      for (const secret of secretPlaceholderNames(value)) {
        if (!allowed) {
          add('secret_placeholder', where, `${nameOf(rel)} uses {{ secret.${secret} }}; a secret goes only into an http segment's url, headers or body`, path);
        } else if (!PLACEHOLDER_SECRET_NAME.test(secret)) {
          add('secret_placeholder', where, `${nameOf(rel)}: ${secret} is no secret name (a capital letter, then up to 63 capital letters, digits or _)`, path);
        }
      }
      return;
    }
    if (path.length > 32) return;
    if (Array.isArray(value)) value.forEach((item, index) => scanSecrets(item, { path: [...path, index], rel: [...rel, index], where, allowed }));
    else if (isMap(value)) for (const [key, inner] of Object.entries(value)) scanSecrets(inner, { path: [...path, key], rel: [...rel, key], where, allowed });
  }
  for (const [key, value] of Object.entries(model)) {
    if (key !== 'segments') scanSecrets(value, { path: [key], rel: [key], where: '', allowed: false });
  }
  for (const [key, segment] of Object.entries(isMap(model.segments) ? model.segments : {})) {
    if (!isMap(segment)) continue;
    const own = Object.hasOwn(SEGMENT_TYPE_PROPERTIES, segment.type) ? SEGMENT_TYPE_PROPERTIES[segment.type].properties : {};
    for (const [prop, value] of Object.entries(segment)) {
      const spec = Object.hasOwn(own, prop) ? own[prop] : null;
      const allowed = spec?.secrets === true || spec?.values?.secrets === true;
      scanSecrets(value, { path: ['segments', key, prop], rel: [prop], where: `segment ${key}`, allowed });
    }
  }
  return out;
}

// Settings the plan names that no executor builds yet: the check says so
// ("<name> is not built yet (<slice>)", code property_not_built) instead of
// calling them unknown or of the wrong kind. `values`: only those values.
// Shape: { <scope>: { <key>: { values?, slice } } }.
export const NOT_BUILT_PROPERTIES = freeze({});

const EXECUTOR_DEFAULTS = Object.freeze({ kind: 'temporary', scope: 'step', relay: 'this', tools: true });
const EXECUTOR_RULE_KEYS = Object.freeze(['kind', 'relay', 'provider', 'tools', 'scope', 'rotate_after_tokens', 'mcp']);
const isLocalRelay = (value) => ['this', 'self'].includes(String(value ?? '').trim().replace(/^@/, '').toLowerCase() || 'this');

/** The executor a step of this segment runs with (null: the pipeline default), as server/services/pipeline-executors.mjs resolves it. */
export function effectiveExecutor(model, segmentKey = null) {
  const merged = { ...EXECUTOR_DEFAULTS };
  const segment = segmentKey !== null && isMap(model?.segments) ? model.segments[segmentKey] : null;
  for (const layer of [model?.executor, isMap(segment) ? segment.executor : null]) {
    if (!isMap(layer)) continue;
    for (const [key, value] of Object.entries(layer)) if (value !== undefined && value !== null && value !== '') merged[key] = value;
  }
  return merged;
}

/** Why this effective executor cannot run as written ([{ code, key, message }]); the value kinds are checked above. */
export function executorRuleProblems(exec) {
  const out = [];
  const tools = exec.tools;
  if (tools === false || tools === 'decision') {
    const provider = typeof exec.provider === 'string' ? exec.provider.trim() : '';
    let why = '';
    if (exec.kind === 'permanent') why = 'on a permanent session (OAR did not make it)';
    else if (!isLocalRelay(exec.relay)) why = 'on a peer executor';
    else if (!TOOLS_POLICY_PROVIDERS.includes(provider)) why = `by ${provider || 'the default provider'}`;
    if (why) out.push({ code: 'tools_not_enforced', key: 'tools', message: `executor.tools: ${tools} is not enforced ${why}` });
  }
  if (Number.isInteger(exec.rotate_after_tokens)) {
    if (!(exec.kind === 'spawned' || (exec.kind === 'temporary' && exec.scope === 'run'))) {
      out.push({ code: 'rotate_not_applicable', key: 'rotate_after_tokens', message: 'executor.rotate_after_tokens applies to kind spawned, or temporary with scope run' });
    } else if (!isLocalRelay(exec.relay)) {
      out.push({ code: 'rotate_not_applicable', key: 'rotate_after_tokens', message: 'executor.rotate_after_tokens is not built for a peer executor' });
    }
  }
  out.push(...executorMcpProblems(exec));
  return out;
}

// The executors whose `mcp` the registry checks are judged on: the
// pipeline default, and each segment whose own executor sets `mcp`.
function mcpExecutors(model) {
  const out = [];
  if (isMap(model?.executor) && model.executor.mcp !== undefined) out.push({ where: '', base: [], exec: effectiveExecutor(model) });
  for (const [key, segment] of Object.entries(isMap(model?.segments) ? model.segments : {})) {
    if (!isMap(segment) || !isMap(segment.executor) || segment.executor.mcp === undefined) continue;
    out.push({ where: `segment ${key}`, base: ['segments', key], exec: effectiveExecutor(model, key) });
  }
  return out;
}

const withWhere = (where, base, finding) => ({
  code: finding.code,
  message: where ? `${where}: ${finding.message}` : finding.message,
  path: [...base, 'executor', 'mcp'],
});

/**
 * The problems of a model the MCP registry decides ([{ code, message, path }]):
 * a named server whose pipelines flag is off. `lookup(name)`: the
 * registry's view of a server, or null; none answers [].
 */
export function executorMcpRegistryProblems(model, lookup) {
  if (typeof lookup !== 'function' || !isMap(model)) return [];
  return mcpExecutors(model).flatMap(({ where, base, exec }) => mcpRegistryFindings(exec, lookup).problems.map((finding) => withWhere(where, base, finding)));
}

/**
 * The editor's MCP warnings of a model ([{ code, message, path }]; they
 * block nothing): a server not in the registry (with `lookup`), and an item
 * without a tools: list in a tools false or decision step.
 */
export function executorMcpModelWarnings(model, lookup = null) {
  if (!isMap(model)) return [];
  return mcpExecutors(model).flatMap(({ where, base, exec }) => [
    ...mcpRegistryFindings(exec, lookup).warnings,
    ...executorMcpWarnings(exec),
  ].map((finding) => withWhere(where, base, finding)));
}

// Across an executor's keys: the pipeline default, and each segment
// whose own executor sets a key these rules read, on its merged settings.
function checkExecutorRules(model, add, context = null) {
  const report = (where, base, layer, exec) => {
    for (const problem of executorRuleProblems(exec)) {
      const own = isMap(layer) && layer[problem.key] !== undefined;
      add(problem.code, where, problem.message, own ? [...base, 'executor', problem.key] : [...base, 'executor']);
    }
  };
  if (isMap(model.executor)) report('', [], model.executor, effectiveExecutor(model));
  for (const [key, segment] of Object.entries(isMap(model.segments) ? model.segments : {})) {
    if (!isMap(segment) || !isMap(segment.executor) || !EXECUTOR_RULE_KEYS.some((name) => segment.executor[name] !== undefined)) continue;
    report(`segment ${key}`, ['segments', key], segment.executor, effectiveExecutor(model, key));
  }
  // The registry's: only with a reader of it (the pipeline service passes one).
  for (const problem of executorMcpRegistryProblems(model, context?.mcpServer)) add(problem.code, '', problem.message, problem.path);
}

const MAINTAINER_DEFAULTS = Object.freeze({ kind: 'spawned', relay: 'this', tools: true });
const sessionId = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * The maintainer's executor settings as written over its defaults (kind
 * spawned, this relay, the relay's tools), without the thresholds; null when
 * the pipeline names none. It inherits nothing from the pipeline's executor,
 * so an edit there never changes who the maintainer is.
 */
export function effectiveMaintainer(model) {
  const block = isMap(model) && isMap(model.maintainer) ? model.maintainer : null;
  if (!block) return null;
  const merged = { ...MAINTAINER_DEFAULTS };
  for (const [key, value] of Object.entries(block)) {
    if (MAINTAINER_THRESHOLD_KEYS.includes(key)) continue;
    if (value !== undefined && value !== null && value !== '') merged[key] = value;
  }
  return merged;
}

/** Why the maintainer cannot be used as written ([{ code, key, message }]); the value kinds are checked above. */
export function maintainerRuleProblems(model) {
  const exec = effectiveMaintainer(model);
  if (!exec) return [];
  const out = [];
  if (exec.tools === 'decision') {
    out.push({ code: 'maintainer_tools', key: 'tools', message: 'maintainer.tools: decision is refused: the maintainer must be able to act' });
  } else {
    for (const problem of executorRuleProblems(exec)) out.push({ ...problem, message: problem.message.replace(/^executor\./, 'maintainer.') });
  }
  if (exec.kind === 'permanent') {
    const own = sessionId(exec.session);
    if (!own) out.push({ code: 'property_missing', key: 'session', message: 'maintainer.session is required for kind permanent' });
    if (!isLocalRelay(exec.relay)) {
      out.push({ code: 'maintainer_relay', key: 'relay', message: 'maintainer.relay: a permanent maintainer on another relay is not built yet; name a session of this relay' });
    }
    if (own) {
      for (const [key, segment] of Object.entries(isMap(model.segments) ? model.segments : {})) {
        if (!isMap(segment) || !EXECUTOR_SEGMENT_TYPES.includes(segment.type)) continue;
        const step = effectiveExecutor(model, key);
        if (step.kind === 'permanent' && sessionId(step.session) === own) {
          out.push({ code: 'maintainer_is_executor', key: 'session', message: `maintainer.session is the executor of segment ${key}; the maintainer must be another session` });
        }
      }
    }
  }
  return out;
}

function checkMaintainerRules(model, add) {
  if (!isMap(model.maintainer)) {
    for (const [key, segment] of Object.entries(isMap(model.segments) ? model.segments : {})) {
      if (isMap(segment) && segment.type === 'maintainer_gate') add('maintainer_gate_unnamed', `segment ${key}`, 'a maintainer_gate needs the pipeline\'s maintainer: name one in maintainer:', ['segments', key]);
    }
    return;
  }
  for (const problem of maintainerRuleProblems(model)) {
    const own = model.maintainer[problem.key] !== undefined;
    add(problem.code, '', problem.message, own ? ['maintainer', problem.key] : ['maintainer']);
  }
}

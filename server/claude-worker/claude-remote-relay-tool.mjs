/**
 * The relay's `relay_tool` tool for the Claude worker, shaped as an SDK MCP
 * tool definition (`{ name, description, inputSchema, handler }`) so the
 * adapter can hand it to `createSdkMcpServer` next to the preview tool. On the
 * wire it is `mcp__relay__relay_tool`. Its zod comes with the installed SDK.
 */

import { loadAgentSdk } from '../agent-sdk-loader.mjs';

import {
  REMOTE_RELAY_ACTIONS,
  REMOTE_RELAY_IF_BUSY,
  REMOTE_RELAY_MODES,
  REMOTE_RELAY_PROJECT_LINK_KINDS,
  REMOTE_RELAY_PROJECT_VIEWS,
  REMOTE_RELAY_SESSION_SCOPES,
  REMOTE_RELAY_THINKING_DISPLAYS,
} from '../../shared/remote-relay-contract.mjs';
import { RELAY_ASK_URGENCIES } from '../../shared/relay-asks.mjs';
import { BROWSER_OP_NAMES } from '../../shared/browser-link-protocol.mjs';
import {
  REMOTE_RELAY_IMAGE_BACKGROUNDS,
  REMOTE_RELAY_IMAGE_OUTPUT_FORMATS,
  REMOTE_RELAY_PROMPT_EXTEND_MODES,
} from '../../shared/remote-relay-image-contract.mjs';
import {
  REMOTE_RELAY_CALL_FAILED,
  REMOTE_RELAY_TOOL_INPUT_SCHEMA,
  REMOTE_RELAY_TOOL_NAME,
  executeRemoteRelayTool,
  formatRemoteRelayToolResult,
  remoteRelayToolDescription,
} from '../../shared/remote-relay-tool-core.mjs';
import { REMOTE_RELAY_NOTIFY_ACTION, REMOTE_RELAY_NOTIFY_FORWARD_REPLY_DESCRIPTION, remoteRelayNotifyOffered } from '../../shared/remote-relay-notify.mjs';

// zod as the installed Claude SDK carries it: the tool schemas go to that SDK.
const { z } = await loadAgentSdk('claude');

const FIELDS = REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties;
const MILESTONE_ITEM = FIELDS.milestones.properties.add.items.properties;
const MILESTONE_UPDATE_ITEM = FIELDS.milestones.properties.update.items.properties;
const SLICE_ITEM = FIELDS.slices.properties.add.items.properties;
const MOVE_ITEM = FIELDS.slices.properties.move.items.properties;
const RELEASES = FIELDS.releases.properties;
const BACKFILL_ITEM = FIELDS.backfill.properties.slices.items.properties;

// A release part's fields, named for the agent and left unchecked: the relay
// checks their values (a null clears a field), as before they were listed.
function releasePart(schema) {
  const shape = {};
  for (const [key, property] of Object.entries(schema.properties || {})) {
    const field = z.unknown().optional();
    shape[key] = property.description ? field.describe(property.description) : field;
  }
  return z.looseObject(shape);
}

function text(field) {
  return z.string().optional().describe(FIELDS[field].description);
}

function choice(field, values) {
  return z.enum([...values]).optional().describe(FIELDS[field].description);
}

function number(field) {
  return z.number().optional().describe(FIELDS[field].description);
}

/**
 * The contract's JSON schema mirrored as a zod raw shape (the SDK's MCP layer
 * accepts zod only). Descriptions and enum values are read from the contract,
 * so the model sees the same field docs on every provider. Numeric bounds are
 * left off on purpose, as on the preview tool: the contract's validator clamps
 * wait_seconds / limit / last / max_chars instead of failing the call.
 */
export const REMOTE_RELAY_TOOL_ZOD_SHAPE = {
  action: z.enum([...REMOTE_RELAY_ACTIONS]).describe(FIELDS.action.description),
  relay: text('relay'),
  session: text('session'),
  text: text('text'),
  message_id: text('message_id'),
  wait_seconds: number('wait_seconds'),
  scope: choice('scope', REMOTE_RELAY_SESSION_SCOPES),
  query: text('query'),
  limit: number('limit'),
  cursor: text('cursor'),
  last: number('last'),
  before: text('before'),
  include_activity: z.boolean().optional().describe(FIELDS.include_activity.description),
  max_chars: number('max_chars'),
  // Free text: the worker outlives relay updates, the relay checks the id.
  provider: text('provider'),
  verbose: z.boolean().optional().describe(FIELDS.verbose.description),
  model: text('model'),
  cwd: text('cwd'),
  repo: text('repo'),
  branch: text('branch'),
  mode: choice('mode', REMOTE_RELAY_MODES),
  effort: text('effort'),
  title: text('title'),
  // The exceptions to the parity with the JSON schema: Claude may send null
  // for update_session's group (out of the group) and project (no project),
  // as "none" does on the providers whose strict schemas take a string only.
  group: z.string().nullable().optional().describe(FIELDS.group.description),
  auto_compact_window: number('auto_compact_window'),
  thinking_enabled: z.boolean().optional().describe(FIELDS.thinking_enabled.description),
  project: z.string().nullable().optional().describe(FIELDS.project.description),
  project_relay: text('project_relay'),
  slice: text('slice'),
  planOnly: z.boolean().optional().describe(FIELDS.planOnly.description),
  keepAwake: z.boolean().optional().describe(FIELDS.keepAwake.description),
  // A map of tool keys (true, false, null for the default) or "default"; the
  // contract's validator names an unknown key.
  tools: z.union([z.record(z.string(), z.boolean().nullable()), z.literal('default')]).optional().describe(FIELDS.tools.description),
  thinking_display: choice('thinking_display', REMOTE_RELAY_THINKING_DISPLAYS),
  // A list, or one path as text, which the contract takes as well.
  images: z.union([z.array(z.string()), z.string()]).optional().describe(FIELDS.images.description),
  // Loose like quiet_hours: the contract's validator checks the values per
  // provider and model family and names an unknown key; the fixed lists are
  // enums as in the JSON schema (remote-relay-image-contract.mjs).
  image: z.looseObject({
    size: z.string().optional().describe(FIELDS.image.properties.size.description),
    quality: z.string().optional().describe(FIELDS.image.properties.quality.description),
    count: z.number().optional().describe(FIELDS.image.properties.count.description),
    output_format: z.enum([...REMOTE_RELAY_IMAGE_OUTPUT_FORMATS]).optional().describe(FIELDS.image.properties.output_format.description),
    background: z.enum([...REMOTE_RELAY_IMAGE_BACKGROUNDS]).optional().describe(FIELDS.image.properties.background.description),
    prompt_extend_mode: z.enum([...REMOTE_RELAY_PROMPT_EXTEND_MODES]).optional().describe(FIELDS.image.properties.prompt_extend_mode.description),
    seed: z.number().optional().describe(FIELDS.image.properties.seed.description),
    // Free text: the target relay knows its presets and resolves the name.
    preset: z.string().optional().describe(FIELDS.image.properties.preset.description),
  }).optional().describe(FIELDS.image.description),
  question_id: text('question_id'),
  // ask: the contract's validator refuses a question or detail that is too
  // long, or more than eight options, with a message the model can act on.
  question: text('question'),
  options: z.array(z.string()).optional().describe(FIELDS.options.description),
  recommendation: text('recommendation'),
  detail: text('detail'),
  urgency: choice('urgency', RELAY_ASK_URGENCIES),
  stub: z.boolean().optional().describe(FIELDS.stub.description),
  answer: text('answer'),
  choices: z.array(z.string()).optional().describe(FIELDS.choices.description),
  if_busy: choice('if_busy', REMOTE_RELAY_IF_BUSY),
  sessions: z.array(z.string()).optional().describe(FIELDS.sessions.description),
  // Free text like effort: the relay checks the names and says which exist.
  events: z.array(z.string()).optional().describe(FIELDS.events.description),
  once: z.boolean().optional().describe(FIELDS.once.description),
  match: text('match'),
  stalled_minutes: number('stalled_minutes'),
  heartbeat_minutes: number('heartbeat_minutes'),
  digest_minutes: number('digest_minutes'),
  // Loose and every field optional: the contract's validator checks the
  // times and the zone and says what is wrong; an empty one is no option.
  quiet_hours: z.looseObject({
    from: z.string().optional().describe(FIELDS.quiet_hours.properties.from.description),
    to: z.string().optional().describe(FIELDS.quiet_hours.properties.to.description),
    tz: z.string().optional().describe(FIELDS.quiet_hours.properties.tz.description),
  }).optional().describe(FIELDS.quiet_hours.description),
  // A list, or the comma-separated text the contract takes as well.
  exclude: z.union([z.array(z.string()), z.string()]).optional().describe(FIELDS.exclude.description),
  subscription_id: text('subscription_id'),
  watcher: text('watcher'),
  from: text('from'),
  at: text('at'),
  every_minutes: number('every_minutes'),
  schedule_id: text('schedule_id'),
  ends_at: text('ends_at'),
  renew: z.boolean().optional().describe(FIELDS.renew.description),
  all: z.boolean().optional().describe(FIELDS.all.description),
  task_id: text('task_id'),
  lines: number('lines'),
  op: choice('op', BROWSER_OP_NAMES),
  tab: number('tab'),
  // Loose: the browser extension checks an op's arguments.
  args: z.looseObject({}).optional().describe(FIELDS.args.description),
  timeout_ms: number('timeout_ms'),
  browser_link: text('browser_link'),
  milestone: text('milestone'),
  after: text('after'),
  view: choice('view', REMOTE_RELAY_PROJECT_VIEWS),
  // Text: the contract's validator names a state it does not know.
  states: z.array(z.string()).optional().describe(FIELDS.states.description),
  create: z.boolean().optional().describe(FIELDS.create.description),
  propose: z.boolean().optional().describe(FIELDS.propose.description),
  name: text('name'),
  goal: text('goal'),
  // Loose like image: the contract's validator checks each item and names
  // the keys it does not take in `ignored`.
  milestones: z.looseObject({
    add: z.array(z.looseObject({
      key: z.string().optional().describe(MILESTONE_ITEM.key.description),
      title: z.string().optional().describe(MILESTONE_ITEM.title.description),
      goal: z.string().optional().describe(MILESTONE_ITEM.goal.description),
      after: z.string().optional().describe(MILESTONE_ITEM.after.description),
    })).optional().describe(FIELDS.milestones.properties.add.description),
    update: z.array(z.looseObject({
      milestone: z.string().optional().describe(MILESTONE_UPDATE_ITEM.milestone.description),
      key: z.string().optional().describe(MILESTONE_UPDATE_ITEM.key.description),
      title: z.string().optional().describe(MILESTONE_UPDATE_ITEM.title.description),
      goal: z.string().optional().describe(MILESTONE_UPDATE_ITEM.goal.description),
      version: z.number().optional().describe(MILESTONE_UPDATE_ITEM.version.description),
    })).optional().describe(FIELDS.milestones.properties.update.description),
    order: z.array(z.string()).optional().describe(FIELDS.milestones.properties.order.description),
    park: z.array(z.string()).optional().describe(FIELDS.milestones.properties.park.description),
    unpark: z.array(z.string()).optional().describe(FIELDS.milestones.properties.unpark.description),
  }).optional().describe(FIELDS.milestones.description),
  slices: z.looseObject({
    add: z.array(z.looseObject({
      milestone: z.string().optional().describe(SLICE_ITEM.milestone.description),
      key: z.string().optional().describe(SLICE_ITEM.key.description),
      title: z.string().optional().describe(SLICE_ITEM.title.description),
      notes: z.string().optional().describe(SLICE_ITEM.notes.description),
      spec_ref: z.string().optional().describe(SLICE_ITEM.spec_ref.description),
      depends_on: z.array(z.string()).optional().describe(SLICE_ITEM.depends_on.description),
      after: z.string().optional().describe(SLICE_ITEM.after.description),
      state: z.enum([...SLICE_ITEM.state.enum]).optional().describe(SLICE_ITEM.state.description),
      target_branch: z.string().optional().describe(SLICE_ITEM.target_branch.description),
    })).optional().describe(FIELDS.slices.properties.add.description),
    move: z.array(z.looseObject({
      slice: z.string().optional().describe(MOVE_ITEM.slice.description),
      milestone: z.string().optional().describe(MOVE_ITEM.milestone.description),
      after: z.string().optional().describe(MOVE_ITEM.after.description),
      version: z.number().optional().describe(MOVE_ITEM.version.description),
    })).optional().describe(FIELDS.slices.properties.move.description),
    milestone: z.string().optional().describe(FIELDS.slices.properties.milestone.description),
    order: z.array(z.string()).optional().describe(FIELDS.slices.properties.order.description),
  }).optional().describe(FIELDS.slices.description),
  backfill: z.looseObject({
    slices: z.array(z.looseObject({
      milestone: z.string().optional(),
      key: z.string().optional(),
      title: z.string().optional(),
      state: z.enum([...BACKFILL_ITEM.state.enum]).optional(),
      commit: z.string().optional().describe(BACKFILL_ITEM.commit.description),
      branch: z.string().optional(),
      note: z.string().optional(),
      target_branch: z.string().optional(),
    })).optional(),
  }).optional().describe(FIELDS.backfill.description),
  close_milestone: text('close_milestone'),
  // Loose like the rest: the relay checks the parts (remote-relay-project-args.mjs).
  releases: z.looseObject({
    add: z.array(releasePart(RELEASES.add.items)).optional().describe(RELEASES.add.description),
    update: z.array(releasePart(RELEASES.update.items)).optional(),
    put: z.array(releasePart(RELEASES.put.items)).optional().describe(RELEASES.put.description),
    remove: z.array(releasePart(RELEASES.remove.items)).optional().describe(RELEASES.remove.description),
    delete: z.array(z.string()).optional().describe(RELEASES.delete.description),
    close: releasePart(RELEASES.close).optional().describe(RELEASES.close.description),
    notes: releasePart(RELEASES.notes).optional().describe(RELEASES.notes.description),
  }).optional().describe(FIELDS.releases.description),
  // A slice's states and a pipeline's (update_pipeline), as in the JSON schema.
  state: choice('state', FIELDS.state.enum),
  note: text('note'),
  notes: text('notes'),
  append_note: text('append_note'),
  link: z.looseObject({
    kind: z.enum([...REMOTE_RELAY_PROJECT_LINK_KINDS]).optional().describe(FIELDS.link.properties.kind.description),
    ref: z.string().optional().describe(FIELDS.link.properties.ref.description),
    title: z.string().optional().describe(FIELDS.link.properties.title.description),
  }).optional().describe(FIELDS.link.description),
  merged: z.looseObject({
    commit: z.string().optional().describe(FIELDS.merged.properties.commit.description),
  }).optional().describe(FIELDS.merged.description),
  target_branch: z.string().nullable().optional().describe(FIELDS.target_branch.description),
  depends_on: z.array(z.string()).optional().describe(FIELDS.depends_on.description),
  commit: text('commit'),
  check_note: text('check_note'),
  version: number('version'),
  pipeline: text('pipeline'),
  rev: number('rev'),
  script: text('script'),
  delete: z.boolean().optional().describe(FIELDS.delete.description),
  revert: number('revert'),
  // Loose: the relay that keeps the pipeline checks the inputs and outputs
  // against its ports.
  inputs: z.looseObject({}).optional().describe(FIELDS.inputs.description),
  dedupe_key: text('dedupe_key'),
  run: text('run'),
  control: choice('control', FIELDS.control.enum),
  step: text('step'),
  segment: text('segment'),
  item: text('item'),
  controls: z.looseObject({}).optional().describe(FIELDS.controls.description),
  outcome: choice('outcome', FIELDS.outcome.enum),
  tags: z.looseObject({}).optional().describe(FIELDS.tags.description),
  create_group: text('create_group'),
  rename_group: text('rename_group'),
  outputs: z.looseObject({}).optional().describe(FIELDS.outputs.description),
  status: choice('status', FIELDS.status.enum),
  server: text('server'),
  config: z.looseObject({}).optional().describe(FIELDS.config.description),
  tools_hash: text('tools_hash'),
  value: text('value'),
  value_file: text('value_file'),
  description: text('description'),
};

// What the tool registers: the shape as a loose object. A raw shape becomes a
// strict-stripping object in the SDK's MCP layer, which would drop a key the
// schema lacks before the contract's validator could refuse it (create_session)
// or name it in `ignored` (the other actions). The loose object lets it through.
export const REMOTE_RELAY_TOOL_ZOD_SCHEMA = z.looseObject(REMOTE_RELAY_TOOL_ZOD_SHAPE);

// With notify offered (a relay where Telegram is set up): its action and forward_reply too.
function notifyZodSchema() {
  return z.looseObject({
    ...REMOTE_RELAY_TOOL_ZOD_SHAPE,
    action: z.enum([...REMOTE_RELAY_ACTIONS, REMOTE_RELAY_NOTIFY_ACTION]).describe(FIELDS.action.description),
    forward_reply: z.boolean().optional().describe(REMOTE_RELAY_NOTIFY_FORWARD_REPLY_DESCRIPTION),
  });
}

export function createRemoteRelayToolDefinition({ api, getConversationId = () => '', dbg = () => {}, notify = remoteRelayNotifyOffered() } = {}) {
  return {
    name: REMOTE_RELAY_TOOL_NAME,
    description: remoteRelayToolDescription({ notify }),
    inputSchema: notify ? notifyZodSchema() : REMOTE_RELAY_TOOL_ZOD_SCHEMA,
    // `extra.signal` is the MCP request's: the SDK aborts it when the CLI
    // cancels the call (a Stop interrupting the turn) or the process's MCP
    // transport closes, and the pending relay request goes with it.
    handler: async (args, extra) => {
      let result;
      try {
        result = await executeRemoteRelayTool(args, {
          api,
          conversationId: String(getConversationId() || ''),
          signal: extra?.signal || null,
        });
      } catch (error) {
        // A tool exception would surface as a failed MCP call and can abort
        // the turn; a refusal the model can read cannot.
        const message = error?.message || String(error);
        dbg('relay_tool failed', message);
        result = { ok: false, code: REMOTE_RELAY_CALL_FAILED, error: message };
      }
      return { content: [{ type: 'text', text: formatRemoteRelayToolResult(result) }] };
    },
  };
}

// What each segment type and each property does, in one or two plain
// sentences. The palette shows a type's text as its tooltip, the properties
// panel shows it under the segment's type and under each property's label.
// Keep these short; docs/pipelines.md has the details.

/** One text per segment type. */
export const SEGMENT_HELP = Object.freeze({
  agent: 'Sends its prompt to an AI session and waits for that session to report the outputs.',
  script: 'Runs a program on the relay (e.g. a test or build script) and reads its outputs from a file.',
  image: 'Asks an image model for pictures; the pictures become its outputs.',
  audio: 'Speaks its prompt with an OpenAI Realtime voice; the audio file becomes its output. One voice per step.',
  check: 'An AI session judges another step\'s work and answers ok or not, with findings. Not ok fails it, so its failure policy can send the work back.',
  owner_gate: 'Stops the run and asks you on a card; the option you pick decides where the run goes on.',
  branch: 'Picks one way on by a condition on its inputs (first rule that holds, else "else"). The other ways are skipped.',
  http: 'Makes one web request and gives back the status and the answer.',
  fanout: 'Repeats the steps after it once per item of a list (several at a time). Each repeat sees one item. Needs a join to collect the results.',
  join: 'Collects the results of every repeat of its fanout into lists, in item order.',
  pipeline: 'Runs another pipeline of this relay as a child run and gives back its outputs.',
  wait_control: 'Holds the run until one of the pipeline\'s switches has the value it waits for. Flipping the switch lets it on at once; it takes no step slot.',
  resources: 'Reads what this relay has free now: memory, CPUs, load, disk for a path, the GPU and its queue. With limits it also says whether that is enough, and why not.',
  pick: 'Chooses one of its inputs (candidates) after branches: a skipped or missing one is left out, the rest are filtered by "where" and ranked by "order by". Nothing left gives "none".',
});

/** The help for a segment type, or ''. */
export function segmentHelp(type) {
  return typeof type === 'string' && Object.hasOwn(SEGMENT_HELP, type) ? SEGMENT_HELP[type] : '';
}

/** One text per property, keyed `<scope>.<key>` as the properties panel names them. */
export const FIELD_HELP = Object.freeze({
  'pipeline.pipeline': 'The pipeline\'s key: its short name in runs, calls and tools.',
  'pipeline.title': 'A readable name shown in the list.',
  'pipeline.version': 'The file format version; always 1 for now.',
  'pipeline.executor': 'Which session does agent and check steps. Segments can override single settings.',
  'pipeline.run': 'How runs start, wait and work side by side.',
  'pipeline.limits': 'Caps on image spending.',
  'pipeline.triggers': 'What starts a run besides Run…: a schedule, a webhook or an event. Edit them in the Triggers tab.',
  'pipeline.inputs': 'What a run is given when it starts. Segments read them as inputs.<name>.',
  'pipeline.outputs': 'What a run gives back, each read from a segment\'s output (from: segment.port). Needed when another pipeline calls this one.',
  'pipeline.schemas': 'Named JSON schemas that ports can use as their type.',
  'pipeline.mirror': 'A file (relative to the working directory) that every saved revision is also written to. The relay never commits it. With a pipeline folder set (Settings → Security), the working directory must lie inside it.',
  'pipeline.project': 'Links runs to a project (and a milestone).',
  'pipeline.controls': 'Switches you flip on the relay: in the Pipelines list under the pipeline\'s row, and under its title when it is open. E.g. "maintenance window". Steps read them as controls.<key>; a wait_control step waits for one.',
  'pipeline.intro': 'Free text about the pipeline, kept after the header.',
  'pipeline.use': 'One line for agents: when to run this pipeline and which inputs to give. Shown in list_pipelines; at most 200 characters, plain text.',

  'executor.kind': 'temporary: a new session per step (or per run). spawned: a session the pipeline keeps and reuses. permanent: one of your existing sessions.',
  'executor.relay': 'Run the session on a paired relay instead of this one.',
  'executor.provider': 'The provider, as in New Chat. Empty means Copilot.',
  'executor.model': 'The model, as in New Chat. A step without a model fails.',
  'executor.effort': 'The reasoning effort, as in New Chat.',
  'executor.mode': 'The session mode, as in New Chat.',
  'executor.tools': 'true: the session has the relay\'s tools. false or decision: only the step_result tool (decision also treats earlier text as data).',
  'executor.cwd': 'The working directory. Takes placeholders; filled, it must lie inside the relay\'s pipeline folder (Settings → Security), or its workspace root when none is set.',
  'executor.title': 'The session\'s title.',
  'executor.group': 'The session group the session goes into.',
  'executor.auto_compact_window': 'How many tokens the session gathers before it compacts; 0 is the model\'s default.',
  'executor.scope': 'For temporary: step makes a new session per step, run one session per run.',
  'executor.session': 'For permanent: the id of the session that does the steps.',
  'executor.rotate_after_tokens': 'Replace a kept session with a fresh one once its context grows past this many tokens.',

  'run.autostart': 'Off: runs from triggers and agents wait until you start them.',
  'run.paused': 'On: holds the pipeline. Triggers make skipped runs, running runs stop at their next step.',
  'run.parallel': 'How many runs work at once. Further runs wait in line.',
  'run.queue_cap': 'How many runs may wait. When the line is full, new runs are skipped.',
  'run.max_steps': 'How many steps of one run work at once.',

  'limits.images_per_run': 'The most pictures one run may make.',
  'limits.image_spend_per_day_usd': 'The most this pipeline may spend on pictures per day, in US dollars.',
  'limits.audio_per_run': 'The most audio clips one run may make.',

  'project.key': 'The project the runs belong to.',
  'project.milestone': 'The milestone in that project.',

  'segment.inputs': 'Where each input comes from: a pipeline input (inputs.x) or another segment\'s output (segment.port). These are the wires on the canvas.',
  'segment.outputs': 'What the step gives back, by name and type. Later segments wire to them.',
  'segment.failure': 'What happens when the step fails: retry it, then send the work back to an earlier segment or skip the step, else ask you on a card.',
  'segment.executor': 'Settings that differ from the pipeline\'s executor for this segment only.',
  'segment.prompt': 'The text the step works from (the agent\'s prompt, the card\'s question). Takes placeholders like {{ inputs.x }}.',

  'failure.retries': 'How often the same segment runs again, with the error as feedback.',
  'failure.then': 'After the retries: the segment to send the work back to, or stop.',
  'failure.max_sendbacks': 'How often the work may be sent back before you are asked.',
  'failure.skip': 'After the retries: end the step as skipped instead of asking you. Its error is kept; what needs its outputs is skipped too. Not together with then.',

  'when_rule.if': 'A condition on an input, e.g. report.errors > 0.',
  'when_rule.then': 'The segment to go on with when the condition holds.',

  'segment.agent.timeout_minutes': 'How long the step may take. Without one, a step whose agent never reports waits forever.',
  'segment.script.command': 'A program on this relay and its arguments, one per row. Takes placeholders like {{ inputs.x }}. Use either this or script.',
  'segment.script.script': 'The name of one of this pipeline\'s own scripts. The step runs its newest revision. Use either this or command.',
  'segment.script.args': 'Arguments for the script, one per row. Takes placeholders like {{ inputs.x }}.',
  'segment.script.program': 'What runs the script: auto picks one from the file ending; or python, bash, node, powershell, cmd, or your own program as a list.',
  'segment.script.relay': 'Run the script on a paired relay instead of this one.',
  'segment.script.offline': 'With relay: skip makes the step skipped (not failed) when that relay is offline; its dependents are skipped too. Default fail.',
  'segment.script.needs': 'gpu: wait for the relay\'s single GPU slot, so GPU jobs run one at a time.',
  'segment.script.timeout_minutes': 'How long the script may run; default 24 hours.',
  'segment.image.preset': 'One of the relay\'s image presets; the fields below win over it.',
  'segment.image.size': 'The picture size, e.g. 1536x1024.',
  'segment.image.quality': 'The picture quality, e.g. high.',
  'segment.image.count': 'How many pictures to make.',
  'segment.image.timeout_minutes': 'How long the step may take.',
  'segment.audio.model': 'The OpenAI Realtime model, e.g. gpt-realtime-2.1-mini.',
  'segment.audio.voice': 'The voice, e.g. marin, cedar, coral or sage.',
  'segment.audio.format': 'wav, or pcm for raw 24 kHz 16-bit mono. Convert to mp3 or others with a script step.',
  'segment.audio.instructions': 'How to speak: tone, emotion, pace.',
  'segment.audio.speed': 'How fast to speak, 0.25 to 1.5 (1 is normal).',
  'segment.audio.timeout_minutes': 'How long the step may take.',
  'segment.check.executor_must_differ_from': 'The segment whose session may not do this check, so work is never judged by the session that made it.',
  'segment.check.on': 'Accepted, but routes nothing yet; use the failure policy to send work back.',
  'segment.check.timeout_minutes': 'How long the check may take.',
  'segment.owner_gate.options': 'The buttons on the card.',
  'segment.owner_gate.on': 'Which segment each button leads to. A button without one goes on along the wires and skips every routed segment.',
  'segment.branch.when': 'The rules, tried in order; the first that holds picks its segment.',
  'segment.branch.else': 'The segment when no rule holds. Without it the step fails.',
  'segment.branch.on': 'Routes by name.',
  'segment.http.method': 'GET, POST, PUT, PATCH, DELETE or HEAD.',
  'segment.http.url': 'The address. Takes placeholders and secrets.',
  'segment.http.headers': 'Request headers. Put credentials here, never in the URL.',
  'segment.http.body': 'What to send (not with GET or HEAD). Text as it is, anything else as JSON.',
  'segment.http.expect_status': 'The answer codes that count as success; default any 2xx.',
  'segment.http.request_timeout_seconds': 'How long one request may take.',
  'segment.http.allow_private': 'Allow addresses in private or local networks.',
  'segment.http.timeout_minutes': 'How long the step may take, retries included.',
  'segment.fanout.max_parallel': 'How many items are worked on at the same time.',
  'segment.fanout.max_items': 'The longest list it accepts.',
  'segment.join.fanout': 'The fanout whose repeats this join collects.',
  'segment.pipeline.pipeline': 'The key of the pipeline to run.',
  'segment.pipeline.relay': 'A paired relay: the pipeline of that key runs there, and its outputs come back here. That relay\'s owner must turn on "run pipeline scripts" for this relay. Leave it out to call a pipeline of this relay.',
  'segment.pipeline.offline': 'With relay: skip makes the step skipped (not failed) when that relay is offline; its dependents are skipped too. Default fail.',
  'segment.pipeline.timeout_minutes': 'How long the call may take; past it the child run is cancelled (on its relay too).',
  'segment.wait_control.control': 'The switch to wait for, by its key under controls.',
  'segment.wait_control.wait_for': 'The value that lets the run on: on or off.',
  'segment.resources.min_mem_mb': 'Enough only with at least this much free memory, in MB.',
  'segment.resources.min_disk_mb': 'Enough only with at least this much free disk at the path input, in MB.',
  'segment.resources.max_load': 'Enough only while the 1-minute load is at most this. Windows has no load, so it is not checked there.',
  'segment.resources.needs_gpu': 'Not checked by default: this relay does not detect a GPU yet, so gpu is none and this limit never makes enough false.',
  'segment.pick.where': 'A condition on each candidate\'s fields, as in a branch rule, e.g. mem_avail_mb >= 4000. Candidates where it does not hold are left out.',
  'segment.pick.order_by': 'A number field and asc or desc, e.g. mem_avail_mb desc. The first after ordering is chosen.',
  'segment.pick.prefer': 'Input names in the order that breaks ties; the others follow in input order.',

  'control.type': 'switch: on or off. Its value lives on the relay, not in the file.',
  'control.title': 'The label shown next to the switch.',
  'control.default': 'Kept in the file but not used: every switch starts off, also after its key is renamed, until someone turns it on.',
});

/** The help for property `key` in `scope`, or ''. */
export function fieldHelp(scope, key) {
  const id = `${scope}.${key}`;
  return Object.hasOwn(FIELD_HELP, id) ? FIELD_HELP[id] : '';
}

# Planned host maintenance

A relay's host needs a reboot now and then: a kernel update, new drivers, a
firmware step. A reboot in the middle of a turn or a build costs that work.
A pipeline can wait for the right moment instead: it holds the relay until
nothing works on it any more, reboots the host, and the relay takes up its
queue after the boot.

Two segment types do this: `relay_hold`, the gate, and `relay_reboot`, the
action. Both act on the relay the run is on, and never on a paired relay.

## The pipeline

```yaml
---
pipeline: night-maintenance
title: Reboot when idle
version: 1
segments:
  hold:
    type: relay_hold
    deadline_minutes: 120
    settle_seconds: 120
    lease_minutes: 10
  route:
    type: branch
    inputs: { idle: hold.idle }
    when:
      - if: "idle == true"
        then: reboot
    else: skipped
  reboot:
    type: relay_reboot
    inputs: { hold_id: hold.hold_id }
  skipped:
    type: owner_gate
    inputs: { reason: hold.reason }
    options: [ok]
---
```

The gate decides nothing but idle or not idle. What follows is the
pipeline's: the reboot, a card, another try the next night. Start the
pipeline by hand or with a schedule trigger (see
[Pipelines](pipelines.md)).

## While the relay is held

From the moment the gate starts until the hold ends:

- No prompt is handed to a session. Prompts stay queued, as they do while
  the relay waits for a queued restart, and go out when the hold ends.
- No pipeline step, run or schedule starts. Runs that are triggered are
  written and wait; a schedule that came due fires once after the hold.
- The gate's own run goes on, so the branch and the reboot behind it run.
- Work that is already running is not touched. The gate waits for it.

The app shows a banner: **Held for planned maintenance until idle, since
HH:MM, by pipeline night-maintenance**, with **Release now**. The owner's
release ends the hold at once, whatever the pipeline does, and the gate
gives `idle: false` with the reason `released by the owner`. The `oar`
command's token may release it too. No agent and no paired relay can.

`relay_info` and `list_relays` show the hold as `maintenanceHold`: null, or
`{ since, phase, until, by: { pipeline, run } }` with the phase `waiting`,
`idle` or `rebooting`.

## What counts as busy

The gate looks every `poll_seconds` (default 15) and writes each decision
into its step log, one line per blocker and per task it lets pass.

| Blocks | Notes |
| ------ | ----- |
| A running turn | In any session |
| A sub-agent in the background | Always |
| A background shell task | Unless it is a watcher, see below |
| A running step of another run | Script, agent, check, image, audio and http steps; steps that only wait (a card, a switch, a called pipeline) do not block by themselves |
| An open CI run | Also while the CI state is not known yet |
| The relay still starting | |
| The pipeline's own check | `busy_command`, see below |

Long-lived watchers do not block: a Monitor task never does, and a shell
task does not once it has run longer than `watcher_hours` (default 6)
while its session has no running turn.

When the relay's activity cannot be read, that counts as busy.

Idle must hold without a break for `settle_seconds` (default 120). A
blocker in between starts the count again.

### More to wait for: `busy_command`

`busy_command` names a program on the relay and its arguments. The gate
runs it at every look, the way a `script` segment runs its command, and
reads its outputs: `busy` (boolean) and `reason` (text, for the log). The
relay counts as busy unless the program ends well and says `busy: false`;
a check that fails or does not answer counts as busy.

```yaml
  hold:
    type: relay_hold
    busy_command: [python3, tools/host-busy.py]
```

Use it for what the relay cannot see: a lock another program holds, a
package update in progress, a backup.

## Properties, inputs and outputs

| Property | Value |
| -------- | ----- |
| `deadline_minutes` | 1–1440, default 60: how long the gate waits at most |
| `settle_seconds` | 0–3600, default 120 |
| `lease_minutes` | 1–60, default 10: how long the hold lasts after idle |
| `watcher_hours` | ≥ 0, default 6 |
| `poll_seconds` | 1–600, default 15 |
| `busy_command` | A list: the program and its arguments |

The inputs `deadline` (minutes from the gate's start, or an ISO time),
`settle_seconds`, `lease_minutes` and `watcher_hours` stand in for the
properties when they are wired.

| Output | Value |
| ------ | ----- |
| `idle` | `true`, or `false` |
| `reason` | Idle: how long it was idle. Not idle: `deadline:` and the last blockers, or `released by the owner` |
| `waited_s` | Seconds from the gate's start |
| `hold_id` | The key to the reboot; only with `idle: true` |

## The hold ends by itself

A relay never stays held with nobody awake. The hold ends

- at the deadline, when the relay did not become idle: the gate gives
  `idle: false` and the relay works on;
- `lease_minutes` after idle, when no reboot came;
- when the run ends, fails or is cancelled, or one of its steps fails;
- when the owner releases it;
- when the relay restarts: the hold is kept in memory only.

## The reboot

`relay_reboot` takes the gate's `hold_id` and refuses without a live hold
of its own run that has reached idle. Then the relay closes down cleanly,
as for a restart, and the host is rebooted with `systemctl reboot`; where
the relay's user may not do that, with `sudo -n systemctl reboot`. Allow
one of the two for the user the relay runs as, e.g. a polkit rule for
`org.freedesktop.login1.reboot`, or a sudoers line for exactly that
command. The command is fixed; no input reaches it.

`dry_run: true` checks everything and gives `rebooted: false`,
`dry_run: true` without a system call; the hold stays until its lease
ends. Use it to try a pipeline.

The reboot runs on Linux hosts. On another platform, or when the command
does not start, the step fails, the hold is released and the relay works
on.

A person or the `oar` command can call the same action with
`POST /api/relay/maintenance-hold/reboot` and `{ "hold_id": "…",
"dry_run": true }`.

After the boot the relay starts as after any restart: turns that were
queued go out, runs go on where they were, schedules that came due fire
once, and sessions whose turn was interrupted get the carry-on note.

## Who may do this

- Starting the gate is a pipeline's right: who may edit and run the
  pipeline decides, and the pipeline's card names a `busy_command` like a
  script. There is no route and no tool action that starts or extends a
  hold.
- A run that a paired relay started cannot hold or reboot this relay, and
  neither can a run that came from it: a pipeline it calls, or a run that
  an agent step's session or an event of it started. The gate and the
  reboot fail there, also when a run on that way can no longer be read.
- An agent's token reboots nothing by itself: the route takes it only from
  a session that works for the run that holds the relay, with that run's
  live `hold_id`.

# Actions

The action runner lets the sync daemon run commands you allowlist when triage suggests them:
for example, generate a report for a new transaction once you tap **Do it** on the alert. It
never runs anything that is not listed in your actions file, never passes text through a shell,
and asks first unless you opt an action in to auto.

It stays off until you create `khipu.actions.json`. With no file, triage sees no actions and
alerts carry no Do it button. The runner starts with the sync daemon: after creating the file,
restart the daemon (later edits are picked up without a restart).

- [How a run happens](#how-a-run-happens)
- [The actions file](#the-actions-file)
- [Parameters](#parameters)
- [Arguments and environment](#arguments-and-environment)
- [Result lines](#result-lines)
- [Policies and limits](#policies-and-limits)
- [Mapping a triage rule to an action](#mapping-a-triage-rule-to-an-action)
- [Commands](#commands)
- [Installing commands for a container deployment](#installing-commands-for-a-container-deployment)
- [Laptop actions](#laptop-actions)
- [Security model](#security-model)
- [Settings](#settings)
- [Troubleshooting](#troubleshooting)

## How a run happens

1. Triage marks a message important and suggests an action, with parameters taken from the
   message (a rule mapping) or chosen by the model from the list of enabled actions.
2. The action runner records the suggestion. For an `ask-first` action it waits: the notifier
   adds a **Do it** button to the alert (Telegram always; ntfy and Pushover only with
   `public_base_url` and `INGRESS_SIGNING_KEY`, see [NOTIFY.md](NOTIFY.md)). For an `auto`
   action whose suggestion came from a rule, it queues the run at once.
3. When you tap Do it, the approval is checked again (action still enabled, parameters still
   valid, approval not older than `approval_max_age_s`, same parameters as suggested, hourly
   limit, duplicates) and the run is queued.
4. The daemon runs queued runs one at a time: the command, its arguments built from the
   validated parameters, a private temporary working directory, a minimal environment and a
   timeout.
5. The run is recorded (status, exit code, duration, the last 2000 characters of output) and
   the result is sent back as a notification with the command's result link as its Open link.

Every suggestion, approval and command-line run leaves exactly one row in the run log
(`khipu action log`). A run never executes twice: a replayed approval, a second tap, or a
restart finds the existing row.

## The actions file

Start from [`khipu.actions.example.json`](../khipu.actions.example.json): copy it to
`khipu.actions.json` next to the archive database (or set `KHIPU_ACTIONS_CONFIG`). The file is
ignored by git. The daemon reloads it when it changes; an invalid edit is logged and the previous
version is kept. Check it with `khipu action check`.

Top level:

| Key | Meaning | Default |
|-----|---------|---------|
| `version` | Always `1` | required |
| `actions` | List of at most 100 actions | required |
| `$comment` | Free text, ignored | |

Each action:

| Key | Meaning | Default |
|-----|---------|---------|
| `id` | Lowercase letters, digits and `-`, starting with a letter, at most 64, unique | required |
| `description` | One line, 1 to 300 characters; shown to the triage model | required |
| `command` | Absolute path of the executable | required |
| `args` | Up to 32 argument templates; `${name}` is replaced by a parameter value | `[]` |
| `params` | Parameter schema, see [Parameters](#parameters) | no parameters |
| `policy` | `ask-first` or `auto` | `ask-first` |
| `auto_from` | For `auto`: `rule` (only rule suggestions run without a tap) or `any` | `rule` |
| `timeout_s` | 1 to 3600 seconds | `300` |
| `runs_on` | `server` (the daemon's host); `laptop` is reserved, see [Laptop actions](#laptop-actions) | `server` |
| `cwd` | Absolute working directory | a private temporary directory |
| `env` | Fixed environment variables for the command | `{}` |
| `env_passthrough` | Names of daemon environment variables passed through (never khipuchat secrets) | `[]` |
| `enabled` | `true` or `false` | required |
| `max_runs_per_hour` | 1 to 1000 runs queued per sliding hour | `6` |
| `dedupe_window_s` | Same action with the same parameters is skipped for this long (0 turns it off) | `600` |
| `approval_max_age_s` | An approval older than this is refused (60 to 86400) | `3600` |
| `offer_max_age_s` | A suggestion not approved within this time expires (300 to 604800) | `86400` |
| `report` | Result notifications: `all`, `failures` or `none` | `all` |
| `$comment` | Free text, ignored | |

## Parameters

`params` is a small subset of JSON Schema:

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["transaction_id"],
  "properties": {
    "transaction_id": { "type": "string", "pattern": "^[A-Za-z0-9-]{1,32}$" }
  }
}
```

- The root is `type: object` with `additionalProperties: false`, and `required` lists every
  property. At most 10 properties; names use lowercase letters, digits and `_`.
- `string` needs an `enum` or an anchored `pattern` (starting with `^`, ending with `$`), and
  takes `maxLength` (at most 256, the default). The pattern must match the whole value, even with
  alternation.
- `integer` and `number` take `minimum` and `maximum`; `boolean` takes nothing more.
- Every type takes a `description`. Nested objects and arrays are not supported.
- Values with control characters are refused. A value that would turn an argument into
  something starting with `-` is refused, so a parameter can never become a command option.

## Arguments and environment

- Each `args` entry is one argument. `${transaction_id}` inside it is replaced by the value; the
  value is never split, so `["--id", "${transaction_id}"]` always gives exactly two arguments.
- The command also gets every parameter as `KHIPU_PARAM_<NAME>` (upper case), plus
  `KHIPU_RUN_ID` and `KHIPU_ACTION_ID`.
- The environment is minimal: `PATH` (`/usr/local/bin:/usr/bin:/bin`, plus `/opt/homebrew/bin`
  on macOS), `HOME`, `LANG`, `TZ` when set, `TMPDIR` (the private temporary directory), the
  action's `env`, and its `env_passthrough` names. The daemon's own settings and secrets are not
  there.
- Without `cwd`, the command runs in a fresh private temporary directory that is removed after
  the run.

## Result lines

A command reports its result by printing, on standard output:

```
KHIPU_RESULT_URL=https://reports.example/adv/T-123
KHIPU_RESULT_SUMMARY=ADV report ready for T-123
```

The last valid line of each wins. The link must be `https` without credentials; it becomes the
Open link of the result notification. The summary is cut to 200 characters and shown in the
notification. Exit code 0 means success; anything else is a failure. Nothing else from the output
leaves the run log.

## Policies and limits

- `ask-first` (the default): every suggestion waits for Do it, `khipu action approve`, or
  expires after `offer_max_age_s`.
- `auto`: a suggestion from a triage rule (or a rule fallback) runs without a tap. A suggestion
  chosen by the model still asks first unless the action has `"auto_from": "any"`.
  `KHIPU_ACTIONS_AUTO=0` makes every action ask first.
- Before a run is queued: the action must be enabled, the parameters valid, the approval recent,
  the hourly limit not reached, and no identical run queued, running or done within
  `dedupe_window_s`.
- One run at a time per host. A command past `timeout_s` is stopped with everything it started.
- When the daemon stops, the running command is stopped and recorded as interrupted; it is never
  re-run by itself. A single pass (`khipu sync all --once`) gives pending runs up to 120 seconds,
  then stops a command that is still running the same way.
- Finished runs are kept `KHIPU_ACTIONS_RETENTION_DAYS` days (default 90).

## Mapping a triage rule to an action

A triage rule can suggest an action and fill its parameters from named regex groups (see
[TRIAGE.md](TRIAGE.md)). The parameter names must match the action's schema:

```json
{
  "id": "expedition-transactions",
  "match": { "platform": "slack", "chat": "#08-expedition", "regex": "transaction (?<tx>T-\\d+)" },
  "policy": "llm",
  "urgency": "high",
  "action": { "id": "adv-report", "params": { "transaction_id": "${tx}" } }
}
```

The triage and actions example files both name this parameter `transaction_id`; if you rename it,
rename it in both. `khipu triage test --rules` warns about actions that are not enabled here.

## Commands

| Command | What it does |
|---------|--------------|
| `khipu action check` | Validates the file with the current deployment profile, lists every problem, and checks that each enabled command exists and is executable on this host. Exit 1 on any problem |
| `khipu action list` | Each action with its policy, effective auto state, host, enabled state and parameters |
| `khipu action log [--action <id>] [--status <status>] [--limit <n>]` | Recent runs, newest first |
| `khipu action show <run id>` | One run in full, with its output excerpts |
| `khipu action run <id> --param name=value ...` | Runs it now with the same checks and limits, prints the outcome, and queues the result notification. Refuses while another run is in progress; `--queue` hands it to the daemon instead |
| `khipu action run <id> --param name=value ... --dry-run` | Prints the command, arguments and parameter environment; runs and records nothing |
| `khipu action approve <run id>` | Approves a run awaiting approval (queues it) |
| `khipu action cancel <run id>` | Cancels a run awaiting approval or queued |

`--param` values are read by the declared type: `n=3` for an integer, `flag=true` for a
boolean.

## Installing commands for a container deployment

On the server profile the daemon runs in the container as the `node` user. A command must exist
inside the container and be executable by that user: either in the image, or under
`/app/data/actions/` on the data volume (the example uses `/app/data/actions/adv-report`). Run
`khipu action check` inside the container after installing it.

## Laptop actions

`"runs_on": "laptop"` is reserved for commands that only exist on your Mac, picked up by a small
agent there. That part is not built yet: on a server profile an enabled laptop action is refused
by `khipu action check`, and `KHIPU_ACTIONS_LAPTOP=1` is ignored with a warning. When khipuchat
runs locally on the Mac (local profile), laptop actions run in the local daemon like server
actions.

## Security model

- Only actions in your file can run. Triage and the model can only suggest an action id and
  parameters; the runner checks both against your file at suggestion time, approval time, and
  again right before it runs.
- No shell: the command is started directly with its argument list, so quotes, `;`, `|` or `$()`
  in a value are just characters. Parameter values must match their schema and can never start an
  argument with `-`.
- Approvals come only from the notifier's signed Do it links or Telegram button, or from you at
  the command line. An approval runs only the suggestion it was made for (same action, same
  parameters), at most once, and only while it is recent.
- The command gets no khipuchat settings or secrets: `env_passthrough` refuses secret and
  credential names (and any `*_FILE`, `KHIPU_*`, `INGRESS_*` name).
- Logs and notifications never contain parameter values or command output: logs carry the run
  id, action, status and reason; notifications carry fixed phrases, parameter names, the
  command's own summary line and its link. The full output tail stays in the run log, readable
  with `khipu action show`.
- Commands are stopped at their timeout with their whole process group.
- A command never outlives the daemon that started it for long, and a restart never kills a
  process it did not start (see below).

## If the daemon dies while a command runs

The daemon runs each command in its own process group. If the daemon is killed (a crash, an
out-of-memory kill, `kill -9`, or the supervisor restarting it), two layers stop the command:

1. **Watchdog.** Next to each command the daemon starts a tiny watchdog process (a second
   `node`, in its own session) and keeps a pipe open to it. When the daemon dies, the kernel
   closes that pipe; the watchdog sends `SIGTERM` to the command's group, then `SIGKILL` after
   5 seconds. When the run ends normally the daemon tells the watchdog so and it exits. It also
   exits by itself within a second of the command's group being gone, so in practice it never
   signals a process group id that was handed to another program later (that would need the id
   to be reused and the daemon to die within that second). If the watchdog cannot start (for
   example the `node` binary was removed by an upgrade), the command runs without it and the
   daemon logs nothing worse; the restart check below is then the only layer.
2. **Restart check.** The daemon records each command's process group and its leader's start
   identity in the run log (`proc_pgid`, `proc_start`). On the next start it looks at runs still
   marked running by an earlier or dead daemon on the same host. It stops the recorded group only
   when the leader is still the same process (same pid and same start time), then marks the run
   `interrupted (daemon_restart)` with one of these details:
   - `command stopped`, or `command killed after the grace period` when it ignored `SIGTERM`;
   - `command had already ended` (for example the watchdog already stopped it, or it finished
     just before the crash; its result is lost);
   - `process id reused, nothing stopped`: another program now has that pid;
   - `command group left without its leader, not stopped`: the command exited but a child it
     started still runs; nothing proves that group is still ours, so it is left alone (look with
     `ps -o pid,pgid,command -g <pgid>` and stop it yourself);
   - `no process recorded`: the crash came within milliseconds of the start, the process could
     not be identified (a `ps` failure, or on a platform other than macOS and Linux), or the run
     is older than this check.

   A run is never started again automatically. When two daemons start at the same time, only one
   takes each run over. A run of another daemon on this host that is still marked running 60
   seconds past its timeout gets the same check and is recorded `interrupted (lost)`. Runs of
   other hosts or containers are never signalled: their process ids mean nothing here.

What is covered where:

| Situation | macOS | Linux and the container |
|-----------|-------|-------------------------|
| Daemon crash, `kill -9`, out-of-memory kill of the daemon only | watchdog sends SIGTERM at once, SIGKILL 5 s later | same |
| Watchdog killed too (`pkill -9 node`, both killed by the OOM killer) | next start stops it after checking its identity | same |
| Machine reboot, container stop or restart | everything stops with it; the next start records the run | same |
| A command, or a child of it, that leaves its process group (`setsid`, a daemonizing double fork, shell job control such as `set -m` or `bash -i`) | not covered, never stopped | not covered |
| A container whose PID 1 does not reap orphans (no `init: true` or tini) | n/a | after a crash the command's leader can stay a zombie: the restart check reports `command group left without its leader, not stopped` |
| `khipu action run` in the foreground, the CLI killed | watchdog | watchdog |

Process identity comes from `/bin/ps` (start time to the second, UTC) on macOS and from `/proc`
(boot id, pid namespace and start time in clock ticks) on Linux. Linux's parent-death signal
(`PR_SET_PDEATHSIG`) is not used: Node cannot set it without a native module, and the watchdog
works the same on both systems.

## Settings

| Setting | Meaning | Default |
|---------|---------|---------|
| `KHIPU_ACTIONS` | `0` turns the runner off even with a config file | on |
| `KHIPU_ACTIONS_CONFIG` | Config file path | `khipu.actions.json` next to the archive |
| `KHIPU_ACTIONS_AUTO` | `0` makes every action ask first | on |
| `KHIPU_ACTIONS_POLL_MS` | Check interval, 1000 to 60000 | `5000` |
| `KHIPU_ACTIONS_RETENTION_DAYS` | Days finished runs are kept, 1 to 3650 | `90` |
| `KHIPU_ACTIONS_LAPTOP` | Reserved for laptop execution; ignored for now | `0` |
| `KHIPU_ACTIONS_LAPTOP_CLAIM_TTL_S` | Seconds a laptop run waits for the agent, 60 to 86400 | `3600` |

## Troubleshooting

- The daemon log says `[actions] disabled (no config at ...)`: create the file, or set
  `KHIPU_ACTIONS_CONFIG`.
- `[actions] disabled (invalid config at ...)`: run `khipu action check` for the problems.
- No Do it button: the action runner must be running in the daemon (restart it after creating
  the file), the action must be enabled and `ask-first` for that suggestion, the parameters must
  be valid, and ntfy or Pushover need `public_base_url` and `INGRESS_SIGNING_KEY` in the
  notifier config.
- A Do it tapped after `offer_max_age_s` is refused as expired and reported.
- A run is `rejected (rate_limited)` or `skipped (duplicate)`: see `khipu action show <id>` and
  the limits above.
- `[actions] run <id> left running by an earlier daemon: ...`: the daemon restarted while that run
  executed; the detail says whether its command was stopped (see "If the daemon dies while a
  command runs").

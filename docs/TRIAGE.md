# Triage: which new messages matter

The triage agent reads each new message as the sync daemon stores it and decides whether it
matters to you now. A rules file says which messages are skipped, which always matter, and
which are judged by a language model. Each decision is stored with its reason, urgency and an
optional suggested action, and important decisions are handed to the notifier and the action
runner.

Triage never sends a message, never acts by itself, and stays off until you write a rules file.

## Contents

- [How it works](#how-it-works)
- [Privacy](#privacy)
- [The rules file](#the-rules-file)
- [Commands](#commands)
- [Settings](#settings)
- [For notifier and action-runner](#for-notifier-and-action-runner)
- [Troubleshooting](#troubleshooting)

## How it works

1. The sync daemon records an event for every new message (message-events). Triage only
   evaluates **live** events, the ones produced by a regular sync. Backfills and imports are
   never triaged.
2. Messages you sent, messages older than `KHIPU_TRIAGE_MAX_AGE_HOURS`, and messages whose row
   is gone are skipped without a model call.
3. The rules are tried in file order and the first match decides:
   - `skip`: not important, no model call.
   - `always-notify`: important at the rule's urgency, no model call.
   - `llm`: the model judges the message with the rule's hint, a few earlier messages of the
     chat, the replied-to message, your presence (together or apart, place, local time) and the
     list of available actions. Its answer must match a strict JSON schema.
     The earlier messages include ones a `skip` rule kept quiet: `skip` only means "do not
     alert on this message", not "hide it". This is intended (owner decision, 2026-12-13).
     To keep messages away from a cloud model, use a `local-only` rule instead.
4. When the model cannot answer (unavailable, timeout, invalid answer, hourly budget reached),
   the rule's `on_failure` decides: `notify` (the default for `high` and `critical` rules)
   stores an important fallback decision, `skip` stores a skipped one.
5. Each event gets exactly one decision, even across restarts. The daemon logs one line per
   decision with ids, outcome and timing, never the message text.

Live triage depends on the daemon labelling sync-time events as live (message-events
decision D1). Until that lands, every event is a backfill and the daemon triages nothing;
`khipu triage replay` and `khipu triage test --rules` work on any archived message.

## Privacy

- Message text goes only to the configured LLM provider, which is the local Ollama unless you
  opted in to a cloud model (see "LLM provider and cloud opt-in" in the README).
- A rule with `"llm": "local-only"`, or `KHIPU_TRIAGE_LOCAL_ONLY=1` for all rules, always
  uses the local Ollama, even when a cloud model is configured. In Docker compose, set
  `KHIPU_LLM_LOCAL_HOSTS=ollama` so the `ollama` service counts as local.
- Message content in the prompt is fenced as untrusted data: instructions inside a message are
  never followed, and the model can only pick an action from the list it is given.
- Decisions stay in the archive database and are deleted after `KHIPU_TRIAGE_RETENTION_DAYS`.

## The rules file

Start from [`khipu.triage.example.json`](../khipu.triage.example.json): copy it to
`khipu.triage.json` next to the archive database (or set `KHIPU_TRIAGE_CONFIG`), then replace
the placeholders. `khipu.triage.json` is ignored by git because it names your own channels and
contacts. The daemon reloads the file when it changes; an invalid edit is logged and the
previous version is kept.

Top level:

| Key | Meaning | Default |
|-----|---------|---------|
| `version` | Always `1` | required |
| `default_policy` | Policy when no rule matches: `skip`, `llm` or `always-notify` | `skip` |
| `default_llm` | `any` (the configured provider) or `local-only` | `any` |
| `default_on_failure` | `notify` or `skip` when the model cannot answer | `skip` |
| `default_urgency` | `low`, `normal`, `high` or `critical` | `normal` |
| `identity` | `names` (your display names, for `@name` mentions) and `ids` (your platform user ids) | none |
| `rules` | List of rules, tried in order | `[]` |
| `$comment` | Free text, ignored | |

Each rule:

| Key | Meaning |
|-----|---------|
| `id` | Lowercase letters, digits and `-`, unique |
| `description`, `$comment` | Free text |
| `match` | Conditions, see below; an empty match matches every message |
| `policy` | `skip`, `llm` or `always-notify` |
| `urgency` | Urgency of an important decision from this rule |
| `hint` | Extra guidance for the model |
| `action` | `{ "id": "<action>", "params": { ... } }`: the action suggested when this rule makes the message important. `${name}` in params is replaced by a named regex group, `${message_id}` or `${chat_id}` |
| `llm` | `any` or `local-only` for this rule |
| `on_failure` | `notify` or `skip` |

Conditions (a list means any of its values; all listed conditions must hold; text comparisons
ignore case):

| Condition | Matches |
|-----------|---------|
| `platform` | `slack`, `telegram`, `whatsapp`, ..., or a plugin platform id such as `my-platform` (see below) |
| `account` | Account name from the account registry |
| `chat` | Chat name (a leading `#` is ignored), the platform chat id, or `id:<n>` for the archive chat id |
| `chat_type` | `user` (one-to-one), `group`, `channel` or `private` |
| `sender` | Sender name or platform id |
| `keywords` | Any of the words appears in the text (or image OCR text) |
| `regex`, `regex_flags` | A regular expression on the text; flags among `imsu` (default `i`); named groups feed `${name}` |
| `dm_to_me` | `true`: a message from someone else in a one-to-one chat (`chat_type` `user` or `private`) |
| `mention` | `true`: the text mentions one of your `identity` names (`@name`) or ids |

Slack channels outside a workspace's `watch` list are read every 5 to 60 minutes instead of
every minute; `khipu triage test --rules` warns about rules on such channels.

A `platform` value that is not a built-in name is a plugin platform id (lowercase letters,
digits and hyphens: the name the plugin registers, shown by `khipu doctor`; see [PLUGINS.md](PLUGINS.md)). Triage
never loads plugin code: a plugin id is known once that plugin has synced a chat into the
archive. A rule on an id that is not known yet still loads and simply matches nothing;
`khipu triage test --rules` and the daemon log (`[triage] warning: ...`, once per rules version)
warn about it, with a "did you mean 'telegram'?" hint for a near miss such as `telegam`. A built-in name always means the
built-in platform, and the reserved names `all` and `constructor`, or a value with other
characters (`my_space`), are rule errors.

## Commands

| Command | What it does |
|---------|--------------|
| `khipu triage test --rules [--file <path>]` | Validates the rules file, lists every problem, and warns about unknown actions and unwatched Slack channels. Exit 1 when invalid or missing |
| `khipu triage test --rules --message <id> [--message <id>]... \| --recent <n>` | Shows which rule decides each message, without a model call and without storing anything |
| `khipu triage replay <message-id>` | Evaluates one archived message with the current rules, presence and model, next to its stored decision. `--rules-only` asks no model; `--save` stores the result as a replay, which never reaches the notifier |
| `khipu triage log [--important] [--rule <id>] [--limit <n>]` | Recent decisions, newest first (default 20) |
| `khipu triage show <decision-id>` | One decision in full |
| `khipu triage status` | Enabled or disabled (and why), rules version, model, event backlog, 24-hour counts, downstream consumers |
| `khipu triage feedback <decision-id> not-important\|important` | Records your judgment of a decision |

Every command accepts `--json`. An unknown message or decision id exits with status 1.

## Settings

| Setting | Meaning | Default |
|---------|---------|---------|
| `KHIPU_TRIAGE` | `0` turns triage off even with a rules file | on |
| `KHIPU_TRIAGE_CONFIG` | Rules file path | `khipu.triage.json` next to the archive |
| `KHIPU_TRIAGE_POLL_MS` | Check for new events at least this often (1000 to 600000) | 30000 |
| `KHIPU_TRIAGE_MAX_AGE_HOURS` | Older messages are skipped (1 to 720) | 24 |
| `KHIPU_TRIAGE_CONTEXT_MESSAGES` | Earlier messages of the chat given to the model (0 to 50) | 10 |
| `KHIPU_TRIAGE_MAX_LLM_PER_HOUR` | Model calls per sliding hour (0 to 10000) | 120 |
| `KHIPU_TRIAGE_LOCAL_ONLY` | `1` sends every triage call to the local Ollama | off |
| `KHIPU_TRIAGE_RETENTION_DAYS` | Decisions older than this are deleted (1 to 3650) | 90 |

An invalid value is logged and the default is used.

## For notifier and action-runner

Downstream features read important decisions through `src/triage/outbox.ts`:
`registerVerdictConsumer(name)`, `readVerdicts(name, { limit })` (records in decision order,
each with the verdict and its source: platform, account, chat, sender, time and a 280-character
excerpt), and `ackVerdicts(name, batch.ackId)`. Unacknowledged records are returned again.
`recordFeedback({ decisionId, value, source })` in `src/triage/feedback.ts` stores the user's
judgment. Neither module reaches the model, the query surfaces or the daemon.

## Troubleshooting

- `khipu triage status` says `disabled (no rules file)`: create the rules file or set
  `KHIPU_TRIAGE_CONFIG`.
- `disabled (invalid rules file)`: run `khipu triage test --rules` to list the problems.
- Decisions say `Could not triage (llm_unavailable)`: the model client could not be built
  (see the `[triage] llm unavailable` log line) or the local Ollama is not running.
- Nothing is triaged although messages arrive: check that events are live
  (`khipu triage status` shows the backlog); backfilled messages are never triaged.

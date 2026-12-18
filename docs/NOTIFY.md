# Notifications: alerts for important messages

The notifier tells you when a message matters. It reads the important decisions of the
[triage agent](TRIAGE.md) and account problems from the sync daemon, chooses a channel from
the urgency and from where you are (laptop and phone together or apart, see
[presence](PRESENCE.md)), and sends a short alert through ntfy, Pushover or a Telegram bot.
Each alert can carry buttons: **Open** jumps to the message, **Not important** teaches triage,
and **Do it** approves a suggested action when the action runner offers one.

The notifier runs inside the sync daemon and stays off until you write a configuration file.
It never sends a message on your behalf, and it never uses your Telegram sync session.

## Contents

- [How it works](#how-it-works)
- [Privacy: what leaves the machine](#privacy-what-leaves-the-machine)
- [ntfy](#ntfy)
- [Pushover](#pushover)
- [Telegram bot](#telegram-bot)
- [Configuration file](#configuration-file)
- [Callback links](#callback-links)
- [Trying it: khipu notify test](#trying-it-khipu-notify-test)
- [Commands](#commands)
- [Settings](#settings)
- [For action-runner: approvals](#for-action-runner-approvals)
- [Troubleshooting](#troubleshooting)

## How it works

Every few seconds (`KHIPU_NOTIFY_POLL_MS`, default 5000) the notifier:

1. reads new important decisions from the triage feed as consumer `notifier` (a decision older
   than `stale_after_s`, default 6 hours, is recorded as suppressed and never sent);
2. reads the presence snapshot once (together, apart or unknown; an error counts as unknown);
3. releases held alerts whose time has come, alone or as one summary;
4. gates new alerts: a duplicate within `dedupe_window_s` is suppressed, quiet hours hold
   everything but critical alerts, more than `burst_max` alerts from one chat within
   `burst_window_s` are held and summarized, and more than `hourly_limit` non-critical alerts
   per hour are held;
5. sends up to 10 alerts, critical first, along the route for their urgency and presence.

A target that fails with a temporary error (network, timeout, 5xx, 429) is retried after 15 s
and 60 s; after 3 attempts, or after a permanent error, the next target of the route is tried.
When every target failed, the alert is marked failed and `khipu notify status` shows it.

Account problems (needs re-auth, restricted, misconfigured) become high-urgency system alerts
with the command that fixes them, for example `khipu slack login --account work`; a low
"healthy again" alert follows when the account works again (`notify_resolved`).

## Privacy: what leaves the machine

An alert has a title (urgency prefix, chat, platform and account) and a body (sender and triage
summary, the reason, and at `full` level a message excerpt of at most 280 characters). The
redaction level decides how much of it reaches the provider:

| Level | Title | Body |
|---|---|---|
| `full` | chat, platform, account | sender and summary, reason, suggested action, excerpt |
| `standard` (default) | chat, platform, account | sender and summary, reason, suggested action |
| `minimal` | "Important message" | platform and urgency only, plus "Open the link for details" |

Patterns in `redaction.patterns` (regular expressions) replace matches with `[redacted]` in
every field before anything is sent. Each target can set its own level.

What each relay sees:

- **ntfy**: the server you publish to stores the title, body and button URLs for its cache
  period (turn caching off per target with `"cache": false`). With a self-hosted server and
  the iOS app, the server sends only a poll request to ntfy.sh for the push (see below).
- **Pushover**: Pushover's servers and Apple's push service carry the title, body and link.
- **Telegram**: Telegram's servers store the message in the bot chat. Use `minimal` for this
  target if you do not want message details there.

Log lines and `khipu notify log` show ids, statuses, targets and outcomes, never message text
(add `--text` to see what was sent). Credentials are reported as set or missing, never shown.

## ntfy

[ntfy](https://ntfy.sh) publishes to a topic; every device subscribed to that topic gets the
alert. Use one topic per device (laptop, phone) so routes can choose between them.

- **Server**: the public `https://ntfy.sh` or your own server. Anyone who knows a topic name on
  a public server can read it, so pick long random topic names, for example
  `khipu-phone-` followed by `openssl rand -hex 8`.
- **Access token**: with access control on your server, create a token for publishing and set
  `NTFY_TOKEN` (or `NTFY_TOKEN_FILE`). The same token is used for every ntfy target.
- **iOS app**: iOS push goes through Apple. With a self-hosted server, set
  `upstream-base-url: "https://ntfy.sh"` in the server config: the server then sends only a
  poll request to ntfy.sh (a message id and a hashed topic), and the app fetches the text from
  your server. Without it, the iOS app only shows alerts while it is open.
- **Buttons**: ntfy shows Open, Do it and Not important as notification actions. Not important
  and Do it are POST requests to your ingress (see [callback links](#callback-links)); tapping
  the notification itself opens the response page.

## Pushover

[Pushover](https://pushover.net) is the channel for critical alerts: priority 2 (emergency)
repeats until you acknowledge it.

- Create an application on the Pushover site and set `PUSHOVER_APP_TOKEN`; set
  `PUSHOVER_USER_KEY` to your user key (both also accept `_FILE`).
- **iOS Do Not Disturb**: open the Pushover app's settings and allow **Critical Alerts**, so
  emergency alerts sound even in Do Not Disturb or Focus.
- Critical alerts repeat every `emergency.retry_s` seconds (default 60, at least 30) until
  acknowledged or `emergency.expire_s` (default 1800, at most 10800) has passed. The notifier
  polls the receipt every 30 s, records your acknowledgment, and cancels the repeats when you
  answer through another button.
- Pushover's monthly message quota is per application. When it runs out, Pushover answers 429
  and the notifier moves to the next target of the route; a log line warns once a day when
  fewer than 100 messages are left.
- Pushover shows one link: the response page when callback links are on, else Open.

## Telegram bot

A Telegram bot of your own carries alerts to a Telegram chat. It is separate from the account
khipuchat syncs: the notifier never sends through your Telegram session, so alerts cannot be
mistaken for messages you wrote, and a problem with the sync session does not stop alerts.

1. In Telegram, talk to **@BotFather**, send `/newbot`, and keep the token it gives you as
   `TELEGRAM_NOTIFY_BOT_TOKEN` (or `TELEGRAM_NOTIFY_BOT_TOKEN_FILE`).
2. Open a chat with your bot and send it any message.
3. Find the chat id: open
   `https://api.telegram.org/bot<token>/getUpdates` in a browser and read `message.chat.id`.
   Do this before the notifier uses the bot (or with the sync daemon stopped): once it polls,
   it consumes the updates, and Telegram refuses a second poller while the first one waits.
   A private chat id is a positive number; a group id is negative.
4. Put the chat id in the target. In a private chat only you can press the buttons; for a group
   list the allowed user ids in `allowed_user_ids`.

Button presses reach the notifier by long polling, so the bot needs no public address. Do not
set a webhook on this bot: Telegram refuses polling while a webhook is set, and the notifier
logs that once.

## Configuration file

The file is `khipu.notify.json` next to the archive (or the path in `KHIPU_NOTIFY_CONFIG`).
Without it the notifier stays off. An invalid file keeps it off and logs every problem with its
path; `khipu notify status` prints them too.

This example covers the expedition scenario: laptop and phone ntfy topics, Pushover for
critical alerts, the Telegram bot as fallback at `minimal` level, quiet hours from 22:30 to
07:30 in the time zone of the presence snapshot, and collapse limits.

```json
{
  "version": 1,
  "public_base_url": "https://khipu.example.com",
  "targets": {
    "laptop": { "channel": "ntfy", "server": "https://ntfy.example.com", "topic": "khipu-laptop-7d3f9a2c51e0b864" },
    "phone": { "channel": "ntfy", "server": "https://ntfy.example.com", "topic": "khipu-phone-0c94e7b2a6d13f58" },
    "pager": { "channel": "pushover", "emergency": { "retry_s": 60, "expire_s": 1800 } },
    "bot": { "channel": "telegram", "chat_id": "123456789", "redaction": "minimal" }
  },
  "routing": {
    "critical": ["pager", "phone", "bot"],
    "default": {
      "together": ["laptop", "bot"],
      "apart": ["phone", "bot"],
      "unknown": ["phone", "laptop", "bot"]
    },
    "by_urgency": {
      "low": { "together": ["laptop"], "apart": ["laptop"], "unknown": ["laptop"] }
    }
  },
  "quiet_hours": { "start": "22:30", "end": "07:30", "days": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], "timezone": "presence" },
  "collapse": { "dedupe_window_s": 600, "burst_window_s": 300, "burst_max": 2, "hourly_limit": 20 },
  "redaction": { "default": "standard", "patterns": ["\\b\\d{12,19}\\b", { "pattern": "password[:=]\\S+", "flags": "i" }] },
  "callback_ttl_s": 86400,
  "stale_after_s": 21600,
  "system_alerts": { "statuses": ["needs_reauth", "restricted", "misconfigured"], "urgency": "high", "notify_resolved": true },
  "open_links": { "telegram": "tg://openmessage?chat_id={chat_external_id}&message_id={message_external_id}" },
  "default_timezone": "Asia/Bangkok"
}
```

Settings:

| Key | Meaning |
|---|---|
| `version` | Always 1. |
| `public_base_url` | The https origin of your ingress; needed for ntfy and Pushover buttons. |
| `targets.<id>` | One destination. Ids are lowercase letters, digits and `-`. |
| `ntfy`: `server`, `topic`, `cache`, `redaction` | `server` is https; `cache: false` asks the server not to store the alert. |
| `pushover`: `device`, `sound`, `emergency`, `redaction` | `device` limits delivery to one device. |
| `telegram`: `chat_id`, `allowed_user_ids`, `redaction` | `allowed_user_ids` defaults to the chat id for a private chat; required for a group. |
| `routing.critical` | Targets for critical alerts, whatever the presence. |
| `routing.default.<together\|apart\|unknown>` | Targets per presence state, tried in order. |
| `routing.by_urgency.<low\|normal\|high>` | Optional routes per urgency, replacing the default. |
| `quiet_hours` | `start`, `end` (HH:MM, crossing midnight when start is later), `days` (the day the window starts), `timezone` (`presence` or an IANA zone). Critical alerts pass. |
| `collapse` | Dedupe, burst and hourly limits (see [how it works](#how-it-works)). |
| `redaction` | Default level and up to 20 patterns (flags `""` or `"i"`). |
| `callback_ttl_s` | Button link lifetime, 300 to 604800 s (default one day). |
| `stale_after_s` | Older decisions are not sent (60 to 604800 s, default 6 hours). |
| `system_alerts` | Which account statuses alert, at what urgency, and whether to send "healthy again". |
| `open_links` | Per-platform Open link templates (`https:`, `slack:`, `tg:` or `discord:`), with `{chat_external_id}`, `{message_external_id}`, `{account}`, `{chat_id}`, `{message_id}`. Keys are built-in platform names or plugin platform ids (`"my-platform": "https://..."`). Slack gets a permalink without a template; any other platform without one gets no Open link. A plugin id that has no chats in the archive yet is accepted with a `[notify] warning:` line at startup and in `khipu notify status`; the reserved names `all` and `constructor` and malformed keys are config errors. |
| `default_timezone` | Quiet-hours zone when the presence zone is unknown. |

When the presence zone is unknown the quiet hours use `default_timezone`, then the server's
time zone. A target whose secrets are missing is skipped and logged at start.

## Callback links

ntfy and Pushover buttons are links to the ingress (see [DEPLOYMENT.md](DEPLOYMENT.md)):
`<public_base_url>/v1/notify/a/<capability>`. They work only when both are set:

- `public_base_url` in the configuration file;
- `INGRESS_SIGNING_KEY` in the environment of the sync daemon and of the ingress, at least 32
  characters, for example from `openssl rand -hex 32`.

Without them, ntfy and Pushover alerts carry only the Open link, and Telegram buttons still
work (they go through the bot, not the ingress).

Each sent alert gets one random 128-bit nonce; the archive stores only its SHA-256 hash. The
capability in the link is the nonce signed with a key derived from `INGRESS_SIGNING_KEY` and an
expiry time (`callback_ttl_s`). The ingress refuses a tampered or expired capability with 401
before the notifier sees it. A link is single use per alert: the first Not important or Do it
wins and later presses, from any channel, report what was already done.

Opening a link (GET) shows the alert at `standard` level (or `full` when that is the default)
with one button per action, and changes nothing. Only a POST records the answer.

If someone else sees a link before it expires (in a proxy log, a shared screen, a forwarded
notification), they can read the alert at `standard` level and press its buttons once: mark
the decision not important, or approve the suggested action. They cannot read other alerts or
anything else in the archive. Changing `INGRESS_SIGNING_KEY` invalidates every outstanding
link.

## Trying it: khipu notify test

```bash
node bin/khipu notify test --dry-run
```

prints the presence state, the route, and for each target the exact title, body and buttons
that would be sent, without sending or storing anything. Then:

```bash
node bin/khipu notify test
```

sends one test alert through the route for the current presence, bypassing quiet hours and
collapse; `--target <id>` sends to one target, `--urgency critical` tries the emergency path.
Its buttons only acknowledge: no feedback, no approval. The command exits 1 when the send
fails or the configuration is invalid. Telegram presses are processed by the running daemon.

## Commands

| Command | What it does |
|---|---|
| `khipu notify status` | Enabled state, targets with credential presence, callback links, feed lag, counts for 24 h, last failure per target, approval consumers |
| `khipu notify log [--limit n] [--status s] [--text]` | Recent alerts, newest first |
| `khipu notify test [--target id] [--urgency u] [--dry-run]` | One test alert |

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `KHIPU_NOTIFY` | on | `0` turns the notifier off even with a configuration file |
| `KHIPU_NOTIFY_CONFIG` | `khipu.notify.json` next to the archive | Configuration file path |
| `KHIPU_NOTIFY_POLL_MS` | 5000 | Dispatcher interval, 1000 to 60000 |
| `KHIPU_NOTIFY_HEALTH_POLL_MS` | 30000 | Account health check interval, 5000 to 60000 |
| `KHIPU_NOTIFY_RETENTION_DAYS` | 30 | Finished alerts and approvals older than this are deleted |
| `NTFY_TOKEN` | none | ntfy access token (optional) |
| `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY` | none | Pushover credentials |
| `TELEGRAM_NOTIFY_BOT_TOKEN` | none | The notification bot token |
| `INGRESS_SIGNING_KEY` | none | Signs callback links (shared with the ingress) |

Every secret also accepts a `_FILE` variant pointing to a file that holds it.

## For action-runner: approvals

The notifier never runs an action. A **Do it** button appears on a verdict alert only when the
approval offer injected through the daemon wiring (`DaemonSharedWiring.approvalOffer`, provided
by action-runner) says yes for that suggested action; the default offers nothing. Other modules
can queue their own alerts with `queueNotification` in `src/notify/requests.ts`, optionally with
an approval subject that adds Do it.

A pressed Do it becomes one record in the approval feed (`src/notify/approvals.ts`):
`registerApprovalConsumer(name)`, `readApprovals(name, { limit })` (records in order, each with
the action id, its parameters, the decision or request it came from, and how it was approved),
and `ackApprovals(name, batch.ackId)`. Each alert yields at most one approval.

## Troubleshooting

- **Nothing arrives**: run `khipu notify status`. Check the config path, that targets are
  available (credentials set), and that the verdict feed has a position. The sync daemon must
  be running; the notifier starts with it.
- **ntfy buttons missing**: callback links are off; status shows the reason
  (`public_base_url not set`, `INGRESS_SIGNING_KEY not set`, or too short).
- **iOS ntfy alerts only when the app is open**: set `upstream-base-url` on your server.
- **Critical alerts silent in Do Not Disturb**: allow Critical Alerts in the Pushover app.
- **Telegram presses do nothing**: the log reports a conflict: a webhook is set on the bot
  (remove it with `https://api.telegram.org/bot<token>/deleteWebhook`) or another process polls
  it (a second daemon, or a browser tab on `getUpdates`). A press from a user not in
  `allowed_user_ids` is refused.
- **Alerts held**: `khipu notify log --status deferred` shows held alerts and why (quiet hours,
  burst, hourly limit); they are released as one alert or a summary.

# KhipuChat

Self-hosted multi-platform message archive + MCP server. Sync Telegram, iMessage, Discord, Slack, WhatsApp, and email into a local SQLite database, then browse them in a web UI or query them with Claude. LinkedIn is import-only: its messages come from [LinkedIn's own data export](#linkedin-messages-import-only).

![KhipuChat web UI](docs/demo.png)

## Docker Quickstart

The image runs on Node.js 24 and `docker-compose.yml` starts the sync daemon, the web UI, and the authenticated ingress. For a server deployment (platform support, secrets, TLS, backups, restore, upgrades), follow the [deployment guide](docs/DEPLOYMENT.md).

```bash
git clone https://github.com/your-username/khipuchat.git
cd khipuchat
cp .env.example .env
# Edit .env: set INGRESS_TOKEN (openssl rand -hex 32), WEB_USER and WEB_PASS,
# and the credentials of the platforms you want to sync.
# For an encrypted archive, set DB_KEY now: it cannot be added later.
docker compose up -d
```

The web UI is at http://127.0.0.1:3333 and asks for `WEB_USER` and `WEB_PASS`. All published ports are bound to the loopback interface.

Data is kept in two named volumes: `khipu-data` (archive, media, and backups, mounted at `/app/data`) and `model-cache` (downloaded models, safe to delete). If you used an earlier compose file, see [migrating from the old volume layout](docs/DEPLOYMENT.md#migrating-from-the-old-volume-layout).

The daemon syncs by itself. To run a one-off sync of a platform:

```bash
docker compose run --rm sync khipu sync discord
```

Telegram needs a [session created on your own machine](docs/DEPLOYMENT.md#telegram-session) first. iMessage, WhatsApp, Zalo, and Facebook Messenger (Beeper or fbbridge live capture) do not run in a container.

## Prerequisites

- Node.js 24 (for a local install; the Docker image includes it)
- A Telegram account
- [Telegram API credentials](https://my.telegram.org/apps) (API ID + API Hash)

## Installation

```bash
npm install
```

Copy `.env.example` to `.env` and fill in your credentials:

```bash
cp .env.example .env
```

```
TELEGRAM_API_ID=your_api_id
TELEGRAM_API_HASH=your_api_hash
TELEGRAM_PHONE_NUMBER=+1234567890
TELEGRAM_SESSION_STRING=        # leave empty - filled automatically on first run
```

## Setup (one time)

### 1. Authenticate and backfill

```bash
khipu sync all
```

This will:
1. Prompt for your phone number and OTP
2. Save the session to `.env` (you won't be asked again)
3. Download all message history from your DMs and groups
4. Stay running and listen for new messages in real time

This is a one-time step. After auth completes, keep the process running or use `khipu setup-sync` (see below).

### 2. Configure Claude Desktop

In a separate terminal:

```bash
khipu setup-claude
```

This verifies the server starts correctly, then writes the config entry automatically.

**Then restart Claude Desktop:** Claude => Quit Claude, then reopen it.

> Claude Desktop spawns the MCP server itself - you never need to run `khipu mcp` manually.

### 3. Test it

Ask Claude:

> "Use KhipuChat to find my chat with Tony Lin and show me the last 20 messages"

### 4. Install the sync daemon (macOS)

Before installing, check the QR login and Full Disk Access cautions below. Then, with Node 24 active (`node --version`):

```bash
khipu setup-sync
```

This installs the launch agent `com.khipuchat.sync` (`~/Library/LaunchAgents/com.khipuchat.sync.plist`). It runs the continuous sync daemon (`src/watch.ts`) now and at each login, using the Node binary that ran the command. Wherever you run the command from, the agent works from the project directory that your `khipu` command belongs to, so it uses that directory's `.env`, `khipu.config.json` and `khipuchat.db`. Running the command again replaces the installed agent.

The command first checks that it can work (macOS, Node 24, required files present, enough free space to archive an oversized log). If not, it lists the reasons, prints `Nothing was changed.` and exits 1.

After registering the agent, it waits up to 60 seconds for the daemon to report that it is polling (or that it has no platform to poll), then checks 5 seconds later that the same process is still running. On success it prints `Background sync is installed and running.` with the Node path and version, the daemon script and process ID, the agent definition and the Sync log path. It also names the log archive and the broken agent it replaced, when there was one.

Otherwise it prints `Background sync setup failed at <stage>: <reason>`, the log path and, when the daemon did not start properly, the last log lines, then exits 1. A failure at the `post-check` stage leaves the new agent registered, so it may still be running: read the log and check its status (below) before reinstalling.

**Restart limit.** The daemon is restarted 10 seconds after it exits unexpectedly. A run that ends within 60 seconds counts as a startup failure, and a run of 60 seconds or more resets the count. After 5 startup failures in a row the agent stops trying until you run `khipu setup-sync` again or log in again, and writes this line to the log, after a timestamp:

```
[sync-agent] gave up after 5 consecutive startup failures (each run ended within 60 s). Fix the error shown above, then run: khipu setup-sync
```

**Stopping.** When the agent is stopped (logging out, `launchctl bootout`, or `khipu setup-sync` replacing it), the supervisor passes the stop signal to the daemon, which lets running sync cycles finish (up to 15 s), stops its services (up to 25 s) and exits: 42 s at most. launchd kills the agent if it is still running 60 s after the stop signal. Agents installed before this limit was raised allow 40 s; `khipu doctor` warns about them, and running `khipu setup-sync` again installs the new value.

**Log limit.** The Sync log is `~/Library/Logs/khipuchat-sync.log`. When it passes 10 MB, the newest lines are copied to `khipuchat-sync.log.1` (replacing the previous copy) and the log is emptied, so the two files stay around 20 MB in total. The size is checked every minute, so they can briefly exceed this. If `khipu setup-sync` finds a log larger than 20 MB, it first saves the whole file as `khipuchat-sync.log.<YYYYMMDD-HHMMSS>.gz` beside it and starts a fresh log. These archives are not counted in the limit and are never deleted automatically.

**Check that it is running.**

```bash
# "state = running" with a "pid =" line means the agent is up
launchctl print gui/$(id -u)/com.khipuchat.sync

# Follow the log
tail -f ~/Library/Logs/khipuchat-sync.log
```

`state = not running` means the agent has stopped, for example after giving up. A `Could not find service` error means it is not loaded.

A running agent does not mean that sync works. The process ID shown belongs to the agent's supervisor, which stays up while it restarts a failing daemon: look for repeated `[sync-agent] daemon exited` lines in the log. A platform whose sync fails logs a `[<platform>/<account>] error:` line, and the daemon carries on with the others.

**QR logins.** Without `khipu.config.json`, iMessage, WhatsApp and Zalo are always started. Under the agent:

- A WhatsApp account with no valid session starts a browser that waits for a QR scan. The QR code is only written to the Sync log.
- A Zalo account with no saved session can open a QR image on screen on each poll cycle.

Either log in once before installing, by running `khipu sync whatsapp` or `khipu sync zalo` from the project directory, or list only the accounts you want in `khipu.config.json`. That file is keyed by platform name and each entry needs a `name`. Platforms other than iMessage, WhatsApp and Zalo also need their credentials in the entry, under the same names as in `.env`; a value such as `"$SLACK_USER_TOKEN"` is read from `.env`. For example, this syncs iMessage and Slack only:

```json
{
  "imessage": [{ "name": "default" }],
  "slack": [{ "name": "default", "SLACK_USER_TOKEN": "$SLACK_USER_TOKEN" }]
}
```

Once the file lists any account, platforms left out of it are not synced, even if their credentials are in `.env`.

Without a `khipu.config.json`, `khipu sync discord`, `khipu sync email` and `khipu sync facebook` read their credentials from the project `.env` (and the `.env` of the current folder, which wins); a variable set in the shell wins over both.

**Full Disk Access and credentials.** To sync iMessage, grant Full Disk Access (System Settings, Privacy & Security) to the Node binary named in the install report. Access granted to your terminal does not apply to the agent. Variables set only in a shell profile do not reach the agent either, so put credentials in `.env` or `khipu.config.json`.

## Daily workflow

On macOS with the sync agent installed, there is nothing to do: the sync daemon runs in the background and starts at login. Claude Desktop handles the rest.

If you run `khipu setup-claude` again (e.g. after a Node upgrade), restart Claude Desktop afterwards.

### Background sync agent

**Recognising the broken agent.** Earlier versions of `khipu setup-sync` installed an agent that runs `src/sync.ts`, a script that has since been removed. That agent restarts endlessly and syncs nothing. The signs are:

- `ERR_MODULE_NOT_FOUND` for `src/sync.ts`, repeated in `~/Library/Logs/khipuchat-sync.log`
- a very large log file
- `launchctl list | grep khipuchat` showing no process ID (`-`) and exit status `1`

To repair it, run `khipu setup-sync`. No manual file editing is needed: it stops the old agent, archives the log if it is larger than 20 MB, installs the new agent and prints `Found a broken sync agent (missing: <paths>); it was replaced.`

**Reinstall after a Node upgrade or a project move.** The agent records the full paths of the Node binary and the project directory. Run `khipu setup-sync` again after upgrading Node (to another Node 24 release) or after moving the project directory. If `khipu` is then not found, run `npm link` in the project directory first.

**Other problems.**

- `[sync-agent] cannot start: <path> is missing` in the log: a file the agent needs is gone, and it does not retry. Restore the file if needed (`npm install` restores a missing `tsx` package; a removed Node binary needs nothing restored, because reinstalling records the current one), then run `khipu setup-sync`.
- The `gave up` line in the log: fix the error logged before it, then run `khipu setup-sync`. The log may have been rotated just before that line was written, so look in `khipuchat-sync.log.1` if the error is not above it.

### A chat that keeps failing

When one chat fails, a Telegram, Signal or Facebook sync still syncs the other chats, then fails the run, so the account's sync time stays where it was and the next run retries that chat from the same point: nothing is missed. A chat that fails on **every** run (deleted, banned, no longer accessible) would hold the account's sync time back forever, so after **5 failed runs in a row spanning at least 24 hours** the chat is **quarantined**:

- later runs skip it, so the account's sync time moves again;
- the chat keeps its own position, so once it works again it is read from where it stopped and gets every message it missed;
- it is retried automatically every 24 hours, and a success ends the quarantine.

A full sync (the first one, or `--force`) also keeps what a failed Telegram or Signal chat missed: it finishes and says which chats failed, and the next sync reads those chats from the previous sync time, or like a first sync if they were never read. If every chat fails, the full sync fails too and the sync time stays where it was. A full sync that reads a quarantined chat ends its quarantine.

A chat that fails only now and then is never quarantined: any success starts the count again, and so does a pause of more than 12 hours (the Mac asleep). A run in which every chat fails is treated as an account problem and counts toward nothing. `khipu doctor` lists quarantined and failing chats, and `khipu sync` marks an account that has some. To retry now, or to drop chats that are gone for good (quarantined and failing ones; their missed messages are then not fetched; a `--force` re-read still gets them, on Telegram only while no newer message of that chat is stored):

```bash
node bin/khipu sync signal --retry-quarantined
node bin/khipu sync signal --forget-quarantined
```

Add `@<account>` after the platform for a named account. For the default Telegram account add `--backfill-only` so the command exits after the sync instead of staying as a listener (the sync is still incremental). The thresholds are `KHIPU_QUARANTINE_AFTER_RUNS` (default 5, `0` turns quarantine off), `KHIPU_QUARANTINE_AFTER_HOURS` (default 24) and `KHIPU_QUARANTINE_RETRY_HOURS` (default 24).

### Health check: `khipu doctor`

`khipu doctor` checks the whole install in one read-only pass and changes nothing:

- the sync agent: installed, loaded, supervisor and daemon running, no deleted script in its definition, enough time to stop (see "Stopping"), no recent unexpected exits;
- each platform account: the error its last sync hit (for example a rejected Zalo session or iMessage without Full Disk Access), with the fix;
- each platform account: last recorded sync and newest archived message, with a warning past the threshold (`--stale-hours <n>`, default 24);
- each platform account: quarantined chats (a warning with the retry command) and chats that fail but are not quarantined yet (see "A chat that keeps failing");
- each Slack account: the conversations the sync keeps skipping, with their name, since when and why (see [docs/SLACK.md](docs/SLACK.md#skipped-conversations));
- the Sync log size, the Node version (Node 24 only, also for the agent's Node), missing credentials in `khipu.config.json` or `.env`, and the remote MCP agent if it is installed.

Each line is `ok`, `info`, `warn` or `error`, with a `fix:` line when the remedy is known. The command exits 1 when any line is an error and 0 otherwise, so it can run from cron. Cron does not load nvm, so name the Node 24 binary in full, for example every morning:

```
0 8 * * * cd /path/to/khipuchat && $HOME/.nvm/versions/node/v24.15.0/bin/node bin/khipu doctor > /tmp/khipu-doctor.txt || osascript -e 'display notification "khipu doctor found errors" with title "khipuchat"'
```

It reads `khipu.config.json` and `.env` from the current folder when it has either, otherwise from the project folder. If the archive uses WAL and no process has it open (the sync agent is stopped), the freshness lines are skipped with a warning: reading it then would create its `-wal` and `-shm` files.

On Linux (cloud deployment) the launchd checks are replaced by one info line.

## Using with Claude

- *"Use KhipuChat to find my chat with Tony Lin and show me the last 20 messages"*
- *"Search my Telegram messages for 'flight booking'"*
- *"Give me a summary of my conversation with Tony Lin"*

## Available MCP tools

| Tool | Description |
|---|---|
| `find_chat_by_name(name)` | Find chats by name or @username |
| `list_messages(chat_id?, limit?, since?, until?, before_timestamp?, before_id?, type?, platform?, account?)` | List messages of every type, in one chat or across the archive (default 50, max 200). See below |
| `search_messages(query, chat_id?)` | Full-text search across all messages |
| `get_chat_summary(chat_id)` | Stats + last 5 texts for a chat |
| `get_image(message_id)` | Retrieve a stored image as base64 content, with file path and OCR text if available |

### `list_messages` paging and media

- The newest messages that match are returned: oldest first inside a chat, newest first across the archive.
- `since` and `until` include the second they name (see [Dates](#dates)). They work with or without `chat_id`.
- When `has_more` is true, call again with the same filters plus `before_timestamp` and `before_id`, set to the `timestamp` and `id` of the oldest message you got. Without `before_id`, other messages sent in that same second are skipped.
- A message without text shows a placeholder such as `[image]`, `[voice]` or `[other]`. A photo with a caption shows the caption.
- Image messages have `image_available`: `true` when `get_image` can return the file.
- Use `type` to list one type only. Telegram documents, link previews and other attachments are stored as `notice`. WhatsApp, Discord, Slack, iMessage, email and live Zalo store photos and files as `other`, or as `text` when they have a caption, so `type: image` does not find them.

### Dates

- Every date that an MCP tool returns in Unix seconds is there twice: as that number (`timestamp`) and as ISO 8601 with its offset (`timestamp_iso`, for example `2026-12-26T09:15:00+08:00`). Page with the Unix value.
- Every date filter (`since`, `until`, `before`, `after`, `before_timestamp`, `after_timestamp`) takes Unix seconds or an ISO 8601 date or date-time. Anything else is refused.
- The time zone is the one of the computer that runs the server. It is used for the `_iso` dates in results, and for a filter without an offset. Set the `TZ` environment variable to change it, for example `TZ=Asia/Singapore`: in `.env` for `khipu mcp --http`, or in the `env` block of the MCP client over stdio, which does not read `.env`. A Docker container runs in UTC unless `TZ` is set.
- A date without a time is the start of that day. Only in `until` is it the end of the day, so `since: 2026-12-01, until: 2026-12-01` is that whole day.

### `get_image` response shape

| Field | Type | Description |
|---|---|---|
| `message_id` | `number` | The message ID queried |
| `type` | `"image"` | Always `"image"` |
| `file_available` | `boolean` | `true` if the image file was read from disk; `false` if it is missing or not recorded |
| `file_path` | `string \| null` | Absolute path where the image is stored (or was expected) |
| `content_base64` | `string` | Base64-encoded image bytes (only present when `file_available: true`) |
| `ocr_text` | `string \| null` | OCR-extracted text from the image, if available |
| `ocr_available` | `boolean` | `true` when `ocr_text` is non-null |
| `error` | `string` | Human-readable reason why the file is unavailable (only present when `file_available: false`) |

### Remote access for cloud clients

To add any new AI client (Claude Desktop, Claude Code, Muse.ai, others), follow the checklist in [docs/CONNECT-CLIENTS.md](docs/CONNECT-CLIENTS.md).

The MCP server runs over stdio by default. To let a cloud service (for example Muse.ai) query the archive, start the opt-in remote endpoint with `khipu mcp --http`: it serves the same tools over Streamable HTTP with per-client bearer tokens and optional tool allowlists. On macOS, `khipu setup-mcp-http` installs it as a launch agent that starts at login and restarts it after a crash (`--uninstall` removes it). See [docs/REMOTE-MCP.md](docs/REMOTE-MCP.md) for tokens, running at login, publishing through Tailscale Funnel or Cloudflare Tunnel, verification, and privacy.

## LLM provider and cloud opt-in

`khipu ask "<question>"` answers questions about the archive with a language model, using the same tools as the MCP server. The triage agent uses the same LLM layer. By default the model is a local Ollama server and **no message content leaves your machine**.

Every setting is read from the environment (or `.env`) and is optional:

| Setting | Default | Meaning |
|---|---|---|
| `KHIPU_LLM_PROVIDER` | `ollama` | `ollama` (local server) or `openai-compatible` (any Chat Completions endpoint, for example Muse Spark) |
| `KHIPU_LLM_BASE_URL` | ollama: `OLLAMA_HOST`, else `http://127.0.0.1:11434`; openai-compatible: required | Endpoint. Muse Spark on the Meta Model API: `https://api.meta.ai/v1` |
| `KHIPU_LLM_MODEL` | ollama: `OLLAMA_MODEL`, else `qwen2.5`; openai-compatible: required | Model. Muse Spark recommended model: `muse-spark-1.3` |
| `KHIPU_LLM_API_KEY` | none | Sent as `Authorization: Bearer`; ignored by Ollama. Can also be supplied as `KHIPU_LLM_API_KEY_FILE=/path/to/file` (secret file loading, see `.env.example`) |
| `KHIPU_LLM_ALLOW_CLOUD` | off | Exactly `1` allows sending content to a non-local endpoint; any other value keeps it off |
| `KHIPU_LLM_LOCAL_HOSTS` | none | Comma-separated hostnames you control that count as local (see below) |
| `KHIPU_LLM_TIMEOUT_MS` | `60000` | Timeout of one provider request |
| `KHIPU_LLM_FALLBACK` | none | `ollama`: when the cloud provider is unreachable, times out, fails, rate-limits, rejects the key, or is not available in your region, answer once on the local Ollama (`OLLAMA_HOST` / `OLLAMA_MODEL`) |
| `KHIPU_LLM_CALL_LOG` | standard error | File that receives the cloud call log, appended one JSON line per cloud call (created owner-only) |
| `KHIPU_LLM_LOG_CONTENT` | off | `1` adds the request turns and the model answer to each call-log line. These lines then hold message content: treat the file as sensitive |

Muse Spark example (`.env`):

```
KHIPU_LLM_PROVIDER=openai-compatible
KHIPU_LLM_BASE_URL=https://api.meta.ai/v1
KHIPU_LLM_MODEL=muse-spark-1.3
KHIPU_LLM_API_KEY=...
KHIPU_LLM_ALLOW_CLOUD=1
KHIPU_LLM_FALLBACK=ollama
```

**What leaves the machine.** An endpoint is local when its host is `localhost`, a loopback address (`127.0.0.0/8`, `::1`), or listed in `KHIPU_LLM_LOCAL_HOSTS`; every other endpoint, including private network addresses, counts as cloud. A cloud endpoint is refused before any network request unless `KHIPU_LLM_ALLOW_CLOUD=1`. With the opt-in on, the message content that the caller selects (for `khipu ask`: your question and the archive tool results the model asks for; for triage: the messages its rules allow) is sent to the configured provider. Meta's Contributor-mode models (model ids ending in `-contributor`) permit Meta to train on that content: do not use them for private messages.

**Availability.** Muse Spark availability depends on Meta's geographic use policy for where you are. A refusal shows up as a "permission or region denied" error; `KHIPU_LLM_FALLBACK=ollama` is the recommended mitigation, so that LLM features keep working on the local model.

**Cloud call log.** Every request to a cloud endpoint writes one JSON line, for example:

```
{"ts":"2026-12-12T10:00:00.000Z","event":"llm_call","provider":"openai-compatible","endpointHost":"api.meta.ai","model":"muse-spark-1.3","operation":"structured","purpose":"triage","outcome":"ok","errorKind":null,"durationMs":812,"attempt":1,"promptTokens":420,"completionTokens":38}
```

It holds no message text, prompt, tool data, answer, or API key unless `KHIPU_LLM_LOG_CONTENT=1`. Calls to a local endpoint are not logged.

**Remote Ollama.** A non-loopback `OLLAMA_HOST` (for example a GPU box on your network) is now a cloud endpoint: set `KHIPU_LLM_ALLOW_CLOUD=1`, or, if it is a private server you control, list its hostname in `KHIPU_LLM_LOCAL_HOSTS`.

**`KHIPU_LLM_LOCAL_HOSTS`.** Hostnames only, compared exactly and case-insensitively: no wildcards, IP addresses, ports, schemes, or paths (`ollama` does not match `ollama.example.com`). In Docker compose, with an `ollama` service next to khipuchat:

```
OLLAMA_HOST=http://ollama:11434
KHIPU_LLM_LOCAL_HOSTS=ollama
```

By listing a host you assert that it is a private destination under your control: content sent to it is neither gated by `KHIPU_LLM_ALLOW_CLOUD` nor recorded in the call log, and if the name ever resolved to someone else's server, content would leave unlogged. Each listed endpoint is announced on standard error when a client starts.

## Triage

The sync daemon can decide which new messages matter to you now: a rules file says which ones are skipped, which always matter, and which a language model judges with your presence and recent chat context. Each decision is stored with a reason, an urgency and an optional suggested action, for the notifier and the action runner. Triage stays off until you create a rules file; start from [`khipu.triage.example.json`](khipu.triage.example.json) and check it with `khipu triage test --rules`. See [docs/TRIAGE.md](docs/TRIAGE.md) for the rules format, the `khipu triage` commands and the `KHIPU_TRIAGE_*` settings.

## Notifications

The sync daemon can alert you when triage marks a message important, or when an account needs attention: through ntfy, Pushover (critical alerts that break through Do Not Disturb) or a Telegram bot of your own, chosen by urgency and by whether your laptop and phone are together. Alerts can carry Open, Not important and Do it buttons. The notifier stays off until you create `khipu.notify.json`; try it with `khipu notify test --dry-run`. See [docs/NOTIFY.md](docs/NOTIFY.md) for each channel, the configuration file, callback links and the `KHIPU_NOTIFY*` settings.

## Actions

The sync daemon can run commands you allowlist when triage suggests them: for example, generate a report for a new transaction once you tap Do it on the alert. Only actions listed in `khipu.actions.json` can run, with parameters checked against their schema, without a shell, under a timeout, one at a time; each run is logged and its result is sent back as a notification. Actions ask first unless you opt one in to auto. The runner stays off until you create the file; start from [`khipu.actions.example.json`](khipu.actions.example.json) and check it with `khipu action check`. See [docs/ACTIONS.md](docs/ACTIONS.md) for the format, the `khipu action` commands, the security model and the `KHIPU_ACTIONS*` settings.

## Platform plugins

A plugin adds a messaging platform that does not ship with khipuchat: a folder on your machine that you list in `khipu.plugins.json` beside the archive. Its chats appear in the web UI, the CLI and the MCP tools like any other platform. Plugins run with full access to the archive, so list only code you trust; khipuchat never downloads them, and the server deployment ignores them. Check them with `khipu doctor`. See [docs/PLUGINS.md](docs/PLUGINS.md) for listing and removing a plugin and for writing one.

## CLI tools

Run any MCP tool from the terminal with `npm run cli <tool> [args]`.

```bash
npm run cli get_image <message_id>
```

Prints:
- `file_path`: where the image is stored on disk
- `file_available`: `true` or `false`
- `ocr_text`: OCR-extracted text, or `(none)` if not available
- `content_base64`: shown as a byte-count summary (the full blob is not printed)

When `file_available` is `false`, the `error` field and any retained `ocr_text` are printed instead.

On a non-image message ID, or when the message is not found, the CLI exits non-zero with an error message. On a missing or non-numeric argument, usage is printed and the CLI exits non-zero.

## Zalo history import (macOS)

`khipu sync zalo` captures messages that arrive while it runs, and the recent ones Zalo still holds from between two syncs. Zalo does not serve older DM history to third-party clients. To bring in your older DMs, import them once from the official Zalo PC desktop app:

> **Zalo PC 26.12.10 and later are not supported.** These versions refuse to start with the local debugging the import relies on. The import checks the version first and stops without restarting Zalo PC or importing anything. The last version known to work is 26.11.10. Messages imported earlier stay in the archive, and `khipu sync zalo` is not affected.

```bash
khipu import zalo-history                    # default (or only) Zalo account
khipu import zalo-history --account work     # a named account from khipu.config.json
khipu import zalo-history --app-path /path/to/Zalo.app
```

**Prerequisites**
- macOS, with Zalo PC older than 26.12.10 installed in `/Applications` or `~/Applications` (or pass `--app-path`).
- Zalo PC logged in to the account you want to import.
- Recommended: in Zalo PC, run "sync messages from phone" first. Zalo PC often holds only recent days of history for a chat until you do.

**What happens**
- Zalo PC is restarted twice, hidden in the background, without taking focus. The first restart enables local debugging on a random loopback port (127.0.0.1 only). After the import, Zalo PC is quit and reopened normally, so no debugging port stays open. If the reopen fails, the importer tells you to open Zalo PC yourself.
- A read-only check runs first and prints the Zalo PC version, the number of DM conversations, and the oldest readable message in your most recent DM. If any step fails (not installed, not logged in, unrecognised data, account mismatch), nothing is written and the command exits 1.
- Each DM is read back to its oldest locally available message and saved one page at a time. Groups and Official Accounts are skipped. Re-running is safe: messages already in the archive (from an earlier import or from `khipu sync zalo`) are counted as "already present" and never duplicated, and `khipu sync zalo`'s own sync position is not changed.
- A conversation that fails is listed in the summary and the others continue; the exit code is then 1. If the connection to Zalo PC is lost, re-run to finish the rest.

**Bounded fidelity**
The import recovers only history already synced to this Zalo PC install, not your full Zalo history. Images, stickers, files, and other media are recorded with their type and caption only; no media is downloaded. The importer relies on undocumented Zalo PC internals, so a Zalo PC update may break it. In that case it stops with "The importer needs updating" instead of writing garbled data.

**Slow start after a Zalo PC update**
The first run right after a Zalo PC update can take longer. The importer waits up to 3 minutes for Zalo PC's message store and prints a progress line while it waits. If the store is still not available after that, the import stops with a message that Zalo PC "may still be loading": nothing is imported, so re-run the command (re-running never adds a message twice). If re-runs keep failing the same way, the importer may need updating for your Zalo PC version.

**Account linking**
On the first run, the account is linked to the Zalo user logged in to Zalo PC, and the link is saved in `./.zalo_uids.json` (git-ignored). Later runs stop with "Nothing was imported" if Zalo PC is logged in as a different user, or if that Zalo user is already linked to another account. To pin the identity yourself, set `ZALO_UID` (in `.env` when there is no `khipu.config.json`, otherwise as a field on the zalo account in it); it takes precedence over the file. If the link file is reported corrupt, fix or delete it and re-run.

**Manual fallback: Export Data**
For a single conversation that Zalo PC does not hold locally, Zalo PC's own Settings, Data, Export Data feature can save it to a file, one conversation at a time. KhipuChat does not read these exports; keep them as a personal backup.

## Signal without Beeper (signal-cli, macOS)

With `SIGNAL_BACKEND=cli`, Signal is read from a [signal-cli](https://github.com/AsamK/signal-cli) daemon linked to your account as a secondary device (`brew install signal-cli`). For a server, see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#signal-through-signal-cli).

Save this LaunchAgent as `~/Library/LaunchAgents/com.khipuchat.signal-cli-daemon.plist`, with your user name in the paths and signal-cli's own path (`which signal-cli`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.khipuchat.signal-cli-daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/signal-cli</string>
    <string>daemon</string>
    <string>--socket=/Users/you/.local/share/signal-cli/socket</string>
    <string>--receive-mode=manual</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>/Users/you/Library/Logs/signal-cli/daemon.log</string>
  <key>StandardErrorPath</key><string>/Users/you/Library/Logs/signal-cli/daemon.log</string>
</dict>
</plist>
```

```bash
mkdir -p ~/Library/Logs/signal-cli ~/.local/share/signal-cli && chmod 700 ~/Library/Logs/signal-cli
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.khipuchat.signal-cli-daemon.plist
SIGNAL_BACKEND=cli khipu sync signal --link   # once: scan the QR code from Signal, Linked devices
```

**`--receive-mode=manual` is required.** Without it the daemon takes messages from Signal as soon as they arrive, and those that arrive between two syncs never reach the archive. The sync then fails with a message that names this option, and `khipu doctor` shows it. To add the option to an agent that is already installed:

```bash
/usr/libexec/PlistBuddy -c "Add :ProgramArguments: string --receive-mode=manual" ~/Library/LaunchAgents/com.khipuchat.signal-cli-daemon.plist
launchctl bootout gui/$(id -u)/com.khipuchat.signal-cli-daemon
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.khipuchat.signal-cli-daemon.plist
khipu import signal-daemon-log                # recovers what was missed until now
```

If `bootstrap` reports an input/output error, the old daemon is still stopping: run it again after a few seconds. No message is lost while the daemon is down: Signal's server holds them until the next sync.

A message that was received but could not be stored (for example because the disk is full) is kept in `signal-pending.<account>.jsonl` next to the archive and tried again at each sync. The sync reports an error until it is stored. To give up on a message that can never be stored, delete the file.

### Recovering messages from the daemon log

The daemon prints every message it receives to its log, in either receive mode. The importer reads that log and stores what the archive does not have:

```bash
khipu import signal-daemon-log --dry-run      # counts only, writes nothing
khipu import signal-daemon-log                # default: ~/Library/Logs/signal-cli/daemon.log
khipu import signal-daemon-log /path/to/daemon.log --account work
```

- It brings in received messages, your own messages sent from other devices, groups, replies, and the first image of each message when the file is still in signal-cli's attachments folder. Receipts, typing, reactions, edits and calls are not kept, as in the live sync.
- The signal-cli daemon must be running, because the log names people by phone number and the archive uses their Signal id. The importer asks it for the contact and group lists only. A message whose number signal-cli does not know is counted and skipped.
- Messages get the same identity as in the live sync, so re-running it, or running it over messages the sync already stored, never duplicates them.
- An entry it cannot read is counted as unreadable and left out. So is a message whose text holds a line that looks like signal-cli's own log lines: nothing tells which of the two it is.
- The log format is that of signal-cli 0.14.11. Another version may print a field the importer does not know, and such a field right after a text cannot be told apart from the text. Do a dry run first.

The log holds your messages in plain text, even when the archive is encrypted. Keep its folder private. To stop signal-cli from writing them, add `--no-receive-stdout` to the agent; the importer then has nothing to recover from.

## Facebook Messenger without Beeper

By default Facebook Messenger syncs through Beeper Desktop. With `FACEBOOK_BACKEND=direct` khipuchat syncs it without Beeper, in two complementary ways:

- **Export import** (`khipu import facebook-export`): reads Facebook's own data exports. No sign-in, no account risk. Use it for your full history.
- **Live capture** (`fbbridge`, a small Go program in `tools/fbbridge`): stays signed in to facebook.com like an open browser tab and records new messages, including end-to-end encrypted chats, into a local file that `khipu sync facebook` reads.

**Account risk.** Facebook does not allow third-party clients. Live capture can make Facebook ask you to confirm your account (a "checkpoint") or, at worst, lock it. To keep the risk low, fbbridge only reads: it never sends, reacts or marks anything as read, keeps one connection like a single tab, signs in only with cookies you copy from your browser (never a password), and stops at the first checkpoint instead of retrying. The export import has none of this risk.

### Import your history from Facebook's exports

1. Open Accounts Center's [Your information and permissions](https://accountscenter.facebook.com/info_and_permissions) page (on facebook.com: **Settings**, **Accounts Center**, **Your information and permissions**), then **Export your information** (older wording: **Download your information**), **Create export**, pick your Facebook profile, then **Export to device**. Set:
   - **Customize information**: only **Messages** (the screen then shows "1 information type selected")
   - **Date range**: **All time**
   - **Format**: **JSON** (not HTML)
   - **Media quality**: **Higher quality**, so photos are full size (lower quality also imports, with smaller photos)

   Then **Start export**. Facebook emails you when the files are ready; download every part.
2. For end-to-end encrypted chats, which the export above does not include, open https://www.facebook.com/secure_storage/dyi in a browser on a computer (the phone apps do not offer it). Choose **All time**, tick **Media** if you also want the photos, request the file, and keep the tab open until Facebook has found all your chats and the download is done.
3. Import (pass every zip part, or the unzipped folder):

```bash
khipu import facebook-export ~/Downloads/facebook-*.zip
```

The import stores each conversation as a Facebook chat with its messages and photos, repairs accented letters and emoji, and prints only counts. A message with several photos becomes one entry per photo. Videos, GIFs, voice messages and other files are not copied: only the message entry is kept. Re-running never duplicates, and it restores any photo whose stored file has gone missing. It finds which participant is you from the export itself; if it cannot, it says so, and you re-run with `--me "Your Name"` (your name as shown in the export). `--account <name>` stores the history under another Facebook account. Encrypted chats carry no conversation id, so each one continues the Facebook chat you already have with that person when only one chat has that name; otherwise it becomes its own chat. Import the main export first. You can download the encrypted chats again later, for example with **Media** ticked: messages are recognised by Facebook's own id and only what is missing is added.

### Live capture with fbbridge (macOS)

1. Build fbbridge once (needs Go; install it with `brew install go` if `go version` fails):

```bash
tools/fbbridge/build.sh
```

2. Copy three cookies from your browser. Open a private window, sign in at [facebook.com](https://www.facebook.com/messages/) and check that your chats open, open the developer tools (**Application** or **Storage**, then **Cookies**, `https://www.facebook.com`), and save the values of `c_user`, `xs` and `datr` in a file only you can read, for example `~/fb-cookies.json`:

```json
{ "c_user": "<value>", "xs": "<value>", "datr": "<value>" }
```

Then close the private window **without logging out** (logging out ends the session fbbridge will use).

3. Sign fbbridge in, delete the cookie file, and keep fbbridge running with a launchd agent:

```bash
chmod 600 ~/fb-cookies.json
```

```bash
khipu facebook login --cookies ~/fb-cookies.json
```

```bash
rm ~/fb-cookies.json
```

```bash
khipu facebook agent-plist > ~/Library/LaunchAgents/com.khipuchat.fbbridge.default.plist
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.khipuchat.fbbridge.default.plist
```

4. Switch the sync to the direct backend: add `FACEBOOK_BACKEND=direct` to `.env`. If you have a `khipu.config.json`, also add `"facebook": [{ "name": "default" }]` to it: the sync only runs the platforms that file lists. Then restart the sync agent:

```bash
launchctl kickstart -k gui/$(id -u)/com.khipuchat.sync
```

5. Check it: `khipu facebook status` and `khipu doctor` show whether fbbridge is signed in and running.

If Facebook asks you to confirm your account, fbbridge stops and `khipu doctor` reports it. Sign in at facebook.com in a browser, clear the prompt, then repeat steps 2 and 3 (`khipu facebook login`); the agent picks the new session up on its next start (`launchctl kickstart -k gui/$(id -u)/com.khipuchat.fbbridge.default`).

More accounts: pass `--account <name>` to `login` and `agent-plist`, and list the accounts under `facebook` in `khipu.config.json`. Each account keeps its own folder under `~/.local/share/khipuchat/facebook/` (or `FB_DIRECT_STATE_DIR`).

Known limits: live capture records messages from the moment fbbridge runs plus what Messenger shows on connect, not older history (use the export for that); in a chat both fill, a message both sources hold is stored once (same second, side and text); live capture pauses while an import runs. Facebook uses different ids for one-to-one chats in the export, so a live one-to-one chat continues the imported chat of the same name only when exactly one chat has that name; otherwise, or when live capture stored the person's chat before you imported the export, the two stay separate; a joined chat keeps the export's conversation id, so use that id (not Messenger's) in triage rules and notifier links; fbbridge relies on Messenger's private web protocol through mautrix-meta and can break when Facebook changes it (update `tools/fbbridge`, see its README). fbbridge is AGPL-3.0, built from source on your machine, and runs as a separate program.

## LinkedIn messages (import only)

LinkedIn offers no way for a personal archive to read your messages, so khipuchat never signs in to LinkedIn or contacts it. It reads the data export that LinkedIn gives every member, so there is no risk for your account.

1. Open https://www.linkedin.com/mypreferences/d/download-my-data and choose **Download larger data archive**. The other choice does not offer messages.
2. Wait for LinkedIn's email. The export comes in parts, and the first one already holds the messages. LinkedIn says an export can take up to 48 hours. Each file can be downloaded for 72 hours.
3. Import the zip file, or its unpacked folder:

```bash
khipu import linkedin-export ~/Downloads/Complete_LinkedInDataExport.zip
khipu import linkedin-export <folder-or-zip> --account work    # store under another LinkedIn account
khipu import linkedin-export <folder-or-zip> --me https://www.linkedin.com/in/your-address
```

Import exports of different dates one at a time, oldest first, not together in one folder: a member who changed their profile address in between would look like two people. The import prints only counts, never names or messages. LinkedIn needs no entry in `khipu.config.json` and no credentials.

- **New messages:** they reach the archive only when you request a new export and import it. `khipu sync` and the sync daemon leave LinkedIn out. Importing again, or importing both parts of an export, creates no duplicates.
- **Messages you sent:** the import normally finds which profile is yours from the export itself. If there is any doubt, it says so and marks no message as sent: run it again with `--me` and your profile address, in the form `https://www.linkedin.com/in/...` (`www`, not a country address). Check the address first: a wrong one marks someone else's messages as sent by you, and importing again cannot correct that.
- **Attachments:** they are not imported. A message that held only an attachment is kept as an entry without text.
- **Edited messages:** a message edited between two exports is kept in both versions.
- **Left out:** drafts, empty rows and rows with an unreadable date. The import counts them.

## Multi-account configuration

By default, KhipuChat reads credentials from environment variables. For multiple accounts on the same platform, or to choose which platforms the sync daemon runs, create a `khipu.config.json` file in the project root:

```json
{
  "telegram": [
    {
      "name": "default",
      "TELEGRAM_API_ID": "$TELEGRAM_API_ID",
      "TELEGRAM_API_HASH": "$TELEGRAM_API_HASH",
      "TELEGRAM_SESSION_STRING": "$TELEGRAM_SESSION_STRING"
    }
  ],
  "slack": [
    { "name": "default", "SLACK_USER_TOKEN": "$SLACK_USER_TOKEN", "SLACK_COOKIE": "$SLACK_COOKIE" },
    { "name": "personal", "SLACK_USER_TOKEN": "$SLACK_TOKEN_PERSONAL", "SLACK_COOKIE": "$SLACK_COOKIE_PERSONAL" }
  ],
  "zalo": [{ "name": "default" }]
}
```

- The top-level keys are platform names (`telegram`, `discord`, `slack`, `email`, `imessage`, `whatsapp`, `signal`, `facebook`, `zalo`), each with a list of accounts.
- Each account needs a `name`, unique on its platform. Archived chats are stored per account name, and an install without this file uses `default`, so keep `default` for the account you already synced.
- The other fields are the credentials, under the same names as in `.env` (see `.env.example`). A value starting with `$` is read from that variable in the environment, or else from the `.env` beside this file, which keeps secrets out of it. Name extra Slack accounts' variables `SLACK_TOKEN_<ACCOUNT>` and `SLACK_COOKIE_<ACCOUNT>`, as in `.env.example`. Every `$` value of the file is read whenever it is loaded, so one unset or empty variable makes `khipu sync` commands fail with `Missing env var "<NAME>"`, and the sync daemon does not start. The sync launch agent does not read `<NAME>_FILE` secret files: put the values it needs in `.env`.
- LinkedIn is [import-only](#linkedin-messages-import-only) and needs no entry: a `linkedin` key in this file is ignored.
- iMessage, WhatsApp and Zalo need no credential field; `{ "name": "default" }` is enough. With this file, only its fields are used: if you set `WHATSAPP_SESSION`, `ZALO_SESSION` or `ZALO_UID` in `.env`, add them to the entry too (for example `"ZALO_SESSION": "$ZALO_SESSION"`), or the default session path is used and a QR login can start.
- Once the file lists any account, the sync daemon only runs the platforms listed in it, even if other credentials are in `.env`. This is how to leave a platform out of background sync. Running `khipu sync <platform>` by hand for a platform left out uses a `default` account with no credential fields, so it works only for platforms that need none (iMessage, WhatsApp, Zalo, Signal with `SIGNAL_BACKEND=cli`) or that read `.env` themselves (Telegram).

An account entry without its token is not skipped: for Slack, Discord, email, Facebook (Beeper backend) and Signal (Beeper backend), a missing `SLACK_USER_TOKEN`, `DISCORD_TOKEN`, `EMAIL_IMAP_*` or `BEEPER_ACCESS_TOKEN` field stops the whole sync daemon, not only that platform. List those fields for every such account.

When `khipu.config.json` is absent or is an empty object (`{}`), the single-account env-var resolution is used as a fallback. A file whose platforms hold only empty lists, or only unknown keys, turns the fallback off too, so nothing is synced.

Sync one account by hand with `khipu sync <platform>@<name>`, for example `khipu sync slack@personal`. On a server, see [the account registry](docs/DEPLOYMENT.md#several-accounts-the-account-registry) in the deployment guide.

**Platform notes:**

- iMessage reads the local `chat.db` and always performs a full scan (cannot filter server-side). All other platforms sync incrementally using `sync_state` tracking.

## Contributing

### Local development setup

```bash
git clone https://github.com/your-username/khipuchat.git
cd khipuchat
npm install
npm link
# khipu is now available on PATH
khipu setup-claude
```

After `npm link`, the `khipu` binary resolves directly from your local clone, so changes you make take effect immediately without reinstalling.

## Database

Messages are stored in `./khipuchat.db` (SQLite). Inspect with:

```bash
sqlite3 khipuchat.db "SELECT name, message_count, datetime(last_synced_at, 'unixepoch', 'localtime') FROM chats ORDER BY message_count DESC"
```

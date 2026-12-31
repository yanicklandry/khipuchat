# Deploying khipuchat on a server

This guide sets up khipuchat as an always-on service on a Linux server that you control, using the `docker-compose.yml` in this repository. Three services run unattended:

| Service | What it does | Address on the server host |
|---|---|---|
| `sync` | The sync daemon (`khipu sync all`) | no port |
| `web` | The web UI | `127.0.0.1:3333` |
| `ingress` | Authenticated HTTP entry point for devices and webhooks | `127.0.0.1:3334` |

Every published port is bound to the host loopback interface. Nothing is reachable from outside until you add a reverse proxy, a tunnel, or an SSH port forward. The server keeps its own archive: it does not synchronize with the archive on your Mac.

Run every `docker compose` command from the directory that holds `docker-compose.yml`.

## Contents

- [Prerequisites](#prerequisites)
- [First start](#first-start)
- [What runs where](#what-runs-where)
- [Secrets: `.env` or secret files](#secrets-env-or-secret-files)
- [Database key](#database-key)
- [Settings fixed by compose](#settings-fixed-by-compose)
- [Adding to compose: the override file](#adding-to-compose-the-override-file)
- [Several accounts: the account registry](#several-accounts-the-account-registry)
- [Telegram session](#telegram-session)
- [Signal through signal-cli](#signal-through-signal-cli)
- [Slack from a server](#slack-from-a-server)
- [Exposing the ingress](#exposing-the-ingress)
- [Signed links](#signed-links)
- [Reaching the web UI](#reaching-the-web-ui)
- [MCP access](#mcp-access)
- [Local LLM with Ollama](#local-llm-with-ollama)
- [Data files](#data-files)
- [Backups](#backups)
- [Restoring a backup or moving an existing archive](#restoring-a-backup-or-moving-an-existing-archive)
- [Migrating from the old volume layout](#migrating-from-the-old-volume-layout)
- [Local installs: an archive created from another directory](#local-installs-an-archive-created-from-another-directory)
- [Stopping and restarting](#stopping-and-restarting)
- [Logs](#logs)
- [Upgrading](#upgrading)
- [First-deployment checks](#first-deployment-checks)

## Prerequisites

- A Linux server (amd64 or arm64).
- Docker Engine 28.0.0 or later with the Compose v2 plugin (`docker compose`). In older Engine releases, hosts on the same network segment can reach ports that are published to `127.0.0.1`.
- Docker started at boot (on systemd hosts: `sudo systemctl enable docker`).
- `git`, `openssl`, and `curl`.
- Outbound internet access: to build the image, to reach the messaging platforms, and to download the embedding model and OCR data on first use.
- Disk space for the image (about 1.2 GB unpacked), the archive, stored media, and at least one extra copy of the archive for backups.

Node.js is not needed on the server: it is part of the image.

## First start

1. Get the code. Compose takes the project name, and so the volume names, from the directory name. This guide assumes `khipuchat`.

   ```bash
   git clone <repository-url> khipuchat
   cd khipuchat
   ```

2. Create the environment file. Compose refuses to start without it.

   ```bash
   cp .env.example .env
   chmod 600 .env
   ```

3. **Decide about the database key now.** Set `DB_KEY` before the first start if you want an encrypted archive. It cannot be added later (see [Database key](#database-key)).

4. Fill in `.env`. Three settings are required:

   | Setting | Value |
   |---|---|
   | `INGRESS_TOKEN` | At least 32 characters. Generate it with `openssl rand -hex 32` |
   | `WEB_USER` | Web UI user name |
   | `WEB_PASS` | Web UI password |

   Then add the credentials of the platforms you want to sync (see [`TOKENS.md`](TOKENS.md)). A platform without credentials is skipped.

   - Compose treats `$` in an unquoted or double-quoted `.env` value as a variable reference. Put a value that contains `$` in single quotes.
   - Write the server `.env` from the template instead of copying the one from your Mac. In particular, never reuse the Mac's `TELEGRAM_SESSION_STRING`: Telegram can revoke a session that is used from two places. Leave the Telegram settings empty until the server has its own [Telegram session](#telegram-session).
   - `khipu setup-env` does not work inside the image. Edit `.env` by hand.

5. If you are bringing an existing archive, [restore it](#restoring-a-backup-or-moving-an-existing-archive) before starting the services.

6. Start. The first run builds the image.

   ```bash
   docker compose up -d
   ```

7. Check the result.

   ```bash
   docker compose ps
   docker compose logs sync
   curl http://127.0.0.1:3334/healthz
   # {"status":"ok"}
   ```

   `ingress` should show `healthy` after a few seconds. The sync log has one line for each platform that is not started, for example `[imessage] skipped: requires macos (host: linux, deployment: server)`. With no platform credentials it then prints `Watch daemon started with no active adapters.` and stays up.

A service that keeps restarting usually has a configuration error. `docker compose logs <service>` shows the cause:

| Message | Cause |
|---|---|
| `Ingress: INGRESS_TOKEN is required (at least 32 characters).` | The token is not set |
| `Web UI: basic-auth credentials are required ...` | `WEB_USER` or `WEB_PASS` is not set |
| `cannot open the archive: file is not a database` (the web UI prints `SQLITE_NOTADB`) | `DB_KEY` does not match the archive |
| `<NAME> and <NAME>_FILE are both set; set only one of them` | A secret is given twice |
| `<NAME>_FILE: cannot read the file ...` or `... is empty` | A secret file is missing, unreadable by uid 1000, or empty |
| `database is locked` | Not a configuration error: another service held the archive for more than 5 seconds, which can happen while a large archive is prepared at start. The restart tries again |

After you change `.env`, run `docker compose up -d` again. `docker compose restart` does not apply the new values.

## What runs where

khipuchat starts only the platforms that the host can run.

| Platform | Needs | On the server | On your Mac |
|---|---|---|---|
| Telegram, Discord, Slack, Email | network only | yes | yes |
| Signal with `SIGNAL_BACKEND=cli` | network only, plus a signal-cli daemon that you supply | yes | yes |
| Signal with the default Beeper backend | a desktop session | no | yes |
| Facebook Messenger | a desktop session | no | yes |
| WhatsApp, Zalo | a desktop session | no | yes |
| iMessage | macOS | no | yes |
| LinkedIn | nothing: [import-only](../README.md#linkedin-messages-import-only), never synced | import by hand | import by hand |

On the server, the daemon logs a skip line for each platform it cannot run. A one-shot sync of such a platform exits with status 1:

```bash
docker compose run --rm sync khipu sync whatsapp
# khipu sync whatsapp: whatsapp requires local-session, which this host does not provide (deployment: server)
```

A one-shot sync of a supported platform, and the status listing, work as they do locally:

```bash
docker compose run --rm sync khipu sync discord
docker compose exec sync khipu sync
```

The status listing can show `never` for iMessage, WhatsApp, and Zalo even though the server does not run them.

## Secrets: `.env` or secret files

**An environment file** (`.env`) is the simple choice. Docker passes its values to every service as environment variables, so anyone who can run Docker on the server can read them (for example with `docker inspect`).

**Secret files** keep the values out of `.env` and out of the container configuration. Set `<NAME>_FILE` to the path of a file that holds the value of `<NAME>`. One trailing newline is removed. Set `<NAME>` or `<NAME>_FILE`, never both. An empty or unreadable file is an error, and a broken secret setting makes every `khipu` command exit with status 1.

### Every secret setting

Only these names accept `<NAME>_FILE`. A `_FILE` setting for any other name is ignored.

| Name | Used for |
|---|---|
| `DB_KEY` | Archive encryption key |
| `INGRESS_TOKEN` | Master bearer token of the ingress |
| `INGRESS_SIGNING_KEY` | Key for [signed links](#signed-links) |
| `WEB_USER` | Web UI basic-auth user name |
| `WEB_PASS` | Web UI basic-auth password |
| `MCP_SECRET` | Bearer token of the stdio MCP server |
| `KHIPU_LLM_API_KEY` | LLM provider API key (reserved for a later feature) |
| `TELEGRAM_API_HASH` | Telegram API hash |
| `TELEGRAM_SESSION_STRING` | Telegram session |
| `DISCORD_TOKEN` | Discord bot token |
| `SLACK_USER_TOKEN` | Slack user token |
| `SLACK_COOKIE` | Slack session cookie |
| `EMAIL_IMAP_PASS` | IMAP password |
| `NTFY_TOKEN` | ntfy access token (reserved for a later feature) |
| `PUSHOVER_APP_TOKEN` | Pushover application token (reserved for a later feature) |
| `PUSHOVER_USER_KEY` | Pushover user key (reserved for a later feature) |
| `TELEGRAM_NOTIFY_BOT_TOKEN` | Telegram notification bot token (reserved for a later feature) |
| `INGRESS_TOKEN_<MODULE_ID>` | Token for one ingress module. The module id in uppercase, with `-` written as `_` |
| `SLACK_TOKEN_<ACCOUNT>`, `SLACK_COOKIE_<ACCOUNT>` | Per-account Slack credentials referenced from `khipu.config.json` |
| `MCP_TOKEN_<CLIENT>` | Token for one client of the [remote MCP endpoint](REMOTE-MCP.md) |

`<MODULE_ID>`, `<ACCOUNT>`, and `<CLIENT>` consist of uppercase letters, digits, and underscores.

### Generating tokens and keys

```bash
openssl rand -hex 32   # INGRESS_TOKEN (64 characters; the minimum is 32)
openssl rand -hex 32   # INGRESS_SIGNING_KEY, a separate value
openssl rand -hex 32   # DB_KEY, if you encrypt the archive
```

### Using secret files with compose

Create the files on the host. The services run as uid 1000, which must be able to read them. Run this once. A file that already holds a value is left as it is, so running the block again does not replace a key.

```bash
sudo install -d -m 755 /etc/khipuchat
sudo sh -c 'umask 077; test -s /etc/khipuchat/db_key || openssl rand -hex 32 > /etc/khipuchat/db_key'
sudo sh -c 'umask 077; test -s /etc/khipuchat/ingress_token || openssl rand -hex 32 > /etc/khipuchat/ingress_token'
sudo chown 1000:1000 /etc/khipuchat/db_key /etc/khipuchat/ingress_token
sudo chmod 400 /etc/khipuchat/db_key /etc/khipuchat/ingress_token
```

Keep a copy of `db_key` off the server (`sudo cat /etc/khipuchat/db_key` shows it). Without the key, the archive and its backups cannot be read.

`docker-compose.yml` contains a commented example. To leave that tracked file untouched, so that upgrades do not conflict, put the same settings in a `docker-compose.override.yml` next to it. Compose reads both.

```yaml
x-secret-files: &secret-files
  environment:
    DB_KEY_FILE: /run/secrets/db_key
    INGRESS_TOKEN_FILE: /run/secrets/ingress_token
  secrets:
    - db_key
    - ingress_token

services:
  sync: *secret-files
  web: *secret-files
  ingress: *secret-files
  mcp-http: *secret-files

secrets:
  db_key:
    file: /etc/khipuchat/db_key
  ingress_token:
    file: /etc/khipuchat/ingress_token
```

Leave `DB_KEY` and `INGRESS_TOKEN` empty in `.env`, then run `docker compose up -d`. Use the `db_key` lines only if the archive is new or already encrypted with that key. Copy the key to a safe place off the server before the first start.

If you replace the contents of a secret file later, run `docker compose up -d --force-recreate`.

### Outside compose

`_FILE` settings apply to `khipu` commands, which is what every compose service runs. Direct starts such as `npm run sync:telegram`, `npm run web`, or the macOS background sync agent do not read them (`src/ingress/server.ts` and `src/backup.ts` are the exceptions). The database key is the other exception: every process that opens the archive takes `DB_KEY` or `DB_KEY_FILE` from its environment or, when neither is set there, from the `.env` of the project directory, so a direct start does not create an unencrypted archive by mistake. A key file it cannot read, or an empty one, stops it with the same message as `khipu`, before the archive file is created.

- Every `khipu` command also takes a `_FILE` setting from the `.env` of the current directory and from the `.env` of the project directory. For each setting, the process environment wins, then the current directory, then the project directory. The conflict, unreadable-file, and empty-file errors apply to these settings too, and a `<NAME>` in one of these places conflicts with a `<NAME>_FILE` in another.
- An empty line is also a setting: `<NAME>_FILE=` or `<NAME>=` with no value, in the process environment or in a `.env`, wins over the same key lower down in that order when `khipu` looks for secret files. One exception applies afterwards: `khipu mcp --http` also loads the project `.env` itself, so there an empty line in the current directory's `.env` does not hide the project's `MCP_TOKEN_<CLIENT>` or `MCP_TOKEN_<CLIENT>_FILE`. The plain value is then used, and the `_FILE` setting stops the start with `its token was not loaded`.
- A relative path in a `_FILE` setting is resolved against the current directory, wherever the setting is written. Use an absolute path.
- Direct starts do not take `_FILE` settings from these files. The two exceptions, `src/ingress/server.ts` and `src/backup.ts`, load the `.env` of the current directory only.
- Outside compose, only some entry points load `.env`. In particular the web UI does not (see [Reaching the web UI](#reaching-the-web-ui)). If `KHIPU_DEPLOYMENT` or `SIGNAL_BACKEND` is set only in `.env`, scripts that do not load that file do not see it: `npm run sync` and every per-platform sync except Telegram and Slack, whether started with `npm run` or with `khipu sync <platform>`. Export these two settings in the shell instead. Compose passes `.env` to every service, so this does not apply there.

## Database key

With `DB_KEY` set, the archive is encrypted with SQLCipher. Without it, the server starts, and `sync`, `web`, and `ingress` each log `warning: archive stored unencrypted (DB_KEY is not set)`.

- **Set the key before the first start.** Setting `DB_KEY` for an existing unencrypted archive does not encrypt it: the services can no longer open it and restart in a loop. Remove the setting to recover.
- **If you lose the key, the archive and every backup of it are unreadable.** There is no recovery. Keep a copy off the server, apart from the backups.
- **A key stored next to the data weakens at-rest protection.** Whoever takes the whole server disk gets `.env` or `/etc/khipuchat/db_key` together with the archive. The key still protects copies of the archive that leave the server, such as backups.
- Use a hex value from `openssl rand -hex 32`. Double quote characters are removed from the key, and Compose interprets `$` (see [First start](#first-start)).
- The key encrypts the database only. Stored media files and `.env` are not encrypted.

## Settings fixed by compose

`docker-compose.yml` sets these in each service's `environment`, which takes precedence over `.env`. Values for them in `.env` have no effect, so a file copied from another machine cannot move the data or switch off platform gating.

| Setting | Value | Services |
|---|---|---|
| `KHIPU_DEPLOYMENT` | `server` | all |
| `KHIPU_DB_PATH` | `/app/data/khipuchat.db` | all |
| `MEDIA_DIR` | `/app/data/media` | all |
| `KHIPU_OCR_CACHE_DIR` | `/home/node/.cache/khipuchat/tesseract` | all |
| `WEB_HOST`, `WEB_PORT` | `0.0.0.0`, `3333` | `web` |
| `INGRESS_HOST`, `INGRESS_PORT` | `0.0.0.0`, `3334` | `ingress` |
| `MCP_HTTP_HOST`, `MCP_HTTP_PORT` | `0.0.0.0`, `3335` | `mcp-http` (optional profile) |

`0.0.0.0` is the address inside the container. On the host, the ports are published on `127.0.0.1` only.

Where the data lives:

| Volume | Mounted at | Content | Back it up |
|---|---|---|---|
| `khipuchat_khipu-data` | `/app/data` | Archive and its `-wal` and `-shm` files, `media/`, `backups/` | yes |
| `khipuchat_model-cache` | `/home/node/.cache/khipuchat` | Embedding model and OCR data, downloaded again when missing | no |

## Adding to compose: the override file

Several sections below add settings, mounts, or services. Put them in `docker-compose.override.yml` next to `docker-compose.yml`, so that the tracked file stays untouched. Compose reads both files and merges them.

All snippets go into that one file:

- Write each top-level key (`services`, `volumes`, `secrets`) and each service name once, and put the keys of all snippets under it.
- A YAML alias such as `sync: *registry` stands for the whole service entry. To add keys to that service, write `<<: *registry` and the new keys under `sync:`. A key that you write there (`volumes`, `environment`, `secrets`) replaces the one from the alias, so repeat the entries you still need.
- A service can have only one entry, so to use two aliases on it, merge both: `<<: [*secret-files, *registry]`.
- Check the result before you start it: `docker compose config -q` prints nothing when the files are valid.

For example, with the `x-secret-files` block from [secret files](#using-secret-files-with-compose) and the `x-registry` block from [the account registry](#several-accounts-the-account-registry) written above `services`, and the [Telegram session](#telegram-session) secret file on `sync`:

```yaml
services:
  sync:
    <<: [*secret-files, *registry]
    # These two keys replace the ones from *secret-files: repeat its entries.
    environment:
      DB_KEY_FILE: /run/secrets/db_key
      INGRESS_TOKEN_FILE: /run/secrets/ingress_token
      TELEGRAM_SESSION_STRING_FILE: /run/secrets/telegram_session
    secrets:
      - db_key
      - ingress_token
      - telegram_session
  web:
    <<: [*secret-files, *registry]
  ingress:
    <<: [*secret-files, *registry]
  mcp-http:
    <<: [*secret-files, *registry]
```

The top-level `secrets` key then needs `db_key`, `ingress_token`, and `telegram_session`.

## Several accounts: the account registry

Without a registry file, each platform has at most one account, read from `.env`. To sync several accounts of a platform, list them in `khipu.config.json`. The image does not contain this file: create it on the server and mount it into the services.

1. Create `khipu.config.json` next to `docker-compose.yml`. The top-level keys are platform names, each entry needs a `name`, and the other fields use the same names as in `.env`. A value that starts with `$` is read from the environment, which keeps the secrets out of the file:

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
       { "name": "work", "SLACK_USER_TOKEN": "$SLACK_TOKEN_WORK" },
       { "name": "side", "SLACK_USER_TOKEN": "$SLACK_TOKEN_SIDE", "SLACK_COOKIE": "$SLACK_COOKIE_SIDE" }
     ],
     "signal": [{ "name": "default" }]
   }
   ```

2. Define the variables it refers to in `.env`, here `SLACK_TOKEN_WORK`, `SLACK_TOKEN_SIDE`, and `SLACK_COOKIE_SIDE`. Of the per-account names, only `SLACK_TOKEN_<ACCOUNT>` and `SLACK_COOKIE_<ACCOUNT>` can also come from [secret files](#secrets-env-or-secret-files).

3. Make the file readable by uid 1000. With only `$` references in it, `chmod 644 khipu.config.json` is enough. A file that contains secrets should instead belong to uid 1000 with mode 400.

4. Mount it read-only in `docker-compose.override.yml`:

   ```yaml
   x-registry: &registry
     volumes:
       - type: bind
         source: ./khipu.config.json
         target: /app/khipu.config.json
         read_only: true
         bind:
           create_host_path: false

   services:
     sync: *registry
     web: *registry
     ingress: *registry
     mcp-http: *registry
   ```

   With `create_host_path: false`, a missing file is an error. The short `source:target` form would silently create a directory in its place.

5. Apply it, and again after every change to the file:

   ```bash
   docker compose up -d --force-recreate
   docker compose logs --tail 30 sync
   ```

   The sync log has one `[<platform>/<account>] polling every ...` line for each account.

Rules that apply once the file lists any account:

- **Only listed accounts are synced.** A platform that is left out is skipped even if its credentials are in `.env`.
- **A Signal account on the signal-cli backend must be listed** (`"signal": [{ "name": "default" }]`). The automatic `default` Signal account exists only without a registry file.
- A `$` reference to a variable that is not set stops the sync daemon with `Missing env var "..." for account "..."`, and the service restarts in a loop.
- Messages are stored under the account name. Name the account that you already sync `default`, so that it continues where it was.
- Sync one account by hand with `<platform>@<name>`, for example `docker compose run --rm sync khipu sync slack@work` (for Telegram, stop `sync` first, see below).

## Telegram session

**You cannot log in to Telegram inside the container.** The login writes the session to `/app/.env`, which the runtime user cannot write and which would not survive a new container anyway. Create a session for the server on your laptop, then store it on the server host.

**Do not reuse the Mac's session string.** Telegram can revoke an authorization that is used from two places at once (`AUTH_KEY_DUPLICATED`).

1. On the laptop, in a khipuchat installation where `khipu` is on the PATH, make an empty scratch directory with a `.env` of its own:

   ```bash
   mkdir -m 700 ~/khipu-server-session
   cd ~/khipu-server-session
   touch .env && chmod 600 .env
   ```

   Edit that `.env` so that it contains these six lines, with your values, an empty session, and two empty `_FILE` settings:

   ```
   TELEGRAM_API_ID=your_api_id
   TELEGRAM_API_HASH=your_api_hash
   TELEGRAM_PHONE_NUMBER=+1234567890
   TELEGRAM_SESSION_STRING=
   TELEGRAM_API_HASH_FILE=
   TELEGRAM_SESSION_STRING_FILE=
   ```

   Keep the two `_FILE` lines, and keep them empty. `khipu` also takes `_FILE` settings from the `.env` of your installation's project directory, and these lines hide those two (see [Outside compose](#outside-compose)). Without them, a `TELEGRAM_SESSION_STRING_FILE` there would give this run the laptop's own session, and a `TELEGRAM_API_HASH_FILE` there would stop the command because the hash is set twice.

2. Log in from that directory:

   ```bash
   env -u TELEGRAM_SESSION_STRING -u TELEGRAM_SESSION_STRING_FILE -u TELEGRAM_API_HASH_FILE -u MEDIA_DIR \
     KHIPU_DB_PATH="$PWD/session.db" khipu sync telegram
   ```

   Keep the `KHIPU_DB_PATH` part: without it the command writes into your real archive. Enter the phone number, the code, and your 2FA password if you have one. When `Auth saved` appears, press Ctrl+C. The session is now in the scratch `.env`.

3. Bring the session to the server in one of two ways. Both are files on the host, so the session survives container recreation and image rebuilds.

   **In `.env`.** Show the line with `grep '^TELEGRAM_SESSION_STRING=' .env` and put it in the server's `.env`, together with `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `TELEGRAM_PHONE_NUMBER`.

   **As a secret file.** Copy the value alone to the server:

   ```bash
   (umask 077; sed -n 's/^TELEGRAM_SESSION_STRING=//p' .env > session.txt)
   scp session.txt you@your-server:telegram_session
   ```

   On the server:

   ```bash
   sudo install -d -m 755 /etc/khipuchat
   sudo install -o 1000 -g 1000 -m 400 ~/telegram_session /etc/khipuchat/telegram_session
   rm ~/telegram_session
   ```

   Add to `docker-compose.override.yml` (see [the override file](#adding-to-compose-the-override-file)):

   ```yaml
   services:
     sync:
       environment:
         TELEGRAM_SESSION_STRING_FILE: /run/secrets/telegram_session
       secrets:
         - telegram_session

   secrets:
     telegram_session:
       file: /etc/khipuchat/telegram_session
   ```

   Keep `TELEGRAM_SESSION_STRING` empty in the server's `.env`, and keep the other three Telegram settings there.

4. Start with `docker compose up -d` and check `docker compose logs sync`. Then delete the scratch directory on the laptop, which holds the session and any messages it fetched: `cd ~ && rm -r ~/khipu-server-session`.

The server session appears in Telegram under Settings, Devices. Ending it there signs the server out.

To run a one-off Telegram sync, stop the daemon first, so that the session is not in use twice:

```bash
docker compose stop sync
docker compose run --rm sync khipu sync telegram --backfill-only   # exits instead of staying to listen
docker compose up -d
```

Never run `khipu sync telegram` in a container without a session: it prompts for a login that it cannot save. With a registry file, use `khipu sync telegram@<name>`. Give each Telegram account in the registry its own session, in its own variable (for example `$TELEGRAM_SESSION_WORK`). Such a variable has no `_FILE` form, so it belongs in `.env`.

## Signal through signal-cli

On a server, Signal needs `SIGNAL_BACKEND=cli` and a [signal-cli](https://github.com/AsamK/signal-cli) daemon. `docker-compose.yml` does not include one: choose a signal-cli container image that you trust. khipuchat talks to the daemon through a UNIX socket on a shared volume, not over TCP, and reads attachments from a second shared volume.

1. Add the settings to `.env`:

   ```
   SIGNAL_BACKEND=cli
   SIGNAL_CLI_SOCKET=/run/signal-cli/socket
   SIGNAL_CLI_ATTACHMENTS_DIR=/signal-attachments
   ```

2. Add the services to `docker-compose.override.yml`. Replace `<your-signal-cli-image>`. The `command` assumes that the image's entry point is `signal-cli`; adjust it if not.

   ```yaml
   services:
     # Gives the new volumes to uid 1000, then exits.
     signal-init:
       image: khipuchat:local
       user: root
       network_mode: none
       command: ["chown", "1000:1000", "/run/signal-cli", "/var/lib/signal-cli", "/var/lib/signal-cli/attachments"]
       volumes: &signal-volumes
         - signal-cli-socket:/run/signal-cli
         - signal-cli-data:/var/lib/signal-cli
         - signal-cli-attachments:/var/lib/signal-cli/attachments

     signal-cli:
       image: <your-signal-cli-image>
       user: "1000:1000"
       command: ["--config", "/var/lib/signal-cli", "daemon", "--socket", "/run/signal-cli/socket", "--receive-mode=manual"]
       restart: unless-stopped
       depends_on:
         signal-init:
           condition: service_completed_successfully
       volumes: *signal-volumes
       logging:
         driver: json-file
         options:
           max-size: "10m"
           max-file: "3"

     sync:
       volumes:
         - signal-cli-socket:/run/signal-cli
         - signal-cli-attachments:/signal-attachments:ro

   volumes:
     signal-cli-socket:
     signal-cli-data:
     signal-cli-attachments:
   ```

   The socket must be writable by uid 1000, which khipuchat runs as. Running the daemon as the same user takes care of that, and lets khipuchat read the attachments.

   **Keep `--receive-mode=manual`.** khipuchat connects only while it polls. In the default mode the daemon receives messages as soon as it starts, and those that arrive between two polls are not stored. The sync then fails on each poll with a message that names the option. On a Mac, see [the LaunchAgent in the README](../README.md#signal-without-beeper-signal-cli-macos).

3. Build, start the daemon, and link it to your Signal account as a secondary device:

   ```bash
   docker compose build
   docker compose up -d signal-cli
   docker compose run --rm sync khipu sync signal --link
   ```

   Scan the QR code from Signal on your phone (Settings, Linked devices, Link new device) within two minutes.

4. Start the stack with `docker compose up -d`.

Things to know:

- With a [registry file](#several-accounts-the-account-registry), list the account: `"signal": [{ "name": "default" }]`.
- Link one account only. khipuchat does not name an account in its requests, so a daemon that holds several refuses them.
- Only messages from the time of linking onward are archived.
- The `signal-cli-data` volume holds the keys of the linked device. Treat it as a secret. `docker compose down -v` deletes it, and you then link again.
- If the daemon is down, the sync log shows a Signal error on each poll and the other platforms continue.
- A received message that could not be stored waits in `signal-pending.<account>.jsonl` next to the archive, in plain text, and is tried again on each poll.
- The daemon also prints each received message to its output. To recover messages from it, save the output to a file (`docker compose logs --no-log-prefix signal-cli > daemon.log`), copy the file where the `sync` container can read it, and run `khipu import signal-daemon-log <file>` there. The `max-size` and `max-file` settings above limit how far back it goes. See [the README](../README.md#recovering-messages-from-the-daemon-log).

## Slack from a server

Slack session tokens (`xoxc-`, used with the `d` cookie in `SLACK_COOKIE`) belong to a browser login. Using them from a datacenter IP address may trigger Slack's unusual-access checks. This deployment setup neither detects that nor signs you in again: detection and re-authentication belong to the Slack integration. Watch the sync log for `[slack/<account>] error:` lines, and be ready to replace the token and cookie (then `docker compose up -d`).

## Exposing the ingress

The ingress listens on `127.0.0.1:3334` on the host and speaks plain HTTP. Put one of the following in front of it for TLS. Each one runs on the host itself. Do not publish port 3334 or 3333 on a public interface.

Every request needs a token except `GET /healthz`. Send it as `Authorization: Bearer <token>`, or as the password of HTTP Basic credentials with any user name. Tokens in the query string are refused. `HEAD /healthz` needs a token too, so configure uptime monitors to use `GET`.

Behind a proxy or tunnel, set `INGRESS_TRUST_PROXY=true` in `.env` so that rejected requests are logged with the client address the proxy forwards. The address is used in logs only.

The phone (OwnTracks) and laptop location reports of the presence feature post to this ingress under `/v1/presence/`: see [PRESENCE.md](PRESENCE.md).

Notification buttons (ntfy and Pushover) are [signed links](#signed-links) under `/v1/notify/a/`: see [NOTIFY.md](NOTIFY.md#callback-links).

### Caddy

Point a DNS name at the server, open ports 80 and 443, and use this `Caddyfile`. The global block keeps [signed link](#signed-links) credentials out of Caddy's logs.

```
{
	log default {
		format filter {
			request>uri regexp (/v1/[^/]+/a/)[^/?]+ ${1}redacted
		}
	}
}

khipu.example.com {
	reverse_proxy 127.0.0.1:3334
}
```

### Cloudflare Tunnel

No inbound port is needed. This requires a domain managed in Cloudflare.

```bash
cloudflared tunnel login
cloudflared tunnel create khipu-ingress
cloudflared tunnel route dns khipu-ingress khipu.example.com
```

`config.yml`:

```yaml
tunnel: khipu-ingress
credentials-file: /home/<you>/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: khipu.example.com
    service: http://127.0.0.1:3334
  - service: http_status:404
```

```bash
cloudflared tunnel run khipu-ingress
```

For unattended use, run `cloudflared` as a system service (see Cloudflare's documentation).

### Tailscale

Use **Serve** when every client is a device on your tailnet:

```bash
tailscale serve --bg 3334
tailscale serve status
```

Use **Funnel** when a client outside your tailnet must reach the ingress, such as a third-party webhook. It makes the URL public:

```bash
tailscale funnel --bg 3334
tailscale funnel status
```

Both need MagicDNS and HTTPS certificates enabled for the tailnet, and Funnel must be allowed for the machine in the tailnet policy. The URL is `https://<machine>.<tailnet>.ts.net`. Funnel accepts the public ports 443, 8443, and 10000 only. If you publish more than one local port from the same machine (the ingress, the web UI, the remote MCP endpoint), give each its own port with `--https=<port>`.

### Verify with ping

Run these from another machine against the public URL, so that the proxy or tunnel is part of the test. On the server, read the token with `grep '^INGRESS_TOKEN=' .env` (or from the secret file).

```bash
curl -i https://khipu.example.com/healthz
# 200 {"status":"ok"}

curl -i https://khipu.example.com/v1/ping
# 401 {"error":"unauthorized"}

curl -i -H "Authorization: Bearer <INGRESS_TOKEN>" https://khipu.example.com/v1/ping
# 200 {"ok":true}
```

The ingress serves only `/healthz`, `/v1/ping`, and the routes of registered modules under `/v1/<module id>`. No module is registered in this version, and the ingress cannot query messages or run MCP tools.

## Signed links

Some clients, such as a notification button on a phone, cannot send an `Authorization` header. An ingress module can allow a signed link for them:

```
https://khipu.example.com/v1/<module id>/<prefix>/<payload>.<expiry>.<signature>
```

No module in this version uses signed links. The setup is here for the features that will.

- Enable them with `INGRESS_SIGNING_KEY`: at least 32 characters, generated with `openssl rand -hex 32`, and different from every token. With a shorter value the ingress refuses to start. Without a key, no request is authenticated by a link, and the ingress logs `signed links disabled` if a module expects them.
- **A signed link is a credential.** Anyone who has it can use it for that module until it expires. The module that creates the link chooses the lifetime and whether it works only once.
- Changing `INGRESS_SIGNING_KEY` (then `docker compose up -d`) revokes every outstanding link at once.

The credential is part of the URL path, so it can appear in **reverse proxy or tunnel access logs** and in **browser history**. The ingress writes `<capability>` in its own logs, but it cannot control the others:

- **Caddy.** Access logging is off unless a site has a `log` directive, but Caddy's error log includes the request URL, for example while the ingress is down. The `log default` filter in the [Caddyfile above](#caddy) redacts both. Its pattern assumes the module prefix `a`; adjust it for any other prefix. If you enable access logging and prefer to drop the entries for those paths, add this inside the site block next to `log` (it does not affect the error log, so keep the filter):

  ```
  @capability path_regexp ^/v1/[^/]+/a/
  log_skip @capability
  ```

- **Cloudflare Tunnel.** Do not run `cloudflared` with `--loglevel debug`, which logs request URLs, and treat its logs as sensitive at any level. Cloudflare terminates TLS, so it sees the full URL; what it records is governed by your Cloudflare account settings.
- **Tailscale or another proxy.** Check what its logs record, and restrict who can read them.
- **Browser history.** Delete the entry on shared devices. Expired links are refused.

## Reaching the web UI

The web UI shows your whole archive. Keep it private: do not put it behind a public proxy or Funnel. In compose it requires `WEB_USER` and `WEB_PASS`, and the password protects every route.

**SSH tunnel.** On your laptop:

```bash
ssh -L 3333:127.0.0.1:3333 you@your-server
```

Then open `http://127.0.0.1:3333`. If port 3333 is already in use on the laptop, use `-L 13333:127.0.0.1:3333` and open port 13333.

**Private network.** With Tailscale, serve it to your tailnet only, on a port that is not funneled:

```bash
tailscale serve --bg --https=8443 3333
tailscale funnel status   # confirm that this port is not marked as public
```

**Outside compose** (`khipu web` or `npm run web`), the web UI does not load `.env`: export `WEB_USER`, `WEB_PASS`, `WEB_HOST`, `WEB_PORT`, `DB_KEY`, and `KHIPU_DEPLOYMENT` in the shell. The exception is the `_FILE` forms with `khipu web` (not `npm run web`): like every `khipu` command, it takes `WEB_USER_FILE`, `WEB_PASS_FILE`, and `DB_KEY_FILE` from `.env` too (see [Outside compose](#outside-compose)). Set each of these three either as a value or as a `_FILE` setting, not both. Without credentials it only listens on a loopback address. For IPv6 loopback, write `WEB_HOST=::1` without brackets.

## MCP access

The ingress does not serve MCP. There are two other ways in, and both read the server's archive.

### Over stdio

A client that can start a command needs no published port:

```bash
docker compose run --rm -T sync khipu mcp
```

From another machine, configure the MCP client to run it over SSH, for example with the command `ssh` and the arguments `you@your-server` and `cd /opt/khipuchat && docker compose run --rm -T sync khipu mcp`. Protocol messages use standard output. The notices on standard error, including one saying that Claude Desktop is not configured, are harmless. Leave `MCP_SECRET` unset unless your client can send it with each tool call.

### Remote endpoint (optional profile)

For cloud clients, `docker-compose.yml` has an `mcp-http` service in the `remote-mcp` profile. Put at least one `MCP_TOKEN_<CLIENT>` (32 characters or more, see [REMOTE-MCP.md](REMOTE-MCP.md)) in `.env`, then:

```bash
docker compose --profile remote-mcp up -d
curl http://127.0.0.1:3335/healthz
# {"status":"ok"}
```

Without a token the service restarts in a loop. Publish `127.0.0.1:3335` with a tunnel as described in [REMOTE-MCP.md](REMOTE-MCP.md).

Its log contains this warning, which is expected here:

```
remote MCP warning: 0.0.0.0 is not a loopback address; the endpoint is reachable from the network without TLS. Publish it through a TLS tunnel instead.
```

Inside the container the endpoint must listen on `0.0.0.0`, or the published port could not reach it. On the host the port is bound to `127.0.0.1` only. Other containers on the same compose network can reach it too, and need a token like anyone else.

## Local LLM with Ollama

You can run a model server as one more compose service. Add to `docker-compose.override.yml`:

```yaml
services:
  ollama:
    image: ollama/ollama
    restart: unless-stopped
    volumes:
      - ollama-models:/root/.ollama
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

volumes:
  ollama-models:
```

It publishes no port: only the other services on the compose network can reach it. Add to `.env`:

```
OLLAMA_HOST=http://ollama:11434
KHIPU_LLM_LOCAL_HOSTS=ollama
```

Then start it, download a model, and ask a question:

```bash
docker compose up -d
docker compose exec ollama ollama pull qwen2.5
docker compose exec sync khipu ask "who did I talk to last week?"
```

`khipu ask` uses `OLLAMA_HOST` and `OLLAMA_MODEL` (default `qwen2.5`) unless `KHIPU_LLM_BASE_URL` and `KHIPU_LLM_MODEL` are set. The model needs memory and disk space on top of what khipuchat uses.

`KHIPU_LLM_LOCAL_HOSTS` belongs to the llm-provider feature (see the README section "LLM provider and cloud opt-in"). An endpoint whose hostname is neither a loopback address nor listed there counts as a cloud provider, which is refused unless cloud use is allowed. Listing `ollama` makes the service count as local, so that local-only routing works while cloud providers stay disallowed. Do not set `KHIPU_LLM_ALLOW_CLOUD` for this. The list takes hostnames only (no scheme, port, or IP address), and by listing a name you assert that it is a private destination under your control.

## Data files

Some features keep a configuration file next to the archive. No feature in this version reads one yet.

| File | Default location on the server | Setting that overrides it | Owning feature |
|---|---|---|---|
| `khipu.triage.json` | `/app/data/khipu.triage.json` | `KHIPU_TRIAGE_CONFIG` | triage-agent |
| `khipu.notify.json` | `/app/data/khipu.notify.json` | `KHIPU_NOTIFY_CONFIG` | notifier |
| `khipu.actions.json` | `/app/data/khipu.actions.json` | `KHIPU_ACTIONS_CONFIG` | action-runner |

- The default is the directory of the archive, so the files are in the `khipu-data` volume and survive rebuilds.
- A setting takes a file path. Use an absolute path under `/app/data`: a relative one is resolved against the current directory, which is read-only in the container.
- Outside compose, these settings are read from the process environment only, not from the project `.env`.
- The account registry is not one of these files. It is read from `/app/khipu.config.json` (see [the account registry](#several-accounts-the-account-registry)).

To copy a file into the volume with the right owner (here the triage file from the current directory):

```bash
docker compose run --rm --no-deps -T --user root -v "$PWD/khipu.triage.json":/in.json:ro sync \
  sh -c 'cp /in.json /app/data/khipu.triage.json && chown node:node /app/data/khipu.triage.json && chmod 600 /app/data/khipu.triage.json'
```

## Backups

`khipu backup` takes a consistent copy of the archive while the services keep running:

```bash
docker compose exec sync khipu backup
# Backup written: /app/data/backups/khipuchat-20260101-030000.db
# Size: 122880 bytes
# Messages verified: 1234
```

The copy is checked before it gets its final name. If `DB_KEY` is set, the backup is encrypted with the same key. If it is not set, the backup is **not** encrypted.

**A backup that stays on the server is not a backup.** It shares the disk and the volume with the archive. Ship it to another machine, for example with this script run daily by cron:

```bash
#!/bin/sh
set -eu
cd /opt/khipuchat                 # your checkout
dest=/var/backups/khipuchat
mkdir -p "$dest"
output=$(docker compose exec -T sync khipu backup)
file=$(printf '%s\n' "$output" | sed -n 's/^Backup written: //p')
docker compose cp "sync:$file" "$dest/"
docker compose exec -T sync rm "$file"
rsync -a "$dest/" you@other-host:khipuchat-backups/
```

Nothing deletes old backups, either in the volume or at the destination. Decide on a retention rule.

The command copies the database only. Also copy:

- stored media: `docker compose cp sync:/app/data/media /var/backups/khipuchat/` (the directory exists once an image has been synced);
- `.env`, `docker-compose.override.yml`, secret files, and `khipu.config.json` if you use one, stored securely;
- [data files](#data-files), if you have any (`docker compose cp sync:/app/data/<name> /var/backups/khipuchat/`);
- `DB_KEY`, kept apart from the backups.

Things to know about `--out`:

- The path is inside the container. Use an absolute path under `/app/data`: a relative path points into the read-only application directory.
- The parent directory must already exist (`/app/data/backups` is created by the first backup without `--out`).
- An existing file is never overwritten.
- Never name the output after the archive with a suffix such as `-journal`, `-wal`, or `-shm`. `--out /app/data/khipuchat.db-journal` is accepted, and SQLite later discards the file.

A backup that is killed midway can leave `<out>.partial` behind. Delete it by hand.

## Restoring a backup or moving an existing archive

The same procedure restores a server backup and moves an archive from your Mac to the server.

**Always start from a file written by `khipu backup`.** Never copy a live `.db` file: recent messages may still be in its `-wal` file. Do not use `docker compose cp` to put a database into the volume either: it does not guarantee that uid 1000 owns the file, and an old `-wal` file next to a replaced database can corrupt it.

1. Get the backup file onto the server. For a Mac archive, run this on the Mac from the project directory, so that `DB_KEY` is read from `.env`, then copy the file:

   ```bash
   khipu backup
   ssh you@your-server mkdir -p restore
   scp backups/khipuchat-<timestamp>.db you@your-server:restore/
   ```

   The first line prints the actual path: the `backups` directory is next to the archive.

   For a server backup that you shipped to another machine, run this there:

   ```bash
   ssh you@your-server mkdir -p restore
   scp khipuchat-backups/khipuchat-<timestamp>.db you@your-server:restore/
   ```

2. On the server, set `DB_KEY` (or `DB_KEY_FILE`) to the key the backup was made with. For an unencrypted backup, leave it unset.

3. Build the image and stop everything. Also close any `docker compose run` session that still uses the archive.

   ```bash
   docker compose build
   docker compose --profile remote-mcp down
   ```

4. Install the file with a one-off root container. It moves the current archive and its companion files together into `/app/data/pre-restore-<timestamp>/`, copies the backup into place, and gives it to uid 1000.

   ```bash
   BACKUP_DIR="$HOME/restore"
   BACKUP_FILE="khipuchat-<timestamp>.db"

   docker compose run --rm --no-deps -T --user root -v "$BACKUP_DIR":/restore:ro sync sh -eu -c '
     src="/restore/$1"
     test -f "$src"
     old="/app/data/pre-restore-$(date -u +%Y%m%d-%H%M%S)"
     mkdir "$old"
     for f in /app/data/khipuchat.db /app/data/khipuchat.db-wal /app/data/khipuchat.db-shm /app/data/khipuchat.db-journal; do
       if [ -e "$f" ]; then mv "$f" "$old/"; fi
     done
     cp "$src" /app/data/khipuchat.db
     chown -R node:node "$old"
     chown node:node /app/data/khipuchat.db
     chmod 600 /app/data/khipuchat.db
     ls -ln /app/data "$old"
   ' sh "$BACKUP_FILE"
   ```

   If the file is not found, the command fails without changing anything.

5. Check that the key opens the archive and compare the message count with the one printed when the backup was made. The check copy is discarded with the container.

   ```bash
   docker compose run --rm --no-deps -T sync khipu backup --out /tmp/check.db
   # ... Messages verified: 1234
   ```

   **If step 4 or step 5 fails, do not start the services.** Fix the cause (file name, backup file, or key) and repeat the step, or [go back to the previous archive](#going-back-to-the-previous-archive).

6. Start the services:

   ```bash
   docker compose up -d
   # with the optional remote MCP endpoint:
   # docker compose --profile remote-mcp up -d
   ```

If you ran step 4 more than once, each run created another `pre-restore-<timestamp>` directory. The **earliest** one holds your original archive; the later ones hold copies that an earlier run installed. Delete none of them until you are satisfied with the result.

Once you are satisfied, delete the `pre-restore-<timestamp>` directory (`docker compose exec sync rm -r /app/data/pre-restore-<timestamp>`).

### Going back to the previous archive

**Do not just move the old files back over the restored ones.** The restored database can have its own `-wal` and `-shm` files. Left next to the old database, they are applied to it and corrupt it. Use this procedure, which moves the current files out of the way first.

1. Close any `docker compose run` session that uses the archive (`docker compose down` does not stop it). Then stop everything, and find the name of the directory that step 4 created (the earliest one, if there are several):

   ```bash
   docker compose --profile remote-mcp down
   docker compose run --rm --no-deps -T sync ls /app/data
   ```

2. Swap the files. The current `khipuchat.db` and its `-wal`, `-shm`, and `-journal` files are moved together into a new `/app/data/replaced-<timestamp>/` directory. Then the old database and whichever of those files it has are moved back.

   ```bash
   OLD_SET="pre-restore-<timestamp>"

   docker compose run --rm --no-deps -T --user root sync sh -eu -c '
     case "$1" in
       pre-restore-?*) ;;
       *) echo "not a pre-restore directory name: $1" >&2; exit 1 ;;
     esac
     old="/app/data/$1"
     test -f "$old/khipuchat.db" || { echo "no khipuchat.db in $old" >&2; exit 1; }
     aside="/app/data/replaced-$(date -u +%Y%m%d-%H%M%S)"
     mkdir "$aside"
     for s in "" -wal -shm -journal; do
       f="/app/data/khipuchat.db$s"
       if [ -e "$f" ]; then mv "$f" "$aside/"; fi
     done
     for s in "" -wal -shm -journal; do
       f="$old/khipuchat.db$s"
       if [ -e "$f" ]; then
         mv "$f" /app/data/
         chown node:node "/app/data/khipuchat.db$s"
       fi
     done
     chown -R node:node "$aside"
     ls -ln /app/data "$aside"
   ' sh "$OLD_SET"
   ```

   If the directory or its `khipuchat.db` is not found, the command fails without changing anything.

   **If this script is interrupted, do not start anything yet.** Look at both places with `docker compose run --rm --no-deps -T sync ls /app/data /app/data/<pre-restore directory>`.

   - If the pre-restore directory still contains `khipuchat.db`, nothing has been moved back: run the script again.
   - If it no longer does, move every remaining file there (`khipuchat.db-wal`, `-shm`, `-journal`) into `/app/data`, so that the old database is complete again. Put the directory name from step 1 in the first line:

     ```bash
     OLD_SET="pre-restore-<timestamp>"

     docker compose run --rm --no-deps -T --user root sync sh -eu -c '
       case "$1" in
         pre-restore-?*) ;;
         *) echo "not a pre-restore directory name: $1" >&2; exit 1 ;;
       esac
       old="/app/data/$1"
       test -d "$old" || { echo "no such directory: $old" >&2; exit 1; }
       test ! -e "$old/khipuchat.db" || { echo "khipuchat.db is still in $old: run the swap script again" >&2; exit 1; }
       test -f /app/data/khipuchat.db || { echo "no khipuchat.db in /app/data" >&2; exit 1; }
       for f in "$old"/khipuchat.db-*; do
         if [ -e "$f" ]; then mv "$f" /app/data/; fi
       done
       chown node:node /app/data/khipuchat.db*
       ls -ln "$old" /app/data
     ' sh "$OLD_SET"
     ```

     If the command prints an error, nothing was changed: do not start the services. Otherwise it lists the pre-restore directory and `/app/data`. Before you continue, confirm that no `khipuchat.db-*` file remains in the pre-restore directory: the old database must not start without its `-wal` file.

3. Set `DB_KEY` (or the contents of the `DB_KEY_FILE` file) back to the key of the old archive. If the old archive was not encrypted, leave it unset.

4. Check that the key opens the archive, with the command from step 5 above. Do not start the services if it fails.

5. Start the services with `docker compose up -d`, adding `--profile remote-mcp` if you use it.

When you no longer need the restored database, delete the `replaced-<timestamp>` directory.

**Media does not follow a Mac archive.** The archive stores absolute media paths, and they are not rewritten, so images synced on the Mac are not found on the server. Their messages and OCR text are kept.

To restore the media of a **server** backup, where the paths still match, run this with the directory that contains your copied `media/` folder:

```bash
docker compose run --rm --no-deps -T --user root -v /var/backups/khipuchat:/restore:ro sync \
  sh -c 'mkdir -p /app/data/media && cp -R /restore/media/. /app/data/media/ && chown -R node:node /app/data/media'
```

## Migrating from the old volume layout

Earlier versions of `docker-compose.yml` used three volumes: `db-data` (mounted at the database file path), `hf-cache`, and `media-data`. The current file uses `khipu-data` and `model-cache`, and does not read the old ones.

Because `db-data` was mounted at the path of the database file, it became a directory and normally holds no usable database. Either start fresh, or take a `khipu backup` of an existing local archive and [restore it](#restoring-a-backup-or-moving-an-existing-archive) before the first start.

The old volumes are left orphaned. After stopping the old containers, check what they hold:

```bash
docker compose down
docker compose build
docker volume ls   # the names start with the project name, normally khipuchat_
docker run --rm --user root -v khipuchat_db-data:/old:ro khipuchat:local ls -laR /old
docker run --rm --user root -v khipuchat_media-data:/old:ro khipuchat:local ls -laR /old
```

If `media-data` holds files, copy them to a directory on the host before you remove it, or keep the volume (leave it out of the removal command):

```bash
mkdir -p "$HOME/old-media"
docker run --rm --user root -v khipuchat_media-data:/old:ro -v "$HOME/old-media":/out khipuchat:local cp -a /old/. /out/
ls -laR "$HOME/old-media"
```

The copy preserves the files. It does not link them to an archive: the old layout stored media under `/app/media`, and stored paths are not rewritten.

Then remove the old volumes:

```bash
docker volume rm khipuchat_db-data khipuchat_hf-cache
docker volume rm khipuchat_media-data   # only if it is empty or you have copied its files
```

Removing a volume is permanent. The old `SYNC_INTERVAL` setting is no longer used: the daemon schedules its own polling.

## Local installs: an archive created from another directory

This section is about running khipuchat directly on a machine such as your Mac. Compose services always use `/app/data/khipuchat.db`.

Every command now opens the same archive: `khipuchat.db` in the project root, whatever directory you run it from. If an earlier version created your archive somewhere else because you ran syncs from another directory, point `KHIPU_DB_PATH` at that file. Set it in the `.env` in the project root, with an absolute path:

```
KHIPU_DB_PATH=/Users/you/some/directory/khipuchat.db
```

- A value in the process environment takes precedence over the project `.env`.
- A relative value is resolved against the current directory, so use an absolute one.
- The value must be a file path. A directory is refused with a message.
- Two archives are not merged. Pick the one you want to keep.

## Stopping and restarting

| Command | Effect |
|---|---|
| `docker compose stop` | Stops the services. They stay stopped, also after a reboot, until you start them |
| `docker compose up -d` | Starts or updates them |
| `docker compose down` | Stops and removes the containers. Volumes and data are kept |
| `docker compose down -v` | Also deletes the volumes, **including the archive and the backups in it** |

All services use `restart: unless-stopped`: a service that crashes, or that was running when the server rebooted, is started again.

On a stop signal:

- **`sync`** lets running poll cycles finish and exits with status 0. Its `stop_grace_period` is 45 s. It must stay longer than the 15 s wait for a running sync cycle plus the 25 s shutdown deadline of the daemon's services plus up to 2 s to end (42 s in total), or Docker kills the daemon while it is still writing. If either deadline is ever raised, raise the grace period with it, and the Mac sync agent's launchd `ExitTimeOut` too (60 s, `exitTimeoutSeconds` in `src/sync-agent/settings.ts`; see "Stopping" under background sync in the README).
- **`ingress`** and **`mcp-http`** give requests in progress up to 10 s. Their grace period is 15 s.
- **`web`** has no shutdown handler. Exit status 143 after `docker compose stop` is expected.

## Logs

```bash
docker compose logs -f --tail 100 sync
```

Each service keeps at most three log files of 10 MB (about 30 MB per service), so a service that fails repeatedly cannot fill the disk. Logs are deleted when a container is removed or recreated. Ship them elsewhere if you need history. Logs of your proxy or tunnel are separate and have their own retention.

## Upgrading

1. Take a [backup](#backups) and copy it off the server. Opening the archive with a newer version can change its schema.
2. Record the current revision, then update and rebuild:

   ```bash
   git rev-parse HEAD   # write this down: it is the revision to roll back to
   git pull
   docker compose up -d --build
   ```

   `--build` is required. The services use the image tag `khipuchat:local`, so a plain `docker compose up -d` keeps running the old image. If you use the optional remote MCP profile, add `--profile remote-mcp`.

3. Check `docker compose ps`, the logs, and `/v1/ping`. The archive and media stay in the `khipu-data` volume across rebuilds.

To roll back, check out the revision you recorded in step 2 and rebuild (again with `--profile remote-mcp` if you use it):

```bash
git checkout <recorded-revision>
docker compose up -d --build
```

This leaves the checkout in a detached HEAD state, where `git pull` does not work. Before the next upgrade, check out the branch again, for example `git checkout master`.

If the older version cannot read the archive, [restore](#restoring-a-backup-or-moving-an-existing-archive) the backup from step 1.

## First-deployment checks

Run these once by hand on a new server.

1. **Services.** `docker compose ps` shows `sync`, `web`, and `ingress` up, and `ingress` healthy. The sync log has the skip and polling lines you expect.
2. **Ping through your proxy or tunnel:** 401 without the token, 200 with it (see [Verify with ping](#verify-with-ping)).
3. **Data survives recreation.** Note the message count, recreate the containers, and count again. The numbers match, apart from messages synced in between.

   ```bash
   docker compose run --rm --no-deps -T sync khipu backup --out /tmp/count.db   # "Messages verified: N"
   docker compose up -d --force-recreate
   docker compose run --rm --no-deps -T sync khipu backup --out /tmp/count.db
   ```

4. **The embedding model loads.** This matters most on arm64: continuous integration builds the arm64 image but does not load the model there. The command downloads the model into the `model-cache` volume if needed:

   ```bash
   docker compose run --rm --no-deps -T sync node_modules/.bin/tsx -e 'import("/app/src/embeddings.ts").then(m => (m.embed ?? m.default.embed)(["check"])).then(v => console.log("embedding dimensions:", v[0].length))'
   # embedding dimensions: 384
   ```

5. **Restart after a reboot.** Reboot the server and run `docker compose ps` again.
6. **Backups.** Run your backup script once, and check that the file arrived on the other machine.

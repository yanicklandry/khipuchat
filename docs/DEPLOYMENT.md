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
- [Exposing the ingress](#exposing-the-ingress)
- [Signed links](#signed-links)
- [Reaching the web UI](#reaching-the-web-ui)
- [Backups](#backups)
- [Restoring a backup or moving an existing archive](#restoring-a-backup-or-moving-an-existing-archive)
- [Migrating from the old volume layout](#migrating-from-the-old-volume-layout)
- [Local installs: an archive created from another directory](#local-installs-an-archive-created-from-another-directory)
- [Stopping and restarting](#stopping-and-restarting)
- [Logs](#logs)
- [Upgrading](#upgrading)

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
   - Write the server `.env` from the template instead of copying the one from your Mac. In particular, never reuse the Mac's `TELEGRAM_SESSION_STRING`: Telegram can revoke a session that is used from two places. Leave the Telegram settings empty until the server has its own session.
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

A service that keeps restarting has a configuration error. `docker compose logs <service>` shows it:

| Message | Cause |
|---|---|
| `Ingress: INGRESS_TOKEN is required (at least 32 characters).` | The token is not set |
| `Web UI: basic-auth credentials are required ...` | `WEB_USER` or `WEB_PASS` is not set |
| `cannot open the archive: file is not a database` (the web UI prints `SQLITE_NOTADB`) | `DB_KEY` does not match the archive |
| `<NAME> and <NAME>_FILE are both set; set only one of them` | A secret is given twice |
| `<NAME>_FILE: cannot read the file ...` or `... is empty` | A secret file is missing, unreadable by uid 1000, or empty |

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

`_FILE` settings apply to `khipu` commands, which is what every compose service runs. Direct starts such as `npm run sync:telegram`, `npm run web`, or the macOS background sync agent do not read them (`src/ingress/server.ts` and `src/backup.ts` are the exceptions).

- A `_FILE` setting written only in a `.env` file takes effect for `khipu backup` and `khipu ingress`, not for other `khipu` commands. Export it in the process environment instead.
- Do not set the same `<NAME>_FILE` both in the process environment and in the `.env` of the current directory: `khipu backup` and `khipu ingress` then report a false conflict.
- Outside compose, only some entry points load `.env`. In particular the web UI does not (see [Reaching the web UI](#reaching-the-web-ui)), and `npm run sync` and most per-platform sync scripts (all but Telegram and Slack) do not see `KHIPU_DEPLOYMENT` or `SIGNAL_BACKEND` set only there.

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

## Exposing the ingress

The ingress listens on `127.0.0.1:3334` on the host and speaks plain HTTP. Put one of the following in front of it for TLS. Each one runs on the host itself. Do not publish port 3334 or 3333 on a public interface.

Every request needs a token except `GET /healthz`. Send it as `Authorization: Bearer <token>`, or as the password of HTTP Basic credentials with any user name. Tokens in the query string are refused. `HEAD /healthz` needs a token too, so configure uptime monitors to use `GET`.

Behind a proxy or tunnel, set `INGRESS_TRUST_PROXY=true` in `.env` so that rejected requests are logged with the client address the proxy forwards. The address is used in logs only.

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

**Outside compose** (`khipu web` or `npm run web`), the web UI does not load `.env`: export `WEB_USER`, `WEB_PASS`, `WEB_HOST`, `WEB_PORT`, `DB_KEY`, and `KHIPU_DEPLOYMENT` in the shell. Without credentials it only listens on a loopback address. For IPv6 loopback, write `WEB_HOST=::1` without brackets.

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

Once you are satisfied, delete the `pre-restore-<timestamp>` directory (`docker compose exec sync rm -r /app/data/pre-restore-<timestamp>`).

### Going back to the previous archive

**Do not just move the old files back over the restored ones.** The restored database can have its own `-wal` and `-shm` files. Left next to the old database, they are applied to it and corrupt it. Use this procedure, which moves the current files out of the way first.

1. Stop everything, and find the name of the directory that step 4 created:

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

- **`sync`** lets running poll cycles finish and exits with status 0. Its `stop_grace_period` is 45 s. It must stay longer than the 15 s wait for a running sync cycle plus the 25 s shutdown deadline of the daemon's services (40 s in total), or Docker kills the daemon while it is still writing. Those two deadlines arrive with a later change to the daemon; the current version waits at most 30 s, which also fits. If either deadline is ever raised, raise the grace period with it.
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

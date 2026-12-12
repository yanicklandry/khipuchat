# Presence: where your phone and laptop are

khipuchat can keep the last location of your phone and of your Mac laptop, and answer one question for you and for the assistant: are the two devices together, at which named place, and what time is it there. Triage and notifications use the answer; nothing else is done with it.

- The phone reports with the [OwnTracks](https://owntracks.org) app in HTTP mode.
- The laptop reports with a small macOS agent that runs [CoreLocationCLI](https://github.com/fulldecent/corelocationcli) every 5 minutes and after wake.
- Both post to the [authenticated ingress](DEPLOYMENT.md#exposing-the-ingress) of your khipuchat server. No third-party location or geocoding service is used.

## Contents

- [How it works](#how-it-works)
- [Privacy](#privacy)
- [Phone with OwnTracks](#phone-with-owntracks)
- [Laptop agent (macOS)](#laptop-agent-macos)
- [Generic report format](#generic-report-format)
- [Reading presence](#reading-presence)
- [Settings](#settings)
- [Troubleshooting](#troubleshooting)

## How it works

Each device sends fixes (latitude, longitude, accuracy, time). The server keeps a short history per device and, when asked, computes:

| Field | Meaning |
|-------|---------|
| `together` | `true` when both fixes are fresh and the distance is at most `KHIPU_PRESENCE_TOGETHER_M` plus both accuracies; `false` when farther; `"unknown"` otherwise |
| `unknown_reasons` | Why it is unknown: `phone_missing`, `phone_stale`, `laptop_missing`, `laptop_stale`, `accuracy_too_low` |
| `distance_m` | Distance between the two last fixes, even stale ones |
| `place` | The named place of the phone if its fix is fresh, else of the laptop if fresh, else none |
| `local_time` | Local time from the place's timezone, else the timezone a fresh fix carried, else `KHIPU_PRESENCE_TIMEZONE`, else the server's; `source` says which |
| `phone`, `laptop` | Each device's age in seconds, whether it is stale, and its place |

A fix is stale after 180 minutes for the phone and 30 minutes for the laptop (a closed laptop stops reporting). Places are your own list (see `KHIPU_PRESENCE_PLACES`); there is no reverse geocoding.

## Privacy

- **Stored fields:** device role, latitude, longitude, accuracy, fix time, receive time, source, device id and timezone. Everything else an app sends (battery, Wi-Fi name, altitude, speed) is dropped on arrival.
- **Retention:** at most 50 fixes per device and nothing older than 7 days (`KHIPU_PRESENCE_RETENTION_COUNT`, `KHIPU_PRESENCE_RETENTION_DAYS`). Older fixes are deleted each time a new one arrives. With `DB_KEY` set, the archive (and these fixes) is encrypted at rest.
- **Logs:** ingress and agent logs name the device, source and fix time, never coordinates.
- **LLMs get coarse location by default:** the `get_presence` tool (Claude over MCP, `khipu ask`) returns together or apart, the place name, local time and device ages, with the distance rounded to 50 m and no coordinates. Set `KHIPU_PRESENCE_LLM_PRECISION=precise` to also give coordinates and accuracy to LLM clients. A client asking for precise output without that setting gets the coarse answer and a note saying so.
- **Forget:** `khipu presence forget` deletes every stored fix (it asks first; `--yes` skips the question).

## Phone with OwnTracks

1. Give presence its own ingress token, so you can revoke the phone and laptop without touching the master token. In the server `.env`:

   ```bash
   INGRESS_TOKEN_PRESENCE=<32+ random characters, for example from: openssl rand -hex 32>
   ```

   Restart the ingress afterwards.
2. Install OwnTracks on the phone and open its connection settings:
   - **Mode:** HTTP.
   - **URL:** `https://<your ingress host>/v1/presence/owntracks`
   - **Identification:** any user name; **password:** the value of `INGRESS_TOKEN_PRESENCE` (the ingress accepts the token as the Basic-auth password).
   - **Device ID:** a short name such as `phone`. If you set `KHIPU_PRESENCE_PHONE_DEVICE` on the server, use exactly that value: fixes from any other device id are acknowledged and dropped.
   - Leave payload encryption off (encrypted messages are acknowledged and ignored).
3. Set the monitoring mode to **Significant** (moves of a few hundred metres, light on the battery). **Move** mode works too and is more precise.
4. Confirm a fix arrived: in OwnTracks, publish your location once (the upload icon), then on the server run `khipu presence`. The `Phone:` line shows the age of the last fix, for example `last fix 1 min ago (fresh)`. The ingress log shows `[ingress:presence] fix phone owntracks device=phone at=...`.

Transition, waypoint and status messages are acknowledged with `[]` and not stored. An invalid location gets `400 {"error":"invalid_location","field":"<name>"}`.

## Laptop agent (macOS)

The laptop reporter runs on the Mac where this project is checked out, and posts to your server's ingress.

1. Install CoreLocationCLI:

   ```bash
   brew install --cask corelocationcli
   ```

2. In the project `.env` on the Mac:

   ```bash
   KHIPU_PRESENCE_URL=https://<your ingress host>
   KHIPU_PRESENCE_TOKEN=<the value of INGRESS_TOKEN_PRESENCE>
   ```

   `KHIPU_PRESENCE_URL` must be `https://`, except for `http://localhost` or `http://127.0.0.1`. Keep the `.env` readable only by you (`chmod 600 .env`): the token lives there, never in the agent definition.
3. Install the agent:

   ```bash
   node bin/khipu presence install-agent
   ```

   It first asks for one location in the foreground. The first time, macOS shows a permission prompt for CoreLocationCLI: allow it. If permission is denied, nothing is installed; grant it in **System Settings, Privacy and Security, Location Services** and run the command again.

   The agent (`~/Library/LaunchAgents/com.khipuchat.presence-reporter.plist`) runs `khipu presence report` every 5 minutes (`KHIPU_PRESENCE_INTERVAL_MIN`, a divisor of 60) while you are logged in, and once right after the Mac wakes. Running the command again replaces and restarts it, for example after changing the interval, moving the project or upgrading Node.
4. Check the last report: `node bin/khipu presence` shows the laptop's age (`Laptop: last fix 3 min ago (fresh)`) and `Laptop agent: installed`. The agent log is `~/Library/Logs/khipuchat-presence.log`, one line per run (`report recorded at=...`, or the error).
5. Send one report by hand at any time: `node bin/khipu presence report`.
6. Uninstall:

   ```bash
   node bin/khipu presence uninstall-agent
   ```

The reporter asks CoreLocationCLI for coordinates and accuracy only, so no address lookup is ever made.

## Generic report format

Any client can report a fix for either device with a bearer token:

`POST /v1/presence/report`

| Field | Required | Meaning |
|-------|----------|---------|
| `device` | yes | `phone` or `laptop` |
| `lat`, `lon` | yes | Numbers; `0, 0` is refused |
| `accuracy_m` | no | Metres, 0 or more |
| `at` | no | Fix time in unix seconds; default: the time it arrives. More than 5 minutes ahead is refused |
| `tz` | no | IANA timezone of the device, used for local time |
| `source` | no | `report` (default) or `laptop-agent` |
| `device_id` | no | Your name for the client, up to 64 characters |

Replies: `{"ok":true,"recorded":true}`; `{"ok":true,"recorded":false,"reason":"duplicate"}` for a fix already stored (same device, source and time); `{"ok":true,"recorded":false,"reason":"too_old"}` for a fix older than the retention age; `400 {"error":"invalid_report","field":"<name>","message":"..."}` otherwise. Bodies are limited to 16 KiB.

Example with curl:

```bash
curl -sS https://<your ingress host>/v1/presence/report \
  -H "Authorization: Bearer $INGRESS_TOKEN_PRESENCE" \
  -H 'Content-Type: application/json' \
  -d '{"device":"phone","lat":10.0001,"lon":20.0001,"accuracy_m":25,"tz":"Europe/Paris","device_id":"my-phone"}'
```

Example as a Home Assistant `rest_command`, for a phone already tracked by the Home Assistant companion app:

```yaml
rest_command:
  khipu_presence_phone:
    url: https://<your ingress host>/v1/presence/report
    method: POST
    headers:
      Authorization: !secret khipu_presence_bearer   # "Bearer <INGRESS_TOKEN_PRESENCE>"
    content_type: application/json
    payload: >-
      {"device":"phone","lat":{{ state_attr('device_tracker.my_phone','latitude') }},
       "lon":{{ state_attr('device_tracker.my_phone','longitude') }},
       "accuracy_m":{{ state_attr('device_tracker.my_phone','gps_accuracy') | int(0) }},
       "device_id":"home-assistant"}
```

Call it from an automation triggered by the tracker's state or attribute changes.

## Reading presence

| Surface | How | Precision |
|---------|-----|-----------|
| Terminal | `khipu presence` (human text), `khipu presence --json` | Coarse; `--precise` adds coordinates |
| MCP and `khipu ask` | Tool `get_presence`, optional argument `precision` | Coarse unless `KHIPU_PRESENCE_LLM_PRECISION=precise` |
| Web UI | `GET /api/presence?precision=coarse\|precise` (behind `WEB_USER` / `WEB_PASS`) | Coarse by default; precise answers 403 `precise_requires_auth` unless `WEB_USER` and `WEB_PASS` are set |

Every surface returns the same structure for the same data. Reading never changes stored data. With no fix stored, the answer is normal: `together: "unknown"` with `phone_missing` and `laptop_missing`.

Each answer has a one-line `summary`, for example `Phone and laptop together at home. Local time Thu 14:05 (Europe/Paris).` It never contains coordinates.

## Settings

Server settings go in the server `.env`; laptop settings in the `.env` of the Mac running the agent. All have defaults.

| Setting | Default | Meaning |
|---------|---------|---------|
| `KHIPU_PRESENCE_TOGETHER_M` | 200 | Together threshold in metres (plus both accuracies) |
| `KHIPU_PRESENCE_STALE_PHONE_MIN` | 180 | Minutes after which the phone's fix is stale |
| `KHIPU_PRESENCE_STALE_LAPTOP_MIN` | 30 | Minutes after which the laptop's fix is stale |
| `KHIPU_PRESENCE_MAX_ACCURACY_M` | 1000 | Above this combined accuracy, together is unknown. A fix without accuracy counts as 100 m |
| `KHIPU_PRESENCE_PLACES` | none | `name=lat,lon,radius_m[,timezone]` entries separated by `;`, for example `home=10.0,20.0,150,Europe/Paris;office=10.1,20.1,300`. Names: letters, digits, space, `_` or `-`, up to 32, unique. Radius 10 to 100000 m |
| `KHIPU_PRESENCE_TIMEZONE` | the server's | Default IANA timezone for local time |
| `KHIPU_PRESENCE_RETENTION_COUNT` | 50 | Fixes kept per device (1 to 10000) |
| `KHIPU_PRESENCE_RETENTION_DAYS` | 7 | Oldest fix kept, in days (1 to 365) |
| `KHIPU_PRESENCE_PHONE_DEVICE` | any | Only this OwnTracks device id counts as the phone |
| `KHIPU_PRESENCE_LLM_PRECISION` | `coarse` | `precise` gives coordinates to LLM clients |
| `KHIPU_PRESENCE_URL` | none | Laptop: base URL of the ingress; a path prefix is kept (`https://host/khipu` posts to `https://host/khipu/v1/presence/report`) |
| `KHIPU_PRESENCE_TOKEN` | none | Laptop: token for the reporter (`INGRESS_TOKEN_PRESENCE` value) |
| `KHIPU_PRESENCE_INTERVAL_MIN` | 5 | Laptop: minutes between reports, a divisor of 60 |
| `KHIPU_CORELOCATIONCLI` | found on `PATH`, `/opt/homebrew/bin` or `/usr/local/bin` | Laptop: absolute path to CoreLocationCLI |

An invalid server setting stops the ingress at startup with a list naming each bad setting; `khipu presence` exits 1 with the same list, and the tool and web route return `{"error":"presence_config","problems":[...]}`.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| `Location permission denied` / `kCLErrorDomain error 1` | Allow CoreLocationCLI in System Settings, Privacy and Security, Location Services, then run `khipu presence install-agent` again |
| `No location fix available` / `kCLErrorDomain error 0` | Wi-Fi is off or no network is in range: macOS locates the Mac through nearby Wi-Fi networks |
| `CoreLocationCLI not found` | `brew install --cask corelocationcli`, or set `KHIPU_CORELOCATIONCLI` to its absolute path |
| `Refusing to send the location over plain HTTP` | Use an `https://` `KHIPU_PRESENCE_URL` |
| `redirect refused` or `unexpected reply` | The URL answered with a redirect or with a page that is not the ingress (a captive portal, a login page): point `KHIPU_PRESENCE_URL` at the ingress itself. Redirects are never followed, so the location cannot leak to another host |
| `The server rejected the token (401)` | `KHIPU_PRESENCE_TOKEN` differs from the server's `INGRESS_TOKEN_PRESENCE` (or `INGRESS_TOKEN`) |
| Laptop always `stale` | The lid was closed or the Mac slept: the agent reports again within a minute of wake. Check `~/Library/Logs/khipuchat-presence.log` |
| Phone `stale` while you moved | OwnTracks in Significant mode reports only on larger moves; publish once by hand or use Move mode |
| `together` is `unknown` with `accuracy_too_low` | One fix is very imprecise (for example a Wi-Fi-less laptop); raise `KHIPU_PRESENCE_MAX_ACCURACY_M` or wait for a better fix |

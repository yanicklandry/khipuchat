# Slack

KhipuChat archives every Slack workspace you are signed in to: channels, private channels, direct messages, group direct messages and thread replies. Each workspace is one account. This guide covers the two ways to give KhipuChat access, how to capture the credentials, how to configure several workspaces, the watch settings, the health states, and the risks of session tokens.

## Backends

| Backend | Token | Also needs | When to use |
|---------|-------|------------|-------------|
| Session (default) | `xoxc-...` session token | the `d` session cookie | Any workspace you can open in a browser. No admin, no app install. |
| Installed app (alternative) | `xoxp-...` user token | nothing | Workspaces where you are allowed to create and install a Slack app. |

The backend is chosen from the token prefix. A session token reads what your own Slack client reads, with the same permissions. An installed-app token reads what the app's user scopes allow (`channels:history`, `groups:history`, `im:history`, `mpim:history`, `users:read`); Slack throttles history reads for such apps much more strongly, so a large history import takes longer.

## Capture the credentials

### With `khipu slack login` (recommended)

```bash
node bin/khipu slack login
```

The command first shows the risk notice (see [Risks](#risks)), then prints the browser steps below, asks you to paste the workspace list and the `d` cookie (neither is echoed), checks every workspace with Slack, shows the name, URL, signed-in user and result of each, and saves the working ones after you confirm. A workspace that fails the check is never saved.

Options:

- `--account <name>`: save the chosen workspace under this account name, for example to re-authenticate an existing account.
- `--from-desktop`: on macOS, read the tokens and the cookie from the installed Slack desktop app instead of a browser. macOS asks for access to the "Slack Safe Storage" keychain item. If anything fails (app not installed, access denied, nothing found), the command says why and falls back to the browser steps. On other systems it reports that desktop import is unsupported and shows the browser steps.
- `--print`: write no file; print the `.env` lines and the account entries instead, for example to copy them to a server. The output contains secrets: a warning is printed on standard error.

Where the credentials go:

- With a `khipu.config.json`: each workspace's token and cookie are saved to `.env` as `SLACK_TOKEN_<ACCOUNT>` and `SLACK_COOKIE_<ACCOUNT>`, and the matching `slack` entries of `khipu.config.json` are added or updated. Every other entry and field of the file stays as it was.
- Without `khipu.config.json` and one workspace: the token and cookie are saved as the default account, `SLACK_USER_TOKEN` and `SLACK_COOKIE`.
- Without `khipu.config.json` and several workspaces: the per-account lines are saved to `.env`, and the entries to add are printed. Creating `khipu.config.json` switches every platform to file-based configuration, so each platform then needs its own entries in that file.

`.env` is written readable by its owner only (mode 0600). A workspace that already has an account (same workspace, or the name given with `--account`) is updated in place.

### By hand in a browser

1. Open https://app.slack.com in a browser and sign in to every workspace you want to archive.
2. Open the developer tools console.
3. Paste this snippet and press Enter. It copies the list of every signed-in workspace with its session token to the clipboard:

   ```js
   copy(JSON.stringify(Object.values(JSON.parse(localStorage.localConfig_v2).teams).map(t => ({ id: t.id, name: t.name, url: t.url, token: t.token }))))
   ```

4. In the developer tools open Application (Chrome) or Storage (Firefox) => Cookies => https://app.slack.com and copy the value of the cookie named `d`. One `d` cookie is shared by every workspace signed in to that browser.
5. Paste both into `khipu slack login` when asked, or put them in `.env` yourself as shown below.

## Several workspaces

List one `slack` entry per workspace in `khipu.config.json`. Values starting with `$` are read from `.env`; the same `d` cookie can back every workspace of one browser:

```json
{
  "slack": [
    {
      "name": "acme",
      "SLACK_USER_TOKEN": "$SLACK_TOKEN_ACME",
      "SLACK_COOKIE": "$SLACK_COOKIE_ACME",
      "SLACK_WATCH_CHANNELS": "general,incidents"
    },
    {
      "name": "side-project",
      "SLACK_USER_TOKEN": "$SLACK_TOKEN_SIDE_PROJECT",
      "SLACK_COOKIE": "$SLACK_COOKIE_SIDE_PROJECT"
    }
  ]
}
```

```bash
# .env
SLACK_TOKEN_ACME=xoxc-1111-2222-fake
SLACK_COOKIE_ACME=xoxd-fake-cookie-value
SLACK_TOKEN_SIDE_PROJECT=xoxc-3333-4444-fake
SLACK_COOKIE_SIDE_PROJECT=xoxd-fake-cookie-value
```

Sync one account by hand with `node bin/khipu sync slack@acme`.

### Secret files on a server

On a server you can keep the values out of `.env`: set `<NAME>_FILE` to a file that holds the value, for example:

```bash
SLACK_TOKEN_ACME_FILE=/run/secrets/slack_token_acme
SLACK_COOKIE_ACME_FILE=/run/secrets/slack_cookie_acme
```

`SLACK_USER_TOKEN`, `SLACK_COOKIE`, `SLACK_TOKEN_<ACCOUNT>` and `SLACK_COOKIE_<ACCOUNT>` all accept the `_FILE` form. See [the deployment guide](DEPLOYMENT.md) for the rules.

## Watch settings

Each setting can be set per account as a field of its `khipu.config.json` entry, or for every account in `.env`. The account field wins over `.env`, which wins over the default. An invalid value falls back to the default with a warning naming the setting.

| Setting | Default | Meaning |
|---------|---------|---------|
| `SLACK_WATCH_CHANNELS` | (empty) | Comma-separated channel names or IDs read at the watched interval |
| `SLACK_EXCLUDE_CHANNELS` | (empty) | Comma-separated channel names or IDs never read. Exclude wins over watch |
| `SLACK_WATCH_DMS` | off | `true` treats direct and group messages active within the active window as watched |
| `SLACK_WATCHED_INTERVAL_MS` | 60000 | Read interval of watched conversations (1 minute) |
| `SLACK_ACTIVE_INTERVAL_MS` | 300000 | Read interval of other conversations active within the active window (5 minutes) |
| `SLACK_IDLE_INTERVAL_MS` | 3600000 | Read interval of every other conversation (1 hour) |
| `SLACK_ACTIVE_WINDOW_DAYS` | 7 | How recent the last message must be for a conversation to count as active |
| `SLACK_THREAD_WINDOW_DAYS` | 7 | How long threads are re-checked for new replies |
| `SLACK_MAX_THREAD_CHECKS` | 20 | Threads re-checked per conversation read |
| `SLACK_THREAD_SCAN_MS` | 120000 | How often the newest messages of a conversation are read again to find threads whose first reply came after the message was read (2 minutes; at most once per read of the conversation, with the time left after the reads) |
| `SLACK_THREAD_SCAN_PAGES` | 1 | History pages (200 messages each) one scan reads; older messages of the thread window are scanned a few pages per cycle |
| `SLACK_CONVERSATION_REFRESH_MS` | 1800000 | How often the conversation list is refreshed (30 minutes) |
| `SLACK_AUTH_CHECK_MS` | 1800000 | How often the credentials are checked with Slack (30 minutes) |
| `SLACK_REAUTH_RECHECK_MS` | 3600000 | How often an account needing re-authentication is re-checked (1 hour) |
| `SLACK_CYCLE_BUDGET_MS` | 45000 | Time budget of one daemon cycle; the rest waits for the next cycle |
| `SLACK_BACKFILL_DAYS` | 0 | How far back the history import goes; 0 means unlimited |
| `SLACK_BACKFILL_PAGES_PER_CYCLE` | 5 | History pages imported per conversation and cycle |
| `SLACK_DEGRADED_AFTER_CYCLES` | 3 | Fully throttled cycles (installed-app backend) before the account shows as degraded |
| `SLACK_TEAM_ID` | (empty) | Workspace ID to read with an Enterprise Grid organization token |

## Health and status

Every Slack account has a health state:

| State | Meaning | What to do |
|-------|---------|------------|
| `ok` | The last check and cycle worked | Nothing |
| `degraded` | Slack throttles every history read (installed-app backend) | Wait, or use a session token |
| `needs_reauth` | Slack rejected the credentials (signed out, expired, revoked) | Re-authenticate (below) |
| `restricted` | The workspace or organization blocks this access | Ask the workspace admin, or use the other backend |
| `misconfigured` | A token or cookie is missing or has an unknown format | Fix the account entry or `.env` |

Show the state of every account, with its workspace, last sync time and import progress:

```bash
node bin/khipu slack status
```

The status never shows tokens or cookies. An account that needs re-authentication is retried once an hour; the other accounts keep syncing.

### Skipped conversations

A conversation whose history Slack refuses to return is skipped and read again later, while the rest of the account keeps syncing and stays `ok`. `khipu doctor` warns about it after 3 failures in a row spread over at least 30 minutes, so one network cut raises nothing. It names the conversation, when the failures started and why. `history import` means that only older messages fail; `thread scan` means that only the search for new thread replies fails.

The warning clears when the same read works again. For a conversation that no longer exists or that you left (`channel_not_found`, `not_in_channel`, `is_archived`), add its ID to `SLACK_EXCLUDE_CHANNELS`. Set in the account's `khipu.config.json` entry, it applies on the next cycle and the warning clears; set in `.env`, it applies after the sync agent restarts.

## Risks

Read these before using session tokens:

- Session tokens are an unofficial access method. Slack does not document them for third-party tools, and using them may conflict with the terms of use of your workspace. Check with the workspace owner when in doubt.
- A session token stops working when you sign out of that browser session, or when Slack detects unusual access.
- Unusual-access detection is more likely from a datacenter IP address, for example a cloud server or VPS, than from your own computer.
- On Enterprise Grid, session tokens rotate frequently, so you may need to re-authenticate more often.

The installed-app backend (`xoxp-`) avoids these risks where you are allowed to install an app.

## Re-authenticate

When an account shows `needs_reauth`, capture fresh credentials for it:

```bash
node bin/khipu slack login --account <name>
```

The account keeps its name, settings and archive; only its token and cookie are replaced. The running sync daemon picks up the new credentials on its next cycle and the account returns to `ok`.

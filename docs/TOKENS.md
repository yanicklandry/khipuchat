# TOKENS.md

Reference for acquiring every credential recognised by `khipu setup-env`.
Generated from the single source-of-truth variable table in
`scripts/setup-env.sh` (`var_table`); do not hand-edit this file, run
`khipu setup-env --emit-docs` (or `scripts/setup-env.sh --emit-docs`) to
regenerate it instead.

> **`TELEGRAM_SESSION_STRING`** is not listed below: it is auto-managed,
> produced automatically at first Telegram login, and is never prompted
> for by `khipu setup-env`.

## Telegram

- **`TELEGRAM_API_ID`** (Required)
  - URL: https://my.telegram.org/apps
  - Click-path: Open https://my.telegram.org => log in with your phone (+countrycode) and the code sent in your Telegram app => click "API development tools" => copy the "App api_id" and "App api_hash" fields
  - Example: `1234567`
- **`TELEGRAM_API_HASH`** (Required)
  - URL: https://my.telegram.org/apps
  - Click-path: Open https://my.telegram.org => log in with your phone (+countrycode) and the code sent in your Telegram app => click "API development tools" => copy the "App api_id" and "App api_hash" fields
  - Example: `0123456789abcdef0123456789abcdef`
- **`TELEGRAM_PHONE_NUMBER`** (Required)
  - URL: https://my.telegram.org/apps
  - Click-path: Open https://my.telegram.org => log in with your phone (+countrycode) and the code sent in your Telegram app => click "API development tools" => copy the "App api_id" and "App api_hash" fields
  - Example: `+14155552671`

## Discord

- **`DISCORD_TOKEN`** (Required)
  - URL: https://discord.com/developers/applications
  - Click-path: Open https://discord.com/developers/applications => New Application => Bot => Reset Token => Copy. Enable "Message Content Intent" if reading message text
  - Example: `MTk4N... (bot token)`

## Slack

- **`SLACK_USER_TOKEN`** (Required)
  - URL: https://app.slack.com (guide: docs/SLACK.md)
  - Click-path: Default, no admin or app install needed: run khipu slack login and follow the steps (it captures every signed-in workspace and saves SLACK_USER_TOKEN and SLACK_COOKIE for you). By hand: open https://app.slack.com in a browser => sign in => developer tools => Console => paste the snippet from docs/SLACK.md => copy the token starting with xoxc-. Alternative where you may install apps: https://api.slack.com/apps => Create New App => From scratch => OAuth & Permissions => add User Token Scopes (channels:history, groups:history, im:history, mpim:history, users:read) => Install to Workspace => copy the "User OAuth Token" starting with xoxp-
  - Example: `xoxc-... (session token; xoxp-... for an installed app)`
- **`SLACK_COOKIE`** (Optional)
  - URL: https://app.slack.com (guide: docs/SLACK.md)
  - Click-path: Needed with an xoxc- session token, not with an xoxp- token; khipu slack login saves it for you. By hand: in the browser signed in to https://app.slack.com open developer tools => Application (Chrome) or Storage (Firefox) => Cookies => https://app.slack.com => copy the value of the cookie named d (shared by every workspace signed in to that browser)
  - Example: `xoxd-... (URL-encoded d cookie value)`

## Email/IMAP

- **`EMAIL_IMAP_HOST`** (Required)
  - URL: (provider docs; Gmail: imap.gmail.com)
  - Click-path: Use your provider's IMAP host (Gmail: imap.gmail.com, port 993 SSL). Enable 2-Step Verification, then create an App Password at https://myaccount.google.com/apppasswords and use it as EMAIL_IMAP_PASS (your normal password will not work)
  - Example: `imap.gmail.com`
- **`EMAIL_IMAP_USER`** (Required)
  - URL: (provider account)
  - Click-path: Use your provider's IMAP host (Gmail: imap.gmail.com, port 993 SSL). Enable 2-Step Verification, then create an App Password at https://myaccount.google.com/apppasswords and use it as EMAIL_IMAP_PASS (your normal password will not work)
  - Example: `you@gmail.com`
- **`EMAIL_IMAP_PASS`** (Required)
  - URL: https://myaccount.google.com/apppasswords
  - Click-path: Use your provider's IMAP host (Gmail: imap.gmail.com, port 993 SSL). Enable 2-Step Verification, then create an App Password at https://myaccount.google.com/apppasswords and use it as EMAIL_IMAP_PASS (your normal password will not work)
  - Example: `abcd efgh ijkl mnop (app password)`

## Beeper (Signal / Facebook Messenger)

- **`BEEPER_ACCESS_TOKEN`** (Required)
  - URL: Beeper Desktop app
  - Click-path: Open Beeper Desktop => Settings => Integrations => click "+" next to Approved connections => create the token. This token backs Signal and Facebook Messenger
  - Example: `(token from Beeper Desktop)`

## Security (optional)

- **`DB_KEY`** (Optional)
  - URL: steering: security-hardening
  - Click-path: Operator-chosen; see steering security-hardening notes
  - Example: `(SQLCipher passphrase)`
- **`WEB_USER`** (Optional)
  - URL: operator-chosen
  - Click-path: Operator-chosen; see steering security-hardening notes
  - Example: `admin`
- **`WEB_PASS`** (Optional)
  - URL: operator-chosen
  - Click-path: Operator-chosen; see steering security-hardening notes
  - Example: `(web basic-auth password)`
- **`MCP_SECRET`** (Optional)
  - URL: operator-chosen
  - Click-path: Operator-chosen; see steering security-hardening notes
  - Example: `(MCP bearer token)`


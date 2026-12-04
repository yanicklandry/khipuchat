# Requirements Document

## Project Description (Input)
khipu sync-status lists every configured account

### Who has the problem
Users of the khipuchat CLI who run `khipu sync-status` to check how fresh their archive is, in particular those with accounts configured only through env vars.

### Problem
`khipu sync-status` (`src/khipu-sync-status.ts`) never loads `.env`: it does not import `./config`, which is where dotenv is loaded. Accounts configured only through env vars (the legacy single-account mode in `src/account-registry.ts` `LEGACY_ENV_VARS`), such as Telegram and Slack, are therefore missing from its output even though the archive holds their data.

### Current State
On 2026-12-04 the command printed only `imessage: default: never`, `whatsapp: default: never` and `zalo: default: <time>`. Slack (155 chats) and Telegram (137 chats) were absent. iMessage shows "never" although the archive has iMessage chats up to 2026-06-12, so the last-sync record and the archive disagree.

### Desired Outcome
Every configured account of every platform is listed with its real last sync time, using the same registry and env loading as the sync commands. A platform that has archived messages never shows "never"; when no sync timestamp is recorded, show the newest archived message time instead and say so.

### Scope
- `src/khipu-sync-status.ts`: load env the same way as the other entrypoints; fall back to the newest message time.
- Tests covering env-only accounts and the fallback.

### Constraints
- Read-only command: must not modify the database.
- Keep output stable enough for scripts (one line per account).

## Requirements
<!-- Will be generated in /kiro-spec-requirements phase -->



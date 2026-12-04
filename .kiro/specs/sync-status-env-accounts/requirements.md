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

## Introduction
The sync status command (`khipu sync` with no further argument, implemented in `src/khipu-sync-status.ts` and called "sync-status" in the description above) tells a CLI user how fresh the archive is. Today it omits accounts that are configured only through `.env`, and prints "never" for accounts whose messages are in the archive. These requirements make it list every configured account with a truthful freshness value, without changing the archive.

## Boundary Context
- **In scope**: which accounts the status command lists, which time it shows for each, how it labels a time taken from archived messages, its output shape, and its read-only behavior.
- **Out of scope**: changing how or when sync commands record sync times; repairing or backfilling missing sync records (including the iMessage one); listing platforms or accounts that are not configured, even when the archive holds their data; a new command name or new options; exposing sync status through MCP or the web UI.
- **Adjacent expectations**: the status command relies on the sync commands for recorded sync times and on the existing account configuration rules (`khipu.config.json`, or the environment when there is no config file) to decide which accounts exist. It does not redefine those rules.

## Requirements

### Requirement 1: Complete account listing
**Objective:** As a khipu CLI user, I want every configured account listed, so that no platform I sync is silently missing from the status.

#### Acceptance Criteria
1. When the user runs the status command, the Sync Status Command shall load settings from the `.env` file in the directory the command is run from, in the same way as the sync commands.
2. When a setting is defined both in the process environment and in the `.env` file, the Sync Status Command shall use the process environment value.
3. When the user runs the status command, the Sync Status Command shall list the same accounts, for every supported platform, that the sync commands treat as configured under the same directory and environment.
4. While no account configuration file defines any account, when an account is configured only through `.env` settings, the Sync Status Command shall list that account.
5. The Sync Status Command shall omit platforms that have no configured account.
6. If no `.env` file exists, the Sync Status Command shall list the accounts configured by the process environment, the account configuration file and the platforms that need no credentials, without reporting an error.
7. If the account configuration is invalid, the Sync Status Command shall report an error that identifies the problem and exit with a non-zero status.

### Requirement 2: Truthful freshness value
**Objective:** As a khipu CLI user, I want each account to show how fresh its archived data is, so that I do not mistake an archived account for one that was never synced.

#### Acceptance Criteria
1. When a listed account has a recorded sync time, the Sync Status Command shall show that recorded time, even if the archive holds older or newer messages for the account.
2. When a listed account has no recorded sync time and the archive holds messages for that platform and account, the Sync Status Command shall show the time of the newest of those messages.
3. When the Sync Status Command shows a newest message time in place of a recorded sync time, it shall label the value on the same line as the newest message time with no sync recorded.
4. If a listed account has neither a recorded sync time nor any archived message, the Sync Status Command shall show "never".
5. The Sync Status Command shall derive each account's value only from the records and messages of that same platform and account.
6. The Sync Status Command shall present recorded sync times and newest message times in the same local date and time format.

### Requirement 3: Script-stable output
**Objective:** As a user who parses the status output in scripts, I want a predictable layout, so that my scripts keep working.

#### Acceptance Criteria
1. The Sync Status Command shall print one heading line per platform that has configured accounts, followed by exactly one line per configured account of that platform, keeping the current layout and platform order.
2. When an account has a recorded sync time or shows "never", the Sync Status Command shall print that account line in the same form as before this feature.
3. When an account shows a newest message time, the Sync Status Command shall keep the account name and time in their usual positions and append the label after the time.
4. When the status listing completes, the Sync Status Command shall exit with status zero, including when some accounts show "never".
5. The Sync Status Command shall not print credential or setting values from the environment, the `.env` file or the account configuration.

### Requirement 4: Read-only operation
**Objective:** As an archive owner, I want checking status to leave my data untouched, so that I can run it at any time, including while a sync is running.

#### Acceptance Criteria
1. The Sync Status Command shall not modify the archive's content or structure.
2. If no archive database exists, the Sync Status Command shall list each configured account as "never", exit with status zero and not create a database.
3. While a sync is writing to the archive, the Sync Status Command shall still report status from the data already saved.
4. If the archive exists but cannot be read, the Sync Status Command shall report an error and exit with a non-zero status instead of showing accounts as "never".




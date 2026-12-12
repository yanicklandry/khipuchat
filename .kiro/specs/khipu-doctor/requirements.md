# Requirements Document

## Introduction
`khipu doctor` is one read-only command that says whether a khipuchat install is healthy: the background sync agent, the freshness of each platform and account, the per-platform errors the daemon keeps hitting, the Sync log size, the Node version, credentials and the optional remote MCP agent. Every check ends in one status (ok, info, warn or error) with a fix when one is known, and the command exits non-zero when any check is an error, so cron or another job can alert on it.

It is built from real failures on the owner's Mac: the old sync agent crash-looped for weeks on a deleted script while its log grew to 325 MB, and, with a healthy daemon, Zalo (rejected saved session) and iMessage (no Full Disk Access) still fail on every cycle without anyone seeing it.

## Boundary Context
- **In scope**: reading the launch agents' definitions and launchd state, the running process list, the Sync log, the archive (read-only), `khipu.config.json`, `.env` and the process environment; printing a report; the exit status.
- **Out of scope**: repairing anything (no restart, no install, no log rotation, no session reset, no database write), push notifications (notifier spec), running a sync or opening a messaging session, a machine-readable output format.
- **Adjacent expectations**: the sync agent is the one `khipu setup-sync` installs (`com.khipuchat.sync`); the daemon writes one status line per account and poll cycle to the Sync log; the archive records the last sync per platform and account (as `khipu sync` shows it). The doctor relies on these and does not change them.

## Requirements

### Requirement 1: Command, report and exit status
**Objective:** As the owner, I want one command that lists every health check with a clear status, so that I see at once whether khipuchat is healthy and what to fix.

#### Acceptance Criteria
1. When the owner runs `khipu doctor`, the Doctor shall run every check and print one line per finding with its status (ok, info, warn or error), the subject (for example the platform and account) and a short description.
2. When a finding has a known remedy, the Doctor shall print the fix as a command or a concrete step on the line after the finding.
3. When all checks have run, the Doctor shall print a summary line with the number of errors and warnings.
4. If at least one finding is an error, the Doctor shall exit with a non-zero status; otherwise it shall exit with status 0, warnings included.
5. If one check fails unexpectedly, the Doctor shall report that check as an error with the failure reason and still run the remaining checks.
6. When the owner runs `khipu doctor --help`, the Doctor shall print its usage, including the staleness option, and exit 0.
7. If an unknown option or an invalid staleness value is given, the Doctor shall print the usage and exit with a non-zero status without running any check.

### Requirement 2: Read-only and private
**Objective:** As the owner, I want the doctor to change nothing and reveal no secret, so that it is safe to run at any time, including from cron.

#### Acceptance Criteria
1. The Doctor shall not write, create, rotate or delete any file, database, launch agent definition or log, and shall not start, stop or restart any agent or process.
2. The Doctor shall not run a sync or open a messaging session.
3. The Doctor shall not print any credential value, token, cookie, session content or archive key; it may name settings and variables.
4. When the Doctor prints a line taken from the Sync log, it shall shorten it to a bounded length and mask token-like strings.

### Requirement 3: Sync agent state
**Objective:** As the owner, I want to know whether the background sync agent is installed and really running, so that a crash loop is never again missed for weeks.

#### Acceptance Criteria
1. While the host is macOS, when the sync agent definition is absent, the Doctor shall report an error with the fix `khipu setup-sync`.
2. When the sync agent definition names a program or script that no longer exists, the Doctor shall report an error naming the missing paths, with the fix `khipu setup-sync`.
3. When the sync agent is not loaded in launchd, the Doctor shall report an error with the fix `khipu setup-sync`.
4. When the sync agent is loaded but has no running process, the Doctor shall report an error that includes launchd's run count and last exit code when launchd provides them.
5. When the agent's supervisor is running and its daemon process is running, the Doctor shall report ok with both process ids.
6. When the agent's supervisor is running but its daemon process is not, the Doctor shall report a warning that the daemon is between restarts.
7. When the Sync log shows that the supervisor gave up after repeated startup failures and no restart happened since, the Doctor shall report an error with the fix `khipu setup-sync` after fixing the logged cause.
8. When the Sync log shows daemon exits that were not requested stops within the staleness period, the Doctor shall report a warning with their number.
9. When the agent definition runs from a different project folder than the one the Doctor runs in, the Doctor shall report an info line naming that folder.
10. While the host is not macOS, the Doctor shall replace every launchd check (sync agent and remote MCP agent) with one info line saying they do not apply on this host.

### Requirement 4: Per-platform errors from the Sync log
**Objective:** As the owner, I want each platform account whose sync keeps failing to show up as an error with its fix, so that a rejected Zalo session or missing Full Disk Access is visible at once.

#### Acceptance Criteria
1. When the latest status the Sync log holds for a platform account is an error, the Doctor shall report an error for that platform and account with the logged message.
2. When that error says a saved Zalo session was rejected, the Doctor shall give the fix: remove the named session file, then run `khipu sync zalo` in a terminal and scan the new QR code.
3. When that error is an iMessage `unable to open database file`, the Doctor shall give the fix: grant Full Disk Access to the Node binary that the sync agent runs (named by its path) in System Settings, then restart the agent.
4. When the latest status the Sync log holds for a platform account is a success (synced or up to date), the Doctor shall not report a log error for it.
5. If the Sync log is absent or unreadable, the Doctor shall report a warning and still run the other checks.
6. The Doctor shall read only the end of the Sync log, so that an oversized log does not slow it down or exhaust memory.

### Requirement 5: Freshness per platform and account
**Objective:** As the owner, I want to see, for every configured platform account, when it last synced and when its newest message arrived, so that a silent stall is caught.

#### Acceptance Criteria
1. The Doctor shall list every configured platform account with its last recorded sync and its newest archived message time.
2. When the last recorded sync of an account is older than the staleness threshold, the Doctor shall report a warning for that account.
3. When the newest archived message of an account is older than the staleness threshold, the Doctor shall report a warning for that account.
4. When an account has neither a recorded sync nor any archived message, the Doctor shall report a warning that it has never synced.
5. When both times are within the threshold, the Doctor shall report ok for that account.
6. The Doctor shall use a default staleness threshold of 24 hours and accept another value in hours through the `--stale-hours` option.
7. If the archive cannot be opened or read (for example a wrong archive key or an outdated schema), the Doctor shall report an error with the reason and without the key.
8. If the archive file does not exist, the Doctor shall report an error that no archive was found at its path.
9. Where a configured platform cannot run on this host (for example iMessage on a server deployment), the Doctor shall report an info line for it instead of a staleness warning.

### Requirement 6: Node version and native module
**Objective:** As the owner, I want to know when the Node version does not match the Node 24 lock of the native SQLite module, so that an ABI mismatch is caught before the daemon fails.

#### Acceptance Criteria
1. When the running Node major version is 24, the Doctor shall report ok with the full version.
2. When the running Node major version is not 24, the Doctor shall report an error with the found version and the fix to switch to Node 24 and reinstall the dependencies.
3. If the native SQLite module fails to load, the Doctor shall report an error with the fix to reinstall the dependencies under Node 24, and still run every check that does not need the archive.
4. When the sync agent definition names a Node binary whose major version is not 24, the Doctor shall report an error with the fix `khipu setup-sync` run under Node 24.

### Requirement 7: Sync log size
**Objective:** As the owner, I want to know when the Sync log grows beyond its bound, so that a 325 MB log never happens again.

#### Acceptance Criteria
1. The Doctor shall report the combined size of the Sync log and its rotated copy.
2. When the combined size is within the sync agent's total log limit, the Doctor shall report ok.
3. When the combined size is above that limit, the Doctor shall report a warning that rotation is not keeping up.
4. When the combined size is above 100 MB, the Doctor shall report an error with the fix `khipu setup-sync`, which archives the oversized log.
5. If no Sync log exists, the Doctor shall report an info line.

### Requirement 8: Credentials of configured platforms
**Objective:** As the owner, I want to know when a configured platform lacks a credential, so that a platform does not silently stop syncing.

#### Acceptance Criteria
1. Where `khipu.config.json` exists, when an account field refers to a variable (`$NAME`) that is neither in the environment nor in the project `.env`, the Doctor shall report an error naming the platform, account, field and variable.
2. If `khipu.config.json` is not valid or cannot be read, the Doctor shall report an error with the reason.
3. Where no `khipu.config.json` exists, when a platform has some but not all of its legacy `.env` variables set, the Doctor shall report a warning naming the missing variables.
4. When every configured platform has its credentials, the Doctor shall report ok with the number of configured accounts.
5. The Doctor shall name a variable only when it looks like a variable name, so that a literal secret written in place of a `$NAME` reference is never printed.

### Requirement 9: Remote MCP agent
**Objective:** As the owner, I want the remote MCP agent checked when it is installed, so that a broken endpoint does not go unnoticed.

#### Acceptance Criteria
1. When the remote MCP agent definition (`com.khipuchat.mcp-http`) is absent, the Doctor shall report an info line that it is not installed.
2. When the definition exists and names a program or script that no longer exists, the Doctor shall report an error with the fix `khipu setup-mcp-http`.
3. When the definition exists and the agent is loaded with a running process, the Doctor shall report ok with its process id.
4. When the definition exists but the agent is not loaded, or is loaded without a running process, the Doctor shall report an error with launchd's last exit code when available and the fix `khipu setup-mcp-http`.

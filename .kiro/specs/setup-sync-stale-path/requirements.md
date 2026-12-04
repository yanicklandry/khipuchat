# Requirements Document

## Project Description (Input)
### Who has the problem
A khipuchat user on macOS who relies on `khipu setup-sync` to keep the local message archive current in the background.

### Problem
`khipu setup-sync` (`src/setup-sync.ts:12`, `SYNC_SCRIPT = path.join(__dirname, 'sync.ts')`) writes a launchd plist that runs `src/sync.ts`, a file deleted in the platform-abstraction refactor. The installed agent `com.khipuchat.sync` crash-loops every 10 s with `ERR_MODULE_NOT_FOUND` (KeepAlive true, ThrottleInterval 10). Nothing syncs in the background, and nobody noticed.

### Current State
Observed on 2026-12-04: `launchctl list` shows `com.khipuchat.sync` with last exit status 1 and no PID. `~/Library/Logs/khipuchat-sync.log` is 275 MB of the same stack trace. The newest archived messages are Slack and Zalo 2026-11-12, Telegram 2026-11-11, iMessage 2026-06-12. The real daemon entrypoint is `src/watch.ts` (`npm run watch`); `src/sync-all.ts` is the one-shot sync.

### Desired Outcome
`khipu setup-sync` installs an agent that runs the real daemon (`src/watch.ts`) with the pinned Node 24 binary and keeps the archive current. Installing refuses (with a clear message) when the target script does not exist. A permanent startup error does not restart forever and fill the disk. The log is capped or rotated. The agent on this Mac is reinstalled and verified to sync new messages.

### Scope
- `src/setup-sync.ts`: correct script path, existence check, restart policy, log handling; unit tests for the generated plist.
- A one-time migration or clear instruction for machines that already have the broken plist installed.
- Out of scope: the shared `src/launchd-plist.ts` helper owned by presence-context (decision D9 in `.kiro/specs/phase5-cross-spec-decisions.md`); adopt it later once it exists.

### Constraints
- Node 24 ABI lock (`better-sqlite3-multiple-ciphers`): the plist must call a Node 24 binary.
- Must not break `src/watch.ts` shutdown behaviour (signal listeners stay attached until drain completes; `bin/khipu` forwards signals).
- No Beeper dependency added.

## Introduction
`khipu setup-sync` is meant to keep the local archive current in the background on macOS. It currently installs a launch agent that points at a script that no longer exists, so the agent restarts endlessly, syncs nothing and fills the disk with its log. These requirements make the installed agent run the real sync daemon, make installation and startup failures visible and bounded, and recover machines that already have the broken agent.

Terms used below:
- **Installer**: the `khipu setup-sync` command.
- **Sync agent**: the background job `com.khipuchat.sync` that the Installer registers.
- **Sync daemon**: the continuous sync process also started by `khipu sync all`.
- **Sync log**: the log file(s) the Sync agent writes, `~/Library/Logs/khipuchat-sync.log` and its rotated copies.
- **Startup failure**: the Sync daemon exits, or cannot be launched, before it has run for 60 seconds, without a stop having been requested.

## Boundary Context
- **In scope**: what the Installer installs, checks and reports; restart behaviour of the Sync agent; size limit of the Sync log; recovery of machines with the broken agent; reinstall and verification on the maintainer's Mac.
- **Out of scope**: the shared launch agent helper owned by presence-context (decision D9), to be adopted later; how far back each daemon sync cycle re-reads (daemon last-sync time, owned by message-events, decision D1); health checks and staleness warnings (khipu-doctor); `khipu sync-status` account listing (sync-status-env-accounts); fixing expired or missing platform credentials; a new uninstall command; background sync on Linux or Docker (cloud-deployment).
- **Adjacent expectations**: the Sync daemon keeps its current per-platform behaviour, where an error in one platform is logged and does not stop the daemon, and its graceful shutdown that waits for in-flight syncs. khipu-doctor builds on the Sync agent and Sync log behaviour defined here. No Beeper dependency is added.

## Requirements

### Requirement 1: Install an agent that runs the real sync daemon
**Objective:** As a macOS khipuchat user, I want `khipu setup-sync` to install an agent that runs the real sync daemon, so that my archive stays current without manual action.

#### Acceptance Criteria
1. When the user runs the Installer and all preconditions are met, the Installer shall register a Sync agent that runs the Sync daemon continuously.
2. The Sync agent shall run the Sync daemon with the Node 24 runtime that the Installer was run with.
3. The Sync agent shall use the same archive database, `.env` credentials and account configuration as `khipu sync all` run from the khipuchat project directory, regardless of the directory the Installer was run from.
4. When the user logs in after a restart or logout, the Sync agent shall start the Sync daemon without user action.
5. When the user runs the Installer while a Sync agent is already installed, the Installer shall replace it so that exactly one Sync agent and at most one agent-started Sync daemon exist.
6. When the Installer has registered the Sync agent, the Installer shall report the runtime used, the Sync daemon it runs and the Sync log location.

### Requirement 2: Refuse installations that cannot work
**Objective:** As a user, I want installation to fail with a clear reason when the agent could not run, so that I never believe background sync is working when it is not.

#### Acceptance Criteria
1. If the Sync daemon script does not exist, the Installer shall refuse to install and shall name the missing path.
2. If a program needed to launch the Sync daemon does not exist, the Installer shall refuse to install and shall name the missing path.
3. If the Installer is run with a Node version other than 24, the Installer shall refuse to install and shall state the version found and the version required.
4. If the Installer is run on an operating system other than macOS, the Installer shall refuse to install and shall state that background sync setup is macOS only.
5. When the Installer refuses to install, the Installer shall exit with a non-zero status and shall leave any existing Sync agent and Sync log unchanged.
6. When the Installer has registered the Sync agent, the Installer shall check that the Sync daemon is still running a few seconds later before reporting success.
7. If registration fails or the Sync daemon is not running at that check, the Installer shall exit with a non-zero status and shall tell the user where to read the error.

### Requirement 3: Bounded restarts
**Objective:** As a user, I want a daemon that cannot start to stop retrying, while a daemon that crashes occasionally comes back, so that a permanent error does not consume my machine and disk.

#### Acceptance Criteria
1. When the Sync daemon exits unexpectedly after running for at least 60 seconds, the Sync agent shall restart it.
2. If a Startup failure occurs, the Sync agent shall wait at least 10 seconds before the next attempt.
3. If 5 consecutive Startup failures occur, the Sync agent shall stop attempting to start the Sync daemon until the user runs the Installer again or the next login.
4. When the Sync agent stops attempting because of repeated Startup failures, the Sync agent shall write to the Sync log that it gave up, together with the instruction to fix the error and run the Installer again.
5. When the Sync daemon has run for at least 60 seconds, the Sync agent shall reset the consecutive Startup failure count.
6. When a stop is requested (agent unload, logout or shutdown), the Sync agent shall not restart the Sync daemon and shall not count the exit as a Startup failure.

### Requirement 4: Graceful stop
**Objective:** As a user, I want stopping the agent to let in-flight syncs finish, so that the archive is not interrupted mid-write.

#### Acceptance Criteria
1. When a stop of the Sync agent is requested, the Sync agent shall deliver a termination signal to the Sync daemon so that its graceful shutdown runs.
2. While the Sync daemon is draining in-flight syncs, the Sync agent shall allow at least 35 seconds before forcing termination.
3. The Sync daemon shall keep its existing shutdown behaviour when started by `khipu sync all`, including when further termination signals arrive during the drain.

### Requirement 5: Bounded sync log
**Objective:** As a user, I want the sync log to stay small, so that background sync can never fill my disk.

#### Acceptance Criteria
1. While the Sync agent is installed, the Sync log shall occupy no more than 20 MB in total, including rotated copies, apart from a short overshoot between two size checks that is corrected within 10 minutes.
2. When the Sync log is reduced to meet the limit, the Sync agent shall keep the most recent entries readable.
3. The Sync agent shall keep writing new entries to `~/Library/Logs/khipuchat-sync.log` after the log has been rotated.
4. The Sync log shall receive both normal output and errors of the Sync daemon.
5. If the Installer finds an existing Sync log larger than the limit, the Installer shall preserve its full content in a compressed archive beside it, start a fresh log and report the archive path.
6. If preserving the existing Sync log fails, the Installer shall leave it unchanged, report the failure and exit with a non-zero status.

### Requirement 6: Recover machines with the broken agent
**Objective:** As a user who already has the crash-looping agent, I want one documented step to repair it, so that background sync resumes.

#### Acceptance Criteria
1. When the user runs the Installer on a machine with the previously installed agent that runs the removed script, the Installer shall stop that agent and replace it, with no manual file editing required.
2. When the Installer replaces an agent whose target script does not exist, the Installer shall state that a broken agent was found and replaced.
3. The user documentation shall explain how to recognise the broken agent, that running `khipu setup-sync` repairs it, and that the agent should be reinstalled after a Node upgrade or after moving the project directory.
4. The user documentation shall describe the restart limit, the log size limit and how to check that the Sync agent is running.

### Requirement 7: Reinstall and verify on the maintainer's Mac
**Objective:** As the maintainer, I want the broken agent on this Mac replaced and proven to sync, so that the archive is current again.

#### Acceptance Criteria
1. When the fix is complete, the maintainer's Mac shall have the Sync agent reinstalled with the Installer.
2. While the reinstalled Sync agent is observed for at least 10 minutes, the Sync daemon shall remain the same running process with no restarts.
3. When the observation ends, the archive shall contain messages newer than those present before the reinstall from at least one platform that has new activity and working credentials.
4. If a configured platform fails to sync during verification, the verification report shall name the platform and its error.
5. When the observation ends, the Sync log shall be within the size limit and shall contain no missing-script error written after the reinstall.

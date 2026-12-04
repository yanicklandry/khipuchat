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

## Requirements
<!-- Will be generated in /kiro-spec-requirements phase -->



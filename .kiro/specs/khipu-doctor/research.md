# Research & Design Decisions: khipu doctor

## Summary
- **Feature**: `khipu-doctor`
- **Discovery scope**: Extension (light discovery: existing sync agent, sync status and installers)
- **Key findings**:
  - `src/sync-agent/launchctl.ts` already parses `launchctl print` (pid) and finds the daemon child with `ps`; its test fixture records the real crash loop (`runs = 106235`, `last exit code = 1`, arguments naming the deleted `src/sync.ts`).
  - The daemon (`src/watch.ts`) prints unstamped per-account lines `[platform/account] error: ...`, `up to date`, `synced N new messages`; the supervisor prints stamped lines `<ISO> [sync-agent] ...`. On 2026-12-12 the live log shows `[zalo/default] error: Saved Zalo session at ... was rejected (...)` and `[imessage/default] error: unable to open database file` every cycle, with telegram, slack and signal up to date.
  - `src/setup-mcp-http.ts` imports the tool registry, which imports `src/db.ts`, so importing it loads the native SQLite module; so does `src/sync-all.ts` (through `sync-runner`). A doctor that imports them statically could not run under the wrong Node, the case it has to diagnose.

## Research Log

### Where the facts come from
- launchd: `launchctl print gui/<uid>/<label>` (status 113 means not loaded), fields `pid`, `runs`, `last exit code`.
- Agent definition: `~/Library/LaunchAgents/com.khipuchat.sync.plist`, ProgramArguments `[sh, -c, guard, khipuchat-sync, node, tsx, supervisor, log, daemon]` (`src/sync-agent/plist.ts`).
- Freshness: `sync_state.last_synced_at` and `MAX(messages.timestamp)` per platform and account, through `openArchiveReadOnly`.
- Credentials: `khipu.config.json` `$VAR` fields resolved against the env plus the `.env` beside it (`loadRegistry`), legacy `.env` variables otherwise.

## Design Decisions

### Decision: Pure checks over gathered facts
- **Context**: every check must be testable without launchctl, a real home or a real archive.
- **Selected**: one `DoctorDeps` object (readers and a command runner only) and pure check functions returning findings, like `setup-sync.ts`.
- **Trade-offs**: a little plumbing in exchange for tests of the exact real failures.

### Decision: Archive checks behind a dynamic import
- **Context**: requirement 6.3: report a native module failure and keep the other checks.
- **Selected**: `src/doctor/archive-checks.ts` holds every native-dependent import and is loaded with `await import()`; the MCP agent's label and paths move to a native-free module.
- **Rejected**: a static import with try/catch around use: the failure happens at module load, before any code of the doctor runs.

### Decision: Latest status per account since the last daemon start
- **Context**: log lines carry no time; an account removed from the config would keep an old error.
- **Selected**: only lines after the last `[sync-agent] started daemon pid` count; the last line per account wins.

### Decision: Thresholds
- Staleness default 24 h (`--stale-hours`). Log size: ok up to the agent's 20 MB total limit, warn above, error above 100 MB (the 325 MB case).

## Risks & Mitigations
- Log format drift: the revalidation triggers name the daemon and supervisor lines; tests use the real shapes.
- Secrets in error messages: messages are masked and cut before printing.
- Quiet accounts (no new message for a day) give warnings, never errors, so cron alerts only on real failures.

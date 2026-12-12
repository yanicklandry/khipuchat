# Design Document: khipu doctor

## Overview
`khipu doctor` gathers facts about the install (launchd state, process list, agent definitions, the end of the Sync log, the archive, the configuration and the environment), turns them into findings with pure check functions, prints a report and exits 1 when any finding is an error. Facts are gathered through one injected dependency object, so every check runs in tests against fake launchctl output, a temporary home, a fixed clock and a fake archive reader.

**Purpose**: one read-only health command for the owner and for cron.
**Users**: the owner, interactively or from a scheduled job.
**Impact**: adds a command; changes no existing behavior.

### Goals
- Catch the real failures seen on this Mac: a crash-looping agent on a deleted script, a 325 MB log, a rejected Zalo session, iMessage without Full Disk Access, a stale archive.
- Reuse the sync agent's launchctl client, plist reader and limits, and the sync status freshness logic.
- Keep working when the native SQLite module cannot load (the Node ABI case it must diagnose).

### Non-Goals
- Repairing anything, notifications, JSON output, Linux service managers (systemd), Windows.

## Boundary Commitments

### This Spec Owns
- The `khipu doctor` command (router entry, usage text, option parsing, report and exit status).
- The doctor's check functions and their wording, statuses and fixes.
- Two additive changes to shared modules: `JobInfo` gains optional `runs` and `lastExitCode` parsed from `launchctl print`; `account-registry` exports its legacy variable table; the remote MCP agent's label and paths move to a native-free module re-exported by `setup-mcp-http`.

### Out of Boundary
- The sync agent, supervisor, daemon, their log format and the installers: read, never changed in behavior.
- The archive schema and `sync_state` writes.
- Notification delivery (notifier spec) and automatic repair.

### Allowed Dependencies
- `src/sync-agent/launchctl.ts` (client, `runCommand`), `plist.ts` (`readProgramArguments`, `findMissingTargets`), `settings.ts` (`SYNC_AGENT_LABEL`, `SYNC_AGENT_LIMITS`, `resolveSyncAgentPaths`).
- `src/khipu-sync-status.ts` (`resolveFreshness`, `describeConfigError`), `src/db-readonly.ts`, `src/db-path.ts`, `src/archive-key.ts`, `src/account-registry.ts`, `src/platform-capabilities.ts`, `src/deployment.ts`.
- Modules that load the native SQLite module are imported only dynamically, inside the archive checks.

### Revalidation Triggers
- A change to the daemon's per-account status lines (`[platform/account] error: ...`, `up to date`, `synced N new messages`) or to the supervisor's stamped lines.
- A change to the sync agent's ProgramArguments layout, label or log path.
- A change to the Zalo session error text or to how iMessage reports a missing Full Disk Access.
- A change to `sync_state` or to the Node major version lock.

## Architecture

### Existing Architecture Analysis
- `setup-sync.ts` and `setup-mcp-http.ts` already wrap every side effect behind injected dependencies; the doctor follows the same pattern (`createDoctorDeps` for the real system, fakes in tests).
- `createLaunchctlClient` already parses `launchctl print` for the pid and finds the daemon child with `ps`; `findMissingTargets` already detects a definition pointing at deleted files (the old crash loop).
- `khipu-sync-status.ts` already resolves freshness per account from `sync_state` and the newest message, read-only.
- `setup-mcp-http.ts` imports the tool registry, which loads the native SQLite module, so the doctor must not import it statically.

### Architecture Pattern & Boundary Map

```mermaid
graph TB
  Router[khipu.ts router] --> Entry[doctor.ts runDoctor]
  Entry --> Deps[DoctorDeps facts]
  Entry --> Agents[doctor/agent-checks]
  Entry --> Log[doctor/sync-log]
  Entry --> Env[doctor/environment-checks]
  Entry -->|dynamic import| Archive[doctor/archive-checks]
  Entry --> Report[doctor/report]
  Agents --> Launchctl[sync-agent/launchctl]
  Agents --> Plist[sync-agent/plist]
  Archive --> SyncStatus[khipu-sync-status]
  Archive --> DbReadonly[db-readonly]
  Env --> Registry[account-registry]
```

Pure check modules take plain facts and return `Finding[]`. Only `doctor.ts` (`createDoctorDeps`) touches the system.

### Technology Stack
| Layer | Choice | Role |
|-------|--------|------|
| CLI | TypeScript under tsx, Node 24 | command entry, routed by `src/khipu.ts` |
| launchd | `/bin/launchctl print`, `/bin/ps` via `runCommand` | agent state, never mutated |
| Archive | `better-sqlite3-multiple-ciphers` read-only via `openArchiveReadOnly` | freshness |
| Tests | vitest | fakes for every dependency |

## File Structure Plan

### Directory Structure
```
src/
├── doctor.ts                    # Entry: argument parsing, createDoctorDeps (real system), runDoctor
└── doctor/
    ├── types.ts                 # Finding, Status, DoctorFacts types
    ├── agent-checks.ts          # Sync agent and remote MCP agent findings (pure)
    ├── sync-log.ts              # Sync log tail parsing, per-account errors, restarts, fixes, redaction (pure)
    ├── environment-checks.ts    # Node version, log size, credentials (pure)
    ├── archive-checks.ts        # Freshness per platform account (loads the native module)
    └── report.ts                # Report lines, summary, exit status (pure)
src/remote-mcp/agent-paths.ts    # MCP_HTTP_AGENT_LABEL and resolveMcpHttpAgentPaths, native-free
tests/
├── doctor-agent-checks.test.ts
├── doctor-sync-log.test.ts
├── doctor-environment-checks.test.ts
├── doctor-archive-checks.test.ts
├── doctor-report.test.ts
└── doctor-run.test.ts           # runDoctor end to end with fake deps (the real-failure scenarios)
```

### Modified Files
- `src/khipu.ts`: `doctor` in `OPERATIONAL_SCRIPTS`, usage line, `SUBCOMMAND_USAGE.doctor`.
- `src/sync-agent/launchctl.ts`: `JobInfo.runs?` and `JobInfo.lastExitCode?`, `parsePrintRuns`, `parsePrintLastExitCode`.
- `src/account-registry.ts`: export `LEGACY_ENV_VARS`.
- `src/setup-mcp-http.ts`: imports and re-exports the label and paths from `remote-mcp/agent-paths.ts`.
- `README.md`: a short `khipu doctor` section.
- `tests/khipu.test.ts`, `tests/sync-agent-launchctl.test.ts`: routing and parsing cases.

## System Flows

```mermaid
sequenceDiagram
  participant CLI as khipu doctor
  participant D as runDoctor
  participant F as DoctorDeps
  participant C as checks
  CLI->>D: argv
  D->>D: parse --stale-hours, --help
  D->>F: node version, platform, env, files, launchctl, log tail
  D->>C: agent, log, environment checks
  D->>F: loadArchiveChecks (dynamic import)
  alt native module loads
    D->>C: freshness per account
  else load fails
    D->>C: native module error finding
  end
  D->>CLI: report lines, exit 0 or 1
```

Each check group runs inside its own guard: an unexpected exception becomes an error finding for that group (1.5).

## Requirements Traceability
| Req | Summary | Components |
|-----|---------|-----------|
| 1.1, 1.2, 1.3, 1.4 | report, fixes, summary, exit | report.ts, doctor.ts |
| 1.5 | a failing check does not stop the others | doctor.ts `guard` |
| 1.6, 1.7 | help and invalid options | doctor.ts `parseDoctorArgs`, khipu.ts usage |
| 2.1, 2.2 | read-only | DoctorDeps exposes only readers; launchctl `print` and `ps` only |
| 2.3, 2.4 | no secrets, redaction | sync-log.ts `sanitizeLogMessage`, environment-checks.ts variable-name rule |
| 3.1 to 3.9 | sync agent state | agent-checks.ts `checkSyncAgent`, sync-log.ts `checkSupervisorHistory` |
| 3.10 | non-macOS info | agent-checks.ts `launchdNotApplicable` |
| 4.1 to 4.6 | per-platform log errors and fixes | sync-log.ts `parseAccountStatuses`, `checkAccountErrors`, `fixFor` |
| 5.1 to 5.9 | freshness | archive-checks.ts `checkFreshness` |
| 6.1, 6.2, 6.4 | Node version, agent Node | environment-checks.ts `checkNodeVersion`, `checkAgentNode` |
| 6.3 | native module failure | doctor.ts dynamic import guard |
| 7.1 to 7.5 | log size | environment-checks.ts `checkLogSize` |
| 8.1 to 8.5 | credentials | environment-checks.ts `checkCredentials` |
| 9.1 to 9.4 | remote MCP agent | agent-checks.ts `checkMcpAgent` |

## Components and Interfaces

### Types (`src/doctor/types.ts`)
```typescript
export type Status = 'ok' | 'info' | 'warn' | 'error'
export interface Finding {
  readonly status: Status
  readonly check: string        // e.g. 'sync agent', 'sync log', 'freshness', 'node'
  readonly subject?: string     // e.g. 'zalo/default'
  readonly message: string
  readonly fix?: string
}
export interface AgentFacts {
  readonly plistXml: string | null           // null when the definition is absent
  readonly job: JobInfo | null               // null when not loaded
  readonly daemonPid: number | null          // daemon under the supervisor, sync agent only
  readonly exists: (absolutePath: string) => boolean
}
```

### Agent checks (`src/doctor/agent-checks.ts`)
- `checkSyncAgent(facts: AgentFacts, ctx: { projectRoot: string }): Finding[]`
  - absent plist: error, fix `khipu setup-sync` (3.1).
  - `findMissingTargets(readProgramArguments(xml), exists, [logPath])` non-empty: error naming them (3.2).
  - `job === null`: error not loaded (3.3). `job.pid === null`: error with `runs` and `lastExitCode` when present (3.4).
  - pid and daemonPid: ok `supervisor <pid>, daemon <pid>` (3.5); pid and no daemon: warn (3.6).
  - The agent's project root (from the supervisor script argument, three levels up) differs from `projectRoot`: info (3.9).
- `syncAgentLayout(args: readonly string[])`: `{ nodePath, logPath, daemonScript, supervisorScript } | null`, recognized when `args[3] === 'khipuchat-sync'` (the guard name); null for an older layout.
- `checkMcpAgent(facts: AgentFacts): Finding[]` (9.1 to 9.4), ignoring its own log path when looking for missing targets.
- `launchdNotApplicable(platform): Finding` info (3.10).

### Sync log (`src/doctor/sync-log.ts`)
- `TAIL_BYTES = 512 * 1024` (4.6). The entry reads only that many bytes from the end of the log and drops the first partial line.
- `parseAccountStatuses(tail: string): Map<string, AccountStatus>` where `AccountStatus = { kind: 'ok' } | { kind: 'error'; message: string }`. Lines matching `^\[([a-z]+)\/([^\]\s]+)\] (error: (.*)|up to date|synced \d+ new messages)$`. Only lines after the last `[sync-agent] started daemon pid` line count, when there is one, so an account removed from the config does not keep an old error. The latest line per account wins (4.1, 4.4). `index error:` lines are ignored (the sync itself succeeded).
- `checkAccountErrors(statuses, ctx: { agentNodePath: string }): Finding[]` with `fixFor(platform, message, ctx)`:
  - `/Saved Zalo session at (.+?) was rejected/`: remove that file, then run `khipu sync zalo` in a terminal and scan the new QR code (4.2).
  - platform `imessage` and `/unable to open database file/`: grant Full Disk Access to `<agentNodePath>` in System Settings > Privacy & Security > Full Disk Access, then restart the agent with `launchctl kickstart -k gui/<uid>/com.khipuchat.sync` (4.3).
- `sanitizeLogMessage(text)`: masks `xox[a-z]-...`, `Bearer ...` and runs of 32 or more token characters (letters, digits, `_-+=%`), then cuts to 300 characters (2.4).
- `parseSupervisorEvents(tail)`: lines `^(\S+) \[sync-agent\] (.*)$` with an ISO time, classified as `started`, `exited`, `stop-requested`, `gave-up`, `cannot-start` or other.
- `checkSupervisorHistory(events, now, windowMs): Finding[]`: last event `gave-up` or `cannot-start` with no later `started`: error (3.7); `exited` events inside the window not preceded by a `stop-requested` since the previous `started`: warn with the count (3.8).

### Environment checks (`src/doctor/environment-checks.ts`)
- `checkNodeVersion(version)`: major 24 ok, else error with fix `nvm use 24 && npm ci` (6.1, 6.2).
- `checkAgentNode(nodePath, version | null)`: version from `<nodePath> --version` (read-only run); not 24: error, fix `khipu setup-sync` under Node 24 (6.4); unknown: no finding.
- `checkLogSize(logBytes | null, rotatedBytes | null, limits)`: none: info (7.5); total within `SYNC_AGENT_LIMITS.logTotalLimitBytes`: ok; above: warn; above `100 MB`: error with fix `khipu setup-sync` (7.1 to 7.4).
- `checkCredentials(input: { configText: string | null; configError: string | null; env })`: config present: every `"$NAME"` field whose variable is unset or empty is an error naming platform, account, field and variable; a value not matching `/^[A-Z_][A-Z0-9_]*$/` after `$` is reported without its text (8.1, 8.5); unparsable: error with `describeConfigError` (8.2); no config: per `LEGACY_ENV_VARS` platform, some but not all set: warn naming the missing ones (8.3); otherwise ok with the account count (8.4). The env is the process env plus the cwd `.env` (process wins), never written back.

### Archive checks (`src/doctor/archive-checks.ts`)
Imported dynamically. Exports `checkFreshness(input): Finding[]`:
```typescript
interface FreshnessInput {
  readonly accounts: ReadonlyArray<{ platform: Platform; account: string }>
  readonly reader: ArchiveFreshnessReader
  readonly now: Date
  readonly staleMs: number
  readonly hostRefusal: (platform: Platform) => string | null
  readonly logStatus: (subject: string) => AccountStatus | undefined
}
```
- The watch daemon does not write `sync_state` (only one-shot syncs and Telegram do), so a stale recorded sync is not held against an account whose latest Sync log result succeeded; the message says so. The newest-message rule still applies.
- Per account: `recordedSyncAt` and `newestMessageAt` (5.1); both null: warn never synced (5.4); either older than `staleMs`: warn naming which and the age in hours (5.2, 5.3); else ok (5.5). Host refusal first: info (5.9).
- `listConfiguredAccounts(cwd, env)`: from the raw `khipu.config.json` names when the file exists (so a missing variable does not hide the accounts), else `loadRegistry` legacy accounts over `PLATFORMS`.
- `openArchive(dbPath, key)`: missing file: error no archive (5.8); `ArchiveReadError`: error with its fixed message (5.7).

### Report (`src/doctor/report.ts`)
- `formatReport(findings): { lines: string[]; exitCode: 0 | 1 }`: `  <status padded to 5> <check>[ <subject>]: <message>`, then `        fix: <fix>` (1.1, 1.2); summary `N errors, M warnings` (1.3); exit 1 when any error (1.4).

### Entry (`src/doctor.ts`)
```typescript
export interface DoctorDeps {
  readonly platform: NodeJS.Platform
  readonly nodeVersion: string
  readonly uid: number
  readonly projectRoot: string
  readonly homeDir: string
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv              // process env plus cwd .env, a copy
  readonly now: () => Date
  readonly readFile: (path: string) => string | null
  readonly fileSize: (path: string) => number | null
  readonly readTail: (path: string, maxBytes: number) => string | null
  readonly exists: (path: string) => boolean
  readonly run: CommandRunner                  // launchctl print, ps, node --version only
  readonly loadArchiveChecks: () => Promise<ArchiveChecks>  // dynamic import; rejects when the native module fails
}
export function parseDoctorArgs(argv: readonly string[]): { kind: 'run'; staleHours: number } | { kind: 'help' } | { kind: 'error'; message: string }
export async function runDoctor(argv: readonly string[], deps: DoctorDeps, out: (line: string) => void): Promise<number>
```
`ArchiveChecks` bundles `listConfiguredAccounts`, `openArchive` (resolving the path with `resolveDbPath` and key with `resolveArchiveKey` from `deps.env`) and `checkFreshness`, so the native dependency stays behind one seam.

## Error Handling
- Each group (`node`, `sync agent`, `sync log`, `log size`, `credentials`, `freshness`, `remote MCP agent`) runs in `guard(name, fn)`: a thrown error becomes `{ status: 'error', check: name, message: 'check failed: <message>' }` (1.5).
- A `launchctl print` failure other than "not found" is treated as loaded without pid by the existing client; the doctor reports it like 3.4.
- `--stale-hours` must be a positive finite number; otherwise usage and exit 2 (1.7).

## Testing Strategy
- **Unit (pure)**: `checkSyncAgent` with the recorded crash-loop `launchctl print` (runs 106235, last exit 1, old plist naming `src/sync.ts` that no longer exists) gives errors 3.2 and 3.4; healthy print plus `ps` gives ok 3.5. `parseAccountStatuses` and `checkAccountErrors` on the real log shape: Zalo rejected and iMessage `unable to open database file` give two errors with their fixes, telegram/slack ok lines give none; a later success clears an earlier error; lines before the last daemon start are ignored. `checkSupervisorHistory`: gave-up last, requested stop not counted, exits outside the window not counted. `checkLogSize` at 325 MB gives an error. `checkCredentials`: missing `$SLACK_COOKIE`, literal value not printed, legacy partial telegram. `checkFreshness` with a fixed clock: 23 h ok, 25 h warn, never synced, host refusal info. `sanitizeLogMessage` masks an `xoxc-` token.
- **Integration**: `runDoctor` with fake deps reproduces the Mac today (healthy daemon, Zalo and iMessage errors: exit 1, two log errors), the old crash loop (exit 1), a clean install (exit 0), Linux (one launchd info line), a failing `loadArchiveChecks` (native error, other checks still reported), an unexpected throw in one group.
- **Router**: `resolveCommand(['doctor'])` runs `src/doctor.ts`; `doctor --help` prints usage.
- **Read-only guard**: the fake `run` records every call; tests assert only `launchctl print`, `ps` and `node --version` were run.

## Review decisions
- A WAL archive with no `-wal` and `-shm` files (no process has it open) is not opened: SQLite would create both, even read-only. Freshness is reported as not checked (warn). Encrypted archives, whose header cannot be read, are treated like WAL ones.
- The archive checks module loads the native addon on import (`probeNativeModule`, an in-memory database), because the driver otherwise loads it lazily on the first connection and an ABI mismatch would read as a query failure.
- An invalid `khipu.config.json` gives no accounts: falling back to `loadRegistry` would throw a parse error quoting the file.
- `<NAME>_FILE` secret files are resolved by the doctor; a broken one is a finding, and the router no longer stops `khipu doctor` for it.
- The archive path comes from the process environment (and the project `.env`), never from the run folder's `.env`, like the daemon.
- Settings come from the current folder when it has `khipu.config.json` or `.env`, otherwise from the project; zero configured accounts is a warning.

## Security Considerations
- No values of credentials or `DB_KEY` reach the output; log excerpts are sanitized; variable names are printed only when they look like names.
- The archive is opened read-only through `openArchiveReadOnly`, which creates nothing when it is absent.

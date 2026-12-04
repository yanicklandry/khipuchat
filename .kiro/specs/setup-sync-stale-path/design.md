# Design Document: setup-sync-stale-path

## Overview

**Purpose**: This feature makes `khipu setup-sync` install a macOS launch agent that runs the real continuous sync daemon (`src/watch.ts`) with the Node 24 runtime, so the local archive stays current without manual action.

**Users**: macOS khipuchat users who rely on background sync, and the maintainer, whose agent currently crash-loops on the removed `src/sync.ts` and has written a 275 MB log.

**Impact**: Replaces the single-file plist writer in `src/setup-sync.ts` with an installer that checks preconditions before changing anything, stops and replaces any existing agent, archives an oversized log, registers the agent with `launchctl bootstrap`, and confirms the daemon is running. The agent's program becomes a small Node supervisor that runs the daemon, limits restarts, forwards stop signals and caps the log. The Zalo and WhatsApp adapters stop calling `process.exit(1)` from inside the daemon.

### Goals
- The installed agent runs `src/watch.ts` with the Node 24 binary that ran the installer, from the project directory (1.1 to 1.4).
- No install reports success unless the daemon has reported that it is polling and is still the same process a few seconds later (2.6, 2.7).
- A permanent startup error stops after 5 attempts and says so in the Sync log (3.3, 3.4).
- The Sync log never stays above 20 MB including rotated copies (5.1).
- Re-running `khipu setup-sync` repairs the broken agent on any machine (6.1, 6.2).

### Non-Goals
- The shared `src/launchd-plist.ts` helper (decision D9, presence-context). This spec keeps its plist builder inside `src/sync-agent/` so it can be swapped for the helper later.
- The daemon's last-sync time and re-read window (decision D1, message-events).
- Health checks, staleness warnings (khipu-doctor), `khipu sync-status` account listing, credential repair, an uninstall command, Linux or Docker background sync.
- Preventing overlapping poll cycles in `src/watch.ts`.

## Boundary Commitments

### This Spec Owns
- The `com.khipuchat.sync` launch agent: its plist content, label, program, environment, stop timeout and log paths.
- The sync agent supervisor process: daemon launch command, restart policy, stop-signal forwarding, log size control and the messages it writes to the Sync log.
- The `khipu setup-sync` installer: preconditions, replacement of an existing agent, broken-agent detection, oversized log archive, registration, post-install check and its report.
- The removal of whole-process exits from the Zalo and WhatsApp adapter error paths (`process.exit(1)` inside adapter methods becomes a thrown error).
- `khipu setup-sync --help` usage text, the README section on the sync agent, and the verification report for the maintainer's Mac.

### Out of Boundary
- `src/watch.ts` behaviour: polling, signal handlers, 30 s drain, database path. This spec launches it differently but does not edit it.
- Missing-credential `process.exit(1)` calls in the Slack, Discord, Email, Signal and Facebook adapters (they fire only when a configured account has an empty credential).
- `bin/khipu` and `spawnScript` signal forwarding used by `khipu sync all` in a terminal.
- Full Disk Access grants, WhatsApp or Zalo re-login, any other credential fix.
- Shared launchd helper (D9), daemon last-sync time (D1), khipu-doctor checks.

### Allowed Dependencies
- Node 24 built-ins: `node:child_process`, `node:fs`, `node:zlib`, `node:stream`, `node:os`, `node:path`.
- `tsx` from the project's `node_modules`, loaded with `node --import tsx`.
- macOS system programs: `/bin/sh`, `/bin/launchctl`, `/bin/ps`, `/usr/bin/plutil` (tests only).
- Two existing `src/watch.ts` log lines as the readiness signal, read by the installer from the Sync log: `polling every ` and `Watch daemon started with no active adapters.`
- `src/watch.ts` as an opaque entrypoint started by path. The supervisor imports only `src/sync-agent/` modules and Node built-ins, nothing else from `src/`.
- The Zalo and WhatsApp adapter edits may rely on the existing `runSyncEntrypoint` and `main().catch` exit handling in `src/sync-runner.ts`.

### Revalidation Triggers
- Changing the label `com.khipuchat.sync`, the log path `~/Library/Logs/khipuchat-sync.log`, the rotated path `khipuchat-sync.log.1`, or any limit in `SYNC_AGENT_LIMITS` (khipu-doctor reads these).
- Changing the supervisor's Sync log message prefixes (`[sync-agent]`, the give-up line), which khipu-doctor may match.
- Changing the daemon entrypoint, its working directory, or how it is launched.
- Changing the `polling every ` or `no active adapters` lines in `src/watch.ts` (the installer's readiness signal).
- Adopting the D9 shared plist helper (plist content must stay equivalent).
- Changing adapter error behaviour in `src/platforms/zalo/sync.ts` or `src/platforms/whatsapp/sync.ts`.

## Architecture

### Existing Architecture Analysis
- `src/setup-sync.ts` builds an unescaped plist that runs `node node_modules/.bin/tsx src/sync.ts` with `KeepAlive true` and uses legacy `launchctl load/unload`. It has no checks and no tests.
- `src/watch.ts` opens `./khipuchat.db` and loads `.env` from the working directory, handles SIGTERM and SIGINT with a 30 s drain, and catches errors thrown by adapters per poll cycle. A `process.exit(1)` inside an adapter bypasses that catch and ends the daemon.
- The `tsx` CLI runs scripts in a child process and force-kills it shortly after relaying a signal; `node --import tsx` keeps one process.
- launchd has no "stop after N failures" setting and does not cap log files. It opens `StandardOutPath` in append mode, so truncating the log in place is safe while it is open.
- Installers follow `src/setup-claude.ts`: `process.execPath` for the runtime, `__dirname`-based paths, a start-then-check step.

### Architecture Pattern & Boundary Map

Selected pattern: **launchd starts once, a Node supervisor owns restarts.** The plist has `KeepAlive false` and `RunAtLoad true`, so launchd starts the job at load and at login and never restarts it. A one-line `/bin/sh` guard checks that the runtime files exist and then `exec`s the supervisor. The supervisor runs the daemon as its only child.

```mermaid
graph TB
    User[User] ==> Installer[setup-sync installer]
    Installer ==> Preflight[Preflight checks]
    Installer ==> LogFiles[Log files]
    Installer ==> Plist[Plist builder]
    Installer ==> Launchctl[Launchctl client]
    Launchctl ==> Launchd[launchd gui domain]
    Launchd ==> Guard[sh guard]
    Guard ==> Supervisor[Sync agent supervisor]
    Supervisor ==> Policy[Restart policy]
    Supervisor ==> LogFiles
    Supervisor ==> Daemon[watch daemon]
    Daemon ==> Adapters[Platform adapters]
    Daemon ==> Archive[khipuchat db]
```

- Domain boundaries: everything new lives in `src/sync-agent/` (agent runtime and pure helpers) and `src/setup-sync.ts` (installer orchestration). The daemon and adapters stay where they are.
- Existing patterns preserved: pure exported helpers plus an `if (require.main === module)` entry; `process.execPath` for the runtime; dependency injection of side effects for Vitest.
- New components rationale: launchd cannot count failures, cap logs or wait for a 30 s drain without a process in between (research.md, Option B). The guard exists so a removed Node binary or `node_modules` writes a reason to the Sync log instead of failing silently.
- Steering compliance: local-only, no new npm dependency, no Beeper, Node 24 pin respected.

### Dependency Direction

`settings` ⇐ `restart-policy`, `log-files`, `plist`, `preflight`, `launchctl` ⇐ `supervisor` (runtime) and `src/setup-sync.ts` (installer). Helpers import only `settings` and Node built-ins. `supervisor.ts` must not import `src/setup-sync.ts`, `src/db.ts` or any adapter. Nothing in `src/` imports `src/sync-agent/supervisor.ts`.

### Technology Stack

| Layer | Choice / Version | Role in Feature | Notes |
|-------|------------------|-----------------|-------|
| CLI | `khipu setup-sync` via `src/khipu.ts` router | Installer entry | Adds help text only |
| Runtime | Node 24 (`process.execPath` of the installer) | Runs supervisor and daemon | Major version checked at install |
| Loader | `tsx` (existing devDependency), `node --import tsx` | TypeScript without a child wrapper | Replaces `node_modules/.bin/tsx` in the plist |
| Service manager | launchd user agent, `launchctl bootstrap/bootout/enable/print` | Starts the agent at load and login, stops it | Replaces legacy `load/unload` |
| Storage | Plain log files, gzip via `node:zlib` | Sync log, rotated copy, one-time archive | No new dependency |

## File Structure Plan

### Directory Structure
```
src/
├── setup-sync.ts                 # Installer orchestration and console report (entry for `khipu setup-sync`)
└── sync-agent/
    ├── settings.ts               # Label, limits, path resolution shared by installer and supervisor
    ├── restart-policy.ts         # Pure restart decision function (failure counting, give-up)
    ├── log-files.ts              # Log rotation (tail copy + truncate) and oversized-log gzip archive
    ├── plist.ts                  # Plist XML builder, shell guard text, ProgramArguments reader, missing-target check
    ├── preflight.ts              # Pure precondition checks over injected facts, problem messages
    ├── launchctl.ts              # launchctl and ps wrapper over an injected command runner, output parsers
    └── supervisor.ts             # Agent runtime: spawns the daemon, applies policy, forwards signals, rotates log
tests/
├── sync-agent-settings.test.ts
├── sync-agent-restart-policy.test.ts
├── sync-agent-log-files.test.ts
├── sync-agent-plist.test.ts
├── sync-agent-preflight.test.ts
├── sync-agent-launchctl.test.ts
├── sync-agent-supervisor.test.ts  # Real child processes with scaled-down limits
├── setup-sync.test.ts             # Installer flow with fake launchctl and a temp home directory
└── fixtures/
    ├── slow-drain.ts              # New: on SIGTERM waits, ignores repeats, exits 0
    └── run-forever.ts             # New: stays alive until killed, prints ready
```

Existing fixtures `tests/fixtures/exit-nonzero.ts` and `tests/fixtures/exit-on-sigterm.ts` are reused.

### Modified Files
- `src/setup-sync.ts`: rewritten as installer orchestration over `src/sync-agent/*`; keeps the `require.main` entry used by the router.
- `src/khipu.ts`: adds a `setup-sync` entry to `SUBCOMMAND_USAGE` and a clearer line in `USAGE` ("Install the macOS background sync agent").
- `src/platforms/zalo/sync.ts`: in `runCapture`, the catch block writes the same stderr text and rethrows instead of `process.exit(1)`.
- `src/platforms/whatsapp/sync.ts`: same change in `runBackfill` and `syncIncremental`.
- `tests/zalo.test.ts`: the client-failure test expects a rejection and the stderr text, and asserts `process.exit` is not called.
- `tests/whatsapp.test.ts`: adds the equivalent client-failure test.
- `tests/khipu.test.ts`: asserts `khipu setup-sync --help` returns the usage text.
- `README.md`: rewrites section "4. Install the sync daemon (macOS)" and adds a "Background sync agent" troubleshooting subsection.
- `.kiro/specs/setup-sync-stale-path/verification.md`: new, written during the Requirement 7 runbook.

## System Flows

### Install

```mermaid
sequenceDiagram
    participant U as User
    participant I as Installer
    participant L as launchctl
    participant F as Log files
    participant S as Supervisor
    U-)I: khipu setup-sync
    I-)I: preflight checks
    alt any problem
        I--)U: refusal with reasons, exit 1, nothing changed
    end
    I-)I: read existing plist, find missing targets
    I-)L: print job, bootout if loaded
    I-)L: poll print until job gone
    I-)F: archive log if above 20 MB
    I-)I: write plist atomically
    I-)L: enable, bootstrap
    L-)S: start via sh guard
    S-)S: spawn daemon
    I-)F: wait for readiness line, up to 60 s
    I-)I: wait 5 s
    I-)L: print job pid, ps children
    alt same daemon still running
        I--)U: report runtime, daemon, log, archive, repair notice
    else not running
        I--)U: failure, log path and tail, exit 1
    end
```

Key decisions:
- All checks run before the first change, so a refusal leaves the agent, plist and log untouched (2.5).
- The installer waits until `launchctl print` no longer finds the old job (up to 45 s, longer than the 40 s stop timeout) before archiving or registering, so the old daemon cannot overlap the new one (1.5).
- The log is archived only while no agent is running, so no line is written between the gzip and the truncate.

### Supervisor restart policy

```mermaid
flowchart TB
    Start[Spawn daemon] ==> Running[Daemon running]
    Running ==> Uptime{Ran 60 s}
    Uptime ==>|yes| Reset[Failure count set to 0]
    Reset ==> Running
    Running ==> Exit[Daemon exited]
    Exit ==> Stop{Stop requested}
    Stop ==>|yes| Done[Supervisor exits 0]
    Stop ==>|no| Short{Ran under 60 s}
    Short ==>|no| Wait[Wait 10 s]
    Short ==>|yes| Count[Failure count plus 1]
    Count ==> Limit{Count is 5}
    Limit ==>|no| Wait
    Limit ==>|yes| GiveUp[Log give-up line, exit 0]
    Wait ==> Start
```

- A spawn error (for example `ENOENT`) is a startup failure with runtime 0.
- A stop signal during the wait ends the supervisor at once with exit 0 (3.6).
- With `KeepAlive false`, an exit of the supervisor for any reason is final until the next login or the next install (3.3).

### Stop

launchd sends SIGTERM to the supervisor (the `sh` guard has `exec`ed into it, so it is the job's process). The supervisor marks the stop as requested, sends SIGTERM once to the daemon, and exits 0 after the daemon exits. Further SIGTERM, SIGINT or SIGHUP signals to the supervisor are not forwarded again; signals delivered directly to the daemon reach its own handlers, which ignore repeats (4.3). launchd's `ExitTimeOut` of 40 s bounds the whole stop and its process-group kill removes a daemon that never exits (4.2).

## Requirements Traceability

| Requirement | Summary | Components | Interfaces | Flows |
|-------------|---------|------------|------------|-------|
| 1.1 | Agent runs daemon continuously | Plist, Supervisor | `buildSyncAgentPlist`, `runSupervisor` | Install, Restart policy |
| 1.2 | Node 24 binary of installer | Settings, Plist, Supervisor | `resolveSyncAgentPaths.nodePath`, `daemonCommand` | Install |
| 1.3 | Same DB, `.env`, accounts | Plist | `WorkingDirectory` = project root | Install |
| 1.4 | Start at login | Plist | `RunAtLoad true` | Install |
| 1.5 | Exactly one agent and daemon | Installer, Launchctl | `LaunchctlClient.bootout`, `waitUntilGone` | Install |
| 1.6 | Report runtime, daemon, log | Installer | `formatOutcome` | Install |
| 2.1 | Refuse missing daemon script | Preflight | `checkPreflight` `missing-file` daemon-script | Install |
| 2.2 | Refuse missing launch program | Preflight | `missing-file` node, tsx, supervisor, shell | Install |
| 2.3 | Refuse non-24 Node | Preflight | `wrong-node` | Install |
| 2.4 | Refuse non-macOS | Preflight | `unsupported-os` | Install |
| 2.5 | Refusal changes nothing, exit 1 | Installer | preflight before mutation, `refused` outcome | Install |
| 2.6 | Daemon still running after a few seconds | Installer, Launchctl | readiness line, then same `findDaemonChild` pid 5 s later | Install |
| 2.7 | Failure exit and where to read | Installer | `failed` outcome with `logPath` | Install |
| 3.1 | Restart after 60 s crash | Restart policy | `decide` `restart` | Restart policy |
| 3.2 | At least 10 s between attempts | Restart policy | `restartDelayMs` | Restart policy |
| 3.3 | Stop after 5 startup failures | Restart policy, Plist | `give-up`, `KeepAlive false` | Restart policy |
| 3.4 | Give-up line in Sync log | Supervisor | `GIVE_UP_MESSAGE` | Restart policy |
| 3.5 | Reset count after 60 s | Restart policy | `uptime-reached` event | Restart policy |
| 3.6 | Stop is not a failure | Supervisor, Restart policy | `stopRequested` | Stop |
| 4.1 | SIGTERM reaches daemon | Supervisor | signal forwarding | Stop |
| 4.2 | At least 35 s before kill | Plist | `ExitTimeOut 40` | Stop |
| 4.3 | Daemon shutdown unchanged | Supervisor (no watch.ts edit) | single forward | Stop |
| 5.1 | 20 MB total cap | Log files, Supervisor | `rotateIfNeeded` every 60 s | Restart policy |
| 5.2 | Newest entries kept | Log files | tail copy to `.log.1` | n/a |
| 5.3 | Same log path after rotation | Log files | truncate in place | n/a |
| 5.4 | Stdout and stderr in log | Plist, Supervisor | both paths, `stdio inherit` | n/a |
| 5.5 | Archive oversized log | Log files, Installer | `archiveOversizedLog` | Install |
| 5.6 | Archive failure leaves log | Log files, Installer | `failed` stage archive-log | Install |
| 6.1 | Replace broken agent | Installer, Launchctl | bootout and bootstrap | Install |
| 6.2 | Say broken agent replaced | Plist, Installer | `readProgramArguments`, `findMissingTargets` | Install |
| 6.3 | Docs: recognise and repair, reinstall after Node upgrade or move | README | n/a | n/a |
| 6.4 | Docs: limits and status check | README | n/a | n/a |
| 7.1 | Reinstall on maintainer's Mac | Verification runbook | `khipu setup-sync` | Runbook |
| 7.2 | 10 min, same daemon process | Verification runbook, adapter fix | pid comparison | Runbook |
| 7.3 | Newer messages from one platform | Verification runbook | before and after query | Runbook |
| 7.4 | Name failing platform and error | Verification runbook | log scan | Runbook |
| 7.5 | Log within limit, no missing-script error | Verification runbook | size and grep after marker | Runbook |

## Components and Interfaces

| Component | Domain/Layer | Intent | Req Coverage | Key Dependencies (P0/P1) | Contracts |
|-----------|--------------|--------|--------------|--------------------------|-----------|
| Settings | sync-agent / config | Label, limits, resolved paths | 1.2, 1.3, 3.2, 3.3, 4.2, 5.1 | Node `path`, `os` (P0) | State |
| Restart policy | sync-agent / pure | Decide restart, give-up or stop | 3.1, 3.2, 3.3, 3.5, 3.6 | Settings (P0) | Service |
| Log files | sync-agent / io | Rotate and archive the Sync log | 5.1, 5.2, 5.3, 5.5, 5.6 | `node:fs`, `node:zlib` (P0) | Service |
| Plist | sync-agent / pure | Build plist, guard text, read old plist | 1.1 to 1.4, 4.2, 5.4, 6.2 | Settings (P0) | Service |
| Preflight | sync-agent / pure | Precondition problems | 2.1 to 2.4, 5.6 | Settings (P0) | Service |
| Launchctl client | sync-agent / io | launchctl and ps calls, parsers | 1.5, 2.6, 2.7, 6.1 | `/bin/launchctl`, `/bin/ps` (P0) | Service |
| Supervisor | sync-agent / runtime | Run daemon under policy, forward stop, rotate log | 1.1, 3.1 to 3.6, 4.1, 4.3, 5.1, 5.4 | Restart policy, Log files (P0), `watch.ts` (P0) | Service, State |
| Installer | CLI / orchestration | Check, replace, archive, register, verify, report | 1.5, 1.6, 2.5 to 2.7, 5.5, 5.6, 6.1, 6.2 | All helpers (P0) | Service |
| Adapter exit fix | platforms | Errors stay inside the poll cycle | 7.2, adjacent expectation | `sync-runner` (P1) | n/a |
| README section | docs | User guidance | 6.3, 6.4 | n/a | n/a |
| Verification runbook | ops | Prove sync on maintainer's Mac | 7.1 to 7.5 | Installer (P0) | n/a |

### sync-agent / config

#### Settings (`src/sync-agent/settings.ts`)

| Field | Detail |
|-------|--------|
| Intent | Single source for the agent label, numeric limits and file paths |
| Requirements | 1.2, 1.3, 3.2, 3.3, 4.2, 5.1 |

**Contracts**: State [x]

```typescript
export const SYNC_AGENT_LABEL = 'com.khipuchat.sync'

export interface SyncAgentLimits {
  readonly startupWindowMs: number          // 60_000: a run shorter than this is a startup failure
  readonly restartDelayMs: number           // 10_000: wait before every restart
  readonly maxConsecutiveStartupFailures: number // 5
  readonly exitTimeoutSeconds: number       // 40: launchd SIGTERM to SIGKILL
  readonly logActiveLimitBytes: number      // 10_000_000: rotate the active log above this
  readonly logTotalLimitBytes: number       // 20_000_000: active + rotated copy; archive threshold at install
  readonly logCheckIntervalMs: number       // 60_000
  readonly readyTimeoutMs: number           // 60_000: longest wait for the daemon's readiness line
  readonly installCheckDelayMs: number      // 5_000: stability window after readiness
  readonly unloadWaitTimeoutMs: number      // 45_000
}

export const SYNC_AGENT_LIMITS: SyncAgentLimits

export interface SyncAgentPaths {
  readonly projectRoot: string
  readonly nodePath: string          // process.execPath of the installer
  readonly shellPath: string         // '/bin/sh'
  readonly tsxPackageDir: string     // <projectRoot>/node_modules/tsx
  readonly supervisorScript: string  // <projectRoot>/src/sync-agent/supervisor.ts
  readonly daemonScript: string      // <projectRoot>/src/watch.ts
  readonly plistPath: string         // ~/Library/LaunchAgents/com.khipuchat.sync.plist
  readonly logPath: string           // ~/Library/Logs/khipuchat-sync.log
  readonly rotatedLogPath: string    // ~/Library/Logs/khipuchat-sync.log.1
}

export function resolveSyncAgentPaths(input: {
  readonly projectRoot: string
  readonly homeDir: string
  readonly nodePath: string
}): SyncAgentPaths
```
- Invariant: `2 * logActiveLimitBytes <= logTotalLimitBytes`, and `exitTimeoutSeconds >= 35`. A unit test asserts both.

### sync-agent / pure

#### Restart policy (`src/sync-agent/restart-policy.ts`)

| Field | Detail |
|-------|--------|
| Intent | Turn daemon lifecycle events into one decision, with no timers or I/O |
| Requirements | 3.1, 3.2, 3.3, 3.5, 3.6 |

**Contracts**: Service [x]

```typescript
export interface RestartState {
  readonly consecutiveStartupFailures: number
}

export type SupervisorEvent =
  | { readonly kind: 'daemon-exited'; readonly runtimeMs: number; readonly stopRequested: boolean }
  | { readonly kind: 'spawn-failed'; readonly stopRequested: boolean }
  | { readonly kind: 'uptime-reached' }

export type PolicyDecision =
  | { readonly kind: 'restart'; readonly delayMs: number }
  | { readonly kind: 'give-up'; readonly failures: number }
  | { readonly kind: 'stop' }
  | { readonly kind: 'continue' }

export function decide(
  state: RestartState,
  event: SupervisorEvent,
  limits: Pick<SyncAgentLimits, 'startupWindowMs' | 'restartDelayMs' | 'maxConsecutiveStartupFailures'>,
): { readonly state: RestartState; readonly decision: PolicyDecision }
```
- `uptime-reached` resets the count to 0 and returns `continue` (3.5).
- Any event with `stopRequested: true` returns `stop` and leaves the count unchanged (3.6).
- `daemon-exited` with `runtimeMs >= startupWindowMs` resets the count and returns `restart` (3.1).
- A short run or `spawn-failed` increments the count; at `maxConsecutiveStartupFailures` it returns `give-up`, otherwise `restart` (3.2, 3.3).
- Every `restart` carries `delayMs = restartDelayMs` (10 s).

#### Plist (`src/sync-agent/plist.ts`)

| Field | Detail |
|-------|--------|
| Intent | Produce the agent plist and inspect an existing one |
| Requirements | 1.1, 1.2, 1.3, 1.4, 4.2, 5.4, 6.2 |

**Contracts**: Service [x]

```typescript
export const GUARD_SCRIPT: string

export interface SyncAgentPlistInput {
  readonly label: string
  readonly paths: SyncAgentPaths
  readonly pathEnv: string
  readonly exitTimeoutSeconds: number
}

export function buildSyncAgentPlist(input: SyncAgentPlistInput): string
export function buildPathEnv(nodePath: string): string
export function readProgramArguments(plistXml: string): readonly string[]
export function findMissingTargets(
  programArguments: readonly string[],
  exists: (absolutePath: string) => boolean,
  ignore: readonly string[],          // the log path: absent on a healthy install
): readonly string[]
```
- Plist keys: `Label`; `ProgramArguments` = `[shellPath, '-c', GUARD_SCRIPT, 'khipuchat-sync', nodePath, tsxPackageDir, supervisorScript, logPath, daemonScript]`; `WorkingDirectory` = `projectRoot` (1.3); `RunAtLoad true` (1.4); `KeepAlive false` (3.3); `ExitTimeOut 40` (4.2); `StandardOutPath` and `StandardErrorPath` = `logPath` (5.4); `EnvironmentVariables.PATH` = `buildPathEnv(nodePath)`, which is the Node binary's directory followed by `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`.
- Every string value is XML-escaped (`&`, `<`, `>`, `"`, `'`).
- `GUARD_SCRIPT` is a fixed POSIX `sh` text. It checks that `$1` (node), `$2` (tsx dir), `$3` (supervisor) and `$5` (daemon) exist. If one is missing it writes `<ISO time> [sync-agent] cannot start: <path> is missing. Fix it, then run: khipu setup-sync` to stderr and exits 0. Otherwise it runs `exec "$1" --import tsx "$3" "$4" "$5"`. Paths are passed as positional arguments, never interpolated into the script text.
- `readProgramArguments` returns the unescaped `<string>` items of the `ProgramArguments` array, or an empty list when the plist cannot be read.
- `findMissingTargets` returns the absolute-path arguments that do not exist, skipping those in `ignore` (the installer passes the Sync log path, so a deleted log is not reported as a broken agent). For the old plist this reports `src/sync.ts`; for a new plist it reports a removed Node binary or a moved project. It works for both formats because each path is its own argument.

#### Preflight (`src/sync-agent/preflight.ts`)

| Field | Detail |
|-------|--------|
| Intent | List every reason the install cannot work, before anything changes |
| Requirements | 2.1, 2.2, 2.3, 2.4, 5.6 |

**Contracts**: Service [x]

```typescript
export type FileRole = 'daemon-script' | 'node' | 'tsx' | 'supervisor' | 'shell'

export interface PreflightFacts {
  readonly platform: NodeJS.Platform
  readonly nodeVersion: string               // process.versions.node
  readonly exists: (absolutePath: string) => boolean
  readonly logSizeBytes: number | null       // null when no log exists
  readonly freeBytesInLogDir: number | null  // from fs.statfsSync; null when unknown
}

export type PreflightProblem =
  | { readonly kind: 'unsupported-os'; readonly platform: NodeJS.Platform }
  | { readonly kind: 'wrong-node'; readonly found: string; readonly required: '24' }
  | { readonly kind: 'missing-file'; readonly role: FileRole; readonly path: string }
  | { readonly kind: 'insufficient-space'; readonly neededBytes: number; readonly freeBytes: number }

export function checkPreflight(
  paths: SyncAgentPaths,
  facts: PreflightFacts,
  limits: Pick<SyncAgentLimits, 'logTotalLimitBytes'>,
): readonly PreflightProblem[]

export function describeProblem(problem: PreflightProblem): string
```
- `unsupported-os` is checked first; when present, the other checks are skipped and the message reads "Background sync setup is macOS only (found: <platform>)" (2.4).
- `wrong-node` message names the found and the required version (2.3).
- `missing-file` message names the role and the absolute path (2.1, 2.2).
- `insufficient-space` applies only when the log exceeds `logTotalLimitBytes` and the free space is below the log size; it turns the most likely archive failure into a refusal (5.6).
- Postcondition: an empty list means the installer may start changing state.

### sync-agent / io

#### Log files (`src/sync-agent/log-files.ts`)

| Field | Detail |
|-------|--------|
| Intent | Keep the Sync log bounded and preserve an oversized one |
| Requirements | 5.1, 5.2, 5.3, 5.5, 5.6 |

**Contracts**: Service [x]

```typescript
export type RotationResult =
  | { readonly kind: 'unchanged'; readonly sizeBytes: number }
  | { readonly kind: 'rotated'; readonly keptBytes: number; readonly droppedBytes: number }
  | { readonly kind: 'failed'; readonly error: string }

export function rotateIfNeeded(
  paths: Pick<SyncAgentPaths, 'logPath' | 'rotatedLogPath'>,
  activeLimitBytes: number,
): RotationResult

export type ArchiveResult =
  | { readonly kind: 'not-needed'; readonly sizeBytes: number | null }
  | { readonly kind: 'archived'; readonly archivePath: string; readonly originalBytes: number }
  | { readonly kind: 'failed'; readonly error: string }

export function archiveOversizedLog(
  logPath: string,
  totalLimitBytes: number,
  now: Date,
): Promise<ArchiveResult>
```
- Rotation: when the active log exceeds `activeLimitBytes`, copy its last `activeLimitBytes` bytes, starting after the first newline in that range, to `rotatedLogPath` (replacing it), then truncate the active log to 0 bytes in place. The file keeps its path and launchd's append-mode descriptor keeps working (5.2, 5.3). Lines written between the copy and the truncate are lost; the window is one copy of at most 10 MB.
- Bound: after a rotation the rotated copy is at most 10 MB and the active log restarts at 0, so the total stays at or below 20 MB except for growth within one 60 s check interval (5.1).
- Archive: when the log exceeds `totalLimitBytes`, stream it through gzip to `<logPath>.<YYYYMMDD-HHMMSS>.gz`, then stream the archive back through gunzip and compare the byte count with the original size. Only when they match is the log truncated to 0 bytes (5.5). On any error the partial archive is removed, the log is not touched, and `failed` is returned (5.6).
- Neither function throws; errors are returned.

#### Launchctl client (`src/sync-agent/launchctl.ts`)

| Field | Detail |
|-------|--------|
| Intent | All `launchctl` and `ps` calls behind one injectable runner |
| Requirements | 1.5, 2.6, 2.7, 6.1 |

**Contracts**: Service [x]

```typescript
export interface CommandResult {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

export type CommandRunner = (file: string, args: readonly string[]) => CommandResult

export interface JobInfo {
  readonly pid: number | null
}

export interface LaunchctlClient {
  getJob(): JobInfo | null                       // launchctl print gui/<uid>/<label>; null when not found
  bootout(): CommandResult                       // launchctl bootout gui/<uid>/<label>
  waitUntilGone(timeoutMs: number, sleep: (ms: number) => Promise<void>): Promise<boolean>
  enable(): CommandResult                        // launchctl enable gui/<uid>/<label>
  bootstrap(plistPath: string): CommandResult    // launchctl bootstrap gui/<uid> <plistPath>
  findDaemonPid(supervisorPid: number, daemonScript: string): number | null // ps -A -o pid=,ppid=,command=
}

export function createLaunchctlClient(input: {
  readonly uid: number
  readonly label: string
  readonly run: CommandRunner
}): LaunchctlClient

export function parsePrintPid(printOutput: string): number | null
export function findDaemonChild(psOutput: string, supervisorPid: number, daemonScript: string): number | null
```
- `waitUntilGone` polls `getJob()` every 500 ms and returns false when the job is still present at the timeout (1.5).
- `findDaemonChild` returns the pid of a process whose parent is `supervisorPid` and whose command line contains `daemonScript` (2.6).
- The real runner uses `spawnSync` with an argument array (no shell). Tests inject a fake runner.

### sync-agent / runtime

#### Supervisor (`src/sync-agent/supervisor.ts`)

| Field | Detail |
|-------|--------|
| Intent | The agent's long-running process: run the daemon under the restart policy |
| Requirements | 1.1, 1.2, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 4.1, 4.3, 5.1, 5.4 |

**Dependencies**
- Inbound: launchd through the `sh` guard (P0)
- Outbound: Restart policy, Log files (P0); `src/watch.ts` as a child process (P0)
- External: `tsx` loader (P0)

**Contracts**: Service [x] / State [x]

```typescript
export interface DaemonCommand {
  readonly file: string               // process.execPath
  readonly args: readonly string[]    // ['--import', 'tsx', daemonScript]
}

export interface SupervisorOptions {
  readonly command: DaemonCommand
  readonly logPaths: Pick<SyncAgentPaths, 'logPath' | 'rotatedLogPath'>
  readonly limits: SyncAgentLimits
  readonly log: (line: string) => void          // writes '<ISO time> [sync-agent] <line>' to stderr
  readonly signals: NodeJS.EventEmitter         // process in production
}

export type SupervisorExit =
  | { readonly kind: 'stopped' }
  | { readonly kind: 'gave-up'; readonly failures: number }

export function daemonCommand(nodePath: string, daemonScript: string): DaemonCommand
export function runSupervisor(options: SupervisorOptions): Promise<SupervisorExit>
export const GIVE_UP_MESSAGE: string
```
- Entry: `node --import tsx src/sync-agent/supervisor.ts <logPath> <daemonScript>`. The entry builds the options from argv and `process`, runs, and exits 0 for both `stopped` and `gave-up`.
- Spawn: `spawn(command.file, command.args, { stdio: 'inherit' })` with the working directory inherited from launchd (project root). Daemon stdout and stderr go to the same log descriptor (5.4).
- State: `consecutiveStartupFailures`, `child` (handle or null), `startedAt`, `stopRequested`, a 60 s uptime timer and a 60 s log timer.
- Signals: on the first SIGTERM, SIGINT or SIGHUP, set `stopRequested`, cancel any pending restart, send SIGTERM to the child once, and resolve `stopped` after the child exits; with no child, resolve at once (3.6, 4.1). Later signals are ignored by the supervisor.
- Give-up: log `GIVE_UP_MESSAGE`, which reads "gave up after 5 consecutive startup failures (each run ended within 60 s). Fix the error shown above, then run: khipu setup-sync" (3.4).
- Log size checks: calls `rotateIfNeeded` once at start (before the first spawn), every `logCheckIntervalMs`, and once more before resolving `stopped` or `gave-up`. A run of 5 instant failures ends in about 40 s, before the first timer tick, so the timer alone would never check. A `failed` result is logged and retried at the next check.
- Lifecycle lines: `started daemon pid <n>`, `daemon exited code <c> signal <s> after <seconds> s`, `restarting in 10 s`, `stop requested`, `stopped`.
- Invariant: at most one child exists at any time; the supervisor never exits while its child is alive except when launchd kills it.

### CLI / orchestration

#### Installer (`src/setup-sync.ts`)

| Field | Detail |
|-------|--------|
| Intent | Install or repair the agent, verify it, and report |
| Requirements | 1.5, 1.6, 2.5, 2.6, 2.7, 5.5, 5.6, 6.1, 6.2 |

**Contracts**: Service [x]

```typescript
export type InstallStage = 'stop-old-agent' | 'archive-log' | 'write-plist' | 'register' | 'post-check'

export interface InstallReport {
  readonly nodePath: string
  readonly nodeVersion: string
  readonly daemonScript: string
  readonly logPath: string
  readonly plistPath: string
  readonly daemonPid: number
  readonly replacedBrokenAgent: boolean
  readonly brokenTargets: readonly string[]
  readonly archivedLogPath: string | null
}

export type InstallOutcome =
  | { readonly kind: 'installed'; readonly report: InstallReport }
  | { readonly kind: 'refused'; readonly problems: readonly PreflightProblem[] }
  | { readonly kind: 'failed'; readonly stage: InstallStage; readonly message: string; readonly logPath: string; readonly logTail: readonly string[] }

export interface InstallDeps {
  readonly paths: SyncAgentPaths
  readonly limits: SyncAgentLimits
  readonly facts: () => PreflightFacts
  readonly launchctl: LaunchctlClient
  readonly readFile: (path: string) => string | null
  readonly logSize: () => number                    // 0 when there is no log
  readonly readLogFrom: (offset: number) => string  // reads from 0 when the log is now shorter than offset
  readonly writeFileAtomic: (path: string, content: string, mode: number) => void
  readonly ensureDir: (path: string) => void
  readonly archiveLog: (logPath: string, totalLimitBytes: number, now: Date) => Promise<ArchiveResult>
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => Date
}

export function installSyncAgent(deps: InstallDeps): Promise<InstallOutcome>
export function formatOutcome(outcome: InstallOutcome, paths: SyncAgentPaths): { readonly lines: readonly string[]; readonly exitCode: 0 | 1 }
```
Steps, in order:
1. `checkPreflight`; any problem returns `refused` with no side effect (2.1 to 2.5).
2. Read the existing plist; `findMissingTargets(readProgramArguments(...))` sets `brokenTargets` (6.2).
3. If `getJob()` finds the job, `bootout()` and `waitUntilGone(45 s)`; still present returns `failed` at `stop-old-agent` (1.5, 6.1).
4. `archiveLog`; `failed` returns `failed` at `archive-log` with the log unchanged and the previous agent left stopped; its plist is still on disk, so it starts again at the next login (5.5, 5.6).
5. `ensureDir` for `~/Library/LaunchAgents` and `~/Library/Logs`; `writeFileAtomic(plistPath, plist, 0o644)` writes a temporary file beside the target and renames it (launchd rejects group- or world-writable plists).
6. Record `logSize()`, then `enable()` (clears a disabled override) and `bootstrap(plistPath)`; a non-zero status returns `failed` at `register` with launchctl's stderr (2.7).
7. Poll `readLogFrom(recorded size)` every 500 ms for up to `readyTimeoutMs` until it holds `polling every ` or `Watch daemon started with no active adapters.`. A `[sync-agent] daemon exited` or `cannot start` line, or the timeout, returns `failed` at `post-check`. Once ready, read the daemon pid (`getJob()` pid, then `findDaemonPid`), `sleep(5 s)` and read it again; no daemon or a different pid returns `failed` at `post-check`. Every `post-check` failure carries the log path and its last 20 lines (2.6, 2.7). Process existence alone is not enough: the daemon rebuilds its full-text index synchronously before it loads accounts, which takes several seconds on a large archive.
8. Return `installed` (1.6).

`formatOutcome` prints, on success: the Node path and version, the daemon script, the plist path, the Sync log path with `tail -f`, the archive path when one was made, and "Found a broken sync agent (missing: <paths>); it was replaced." when `brokenTargets` is not empty. On refusal it prints each problem and "Nothing was changed." All non-success outcomes exit 1.

### platforms

#### Adapter exit fix (`src/platforms/zalo/sync.ts`, `src/platforms/whatsapp/sync.ts`)
- In the catch blocks of Zalo `runCapture` and WhatsApp `runBackfill` and `syncIncremental`, keep the existing stderr lines and replace `process.exit(1)` with `throw err`. The `finally` blocks still close the clients.
- Inside the daemon, `pollCycle` catches the error and logs `[<platform>/<account>] error: <message>`; the daemon keeps running (adjacent expectation, 7.2).
- In one-shot runs (`khipu sync zalo`, `khipu sync whatsapp`), `runSyncEntrypoint` records the failure and throws, and each `main().catch` prints it and exits 1, so exit codes are unchanged.

### docs and ops

#### README section (`README.md`)
Replaces section "4. Install the sync daemon (macOS)" with:
- What `khipu setup-sync` installs, that it must be run with Node 24 from the project, and the report it prints.
- Restart limit: daemon restarted after crashes; after 5 runs that each end within 60 s it stops until `khipu setup-sync` or the next login, with the give-up line in the log (6.4).
- Log limit: about 20 MB across `khipuchat-sync.log` and `khipuchat-sync.log.1`; an older oversized log is kept as `.gz` beside it (6.4).
- Status check: `launchctl print gui/$(id -u)/com.khipuchat.sync`, `tail -f ~/Library/Logs/khipuchat-sync.log` (6.4).
- Broken agent: symptoms (`ERR_MODULE_NOT_FOUND` for `src/sync.ts` repeated in the log, a very large log, `launchctl list` showing exit status 1 with no pid); fix: run `khipu setup-sync` (6.3).
- Reinstall after a Node upgrade or after moving the project directory (6.3).
- Without `khipu.config.json`, iMessage, WhatsApp and Zalo are always started. Under the agent, a WhatsApp account with no valid session starts a browser that waits for a QR scan, and a Zalo account with no saved session can open a QR image on screen on each poll cycle (read from code, not reproduced). Log in once with `khipu sync whatsapp` or `khipu sync zalo` before installing, or list only the wanted accounts in `khipu.config.json`.
- iMessage under the agent needs Full Disk Access for the Node binary named in the report; variables set only in a shell profile do not reach the agent, so credentials belong in `.env` or `khipu.config.json`.

#### Verification runbook (Requirement 7)
Run on the maintainer's Mac after the code is merged; results go to `.kiro/specs/setup-sync-stale-path/verification.md`.
1. Before: record the newest message time per platform (`khipu list messages --platform <p> --limit 1`, or a read-only SQL `MAX(timestamp)` grouped by platform) and the current log size.
2. From the main checkout (the one holding `.env` and `khipuchat.db`, not a git worktree, because the agent is bound to that directory), check that no platform will prompt for a QR login unattended, then run `khipu setup-sync` with Node 24; save its output, including the archive path for the 275 MB log (7.1).
3. Record a reinstall marker time, the supervisor pid (`launchctl print`) and the daemon pid (`ps`).
4. After at least 10 minutes: the same two pids and no `started daemon` line after the first (7.2).
5. Repeat step 1; at least one platform with recent activity and working credentials shows a newer message (7.3).
6. List every `[<platform>/<account>] error:` line after the marker, with platform and message (7.4).
7. Log size plus rotated copy at or below 20 MB, and no `ERR_MODULE_NOT_FOUND` or `sync.ts` line after the marker (7.5).

## Data Models

No database change. The feature owns three file artifacts:

| Artifact | Path | Owner | Invariant |
|----------|------|-------|-----------|
| Agent plist | `~/Library/LaunchAgents/com.khipuchat.sync.plist` | Installer | Mode 0644, written atomically, all strings XML-escaped |
| Sync log | `~/Library/Logs/khipuchat-sync.log` and `.log.1` | Supervisor (rotation), Installer (archive) | Total at or below 20 MB after each check |
| Log archive | `~/Library/Logs/khipuchat-sync.log.<YYYYMMDD-HHMMSS>.gz` | Installer | Created only after a byte-count check; never deleted by khipuchat |

Supervisor state is in memory only. Its failure count is lost when the supervisor exits, which is intended: the next login or install starts with a count of 0 (3.3).

## Error Handling

### Error Strategy
- Installer: preconditions are reported together and fail before any change; later stages stop at the first failure, name the stage and leave already-safe state (the old plist file is overwritten only at step 5).
- Supervisor: never throws out of its loop; a spawn error is a startup failure; a rotation error is logged and retried.
- Guard: a missing runtime file is written to the Sync log and the job ends with status 0, so it is not restarted.

### Error Categories and Responses
| Condition | Response | Requirement |
|-----------|----------|-------------|
| Not macOS, Node not 24, missing file, not enough space for archive | Refusal listing each problem, "Nothing was changed.", exit 1 | 2.1 to 2.5 |
| Old job still loaded after 45 s | Failure at stop-old-agent, exit 1 | 1.5 |
| Archive or verify fails | Partial archive removed, log untouched, failure at archive-log, exit 1 | 5.6 |
| `bootstrap` non-zero | Failure at register with launchctl stderr and log path, exit 1 | 2.7 |
| No readiness line within 60 s, daemon exit before it, or daemon pid lost or changed 5 s after it | Failure at post-check, log path and last 20 lines, exit 1 | 2.6, 2.7 |
| Daemon run under 60 s, 5 times in a row | Give-up line in the log, supervisor exits 0, no restart | 3.3, 3.4 |
| Platform error during a cycle | Logged by `pollCycle`, daemon continues | adjacent expectation |

### Monitoring
The Sync log is the only output. Lines written by the supervisor or the guard start with an ISO timestamp and `[sync-agent]`. `launchctl print gui/<uid>/com.khipuchat.sync` shows whether the job runs and its last exit status.

## Testing Strategy

### Unit Tests
- `restart-policy`: 4 short runs then a long run resets the count and restarts (3.1, 3.5); 5 short runs give up and the fifth returns `give-up` (3.3); every restart has `delayMs` 10 000 (3.2); `stopRequested` returns `stop` without counting (3.6); `spawn-failed` counts as a startup failure.
- `plist`: output for paths containing `&`, spaces and quotes is escaped and passes `plutil -lint` on macOS (skipped elsewhere); keys `RunAtLoad true`, `KeepAlive false`, `ExitTimeOut 40`, both log paths, `WorkingDirectory` equal to the project root, `PATH` starting with the Node directory (1.1 to 1.4, 4.2, 5.4); `readProgramArguments` on the old plist text from this Mac returns the `src/sync.ts` path and `findMissingTargets` reports it (6.2).
- `GUARD_SCRIPT`, run with `/bin/sh`: a missing node path prints the `cannot start` line naming it and exits 0; with existing paths and a stub "node" script it execs the stub with `--import tsx <supervisor> <log> <daemon>`.
- `preflight`: each problem kind with its message text naming the path or versions; non-macOS short-circuits; space check only when the log exceeds 20 MB (2.1 to 2.4).
- `launchctl`: `parsePrintPid` on recorded `launchctl print` output with and without a pid; `findDaemonChild` picks the child of the supervisor whose command contains `watch.ts` and ignores a `khipu sync all` started elsewhere; `waitUntilGone` returns false at the timeout.
- `settings`: the limit invariants (`2 * active <= total`, exit timeout at least 35 s).

### Integration Tests
- `log-files` in a temp directory: a 12 MB log rotates to a `.1` of at most 10 MB that starts at a line boundary and ends with the newest line, the active file is 0 bytes and the same inode, and an append after rotation lands in the active file (5.1 to 5.3); a 25 MB log is archived, gunzip of the archive equals the original, the log is empty (5.5); an unwritable directory returns `failed` and the log is byte-identical (5.6).
- `supervisor` with real child processes and limits scaled to milliseconds: `exit-nonzero` fixture gives up after 5 spawns and logs the give-up line (3.3, 3.4); `run-forever` past the uptime threshold then killed externally is restarted and the count is reset (3.1, 3.5); SIGTERM emitted on the injected signals object reaches `exit-on-sigterm` once and the supervisor resolves `stopped` without a restart (3.6, 4.1); `slow-drain` receives one SIGTERM, a second supervisor signal is not forwarded, and the supervisor waits for its exit (4.3); stop during backoff resolves at once with no spawn; an oversized log is rotated at start and again before a give-up even when the timer never fires (5.1).
- `setup-sync` with a temp home, fake `LaunchctlClient` and injected facts: a refusal leaves an existing plist and log byte-identical and makes no launchctl call (2.5); the broken old plist is reported as replaced and bootout happens before bootstrap (6.1, 6.2); a job that never goes away fails at `stop-old-agent` with no bootstrap (1.5); a post-check with no daemon child returns `failed` with the log path (2.7); a daemon that exits before its readiness line, or whose pid changes after it, returns `failed` (2.6); a readiness line from an earlier run (before the recorded offset) is ignored; success output names Node path and version, daemon script and log path (1.6).
- Adapters: Zalo and WhatsApp client failures reject with the original error, write the platform-naming stderr text and never call `process.exit` (`tests/zalo.test.ts`, `tests/whatsapp.test.ts`); `pollCycle` with such an adapter logs the error and resolves.
- Router: `khipu setup-sync --help` returns usage with exit 0 (`tests/khipu.test.ts`).

### End-to-End (manual, maintainer's Mac)
- The Requirement 7 runbook above, including install over the broken agent, the 275 MB log archive, 10 minutes of a stable daemon, newer messages and the log checks (7.1 to 7.5).

## Security Considerations
- The plist is written with mode 0644 in the user's own `LaunchAgents`; launchd refuses group- or world-writable plists.
- Paths reach the shell only as positional arguments to a fixed guard script, never as script text, so a project path with shell metacharacters cannot run commands. Plist strings are XML-escaped.
- `launchctl` and `ps` are called with argument arrays, not a shell.
- No credentials are written to the plist; the daemon reads `.env` and `khipu.config.json` from the project directory as `khipu sync all` does.
- Full Disk Access for the Node binary is a manual user decision; the installer never changes privacy settings.

## Migration Strategy
- Machines with the broken agent: running `khipu setup-sync` once boots out the old job, archives the oversized log, writes the new plist and reports the repair (6.1, 6.2). No other command migrates automatically.
- A legacy `launchctl load`ed job lives in the same `gui/<uid>` domain, so `bootout` removes it.
- Rollback: `launchctl bootout gui/$(id -u)/com.khipuchat.sync` and deleting the plist stops background sync; the archive and logs stay in `~/Library/Logs`.

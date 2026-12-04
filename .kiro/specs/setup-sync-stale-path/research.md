# Gap Analysis: setup-sync-stale-path

Date: 2026-12-04. Requirements were generated but not yet approved when this was written.

## Summary
- The path bug is one line, but most requirements describe behaviour with no existing code: preconditions, post-install check, bounded restarts, stop grace period, log cap and archive, broken-agent detection, tests.
- launchd has no "give up after N failures" setting and no per-user log cap here, so Requirements 3 and 5 need a supervising process.
- **The daemon can be killed by one platform's error.** Zalo and WhatsApp adapter methods call `process.exit(1)`. This contradicts the "adjacent expectation" in requirements.md and threatens Requirements 3 and 7.2.
- Launching through the `tsx` CLI can force-kill the daemon during a stop. `node --import tsx` avoids the wrapper process.
- Effort M, risk Medium.

## 1. Current state

### Assets
| Asset | Notes |
|---|---|
| `src/setup-sync.ts` (82 lines) | Points at the missing `src/sync.ts`. `buildPlist()` is not exported and does not XML-escape paths. Uses legacy `launchctl load/unload`, which can exit 0 on failure. No checks. |
| `src/watch.ts` | The daemon. Handles SIGTERM and SIGINT with a 30 s drain. Opens `./khipuchat.db` relative to the working directory. No guard against overlapping poll cycles. |
| `src/khipu.ts` | Routes `setup-sync` and `sync all`. No `SUBCOMMAND_USAGE` entry for `setup-sync`, so `khipu setup-sync --help` reports "Unknown command". |
| `src/setup-claude.ts` | Convention for installers: `process.execPath`, `__dirname`-based paths, start-then-check smoke test. |
| `tests/watch.test.ts`, `tests/khipu.test.ts`, `tests/fixtures/exit-on-sigterm.ts` | Vitest patterns: mocked modules, pure resolver tests, signal fixtures. No test for `setup-sync`. |
| `README.md` (lines 85 to 106) | Existing daemon section to extend. |

Conventions: pure exported helpers plus an `if (require.main === module)` entry, run through `tsx` without a build step, tests in `tests/`.

### Observed on this Mac
- Installed plist: `node v24.15.0` (nvm path), `node_modules/.bin/tsx`, `src/sync.ts`; `KeepAlive` true; effective exit timeout 5 s; 106,039 runs; last exit code 1.
- Log: 275 MB. 79 GB free, so archiving it is not space-constrained.
- No `khipu.config.json`, so accounts come from `.env` (legacy path). `.env` names Telegram, Slack and the Signal CLI backend; iMessage, WhatsApp and Zalo are always considered configured. A Zalo session file and a WhatsApp session directory exist; their validity was not checked.
- Job environment has `PATH=/usr/bin:/bin:/usr/sbin:/sbin`.
- launchd opens `StandardOutPath` in append mode (checked with `lsof +fg` on `com.khipuchat.signal-cli-daemon`: flags `R,W,AP`). Truncating a log in place is therefore safe for a launchd-held descriptor.
- `node --import tsx <file>.ts` works from the project root.

## 2. Requirement-to-asset map

| Req | Existing | Gap | Tag |
|---|---|---|---|
| 1.1 run the daemon | plist writer | Target `src/watch.ts` | Missing (trivial) |
| 1.2 Node 24 | `process.execPath` | None beyond the 2.3 check | Covered |
| 1.3 same DB, `.env`, accounts | `WorkingDirectory` = project root | Covered: DB, `.env`, `khipu.config.json`, session files and `media/` all resolve from the working directory. Variables exported only in a shell profile will not reach the agent | Constraint |
| 1.4 start at login | `RunAtLoad` | None | Covered |
| 1.5 exactly one agent and daemon | unload then load | Must wait until the old job is really gone; removal can outlast the command during a 35 s drain | Missing |
| 1.6 report | partial output | Name the daemon script and log | Missing (small) |
| 2.1 to 2.5 refusals | only checks `LaunchAgents` exists | OS, Node major, script and program checks, all before any change | Missing |
| 2.6, 2.7 post-install check | none | Check the daemon process itself. With a supervisor, "job is running" does not prove the daemon is | Missing |
| 3.1 to 3.6 bounded restarts | `KeepAlive` true, throttle 10 | Failure counter, 60 s threshold, give-up message, requested-stop detection | Missing |
| 4.1, 4.2 stop | default timeout (5 s here) | `ExitTimeOut` above 35; a supervisor must forward SIGTERM and wait | Missing |
| 4.3 keep shutdown behaviour | `watch.ts` listeners | Do not change | Constraint |
| 5.1 to 5.4 log cap | both streams to one file | Periodic size check and rotation | Missing |
| 5.5, 5.6 archive old log | none | Streamed gzip, verify, then truncate; failure path | Missing |
| 6.1, 6.2 repair | unload and overwrite | Read the old plist, detect a missing target, report it | Missing (small) |
| 6.3, 6.4 docs | short README section | Broken-agent symptoms, limits, status check, Node upgrade or project move | Missing |
| 7.1 to 7.5 verify | none | Manual run; see risks below | Unknown |

## 3. Findings that affect the requirements

### 3.1 Adapters that exit the whole daemon
`pollCycle` catches thrown errors, but `process.exit(1)` bypasses it.
- `src/platforms/zalo/sync.ts:161`: any capture error, including a rejected session or an expired QR login.
- `src/platforms/whatsapp/sync.ts:145` and `:163`: any client or sync error.
- Slack, Discord, email, Signal (Beeper backend) and Facebook adapters also exit, but only on a missing credential.

Under the agent, a Zalo or WhatsApp failure in the first cycle is a "startup failure"; five of them stop all platforms. Later failures restart the daemon and break the 10 minute observation (7.2). The same defect affects `khipu sync all` in a terminal today. Fix: make adapter methods throw; each platform's `main()` already turns a rejection into exit 1. The one-shot CLI output and exit codes should be checked by tests.

### 3.2 Stop signals through the tsx CLI
`node_modules/.bin/tsx` (4.22.3) runs the script in a child process. Its signal relay waits about 30 ms for the child to acknowledge, retries once, then sends SIGKILL (read in `dist/cli.mjs`, not reproduced). A daemon busy in synchronous work (SQLite on a 1.2 GB database, embeddings) could be killed mid-drain, against Requirement 4. `node --import tsx src/watch.ts` is a single process. `initDb` also runs a synchronous full-text index rebuild at start, before the signal handlers are attached.

### 3.3 Full Disk Access for iMessage
The agent does not inherit the terminal's privacy permissions. The `node` binary (or whatever program launchd starts) likely needs Full Disk Access to read `~/Library/Messages/chat.db`. Without it `openChatDb` throws, so the daemon survives and 7.4 reports it. Granting access is a manual user step, and the current error text tells the user to grant it to Terminal, which is wrong for the agent. A shell wrapper as the job's program may change which binary needs the grant.

### 3.4 Interactive logins under a background agent
No terminal is attached. WhatsApp with an invalid session prints a QR code and waits forever (it fills the log and does not exit). Zalo with no saved session opens a QR image every cycle. Credential repair is out of scope; the verification report should name these.

### 3.5 Overlapping cycles
`setInterval` starts a new cycle even if the previous one is still running. `watch.ts` never records the last sync time (decision D1, out of scope), so each cycle may backfill or re-read a long window and exceed 5 minutes. Possible effects (inferred, not reproduced): concurrent WhatsApp browser sessions failing on the shared profile, which with 3.1 exits the daemon; and high log volume.

## 4. Implementation options

### Option A: extend existing files only
Fix the path in `setup-sync.ts`; put the failure counter (state file) and log trimming in `watch.ts`; plist uses `KeepAlive: { SuccessfulExit: false }`.
- Good: fewest files, one process.
- Bad: cannot count failures where `watch.ts` never loads (missing module, missing Node, moved project), which is the very bug being fixed, so 3.3 is not met. Mixes service management into the daemon.

### Option B: new supervisor in Node
A new script is the agent's program. It starts `node --import tsx src/watch.ts`, counts failures in memory, forwards SIGTERM, trims the log, and exits 0 on give-up.
- Good: testable with Vitest and fixtures, `node` stays the program launchd starts, `watch.ts` untouched.
- Bad: two processes. If the supervisor itself cannot launch (Node version removed, project moved), launchd retries without limit unless the supervisor has no project dependency and the plist handles the rest.

### Option C: shell supervisor with a Node installer
The installer writes a small `/bin/sh` loop (inline in the plist or installed outside the project) that does the counting, forwarding and size checks.
- Good: survives a removed Node or a moved project, so 3.2 to 3.4 hold in every failure case.
- Bad: signal handling and rotation in shell are harder to test; may affect Full Disk Access attribution.

A mix of B and C is possible: a minimal shell guard for "cannot be launched" around a Node supervisor that does the rest.

In every option: `setup-sync.ts` gains exported pure functions (plist builder, precondition check, broken-agent detection) with injected paths and `launchctl` runner, so tests never touch the real `~/Library`. The shared `src/launchd-plist.ts` helper stays out of scope (D9).

## 5. Effort and risk
- Effort: **M** (3 to 7 days). Small amount of code, but process supervision, signal and rotation tests, and a manual verification.
- Risk: **Medium**. Known technology; the uncertainty is in how the daemon and its platforms behave unattended (3.1, 3.3, 3.5).

## 6. For the design phase

### Suggested direction
Option B, or B with a minimal shell guard if the design wants the restart limit to cover a removed Node binary. Run the daemon with `node --import tsx`. Include the `process.exit` fix for the Zalo and WhatsApp adapters (and the other adapters if cheap).

### Decisions to make
- Where the supervisor lives and what the plist's program is.
- Rotation scheme within 20 MB (copy then truncate works with append mode) and the check interval (at most 10 minutes; shorter limits overshoot).
- Install order for 5.5 and 5.6: checks, stop old agent, archive log, write plist, start. Define whether the old agent is restarted if archiving fails.
- How the installer identifies the running daemon for 2.6.
- `bootstrap`/`bootout` instead of `load`/`unload`, and how to wait for removal.

### Research needed
- Which binary needs Full Disk Access under each option.
- Whether `launchctl bootout` returns before the job has exited, and the error from an immediate `bootstrap`.
- Whether a `disabled` override for the label can block loading.
- Whether Puppeteer and the embedding model load correctly in the agent's minimal environment.
- Whether the WhatsApp session is still valid, and how long a first cycle takes.

---

# Design Phase: Research & Design Decisions

## Summary
- **Feature**: `setup-sync-stale-path`
- **Discovery Scope**: Extension (light discovery over the gap analysis above)
- **Key Findings**:
  - launchd cannot limit restarts or cap logs, so the agent's program is a Node supervisor; with `KeepAlive false` launchd never restarts anything itself, which bounds every failure mode, including a supervisor that cannot start.
  - Adapter `process.exit(1)` calls in Zalo and WhatsApp end the whole daemon; turning them into thrown errors keeps one-shot exit codes (via `runSyncEntrypoint` and `main().catch`) and lets `pollCycle` contain them.
  - `launchctl` plists must not be group- or world-writable (local `man launchctl`); `ExitTimeOut` is the SIGTERM-to-SIGKILL delay and the default is system-defined (local `man launchd.plist`); launchd kills the job's process group when the job dies.

## Research Log

### launchd semantics (local man pages, macOS on this Mac)
- **Sources Consulted**: `man launchd.plist` (KeepAlive, ExitTimeOut, ThrottleInterval, AbandonProcessGroup), `man launchctl` (bootstrap, bootout, enable, load).
- **Findings**: `KeepAlive` defaults to false (start on demand or at load only). `ExitTimeOut` value 0 means infinity and must not be used. `enable` clears a persistent disabled state that otherwise blocks loading. `load` is legacy; `bootstrap`/`bootout` are recommended. Per-user plists must be owned by the user and not group/world writable.
- **Implications**: plist uses `KeepAlive false`, `RunAtLoad true`, `ExitTimeOut 40`; installer calls `enable` then `bootstrap`, writes the plist with mode 0644, and polls `launchctl print` after `bootout` instead of relying on when `bootout` returns.

### Sync runner error flow
- **Sources Consulted**: `src/sync-runner.ts` (`runSyncEntrypoint`, `runAllAccountsSync`), `src/watch.ts` (`pollCycle`), `tests/zalo.test.ts`.
- **Findings**: per-account failures are collected and rethrown as one error; each platform `main()` turns it into exit 1. `tests/zalo.test.ts` currently asserts `process.exit(1)` on a client failure.
- **Implications**: the adapter fix is a local change in two files plus test updates; no change to the runner.

### Running TypeScript without the tsx CLI wrapper
- **Sources Consulted**: gap analysis 3.2; `package.json` (`"type": "commonjs"`), `tsconfig.json` (`module: commonjs`).
- **Findings**: Node 24 native type stripping would treat `.ts` files as CommonJS under an explicit `"type": "commonjs"`, so `import` syntax fails; `node --import tsx` works from the project root.
- **Implications**: supervisor and daemon both run with `node --import tsx`; the `sh` guard checks `node_modules/tsx` exists so a missing loader is reported in the Sync log.

### Skills consulted
- `kiro-spec-design` rules: design-principles, design-discovery-light, design-synthesis, design-review-gate. No domain skill (web, UI, Cloudflare) applies to a launchd and Node process change.

## Architecture Pattern Evaluation

| Option | Description | Strengths | Risks / Limitations | Notes |
|--------|-------------|-----------|---------------------|-------|
| A: logic inside watch.ts | Daemon counts its own failures | One process | Cannot count failures when watch.ts never loads (the original bug) | Rejected |
| B: Node supervisor, launchd KeepAlive | Supervisor restarts daemon, launchd restarts supervisor | Testable | A supervisor that cannot start loops forever | Rejected as is |
| B': Node supervisor, launchd KeepAlive false, sh guard | launchd starts once per load/login; guard reports missing runtime files | Every failure bounded; testable; watch.ts untouched | Supervisor crash is final until login or reinstall | **Selected** |
| C: shell supervisor | sh loop counts and rotates | Survives removed Node | Hard to test signal forwarding and rotation | Rejected |

## Design Decisions

### Decision: launchd starts once, supervisor owns restarts
- **Context**: 3.1 to 3.6, and the original crash loop.
- **Alternatives Considered**: options A, B, C above.
- **Selected Approach**: `KeepAlive false`, `RunAtLoad true`; `/bin/sh` guard execs `node --import tsx supervisor.ts`; pure `decide()` function drives restarts.
- **Rationale**: no configuration of launchd can loop; the policy is unit-testable without timers.
- **Trade-offs**: a supervisor bug that crashes it stops background sync until the next login; mitigated by tests and a small supervisor.
- **Follow-up**: confirm on the maintainer's Mac that the job shows the supervisor pid and the daemon as its child.

### Decision: log rotation by tail copy and truncate
- **Context**: 5.1 to 5.3; launchd holds the log open in append mode.
- **Alternatives Considered**: rename and reopen (launchd keeps writing to the renamed file); newsyslog (needs admin rights); daemon-side rotation (misses guard and supervisor output).
- **Selected Approach**: every 60 s, if the active log exceeds 10 MiB, copy its last 10 MiB from a line boundary to `.log.1`, then truncate the active log.
- **Rationale**: works with any append-mode writer; total stays at or below 20 MiB.
- **Trade-offs**: lines written during the copy can be lost; older content beyond 10 MiB is discarded (accepted in requirements).

### Decision: oversized log archive at install
- **Context**: 5.5, 5.6; 275 MB log on this Mac.
- **Selected Approach**: after the old agent is gone, gzip to a timestamped `.gz`, verify by decompressed byte count, then truncate. A free-space precondition turns the likely failure into a refusal before any change.
- **Trade-offs**: if archiving still fails, the old agent stays stopped (it restarts at next login) rather than being restarted into a possible crash loop.

### Decision: post-install check by process tree
- **Context**: 2.6; with a supervisor, "job loaded" does not prove the daemon runs.
- **Selected Approach**: after 5 s, `launchctl print` gives the supervisor pid and `ps` must show a child whose command contains `src/watch.ts`.
- **Trade-offs**: a daemon that fails after 5 s is not caught by the installer; the restart policy and the log cover it.

### Synthesis outcomes
- **Generalization**: install-time broken-agent detection and runtime guard both reduce to "every absolute path in ProgramArguments exists"; one `findMissingTargets` function serves 6.2 for old and new plists.
- **Build vs adopt**: launchd adopted for login start and stop timeout; newsyslog and third-party supervisors (pm2) rejected (admin rights, new dependency); gzip from `node:zlib`. Plist builder stays local until the D9 helper exists.
- **Simplification**: no persisted failure counter, no status file, no uninstall path, no change to `watch.ts`; missing-credential exits in other adapters left alone.

## Risks & Mitigations
- Full Disk Access attribution for iMessage under the agent is unverified: document granting it to the Node binary; report iMessage under 7.4 if it fails.
- WhatsApp with an invalid session prints QR codes indefinitely: rotation bounds the log; reported under 7.4; credential fix out of scope.
- Overlapping poll cycles in `watch.ts` may cause concurrent WhatsApp sessions: errors now stay in `pollCycle`; daemon stays up; follow-up belongs to message-events (D1) or a later spec.
- `bootout` timing: installer polls `launchctl print` for up to 45 s rather than trusting the command's return.

## References
- `man launchd.plist`, `man launchctl` (local macOS manual pages)
- `.kiro/specs/phase5-cross-spec-decisions.md` decisions D1 and D9

---

# Design Validation

Date: 2026-12-04. Decision: **GO**, with the fixes below applied to design.md.

## Findings
1. **Post-install check could pass during startup (2.6, 2.7).** `initDb` rebuilds the full-text index synchronously before accounts load. A read-only, temporary full-text build over 946,424 messages took 3.6 s on this Mac (an approximation of the real rebuild; tsx compile and imports come on top). A process check at 5 s could succeed before a later startup error. Fix: wait for the daemon's readiness line, then require the same pid 5 s later.
2. **Log cap checked only by a 60 s timer (5.1).** Five instant failures end the supervisor in about 40 s, so no check ever ran. Fix: also check at start and before exit.
3. **Unattended QR logins (6.3, 6.4, 7.4).** Without `khipu.config.json`, WhatsApp and Zalo are always started; `src/platforms/zalo/client.ts` runs `open` on the QR image. Read from code, not reproduced. Fix: document it and check it in the runbook; no code change.

## Smaller fixes
- Broken-agent detection ignores the log path argument, so a deleted log is not reported as a broken agent (6.2).
- Log limits are decimal (10 MB and 20 MB), so the total cannot exceed the 20 MB in 5.1.
- The runbook installs from the main checkout, not a git worktree.

## Checked, no issue
- `ps -A -o pid=,ppid=,command=` captured through a pipe does not truncate long command lines on this Mac.

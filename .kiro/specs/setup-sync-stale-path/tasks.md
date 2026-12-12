# Implementation Plan

All test runs use Node 24. Implementation tasks (1 to 4.1) must not touch the real launch agent, plist or Sync log: tests use temporary directories and fake service-manager calls. Only task 4.2 changes the maintainer's Mac.

- [x] 1. Foundation: shared sync agent settings
  - Provide one source for the agent label, all numeric limits and the resolved project, runtime, plist and log paths, as defined in the design
  - Observable: tests confirm the resolved paths for a given project root, home directory and Node binary, that twice the active log limit fits in the total limit, and that the stop timeout is at least 35 s
  - _Boundary: Settings_
  - _Requirements: 1.2, 1.3, 3.2, 3.3, 4.2, 5.1_

- [x] 2. Core: agent building blocks
- [x] 2.1 (P) Decide restart, give-up or stop from daemon lifecycle events
  - A run shorter than 60 s or a failed launch counts as a startup failure; the fifth consecutive one gives up
  - A run of 60 s or more resets the count; every restart waits 10 s; a requested stop never counts
  - Observable: unit tests for each of these transitions pass with no timers or I/O involved
  - _Boundary: Restart policy_
  - _Depends: 1_
  - _Requirements: 3.1, 3.2, 3.3, 3.5, 3.6_

- [x] 2.2 (P) Keep the Sync log bounded and preserve an oversized one
  - Rotate by keeping the newest whole lines in one rotated copy and truncating the active log in place
  - Archive a log above the total limit to a timestamped compressed file, truncating only after the archive is verified; on any error remove the partial archive, leave the log untouched and return the failure without throwing
  - Observable: temp-directory tests show same-file appends after rotation, newest line retained, total within limits, a byte-identical archive round trip, and an unchanged log when archiving fails
  - _Boundary: Log files_
  - _Depends: 1_
  - _Requirements: 5.1, 5.2, 5.3, 5.5, 5.6_

- [x] 2.3 (P) Build the agent definition and inspect an existing one
  - Start at load and login, never restarted by launchd, 40 s stop timeout, project root as working directory, both output streams to the Sync log, a PATH led by the Node directory, all values XML-escaped
  - The shell guard receives paths only as positional arguments, logs a "cannot start" line and exits 0 when a runtime file is missing, otherwise replaces itself with the supervisor
  - Read the program arguments of an old or new definition and list targets that no longer exist, ignoring the log path
  - Observable: tests pass for escaping and plist lint, the guard in both outcomes, and the old broken definition reporting the removed script
  - _Boundary: Plist_
  - _Depends: 1_
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 3.3, 4.2, 5.4, 6.2_

- [x] 2.4 (P) List every reason an install cannot work
  - Non-macOS is reported alone; otherwise wrong Node major version, each missing launch file or daemon script by role and path, and too little free space to archive an oversized log
  - Observable: unit tests show each problem's message naming the path or versions, and an empty list for a healthy machine
  - _Boundary: Preflight_
  - _Depends: 1_
  - _Requirements: 2.1, 2.2, 2.3, 2.4, 5.6_

- [x] 2.5 (P) Wrap the service manager and process listing calls
  - Look up the job, unload it, wait until it is gone with a timeout, enable and register it, and find the daemon as the supervisor's child; no shell involved, command runner injectable
  - Observable: tests with recorded output and a fake runner pass, including the wait timing out and an unrelated daemon process being ignored
  - _Boundary: Launchctl client_
  - _Depends: 1_
  - _Requirements: 1.5, 2.6, 2.7, 6.1_

- [x] 2.6 (P) Keep Zalo and WhatsApp errors inside the poll cycle
  - Replace the whole-process exits in the Zalo capture and WhatsApp backfill and incremental error paths with a rethrow, keeping the error text and client cleanup; other adapters stay unchanged
  - Observable: adapter tests show the original error rejected and process exit never called, a daemon poll cycle logs it and resolves, and one-shot runs still exit 1
  - _Boundary: Adapter exit fix_
  - _Requirements: 7.2_

- [x] 2.7 Run the daemon under supervision
  - Launch the daemon as the only child with the installer's Node and the tsx loader, sharing the log output, and apply the restart policy
  - Forward the first stop signal once, wait for the daemon to drain, never restart after a stop, and cancel a pending restart
  - Check the log size at start, on every interval and before ending; write the lifecycle and give-up lines
  - Provide the executable entry the shell guard starts: it takes the log path and daemon script, and exits 0 after both a stop and a give-up
  - Observable: tests with real child processes and scaled-down limits show give-up after 5 failures, restart after a long run, a single forwarded stop with a slow drain awaited, and rotation before give-up
  - _Boundary: Supervisor_
  - _Depends: 2.1, 2.2_
  - _Requirements: 1.1, 1.2, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 4.1, 4.3, 5.1, 5.4_

- [x] 3. Integration: installer and user-facing surfaces
- [x] 3.1 Replace the installer's checks and replacement steps
  - Run all preconditions before any change, detect a broken existing agent, unload it and wait until gone, archive an oversized log, write the definition atomically with safe permissions, enable and register it
  - Each failing step ends with a failed result naming the stage
  - Observable: tests with a temporary home and fake service manager show a refusal changing nothing, unload before register, no register when the old job stays or the archive fails, and the broken targets recorded
  - _Boundary: Installer_
  - _Depends: 2.2, 2.3, 2.4, 2.5, 2.7_
  - _Requirements: 1.1, 1.5, 2.5, 2.7, 5.5, 5.6, 6.1, 6.2_

- [x] 3.2 Verify the started daemon, report the outcome and connect the command
  - Wait for the daemon's readiness line written after registration, then require the same daemon process 5 s later; otherwise fail with the log path and last lines
  - Report runtime, daemon script, definition, log, archive and repair notice, or the refusal reasons with "Nothing was changed."; exit 1 on any non-success
  - Connect the real system dependencies so `khipu setup-sync` runs this flow
  - Observable: tests cover success output, early daemon exit, changed process, timeout and a stale readiness line being ignored, with the correct exit codes
  - _Boundary: Installer_
  - _Requirements: 1.5, 1.6, 2.5, 2.6, 2.7, 5.5, 6.2_

- [x] 3.3 (P) Add command help for background sync setup
  - Give the command its own usage text, stating that it is macOS only, and a clearer one-line description in the main usage
  - Observable: `khipu setup-sync --help` prints the usage and exits 0 without running the installer, covered by a router test
  - _Boundary: CLI router_
  - _Requirements: 2.4_

- [x] 3.4 (P) Document the background sync agent
  - Rewrite the README install section as specified in the design: what is installed, restart and log limits, status check, broken-agent symptoms and repair, reinstall after Node upgrade or project move, QR login and Full Disk Access cautions
  - Observable: the README section covers every listed item and matches the implemented messages and limits
  - _Boundary: README section_
  - _Depends: 3.2_
  - _Requirements: 6.3, 6.4_

- [ ] 4. Validation
- [x] 4.1 Verify the assembled agent and the whole project
  - Run the generated program arguments end to end (guard, supervisor, a stand-in daemon, temporary log) without registering with launchd, then send a stop
  - Run from the project root with both output streams redirected to the temporary log, as launchd would
  - Check that the real guard and supervisor failure lines match the strings the installer looks for
  - Observable: that test shows the daemon started, output in the log and a clean stop; the type check and full test suite pass, including existing daemon shutdown tests, and the daemon source is unchanged
  - _Depends: 3.1, 3.2, 3.3_
  - _Requirements: 1.1, 1.2, 4.1, 4.3, 5.4_

- [ ] 4.2 Reinstall and verify on the maintainer's Mac
  - Follow the design's verification runbook, from the main checkout that holds the credentials and archive database (never a git worktree), only after the code is there
  - Record newest message times and log size, check no platform will prompt for a QR login, run the installer with Node 24, then observe for at least 10 minutes
  - If the machine or checkout cannot satisfy these conditions, leave this task unchecked and report why
  - Observable: a verification report in the spec folder shows the same supervisor and daemon processes after 10 minutes, newer messages from at least one platform, each failing platform with its error, and a log within limits with no missing-script error after the reinstall
  - _Boundary: Verification runbook_
  - _Depends: 4.1, 2.6, 3.4_
  - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5_
  - _Blocked: the daemon would start WhatsApp and its saved link (dated 2026-07-29, no WhatsApp data in the archive) cannot be shown valid, so an unattended QR prompt cannot be ruled out. Maintainer: run `bin/khipu sync whatsapp` with Node 24, or leave WhatsApp out via `khipu.config.json`; then remove this line and rerun 4.2._

## Implementation Notes
- 2.2: `archiveOversizedLog` keeps (does not delete) the archive when the log shrank or cannot be checked, and names its path in `error`; the installer must show that error text in full.
- Tests: use `npm test` (single fork) for the full suite; a plain `npx vitest run` fails unrelated DB and spawn tests.
- 2.5: the installer must decide the unload result from `waitUntilGone`, not from the `bootout` exit status (the runner's 30 s timeout is shorter than the 40 s stop timeout). `getJob()` returns `{pid:null}` (still loaded) for any failure other than "not found".
- 2.7: supervisor Sync log lines the installer can match: `[sync-agent] cannot start daemon: <error>` (spawn failure) and `[sync-agent] daemon exited code <c> signal <s> after <n> s`. The final rotation runs before the give-up line, so the error above it may be in `khipuchat-sync.log.1` (mention in README).
- 3.2: the match strings are `READY_MARKERS` and `FAILURE_MARKERS` in `src/setup-sync.ts` (not exported). A `post-check` failure leaves the new agent registered, so it may still be running; check the log and `launchctl print` before reinstalling. The archive database is 1.2 GB, so readiness may approach the 60 s limit.
- 3.4: Slack, Discord, email, Signal and Facebook adapters still `process.exit(1)` on a missing credential, which stops the whole daemon; 4.2 must check configured credentials are complete. README follow-ups: fixed on 2026-12-12 (branch fix/setup-sync-stale-path): the "Multi-account configuration" example now has the shape `loadRegistry` reads (platform keys, `name`, `$VAR` fields), is checked by a test in `tests/account-registry.test.ts`, and the section documents the missing-credential exit; the "Node.js 20+" line was already corrected to Node 24.
- 4.2: installer not run; the old broken agent is still installed and its log (about 276 MB) is still growing. A `khipu.config.json` that omits WhatsApp must list every other wanted platform, with `$VAR` credential fields for env-based ones (Slack without its token field exits the whole daemon).

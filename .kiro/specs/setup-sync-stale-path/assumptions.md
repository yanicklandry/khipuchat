## Feature name and spec folder
- Run: mx8llb29dyiy
- Phase: init
- Question: Which feature name and folder should this spec use, given the folder already holds brief.md?
- Decision: Use `setup-sync-stale-path` and reuse the existing folder, keeping brief.md unchanged.
- Alternatives: Create a suffixed copy (setup-sync-stale-path-2); pick a broader name such as background-sync-agent
- Impact: low
- Reversible: yes
- Status: assumed

## Project description source
- Run: mx8llb29dyiy
- Phase: init
- Question: Is brief.md enough to describe who has the problem, the current situation and the desired change?
- Decision: Yes. Copy brief.md into requirements.md and add one line naming the affected user: a macOS khipuchat user relying on `khipu setup-sync` for background sync.
- Alternatives: Ask for clarification; summarize the brief instead of copying it
- Impact: low
- Reversible: yes
- Status: assumed


## Restart policy limits
- Run: mx8llb29dyiy
- Phase: requirements
- Question: What counts as a startup failure and when should retries stop?
- Decision: A run shorter than 60 s is a startup failure; at least 10 s between attempts; give up after 5 consecutive failures until reinstall or next login. Longer runs that crash are restarted.
- Alternatives: Never restart; retry forever with growing delay; different thresholds
- Impact: medium
- Reversible: yes
- Status: assumed

## Log size limit
- Run: mx8llb29dyiy
- Phase: requirements
- Question: How large may the sync log grow?
- Decision: 20 MB total including rotated copies, with overshoot corrected within 10 minutes; newest entries kept; older rotated content may be discarded.
- Alternatives: 5 MB; 100 MB; time-based rotation; system log rotation requiring admin rights
- Impact: low
- Reversible: yes
- Status: assumed

## Existing 275 MB log
- Run: mx8llb29dyiy
- Phase: requirements
- Question: May the existing oversized log be deleted or truncated?
- Decision: No data is discarded: preserve it in a compressed archive beside the log, then start a fresh one. The archive is outside the 20 MB limit and the user may delete it. This also applies to any oversized log found at install.
- Alternatives: Truncate or delete it; keep only the tail; leave it in place
- Impact: medium
- Reversible: yes
- Status: assumed

## Migration of broken installs
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Automatic migration or instruction for machines with the broken plist?
- Decision: Re-running khipu setup-sync replaces it and says so; document the step. No automatic migration from other commands.
- Alternatives: Auto-repair on next khipu command; separate migrate command
- Impact: low
- Reversible: yes
- Status: assumed

## Install-time checks
- Run: mx8llb29dyiy
- Phase: requirements
- Question: What should the installer check beyond script existence?
- Decision: Also refuse on missing launch programs, non-24 Node or non-macOS, and report success only after confirming the daemon is still running a few seconds after registration.
- Alternatives: Script existence check only
- Impact: low
- Reversible: yes
- Status: assumed

## Stop grace period
- Run: mx8llb29dyiy
- Phase: requirements
- Question: The daemon drains for up to 30 s but the macOS default force-kill is shorter. Require a longer grace?
- Decision: Allow at least 35 s before forced termination.
- Alternatives: Keep the system default; shorten the daemon drain
- Impact: low
- Reversible: yes
- Status: assumed

## Daemon incremental window
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Should this spec fix the daemon never advancing its last-sync time?
- Decision: No. It stays with message-events (decision D1); this spec only gets the daemon running.
- Alternatives: Include the fix here
- Impact: medium
- Reversible: yes
- Status: assumed

## Reinstall on this Mac
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Is replacing the installed agent on this Mac authorized, and what proves it syncs?
- Decision: Yes, the brief asks for it. Proof: 10 minutes without restart, newer messages from at least one platform with activity and working credentials, other platform errors reported but not fixed here.
- Alternatives: Require every platform to sync; leave reinstall to the user
- Impact: medium
- Reversible: yes
- Status: assumed

## Uninstall command
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Should an uninstall command be added?
- Decision: No, not requested by the brief.
- Alternatives: Add khipu setup-sync --uninstall
- Impact: low
- Reversible: yes
- Status: assumed

## Unapproved requirements
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: Requirements are generated but not approved. Proceed with the gap analysis?
- Decision: Yes. The analysis only informs design; spec.json is left unchanged.
- Alternatives: Stop and wait for approval
- Impact: low
- Reversible: yes
- Status: assumed

## Adapters that call process.exit
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: Zalo and WhatsApp adapters call process.exit(1), which kills the whole daemon, contrary to the requirements' adjacent expectation. Is fixing it in scope?
- Decision: Recommend that design includes it (adapter methods throw; one-shot CLI exit codes unchanged), since Requirements 3 and 7.2 depend on it.
- Alternatives: Leave adapters as they are and rely on restarts; split into a separate spec; disable those platforms in the agent
- Impact: medium
- Reversible: yes
- Status: assumed

## Full Disk Access for the agent
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: iMessage sync under the agent likely needs a manual Full Disk Access grant. Should this spec require or perform it?
- Decision: No permission change is made. Design documents the step; if iMessage fails during verification it is reported under Requirement 7.4.
- Alternatives: Require the grant before verification passes; exclude iMessage from the agent
- Impact: medium
- Reversible: yes
- Status: assumed

## Auto-approve requirements for design
- Run: mx8llb29dyiy
- Phase: design
- Question: Requirements are not approved; may design proceed?
- Decision: Yes, the command was run with -y, so requirements are marked approved in spec.json.
- Alternatives: Stop and wait for approval
- Impact: low
- Reversible: yes
- Status: assumed

## Agent architecture
- Run: mx8llb29dyiy
- Phase: design
- Question: Where should restart limits and log control live, and what does launchd run?
- Decision: launchd runs a fixed /bin/sh guard that execs a Node supervisor (`node --import tsx src/sync-agent/supervisor.ts`); plist has KeepAlive false and RunAtLoad true, so only the supervisor restarts the daemon.
- Alternatives: logic inside watch.ts; supervisor with launchd KeepAlive; pure shell supervisor
- Impact: medium
- Reversible: yes
- Status: assumed

## Log rotation scheme
- Run: mx8llb29dyiy
- Phase: design
- Question: How should the 20 MB cap be enforced?
- Decision: Check every 60 s; above 10 MiB, copy the last 10 MiB (from a line boundary) to khipuchat-sync.log.1 and truncate the active log in place.
- Alternatives: rename and reopen; newsyslog with admin rights; more rotated copies; rotation inside watch.ts
- Impact: low
- Reversible: yes
- Status: assumed

## Archive failure handling
- Run: mx8llb29dyiy
- Phase: design
- Question: If archiving the oversized log fails after the old agent is stopped, should the old agent be restarted?
- Decision: No. Leave the log and the old plist file unchanged and the old agent stopped (it returns at next login); add a free-space precondition so the likely failure becomes a refusal before any change.
- Alternatives: re-bootstrap the old agent; delete the log instead
- Impact: low
- Reversible: yes
- Status: assumed

## Adapter exit fix scope
- Run: mx8llb29dyiy
- Phase: design
- Question: Which adapter process.exit calls are changed?
- Decision: Only the catch-all exits in Zalo runCapture and WhatsApp runBackfill/syncIncremental become rethrows; missing-credential exits in other adapters stay as they are.
- Alternatives: change every adapter exit; change none and rely on restarts
- Impact: medium
- Reversible: yes
- Status: assumed

## Post-install daemon check
- Run: mx8llb29dyiy
- Phase: design
- Question: How does the installer confirm the daemon is running?
- Decision: Wait 5 s, read the supervisor pid from launchctl print, and require a child process whose command contains src/watch.ts (via ps).
- Alternatives: status file written by the supervisor; only check the launchd job
- Impact: low
- Reversible: yes
- Status: assumed

## Agent environment PATH
- Run: mx8llb29dyiy
- Phase: design
- Question: The launchd job gets a minimal PATH; should the plist set one?
- Decision: Set PATH to the Node binary's directory plus /opt/homebrew/bin, /usr/local/bin and the system directories. Other shell-profile variables are documented as not reaching the agent.
- Alternatives: leave the launchd default; copy the installer's full environment
- Impact: low
- Reversible: yes
- Status: assumed

## Extra installer details
- Run: mx8llb29dyiy
- Phase: design
- Question: Should the installer also add `khipu setup-sync --help`, create missing LaunchAgents/Logs directories and run `launchctl enable`?
- Decision: Yes to all three; they are small and prevent confusing failures.
- Alternatives: keep refusing when LaunchAgents is missing; no help text
- Impact: low
- Reversible: yes
- Status: assumed

## Overlapping poll cycles
- Run: mx8llb29dyiy
- Phase: design
- Question: Should watch.ts get a guard against overlapping poll cycles?
- Decision: No; watch.ts stays unchanged in this spec. Recorded as a risk for the verification run.
- Alternatives: add a per-adapter in-flight guard here
- Impact: medium
- Reversible: yes
- Status: assumed

## Requirement 7 verification method
- Run: mx8llb29dyiy
- Phase: design
- Question: How is the maintainer's Mac verification performed and recorded?
- Decision: A manual runbook in design.md using existing commands; results written to verification.md in the spec folder. No new verification code.
- Alternatives: a scripted verify command
- Impact: low
- Reversible: yes
- Status: assumed

## Design validation outcome
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: The review found three gaps. Apply the fixes to design.md and give GO, or send the design back?
- Decision: GO. Apply the fixes and smaller corrections directly to design.md, record the review in research.md, leave design approval in spec.json unchanged.
- Alternatives: NO-GO and rerun design; report findings without editing
- Impact: low
- Reversible: yes
- Status: assumed

## Post-install readiness signal
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: A process check 5 s after registration can pass while the daemon is still starting. How should the installer confirm startup?
- Decision: Wait up to 60 s for the daemon's existing "polling every" or "no active adapters" log line, then require the same daemon pid 5 s later. src/watch.ts stays unchanged.
- Alternatives: lengthen the fixed delay; add an explicit ready message to watch.ts; keep the 5 s check
- Impact: medium
- Reversible: yes
- Status: assumed

## Unattended QR logins
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: Under the agent, WhatsApp or Zalo without a session can start a browser or open a QR image repeatedly. Should the code prevent that?
- Decision: No code change. Document it in the README and check it in the verification runbook; credential handling stays out of scope.
- Alternatives: skip platforms without a saved session in the daemon; have the installer warn about them
- Impact: medium
- Reversible: yes
- Status: assumed

## Auto-approval and readiness
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Design is not approved in spec.json; may tasks be generated and approved?
- Decision: Yes, the command was run with -y: requirements, design and tasks are marked approved and ready_for_implementation is set to true.
- Alternatives: Stop and wait for approval; leave ready_for_implementation false
- Impact: medium
- Reversible: yes
- Status: assumed

## Documentation and verification tasks
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Task rules exclude documentation and deployment work, but Requirements 6.3, 6.4 and 7 need them. Include them?
- Decision: Yes, as tasks 3.4 and 4.2, so every requirement is covered.
- Alternatives: Leave them outside the task list
- Impact: low
- Reversible: yes
- Status: assumed

## Live Mac changes confined to one task
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Which tasks may touch the real launch agent, and what if the implementation run is not on the main checkout?
- Decision: Only task 4.2, from the main checkout with credentials and database; otherwise it stays unchecked with the reason reported.
- Alternatives: Let any task test against the real agent; run the reinstall from a worktree
- Impact: medium
- Reversible: yes
- Status: assumed

## Archive kept when the log lost content
- Run: mx8llb29dyiy
- Phase: impl
- Question: The design says any archive error removes the partial archive. May the archive be kept when the log shrank or cannot be checked during archiving?
- Decision: Yes. Deleting it could destroy the only copy; it is kept and its path is named in the returned error. Normal failures still remove it. design.md wording is left unchanged.
- Alternatives: Always remove the archive as design.md words it
- Impact: low
- Reversible: yes
- Status: assumed

## Unintended Zalo QR login attempt during task 2.6
- Run: mx8llb29dyiy
- Phase: impl
- Question: A manual check by the implementer loaded the real Zalo client and started an unauthenticated QR login (empty HOME, no credentials, no archive). Does this stop the run?
- Decision: No. Nothing was authenticated or changed; the QR image was deleted and must not be scanned. Later subagents are told not to run adapter entrypoints. Reported to the operator.
- Alternatives: Stop the run for human review
- Impact: low
- Reversible: yes
- Status: assumed

## Reinstall not run because of a possible WhatsApp QR prompt
- Run: mx8llb29dyiy
- Phase: impl
- Question: No khipu.config.json exists, so the daemon would start WhatsApp, whose saved link from 2026-07-29 cannot be shown valid. Install anyway, change the configuration, or stop task 4.2?
- Decision: Stop task 4.2 before running the installer; leave it unchecked and marked blocked. No config, session, agent, plist or log was changed. The maintainer links WhatsApp or excludes it, then reruns 4.2.
- Alternatives: Install anyway; install, observe and unload; create khipu.config.json without WhatsApp on the maintainer's behalf
- Impact: medium
- Reversible: yes
- Status: assumed

## README inaccuracies left after task review
- Run: mx8llb29dyiy
- Phase: impl
- Question: Should the non-blocking README findings be fixed in this run (adapters that exit the daemon on a missing credential, the old multi-account example, the "Node.js 20+" line)?
- Decision: No. The review approved task 3.4; the findings are recorded in tasks.md Implementation Notes as follow-ups.
- Alternatives: Widen task 3.4 and review again
- Impact: low
- Reversible: yes
- Status: assumed

## Task 4.2 still blocked on resume
- Run: mx8llb29dyiy
- Phase: impl
- Question: The run was resumed with only task 4.2 unchecked. Has the WhatsApp blocker been cleared, and if not, should the reinstall be run anyway?
- Decision: No and no. There is still no khipu.config.json, no WhatsApp session file newer than 2026-07-29 and no WhatsApp message in the archive. Task 4.2 stays unchecked and blocked; the installer was not run. Feature-level validation was not run because not all tasks are complete; the type check and the 1608 tests pass.
- Alternatives: Install anyway; create khipu.config.json without WhatsApp on the maintainer's behalf; unload the old broken agent without installing the new one
- Impact: medium
- Reversible: yes
- Status: assumed

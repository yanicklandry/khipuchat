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

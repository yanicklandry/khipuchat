## Keep the existing cloud-deployment spec at init
- Run: mx8llb29dyiy
- Phase: init
- Question: `.kiro/specs/cloud-deployment/` already has spec.json (phase tasks-generated, all three approvals true) plus requirements, design, research and tasks. Should init reset it, create a second spec, or keep it?
- Decision: Keep it as is. No spec file was rewritten and no numbered copy was created; init is treated as already satisfied. Later phases should validate and update the existing documents, not regenerate them from scratch. Observed for them: tasks.md has 0 checked and 31 unchecked boxes and the Dockerfile still uses node:20-alpine, although generated-files.json carries an `implCompletedAt` value with an empty file list, which should not be read as proof of implementation.
- Alternatives: Reinitialize from brief.md, overwriting the approved documents; Create cloud-deployment-2
- Impact: medium
- Reversible: yes
- Status: assumed

## Update the approved requirements in place
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Approved requirements already exist. Regenerate them, leave them untouched, or amend them for what shipped since 2026-11-13?
- Decision: Amended in place. New criteria are appended (2.6, 2.7, 4.6, 5.8, 5.9, 13.13, 13.14) so existing numbers stay valid for design and tasks; 2.1 and 2.4 were reworded and the boundary context extended. design.md and tasks.md were not touched and do not yet cover the changes.
- Alternatives: Regenerate from brief.md; Leave the document unchanged
- Impact: medium
- Reversible: yes
- Status: assumed

## Reset approvals after amending requirements
- Run: mx8llb29dyiy
- Phase: requirements
- Question: spec.json showed all three phases approved and ready for implementation. Keep those flags after changing the requirements?
- Decision: Set phase to requirements-generated, all approved flags and ready_for_implementation to false; generated flags stay true. Design and tasks need revalidation against the amended criteria.
- Alternatives: Keep the approvals; Reset only the requirements approval
- Impact: medium
- Reversible: yes
- Status: assumed

## Read-only commands never create the archive
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Criterion 2.4 said every entrypoint creates the missing database directory, but the shipped sync status listing is read-only. Which wins?
- Decision: Only entrypoints that write create the directory (2.4, 2.6). khipu-doctor is also specified as read-only.
- Alternatives: Let every entrypoint create the directory
- Impact: low
- Reversible: yes
- Status: assumed

## Database location set in .env applies everywhere
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Entrypoints load `.env` inconsistently. Must KHIPU_DB_PATH set there be honored by all of them?
- Decision: Yes, from the project-root `.env`, with the process environment taking precedence (2.7), so no two processes can open different archives. Scoped to KHIPU_DB_PATH only.
- Alternatives: Honor the process environment only; Extend the rule to every setting
- Impact: medium
- Reversible: yes
- Status: assumed

## Bound container log retention
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Should the server deployment limit log growth, given the 275 MB crash-loop log on the Mac?
- Decision: Yes, every compose service keeps a bounded amount of log output (4.6); the exact limit is a design choice.
- Alternatives: Leave log rotation to the operator's Docker daemon settings
- Impact: low
- Reversible: yes
- Status: assumed

## Account registry and Telegram session on the server
- Run: mx8llb29dyiy
- Phase: requirements
- Question: The account registry is read from the working directory and the Telegram session is written back to `.env`, which a container does not keep. Change behavior or document?
- Decision: Require guide coverage only (13.13, 13.14); registry location rules are unchanged per decision D5. Design must check that the compose definition and non-root user make the documented procedure work.
- Alternatives: Add a registry path setting; Store the session next to the archive
- Impact: medium
- Reversible: yes
- Status: assumed

## Mac agent and Zalo import stay correct under gating
- Run: mx8llb29dyiy
- Phase: requirements
- Question: The background sync agent and Zalo history import shipped after these requirements. Are they covered?
- Decision: Added a no-regression criterion for `khipu setup-sync` (5.8) and host gating for the Zalo history import (5.9).
- Alternatives: Treat both as outside this spec
- Impact: low
- Reversible: yes
- Status: assumed

## Gap analysis appended without touching other spec files
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: research.md, design.md and tasks.md already exist and the analysis contradicts parts of them. Fix them now, or only record the findings?
- Decision: Appended the analysis to research.md after a rule. Earlier research text, design.md, tasks.md, requirements.md and spec.json are unchanged; corrections are listed under "Carry into design".
- Alternatives: Edit design.md and tasks.md now; Rewrite the outdated research entries
- Impact: low
- Reversible: yes
- Status: assumed

## Proceed on unapproved requirements
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: The amended requirements are not approved. Stop, or analyze them anyway?
- Decision: Analyzed them, as the skill allows.
- Alternatives: Wait for approval
- Impact: low
- Reversible: yes
- Status: assumed

## Recommended implementation approach
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: Extend existing files, build new components, or combine both?
- Decision: Recommend hybrid (new small modules plus thin entrypoint edits), which matches the existing design. The design phase makes the final choice.
- Alternatives: Extend existing files only; New components including a separate server daemon
- Impact: medium
- Reversible: yes
- Status: assumed

## No external research during gap analysis
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: Should open external questions (Telegram session reuse, tesseract.js caching, signal-cli image) be researched on the web now?
- Decision: No. Checked local behavior only (busy timeout default, VACUUM INTO encryption, process exit without timers) and listed the rest under "Research Needed" in research.md.
- Alternatives: Research them in this phase
- Impact: low
- Reversible: yes
- Status: assumed

## Amend the existing design in place
- Run: mx8llb29dyiy
- Phase: design
- Question: design.md already exists from the approved 2026-11 design. Regenerate it, or merge the amended requirements and gap findings into it?
- Decision: Merged in place: added coverage for 2.6, 2.7, 4.6, 5.8, 5.9, 13.13, 13.14 and applied the gap analysis corrections; unchanged sections (ingress, capabilities, isolation, secrets allowlist) kept verbatim. A revision note at the top lists the changes.
- Alternatives: Regenerate design.md from scratch; Write a separate addendum file
- Impact: medium
- Reversible: yes
- Status: assumed

## Auto-approve requirements with -y
- Run: mx8llb29dyiy
- Phase: design
- Question: The amended requirements are not approved. Stop, or approve them as the -y flag allows?
- Decision: Set requirements approved in spec.json as the -y flag directs; design stays unapproved; tasks keep generated true and approved false and need regeneration against the new design.
- Alternatives: Stop until the user approves requirements
- Impact: low
- Reversible: yes
- Status: assumed

## Directory creation moves into initDb
- Run: mx8llb29dyiy
- Phase: design
- Question: Where does the archive directory get created, given the read-only status listing must create nothing (2.6)?
- Decision: resolveDbPath is side-effect free; a new ensureArchiveDir is called as the first step of initDb, so every writer creates the directory and the read-only path never does.
- Alternatives: Separate resolveDbPathForWrite function called by each entrypoint; mkdir in each entrypoint
- Impact: low
- Reversible: yes
- Status: assumed

## Platform gate lives in the platform entries, not the router
- Run: mx8llb29dyiy
- Phase: design
- Question: Gate one-shot syncs in the khipu router (as the old design said) or in each platform sync script?
- Decision: Each platform sync script and the Zalo history import call the host check first; the router has no gate. One check covers khipu, npm run and the serial sync's children.
- Alternatives: Router only (misses npm run paths); Both router and scripts
- Impact: low
- Reversible: yes
- Status: assumed

## Sync daemon stays alive with zero adapters
- Run: mx8llb29dyiy
- Phase: design
- Question: On an unconfigured server the daemon has nothing to poll and exits, which restart: unless-stopped turns into a restart loop. Keep it alive, or let it exit?
- Decision: Keep it alive with an idle timer cleared on shutdown; the log text "Watch daemon started with no active adapters." stays unchanged for the Mac agent's readiness check.
- Alternatives: Exit non-zero and use restart: on-failure; Leave as is
- Impact: low
- Reversible: yes
- Status: assumed

## Model and OCR cache location in the container
- Run: mx8llb29dyiy
- Phase: design
- Question: The designed hf-cache volume and HF_HOME are never used (models go to ~/.cache/khipuchat/models) and OCR writes into the root-owned working directory. How to fix?
- Decision: Mount a model-cache volume at /home/node/.cache/khipuchat; add KHIPU_OCR_CACHE_DIR (passed to tesseract.js cachePath), set by the image, unset on the Mac so local behavior is unchanged.
- Alternatives: Add a KHIPU_CACHE_DIR setting for both caches; Make /app writable by the node user
- Impact: low
- Reversible: yes
- Status: assumed

## No signal-cli service in the default compose file
- Run: mx8llb29dyiy
- Phase: design
- Question: The old design shipped a signal-cli compose profile with an unverified image. Keep it with a third-party image, or move it to the guide?
- Decision: Move it to a guide override snippet with an operator-chosen image and a shared UNIX socket volume; no official signal-cli image was found and choosing a third-party image is the operator's supply-chain decision.
- Alternatives: Ship a community image (startung/signal-cli or bbernhard/signal-cli-rest-api) under the signal profile; Add TCP support to the signal-cli adapter
- Impact: low
- Reversible: yes
- Status: assumed

## Dedicated Telegram session for the server
- Run: mx8llb29dyiy
- Phase: design
- Question: How should the guide keep a Telegram session across container recreation (13.14), given the in-container login writes to a read-only /app/.env?
- Decision: The guide has the operator create a separate server session on the laptop (login from a scratch directory) and store TELEGRAM_SESSION_STRING in the server .env or a secret file on the host; reusing the Mac session is discouraged because Telegram can revoke an authorization used from two places at once (AUTH_KEY_DUPLICATED).
- Alternatives: Write the session next to the archive in /app/data (code change); Reuse the Mac session string
- Impact: medium
- Reversible: yes
- Status: assumed

## Log retention limit
- Run: mx8llb29dyiy
- Phase: design
- Question: What log limit should the compose services use (4.6)?
- Decision: json-file driver with max-size 10m and max-file 3 on every service through the shared anchor (about 30 MB per service).
- Alternatives: local log driver; Larger limits such as 50m x 5
- Impact: low
- Reversible: yes
- Status: assumed

## _FILE secrets resolved only for khipu commands
- Run: mx8llb29dyiy
- Phase: design
- Question: Should direct starts of src/watch.ts (Mac agent) and npm run scripts also resolve <NAME>_FILE settings?
- Decision: No. The khipu router resolves before spawning (covers every compose service), and ingress/server.ts and backup.ts resolve themselves; direct daemon and platform-script starts do not, because modules read the env at import time. The guide states this.
- Alternatives: Add a preload module (node --import) that resolves secrets for every entry
- Impact: low
- Reversible: yes
- Status: assumed

## Move isLoopbackHost to a neutral module
- Run: mx8llb29dyiy
- Phase: design
- Question: The web bind guard needs isLoopbackHost, which lives in src/remote-mcp/config.ts. Import it from there, duplicate it, or move it?
- Decision: Move it to src/loopback.ts and re-export it from src/remote-mcp/config.ts so remote-mcp callers and tests are unchanged.
- Alternatives: Import from remote-mcp; Duplicate the function in src/web/bind.ts
- Impact: low
- Reversible: yes
- Status: assumed

## Leave commits to the tukuy harness
- Run: mx8llb29dyiy
- Phase: design
- Question: Commit the design changes now, as the personal-project rule allows, or leave them for the harness?
- Decision: Left uncommitted; earlier phases of this run were committed by tukuy as docs(tukuy) commits.
- Alternatives: Commit and push to master now
- Impact: low
- Reversible: yes
- Status: assumed

## Design validation verdict is GO with fixes applied
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: The review found three local design flaws. Return NO-GO and wait for a redesign, or apply the recommended fixes and pass?
- Decision: GO. Applied the three fixes to design.md: container-fixed settings pinned in compose `environment` with commented lines in `.env.example`; Signal backend selector moved to a dependency-free module; restore and archive-move procedure with ownership and WAL handling. spec.json approvals, requirements.md and tasks.md are unchanged.
- Alternatives: NO-GO and rerun the design phase; GO and only report the findings
- Impact: medium
- Reversible: yes
- Status: assumed

## Server settings are not overridable from .env under compose
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: Should operators be able to change the in-container database path, media directory, bind hosts or ports through `.env`?
- Decision: No. Compose pins them so a copied Mac `.env` cannot break the server; an operator who needs other values uses a docker-compose.override.yml.
- Alternatives: Leave them to image ENV and warn in the guide
- Impact: low
- Reversible: yes
- Status: assumed

## Leave validation edits uncommitted
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: Commit the design fixes now, or leave them for the harness?
- Decision: Left uncommitted, as in the design phase.
- Alternatives: Commit and push to master now
- Impact: low
- Reversible: yes
- Status: assumed

## Replace the old task plan with a merged one
- Run: mx8llb29dyiy
- Phase: tasks
- Question: tasks.md already exists (31 unchecked tasks, written before the design amendments). Patch it, or rebuild it?
- Decision: Merged: kept the wording of still-valid tasks, then reordered, renumbered and added tasks for the amended design (resolver adoption before gating, one-shot entry gate, keep-alive, OCR cache, no signal-cli service, split guide). No task was checked, so no progress is lost.
- Alternatives: Append new tasks after the old ones; Regenerate without reusing the old text
- Impact: medium
- Reversible: yes
- Status: assumed

## Auto-approve design and tasks with -y
- Run: mx8llb29dyiy
- Phase: tasks
- Question: The amended design is not approved. Stop, or approve it and the tasks as the -y flag allows?
- Decision: Approved requirements, design and tasks in spec.json and set ready_for_implementation true, after the task plan gate and the task-graph review passed.
- Alternatives: Leave tasks unapproved for human review
- Impact: medium
- Reversible: yes
- Status: assumed

## Shutdown deadlines in 4.3 are deferred to message-events
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Requirement 4.3 names a 15 s cycle wait and a 25 s services deadline, but message-events (not implemented) owns the shutdown drain. Add tasks for them here?
- Decision: No. As the design says, this plan delivers exit status 0 on stop and the 45 s grace period; the current 30 s drain fits within it. The plan states the deferral.
- Alternatives: Change the drain in this spec
- Impact: medium
- Reversible: yes
- Status: assumed

## Guide tasks stay in the plan
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Task rules exclude documentation tasks, but requirement 13 makes the deployment guide a deliverable. Include it?
- Decision: Yes, as two tasks (setup and data; platforms and integrations).
- Alternatives: Leave the guide outside the task plan
- Impact: low
- Reversible: yes
- Status: assumed

## Verification never uses the real configuration for syncing
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Container checks run from the repository would read the real .env and could start syncing real accounts. How should implementation verify?
- Decision: The plan requires a scratch copy with throwaway settings, its own compose project name, no platform credentials, and no edits to the existing .env, registry or archive.
- Alternatives: Run compose against the real .env
- Impact: low
- Reversible: yes
- Status: assumed

## Leave task plan edits uncommitted
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Commit the task plan now, or leave it for the harness?
- Decision: Left uncommitted, as in the earlier phases of this run.
- Alternatives: Commit and push to master now
- Impact: low
- Reversible: yes
- Status: assumed

## Commit locally, do not push
- Run: mx8llb29dyiy
- Phase: impl
- Question: Stored preference says to push to master after each step, but this run only pre-approves the commit form. Push too?
- Decision: Commit each approved task locally on master and do not push.
- Alternatives: Push to origin master after each task
- Impact: low
- Reversible: yes
- Status: assumed

## Empty secret file is an error
- Run: mx8llb29dyiy
- Phase: impl
- Question: An empty or newline-only secret file resolves to an empty value, which silently disables archive encryption or web auth. The design only defines conflict and unreadable errors. Reject empty files?
- Decision: Yes, fail closed with a third error kind "empty" that names the setting and path; design.md SecretFileLoader notes it.
- Alternatives: Keep the design as written and accept the empty value; warn only
- Impact: medium
- Reversible: yes
- Status: assumed

## Two resolver exports beyond the design interface
- Run: mx8llb29dyiy
- Phase: impl
- Question: A run-directory .env loaded through dotenv would override the project .env, against requirement 2.7. Add exports the design does not list?
- Decision: Yes: LAUNCH_ENV (launch-time snapshot of KHIPU_DB_PATH) and resolveDbPathOrExit in src/db-path.ts.
- Alternatives: Reorder or remove the dotenv loading in each entrypoint
- Impact: low
- Reversible: yes
- Status: assumed

## Capability signing refuses expiries over 12 digits
- Run: mx8llb29dyiy
- Phase: impl
- Question: The design says signing refuses only non-safe or negative expiries, but verification rejects expiries over 12 digits as malformed. Which wins?
- Decision: signCapability also throws RangeError above 999999999999, so every token it signs can be verified (15.11).
- Alternatives: Sign it anyway and fail at verification; Accept longer expiries at verification
- Impact: low
- Reversible: yes
- Status: assumed

## Ingress module context carries the opened archive path
- Run: mx8llb29dyiy
- Phase: impl
- Question: The design only says the module context gets the resolved env. Should KHIPU_DB_PATH in it be the path actually opened?
- Decision: Yes. ctx.env.KHIPU_DB_PATH is set to the opened archive path so module data files resolve next to the real archive.
- Alternatives: Pass the env unchanged
- Impact: low
- Reversible: yes
- Status: assumed

## Fix the web UI basic-auth bypass outside the task list
- Run: mx8llb29dyiy
- Phase: impl
- Question: The web UI protected only paths starting with lowercase /api, so /API/chats and / served archive data without credentials. The design says routes are unchanged. Fix it now or leave it?
- Decision: Fixed in src/web/routes.ts as a separate reviewed commit: with WEB_USER and WEB_PASS set, every route requires basic auth. Behavior without credentials is unchanged. The security-hardening spec and design.md still describe the old /api-only gate and were not edited.
- Alternatives: Record it as a blocker; Leave it as a residual risk as design.md did
- Impact: high
- Reversible: yes
- Status: assumed

## Serialize first archive setup in initDb
- Run: mx8llb29dyiy
- Phase: impl
- Question: Final validation found that services opening a new archive together can fail with "database is locked". The design limits initDb changes to mkdir and lock wait. Widen it?
- Decision: Yes. Schema and migrations run in one immediate transaction and the open is retried on lock errors for a bounded time. Reviewed against old schema layouts.
- Alternatives: Start order dependencies in compose; Accept the restart on first start
- Impact: medium
- Reversible: yes
- Status: assumed

## Final validation verdict is NO-GO on two criteria
- Run: mx8llb29dyiy
- Phase: validate-impl
- Question: All tests pass, but 5.6 fails for an unconfigured `<platform>@<account>` and 6.2 fails for a `<NAME>_FILE` written only in `.env` (the archive is then created unencrypted, outside compose). Both were recorded as known follow-ups. Pass with notes, or return NO-GO?
- Decision: NO-GO with remediation. Validation changed no source, spec, or test file.
- Alternatives: GO with the two items as follow-ups; fix them inside the validation phase
- Impact: medium
- Reversible: yes
- Status: assumed

## Deferred shutdown deadlines do not decide the verdict
- Run: mx8llb29dyiy
- Phase: validate-impl
- Question: Criterion 4.3 names a 15 s cycle wait and a 25 s services deadline that are not implemented (daemon drains 30 s, exits 0). Count it as a failure?
- Decision: Report it as partial and deferred to message-events, as the approved task plan states; it is not part of the remediation.
- Alternatives: Count it as a NO-GO reason
- Impact: low
- Reversible: yes
- Status: assumed

## Container checks used a throwaway compose project
- Run: mx8llb29dyiy
- Phase: validate-impl
- Question: How to get runtime evidence without touching the real configuration or earlier Docker resources?
- Decision: Exported HEAD to a temporary directory with random settings, no platform credentials, project name khipu-validate and its own image tags; removed only those containers, volumes, and images afterwards. An email adapter pointed at an unroutable address with dummy credentials provided the in-flight poll cycle.
- Alternatives: Skip runtime checks; run compose from the repository
- Impact: low
- Reversible: yes
- Status: assumed

## Router resolves secret file settings written in .env
- Run: mx8llb29dyiy
- Phase: impl
- Question: Criterion 6.2 fails for a <NAME>_FILE written only in .env. Resolve it in the router, refuse to run, or amend 6.2?
- Decision: The khipu router resolves them, reading the .env of the current directory and of the project root (process values win, then the current directory). A name set both ways across these sources is a conflict, as in 6.3. Only the resolved secrets are added to the child environment. Direct tsx and npm starts are unchanged.
- Alternatives: Refuse to run when .env holds an unapplied _FILE setting; Amend 6.2 and keep the limitation; Read only the current directory .env
- Impact: medium
- Reversible: yes
- Status: assumed

## Empty override lines are not forwarded to mcp --http
- Run: mx8llb29dyiy
- Phase: impl
- Question: An empty secret line in the current directory .env hides the project one for the router, but khipu mcp --http loads the project .env itself and does not see that line. Forward empty lines to the child?
- Decision: No. Keep the code and document the exception in the guide. The router adds only resolved values to the child, and an empty value in the process environment hides both.
- Alternatives: Forward empty secret lines to every child
- Impact: low
- Reversible: yes
- Status: assumed

## initDb applies DB_KEY_FILE for direct starts
- Run: maintenance lane, 2026-12-12
- Phase: validate-impl
- Question: Through `khipu`, `DB_KEY_FILE` written only in `.env` now encrypts the archive (6.2 passes). Direct starts (the Claude Desktop MCP as `tsx src/mcp.ts`, `npm run` scripts) load `DB_KEY_FILE` from `.env` without resolving it and still create an unencrypted archive. Leave it documented, or close it?
- Decision: Close it at the archive layer (`src/archive-key.ts`): `DB_KEY`, else the contents of `DB_KEY_FILE`, from the process env or, when neither is set there, from the project `.env` (most direct starts load no `.env`). Used by `initDb`, the read-only sync status and the unencrypted-archive warning. The standard unreadable or empty file message is thrown before the archive file is created. A set `DB_KEY` wins, with no conflict check, because `ingress` and `backup` resolve in process and keep both. An empty `DB_KEY_FILE=` line in a current-directory `.env` hides the project key for the router only; the opened archive still takes the project key (errs toward encryption).
- Alternatives: Keep the documented limitation; refuse to open when `DB_KEY_FILE` is set without `DB_KEY`
- Impact: medium
- Reversible: yes
- Status: assumed

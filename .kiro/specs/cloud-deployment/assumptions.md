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

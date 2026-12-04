
## Project description taken from brief.md
- Run: mx8llb29dyiy
- Phase: init
- Question: Does the brief cover who has the problem, the current situation and the desired change well enough to skip clarification?
- Decision: Yes. Used brief.md; the "who" (the owner editing `.env` by hand, and maintainers) is inferred from the brief and GitHub issue #11. This also takes the brief's answer to the issue's open decision: ignore empty entries, still fail on an allowlist that is empty overall.
- Alternatives: stop to ask for the affected user; keep strict allowlist parsing
- Impact: low
- Reversible: yes
- Status: assumed

## Roadmap checkbox already ticked
- Run: mx8llb29dyiy
- Phase: init
- Question: roadmap.md shows remote-mcp-followups as `[x]` while issue #11 is still open. Is the work already done?
- Decision: Treat it as not done and initialize the spec; roadmap.md left unchanged. Other not-yet-built specs in the same phase are ticked too.
- Alternatives: treat the feature as done; untick the roadmap entry
- Impact: low
- Reversible: yes
- Status: assumed

## What counts as an empty allowlist entry
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Do whitespace-only and leading entries count as empty, like trailing ones?
- Decision: Yes. Any entry that is blank after trimming is ignored, wherever it is; a value with no tool name still fails as "lists no tools".
- Alternatives: ignore only a single trailing comma; ignore only entries between two names
- Impact: low
- Reversible: yes
- Status: assumed

## When to consolidate a duplicated helper
- Run: mx8llb29dyiy
- Phase: requirements
- Question: The brief does not list the duplicated helpers or define "reduces code". Which ones must be merged?
- Decision: Leave the inventory to design. Merge only where total source gets smaller and neither path changes behavior; finding nothing worth merging for a given helper is acceptable.
- Alternatives: require every duplicate to be merged; drop the consolidation item
- Impact: low
- Reversible: yes
- Status: assumed

## Closing GitHub issue #11
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Should this feature comment on or close issue #11?
- Decision: No. It only makes the issue closable; the owner closes it (no GitHub posts without an explicit request).
- Alternatives: close the issue automatically at the end of implementation
- Impact: low
- Reversible: yes
- Status: assumed

## Document the allowlist rule
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Should the operator guide describe the new rule?
- Decision: Yes, a short statement in the remote MCP documentation.
- Alternatives: code change only
- Impact: low
- Reversible: yes
- Status: assumed

## Gap analysis run before requirements approval
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: Requirements are generated but not approved. Continue with the gap analysis?
- Decision: Yes. The analysis is informational; approval state in spec.json is left unchanged.
- Alternatives: stop until requirements are approved
- Impact: low
- Reversible: yes
- Status: assumed

## How to measure "reduces the total amount of source code"
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: By what measure does sharing a helper reduce source code?
- Decision: Non-blank source lines, imports included. By this measure no repeat between the remote and stdio paths qualifies, so the recommendation is to leave them separate.
- Alternatives: count characters; share the server name and version anyway to avoid drift
- Impact: low
- Reversible: yes
- Status: assumed

## Repeats inside src/remote-mcp only
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: Should repeats found only within src/remote-mcp (origin normalization, IPv6 bracket stripping) be consolidated too?
- Decision: No. The requirements limit consolidation to duplication between the two MCP paths; noted in research.md.
- Alternatives: include them in this feature
- Impact: low
- Reversible: yes
- Status: assumed

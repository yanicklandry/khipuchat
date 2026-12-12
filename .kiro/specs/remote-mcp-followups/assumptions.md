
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

## Requirements approval for design
- Run: mx8llb29dyiy
- Phase: design
- Question: Requirements are generated but not approved. Approve them to start the design?
- Decision: Yes. The run was invoked with `-y`, so requirements are marked approved in spec.json; design stays unapproved for owner review.
- Alternatives: stop until the owner approves requirements
- Impact: low
- Reversible: yes
- Status: assumed

## Where blank allowlist entries are dropped
- Run: mx8llb29dyiy
- Phase: design
- Question: Should blank entries be removed in the parser or skipped inside the unknown-tool check?
- Decision: In `parseAllowlists`, so every later check and consumer sees a clean list; error kinds, messages and check order stay unchanged.
- Alternatives: skip blanks only in the unknown-tool pass; add a new error kind for blank entries
- Impact: low
- Reversible: yes
- Status: assumed

## No helper consolidation between the MCP paths
- Run: mx8llb29dyiy
- Phase: design
- Question: Should any repeat between `src/mcp.ts` and `src/remote-mcp/*` be shared (for example the server name and version)?
- Decision: No. By the non-blank-lines measure no repeat qualifies; `src/mcp.ts` is not edited and the inventory in design.md is the evidence for issue #11.
- Alternatives: share a server factory or identity constant in `tool-registry.ts`; add `src/mcp-shared.ts`
- Impact: low
- Reversible: yes
- Status: assumed

## Earlier remote-mcp design line
- Run: mx8llb29dyiy
- Phase: design
- Question: Should `.kiro/specs/remote-mcp/design.md` ("drop nothing silently") be edited to match the new rule?
- Decision: No. It stays as the historical record; the new design states that it supersedes that line for blank entries only.
- Alternatives: edit the old design; add a note to the old design
- Impact: low
- Reversible: yes
- Status: assumed

## Blank-only allowlist without a token
- Run: mx8llb29dyiy
- Phase: design
- Question: For `MCP_TOOLS_X=,` with no `MCP_TOKEN_X`, which error should win?
- Decision: Keep the existing order, so `empty-allowlist` wins; its message names the setting, which meets 1.6.
- Alternatives: check for a missing token first
- Impact: low
- Reversible: yes
- Status: assumed

## Design review verdict and design.md left unchanged
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: The review found no critical issue, only small notes. Apply them to design.md before task generation?
- Decision: GO. design.md and spec.json are left unchanged; design approval stays with the owner. Carry into tasks: the blank-only, no-token test (1.6) expects `empty-allowlist` exactly, and the full suite is run (the targeted filter skips `tests/security.test.ts`, cited for 2.3).
- Alternatives: edit design.md now; return NO-GO and redo the design
- Impact: low
- Reversible: yes
- Status: assumed

## Line measure depends on formatting for the server factory
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: A server factory written on one long line could come out about one non-blank line shorter than today. Does that make it qualify under Requirement 2.1?
- Decision: No. A saving that comes only from line wrapping is not a reduction in source code; keep the repeat separate and `src/mcp.ts` unedited.
- Alternatives: add a one-line factory in `tool-registry.ts` and use it from both paths
- Impact: low
- Reversible: yes
- Status: assumed

## Design and tasks auto-approved
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Design is not approved and the new task plan needs approval. Approve both?
- Decision: Yes. The skill was invoked with `-y`, so requirements, design and tasks are marked approved and the spec ready for implementation. This replaces the earlier note that design approval stays with the owner.
- Alternatives: leave design and tasks unapproved for owner review
- Impact: medium
- Reversible: yes
- Status: assumed

## Documentation task kept in the plan
- Run: mx8llb29dyiy
- Phase: tasks
- Question: The task rules exclude documentation tasks, but Requirement 1.7 asks for a documentation statement. Include it?
- Decision: Yes, as its own small task, so every requirement is covered.
- Alternatives: fold it into the parser task; leave 1.7 outside the plan
- Impact: low
- Reversible: yes
- Status: assumed

## Task shape and final checks
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Should startup tests be a separate task, should tasks run in parallel, and should the final check include a type check?
- Decision: Startup tests sit in the parser task so they are written before the change; no parallel markers for such a short plan; the final task also runs the type check (it passes at baseline).
- Alternatives: separate integration-test task; mark the guide task parallel; test suite only
- Impact: low
- Reversible: yes
- Status: assumed

## Smoke boot isolated from the real archive
- Run: mx8llb29dyiy
- Phase: impl
- Question: How should final validation boot the remote endpoint without using the owner's .env file or message archive?
- Decision: Call runRemoteMcp from a temporary script with a fake token, a temporary database and a loopback port, then remove the temporary directory. This checks the runner, not the `khipu` command wrapper, which the existing tests cover.
- Alternatives: run `khipu mcp --http` against the real settings and archive; rely on tests only
- Impact: low
- Reversible: yes
- Status: assumed

## Commits left unpushed and issue #11 left open
- Run: mx8llb29dyiy
- Phase: impl
- Question: Push the commits and close GitHub issue #11 after a GO result?
- Decision: No. The run asks for commits only, and the spec leaves commenting on and closing the issue to the owner.
- Alternatives: push master; comment on or close the issue
- Impact: low
- Reversible: yes
- Status: assumed

## How final validation booted both MCP paths
- Run: mx8llb29dyiy
- Phase: validate-impl
- Question: How should both paths be smoke booted without touching the owner's .env file or message archive?
- Decision: Temporary scripts with temporary databases. Remote: runRemoteMcp with a fake token on a loopback port. Stdio: createMcpServer connected to a stdio transport. The `khipu` command wrapper was not booted by hand.
- Alternatives: run `khipu mcp` against the real settings and archive; rely on tests only
- Impact: low
- Reversible: yes
- Status: assumed

## Secrets grep matches in remote MCP tests
- Run: mx8llb29dyiy
- Phase: validate-impl
- Question: The secrets grep matches four literal tokens in the remote MCP tests. Are they critical findings?
- Decision: No. They are made-up test fixtures, and this feature added none of those lines.
- Alternatives: report them as critical and return NO-GO
- Impact: low
- Reversible: yes
- Status: assumed

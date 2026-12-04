
## Roadmap checkbox updates during steering sync
- Run: mx8llb29dyiy
- Phase: steering
- Question: Should the sync edit roadmap.md, whose checkboxes drive planning?
- Decision: Ticked zalo-full-history (all tasks done, PR #8), added a remote-mcp entry, and noted that Phase 5/6 checkboxes mean "spec written". No other roadmap entries changed.
- Alternatives: leave roadmap.md untouched; rewrite the outdated Overview and Scope text
- Impact: low
- Reversible: yes
- Status: assumed

## Code drift reported, not fixed
- Run: mx8llb29dyiy
- Phase: steering
- Question: Should drift found between steering and code be fixed in this phase?
- Decision: No code changes. Steering records the facts (CI branch trigger, Node 20 Docker/CI, per-entry-point .env loading, missing compose service) and keeps the intended principles (adapters use db.ts exports, files under 200 lines).
- Alternatives: fix code now; relax the principles to match the code
- Impact: medium
- Reversible: yes
- Status: assumed

## Steering sync left uncommitted
- Run: mx8llb29dyiy
- Phase: steering
- Question: Commit and push the steering edits (pre-authorized for this repo)?
- Decision: Left uncommitted: the working tree already holds unrelated changes and tukuy manages the run.
- Alternatives: commit only .kiro/steering and the ledger
- Impact: low
- Reversible: yes
- Status: assumed

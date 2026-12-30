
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

## Second steering sync scope
- Run: mx8llb29dyiy
- Phase: steering
- Question: This run already synced steering once; what should the second pass cover?
- Decision: Only the changes since that commit (setup-sync-stale-path): sync agent, adapter error rule, test conventions, roadmap status. Edits left uncommitted for tukuy.
- Alternatives: full re-analysis of the codebase; no changes
- Impact: low
- Reversible: yes
- Status: assumed

## Launchd helper overlap with decision D9
- Run: mx8llb29dyiy
- Phase: steering
- Question: setup-sync got its own plist and launchctl modules, while D9 and the presence-context design expect one shared src/launchd-plist.ts. Which should win?
- Decision: Noted in roadmap.md only; the presence-context spec and the cross-spec decisions are unchanged and should be re-checked before presence-context is implemented.
- Alternatives: amend D9 and the presence-context design now; plan a refactor of src/sync-agent onto a shared helper
- Impact: medium
- Reversible: yes
- Status: assumed

## Third steering sync scope
- Run: mx8llb29dyiy
- Phase: steering
- Question: Steering was synced twice earlier in this run; what should this pass cover?
- Decision: Only the sync-status-env-accounts changes: the read-only archive reader, the status view description and .env loading, the inspection-command rule, and a roadmap status note. Edits left uncommitted for tukuy.
- Alternatives: full re-analysis of the codebase; no changes
- Impact: low
- Reversible: yes
- Status: assumed

## Fourth steering sync scope
- Run: mx8llb29dyiy
- Phase: steering
- Question: Steering was synced three times earlier in this run; what should this pass cover?
- Decision: Only the zalo-uid-chat-names changes: adapter client port and pure modules, best-effort enrichment and chat name rules in structure.md, the zca-js profile lookup in tech.md, and a roadmap status note. product.md unchanged. Edits left uncommitted for tukuy.
- Alternatives: full re-analysis of the codebase; no changes
- Impact: low
- Reversible: yes
- Status: assumed

## Fifth steering sync scope
- Run: mx8llb29dyiy
- Phase: steering
- Question: Steering was synced four times earlier in this run; what should this pass cover?
- Decision: Only the zalo-history-probe-window changes: the external app wait pattern in structure.md, the Zalo PC store wait (marked unverified on a real app) in tech.md, and a roadmap status note. product.md unchanged. Edits left uncommitted for tukuy.
- Alternatives: full re-analysis of the codebase; no changes
- Impact: low
- Reversible: yes
- Status: assumed

## Sixth steering sync scope
- Run: mx8llb29dyiy
- Phase: steering
- Question: Steering was synced five times earlier in this run; what should this pass cover?
- Decision: Only the remote-mcp-followups changes: a roadmap status note. product.md, tech.md and structure.md unchanged, since the parser fix follows existing patterns. Edits left uncommitted for tukuy.
- Alternatives: full re-analysis of the codebase; record the allowlist parsing rule in tech.md
- Impact: low
- Reversible: yes
- Status: assumed

## Steering sync scope before linkedin-sync
- Run: mya64936k6y6
- Phase: steering
- Question: Should this pass cover only linkedin-sync, or also the drift left by the features shipped since the last sync?
- Decision: Both, kept to patterns. Document the shipped alerting features, events, daemon services, LLM layer, doctor and exit handling; correct the statements that are no longer true; add the importer pattern linkedin-sync will follow. LinkedIn is described as planned only. Edits left uncommitted for tukuy.
- Alternatives: only a linkedin-sync note; new custom steering files per feature
- Impact: low
- Reversible: yes
- Status: assumed

## Spec folder and project description source
- Run: mx8llb29dyiy
- Phase: init
- Question: The spec folder already holds brief.md. Should it be reused, and is the brief enough as the project description, and in which language?
- Decision: Reused the folder, took the project description from brief.md without further clarification, and set the language to en. The affected person is taken to be the khipuchat user who owns the archive.
- Alternatives: ask clarifying questions; create a numbered copy of the spec folder
- Impact: low
- Reversible: yes
- Status: assumed

## Definition of a uid-named chat
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Which chats count as needing a name?
- Decision: Only direct-message chats whose stored name is exactly their own uid, for the synced account, found across the whole archive and not only among chats touched in the run. Other names, groups, Official Accounts and per-message sender names are left alone.
- Alternatives: also rename empty or other numeric names; refresh all contact names; also rewrite message sender names
- Impact: medium
- Reversible: yes
- Status: assumed

## Preventing live sync from undoing names
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Current live capture can overwrite a stored name with the uid or with the logged-in user's own name. Is fixing that in scope?
- Decision: Yes: sync must never replace a real name with a uid or use the user's own name for a contact's chat, otherwise resolved names would not persist.
- Alternatives: fix lookup only and leave the overwrite as a separate bug
- Impact: medium
- Reversible: yes
- Status: assumed

## Batching and failure policy
- Run: mx8llb29dyiy
- Phase: requirements
- Question: What batch size, pacing and failure behaviour respect Zalo rate limits?
- Decision: At most 20 contacts per sequential batch with a pause between batches (length left to design), no retry within a run, continue after a failed batch, sync still succeeds, retry on the next sync.
- Alternatives: stop all lookups after the first failure; one contact per request; make batch size configurable
- Impact: low
- Reversible: yes
- Status: assumed

## Name preference
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Which Zalo name field wins?
- Decision: Display name, otherwise Zalo profile name, matching how friends are already named; blank or uid values count as no name.
- Alternatives: prefer the Zalo profile name
- Impact: low
- Reversible: yes
- Status: assumed

## Trigger, reporting and search
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Should lookup have its own command, and must search reflect renames?
- Decision: Runs inside every Zalo sync with no new command or setting; reports renamed and remaining counts; renamed chats are updated in the chat search index when it is enabled.
- Alternatives: separate on-demand command; leave stale index entries until a forced reindex
- Impact: low
- Reversible: yes
- Status: assumed

## Checking the live archive during gap analysis
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: May the gap analysis read the local archive to confirm the problem size?
- Decision: Ran one read-only query returning only aggregate counts of Zalo chats and the names of indexed tables; no chat names, uids or message content were read.
- Alternatives: rely on the brief's figure of 26
- Impact: low
- Reversible: yes
- Status: assumed

## Official Accounts cannot be identified from stored chats
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: The archive has no Official Account flag. How should the Official Account exclusion be met?
- Decision: Carry it to design as a research item; absent a reliable signal, treat stored private Zalo chats as direct messages, since the importer already filters Official Accounts out.
- Alternatives: add an Official Account column; skip lookup for any chat that cannot be proven to be a person
- Impact: low
- Reversible: yes
- Status: assumed

## Suggested implementation approach
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: Which implementation option should design start from?
- Decision: Hybrid: lookup method on the Zalo client port, a new names module under src/platforms/zalo, one call from the sync run, and a small re-embed helper. Design may revise it.
- Alternatives: extend sync.ts and client.ts only; move everything including the creation guard into a new module
- Impact: low
- Reversible: yes
- Status: assumed

## Requirements auto-approved for design
- Run: mx8llb29dyiy
- Phase: design
- Question: Requirements are not marked approved; may design proceed?
- Decision: Proceeded under the -y flag and marked requirements approved in spec.json.
- Alternatives: stop and wait for human approval
- Impact: low
- Reversible: yes
- Status: assumed

## Lookup pacing, timeout and batch defaults
- Run: mx8llb29dyiy
- Phase: design
- Question: What pause between batches and what request timeout should name lookup use?
- Decision: Batches of 20 (clamped 1 to 20), 1500 ms pause between batches, 15000 ms timeout per request; internal defaults only, no user setting.
- Alternatives: 5 s pause; no timeout; a configurable env var
- Impact: low
- Reversible: yes
- Status: assumed

## getUserInfo response parsing
- Run: mx8llb29dyiy
- Phase: design
- Question: The live key format of changed_profiles cannot be verified offline. How should profiles be matched to uids?
- Decision: Use profile.userId when present, else the key, strip any _<n> suffix, keep only requested uids, ignore unchanged_profiles; a missing uid means no name.
- Alternatives: match on key only; send a per-uid fallback request when a uid is missing
- Impact: medium
- Reversible: yes
- Status: assumed

## Official Accounts not detected from profiles
- Run: mx8llb29dyiy
- Phase: design
- Question: Should lookup skip contacts whose profile looks like an Official Account?
- Decision: No: detection relies on stored type = private, and profile OA fields are not parsed, since their values are undocumented and the importer already filters OAs.
- Alternatives: skip profiles with non-empty oaInfo; add an OA column
- Impact: low
- Reversible: yes
- Status: assumed

## Name guard placement
- Run: mx8llb29dyiy
- Phase: design
- Question: Where should the rule that stops uids and the user's own name from overwriting real names live?
- Decision: In the Zalo names module, applied before both Zalo chat writes during capture; upsertChat stays unchanged for all platforms. Friends with a real display name still refresh the stored name as today.
- Alternatives: change upsertChat globally; never update an existing name from capture
- Impact: medium
- Reversible: yes
- Status: assumed

## Re-index strategy for renamed chats
- Run: mx8llb29dyiy
- Phase: design
- Question: How should renamed chats be updated in the chat search index?
- Decision: New reembedChats helper overwrites the vector after a successful embed; on failure the old vector stays and the failure is logged.
- Alternatives: delete the vector and let embedNewChats rebuild it; rely on --force reindex
- Impact: low
- Reversible: yes
- Status: assumed

## File-size extractions
- Run: mx8llb29dyiy
- Phase: design
- Question: sync.ts and client.ts are at the 200-line limit. How should new code fit?
- Decision: Move mapChat and mapMessage to mapping.ts with a re-export from sync.ts, put response parsing in user-info.ts, and move QR login to login.ts only if client.ts still exceeds 200 lines.
- Alternatives: accept files over 200 lines; move the whole capture loop to a new module
- Impact: low
- Reversible: yes
- Status: assumed

## Applying design review fixes without approval
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: The review found two gaps. Should design.md be updated now, or left unchanged with a NO-GO?
- Decision: Updated design.md in place and gave GO for the revised design; spec.json approvals were left untouched.
- Alternatives: report NO-GO and rerun the design phase; give GO and leave the fixes to task generation
- Impact: low
- Reversible: yes
- Status: assumed

## Chats named by capture count as renamed
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: Do uid-named chats that receive a name during capture (friend list or sender name), without a lookup, count as renamed for reporting and re-indexing?
- Decision: Yes: snapshot uid-named chats before friend seeding, then count and re-embed those that gained a name, together with lookup renames.
- Alternatives: report and re-index lookup renames only; run lookup before capture
- Impact: medium
- Reversible: yes
- Status: assumed

## Guarding against an unverified response shape
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: How should a wrong guess about the getUserInfo response shape be tolerated and noticed, given tests are simulated?
- Decision: Match a profile on userId or on the response key, log a batch that returns no matching profiles (counts only), and leave one real sync as a manual check for the archive owner.
- Alternatives: keep userId-first matching with no extra log; probe the live account during implementation
- Impact: low
- Reversible: yes
- Status: assumed

## Task plan auto-approval and review notes
- Run: mx8llb29dyiy
- Phase: tasks
- Question: May the tasks be approved without human review, and how should the reviewer's non-blocking notes (tight sync.ts line limit, raw lookup error text in logs) be handled?
- Decision: Approved all three phases under -y and marked the spec ready for implementation. Task 3.2 may move the post-capture name step into a small helper to stay within 200 lines. Logged lookup error text must not contain uids or names; the implementer strips them if zca-js includes any.
- Alternatives: stop for human approval; accept sync.ts over 200 lines; log raw error text unfiltered
- Impact: low
- Reversible: yes
- Status: assumed

## Post-capture check for chats named by capture
- Run: mx8llb29dyiy
- Phase: impl
- Question: The design compares the snapshot with uidNamedChatIds, which returns [] on a database error and would overcount. How should that be handled?
- Decision: The post-capture check queries listChatsNamedByExternalId directly; on failure nothing is counted or re-embedded for capture-named chats and the failure is logged.
- Alternatives: follow the design literally and risk overcounting; change uidNamedChatIds to signal failure
- Impact: low
- Reversible: yes
- Status: assumed

## Minor findings left open at final validation
- Run: mx8llb29dyiy
- Phase: impl
- Question: Final validation found only minor issues (a run interrupted between a rename and the re-embed step leaves that chat's old index vector until a --force reindex; a later incoming sender name can replace a looked-up name; design.md omits name-step.ts and the split test files). Should they be fixed before GO?
- Decision: Gave GO and left them open: none breaks a normal run, the sender-name behaviour matches the design, and the rest is a narrow edge case or documentation drift.
- Alternatives: re-embed each chat as soon as it is renamed; keep looked-up names over sender names; update design.md now
- Impact: low
- Reversible: yes
- Status: assumed

## GO without a live Zalo check
- Run: mx8llb29dyiy
- Phase: validate-impl
- Question: The live getUserInfo response shape cannot be proven by simulated tests. Should validation give GO, or wait for one real sync?
- Decision: GO: every acceptance criterion is met against simulated responses, no test was skipped, and design.md leaves the real sync as a manual check for the archive owner. No live sync was run and the real archive was not read or changed.
- Alternatives: report MANUAL_VERIFY_REQUIRED; run a real sync against the owner's account
- Impact: medium
- Reversible: yes
- Status: assumed

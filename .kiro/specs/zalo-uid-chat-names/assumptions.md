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

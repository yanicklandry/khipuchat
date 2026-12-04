## Spec name and directory
- Run: mx8llb29dyiy
- Phase: init
- Question: The folder for this spec already exists with only brief.md. Reuse it, and take the project description from the brief?
- Decision: Reused the folder under the given name, wrote the description from brief.md (plus a "Who has the problem" statement derived from it), language `en`. Files left uncommitted for tukuy.
- Alternatives: create a numbered copy; ask for a fresh description
- Impact: low
- Reversible: yes
- Status: assumed

## Command name in the brief
- Run: mx8llb29dyiy
- Phase: requirements
- Question: The brief says `khipu sync-status`, but the router has no such subcommand; the status output is `khipu sync` with no argument. Which is meant?
- Decision: Requirements target the existing `khipu sync` status output (src/khipu-sync-status.ts). No new subcommand or alias.
- Alternatives: add a `khipu sync-status` alias
- Impact: low
- Reversible: yes
- Status: assumed

## Where .env and account config are read from
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Should .env and khipu.config.json come from the run directory (as sync commands do) or from the project directory (as the MCP server does)?
- Decision: Run directory, same as the sync commands. The archive database location stays as it is today (project directory).
- Alternatives: load .env from the project directory; also move the database lookup to the run directory
- Impact: medium
- Reversible: yes
- Status: assumed

## Fallback granularity with several accounts
- Run: mx8llb29dyiy
- Phase: requirements
- Question: The brief says a platform with archived messages never shows "never". Does another account's data count?
- Decision: Fallback is per platform and account. A configured account with no record and no messages of its own shows "never", even if a sibling or unconfigured account on that platform has messages.
- Alternatives: use the platform-wide newest message; list unconfigured accounts that have archived data
- Impact: medium
- Reversible: yes
- Status: assumed

## Unconfigured platforms with archived data
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Should data from platforms or accounts that are not configured (for example old wechat chats) be listed?
- Decision: No. Only configured accounts are listed, per the brief's desired outcome.
- Alternatives: list them with an "unconfigured" marker
- Impact: low
- Reversible: yes
- Status: assumed

## Recorded time versus newer messages
- Run: mx8llb29dyiy
- Phase: requirements
- Question: When a sync record exists but disagrees with the archive, which wins? Should missing records be repaired?
- Decision: The recorded sync time always wins; the message time is only a fallback. No repair of records and no investigation of why iMessage has none.
- Alternatives: show the later of the two; show both; backfill sync records
- Impact: low
- Reversible: yes
- Status: assumed

## Missing or unreadable archive
- Run: mx8llb29dyiy
- Phase: requirements
- Question: Today the command creates and migrates the database on open. What should a strictly read-only command do with a missing or unreadable one?
- Decision: Missing: list accounts as "never", exit 0, create nothing. Unreadable (including a schema too old to query): error and non-zero exit.
- Alternatives: error on a missing database; keep creating and migrating on open
- Impact: medium
- Reversible: yes
- Status: assumed

## Fallback line format
- Run: mx8llb29dyiy
- Phase: requirements
- Question: How should the newest-message fallback be labelled without breaking scripts?
- Decision: Same account line with a label appended after the time; recorded and "never" lines unchanged. Exact wording left to design.
- Alternatives: separate extra line; a prefix before the time
- Impact: low
- Reversible: yes
- Status: assumed

## Which sync command defines "the same way"
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: Requirements 1.1 and 1.3 refer to how sync commands load .env, but several per-platform sync scripts do not load it at all. Which behaviour is the reference?
- Decision: The daemon (`khipu sync all`) is the reference: load .env from the run directory without override. The per-platform scripts and router that skip .env are noted in research.md and left unchanged.
- Alternatives: mirror each platform script, hiding env-only Discord, email, Signal and Facebook accounts; widen the scope to fix those scripts
- Impact: medium
- Reversible: yes
- Status: assumed

## Daemon does not record sync times
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: `khipu sync all` never records a sync time, so recorded times can be older than the archive. Should the scope or Requirement 2.1 change?
- Decision: No change. Recorded time still wins and recording stays out of scope; flagged as a follow-up candidate.
- Alternatives: add recording to the daemon in this spec; show the later of record and newest message
- Impact: medium
- Reversible: yes
- Status: assumed

## What read-only covers
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: A read-only open of a WAL database can leave `-shm` and `-wal` files beside it. Is that compatible with Requirement 4.1?
- Decision: Yes. The requirement covers archive content and structure, which stay unchanged.
- Alternatives: open with an immutable flag, which is unsafe during a sync; read from a temporary copy
- Impact: low
- Reversible: yes
- Status: assumed

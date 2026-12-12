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

## Requirements auto-approved
- Run: mx8llb29dyiy
- Phase: design
- Question: Requirements were not yet approved; proceed with design?
- Decision: Auto-approved requirements in spec.json as the `-y` flag requests, and generated the design.
- Alternatives: stop and wait for a human approval
- Impact: low
- Reversible: yes
- Status: assumed

## Where the read-only archive access lives
- Run: mx8llb29dyiy
- Phase: design
- Question: Add the read-only open and freshness queries to `src/db.ts` (gap analysis option C) or to a new module?
- Decision: New sibling module `src/db-readonly.ts` with its own connection; `db.ts`, `initDb` and its singleton stay untouched. The one-line DB_KEY pragma rule is repeated and listed as a revalidation trigger.
- Alternatives: add functions to `db.ts`; keep SQL inside the status script; a full status service module
- Impact: low
- Reversible: yes
- Status: assumed

## Fallback label wording
- Run: mx8llb29dyiy
- Phase: design
- Question: What exact text labels a newest-message time?
- Decision: Append ` (newest message, no sync recorded)` after the time on the account line.
- Alternatives: `(no sync recorded)`; `(from archive)`; a marker character such as `*`
- Impact: low
- Reversible: yes
- Status: assumed

## Error output and partial listings
- Run: mx8llb29dyiy
- Phase: design
- Question: How are errors reported, and may a listing be partly printed before an error?
- Decision: Render every line before writing. On a config or archive error, write one sanitized line `khipu sync: <reason>` to stderr, nothing to stdout, and exit 1. Error texts are fixed per kind and never include parser, driver or setting values.
- Alternatives: print accounts until the first failure; print the raw error message
- Impact: low
- Reversible: yes
- Status: assumed

## Non-writable archive directory
- Run: mx8llb29dyiy
- Phase: design
- Question: A read-only open of a WAL archive fails with SQLITE_READONLY_DIRECTORY when the directory is not writable and no -shm file exists. Error, or work around it?
- Decision: Report it as an unreadable archive (Requirement 4.4) with a message naming the cause; no workaround.
- Alternatives: retry with the `immutable` URI flag (unsafe during a sync); read a temporary copy of the archive
- Impact: low
- Reversible: yes
- Status: assumed

## Unreadable .env file
- Run: mx8llb29dyiy
- Phase: design
- Question: Requirement 1.6 covers a missing .env only. What if .env exists but cannot be read?
- Decision: Treat it as absent, like `khipu sync all` (dotenv ignores read errors), so the two commands keep listing the same accounts.
- Alternatives: fail with an error naming the file
- Impact: low
- Reversible: yes
- Status: assumed

## How .env is applied
- Run: mx8llb29dyiy
- Phase: design
- Question: Use `dotenv.config({ processEnv })` or parse the file directly?
- Decision: Read `<cwd>/.env` and use `dotenv.parse`, copying only keys the env does not already have, which matches dotenv's no-override default and avoids an unsafe type cast.
- Alternatives: `dotenv.config()` on the real process.env with a cast for tests; `import 'dotenv/config'` at module top (loads the developer's .env into tests)
- Impact: low
- Reversible: yes
- Status: assumed

## printSyncStatus export replaced
- Run: mx8llb29dyiy
- Phase: design
- Question: The freshness value needs its source; change `printSyncStatus` or replace it?
- Decision: Replace it with a pure `renderSyncStatus` taking a `Freshness` lookup; only its own test file imports it, and that file is rewritten.
- Alternatives: keep `printSyncStatus` as a wrapper for compatibility
- Impact: low
- Reversible: yes
- Status: assumed

## Missing-variable errors can echo a literal secret
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: A config value starting with `$` is treated as a variable name, so passing the registry's missing-variable message through can print a literal secret (Requirement 3.5). How should the status command report it?
- Decision: Updated design.md: pass the message through only when the variable matches `^[A-Z_][A-Z0-9_]*$`; otherwise name only platform and account. A literal secret that is itself all upper case would still print; accepted. `account-registry.ts` is unchanged, so the sync commands keep printing the full message (follow-up candidate).
- Alternatives: never print the variable name; keep the pass-through; change the message in account-registry.ts
- Impact: medium
- Reversible: yes
- Status: assumed

## Output when no account is listed
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: With a config file that yields no supported account, the designed "lines plus final newline" rule prints a blank line where today nothing is printed. Which wins?
- Decision: Updated design.md: write nothing when there are no lines, as today.
- Alternatives: print the single blank line; print an explanatory message
- Impact: low
- Reversible: yes
- Status: assumed

## E2E env isolation
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: The spawned `.env` test inherits `process.env`, which may already hold Telegram variables. Tighten the test design?
- Decision: Updated design.md: remove every `TELEGRAM_*` key from the child environment.
- Alternatives: leave the test as designed; spawn with an empty environment
- Impact: low
- Reversible: yes
- Status: assumed

## Design review outcome
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: Apply the review's suggested improvements and give GO, or send the design back?
- Decision: GO with the three small fixes above applied directly to design.md. Approval flags in spec.json left as they are for the tasks phase.
- Alternatives: NO-GO and regenerate the design; GO without editing the design
- Impact: low
- Reversible: yes
- Status: assumed

## Tasks phase approvals
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Design and tasks were not yet approved; approve them and mark the spec ready for implementation?
- Decision: As the `-y` flag requests, approved requirements, design and tasks in spec.json and set ready_for_implementation to true.
- Alternatives: leave tasks unapproved for a human review
- Impact: low
- Reversible: yes
- Status: assumed

## Task breakdown and ordering
- Run: mx8llb29dyiy
- Phase: tasks
- Question: How should the work be split, and may any tasks run in parallel?
- Decision: Four sequential sub-tasks (reader, pure command logic, command wiring, end-to-end validation), no parallel markers because each builds on the previous one. After the review passed, two of its optional clarifications were added: test every archive error line, and state the archive assumption of the end-to-end cases.
- Alternatives: mark the reader and command logic as parallel; merge the two command tasks
- Impact: low
- Reversible: yes
- Status: assumed

## Commit without push
- Run: mx8llb29dyiy
- Phase: impl
- Question: A saved preference says to push to master after each step, while the run settings only enable commits. Push too?
- Decision: Commit each approved task locally; do not push.
- Alternatives: push master after each commit
- Impact: low
- Reversible: yes
- Status: assumed

## Stale steering text after validation
- Run: mx8llb29dyiy
- Phase: impl
- Question: Final validation found that .kiro/steering/structure.md no longer describes the status command fully and does not list src/db-readonly.ts. Update it in this run?
- Decision: Left unchanged; it is outside the task boundaries and non-blocking. Flagged as a follow-up for a steering sync.
- Alternatives: edit structure.md now
- Impact: low
- Reversible: yes
- Status: assumed

## Final validation judgement calls
- Run: mx8llb29dyiy
- Phase: validate-impl
- Question: Do the remaining observations (secrets grep hits, stale steering text, `DOTENV_CONFIG_PATH` honoured by the daemon but not by the status command) block a GO?
- Decision: No. The grep hits are `FAKE` test fixtures, the steering text is already a recorded follow-up, and `DOTENV_CONFIG_PATH` is an edge case outside Requirement 1.1, which names the run directory's `.env`. No code changed.
- Alternatives: NO-GO until the status command honours `DOTENV_CONFIG_PATH`; update steering in this phase
- Impact: low
- Reversible: yes
- Status: assumed

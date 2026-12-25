# Design: failing-chat-quarantine

## Overview
One table, one tracker module used by the three incremental syncs and the Signal and Telegram full syncs, a run option carried from `runPlatformSync`, and two read-only views (doctor, sync status). The daemon loop (`src/watch.ts`) and the `PlatformAdapter` interface do not change.

## The no-gap rule (binding)
A message can only be missed if some chat is never fetched over some time window. The account sync time `S` moves to the start of a run only when that run resolves. So:

1. A chat that is **not quarantined** and fails rejects the run: `S` does not move (PR #23).
2. A chat with a failure record has a **chat position** `P`. Every fetch of that chat reads from `min(S, P)`. `P` is set to the run's `since` on the first failure and only ever lowered by later failures (`P = min(P, since)`), so `P <= S` of every run that skipped or failed the chat.
3. A **quarantined** chat may be skipped by a run that resolves and moves `S` forward, because its `P` stays put: when the chat is fetched again it reads from `P`, which covers every window the skipping runs left out.
4. A record is removed only after a successful fetch by a run that read the record already in the **recovered** state (see "Races"), so no run that skipped the chat can be later than the last fetch that covered it.

Intermittent failure never quarantines: quarantine needs `N` consecutive failed runs (default 5) **and** `H` hours since the first failure of the streak (default 24). Any success resets the streak, and so does a pause longer than `H/2` between two attempts (the Mac asleep), so a few quick failures after a pause cannot meet `H` from a failure days ago. A run in which every attempted chat failed (two or more) is an account problem and counts toward nothing. Until then rule 1 applies. Even a wrong quarantine (for example a long outage of one chat) loses nothing: rule 3 still holds, and the chat is retried after the back-off.

## Full syncs (added 2026-12-25)
A full sync (first sync, `--force`, or a daemon cycle of an account without a sync time) logs a failed chat and goes on. It used to resolve without a trace of the failure, so `S` moved past the window that chat missed, and later incremental runs filtered it out. The Signal (Beeper backend) and Telegram full syncs now use the same tracker through `beginBackfillRun`:

1. A failed chat gets a record (same UPSERT, so it counts toward the streak and the thresholds) and the run **resolves**: `S` may move because `P` keeps the window (rule 2). The next incremental run reads the chat from `P`; if it still fails, that run rejects as usual.
2. `P` is the sync time from before the run, or `0` ("from the start") on a first sync and for a chat never read. Telegram uses the chat's own last good read (`chats.last_synced_at` of that account, now the start of the fetch instead of the end of the image work) when that is older. An existing older `P` always wins (`MIN`).
3. The run **rejects**, so `S` stays, when every attempted chat failed (two or more: an account problem, nothing recorded) or when a record could not be written. A rejected `--force` also skips the index rebuild that follows it, like any failed run.
4. With `KHIPU_QUARANTINE_AFTER_RUNS=0` the record is still written and still holds `P`; only the quarantine is off.
5. A chat read successfully ends its streak or quarantine, exactly like an incremental success. This is safe: a Signal full sync reads the whole history, and a Telegram one reads forward from the newest stored message, so both cover everything since `P` (nothing newer is stored while a chat fails or is quarantined). A Telegram dialog with nothing new since its last good read is not attempted and keeps its record.
6. A partial read must not pass for a complete one. Telegram stores a first read all or nothing (later reads go forward from the newest stored message). Signal does the same for a chat never read when the account already has a sync time; on a first sync it keeps what it read, because either `P = 0` or another full sync follows. An incremental run reads a Signal chat with `P = 0` with the full-history call, newest first and stored as it comes, so a chat with one unreadable old page still gets its new messages at every attempt (once quarantined, at every retry).

The tracker reads the previous sync time itself, so `PlatformAdapter.runBackfill`, `runPlatformSync` and the daemon cycle do not change.

## Table (schema module `failing-chat-quarantine`, 8th entry of SCHEMA_MODULES)
```sql
CREATE TABLE IF NOT EXISTS chat_sync_failures (
  platform             TEXT    NOT NULL,
  account              TEXT    NOT NULL,
  chat_external_id     TEXT    NOT NULL,
  chat_label           TEXT    NOT NULL,   -- what the logs and the doctor show
  consecutive_failures INTEGER NOT NULL,   -- 0 = recovered, kept one more success
  first_failed_at      INTEGER,            -- start of the current streak; null when recovered
  last_attempt_at      INTEGER NOT NULL,   -- last fetch attempt, for the retry back-off
  last_error           TEXT,               -- first line, cut to 200 characters
  since_at             INTEGER NOT NULL,   -- the chat position P
  quarantined_at       INTEGER,            -- null when not quarantined
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (platform, account, chat_external_id)
);
```
The key is the platform's chat id (`chats.external_id`), not `chats.id`, so the table has no foreign key and survives a chat row being rebuilt. DDL lives in `src/chat-quarantine-schema.ts`; the module imports only the better-sqlite3 type.

## Tracker (`src/platforms/chat-quarantine.ts`)
```ts
beginChatRun(platform, account, since: Date, deps?): ChatRun
interface ChatRun {
  plan(chatId): { skip: boolean; since: Date; retry: boolean }
  succeeded(chatId, fetchStartedAt: number): void
  failed(chatId, label, error, position?): void
  finish(): void   // throws ChatSyncFailedError for failures that still count
}
beginBackfillRun(platform, account, deps?): BackfillRun   // full sync: no plan(), see "Full syncs"
```
- `beginChatRun` reads a **snapshot** of the account's records once. Decisions in `plan` use the snapshot; writes are single statements.
- `plan`: no record => fetch from `since`. Record => fetch from `min(since, P)`. Quarantined and not due (`now - last_attempt_at < retryHours`) and no `--retry-quarantined` => skip (one summary line per run). With quarantine off (`afterRuns = 0`) a quarantined chat is fetched like any other.
- `succeeded`: snapshot record with failures > 0 or quarantined => UPDATE to recovered (`consecutive_failures = 0, first_failed_at = NULL, quarantined_at = NULL, since_at = fetchStartedAt`; safe because that fetch read from the old position). Snapshot record already recovered => DELETE where still recovered. No snapshot record => UPDATE a failing, non-quarantined record a concurrent run wrote to recovered, keeping `min(since_at, fetchStartedAt)`. A throwing write only logs: the messages are stored.
- `failed`: kept in memory until `finish`.
- `finish`: when two or more chats were attempted and all failed, the failures of non-quarantined chats are not written (account problem) and reject the run. Otherwise one UPSERT per failure: insert with count 1, `first_failed_at = now`, `since_at = since`; on conflict the streak continues (count + 1) unless the record was recovered or its last attempt is older than `H/2` (count 1, `first_failed_at = now`), `since_at = min(since_at, since)`, `last_attempt_at = now`, `last_error`, and `quarantined_at` set in the same statement when both thresholds are met. `RETURNING quarantined_at` tells the run whether the failure still counts. Then `failIfChatsFailed(platform, countedFailures)`; quarantined failures (new or retried) are logged, not thrown. A throwing write counts the failure.

### Settings
`KHIPU_QUARANTINE_AFTER_RUNS` (default 5, `0` disables), `KHIPU_QUARANTINE_AFTER_HOURS` (default 24), `KHIPU_QUARANTINE_RETRY_HOURS` (default 24). Read from the environment when the run begins; a missing or invalid value uses the default. Rationale: the daemon polls every 5 minutes, so 5 runs alone would quarantine a chat after 25 minutes of a flaky API; 24 hours makes a transient problem very unlikely to qualify, while bounding the frozen window to about a day.

### Run options
`runPlatformSync` parses `--retry-quarantined` and `--forget-quarantined` and runs the adapter inside `withChatRunOptions({ retryQuarantined }, fn)` (AsyncLocalStorage, like the ingest scope). The daemon calls adapters without it, so it uses the defaults (automatic retry after the back-off). `--forget-quarantined` deletes the account's quarantined and failing records before the run (recovered ones stay); a failing record can be an orphan whose chat no longer appears. `--retry-quarantined` with `--force` prints that it applies to incremental runs only.

## Adapter changes
- Signal and Facebook `runIncrementalImpl`: `plan` per chat (skip, or `listNewChatMessages(chat.id, plan.since)`), `succeeded` after the messages are stored, `failed` in the catch, `finish` at the end in place of `failIfChatsFailed`.
- Telegram `syncIncrementalImpl`: the dialog date filter uses the chat's planned since (a quarantined chat's position may be older than `S`); the message filters use it too; `succeeded` right after `fetched = true` (image or embedding failures lose nothing, as in PR #23).
- `upsertChat` still runs for a skipped chat, so its name stays current.

## Races (daemon cycle and one-shot sync at the same time; no lock exists between them)
- Lost increments: none, each write is one statement. Two runs failing the same chat count twice; the 24 h floor keeps that from quarantining early.
- Run Y skips quarantined chat A (snapshot before the recovery) while run X recovers A: X's fetch may end before Y's start time `t_y`, which becomes `S`. A is now "recovered" with `P` = start of X's fetch, so the next run reads A from `P < t_y`: covered. The record is deleted only by a run whose snapshot already saw it recovered, which started after X's update and so after Y read its snapshot; its fetch therefore ends after `t_y`.
- Run Y quarantines A at its end while run X already reset A: Y's upsert sees a recovered record, starts a new streak at 1 and the run rejects as usual.
- `sync_state` can move backward when two runs finish out of order (pre-existing, `INSERT OR REPLACE`): that only re-reads more.

## Views
- `ArchiveFreshnessReader.chatQuarantine?(platform, account)` returns the records (empty when the table does not exist).
- `checkQuarantine(accounts, reader, now)` in `src/doctor/archive-checks.ts`: warn per account with quarantined chats (fix: `node bin/khipu sync <platform>@<account> --retry-quarantined`, or `--forget-quarantined` when the chat is gone), info per account with failing chats, and a separate info (fix: forget) for failing chats whose last attempt is older than the recorded sync time (no run tried them since). A read failure is its own warning. Chat labels are local archive data printed only to the local terminal; errors go through the doctor's `sanitizeLogMessage`.
- `renderSyncStatus` gets an optional quarantine count getter and appends `  [N chat(s) quarantined]`.

## Testing
Temp in-memory archives and stub clients only, no real sync:
- tracker: intermittent failures over 3 days never quarantine; 5 failures in 1 h do not; 5 failures over 24 h do; skip, back-off retry, forced retry, failed retry keeps `P`, success recovers then deletes, disabled with 0, concurrent snapshots.
- Signal through `runPlatformSync` with a fake clock: sync time frozen during the streak, moves once quarantined, recovered chat fetched from its old position.
- Telegram: the quarantined dialog is skipped; on retry the dialog date filter and message filter use the chat position.
- Full syncs (`tests/backfill-failures.test.ts`), Signal and Telegram, through both writers of the sync time: a chat that fails, then an incremental run that reads the window; all chats failing; a record that cannot be written; quarantine off; a quarantined chat read by a full sync; partial reads; no duplicates.
- Schema: registry order, idempotent, an archive created before this spec gains the table with its data intact.
- Doctor and status rendering, and an archive without the table.

## Known limits (not changed here)
- The full sync of the Beeper Facebook backend does not use the tracker: a chat that fails there is not recorded (that adapter is going away).
- After a failed `--force`, a chat read before is retried from the previous sync time, not from the start: what a sync older than the 2026-12-25 fix lost before that time needs another `--force` (Telegram retries from the chat's last good read, so it recovers this).
- "From the start" on Telegram means what a first sync reads: the newest 200 messages.
- After `--forget-quarantined` on Telegram, `--force` recovers the missed window only while nothing newer of that chat is stored: Telegram syncs read forward from the newest stored message.
- After a full sync recorded a failure, the doctor says the chat keeps the sync time from moving; that is true from the next incremental run on, if the chat still fails.
- Failures are written when the run ends, so a full sync that dies part way records nothing. Nothing is lost: the sync time did not move.
- Two broken chats that are the only ones attempted in a run look like an account problem, so they are never quarantined (Telegram only attempts dialogs with new messages). The #23 behavior applies to them.
- Retries of quarantined chats are not spread out, and messages a recovered chat missed arrive as live events. That includes the whole history of a chat that failed in a first sync; triage skips messages older than its maximum age.

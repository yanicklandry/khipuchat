# Requirements: failing-chat-quarantine

## Introduction
Telegram, Signal and Facebook incremental syncs reject the run when a chat fails, so the account's sync time stays put and the next run retries the chat without a gap (PR #23). A chat that fails on every run then freezes its account's sync time. This spec quarantines such a chat, keeps a per-chat sync position so it loses nothing, and tells the owner.

Terms:
- **Run**: one incremental sync of one platform account (a daemon cycle or a one-shot `khipu sync <platform>`).
- **Full sync** (added 2026-12-25): a first sync or a `--force` re-read. Requirements 1, 2.2 to 2.5, 3.1, 3.3, 4.3 and 4.4 also apply to the Signal and Telegram full syncs, with two differences: a recorded failure does not reject the run, and the position is 0 for a chat never read. See "Full syncs" in design.md.
- **Account sync time**: `sync_state.last_synced_at`, the `since` of the next incremental run.
- **Chat position**: the time from which a chat with a failure record must be re-read (`since_at`).
- **Quarantine thresholds**: at least `KHIPU_QUARANTINE_AFTER_RUNS` consecutive failed runs (default 5) AND at least `KHIPU_QUARANTINE_AFTER_HOURS` hours since the first failure of the streak (default 24).

## Requirement 1: count consecutive failures per chat
1.1 When a chat's messages cannot be fetched and stored in a run, the system shall record the failure for that chat (platform, account, chat id) in the archive, increment its consecutive failure count and keep the first failure time of the streak.
1.2 When a chat is fetched and stored successfully, the system shall end its failure streak (count back to 0), also when the record was written by a concurrent run. A failed write of that bookkeeping shall only be logged.
1.3 A run that does not attempt a chat (Telegram skips dialogs with no message since the account sync time) shall not change that chat's record.
1.4 Counters shall be updated with single SQL statements, so a daemon cycle and a one-shot `khipu sync` updating the same chat never lose an update.

## Requirement 2: no gap for chats that fail only sometimes
2.1 While a chat is not quarantined, its failure shall still reject the run with `ChatSyncFailedError`, so the account sync time does not advance (unchanged PR #23 rule).
2.2 A chat shall be quarantined only when both thresholds are met; a chat whose failures are broken by a success shall start a new streak, so intermittent failure never quarantines it.
2.3 Setting `KHIPU_QUARANTINE_AFTER_RUNS=0` shall disable quarantine (PR #23 behavior): no new quarantine, and chats quarantined earlier are fetched again and their failures reject the run.
2.4 A run in which every attempted chat failed (two or more) is an account problem: it shall reject as usual and count toward no quarantine.
2.5 A failure whose previous attempt is older than half of `KHIPU_QUARANTINE_AFTER_HOURS` (the Mac asleep, the daemon stopped) shall start a new streak.

## Requirement 3: quarantine
3.1 When a failure brings a chat to both thresholds, the system shall mark it quarantined; that failure shall no longer reject the run, so the account sync time can advance.
3.2 While a chat is quarantined, later runs shall skip it (no fetch) and resolve, unless it is due for a retry (Requirement 4).
3.3 The chat position shall be the earliest `since` of every run in which the chat failed, and shall not move while the chat is quarantined.
3.4 When a chat with a failure record is fetched, the system shall fetch it from the earlier of the account sync time and its chat position (on Telegram this also applies to the dialog date filter and the message date filter), so a recovered chat gets the messages it missed.

## Requirement 4: retry and release
4.1 A quarantined chat shall be retried automatically once its last attempt is at least `KHIPU_QUARANTINE_RETRY_HOURS` old (default 24).
4.2 `khipu sync <platform>[@account] --retry-quarantined` shall retry every quarantined chat of the synced accounts in that run, whatever the back-off.
4.3 A retry that fails shall keep the chat quarantined and its chat position, update its last attempt and error, and not reject the run.
4.4 A retry that succeeds shall end the quarantine. The record shall stay one more successful fetch with its chat position set to the start of the recovering fetch, so a run that skipped the chat concurrently cannot leave a gap; the next success removes it.
4.5 `khipu sync <platform>[@account] --forget-quarantined` shall delete the quarantined and failing records of the synced accounts before the run (recovered records stay), print how many, and say that their missed windows are given up.

## Requirement 5: surface it
5.1 `khipu doctor` shall report a warning per account with quarantined chats: how many, the chats (label, failing since, last error, cut to a short line) and the fix (`--retry-quarantined`, or `--forget-quarantined` for a chat that is gone).
5.2 `khipu doctor` shall report an info line per account with chats that are failing but not yet quarantined, with the rule that will quarantine them, and a separate info line (with the forget command) for failing chats that no sync has tried since the last recorded sync. A failure to read the records shall be its own finding.
5.3 `khipu sync` (status) shall append `[N chat(s) quarantined, see khipu doctor]` to an account with quarantined chats.
5.4 Doctor and status shall still work on an archive without the new table (read as "none").
5.5 Every sync run that skips quarantined chats shall log one summary line naming them (at most five) and the retry command.

## Requirement 6: storage
6.1 The table shall be created through the schema registry as a DDL-only module, appended after action-runner (D15 order kept), with only idempotent `CREATE ... IF NOT EXISTS` statements.
6.2 Opening an existing archive shall add the table without touching other data; opening it twice shall change nothing.
6.3 Times are unix seconds (D8).

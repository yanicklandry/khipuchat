# Brief: failing-chat-quarantine

Follow-up left open by PR #23 (message-events prerequisite, owner option (a)).

## Problem
Since PR #23, when one chat fails, the Telegram, Signal and Facebook incremental syncs finish the other chats and then reject (`ChatSyncFailedError`), so the account's sync time does not move. That prevents gaps for chats that fail now and then. But a chat that fails on every run (deleted, banned, permanently inaccessible) freezes its account's sync time forever: every cycle re-reads a growing window, and `khipu doctor` only warns that the sync time is stale.

## Goal
After a chat has failed enough consecutive runs, quarantine it: later runs skip it, so the account's sync time advances again. Keep the chat's own sync position where it was, so the chat gets its missed window when it recovers. Record the quarantine durably, show it in `khipu doctor` and `khipu sync`, retry it automatically after a back-off, and let the owner retry it now or forget it.

## Scope
- Telegram, Signal and Facebook incremental syncs (the three that use `failIfChatsFailed`).
- One new table through the schema registry, last in the D15 order.
- `khipu sync <platform>[@account] --retry-quarantined` and `--forget-quarantined`.
- Doctor and sync status lines.

Out of scope: backfill paths (`--force`), other platforms, the daemon loop itself (`src/watch.ts` is unchanged).

Approved for implementation by the lane brief (owner asked for this to run without questions), 2026-12-15.

# Implementation Plan

- [x] 1. Storage and tracker
- [x] 1.1 Schema module and registry entry
  - `src/chat-quarantine-schema.ts` (`applyChatQuarantineSchema`), 8th entry `failing-chat-quarantine` in `SCHEMA_MODULES`, registry comment updated.
  - Done when the registry test lists it last, applying twice changes nothing, and an archive created without the table gains it with its messages intact.
  - _Requirements: 6.1, 6.2, 6.3_
- [x] 1.2 Tracker and run options
  - `src/platforms/chat-quarantine.ts`: settings, `withChatRunOptions`, `beginChatRun` (`plan`, `succeeded`, `failed`, `finish`), `forgetQuarantined`, `listChatFailures`.
  - Done when tests cover intermittent failures, both thresholds, skip, back-off retry, forced retry, failed retry, recovery then delete, disabled, and two concurrent runs.
  - _Requirements: 1.1 to 1.4, 2.1 to 2.3, 3.1 to 3.3, 4.1, 4.3, 4.4, 5.5_

- [x] 2. Adapters and CLI
- [x] 2.1 (P) Signal and Facebook incremental syncs use the tracker
  - _Requirements: 3.4_
- [x] 2.2 (P) Telegram incremental sync uses the tracker (dialog date filter and message filters on the chat position)
  - _Requirements: 3.4_
- [x] 2.3 `runPlatformSync` parses `--retry-quarantined` and `--forget-quarantined`; `khipu sync --help` lists them
  - Done when an end-to-end Signal test through `runPlatformSync` shows the sync time frozen during the streak, moving once quarantined, and the recovered chat read from its old position.
  - _Requirements: 4.2, 4.5_

- [x] 3. Views
- [x] 3.1 (P) Doctor quarantine check
  - _Requirements: 5.1, 5.2, 5.4_
- [x] 3.2 (P) Sync status suffix
  - _Requirements: 5.3, 5.4_

- [x] 4. Docs: README sync section and the message-events revision note

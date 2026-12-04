# Requirements Document

## Project Description (Input)
Zalo history import: tolerate a slow first launch after a Zalo PC update.

### Who has the problem
A khipuchat user who runs `khipu import zalo-history`, in particular for the first time after Zalo PC has auto-updated.

### Current situation
- That first run can fail with "store module ... did not resolve ... needs updating".
- The module id was still valid: the store simply loaded slower than the probe window of about 60 s (30 tries x 2 s). A plain re-run works.
- The message wrongly implies that the module map is broken.
- Seen on 2026-11-13, right after Zalo PC updated to 26.11.10.
- The readiness probe uses a fixed `readyTries` count.

### What should change
- The probe waits long enough for a first launch after an update (longer or adaptive window, with progress output).
- When the probe does time out, the message says that the Zalo store may still be loading and to retry. This is reported separately from a real "module map needs updating" failure.

### Scope
- The zalo-history CDP readiness probe and its error messages (`src/platforms/zalo/history/`).
- Tests for the timeout message and for the distinction between slow load and unresolved module.

### Constraints
- The import stays idempotent (re-runs add 0 messages).
- The wait stays bounded: the import never hangs forever.

## Requirements
<!-- Will be generated in /kiro-spec-requirements phase -->

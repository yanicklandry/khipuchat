# Zalo history import: tolerate a slow first launch after a Zalo PC update

## Problem
The first `khipu import zalo-history` after Zalo PC auto-updates can fail with "store module ... did not resolve ... needs updating". The module id was still valid: the store simply loaded slower than the ~60 s probe window (30 tries x 2 s). A plain re-run works. The message wrongly implies the module map is broken.

## Current State
Seen on 2026-11-13 right after Zalo PC updated to 26.11.10. The ready probe uses a fixed `readyTries` count.

## Desired Outcome
The probe waits long enough for a first launch after an update (longer or adaptive window, with progress output), and when it does time out the message says the Zalo store may still be loading and to retry, separately from a real "module map needs updating" failure.

## Scope
- The zalo-history CDP readiness probe and its error messages (`src/platforms/zalo/history/`).
- Tests for the timeout message and the distinction between slow load and unresolved module.

## Constraints
- Keep the import idempotent (re-runs add 0 messages).
- Do not hang forever: the window stays bounded.

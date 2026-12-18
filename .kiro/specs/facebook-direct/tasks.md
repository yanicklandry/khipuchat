# Implementation Plan

- [x] 1. Foundation: sidecar and backend selection
- [x] 1.1 Build the fbbridge Go sidecar
  - Go program on mautrix-meta `messagix` + `whatsmeow`: `login` (cookie file, session check, one E2EE device registration), `run` (one long-lived read-only connection, NDJSON spool, image download, status file, exit 3 on a permanent session error), `status`.
  - Source, tests, `build.sh`, AGPL LICENSE and README committed; no binary (`bin/` ignored).
  - Observable completion: `go vet` and `go test` pass; `build.sh` produces `bin/fbbridge`.
  - _Requirements: 3.1, 3.2, 3.3, 3.4, 4.1, 7.1, 7.2, 7.3, 7.4, 7.5_
  - _Boundary: tools/fbbridge_

- [x] 1.2 Add the FACEBOOK_BACKEND selector
  - Import-free `backend-select.ts` (`beeper` default, `direct`), `backend.ts` returning the factory; the Facebook sync entry and the watch daemon use it; the capability gate and the legacy registry treat `direct` as configured without a Beeper token.
  - Observable completion: unit tests show default `beeper`, `direct` selected case-insensitively, facebook configured with only `FACEBOOK_BACKEND=direct`, and a `default` account synthesized.
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5_
  - _Boundary: backend_
  - _Depends: 2.3_

- [x] 2. Core: direct backend
- [x] 2.1 (P) Spool reader and offset store
  - Read complete lines from a byte offset, skip unreadable or unknown-version lines with a count, restart from 0 when the file shrank; offset file per state dir written atomically 0600.
  - Observable completion: unit tests cover a trailing partial line, a bad line, an unknown version and a shrunk file.
  - _Requirements: 4.2, 4.6, 5.1_
  - _Boundary: direct/spool_

- [x] 2.2 (P) Pure record mapping and the chat-name rule
  - Map thread, contact and message records to chats and messages (private/group, direction, reply, text/image/other); never replace a stored real name with a bare id; 1:1 chats fall back to the contact name.
  - Observable completion: unit tests over synthetic records.
  - _Requirements: 4.1, 4.4_
  - _Boundary: direct/mapping_

- [x] 2.3 Direct adapter
  - `createFacebookDirectAdapter`: state dir per account, not-signed-in and stopped-bridge messages, ingest from the offset, images through `storeMedia` + OCR, embeddings for touched chats, offset saved only after success; no network.
  - Observable completion: integration test against a fixture spool and an in-memory archive: incremental reads, no duplicates on re-read, a DB failure keeps the offset, missing image file archives the message without media, an empty spool writes nothing.
  - _Requirements: 4.2, 4.3, 4.5, 4.7, 5.1, 5.2, 7.6_
  - _Boundary: direct/sync_
  - _Depends: 2.1, 2.2_

- [x] 2.4 Sign-in and status commands
  - `khipu facebook login [--account a] --cookies FILE` spawns `fbbridge login` with the account's state dir; `khipu facebook status` prints each account's state; a missing binary prints the build command.
  - Observable completion: unit tests with an injected spawner and a missing binary.
  - _Requirements: 3.1, 3.5_
  - _Boundary: direct/login_
  - _Depends: 2.3_

- [x] 3. Core: export importer
- [x] 3.1 (P) Export parsing
  - Pure parser for the DYI shape and the secure-storage shape, mojibake repair, owner detection (`--me`, profile file, or the participant common to every conversation), stable message ids.
  - Observable completion: unit tests with synthetic JSON in both shapes, accented text and emoji repaired.
  - _Requirements: 2.1, 2.2, 2.3_
  - _Boundary: export/parse_

- [x] 3.2 Export source and importer
  - Folder and zip sources (zip read in place), conversation discovery across inbox, archived, filtered, message request and cutover folders and the secure-storage export, photo storage with OCR, idempotent writes, per-file skip counts, summary without content, `khipu import facebook-export` with `--account` and `--me`.
  - Observable completion: integration tests import a synthetic folder and a synthetic zip twice with no duplicates and correct counts.
  - _Requirements: 2.1, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9_
  - _Boundary: export/importer_
  - _Depends: 3.1_

- [x] 4. Integration
- [x] 4.1 Doctor checks
  - When the direct backend is selected: per account, bridge built, signed in, last state; error for logged-out/checkpoint with the fix command; warning when the status is older than the stale limit while running; no secrets or content.
  - Observable completion: unit tests for each finding.
  - _Requirements: 6.1, 6.2, 6.3, 6.4_
  - _Boundary: doctor_
  - _Depends: 2.3_

- [x] 4.2 CLI routing, env example, docs
  - `khipu` routes and help for `import facebook-export` and `facebook login|status`; `.env.example` entries; README section with the owner's exact steps and the risk statement; steering tech.md updated.
  - Observable completion: router unit tests; docs reviewed for synthetic data only.
  - _Requirements: 8.1, 8.2, 8.3_
  - _Depends: 2.4, 3.2_

- [x] 4.3 Full validation
  - Typecheck, full vitest suite, `go test`, CI Go job if it builds on GitHub Actions.
  - Observable completion: all green.
  - _Requirements: 1.2, 4.3_
  - _Depends: 4.1, 4.2_

## Implementation Notes
- Fast-track: the owner pre-approved requirements, design and tasks for the 2026-12-17 unattended run.
- Live sign-in and the first real run are owner gates; no test contacts Facebook.
- Implementation ran in manual mode with inline review in the main context (the session already held the full research and design context); the independent read is the lane's adversarial review subagent on the PR diff.
- `unzipper` was only an optional transitive dependency; it is now a direct dependency (same version), with local typings in `src/types/unzipper.d.ts`.
- fbbridge writes `status.json` every 10 minutes while running (heartbeat), so `khipu doctor` can warn after 30 minutes without one.
- Requirement 2.8 was narrowed to "no request to any Facebook or Meta server": the shared OCR engine may fetch its language file once, as on every platform.
- 2026-12-18 (fix/fbbridge-limits): two known limits fixed after the spec was done; neither was a task. The spool is now rotated: segments under `spool/` (8 MiB each), the adapter deletes a segment once its saved position is past it, and a legacy `spool.ndjson` still ingests (as segment 0). Image downloads left the event handlers: a bounded worker pool writes a `media` record after the message (written at once with `images_pending`). Spool contract and flows updated in design.md and `tools/fbbridge/README.md`; Go and vitest tests cover rotation, crashes between write, rotate and ingest, the legacy file and a slow download.

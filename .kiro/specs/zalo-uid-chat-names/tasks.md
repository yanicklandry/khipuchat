# Implementation Plan

- [x] 1. Foundation: lookup, storage and index building blocks
- [x] 1.1 (P) Add profile lookup to the Zalo client port
  - Request profiles for one batch of uids through the already logged-in session, with no new login, setting or other destination
  - Turn the raw response into profiles for requested uids only: accept suffixed or bare keys, tolerate a missing or unexpected identifier, ignore the unchanged list, return nothing for malformed input
  - Pass name fields through as text or empty, and let transport errors surface to the caller (no retry or timeout here)
  - Extend the simulated client used by existing sync tests so it records lookup calls and returns no profiles by default
  - Keep the client module within the 200-line limit, moving QR login out only if needed
  - Done when parser tests with simulated responses pass in a new name-resolution test file, and type check and existing Zalo tests pass without loading zca-js
  - _Boundary: UserInfoParser, ZaloClient port_
  - _Requirements: 1.2, 1.4, 5.1, 6.1_

- [x] 1.2 (P) Add chat name reads and a name-only rename to the shared database layer
  - Read the stored name of one chat identified by platform, account and external id
  - List chats of one platform, account and type whose name equals their external id, in stable order
  - Rename a chat by changing its name only, leaving identity, account, message count and messages untouched; no schema change
  - Done when in-memory database tests in their own test file show that other accounts, platforms, groups and named chats are not listed, and that a rename alters nothing but the name
  - _Boundary: ChatNameStore_
  - _Requirements: 1.1, 1.6, 1.7, 4.2_

- [x] 1.3 (P) Add re-embedding of given chats in the search index
  - Rebuild each chat's vector from its current name and recent snippets, using the same input format as new chat indexing, whether or not a vector already exists
  - On a failure for one chat, keep its previous vector, record it as failed and continue with the others
  - Done when tests in their own test file, with the local embedder mocked, show a vector replaced using the new name and a failing chat reported while the rest succeed
  - _Boundary: ChatReembedder_
  - _Requirements: 4.3, 4.4_

- [x] 2. Core: name rules and resolution
- [x] 2.1 Define the rules for what counts as a real name
  - Treat blank values and the contact's own uid as no name
  - Prefer the display name, otherwise the Zalo profile name, trimmed
  - Choose the name for a live chat write: a real candidate, else the stored name, else the uid as placeholder
  - Done when tests cover each preference and fallback case, including that a stored real name is never replaced by a uid or an absent candidate
  - _Boundary: NameRules_
  - _Depends: 1.1, 1.2_
  - _Requirements: 1.3, 1.4, 2.1, 2.2, 6.1_

- [x] 2.2 Resolve all uid-named direct chats of one account
  - Detect candidates across the whole archive for the synced account; make no request when there are none
  - Look up in strictly sequential batches of at most 20 (size clamped to 1..20) with a pause between batches (default 1500 ms) and a per-request timeout (default 15000 ms), each contact once per run
  - Rename chats that get a real name; leave the rest uid-named so a later run picks them up again
  - Isolate every failure (rejection, timeout, database error) so resolution never throws; log failed batches (error text stripped of uids and names), and separately log a successful batch with no matching profiles, using counts only
  - Provide a never-failing list of currently uid-named chat ids, and a one-line report of renamed, remaining and failed lookups that counts chats named by capture and is empty when there was nothing to resolve
  - Done when simulated-response tests show 45 candidates sent as 20, 20, 5 with two pauses, a rejected and a timed-out batch leaving only their chats unchanged, correct report counts for all, partial, failed and none cases, and out-of-scope chats never requested
  - _Boundary: NameResolver_
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 3.1, 3.2, 3.3, 3.4, 3.5, 4.1, 6.1_

- [x] 3. Integration: wire into the Zalo sync
- [x] 3.1 Protect real names during live capture
  - First move the pure chat and message mapping out of the sync module unchanged, still exposing it from the sync module so the history importer and tests are unaffected
  - Apply the name choice rule to both chat writes: friend seeding and the first message of an unseen thread
  - Never offer the logged-in user's name for an outgoing message
  - Done when capture tests show a uid-only friend entry keeps a stored real name, an outgoing first message creates the chat under the uid, an incoming sender name still names a new chat, and existing Zalo and history tests pass unchanged
  - _Boundary: ZaloMapping, CaptureIntegration_
  - _Depends: 2.1_
  - _Requirements: 2.1, 2.2_

- [x] 3.2 Run name resolution, re-indexing and reporting inside every sync
  - Note the uid-named chats before friend seeding; after the listener stops, count those capture itself named, then resolve the rest, guarded so the sync always completes
  - When the chat index is enabled, re-embed chats renamed by either route before the existing touched-chat embedding, logging each failed chat id while keeping its new name
  - Log the name report with the capture summary, with no names or uids in logs
  - Cover full and incremental sync through the shared capture path, with no new command or configuration; allow tests to disable pauses
  - Keep the sync module within the 200-line limit, moving the post-capture name step into a small adapter helper if needed
  - Done when a simulated incremental run renames a pre-seeded uid-named chat that received no message and logs renamed and remaining counts, and type check passes
  - _Boundary: CaptureIntegration_
  - _Depends: 1.3, 2.2_
  - _Requirements: 1.1, 1.2, 3.4, 4.1, 4.3, 4.4, 5.1, 5.2_

- [ ] 4. Validation
- [x] 4.1 Verify resolution end to end through full and incremental sync
  - A renamed chat keeps its id, account, message count and messages
  - A failed lookup is requested again on the next run and then renamed
  - With every lookup failing, all captured messages are stored and the run succeeds
  - A new thread whose first message is outgoing is named by lookup in the same run
  - A batch with no matching profile logs its line and changes nothing; no name report appears when no chat is uid-named
  - Done when these capture-level tests pass against the simulated client with no connection to Zalo
  - _Requirements: 1.4, 1.5, 1.6, 2.2, 3.4, 3.5, 4.1, 6.1_

- [ ] 4.2 Verify search index, query surfaces and regressions
  - Already indexed chats named by capture (friend name, sender name) are counted, re-embedded and not looked up; lookup renames are re-embedded too
  - An embedding failure during sync keeps the new name, is logged, and the run succeeds while other chats are re-embedded
  - After a rename, the shared chat listing and find-by-name handlers used by MCP, CLI and web return the new name
  - Confirm the existing history importer tests for replacing a uid with a real name and keeping an existing name pass unchanged
  - Done when the new tests, the full test suite and the type check pass under Node 24
  - _Requirements: 2.3, 2.4, 4.1, 4.2, 4.3, 4.4, 6.1_

## Implementation Notes
- Capture-level name tests live in tests/zalo-capture-names.test.ts and tests/zalo-capture-resolution.test.ts (own fake clients), not in tests/zalo.test.ts; the post-capture step is in src/platforms/zalo/name-step.ts.
- On a heavily loaded machine the full npm test shows timeouts in spawn/e2e files (mcp-spawn, khipu-e2e, sync-agent); rerun those files alone before treating them as regressions.

# Implementation Plan

> Task 4 is a manual release gate: only a person with a real Zalo PC runs it. Until it is recorded, the feature is not reported as verified.

- [x] 1. Add the "store not ready" timeout outcome and its operator message (integration of shared types and operator messages)
  - Introduce the timeout error (Zalo PC version or unknown, waited time, last pending state) and the progress event shape in the shared types
  - Operator message: the store did not finish loading within N seconds and may still be loading, which can take longer on the first launch after an update; nothing was imported; re-run; if re-runs keep failing this way, the importer may need updating
  - Leave the "importer needs updating" message unchanged, with no retry advice
  - Done: CLI tests show the timeout message has the required phrases, the version or "unknown" and the seconds, and never says the version is unsupported or that the importer definitely needs updating; the unsupported-build message carries no re-run advice; the type check passes
  - _Boundary: Shared types, OperatorMessages_
  - _Requirements: 3.1, 3.2, 3.3, 3.4, 4.3, 5.3_

- [x] 2. Build the waiting and readiness-check building blocks
- [x] 2.1 Bounded wait with progress and interrupt
  - Generic wait that runs a check repeatedly until ready or failed, with 2 s pacing, a time budget, exactly one final check at the budget and never two checks in flight
  - A failed check ends the wait at once with no further pause; an unexpected error thrown by the check rejects the wait (not turned into a failed outcome) after timers and listeners are cleared
  - Progress from its own timer (first at 10 s, then every 30 s), also during a slow check, and none after the wait ends
  - An interrupt ends the wait at once during a check or a pause; an already-interrupted wait runs no check; no timer or listener survives
  - Done: fake-timer tests cover ready at 95 s, timeout at 180 s with the final-check rule, cadence with a 40 s check, silence when ready at 9 s, the interrupt cases, the immediate failure and the thrown error
  - _Boundary: ReadyWait_
  - _Requirements: 1.1, 1.2, 1.3, 1.5, 2.1, 2.2, 2.3, 5.3_

- [x] 2.2 Side-effect-free store check, answer classification, wait policy and progress wording
  - New standalone store-probe module; the existing reader is switched over in 3.1
  - The check pushes nothing before the page loader boots, never requires the store module, and reports ready only when the app itself has loaded it with all read functions; it stays read-only
  - Classify every answer and connection failure as ready, pending or failed per the design table
  - The classification takes the Zalo PC version and builds the unrecognised-shape error itself for undecodable answers and missing pieces, keeping today's detail text for undecodable answers; the other reads keep the reader's existing classification
  - Define the 180 s wait policy and the two progress line wordings
  - Add a simulated webpack 4 page fixture
  - Done: tests against the fixture show no new entry before boot, no store module cached by the check, and a later app load turning the check ready; classification and wording tests pass
  - _Boundary: StoreProbe_
  - _Requirements: 1.1, 1.4, 2.1, 2.2, 4.1, 4.2, 5.3_

- [x] 3. Integrate the new wait into the import
- [x] 3.1 Store reader waits through the new building blocks
  - Replace the old probe and fixed-count retry with the bounded wait over the new check; accept optional interrupt and progress hooks
  - Map the ways a wait ends: success, immediate failure, interrupted, protocol error at the deadline keeps the attach failure, otherwise store-not-ready with version, waited time and last state
  - Rename the retry option so it applies to login polling only, default 30 unchanged; update it by hand in existing tests, since the type check will not flag the old name there
  - Keep the reader under 200 lines
  - Done: reader tests with fake timers show a late store succeeding, the timeout, a missing function failing after one check, a hung check and a lost connection each returning after one check, protocol versus renderer exception at the deadline, an interrupt mid-wait returning interrupted, progress events reaching the supplied hook, and login giving up after 30 tries; the read-only guarantee test passes
  - _Boundary: StoreProbe_
  - _Requirements: 1.1, 1.2, 1.4, 1.5, 1.6, 2.1, 2.2, 3.2, 4.1, 4.2, 5.3_

- [x] 3.2 Connect interrupt and progress output to the import run, and describe the timeout in the README
  - Readiness passes the interrupt signal to the store wait and prints each progress event; the order of readiness steps is unchanged
  - The importer grows by at most 2 lines
  - The README "Zalo history import" section describes the timeout and its retry advice, without claiming a verified root cause for the 2026-11-13 failure
  - Done: importer tests show that a timeout writes no messages, leaves the account link untouched, closes and reopens Zalo PC and exits non-zero; progress lines appear; an interrupt during the wait reports interrupted and reopens Zalo PC; a re-run after a timeout imports as a first run and a further run adds 0; the README states the new behaviour; the full test suite (`npm test`, Node 24) and the type check pass
  - _Boundary: ReadinessWiring, Docs_
  - _Requirements: 1.5, 2.1, 2.2, 3.1, 3.3, 3.5, 5.1, 5.2, 5.3_

- [x] 4. Manual verification on a real Zalo PC (release gate, run by a person): closed by owner decision 2026-12-25, **NOT performed**
  - Logged in: a normal run passes readiness; a run started right after Zalo PC launches waits, prints progress and continues
  - Logged out: confirm the app loads the store by itself, so the run reports "not logged in" no slower than before
  - Done: a person records both results here; a failure reopens the design
  - _Depends: 3.2_
  - _Requirements: 1.2, 1.6, 2.1_
  - _Closed (owner decision, 2026-12-25): neither check was run and no result exists. It cannot be done: Zalo PC 26.12.10 and later refuse the debugging port the import needs_

## Implementation Notes

- 2026-12-25: the owner closed this spec. Task 4 is ticked to close it, not because it passed: the manual check on a real Zalo PC was **NOT performed**. Zalo PC 26.12.10 and later refuse the debugging port `khipu import zalo-history` needs (the import now stops without touching the app, see `src/platforms/zalo/history/app-control.ts`), so neither the slow first launch nor the logged-out case can be observed. Requirements 1.2, 1.6 and 2.1 stay covered by automated tests only. `spec.json` still reads `MANUAL_VERIFY_REQUIRED`.

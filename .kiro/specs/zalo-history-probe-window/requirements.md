# Requirements Document

## Introduction
A khipuchat user running `khipu import zalo-history` right after Zalo PC has auto-updated can see the import fail because Zalo PC's message store took longer to load than the importer was willing to wait (about 60 seconds). The failure message says the importer needs updating, although a plain re-run succeeds. This was observed on 2026-11-13 with Zalo PC 26.11.10.

This feature makes the importer wait longer for the store, show that it is waiting, and report a wait that ran out differently from a Zalo PC build the importer really does not support.

In this document, "the store" is the part of Zalo PC that the importer reads history from. The store is "available" once the importer can reach it.

## Boundary Context
- **In scope**: How long the importer waits for the store to become available after Zalo PC starts; progress output during that wait; the message and outcome when the wait runs out; keeping that outcome distinct from an unsupported Zalo PC build; the README text describing these failures; automated tests for the timeout message and the distinction.
- **Out of scope**: Automatically retrying or restarting the whole import; a user option to change the waiting time; waits for locating, quitting, launching or attaching to Zalo PC; how long the importer waits for a logged-in user; reading, paging and ingesting messages; finding the store again if a Zalo PC update really has moved it.
- **Adjacent expectations**: The `zalo-full-history` behavior stays in force: nothing is written before the readiness check passes, Zalo PC is reopened normally afterwards, and an unrecognised data shape stops the import with an "importer needs updating" message. This feature narrows only one case: a store that never became available within the waiting time is no longer reported as definitely unsupported.

## Requirements

### Requirement 1: Bounded wait for a slow store
**Objective:** As a khipuchat user, I want the importer to wait long enough for the first launch after a Zalo PC update, so that I do not have to re-run it by hand.

#### Acceptance Criteria
1. While the store is not yet available, the Zalo History Importer shall keep checking for it for at least 180 seconds before giving up.
2. When the store becomes available within the waiting time, the Zalo History Importer shall continue the import without further waiting and without operator action.
3. The Zalo History Importer shall stop waiting for the store no later than 180 seconds after the wait began, apart from completing a single check already under way.
4. If a single check of Zalo PC hangs until its own time limit, or the connection to Zalo PC is lost, then the Zalo History Importer shall stop at once and report that failure instead of waiting out the remaining time.
5. When the operator interrupts the import during the wait, the Zalo History Importer shall stop waiting within 5 seconds, report the interruption, and reopen Zalo PC normally.
6. When Zalo PC is not logged in and the store is available, the Zalo History Importer shall take no longer to report "not logged in" than it did before this feature.

### Requirement 2: Progress while waiting
**Objective:** As a khipuchat user, I want to see that the importer is still waiting, so that I do not mistake a slow launch for a hang and interrupt it.

#### Acceptance Criteria
1. If the store is still not available 10 seconds after the wait began, then the Zalo History Importer shall print a line saying it is waiting for Zalo PC to finish loading, and that this can take longer on the first launch after an update.
2. While the wait continues after that first line, the Zalo History Importer shall print a progress line at least every 30 seconds showing the time waited and the maximum waiting time.
3. When the store becomes available within 10 seconds, the Zalo History Importer shall print no waiting lines.

### Requirement 3: Timeout reported as a possibly slow load
**Objective:** As a khipuchat user, I want a timeout to tell me to retry, so that I do not conclude the importer is broken when Zalo PC was only slow.

#### Acceptance Criteria
1. If the store has not become available when the waiting time runs out, then the Zalo History Importer shall report that the Zalo PC store may still be loading and that the operator should re-run the command.
2. If the waiting time runs out, then the Zalo History Importer shall include in the message the Zalo PC version (or "unknown") and how long it waited.
3. If the waiting time runs out, then the Zalo History Importer shall add that, should re-runs keep failing the same way, the importer may need updating for this Zalo PC version.
4. If the waiting time runs out, then the Zalo History Importer shall not state that the Zalo PC version is unsupported or that the importer definitely needs updating.
5. If the waiting time runs out, then the Zalo History Importer shall write nothing to the archive or to the account link, reopen Zalo PC normally, and exit with a non-zero status.

### Requirement 4: Unsupported Zalo PC builds stay distinct
**Objective:** As a khipuchat user, I want a real incompatibility to be reported as such, so that I know retrying will not help.

#### Acceptance Criteria
1. If the store is available but lacks something the importer needs to read history, then the Zalo History Importer shall report at once, without waiting out the remaining time, that this Zalo PC version is not supported and the importer needs updating, naming what is missing.
2. If data read from an available store has an unrecognised shape, then the Zalo History Importer shall report the importer needs updating, as it did before this feature.
3. The Zalo History Importer shall not tell the operator to retry as the remedy in an "importer needs updating" failure covered by criteria 1 and 2.

### Requirement 5: Safe re-runs and verification
**Objective:** As a khipuchat user, I want re-running after a timeout to be safe, so that following the retry advice never damages my archive.

#### Acceptance Criteria
1. When the operator re-runs the import after a timeout, the Zalo History Importer shall import as it would on a first run.
2. When the import is re-run with no new messages in Zalo PC, the Zalo History Importer shall add 0 messages.
3. The Zalo History Importer shall have automated tests, runnable without a real Zalo PC and without real-time waiting, covering a store that becomes available late, the timeout message, and an unsupported build being reported differently from a timeout.

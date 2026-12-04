# Design Document: zalo-history-probe-window

## Overview
**Purpose**: This feature makes `khipu import zalo-history` wait up to 180 seconds for Zalo PC's message store, show that it is waiting, and report a wait that ran out as "may still be loading, re-run" instead of "the importer needs updating".

**Users**: A khipuchat user running the Zalo history import, typically right after Zalo PC has auto-updated.

**Impact**: Today the store probe in `store-reader.ts` retries a fixed 30 times, 2 s apart, and every non-ready end becomes `shape_unrecognised`. The probe also requires the store module (`XS0u`) itself, which can leave an empty module cached for the rest of the page session if it runs before the module's chunk arrives (see `research.md`, gap analysis). This design replaces the probe with a side-effect-free check, moves the wait to a deadline with timer-driven progress and an abort race, and adds a distinct timeout outcome.

### Goals
- A store that becomes available within 180 s lets the import continue, with no operator action (1.1, 1.2).
- The readiness check can no longer make the store unreachable for the page session.
- A timeout is reported as possibly slow, with version and waited time; an incompatible build stays "importer needs updating".
- All waiting behaviour is testable with fake timers, without a real Zalo PC.

### Non-Goals
- Automatic re-run of the import, a user-configurable wait, or a different login wait.
- Changes to locate, quit, launch and attach waits (`app-control.ts`, `cdp.ts` connect).
- Changes to the reads that follow readiness (`STORE`, `getMe`, conversations, pages).
- Finding the store again if a Zalo PC update really moved it.

## Boundary Commitments

### This Spec Owns
- The store readiness check expression (`PROBE`) and how its answers are classified.
- The bounded wait: 180 s budget, 2 s pacing, progress events at 10 s and then every 30 s, abort handling.
- The `store_not_ready` error kind, its operator message, and the progress line wording.
- The README paragraph describing these failures.
- Tests for the wait, the check expression, the timeout message, and the timeout versus unsupported distinction.

### Out of Boundary
- The `STORE` expression used by `getMe`, `listConversations` and `getMessagePage` (unchanged; safe once readiness has passed because the app has already loaded `XS0u`).
- The login polling budget (`getMe`: 30 tries, 2 s apart).
- `cdp.ts` timeouts (60 s renderer, 5 s slack) and connection handling.
- Teardown and relaunch logic in `runImport`, the binding file, ingestion and paging.
- The interrupt handler in `cli.ts` (`interruptHandler`).

### Allowed Dependencies
- `types.ts` (types only), `cdp.ts` `CdpSession.evaluate` (read-only renderer calls).
- Node globals `setTimeout`, `clearTimeout`, `Date.now`, `AbortSignal`. No new npm package.
- Zalo PC internals: the webpack 4 JSONP loader (`window.webpackJsonp`, `require.c`, module flag `l`) and module `XS0u`. No network (`fBUP`), decryption (`z0WU`) or write modules; no new `window` globals.
- Dependency direction: `types.ts` => `ready-wait.ts` => `store-probe.ts` => `store-reader.ts` => `importer.ts` => `cli.ts`. A file imports only from files to its left. `ready-wait.ts` must not import `cdp.ts`, `store-probe.ts` or `store-reader.ts`.

### Revalidation Triggers
- Any change to the `ImportError` union or to `StoreReader.probeStore` (the CLI switch and the importer tests depend on them).
- A Zalo PC build that changes its loader (for example webpack 5 `webpackChunk*`) or stops loading `XS0u` by itself during startup.
- A change to `cdp.ts` evaluation timeouts (affects the worst-case overrun of 1.3 and the progress cadence argument).
- A future spec that lengthens the login wait or adds automatic re-runs.

## Architecture

### Existing Architecture Analysis
- Results are `Result<T>` values, not exceptions; ports are injected for tests; operator error text lives only in `cli.ts`; readiness lines are formatted in `importer.ts` (`formatReadiness`) and printed through `Reporter`.
- `runReadiness` calls `probeStore` before any write; `runImport` closes the session on abort and relaunches Zalo PC in `finally`. Both stay as they are.
- The current `poll` helper retries `protocol` and `exception` causes and returns `timeout`, `decode` and `connection_lost` at once. The store check keeps these rules; `getMe` keeps using `poll`.

### Architecture Pattern & Boundary Map

```mermaid
graph TB
    Cli[cli errorMessage] ==> Importer[importer runReadiness]
    Importer ==> Reader[store reader probeStore]
    Probe ==> Format[formatStoreWait]
    Reader ==> Wait[ready wait waitFor]
    Reader ==> Probe[store probe expression and classification]
    Importer ==> Probe
    Reader ==> Session[cdp session evaluate]
    Session ==> Renderer[Zalo PC renderer]
    Wait ==> Types[types]
    Reader ==> Types
```

**Architecture Integration**:
- Selected pattern: a generic bounded-wait function plus a store-specific check (classification of each answer). Rationale and rejected options are in `research.md`.
- Boundaries: `ready-wait.ts` knows time, pacing, progress and abort, never CDP or Zalo. `store-probe.ts` knows the check expression, its classification, the store wait policy and the progress wording, never timers; `store-reader.ts` runs the wait over the session. `importer.ts` prints progress lines; `cli.ts` turns the error into the message.
- Existing patterns preserved: `Result<T>`, injected session, fake-session tests keyed by call marker, exhaustive `errorMessage` switch.
- New component rationale: `ready-wait.ts` isolates the only time-dependent logic so it can be tested alone with fake timers.
- Steering compliance: local-only, loopback CDP, read-only renderer access, no new dependency.

### Technology Stack

| Layer | Choice / Version | Role in Feature | Notes |
|-------|------------------|-----------------|-------|
| Runtime | Node.js 24, TypeScript strict | Timers, `AbortSignal`, `Date.now` | No new package |
| External app | Zalo PC 26.11.x, webpack 4 JSONP loader | Source of the readiness signal (`require.c.XS0u.l`) | Undocumented; confirmed statically on 26.11.20 |
| Tests | Vitest fake timers, Node `vm` | Virtual time; run `PROBE` against a simulated loader | Fake timers already used in `zalo-history-cdp.test.ts` |

## File Structure Plan

### Directory Structure
```
src/platforms/zalo/history/
├── ready-wait.ts        # NEW: generic bounded wait (deadline, pacing, progress timer, abort race)
├── store-probe.ts       # NEW: side-effect-free PROBE, answer classification, STORE_WAIT, formatStoreWait
├── store-reader.ts      # MODIFIED: probeStore via waitFor, loginTries
├── types.ts             # MODIFIED: store_not_ready error kind, WaitProgress
├── importer.ts          # MODIFIED: passes signal and progress hook to probeStore
└── cli.ts               # MODIFIED: errorMessage case for store_not_ready
tests/
├── zalo-history-ready-wait.test.ts     # NEW: wait timing, cadence, abort, deadline (fake timers)
├── fixtures/webpack4-page.ts           # NEW: vm context with a minimal webpack 4 JSONP runtime and XS0u stub
├── zalo-history-store-reader.test.ts   # MODIFIED: probe classification, late store, timeout, PROBE against fixture
├── zalo-history-importer.test.ts       # MODIFIED: timeout writes nothing and relaunches; progress lines; abort mid-wait
└── zalo-history-cli.test.ts            # MODIFIED: timeout message content and exclusions
README.md                               # MODIFIED: "Zalo history import" failure paragraph
```

### Modified Files
- `src/platforms/zalo/history/store-reader.ts`: remove `PROBE` (moves to `store-probe.ts`, with `READ_FNS` and the probe call marker, which `CALL.probe` re-uses); `probeStore(hooks?)` runs `waitFor` with the store policy; rename option `readyTries` to `loginTries` (login only); `sleep` stays for the login and transient retries in `getMe`.
- `src/platforms/zalo/history/types.ts`: add `store_not_ready` to `ImportError`; add `WaitProgress`.
- `src/platforms/zalo/history/importer.ts`: `runReadiness` calls `reader.probeStore({ signal: deps.signal, onProgress })`, formatting with `formatStoreWait` from `store-probe.ts`.
- Size rule (steering `structure.md`, 200 lines): `importer.ts` is at 198 lines, so its change must stay a net of at most 2 lines; the probe logic goes to `store-probe.ts` so `store-reader.ts` stays under the limit.
- `src/platforms/zalo/history/cli.ts`: new `errorMessage` case. `realImport` is unchanged.
- `README.md`: describe the timeout outcome and its retry advice next to the existing "The importer needs updating" sentence.

## System Flows

```mermaid
graph TB
    Start[wait begins] ==> Check[run PROBE]
    Check ==> Classify{classify answer}
    Classify ==> Ready[ready: continue import]
    Classify ==> Failed[failed at once: hung check, lost connection, undecodable, missing functions]
    Classify ==> Pending[pending: loader not booted, store not loaded, renderer exception, protocol error]
    Pending ==> Deadline{final check done or budget spent}
    Deadline ==> Pause[pause min of 2 s and time left]
    Pause ==> Check
    Deadline ==> Timeout[timed out]
    Timeout ==> LastProtocol{last pending was a protocol error}
    LastProtocol ==> Attach[attach_failed as today]
    LastProtocol ==> NotReady[store_not_ready]
    Abort[operator interrupt] ==> Interrupted[interrupted at once]
```

Flow decisions:
- Deadline rule: after a pending check, time out if the elapsed time has reached the budget or that check was the final one; otherwise pause `min(2 s, time left)`. A pause that uses up the time left is followed by exactly one final check, started at the budget, and none after it (1.1, 1.3). Record "final" when the pause is chosen, not by re-reading the clock afterwards, so a timer firing early or late cannot add or skip a check. The final check counts as the one check allowed past the budget by 1.3. A check in flight is bounded by `cdp.ts` (65 s).
- Progress is driven by its own timer (first at 10 s, then every 30 s) and fires even while a check is in flight; it is cancelled as soon as the wait ends (2.1 to 2.3).
- The abort race covers both the in-flight check and the pause; on abort the wait resolves at once and ignores the late answer (1.5).

## Requirements Traceability

| Requirement | Summary | Components | Interfaces | Flows |
|-------------|---------|------------|------------|-------|
| 1.1 | Check for at least 180 s | ReadyWait, StoreProbe | `WaitPolicy.budgetMs = 180_000` | Wait loop |
| 1.2 | Continue at once when available | ReadyWait, StoreProbe | `CheckOutcome` ready | Wait loop |
| 1.3 | Stop by 180 s except a check under way | ReadyWait | deadline rule | Wait loop |
| 1.4 | Hung check or lost connection stops at once | StoreProbe | `classifyProbe` failed | Wait loop |
| 1.5 | Interrupt stops within 5 s, reports, reopens | ReadyWait, ReadinessWiring | `WaitHooks.signal`, `interrupted` | Abort branch; existing teardown |
| 1.6 | Login report not slower | StoreProbe | `loginTries` unchanged at 30 | n/a |
| 2.1 | First line after 10 s, mentions first launch after update | ReadyWait, ReadinessWiring | `WaitProgress.first`, `formatStoreWait` | Progress timer |
| 2.2 | Line at least every 30 s with waited and maximum | ReadyWait, ReadinessWiring | `WaitProgress.elapsedMs`, `maxMs` | Progress timer |
| 2.3 | No line when ready within 10 s | ReadyWait | timer cancelled on end | Progress timer |
| 3.1 | Timeout says may still be loading, re-run | OperatorMessages | `store_not_ready` | Timeout branch |
| 3.2 | Message has version or "unknown" and waited time | OperatorMessages, StoreProbe | `zaloVersion`, `waitedMs` | Timeout branch |
| 3.3 | Adds "may need updating if re-runs keep failing" | OperatorMessages | message text | Timeout branch |
| 3.4 | Never says unsupported or definitely needs updating | OperatorMessages | message text | Timeout branch |
| 3.5 | Nothing written, Zalo PC reopened, non-zero exit | ReadinessWiring | existing `runReadiness` order, `runImport` teardown, `exitCodeFor` | Timeout branch |
| 4.1 | Available store lacking functions reported at once, named | StoreProbe, OperatorMessages | `shape_unrecognised` from `missing` | Failed branch |
| 4.2 | Unrecognised data still "needs updating" | StoreProbe | existing `classify`, row guards | n/a |
| 4.3 | No retry advice in "needs updating" | OperatorMessages | `shape_unrecognised` text unchanged | n/a |
| 5.1 | Re-run after timeout imports as a first run | ReadinessWiring | nothing written before readiness | n/a |
| 5.2 | Re-run with no new messages adds 0 | existing ingestion | unchanged | n/a |
| 5.3 | Tests without real Zalo PC or real waiting | Tests | fake timers, fake session, webpack 4 fixture | All |

## Components and Interfaces

| Component | Domain/Layer | Intent | Req Coverage | Key Dependencies | Contracts |
|-----------|--------------|--------|--------------|------------------|-----------|
| ReadyWait | Readiness, `ready-wait.ts` | Bounded wait with progress and abort | 1.1, 1.2, 1.3, 1.5, 2.1, 2.2, 2.3 | Node timers (P0) | Service |
| StoreProbe | Store access, `store-probe.ts` and `store-reader.ts` | Side-effect-free check and classification | 1.1, 1.2, 1.4, 1.6, 3.2, 4.1, 4.2 | CdpSession (P0), ReadyWait (P0), Zalo PC loader (P0) | Service |
| ReadinessWiring | Orchestration, `importer.ts` | Pass signal and progress hook; format lines | 1.5, 2.1, 2.2, 3.5, 5.1 | StoreProbe (P0), Reporter (P1) | Service |
| OperatorMessages | CLI, `cli.ts` | Timeout message | 3.1, 3.2, 3.3, 3.4, 4.3 | types (P0) | Service |
| Docs | `README.md` | Describe timeout versus unsupported | 3.1, 3.3 | none | n/a |
| WebpackPageFixture | Tests, `tests/fixtures/webpack4-page.ts` | Simulated loader for `PROBE` | 5.3 | Node `vm` (P1) | n/a |

### Shared Types (`types.ts`)

```typescript
/** Emitted by the store wait for progress lines (2.1, 2.2). */
export interface WaitProgress {
  /** Milliseconds since the wait began. */
  elapsedMs: number
  /** The wait budget in milliseconds. */
  maxMs: number
  /** True only for the first event of a wait. */
  first: boolean
}

// Added member of ImportError:
//   | { kind: 'store_not_ready'; step: 'shape'; zaloVersion: string | null; waitedMs: number; detail: string }
// detail: the last pending state, for example "module loader not started",
// "store module not loaded yet", or "renderer exception: <text>".
```

### Readiness

#### ReadyWait

| Field | Detail |
|-------|--------|
| Intent | Run a check repeatedly until it settles, the budget runs out, or the operator aborts |
| Requirements | 1.1, 1.2, 1.3, 1.5, 2.1, 2.2, 2.3 |

**Responsibilities & Constraints**
- Owns time: start time, deadline, pauses, progress timer, abort race. Knows nothing about CDP or Zalo.
- Never runs two checks at once. Starts at most one check at the budget (the final check, see System Flows) and none after it.
- Clears every timer and abort listener it created before resolving.

**Dependencies**
- Inbound: StoreProbe: runs the store check (P0)
- External: `setTimeout`, `clearTimeout`, `Date.now`, `AbortSignal` (P0)

**Contracts**: Service [x]

##### Service Interface
```typescript
import type { ImportError, WaitProgress } from './types'

export type CheckOutcome<T> =
  | { status: 'ready'; value: T }
  /** Keep waiting. note describes the state; error is kept for the timeout decision. */
  | { status: 'pending'; note: string; error?: ImportError }
  /** Stop at once with this error. */
  | { status: 'failed'; error: ImportError }

export interface WaitPolicy {
  budgetMs: number
  intervalMs: number
  firstNoticeMs: number
  noticeEveryMs: number
}

export interface WaitHooks {
  signal?: AbortSignal
  onProgress?: (p: WaitProgress) => void
}

export type WaitEnd<T> =
  | { status: 'ready'; value: T }
  | { status: 'failed'; error: ImportError }
  | { status: 'timed_out'; waitedMs: number; last: { note: string; error?: ImportError } }
  | { status: 'aborted' }

export function waitFor<T>(
  check: () => Promise<CheckOutcome<T>>,
  policy: WaitPolicy,
  hooks?: WaitHooks,
): Promise<WaitEnd<T>>
```
- Preconditions: `budgetMs > 0`, `intervalMs > 0`, `firstNoticeMs < budgetMs`, `noticeEveryMs > 0`. `check` returns its failures as outcomes; an unexpected throw is not caught as `failed` (that would hide bugs): it rejects the returned promise after the wait has cleared its timers and listeners.
- Postconditions:
  - `ready` or `failed`: returned right after the check that produced it, with no further pause.
  - `timed_out`: returned after a pending check that was the final one or completed at or after the budget; `waitedMs` is the measured elapsed time; `last` is the latest pending outcome.
  - `aborted`: returned as soon as the signal aborts (including when already aborted on entry, before any check), without waiting for the in-flight check.
  - Progress: `onProgress` is called at `firstNoticeMs` with `first: true`, then every `noticeEveryMs` with `first: false`, while the wait is unresolved; never after resolution.
- Invariants: at most one check in flight; no timer or listener survives resolution.

**Implementation Notes**
- Integration: pause length is `min(intervalMs, budgetMs - elapsed)`; the progress timer is independent of the check loop.
- Validation: fake-timer tests (see Testing Strategy).
- Risks: a check that hangs past the budget delays the end by up to 65 s; accepted by 1.3 and bounded by `cdp.ts`.

### Store Access

#### StoreProbe

| Field | Detail |
|-------|--------|
| Intent | Decide whether the app has loaded its store, without changing the page's module state |
| Requirements | 1.1, 1.2, 1.4, 1.6, 3.2, 4.1, 4.2 |

**Responsibilities & Constraints**
- `PROBE` pushes nothing while `webpackJsonp` is missing or still a plain array (`push === Array.prototype.push`).
- After boot, `PROBE` makes one push under the fixed chunk id `khipu-probe` with one helper module `khipu-require` (`m.exports = require`) as its only executed module, then reads `require.c.XS0u`. It never requires `XS0u`.
- Ready only when `require.c.XS0u.l === true`, the default export exists, and all `READ_FNS` are functions.
- Read-only: no network, decryption or write modules, no `window` property added.

**Dependencies**
- Inbound: ReadinessWiring: `probeStore` (P0)
- Outbound: CdpSession `evaluate` (P0); ReadyWait `waitFor` (P0)
- External: Zalo PC webpack 4 loader and module `XS0u` (P0). Confirmed statically on 26.11.20: `require.c` and `require.m` exposed, cache flag `l` set after the factory returns.

**Contracts**: Service [x]

##### Service Interface
```typescript
export interface StoreReader {
  /** Waits up to 180 s for the app-loaded store (signature change: optional hooks). */
  probeStore(hooks?: WaitHooks): Promise<Result<true>>
  getMe(): Promise<Result<{ uid: string; name: string } | null>>
  listConversations(): Promise<Result<ZaloPcConversation[]>>
  getMessagePage(uid: string, cursor: PageCursor | null, limit: number): Promise<Result<ZaloPcRow[]>>
}

export interface StoreReaderOptions {
  /** Pause for login polling and transient getMe retries. Default: real 2 s timer. */
  sleep?: (ms: number) => Promise<void>
  /** Login polling attempts, 2 s apart (renamed from readyTries; unchanged default 30, 1.6). */
  loginTries?: number
}

// In store-probe.ts, with PROBE, classifyProbe and STORE_WAIT.
/** Answer of PROBE, decoded from JSON. */
interface ProbeAnswer {
  /** The loader has booted (push replaced). */
  loader: boolean
  /** require.c.XS0u exists with l === true. */
  loaded: boolean
  /** Needed pieces absent from an available loader or store: "module cache", "default export", or READ_FNS names. */
  missing: string[]
}

/** Store policy passed to waitFor. */
const STORE_WAIT: WaitPolicy = { budgetMs: 180_000, intervalMs: 2_000, firstNoticeMs: 10_000, noticeEveryMs: 30_000 }
```

Classification of each evaluation (`classifyProbe`):

| CDP result | Outcome |
|------------|---------|
| ok, `missing` not empty | failed: `shape_unrecognised`, detail `missing store functions: <names>` (or `missing loader pieces: module cache`) |
| ok, `loaded` and `missing` empty | ready |
| ok, `loader` false | pending: `module loader not started` |
| ok, `loader` true, `loaded` false | pending: `store module not loaded yet` |
| `attach_failed` cause `exception` | pending: `renderer exception: <message>` |
| `attach_failed` cause `protocol` | pending, keeping the error |
| `attach_failed` cause `timeout` | failed with that error (1.4) |
| `attach_failed` cause `decode` | failed: `shape_unrecognised` via existing `classify` (4.2) |
| `connection_lost` | failed with that error (1.4) |

Mapping of `WaitEnd` to `Result<true>`:
- `ready`: `{ ok: true, value: true }`; `failed`: the error.
- `aborted`: `{ kind: 'interrupted', step: 'read', conversationsDone: 0 }`.
- `timed_out` whose `last.error` has cause `protocol`: that `attach_failed` error (existing attach message).
- other `timed_out`: `{ kind: 'store_not_ready', step: 'shape', zaloVersion, waitedMs, detail: last.note }`.

- Preconditions: session attached to the Zalo PC page target.
- Postconditions: on `ok`, a later `STORE` push returns the cached, fully loaded module.
- Invariants: the page's module cache never gains an entry for `XS0u` because of the importer.

**Implementation Notes**
- Integration: `getMe` keeps `poll` and `loginTries`; `poll` no longer serves the probe.
- Validation: `PROBE` runs in the webpack 4 fixture in tests; live check on the real app before release (see Open Questions / Risks).
- Risks: if the app does not load `XS0u` by itself in some state, that run ends with `store_not_ready` after 180 s.

### Orchestration

#### ReadinessWiring

| Field | Detail |
|-------|--------|
| Intent | Connect the store wait to the operator's interrupt and output |
| Requirements | 1.5, 2.1, 2.2, 3.5, 5.1 |

**Responsibilities & Constraints**
- `runReadiness` calls `reader.probeStore({ signal: deps.signal, onProgress: (p) => deps.reporter.info(formatStoreWait(p)) })`. Order of readiness steps is unchanged, so nothing is written before the probe passes (3.5, 5.1).
- Existing behaviour kept: on abort, `runImport` closes the session, maps any failure to `interrupted`, and relaunches Zalo PC in `finally`.

**Contracts**: Service [x]

##### Service Interface
```typescript
/** In store-probe.ts. One progress line for the store wait (2.1, 2.2). Seconds are whole, rounded down. */
export function formatStoreWait(p: WaitProgress): string
```
- First event: `Waiting for Zalo PC to finish loading (<s>s so far, up to <max>s). This can take longer on the first launch after an update.`
- Later events: `Still waiting for Zalo PC to finish loading: <s>s of up to <max>s.`

### CLI

#### OperatorMessages

| Field | Detail |
|-------|--------|
| Intent | The operator text for `store_not_ready` |
| Requirements | 3.1, 3.2, 3.3, 3.4, 4.3 |

**Contracts**: Service [x]

- `errorMessage(e, account)` gains the case `store_not_ready`, returning:
  `Zalo PC <version or "unknown"> did not finish loading its message store within <seconds> seconds (<detail>). It may still be loading, which can take longer on the first launch after an update. Nothing was imported: re-run the command. If re-runs keep failing this way, the importer may need updating for this Zalo PC version.`
- `<seconds>` is `waitedMs` rounded to whole seconds.
- The text never contains "is not supported" or "needs updating." as a statement (only "may need updating").
- The `shape_unrecognised` message stays as it is and carries no retry advice (4.3).

**Implementation Notes**
- Validation: the exhaustive switch makes the compiler reject a missing case.

#### Docs (summary only)
`README.md`, "Zalo history import (macOS)": after the sentence about "The importer needs updating", add that right after a Zalo PC update the first run can stop with "may still be loading" after waiting up to 3 minutes; re-running is safe and adds nothing twice; if it keeps happening, the importer may need updating.

## Data Models
No persistent data changes. The only new data are the `store_not_ready` error member and `WaitProgress` (see Shared Types).

## Error Handling

### Error Strategy

| Situation | Outcome | Message owner |
|-----------|---------|---------------|
| Store never loaded within 180 s (loader missing, store not loaded, recurring renderer exception) | `store_not_ready` | `cli.ts` new case |
| Recurring CDP protocol error until the deadline | `attach_failed` (unchanged text) | `cli.ts` existing |
| Hung check (`timeout`) or lost connection | returned at once, unchanged text | `cli.ts` existing |
| Loader or store available but lacking pieces | `shape_unrecognised` at once, naming them | `cli.ts` existing |
| Undecodable probe answer | `shape_unrecognised` at once | `cli.ts` existing |
| Operator interrupt during the wait | `interrupted` at once; session closed; Zalo PC relaunched | `cli.ts` existing |

All outcomes reach `runImport`'s `finally`, which closes the session and relaunches Zalo PC normally; `exitCodeFor` returns 1 for every failure.

### Monitoring
Operator output only (local tool): progress lines through `Reporter.info`, final message through `io.err`. The `detail` field of `store_not_ready` records the last state for bug reports.

## Testing Strategy

### Unit Tests (`tests/zalo-history-ready-wait.test.ts`, fake timers)
- A check that turns ready at 95 s resolves `ready` within one interval (2 s) of that point, with no extra pause (1.2).
- A check that stays pending resolves `timed_out` at 180 s: checks run up to and including one started at 180 s, and none starts after it (1.1, 1.3).
- A check taking 40 s of virtual time still lets progress fire at 10 s and 40 s; events then follow every 30 s with `elapsedMs` and `maxMs` (2.1, 2.2).
- A check ready at 9 s produces no progress event, and no event fires after resolution (2.3).
- Abort during a pause and abort during a hung check both resolve `aborted` with no virtual time advanced; an already-aborted signal runs no check (1.5).

### Store Probe Tests (`tests/zalo-history-store-reader.test.ts`)
- Fake session answering `loader: false`, then `loaded: false`, then ready at 95 s: `probeStore` returns ok (1.2).
- Always pending: returns `store_not_ready` with the given `zaloVersion` (and `null` when unknown), `waitedMs` of about 180 000 and the last note (3.1, 3.2).
- `missing: ['getConversations']` on the first answer: `shape_unrecognised` naming it, after exactly one evaluation (4.1).
- `timeout` cause and `connection_lost`: returned after one evaluation (1.4); recurring `protocol`: `attach_failed` at the deadline; recurring `exception`: `store_not_ready`.
- `getMe` with `loginTries` default still gives up after 30 tries (1.6).
- `PROBE` evaluated in `tests/fixtures/webpack4-page.ts`: pre-boot array gets no new entry; booted loader without `XS0u` loaded leaves `require.c` without `XS0u` (no poisoning) and a later app load of `XS0u` makes the next probe ready; app-loaded store with all functions is ready. The read-only guarantee test still passes on the new expression.

### Integration Tests (`tests/zalo-history-importer.test.ts`, `tests/zalo-history-cli.test.ts`)
- Probe failing with `store_not_ready`: no messages written, binding file untouched, calls end with `close`, `relaunch`; `run` exits 1 (3.5).
- Progress events from a fake reader appear as `reporter.info` lines in the format of `formatStoreWait` (2.1, 2.2).
- Abort while `probeStore` waits returns `interrupted` and relaunches (1.5).
- A run after a `store_not_ready` run imports as a first run, and a further run adds 0 messages (5.1, 5.2).
- `errorMessage` for `store_not_ready` contains "may still be loading", "re-run", the version or "unknown", the seconds and "may need updating", and contains neither "is not supported" nor "The importer needs updating"; the `shape_unrecognised` message contains no "re-run" (3.1 to 3.4, 4.3).

### Manual Verification (real Zalo PC, before release)
- Logged in: a normal run passes readiness; a run started immediately after Zalo PC launch waits, prints progress, and continues.
- Logged out: confirm the app loads `XS0u` by itself so the run reports "not logged in" (1.6).

## Security Considerations
- The probe stays read-only and loopback-only. It adds one module entry (`khipu-require`) to the page's module map and one entry per check to the `webpackJsonp` array (the existing reads already add one per call). It adds no `window` globals, loads no network, decryption or write modules, and returns only booleans and function names.

## Open Questions / Risks
- **App-driven load not yet observed live**: the design assumes Zalo PC loads `XS0u` by itself during startup, logged in and logged out. Static evidence on 26.11.20 supports it (design validation, 2026-12-04): the app bootstrap module `tPRg` calls `require("XS0u")`, and both `login-startup` and `main-startup` require `tPRg`. If it is nevertheless false while logged in, every import would end with `store_not_ready`; logged out, it would end that way instead of `not_logged_in`. Release gate: the implementation tasks list the manual verification as its own task, left unchecked until a person runs it, and the feature is not reported as verified before that. A failure there is a revalidation trigger for this design.
- **Loader format change**: a webpack 5 build would always time out with detail "module loader not started"; the message's "may need updating" clause covers repeated failures.
- **Root cause wording**: commit messages and README must not claim the 2026-11-13 failure was slowness alone; the cause (slow load or early-probe poisoning) is unverified.

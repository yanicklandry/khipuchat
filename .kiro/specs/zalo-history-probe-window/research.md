# Gap Analysis: zalo-history-probe-window

Date: 2026-12-04. Approach: code reading of `src/platforms/zalo/history/`, its tests and the README, plus a read-only static reading of the installed Zalo PC bundle (26.11.20). Zalo PC was not launched, and nothing was reproduced at runtime.

## Summary

- The wait is count-based (`readyTries` = 30, 2 s apart) and shared by the store probe and the login check. There is no deadline, progress output or timeout outcome.
- **Key finding**: the current probe can itself make the store permanently unavailable for the page session. A longer window alone may therefore not fix the reported failure.
- The rest is a small extension: a deadline in `probeStore`, one new error kind, one message, a progress hook, tests and README text.
- Effort S. Risk Medium, because the readiness check depends on Zalo PC's undocumented loader and needs one real-app verification.

## Key finding: the probe has side effects

Read from `pc-dist/index.html` (the page the importer attaches to) and `pc-dist/render.*.js` in 26.11.20:

1. `XS0u` is not in the entry bundle of this page. It is defined in lazy chunk 7 (`default-login-main-startup-shared-worker`), fetched after startup.
2. `PROBE` and `STORE` call `webpackJsonp.push([..,{},[["XS0u"]]])`, which makes the loader require `XS0u` immediately.
3. The loader's require stores `cache[id] = {exports:{}}` **before** calling the factory, with no `try`. If the factory is not registered yet, the call throws and the empty entry stays cached.
4. Every later push then returns `{}`, so `.default` is `undefined` and the probe reports `store: false` for the rest of that page session, even after chunk 7 arrives. A re-run restarts Zalo PC, which clears the cache.

A second, narrower hazard: `index.html` runs lazy chunk scripts before `render.js`, so `window.webpackJsonp` can exist as a plain array before the loader boots. `PROBE` accepts that array. The entry it pushes is replayed during boot, and the same throw would then happen inside Zalo PC's own startup code.

What this means:

- The observed symptom (fails after 60 s, a plain re-run works) fits an early probe poisoning the cache at least as well as the brief's explanation (store slower than 60 s). Neither is proven.
- If poisoning is the cause, requirement 1.2 (continue when the store becomes available in time) cannot be met by lengthening the window. The readiness check must not require `XS0u` before the app has it.
- Zalo PC's own later `require("XS0u")` would also receive the empty object in a poisoned session.

Confidence: high for the loader behaviour (read from code); unverified that this is what happened on 2026-11-13 (that was 26.11.10, and the installed build is now 26.11.20).

## Current state

| Asset | Role |
| --- | --- |
| `history/store-reader.ts` | `probeStore`, `getMe`, `poll` (retry rules), `classify`, `shape()`; injectable `sleep`, `readyTries` |
| `history/cdp.ts` | `evaluate` with local timeout; error causes `timeout`, `protocol`, `exception`, `decode`, `connect`; lost connection resolves pending calls |
| `history/importer.ts` | `runReadiness` calls `probeStore` before any write; abort closes the session; `finally` relaunches Zalo PC |
| `history/cli.ts` | `errorMessage` (exhaustive switch), `Reporter`, builds the reader in `realImport` |
| `history/types.ts` | `ImportError`, `ImportStep`, `Reporter` |
| `history/app-control.ts` | returns as soon as the page target exists, so the first probe runs very early in page load |
| `tests/zalo-history-{store-reader,cli,importer}.test.ts` | fake session keyed by call marker, no real Zalo PC |
| `README.md` ("Zalo history import") | says a Zalo update stops with "The importer needs updating" |

Conventions: results as `Result<T>` rather than throws, ports injected for tests, operator text only in `cli.ts`, output only through `Reporter`.

## Requirement-to-asset map

| Req | Existing | Gap |
| --- | --- | --- |
| 1.1, 1.3 | 30 tries x 2 s plus evaluation time | **Missing**: 180 s deadline and an injectable clock |
| 1.2 | Returns on first success | **Constraint**: unreachable if an earlier check poisoned the cache (see above) |
| 1.4 | `timeout`, `connection_lost` and `decode` return at once | Keep. `protocol` is still retried; a persisting one keeps its attach message |
| 1.5 | Abort closes the session; next call returns `connection_lost`, mapped to `interrupted`; relaunch in `finally` | Met with 2 s sleeps. Longer pacing needs an abortable sleep. **Unknown**: how fast a pending call resolves on close if the renderer is hung. No test aborts during the real polling loop |
| 1.6 | `getMe` uses the same `tries` | **Constraint**: split the two budgets; leave the login wait at 30 tries |
| 2.1 to 2.3 | `Reporter.info` exists, but the store reader has no access to it | **Missing**: progress hook with elapsed time. A check can hang up to 65 s, so lines emitted only between checks can be late; needs a timer or an explicit allowance |
| 3.1 to 3.4 | Timeout returns `shape_unrecognised` | **Missing**: new error kind carrying version and waited time, plus its message |
| 3.1 (exception case) | A persisting renderer exception becomes `shape_unrecognised` via `classify` | **Missing**: in the probe only, map it to the timeout outcome |
| 3.5 | Probe precedes all writes; exit 1; relaunch | Met; add a test for the new kind |
| 4.1 | Missing read functions return at once and are named | Met |
| 4.2, 4.3 | `classify` and row guards; message has no retry advice | Met; keep |
| 5.1, 5.2 | Idempotent ingestion, existing tests | Met |
| 5.3 | `sleep` is injectable | **Missing**: fake clock; late-store, timeout and distinction tests. The existing "never resolves" test expects `shape_unrecognised` and must change |
| README | One sentence on breakage | **Missing**: describe the timeout and the retry advice |

## Implementation options

### A: Extend the polling loop only
Replace the count with a 180 s deadline in `probeStore`; add the error kind, message and progress callback. `PROBE` stays as is.
- Pros: smallest diff, no new dependence on loader internals.
- Cons: leaves the side effect in place. If poisoning is the cause, users wait 180 s instead of 60 s and still fail.

### B: Extend in place, with a side-effect-free readiness check (preferred to evaluate first)
A, plus rewrite `PROBE` so it only requires `XS0u` once that is safe. Candidate checks, to be chosen in design:
- B1: read `window.webpackJsonp` entries and look for a chunk whose module map has `XS0u`. Pushes nothing, but a registered factory does not prove its dependencies are registered, and it misses builds that define the module in the entry bundle.
- B2: once the loader has booted, obtain its require function (`require.m` and `require.c` are exposed) and wait until the app itself has loaded `XS0u` (`require.c.XS0u.l`). Safest against partial loads, but depends on the app always loading the module by itself, and needs a small helper push.
- Pros: addresses both explanations; stays inside `store-reader.ts`.
- Cons: more coupling to webpack 4 internals; needs real-app verification.

### C: New readiness module
Move the waiting (deadline, pacing, progress, abort) into e.g. `history/ready-wait.ts`, used by `probeStore`.
- Pros: testable in isolation; `store-reader.ts` (174 lines) stays focused on reads.
- Cons: more interface for little code. Orthogonal to the check itself, so it can be combined with B.

## Effort and risk

- A: S, Low to build, but High risk of not fixing the reported failure.
- B: S, Medium: undocumented loader behaviour, verifiable with one live run.
- C: S, Low: structure only.

## Recommendations for design

- Evaluate B first, with B2 (possibly guarded by B1) as the leading candidate. Put the waiting logic wherever it stays smallest.
- Decide: deadline plus injected clock; separate login budget; new `ImportError` kind and its `step`; progress via a callback passed from `realImport` or from `runReadiness`; timer-based or between-check progress.
- Classify the final state: never available (including missing loader or persisting exception) is the timeout; persisting `protocol` stays an attach failure.
- Keep the check read-only (zalo-full-history 8.2): no network, decryption or write modules.
- Do not claim in user text or commit messages that the root cause was slowness unless verified.

## Research needed

1. Live check on the real app: when do the loader and `XS0u` appear after launch, and does an early push leave `.default` undefined for good?
2. Does Zalo PC load `XS0u` by itself on every startup of `index.html`, including when logged out and on the first launch after an update?
3. Do the `XS0u` dependencies live in other chunks that may arrive later?
4. Does closing the CDP socket resolve a pending evaluation within 5 s when the renderer is hung?
5. Observation to keep in mind: the bundle contains an environment self-check that inspects `webpackJsonp` entries and `__zalo*` globals. Its use is unknown. Prefer a check that adds as little as possible to the page, and do not add `__zalo*`-style globals.

# Design Phase (2026-12-04)

## Summary
- **Feature**: `zalo-history-probe-window`
- **Discovery Scope**: Extension (light discovery). No new dependency; Node 24, TypeScript and Vitest stay as they are.
- **Key Findings**:
  - The installed Zalo PC (26.11.20) loader is the standard webpack 4 JSONP runtime. Read statically from `app.asar`: `r.m=e,r.c=t` (module map and module cache are exposed on the require function), the cache entry is created as `{i,l:!1,exports:{}}` before the factory runs, `l` is set to true only after the factory returns, and `checkDeferredModules` returns the last required module. This confirms the poisoning mechanism from the gap analysis and gives a safe readiness signal: `require.c.XS0u.l === true`.
  - After boot the loader replaces `webpackJsonp.push` (`s=r.push.bind(r); r.push=t`). Before boot, `push` is still `Array.prototype.push`. A check can therefore tell "loader not booted" apart without pushing anything.
  - A check can hang for up to 65 s (60 s renderer timeout plus 5 s local slack in `cdp.ts`), so progress lines must come from a timer, not from the gaps between checks, to meet "at least every 30 s".

## Research Log

### Webpack 4 runtime in Zalo PC 26.11.20
- **Context**: Choose a readiness check that cannot leave `XS0u` cached as an empty object (gap analysis key finding).
- **Sources Consulted**: read-only `grep -a` on `/Applications/Zalo.app/Contents/Resources/app.asar` (no launch, no user data); webpack 4 `JsonpMainTemplatePlugin` runtime layout (known template).
- **Findings**:
  - `function i(t){if(a[t])return a[t].exports;var r=a[t]={i:t,l:!1,exports:{}};return e[t].call(...),r.l=!0,r.exports}`: no `try`, cache entry first.
  - `checkDeferredModules` requires every fulfilled deferred entry and sets `i.s` to its id; `push` returns that module's exports. The existing `STORE` expression already relies on this.
  - `jsonpArray.push = webpackJsonpCallback` after boot; the callback also appends each pushed entry to the original array (one entry per check, as today).
- **Implications**: Readiness = the loader has booted (push replaced) AND the app itself has finished loading `XS0u` (`c.XS0u.l`). The check obtains the require function with a helper module (`khipu-require`, `m.exports = require`) pushed under a fixed chunk id, never requires `XS0u` itself, and reads the store from `c.XS0u.exports.default`.

### Abort during the wait
- **Context**: Requirement 1.5 (stop within 5 s). Closing the CDP socket may not resolve an in-flight evaluation quickly (gap research question 4), and `WebSocket.send` on a closing socket does not throw, so a new evaluation could wait for its 65 s local timeout.
- **Findings**: Relying on socket close alone is not provably bounded.
- **Implications**: The wait races every check and every pause against the abort signal and returns at once; the in-flight evaluation is abandoned (the CLI exits with `process.exit`, so its timer does not hold the process).

### Testing time without real waiting
- **Context**: Requirement 5.3.
- **Findings**: `tests/zalo-history-cdp.test.ts` already uses Vitest fake timers. Fake timers fake both `setTimeout` and `Date`, so a deadline built on `Date.now()` and `setTimeout` can be driven with `vi.advanceTimersByTimeAsync`, including checks that take virtual time.
- **Implications**: No clock port is added. The wait uses the global timers; tests use fake timers.

## Architecture Pattern Evaluation

| Option | Description | Strengths | Risks / Limitations | Notes |
|--------|-------------|-----------|---------------------|-------|
| A: longer loop only | 180 s deadline, same `PROBE` | Smallest diff | Keeps the poisoning side effect; may wait 180 s and still fail | Rejected |
| B1: scan jsonp entries | Look for a chunk whose module map has `XS0u` | Pushes nothing | A registered factory does not prove its dependencies are registered; misses entry-bundle builds | Rejected |
| B2: app-loaded check | Get require via helper module, wait for `c.XS0u.l` | Never requires `XS0u`; immune to partial loads | Depends on the app loading `XS0u` by itself; one helper module and one jsonp entry per check | Selected |
| B3: transactional self-require | Require `XS0u`, roll back new cache entries on failure | Works if the app loads lazily | Re-runs partially executed factories (duplicate side effects in Zalo PC) | Rejected: riskier than the failure it avoids |
| C: separate wait module | Deadline, pacing, progress, abort in `ready-wait.ts` | Timing tests need no CDP fake; `store-reader.ts` stays about reads | One more file | Selected, combined with B2 |

## Design Decisions

### Decision: Side-effect-free readiness check (B2)
- **Context**: Gap analysis key finding; requirement 1.2 is unreachable if the check poisons the cache.
- **Alternatives Considered**: A, B1, B3 (table above).
- **Selected Approach**: `PROBE` returns `{ loader, loaded, missing }`. No push before the loader boots; after boot, one helper push returns the require function; ready only when `c.XS0u.l` is true and the default export has all read functions.
- **Rationale**: Reads only what the app has already built. Works for both explanations of the 2026-11-13 failure (slow load or early-probe poisoning).
- **Trade-offs**: Couples to webpack 4 internals more than before (`.c`, `.l`). If the app never loads `XS0u` by itself in some state, the importer times out instead of forcing the load.
- **Follow-up**: Live check on the real app (gap research questions 1 to 3), including logged out.

### Decision: Generic bounded wait in its own module
- **Context**: Requirements 1.1, 1.3, 1.5, 2.1 to 2.3 are all properties of one waiting loop.
- **Selected Approach**: `waitFor(check, policy, hooks)` in `history/ready-wait.ts`: deadline, fixed 2 s pacing, timer-driven progress, abort race. The store check classifies each CDP answer into ready, pending or failed.
- **Rationale (generalization)**: The interface is generic (any check, any policy) but only the store probe uses it now. The login wait is not migrated (1.6 and the ledger keep it at 30 tries).
- **Trade-offs**: One extra file versus a longer `store-reader.ts`.

### Decision: New error kind `store_not_ready`
- **Context**: Requirements 3.1 to 3.4 and 4.3 need a timeout that is not `shape_unrecognised`.
- **Selected Approach**: `{ kind: 'store_not_ready'; step: 'shape'; zaloVersion; waitedMs; detail }`. `step` stays `'shape'` (the readiness step it belongs to), so `ImportStep` does not grow. The CLI switch is exhaustive, so the compiler forces the new message.
- **Alternatives**: reuse `shape_unrecognised` with a flag (mixes the two outcomes the spec separates); new step `'store'` (widens a union for no consumer).

### Decision: Progress formatting in the importer
- **Context**: Requirement 2.x; the store reader has no reporter.
- **Selected Approach**: `probeStore({ signal, onProgress })`; `runReadiness` passes `onProgress` that calls `reporter.info(formatStoreWait(p))`. `formatStoreWait` lives next to `formatReadiness` (existing precedent for readiness lines in `importer.ts`). Error messages stay in `cli.ts`.

### Decision: Persisting states at the deadline
- **Selected Approach**: still pending because the loader never booted, the store never loaded, or a renderer exception kept recurring: `store_not_ready`. A persisting CDP protocol error: the last `attach_failed` (existing attach message, ledger decision). Hung check (`timeout`), lost connection, undecodable answer, missing read functions: returned at once.

## Synthesis Outcomes
- **Generalization**: one bounded-wait capability (`waitFor`) with a generic check contract; store-specific policy (180 s, 2 s, 10 s, 30 s) stays in `store-reader.ts`.
- **Build vs adopt**: no library. Retry/backoff packages (`p-retry`, `p-wait-for`) do not offer timer-driven progress during a pending attempt plus an abort race with these exact semantics, and the steering prefers no extra package for the Zalo importer (CDP is built on Node built-ins). The loop is about 50 lines.
- **Simplification**: no clock port (fake timers suffice); no user option for the budget (out of scope); no backoff (fixed 2 s keeps "continue without further waiting" within 2 s); no fallback self-require (B3 rejected); `STORE` for later reads unchanged.

## Risks & Mitigations
- The app may not load `XS0u` by itself in some state (for example logged out, or a future build loading it lazily): the import then ends with `store_not_ready` after 180 s instead of `not_logged_in`. Mitigation: live verification task; the message still gives a bounded, honest outcome; revalidation trigger recorded in design.
- A future Zalo PC moves to webpack 5 (`self.webpackChunk*`): the loader is never found and every run times out with "may still be loading". Mitigation: the timeout message adds that repeated failures may mean the importer needs updating (3.3), and `detail` names "module loader not started".
- Helper push side effects: one module entry (`khipu-require`) in the module map, `require.s` overwritten (the existing `STORE` push already does this), one jsonp array entry per check (at most about 90 per run). No globals are added.
- Vitest fake timers leaking into other tests: each timing test enables and restores them locally.

## References
- `src/platforms/zalo/history/{store-reader,cdp,importer,cli,types}.ts`, `tests/zalo-history-*.test.ts`.
- Static read of `/Applications/Zalo.app/Contents/Resources/app.asar` (Zalo PC 26.11.20), read-only.
- Skills consulted: `kiro-spec-design` rules (discovery-light, principles, synthesis, review gate). No domain library skill applies (no new library, no UI).

# Design Validation (2026-12-04)

- Decision: GO, with three fixes applied to `design.md`: one unambiguous deadline rule (a final check at the budget), a new `store-probe.ts` to respect the 200-line limit, and the live check made an explicit release gate.
- Static read of Zalo PC 26.11.20 (`app.asar`, read-only, app not launched): module `tPRg` (chunk `default-login-startup-main-startup`) calls `require("XS0u")` before recording `LOAD_APP_SCRIPT`; `login-startup` and `main-startup` both require `tPRg`; `main-startup` also requires `XS0u` directly. This answers gap research question 2 statically. Live behaviour is still unverified.

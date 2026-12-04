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

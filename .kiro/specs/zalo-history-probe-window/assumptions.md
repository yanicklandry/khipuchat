## Spec folder and description source
- Run: mx8llb29dyiy
- Phase: init
- Question: Should the existing folder with only brief.md be reused, and is the brief enough as the project description without clarification?
- Decision: Reused the folder and name zalo-history-probe-window; took the description from brief.md, with English as the spec language. The affected person is taken to be the khipuchat user running `khipu import zalo-history` (the brief implies this without naming it).
- Alternatives: create a numbered copy of the folder; ask for further clarification before initializing
- Impact: low
- Reversible: yes
- Status: assumed

## Length of the waiting window
- Run: mx8llb29dyiy
- Phase: requirements
- Question: How long should the importer wait for the store, and should it be fixed or adaptive?
- Decision: Up to 180 s (three times today's window), ending as soon as the store is available. Fixed versus adaptive pacing is left to design. No real measurement of the slow load exists beyond 'more than 60 s'.
- Alternatives: 120 s; 300 s; user-configurable option
- Impact: medium
- Reversible: yes
- Status: assumed

## What counts as a slow load versus a broken module map
- Run: mx8llb29dyiy
- Phase: requirements
- Question: An unresolved store module looks the same whether it is slow or has really moved. How should a timeout be classified?
- Decision: A store never available within the window (including page loader missing or a persisting renderer exception during the check) is reported as 'may still be loading, retry', with a secondary hint that repeated failures may mean the importer needs updating. An available store lacking read functions, or bad data, stays 'importer needs updating'. Persisting protocol or connection errors keep their existing attach messages.
- Alternatives: keep unresolved module as unsupported after the longer window; remember earlier timeouts and escalate on the second run
- Impact: medium
- Reversible: yes
- Status: assumed

## Login wait is not lengthened
- Run: mx8llb29dyiy
- Phase: requirements
- Question: The login check shares the retry count with the store probe. Should it get the longer window too?
- Decision: No: a logged-out user is told no later than today.
- Alternatives: lengthen both waits
- Impact: medium
- Reversible: yes
- Status: assumed

## Progress output cadence
- Run: mx8llb29dyiy
- Phase: requirements
- Question: When and how often should waiting progress be printed?
- Decision: Nothing for the first 10 s, then a first notice, then at least every 30 s with time waited and maximum.
- Alternatives: a line on every check; a single notice only
- Impact: low
- Reversible: yes
- Status: assumed

## Interrupt, hang and docs handling
- Run: mx8llb29dyiy
- Phase: requirements
- Question: How should Ctrl-C and a hung check behave in the longer wait, and does the README change?
- Decision: Ctrl-C ends the wait within 5 s; a hung check or lost connection still fails at once; the README failure description is updated. No automatic re-run of the import.
- Alternatives: retry hung checks within the window; leave the README as is; auto-retry the import once
- Impact: low
- Reversible: yes
- Status: assumed

## Probe side effect versus the brief's slow-load explanation
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: Static reading of Zalo PC 26.11.20 shows the current probe can leave the store module cached as empty if it runs before the module's chunk loads, so the failure may not be slowness alone. Should the spec be revised or stopped?
- Decision: Keep the approved scope and requirements unchanged; record the finding in research.md and have design make the readiness check side-effect free (within the in-scope readiness probe), to be confirmed on the real app.
- Alternatives: lengthen the window only, as the brief suggests; revise requirements first; stop as a blocker until reproduced live
- Impact: high
- Reversible: yes
- Status: assumed

## Reading the installed Zalo PC bundle for gap analysis
- Run: mx8llb29dyiy
- Phase: validate-gap
- Question: May the installed app's code be read to check how the store module loads?
- Decision: Read the bundle of /Applications/Zalo.app statically and read-only. The app was not launched or modified, and no user data was opened.
- Alternatives: leave the loader behaviour as a design research item; run a live probe against the app
- Impact: low
- Reversible: yes
- Status: assumed

## Requirements auto-approved for design
- Run: mx8llb29dyiy
- Phase: design
- Question: Requirements are not yet approved in spec.json; may design proceed?
- Decision: Proceeded under the -y flag and set approvals.requirements.approved to true.
- Alternatives: stop until a human approves requirements
- Impact: low
- Reversible: yes
- Status: assumed

## Readiness signal: wait for the app to load the store itself
- Run: mx8llb29dyiy
- Phase: design
- Question: Which side-effect-free readiness check should replace the probe that requires XS0u itself?
- Decision: B2: push nothing before the loader boots; after boot, get the require function through one helper module (khipu-require, fixed chunk id khipu-probe) and treat the store as ready only when require.c.XS0u.l is true. Never require XS0u in the probe. Confirmed statically on 26.11.20 that require.c and require.m are exposed and l is set after the factory returns. Live verification (logged in and logged out) is planned as a manual check before release.
- Alternatives: lengthen the window only; scan webpackJsonp entries for XS0u; require XS0u and roll back new cache entries on failure
- Impact: high
- Reversible: yes
- Status: assumed

## No fallback self-require for lazily loaded stores
- Run: mx8llb29dyiy
- Phase: design
- Question: If Zalo PC does not load XS0u by itself in some state (for example logged out), should the importer force the load after a grace period?
- Decision: No fallback. That state ends with store_not_ready after 180 s; recorded as a risk and revalidation trigger, to be settled by the live check.
- Alternatives: transactional self-require after a grace period; mention logging in inside the timeout message
- Impact: medium
- Reversible: yes
- Status: assumed

## Wait logic in a separate module with timer-driven progress
- Run: mx8llb29dyiy
- Phase: design
- Question: Where does the deadline, pacing, progress and abort logic live, and how is the 30 s cadence guaranteed when a check can take up to 65 s?
- Decision: New history/ready-wait.ts with a generic waitFor(check, policy, hooks). Progress comes from its own timer (10 s, then every 30 s), independent of checks. Fixed 2 s pacing, no backoff. The last check starts at the 180 s budget.
- Alternatives: keep the loop in store-reader.ts; emit progress only between checks; shorten the probe's renderer timeout
- Impact: low
- Reversible: yes
- Status: assumed

## Abort handled inside the wait
- Run: mx8llb29dyiy
- Phase: design
- Question: Is closing the CDP session enough to meet the 5 s interrupt limit during the wait?
- Decision: No guarantee, so the wait races each check and pause against the abort signal and returns interrupted at once; existing teardown closes the session and relaunches Zalo PC.
- Alternatives: rely on the session close resolving pending calls; shorten pauses only
- Impact: low
- Reversible: yes
- Status: assumed

## New error kind store_not_ready
- Run: mx8llb29dyiy
- Phase: design
- Question: How is the timeout represented and worded?
- Decision: New ImportError member { kind: 'store_not_ready', step: 'shape', zaloVersion, waitedMs, detail }. Message says Zalo PC did not finish loading within N seconds, may still be loading, nothing imported, re-run; and that repeated failures may mean the importer needs updating. Progress lines are formatted in importer.ts (formatStoreWait), next to formatReadiness. A recurring CDP protocol error at the deadline keeps its attach_failed message.
- Alternatives: reuse shape_unrecognised with a flag; add a new ImportStep 'store'; format progress lines in cli.ts
- Impact: low
- Reversible: yes
- Status: assumed

## Testing with Vitest fake timers, no clock port
- Run: mx8llb29dyiy
- Phase: design
- Question: Should a clock be injected to test the 180 s wait without real waiting?
- Decision: No clock port. The wait uses global timers and Date.now; tests use Vitest fake timers (already used in zalo-history-cdp tests). The PROBE expression is tested in a Node vm context with a minimal webpack 4 loader fixture. Option readyTries is renamed loginTries and keeps its default of 30.
- Alternatives: inject a now/sleep clock with a virtual-time helper; keep the readyTries name
- Impact: low
- Reversible: yes
- Status: assumed

## Design validation outcome and fixes applied
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: Is the design a GO, and may the review's suggested fixes be applied to design.md?
- Decision: GO. Applied the fixes to design.md and noted them in research.md; requirements and approvals in spec.json are unchanged.
- Alternatives: NO-GO and re-run design; report the issues without editing
- Impact: low
- Reversible: yes
- Status: assumed

## Final check at the 180 s boundary
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: The design said both that checks start only below the budget and that the last check starts at 180 s. Which rule holds, and does it satisfy requirement 1.3?
- Decision: Exactly one final check starts when the last pause reaches the budget, none after it; it counts as the single check allowed past the budget by 1.3.
- Alternatives: no check at the budget (time out right after the last pause); compare elapsed time again after each pause
- Impact: low
- Reversible: yes
- Status: assumed

## Probe logic in its own module
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: The planned changes would push importer.ts (198 lines) and likely store-reader.ts past the 200-line steering limit. Where does the new code go?
- Decision: New history/store-probe.ts holds PROBE, READ_FNS, the probe marker, classification, STORE_WAIT and formatStoreWait; importer.ts grows by at most 2 lines.
- Alternatives: accept the overrun; put formatStoreWait in a separate readiness text module
- Impact: low
- Reversible: yes
- Status: assumed

## Live verification is a release gate, not a design blocker
- Run: mx8llb29dyiy
- Phase: validate-design
- Question: The passive readiness check relies on Zalo PC loading XS0u itself, which has not been observed live. Block the design until it is?
- Decision: Proceed. A read-only static read of 26.11.20 shows both startup paths requiring it; tasks must carry a separate manual verification task, unchecked until a person runs it. The app was not launched.
- Alternatives: stop until verified live; add a fallback self-require
- Impact: high
- Reversible: yes
- Status: assumed

## Design and tasks auto-approved
- Run: mx8llb29dyiy
- Phase: tasks
- Question: Design is not yet approved in spec.json; may tasks be generated and approved?
- Decision: Proceeded under the -y flag: approved requirements, design and tasks, and set ready_for_implementation to true. Task-graph sanity review ran independently (NEEDS_FIXES, repaired, then PASS).
- Alternatives: stop until a human approves design and tasks
- Impact: low
- Reversible: yes
- Status: assumed

## Manual verification task marked blocked
- Run: mx8llb29dyiy
- Phase: tasks
- Question: The task rules exclude user testing, but the design requires an unchecked manual verification task. How should it appear so autonomous implementation does not tick it?
- Decision: Kept it as task 4 with a _Blocked:_ note, which kiro-impl skips. A person removes the note and records the results.
- Alternatives: leave it out of tasks.md; list it unmarked and rely on its wording
- Impact: medium
- Reversible: yes
- Status: assumed

## README update inside an implementation task
- Run: mx8llb29dyiy
- Phase: tasks
- Question: The task rules exclude documentation tasks, but the README text is in the approved scope. Where does it go?
- Decision: Folded into task 3.2, so the README changes when the behaviour becomes real. Tasks run sequentially with no parallel markers, as each depends on the one before.
- Alternatives: separate documentation task; update it with the message in task 1
- Impact: low
- Reversible: yes
- Status: assumed

## Throwing progress hook rejects the wait
- Run: mx8llb29dyiy
- Phase: impl
- Question: The design does not say what happens if the progress hook throws inside a timer. How should it be handled?
- Decision: The wait clears its timers and listener and rejects, like an unexpected error from the check.
- Alternatives: swallow the error; let it become an uncaught exception
- Impact: low
- Reversible: yes
- Status: assumed

## Probe classification cases outside the design table
- Run: mx8llb29dyiy
- Phase: impl
- Question: The table does not name the protocol pending note, a missing default export, or other attach causes such as connect. How should they read?
- Decision: Note "protocol error: <message>"; "missing store functions: default export"; any other error is failed at once.
- Alternatives: separate wording for a missing default export; keep other causes pending
- Impact: low
- Reversible: yes
- Status: assumed

## Final validation verdict with the manual gate open
- Run: mx8llb29dyiy
- Phase: impl
- Question: All code tasks pass, but the real Zalo PC check (task 4) cannot be run unattended. Is the feature GO?
- Decision: Report MANUAL_VERIFY_REQUIRED, not GO. Task 4 stays unchecked and the feature is not reported as verified.
- Alternatives: report GO on automated evidence alone; treat the open gate as a run blocker
- Impact: medium
- Reversible: yes
- Status: assumed

## Validate-impl verdict and extra simulated check
- Run: mx8llb29dyiy
- Phase: validate-impl
- Question: Task 4 (real Zalo PC) is still open. What verdict, may a simulated end-to-end check stand in for it, and should the small cosmetic finding be fixed?
- Decision: MANUAL_VERIFY_REQUIRED. Ran a temporary real-timer script outside the repo (real CDP client, store reader and importer against the webpack 4 fixture) as added integration evidence only; it does not replace task 4. Zalo PC was not launched. No code changed. Noted, not fixed: a hung final check can print a progress line with a time above the 180 s maximum.
- Alternatives: GO on automated evidence; run the real-app check unattended; cap the progress line at the maximum
- Impact: medium
- Reversible: yes
- Status: assumed

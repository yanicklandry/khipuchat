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

## Feature name and spec folder
- Run: mx8llb29dyiy
- Phase: init
- Question: Which feature name and folder should this spec use, given the folder already holds brief.md?
- Decision: Use `setup-sync-stale-path` and reuse the existing folder, keeping brief.md unchanged.
- Alternatives: Create a suffixed copy (setup-sync-stale-path-2); pick a broader name such as background-sync-agent
- Impact: low
- Reversible: yes
- Status: assumed

## Project description source
- Run: mx8llb29dyiy
- Phase: init
- Question: Is brief.md enough to describe who has the problem, the current situation and the desired change?
- Decision: Yes. Copy brief.md into requirements.md and add one line naming the affected user: a macOS khipuchat user relying on `khipu setup-sync` for background sync.
- Alternatives: Ask for clarification; summarize the brief instead of copying it
- Impact: low
- Reversible: yes
- Status: assumed


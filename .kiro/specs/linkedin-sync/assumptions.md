## Project description summarizes the brief
- Run: mya64936k6y6
- Phase: init
- Question: Should requirements.md hold the whole brief, or a summary that points to it?
- Decision: A summary (who, current situation, what should change, constraints) that names brief.md as the full input, which applies wherever the summary is shorter.
- Alternatives: copy the whole brief into requirements.md; use only the feature name
- Impact: low
- Reversible: yes
- Status: assumed

## Sync status leaves LinkedIn out
- Run: mya64936k6y6
- Phase: requirements
- Question: The brief does not say whether `khipu sync` (the status list) shows LinkedIn. Should it?
- Decision: No. LinkedIn is left out of the status list, because it has no sync time.
- Alternatives: show it with the time of the last import; show it as import-only
- Impact: low
- Reversible: yes
- Status: assumed

## LinkedIn accounts listed in the configuration
- Run: mya64936k6y6
- Phase: requirements
- Question: What happens when khipu.config.json lists a LinkedIn account?
- Decision: Nothing changes: it is still never synced, not listed in the status and not reported by the doctor. The import needs no configuration entry.
- Alternatives: report it as a configuration mistake; require an entry before importing
- Impact: low
- Reversible: yes
- Status: assumed

## Edited messages are kept in both versions
- Run: mya64936k6y6
- Phase: requirements
- Question: The export has no message id and identity comes from the content, so what happens when a message was edited between two exports?
- Decision: The edited message is stored as a new one and the earlier version stays. The README says so.
- Alternatives: ignore the content in the identity, which would merge different messages sent in the same second
- Impact: medium
- Reversible: yes
- Status: assumed

## Messages missing from a newer export are kept
- Run: mya64936k6y6
- Phase: requirements
- Question: Should a message deleted on LinkedIn be removed from the archive by a later import?
- Decision: No. The import only adds messages and sent marks.
- Alternatives: remove messages that a newer export no longer holds
- Impact: low
- Reversible: yes
- Status: assumed

## Attachment addresses are not stored
- Run: mya64936k6y6
- Phase: requirements
- Question: The brief says attachments are not downloaded. Should their addresses be stored?
- Decision: No. They need a signed-in browser and would show up as noise in search. A message with only an attachment is stored as type `other`.
- Alternatives: append the addresses to the message text
- Impact: low
- Reversible: yes
- Status: assumed

## Unusable Profile.csv counts as absent
- Run: mya64936k6y6
- Phase: requirements
- Question: Which owner rule applies when Profile.csv is unreadable or holds no name?
- Decision: The rule for exports without Profile.csv, the same as when two Profile.csv files disagree.
- Alternatives: stop the import; treat the owner as unknown
- Impact: low
- Reversible: yes
- Status: assumed

## Exit status when the owner is not recognised
- Run: mya64936k6y6
- Phase: requirements
- Question: Is an import that could not recognise the owner a success?
- Decision: Yes, status 0 with a clear message about `--me`: all messages are stored and a second run repairs the marks.
- Alternatives: exit with status 1
- Impact: low
- Reversible: yes
- Status: assumed

## Damaged messages.csv and exports without messages
- Run: mya64936k6y6
- Phase: requirements
- Question: What happens when a messages.csv is cut off or malformed, or is valid but holds nothing to import?
- Decision: A damaged file stops the import before anything is stored (status 1). A valid file with nothing to import prints its counts (status 0).
- Alternatives: import the readable rows of a damaged file; treat an empty export as an error
- Impact: low
- Reversible: yes
- Status: assumed

## A wrong --me address leaves marks that stay
- Run: mya64936k6y6
- Phase: requirements
- Question: The archive can add a sent mark but never remove it, and the brief forbids changing that. How should the import handle a valid but wrong `--me` address?
- Decision: Keep the limit, and warn about it in the command's usage and in the README. An address that matches no profile already stops the import.
- Alternatives: add a way to clear sent marks; ask for confirmation before using --me
- Impact: medium
- Reversible: no
- Status: assumed

## Gap analysis before the requirements are approved
- Run: mya64936k6y6
- Phase: validate-gap
- Question: The requirements are generated but not approved. Should the gap analysis wait?
- Decision: No. It ran on the generated requirements and changed neither them nor their approval.
- Alternatives: stop until the requirements are approved
- Impact: low
- Reversible: yes
- Status: assumed

## The real export was not opened
- Run: mya64936k6y6
- Phase: validate-gap
- Question: May the analysis read the owner's own LinkedIn export to settle open points of the format?
- Decision: No. The analysis used the format described in the brief and synthetic files. Points it could not settle are listed as research needed in research.md.
- Alternatives: read the real export locally and record only facts about its format
- Impact: low
- Reversible: yes
- Status: assumed

## Recommended approach for the design
- Run: mya64936k6y6
- Phase: validate-gap
- Question: Which implementation approach should the design start from?
- Decision: Option C of research.md: a new LinkedIn importer that shares the existing zip and folder reading, and one platform list split into synced and import-only names. The design phase makes the final choice.
- Alternatives: extend the Facebook importer and add exceptions for LinkedIn (A); build everything separately (B)
- Impact: medium
- Reversible: yes
- Status: assumed

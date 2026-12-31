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

## Requirements approved by the -y flag
- Run: mya64936k6y6
- Phase: design
- Question: The requirements were generated but not approved. May the design start?
- Decision: Yes. The command was run with -y, which approves the requirements. The design itself stays unapproved.
- Alternatives: stop until a person approves the requirements
- Impact: low
- Reversible: yes
- Status: assumed

## Message identity is fixed
- Run: mya64936k6y6
- Phase: design
- Question: Which exact bytes make up the id of a LinkedIn message?
- Decision: SHA-256 of the JSON array [conversation id, time in seconds, subject, content, repeat counter], first 32 hex digits after `export:`. A test pins one value. It cannot change after the first real import without storing every message twice.
- Alternatives: SHA-1 over fields joined with NUL, as the Facebook importer does; include the sender
- Impact: high
- Reversible: no
- Status: assumed

## Strict reading of messages.csv
- Run: mya64936k6y6
- Phase: design
- Question: Real exports were not checked for quotes inside unquoted fields. Should the reader accept them?
- Decision: No. Any irregularity, invalid UTF-8 included, stops the import before anything is stored. Accepting such files later would not change the ids of stored messages.
- Alternatives: accept stray quotes with relax_quotes; import the readable rows only
- Impact: medium
- Reversible: yes
- Status: assumed

## Two new packages
- Run: mya64936k6y6
- Phase: design
- Question: May the feature add dependencies for CSV and HTML entities?
- Decision: Yes: csv-parse (MIT) and entities (BSD-2-Clause). Both are free and have no dependencies or install scripts.
- Alternatives: papaparse; a hand-written parser and entity table
- Impact: low
- Reversible: yes
- Status: assumed

## Shared export reader moved
- Run: mya64936k6y6
- Phase: design
- Question: Where should the zip and folder reading live, and does its new checksum check apply to Facebook?
- Decision: It moves to src/export-source.ts. Only LinkedIn turns the checksum check on, so the Facebook import behaves as before.
- Alternatives: import it from the Facebook folder; copy it; check checksums for both
- Impact: low
- Reversible: yes
- Status: assumed

## LinkedIn entries in khipu.config.json are ignored
- Run: mya64936k6y6
- Phase: design
- Question: What do the account registry and the doctor do with a LinkedIn entry?
- Decision: They drop it before reading anything else, so it resolves no variable, is not reported, and does not switch off the .env setup of other platforms when it is the only entry.
- Alternatives: resolve it like other entries; report it as unknown
- Impact: low
- Reversible: yes
- Status: assumed

## Rows without a conversation id
- Run: mya64936k6y6
- Phase: design
- Question: The requirements do not say what happens to a row with an empty conversation id.
- Decision: Skip and count it, and print that count only when it is above zero.
- Alternatives: treat the file as damaged; put all such rows in one chat
- Impact: low
- Reversible: yes
- Status: assumed

## Conversations without a message to store
- Run: mya64936k6y6
- Phase: design
- Question: Does a conversation with only drafts or skipped rows create a chat, and does a wrong --me stop an import that has nothing to store?
- Decision: No chat is created, but the conversation counts as read. With nothing to store, the counts are printed with status 0, also when --me matches no profile.
- Alternatives: create empty chats; stop with status 1
- Impact: low
- Reversible: yes
- Status: assumed

## Names and participants in unclear cases
- Run: mya64936k6y6
- Phase: design
- Question: How is a group member named who never wrote there, and when does a recipient text without any address count as a participant?
- Decision: The name comes from the person's newest message anywhere in the export. The recipient text counts only when the conversation would otherwise have a single participant.
- Alternatives: leave silent members unnamed; always count the recipient text
- Impact: low
- Reversible: yes
- Status: assumed

## Form of converted HTML
- Run: mya64936k6y6
- Phase: design
- Question: How are links and div tags shown after HTML conversion?
- Decision: A link becomes its text followed by its address in parentheses. A div starts a new line, like a paragraph, so that words do not run together; the brief names only br, p and li.
- Alternatives: address without parentheses; remove div tags without a line break
- Impact: low
- Reversible: yes
- Status: assumed

## Platform names shown in the web UI
- Run: mya64936k6y6
- Phase: design
- Question: How does the web UI show the label LinkedIn when it has no icon?
- Decision: Badges of platforms without an icon show the letter and the name, and tooltips show the name instead of the id. This also changes Slack, Signal and plugin platforms.
- Alternatives: tooltip only; special case for LinkedIn
- Impact: low
- Reversible: yes
- Status: assumed

## Design review: GO with two fixes applied
- Run: mya64936k6y6
- Phase: validate-design
- Question: The review found two gaps with local fixes. Should they be fixed in design.md now, or sent back to the design phase?
- Decision: Fixed in design.md now, and the review result is GO. The design approval in spec.json was not changed.
- Alternatives: NO-GO and run the design phase again; leave the fixes to the tasks phase
- Impact: low
- Reversible: yes
- Status: assumed

## Search vector of a renamed chat
- Run: mya64936k6y6
- Phase: validate-design
- Question: When an import renames a chat and stops before indexing, the next run sees no name change. How does the chat get a vector under its new name?
- Decision: The rename deletes the chat's old vector in the same transaction, and `embedNewChats` fills in every missing one. This adds one small helper, `deleteChatVector`, to src/vec-db.ts and replaces the use of `reembedChats`.
- Alternatives: re-embed every chat of the export on each run; accept the old vector until a full index rebuild
- Impact: low
- Reversible: yes
- Status: assumed

## An export with a single profile and no member name
- Run: mya64936k6y6
- Phase: validate-design
- Question: Without --me and a usable Profile.csv, is the only profile in the input the owner? Requirement 3.4 compares it with "any other profile", and there is none.
- Decision: No. The owner is unknown and the output says to use --me. The one profile may be the contact, and a wrong sent mark cannot be removed.
- Alternatives: take the only profile as the owner; require a minimum number of conversations
- Impact: medium
- Reversible: yes
- Status: assumed

## Design and tasks approved by the -y flag
- Run: mya64936k6y6
- Phase: tasks
- Question: The design was generated but not approved. May the tasks be generated and approved?
- Decision: Yes. The command was run with -y, which approves requirements, design and tasks. Both review gates still ran, and the second independent review gave PASS.
- Alternatives: stop until a person approves the design
- Impact: medium
- Reversible: yes
- Status: assumed

## Documentation tasks in the plan
- Run: mya64936k6y6
- Phase: tasks
- Question: The task rules leave out documentation work, but requirement 10 asks for README content. Does it get a task?
- Decision: Yes, one task (5.4), because every requirement must be covered.
- Alternatives: leave requirement 10 without a task
- Impact: low
- Reversible: yes
- Status: assumed

## Web platform filter in the design's test list
- Run: mya64936k6y6
- Phase: tasks
- Question: The design's test section named web routes with `platform=linkedin`, but those routes only take an account; the web page filters by platform itself. Add a route filter, or correct the text?
- Decision: Corrected that one line in design.md. Task 5.1 tests the existing options and adds no new filter.
- Alternatives: add a platform filter to the web routes
- Impact: low
- Reversible: yes
- Status: assumed

## How the full test suite is run during implementation
- Run: mya64936k6y6
- Phase: impl
- Question: One serial run of the whole suite takes over four minutes, and every reviewer runs it. May it be run faster?
- Decision: Yes. A helper outside the repository runs every test file in five independent groups at the same time (about 70 seconds). Tests that use ports stay together in one serial group, and a lock keeps two suite runs apart. A first run gave the same totals as the serial one. The npm scripts and CI do not change.
- Alternatives: run npm test each time; run fewer tests per review
- Impact: low
- Reversible: yes
- Status: assumed

## The zip writer of the test helper has its own file
- Run: mya64936k6y6
- Phase: impl
- Question: The design names one test helper file, and it reached the 200-line limit. May it be split?
- Decision: Yes. The zip writer is in tests/helpers/zip-writer.ts, and tests/helpers/linkedin-export.ts exports it again, so tests still import one file.
- Alternatives: keep one file of about 200 lines; shorten the helper
- Impact: low
- Reversible: yes
- Status: assumed

## Order of lower case and NFC in the compared forms
- Run: mya64936k6y6
- Phase: impl
- Question: The design applies NFC before lower case. For 23 rare letters this gives two forms for addresses that differ only in letter case, which requirements.md calls the same address. Keep the order?
- Decision: No. Lower case now comes first, then NFC, for addresses and names. The design text is updated. The form is permanent after the first import, so it was changed before release.
- Alternatives: keep the design's order and accept the rare cases; apply NFC twice
- Impact: low
- Reversible: no
- Status: assumed

## Table and HTML cases that the design leaves open
- Run: mya64936k6y6
- Phase: impl
- Question: What happens with a header that names one column twice, rows that end in a lone CR, and an HTML link that is never closed?
- Decision: The first two make the file damaged, because a guess could store wrong values. A link that is never closed ends at the next link or at the end of the content, with its address there.
- Alternatives: take the first of two equal columns; accept a lone CR as a line end; leave an unclosed link as text
- Impact: low
- Reversible: yes
- Status: assumed

## Letters whose capital does not map back
- Run: mya64936k6y6
- Phase: impl
- Question: About a hundred characters, such as the sharp s and the dotless i, give another letter when a capital is lowered again. Names or addresses in capitals and in lower case then count as different. Add case folding?
- Decision: No. The design asks for lower case, and the case only matters when one name or address appears in both forms in the export.
- Alternatives: full Unicode case folding; a table of special letters
- Impact: low
- Reversible: no
- Status: assumed

## A messages file with a missing column and a broken row
- Run: mya64936k6y6
- Phase: impl
- Question: Is such a file reported as damaged or as lacking a column?
- Decision: Damaged. The whole table is parsed before the columns are checked. Nothing is stored in both cases.
- Alternatives: name the missing column first
- Impact: low
- Reversible: yes
- Status: assumed

## A less-than sign inside a quoted HTML attribute
- Run: mya64936k6y6
- Phase: impl
- Question: Is a tag such as a link with a raw less-than sign in its address recognised?
- Decision: No. The tag stays in the text as it is, so nothing is lost. This keeps the conversion time in line with the length, and addresses normally encode this sign.
- Alternatives: a second pass that reads quoted values; an HTML parser
- Impact: low
- Reversible: yes
- Status: assumed

## A closed account next to one recipient with an address
- Run: mya64936k6y6
- Phase: impl
- Question: A message to one person with an address and one closed account has a single recipient address but two names in its recipient text. Is that text still the name of the profile?
- Decision: No. A recipient text that lists LinkedIn Member next to other names is not used as a profile's name. The text is refused as a whole, never split.
- Alternatives: use the whole text, which would show the name with LinkedIn Member behind it in other conversations too; cut the closed account out of the text
- Impact: low
- Reversible: yes
- Status: assumed

## A conversation without any recipient text
- Run: mya64936k6y6
- Phase: impl
- Question: When only one person wrote and the export gives no recipient text, is there a second, unknown participant?
- Decision: No. Counting one would turn a private chat into a group, and a stored group stays a group. Only a recipient text that says something, such as LinkedIn Member, adds a participant.
- Alternatives: count a closed account, as for a sender without a name
- Impact: medium
- Reversible: no
- Status: assumed

## Message planning cases that the design leaves open
- Run: mya64936k6y6
- Phase: impl
- Question: What happens with HTML content that holds no text, with the sender when one message is in several files, and with equal times?
- Decision: HTML without text counts as no text: stored as type other when there is an attachment or a subject line, else skipped and counted as empty. The sender name and text come from the first file in path order. Of equal times, the first in the file is the newest. Message planning is its own module, plan-messages.ts, to keep the files short.
- Alternatives: store the raw HTML; take the sender from the last file; one longer plan.ts
- Impact: low
- Reversible: yes
- Status: assumed

## Correction: HTML without text under a subject line
- Run: mya64936k6y6
- Phase: impl
- Question: The entry "Message planning cases that the design leaves open" says that HTML without text is stored as type other when there is a subject line. Is that right?
- Decision: No, only for an attachment without a subject. With a subject line, the subject is the text and the type is text, as the design says. The code always did this.
- Alternatives: none
- Impact: low
- Reversible: yes
- Status: assumed

## Chat titles and recipient texts from skipped rows
- Run: mya64936k6y6
- Phase: impl
- Question: The newest title and the recipient text of the owner's newest row: do rows that are skipped for their date or for being empty count?
- Decision: Yes, as for the participants. Only drafts do not count. When the newest row of the owner has no recipient text, no older one is used and the chat gets its name from the participants.
- Alternatives: only rows that become messages; the newest row with a recipient text
- Impact: low
- Reversible: yes
- Status: assumed

## Token ids in the model library's own error log
- Run: mya64936k6y6
- Phase: impl
- Question: When the embedding model fails while it computes a vector, the model library itself logs the token ids of the text, for every platform. Turn that log off in this feature?
- Decision: No. It is shared code that every platform uses, the design uses those helpers as they are, and the failure is rare. Reported as a follow-up for the shared embedding code.
- Alternatives: set the library's log level to none in src/embeddings.ts, which hides its warnings for all platforms
- Impact: low
- Reversible: yes
- Status: assumed

## An archive setting that names a directory
- Run: mya64936k6y6
- Phase: impl
- Question: The error table shows only an error code when the archive cannot be opened. When the archive setting names a directory, the shared resolver prints that path and stops the command. Change that for this import?
- Decision: No. The path is the user's own setting, nothing from the export, and every other command prints the same line. The status is 1 and nothing is stored.
- Alternatives: a second resolver that prints only a code
- Impact: low
- Reversible: yes
- Status: assumed

# Implementation Plan

> Files, types and rules are fixed in `design.md`; a task names a rule, the design gives its details. All test data is synthetic and built by the shared helper of tasks 1.2 and 1.4 (requirement 9.5): never open, copy or quote a real export.
>
> Shared files: 1.2 creates the test helper file with its zip writer and the export reader test file, and 1.4 extends both; 2.4 creates a test file for the display names; 1.3 creates `tests/import-only-platform.test.ts` and only 5.2 extends it. `src/khipu.ts` is edited by 2.2 and then 4.5. The rows test file is created by 3.1 and extended by 3.4 and 3.5; the owner test file is created by 3.6 and extended by 3.7; the plan test file is created by 3.8 and extended by 3.9; the store test file is created by 4.1 and extended by 4.2 and 5.1; the command test file is created by 4.3 and extended by 4.4, 4.5 and 5.3.
>
> Every task ends with `npm run typecheck` clean and the tests it names passing. No test may open the real archive or import the daemon entry without its opt-in.

- [x] 1. Foundation: packages, shared reading, platform lists, test data
- [x] 1.1 Add the CSV and HTML entity packages
  - Declare both packages in the versions the design names, so that the entity package no longer depends on the old copy brought in by another package
  - Check that neither package brings its own dependencies or an install script
  - Done when a clean install succeeds, both packages resolve to the declared versions from the project's own code, and typecheck and the existing tests pass
  - _Requirements: 2.4, 4.5_

- [x] 1.2 Share the export file reader and add checksum verification
  - Move the read-only folder and zip reader out of the Facebook importer to its shared place, and point the Facebook importer and its tests at it
  - Add an opt-in check that compares each zip entry's length and checksum with the zip directory and fails on a difference; the Facebook importer does not turn it on
  - Create the shared test helper file with a small zip writer that sets valid checksums and can alter the bytes of an entry; leave the private writer in the Facebook tests as it is
  - Test that a zip with altered bytes is refused with the check and read as before without it, that an intact zip and a folder are read in both modes, and that reading leaves the input files unchanged
  - Done when the new reader tests pass and the Facebook import tests pass with only their import path changed
  - _Boundary: export-source_
  - _Requirements: 1.7, 2.8, 2.10_

- [x] 1.3 Separate synced platforms from import-only platforms in every sync path
  - Integration task: the new name makes the compiler and existing status tests fail until all users of the platform list are changed, so these edits belong together
  - Add `linkedin` as the only import-only built-in platform, next to the list of synced ones; the list of all built-in platforms holds both, so a plugin cannot take the name
  - Make full sync, the daemon and the host and credential rules use the synced names only; asking for the rules of an import-only platform is a clear error
  - Add the list of synced platforms, plugins included, to the platform registry, and make the sync status and the doctor use it
  - Add the shared rule that removes import-only keys from a configuration object, for task 2.1
  - Test that a full sync starts nothing and prints nothing for LinkedIn, that status and doctor do not list it with LinkedIn messages in the archive, and that a plugin named `linkedin` is refused with the usual built-in conflict report
  - Done when these tests pass and the existing sync, daemon, status, doctor and plugin tests pass without changed expectations for other platforms
  - _Boundary: platform types, platform-registry, sync-all, watch, platform-capabilities, sync status, doctor_
  - _Requirements: 8.2, 8.3, 8.4, 8.6, 8.7_

- [x] 1.4 Build the synthetic LinkedIn export helper for tests
  - Build message and profile CSV files from plain row values, with a choice of columns, header names, column order, lines above the header and line endings, and correct quoting
  - Extend the helper file of 1.2: write them as a folder, or with its zip writer as a zip, at any folder depth and with several message files; offer a way to damage a file or zip
  - Use invented names and addresses only
  - Done when a test reads a generated folder and a generated zip through the shared reader with verification on and gets the same bytes from both
  - _Requirements: 9.5_

- [x] 1.5 Add the two archive helpers the importer needs
  - Add a read-only lookup of a stored chat's row number, name and type by platform, account and external id
  - Add the removal of one chat's search vector, using the same delete that replacing a vector does today
  - Leave the schema, the insert helpers and all other helpers as they are
  - Done when tests show that the lookup returns the stored chat, and nothing for another account or an unknown id, and that a chat whose vector was removed is reported as not indexed again
  - _Boundary: db, vec-db_
  - _Requirements: 5.4, 5.12, 5.13, 7.3_

- [x] 2. Import-only platform in configuration, commands and display
- [x] 2.1 (P) Ignore LinkedIn entries in the account configuration
  - Drop import-only keys right after the configuration file is parsed, in the account registry and in both doctor checks that read the file, before any other test of its content
  - Test an entry that names an unset variable, and a file whose only entry is LinkedIn: no error, no report about it, and the `.env` setup of the other platforms still works
  - Done when the account registry and both doctor check test files hold these cases and pass
  - _Boundary: account-registry, doctor environment checks, doctor archive checks_
  - _Depends: 1.3_
  - _Requirements: 1.3, 8.4, 8.5, 8.7_

- [x] 2.2 (P) Answer a request to sync LinkedIn with the import command
  - For the platform name alone and with an account, answer before accounts are looked up and before plugins are loaded: LinkedIn is imported and not synced, followed by the import command, with status 1
  - Take the command text from a table that the compiler requires to cover every import-only platform
  - List synced names in the sync help and in the unknown-platform message, and all built-in names in the help of the search platform filter
  - Done when router tests show the exact answer and status for both forms, with account and plugin lookups that fail the test if they are called
  - _Boundary: khipu router_
  - _Depends: 1.3_
  - _Requirements: 7.2, 8.1, 8.5_

- [x] 2.3 (P) Accept `linkedin` in the platform filters
  - Accept and list every built-in platform in the CLI filters, and list them in the platform description of the MCP chat listing
  - Update the exact lists of valid platforms in the existing plugin CLI filter tests
  - Confirm with tests that triage rules and notification settings accept the name through the built-in list, without a change of their own
  - Done when CLI filter tests accept `linkedin`, an unknown name still gives an error that lists it among the valid names, and the MCP tool description names it
  - _Boundary: cli-filters, tool-registry_
  - _Depends: 1.3_
  - _Requirements: 7.2_

- [x] 2.4 (P) Give every built-in platform one display name
  - Create the shared table of display names, which the compiler requires to be complete, with the id itself as the name of a plugin platform
  - Make notifications take their names from it, keeping their own text for a missing platform
  - Done when the existing notification tests pass unchanged and a test shows `LinkedIn` for `linkedin` and the id for a plugin platform
  - _Boundary: platform-labels, notify redact_
  - _Depends: 1.3_
  - _Requirements: 7.5_

- [x] 2.5 Show platform names in the web UI
  - Embed the display names beside the icons and use them for the tooltips of the platform filter, chat list and search results
  - Show the letter followed by the name for a platform without an icon in chat list and search badges; keep the letter alone on filter buttons, with the name as tooltip and accessible name
  - Escape names, because a plugin id can appear in the same place
  - Done when web tests show the `L LinkedIn` badge, the named filter button, unchanged icons for platforms that have one, and an escaped plugin id
  - _Boundary: web UI_
  - _Depends: 2.4_
  - _Requirements: 7.5_

- [x] 3. LinkedIn rules: from file bytes to an import plan
- [x] 3.1 (P) Compare names and profile addresses
  - Produce the compared form of a name and of a profile address in the exact order of steps the design gives, and tell a usable name from a blank one or `LinkedIn Member`
  - Test addresses that differ in scheme, `www.`, query, fragment, trailing slash, case and percent-encoding, one with invalid encoding, and names that differ in case, spacing and Unicode form
  - Done when all variants of one address give the same stored form and the tests pin that form, because it becomes the sender identity in the archive
  - _Boundary: names_
  - _Requirements: 3.1, 3.3, 4.1, 5.3_

- [x] 3.2 (P) Read one CSV file strictly
  - Decode as strict UTF-8, find the header line by known column names, ignoring case, order and any lines above it, and parse the rest in strict mode
  - Report either the rows, every missing required column, or a damaged file, and never pass on the parser's error, which holds row text
  - Test quoted commas, quotes and line breaks; lines above the header, one with a stray quote; each missing column; a file cut inside a quote and inside a row; invalid UTF-8
  - Done when these tests pass and a damaged file gives a result without any text of the file
  - _Boundary: table_
  - _Depends: 1.1, 1.4_
  - _Requirements: 2.2, 2.4, 2.7, 2.8, 9.4_

- [x] 3.3 (P) Turn HTML content into plain text
  - Detect HTML by the design's tag rule and convert it in one pass: line breaks, block and list items on their own lines, links as text followed by address, entities decoded after the tags are recognised
  - Return any other content unchanged, including addresses in angle brackets
  - Test lists, paragraphs, links and entities; `<name@example.com>`, `<b@example.com>` and a lone opening tag; and 1 MB of unclosed tags
  - Done when these tests pass and the 1 MB case shows time that grows in line with length
  - _Boundary: html-text_
  - _Depends: 1.1_
  - _Requirements: 4.5, 4.6, 4.7_

- [x] 3.4 Map table rows to typed export rows
  - Map message columns with both recipient header names and without the attachment and draft columns, and read the member name from the profile file
  - Read times only in the exact UTC form of the export; an impossible date is unreadable
  - Keep attachment addresses out of the result: only the fact that there is one remains
  - Test older column sets, a machine set to another time zone, 30 February, and a sender without an address
  - Done when these tests pass and no typed row holds an attachment address
  - _Boundary: rows_
  - _Depends: 3.1, 3.2_
  - _Requirements: 2.3, 3.3, 4.1, 4.2, 4.3, 4.9, 4.11, 9.2_

- [x] 3.5 (P) Read all files of an export or give one failure
  - Take every message file and profile file by name, ignoring case and folder depth, in path order, and nothing else
  - Return all rows with the member name, or one failure: no message file, missing columns, or a damaged file, with the position of the file and never its path
  - Treat the member name as not available when a profile file is unreadable, has no name, or disagrees with another one
  - Test a folder and a zip with several message files, a damaged second file, other CSV files left unread, and the member name cases
  - Done when one bad message file among good ones gives a failure without any rows
  - _Boundary: read-export_
  - _Depends: 1.2, 3.4_
  - _Requirements: 2.1, 2.5, 2.6, 2.7, 2.8, 3.5_

- [x] 3.6 (P) Collect profiles and the participants of a conversation
  - Index every profile in the input with its names, display name and conversations, using skipped rows as evidence but not drafts
  - List the participants of one conversation by the design's four steps: each address once, closed accounts as one, names without an address only when new, and the whole recipient text as a last resort
  - Settle equal times by input order, and never split a recipient text
  - Test each step, a participant who changed name, and a one-to-one conversation with a closed account that never wrote
  - Done when these tests pass with participants in order of first appearance
  - _Boundary: people_
  - _Depends: 3.4_
  - _Requirements: 5.3, 5.10_

- [x] 3.7 Recognise the owner
  - Apply the first rule that fits: the given address, the member name, then conversation counts, without falling back from the second to the third
  - Give an unknown owner on a tie, on no match, and when the input holds a single profile and no member name; give a separate result when the given address matches nobody
  - Done when tests cover all three rules, both kinds of tie, the missing fallback and the single profile
  - _Boundary: owner_
  - _Depends: 3.6_
  - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.6_

- [x] 3.8 Plan messages: identity, repeats, text and counts
  - Give each row its first matching outcome, so that drafts, rows without a conversation id, unreadable dates and empty rows are each counted once
  - Build the permanent message id from exactly the bytes the design names, with a repeat counter per file, and merge the same id from several files
  - Put the subject on its own line above the converted text; a message with only an attachment has type `other` and no text
  - Test each outcome, repeats kept in one file and merged across files, a changed name and address with the same id, and edited content with a new id
  - Done when these tests pass and one test pins the id of a fixed synthetic message
  - _Boundary: plan_
  - _Depends: 3.3, 3.4_
  - _Requirements: 1.4, 4.4, 4.8, 4.10, 4.11, 4.12, 6.3, 6.4, 6.5, 6.7_

- [x] 3.9 Plan conversations and sent marks
  - Group the messages into one planned conversation per id over all files, oldest first, with the newest title, the participants and the recipient text of the owner's newest row
  - Count every conversation id that was read, and plan no chat for one without a message
  - Mark a message as sent only when the owner is known and every row with the same conversation, time, subject and content comes from the owner's address
  - Report an address that matches nobody as a failure only when there is a message to import
  - Test a conversation spread over two files, identical messages from the owner and a contact, an unknown owner, and an input with drafts only
  - Done when these tests pass on the complete plan built from file rows, member name and given address
  - _Boundary: plan_
  - _Depends: 3.7_
  - _Requirements: 2.9, 3.2, 3.6, 3.7, 3.8, 5.1_

- [x] 3.10 Decide the type and name of a chat
  - Decide the type from the number of other participants, keeping a stored group a group
  - Decide the name by the first matching line of the design's name table, for a known and an unknown owner and for a new and a stored chat
  - Find the owner's name in a stored name without splitting it, because names can hold commas, and never use an identifier as a name
  - Done when there is one test per line of the name table, including names with commas, and the type cases pass
  - _Boundary: chat-rules_
  - _Requirements: 5.2, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 5.11, 5.12, 5.13_

- [x] 4. Storing and the import command
- [x] 4.1 Store a plan in the archive
  - Write each conversation in one transaction: look up the stored chat, decide its type and name, save it, then insert its messages oldest first through the existing helpers
  - Remove the search vector of a renamed chat in the same transaction
  - Count added messages apart from those already present, write no sync time, and leave the events recorded as past messages
  - Test the same export twice, a newer export with new, missing and edited messages, two accounts, and an import with an unknown owner followed by one with a known owner
  - Done when the second identical import adds no message and no chat, the known-owner import adds marks and corrects names without adding messages, a later import with an unknown owner removes no mark, and all events are `backfill`
  - _Boundary: store_
  - _Depends: 1.5_
  - _Requirements: 1.1, 1.2, 3.9, 3.10, 5.1, 5.4, 5.12, 5.13, 6.1, 6.2, 6.6, 6.7, 7.6, 9.3_

- [x] 4.2 Keep the semantic index current after an import
  - After all conversations are stored, index new messages and the chats without a vector, each only when that index already exists, passing all chats of the plan in groups
  - Test with a stub in place of the embedding model: an existing index, no index, a renamed chat, and a run that stops after a rename and before indexing
  - Done when the interrupted run is completed by the next one, the renamed chat has a vector under its new name, and no index is created where none existed
  - _Boundary: store_
  - _Requirements: 7.3, 7.4_

- [x] 4.3 Define the command's arguments, usage and summary
  - Read one input, the account and owner address options in both written forms, and help; refuse no input, several inputs, unknown options, missing values and invalid account names, naming an unknown option without its value
  - Write the usage with the request address, the archive choice to make, the options and the warning that a wrong owner address cannot be corrected by importing again
  - Write the summary lines with counts, the line for rows without a conversation id only when there are any, and the note about an unknown owner only when there are messages
  - Done when tests cover each argument error, both option forms, the default account and the exact summary lines
  - _Boundary: cli_
  - _Requirements: 1.2, 1.4, 1.5, 1.6, 3.6, 3.10_

- [x] 4.4 Run an import from input to exit status
  - Connect the steps in the fixed order: arguments, input, reading, plan, and only then the archive, storing and the summary; open the archive only when there is something to store
  - Turn every failure into the design's fixed text with status 1, with caught errors reduced to a code; a failure after storing began says that running again continues without duplicates
  - Work without loading the account configuration or any credential
  - Test with injected ports: folder and zip give the same counts, every failure before storing leaves the archive unopened, help opens nothing, a store that fails part way, and an export with only drafts
  - Done when every line of the design's error table has a test for its text, status and archive state
  - _Boundary: cli_
  - _Depends: 3.5, 3.9, 4.2_
  - _Requirements: 1.1, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 2.5, 2.6, 2.7, 2.8, 2.9, 3.2, 3.6, 9.4_

- [x] 4.5 Offer the import as a `khipu import` target
  - Register `linkedin-export` as an import target and list it in the general help and in the import help
  - Start and end the command like the other importers, with the real reader, archive and store connected and checksum verification switched on
  - Run the real command also on a zip in which one letter of a message was changed under the old checksum, so that the table itself stays valid: it exits with status 1 and creates no archive file
  - Done when a test runs the real `khipu import linkedin-export` command on a synthetic folder with a temporary archive, exits with status 0 and finds the messages stored, and when `khipu import` with no target and with `--help` lists it
  - _Boundary: khipu router, cli_
  - _Depends: 2.2_
  - _Requirements: 1.1, 1.3, 1.9, 2.8_

- [x] 5. Validation and user documentation
- [x] 5.1 (P) Check that every surface finds imported messages
  - Import a synthetic export, then list and search it through the MCP handlers and the CLI with the platform filter, and through the web routes with their existing options; the web platform filter works in the page on the platform the routes return
  - Check that the owner's messages come back with the sent mark, and add no new filter to any surface
  - Check semantic search on the imported messages with the stubbed embedding model
  - Done when all three surfaces return the same imported chats and messages, and the web page carries the `LinkedIn` label
  - _Boundary: store tests_
  - _Depends: 2.3, 2.5, 4.2_
  - _Requirements: 7.1, 7.2, 7.3, 7.5_

- [x] 5.2 (P) Check that LinkedIn stays out of every sync path
  - With LinkedIn messages in the archive, and with LinkedIn entries in the configuration that name an unset variable or are the only entry, run full sync, the daemon's platform selection, the sync status and the doctor
  - Check that the sync request is answered with the import command in the same situations
  - Done when none of these outputs mentions LinkedIn except the answer to the direct sync request, and other platforms give the same output as without the LinkedIn entry
  - _Boundary: import-only platform tests_
  - _Depends: 2.1, 2.2_
  - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.7_

- [x] 5.3 (P) Check privacy and the import boundaries
  - Collect the output of successful, failed and repeated imports and check that it holds no synthetic name, address, id, path inside the export or message text
  - Check from the source files that the importer uses no network client, account registry or other platform's folder, and that the deciding modules do not load the database
  - Check that after an import the archive holds no attachment address and nothing from other files of the export, and that the input files are unchanged
  - Done when these checks run as tests and fail if such an output or import is added
  - _Boundary: command tests_
  - _Depends: 4.5_
  - _Requirements: 2.10, 9.1, 9.2, 9.3, 9.4, 9.5_

- [x] 5.4 (P) Explain the LinkedIn import in the user documentation
  - Add the README section with the direct request address, the archive choice, parts and delays, the command with its options, when the owner address is needed and its limit, new messages only with a new export, no duplicates, no attachments, and both versions of edited messages
  - List LinkedIn as import-only among the supported platforms, note that it needs no account entry, and add its row to the deployment guide's platform table
  - Done when the README answers each criterion of requirement 10 and its command and options match the command's usage
  - _Boundary: README, deployment guide_
  - _Depends: 4.5_
  - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6_

- [x] 5.5 Run the complete checks
  - Run typecheck and the whole test suite under Node 24, and fix what this feature broke
  - Confirm that every new source file is under 200 lines, that no real export data is in the repository, and that the Facebook import tests differ only in their import path
  - Done when typecheck and the whole suite pass in one fresh run
  - _Requirements: 8.7, 9.5_

## Implementation Notes
- Working imports (tsx, vitest, tsc): `import { parse, CsvError } from 'csv-parse/sync'` and `import { decodeHTML } from 'entities'`. `CsvError` from plain `csv-parse` is another class, so `instanceof` fails. `decodeHTML` turns `&nbsp;` into U+00A0.
- With `verify`, a damaged zip entry rejects with `damaged zip entry` or with an inflate error: treat any rejected read as damaged, never match on the text. A damaged entry name makes the file missing from `files()`.
- Status and doctor list configured accounts, not archive contents. Once 2.1 drops the LinkedIn key from the configuration, a test through the real registry no longer shows whether they use `syncedPlatforms()`: keep a direct check (stubbed accounts) of that. Daemon tests belong in `tests/watch.test.ts`, which holds the opt-in and the mocks.
- Test data: import everything from `tests/helpers/linkedin-export.ts` (`messagesCsv`, `profileCsv`, `writeFolder`, `writeZip`, `cutAfter`, `replaceText`). A cell left out gets a default, so set sender name AND address together, and use `''` for a blank cell. Invalid UTF-8 is passed as a Buffer. Never put two file names that differ only in case in one folder (macOS). One letter changed under the old checksum: `writeZip(..., { alter: { file: replaceText(a, b) } })`.
- Task 5.4 must also add `linkedin` to the built-in names in `docs/PLUGINS.md` (about line 133); the design does not list that file.
- `readTable`: a column found twice in the header makes the file damaged. Column names are compared in lower case; the module knows no LinkedIn names.
- Rows (3.4): the message column keys are LinkedIn's own header names, so a missing column can be printed as is. `recipientProfiles` drops blank addresses and keeps repeats; `title`, `senderName` and `recipientText` are as in the file, or null when blank.
- `readExport` (3.5): `files` holds the rows of each message file in path order (character codes), `[]` for a file without rows. A failure holds the position and total of message files only.
- People (3.6): pass rows in input order, all files in path order; `participantsOf` filters drafts and rows without a conversation id itself and never sees rows of other conversations. A blank recipient text adds nobody, a blank sender counts as a closed account.
- Owner (3.7): `findOwner` takes `me` as typed, null only when not given. A country address such as `ca.linkedin.com` does not match `www.linkedin.com`: the command's text (4.3, 4.4) should ask for the address as `https://www.linkedin.com/in/...`.
- Messages (3.8): `planMessages` gives the messages of all conversations, oldest first, without `sent`. `senders` holds the addresses of every message row with the same content over all files: a message is the owner's only when the owner's address is the only one in it.
- Plan (3.9): `buildPlan(files, memberName, me)`. With nothing to import, an address that matches nobody gives ok with `owner: null`: the command must not print the "run again with --me" note then. `plan.ts` and `people.ts` each hold the equal-times rule: change both together.
- Store (4.1): `storeConversation` returns the chat id, and `storePlan` holds the results of all conversations: the index step (4.2) goes after them. Rows that only gain a sent mark count as present. Tests with wall-clock limits (`watch-exit`) fail when the computer sleeps during the run.
- Command text (4.3): `parseArgs` passes `me` and the input on as typed, so a blank input must be answered by the "does not exist" check. Its errors never repeat what the user typed, except the name of an unknown option.
- Run (4.4): `run` does not catch an unexpected exception while reading or planning: the entry (4.5) must reduce it to a code. The command test file mocks `src/account-registry` to throw when loaded.
- Suite: under heavy load, tests that start processes hit their 20 s limits. The timing test of `tests/linkedin-export-html.test.ts` measures processor time, so load does not matter to it.
- Review after the build (2026-12-31): the owner is unknown when anybody is more active than the profile with the member name, and when that profile is never among the recipient addresses (so in every export without them); a recipient text that lists a closed account does not replace a stored name; indexing prints no error text, and after its first failure tries a plain text to tell a bad text from a model that does not work (`indexComplete`). Not changed: exports of different dates in one folder can turn a private chat into a group when somebody changed their address (README and usage say to import them one at a time), and a removed conversation title gives way to the names.

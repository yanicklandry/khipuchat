# Requirements Document

## Project Description (Input)
Full input: `brief.md` in this folder. It holds the confirmed export format, the owner decisions, and a default for every open point; where this summary is shorter, the brief applies.

**Who has the problem:** the khipuchat user who is a LinkedIn member and holds professional conversations there. Those messages are missing from the archive, so MCP, CLI, web and semantic search cannot find them.

**Current situation:** khipuchat has no LinkedIn support: no platform name and no importer. LinkedIn offers ordinary members no API that reads their messages, except a portability API limited to the EU/EEA and Switzerland, which the owner has dropped. The one route open to every member is the official data export ("Download your data"), a zip of CSV files with the messages in `messages.csv`. Its format was confirmed on a real export on 2026-12-30. The nearest precedent in the code is the Facebook export importer. Every built-in platform today must also have a sync adapter, so a platform that can only be imported does not exist yet.

**What should change:**
1. `khipu import linkedin-export <folder-or-zip>` (with `--account <name>`, `--me <profile-url>` and `--help`) stores the member's LinkedIn message history, and every search surface finds it like any other platform's.
2. Importing the same export twice adds nothing. Importing a newer export adds only what is new.
3. The import makes no request to LinkedIn and carries no account risk.
4. `linkedin` becomes a built-in platform that is imported but never synced: `khipu sync all`, `npm run sync` and the daemon skip it without output, `khipu doctor` does not report it as stale or missing credentials, and `khipu sync linkedin` (also with `@<account>`) prints the import command and exits 1.
5. The README explains how to request and import the export, and that new messages arrive only with a new export.

**Constraints:** official routes only and read-only: no LinkedIn API, unofficial client, session cookies, scraping or browser automation. No sending, attachment downloads or other LinkedIn data. No change to the archive schema or the shared insert helpers. The Facebook importer keeps its behaviour. Imported messages are recorded as `backfill`, so they raise no alerts. Output and logs never show message text, names, profile addresses or ids. The repository is public: tests use synthetic data only, and no real export or anything copied from one is committed. TypeScript on Node 24, synchronous better-sqlite3, files under 200 lines.

## Introduction
LinkedIn Import brings a member's LinkedIn message history into the khipuchat archive from the data export that LinkedIn gives every member. The user requests the export by hand, downloads it, and runs one command. After that, LinkedIn conversations are found through MCP, the CLI, the web UI and semantic search like those of any other platform.

LinkedIn is the first khipuchat platform that can be imported but not synced, so this feature also defines how such a platform behaves in the sync commands, the background daemon and the health check.

## Boundary Context
- **In scope**: the `linkedin` platform name and its display in every surface; the `khipu import linkedin-export` command; reading `messages.csv` (and `Profile.csv`, only to find out who the owner is) from one folder or zip; import-only behaviour in the sync commands, the daemon, the sync status and the doctor; user documentation.
- **Out of scope**: any LinkedIn API, unofficial client, session cookie, scraping or browser automation; syncing LinkedIn; sending messages; downloading attachments; importing other LinkedIn data (connections, posts, profile, AI coaching chats); requesting or downloading the export for the user; changes to how the archive stores messages for other platforms.
- **Adjacent expectations**: the archive's existing storage, search, event and semantic index features are used as they are. The Facebook export import keeps its behaviour. The other platforms keep their sync, status and doctor behaviour.

### Terms
- **Owner**: the LinkedIn member whose export is imported.
- **Profile address**: the web address of a LinkedIn profile. Two addresses are the same when they differ only in scheme, `www.`, query, trailing slash, letter case or percent-encoding.
- **Profile name**: the sender name on the profile's own messages, or the whole recipient text of a message with exactly one recipient address.
- **Closed account**: a participant the export shows as `LinkedIn Member`, without a profile address.
- **Other participants**: everyone in a conversation except the owner.

## Requirements

### Requirement 1: Import command
**Objective:** As a LinkedIn member, I want one command that imports my LinkedIn export and tells me what it did, so that I can add my professional conversations to the archive without other setup.

#### Acceptance Criteria
1. When the user runs `khipu import linkedin-export <folder-or-zip>` with a valid export, the LinkedIn Importer shall store the export's messages in the archive and exit with status 0.
2. Where `--account <name>` is given, the LinkedIn Importer shall store the messages under that account; otherwise it shall use the account `default`.
3. The LinkedIn Importer shall work without any LinkedIn entry in the account configuration and without any credential.
4. When the import finishes, the LinkedIn Importer shall print the number of conversations read, messages added, messages already present, drafts left out, rows skipped for an unreadable date, and rows skipped because they were empty.
5. When the user runs the command with `--help`, the LinkedIn Importer shall print its usage, including the options and the address where the export is requested, and exit with status 0 without opening the archive.
6. If no input, more than one input, an unknown option, an option without a value or an invalid account name is given, then the LinkedIn Importer shall print the reason and the usage, leave the archive unchanged, and exit with status 1.
7. If the input does not exist or cannot be opened as a folder or zip, then the LinkedIn Importer shall say so, leave the archive unchanged, and exit with status 1.
8. If the import stops after it started storing messages, then the LinkedIn Importer shall say that running it again continues without duplicates, and exit with status 1.
9. When the user runs `khipu import` without a target or with `--help`, the khipuchat CLI shall list `linkedin-export` among the import targets.

### Requirement 2: Reading the export
**Objective:** As a LinkedIn member, I want the importer to accept the export as LinkedIn delivers it, in its current and older forms, so that I do not have to prepare files.

#### Acceptance Criteria
1. The LinkedIn Importer shall read every file named `messages.csv` in the input, ignoring letter case and at any folder depth, and shall not treat any other file as conversations.
2. The LinkedIn Importer shall find columns by name, ignoring letter case and column order, and shall ignore any lines above the header row.
3. The LinkedIn Importer shall accept exports that lack the attachment and draft columns, and exports that name the recipient address column `RECIPIENT PROFILE URL` or `RECIPIENT PROFILE URLS`.
4. When a field holds commas, quotes or line breaks inside quotes, the LinkedIn Importer shall read it as one value.
5. The LinkedIn Importer shall read and check every `messages.csv` of the input before it stores any message.
6. If the input holds no `messages.csv`, then the LinkedIn Importer shall say that this file holds no messages and that LinkedIn may deliver the export in several parts (or, when the input holds zip files, that one of these must be given instead), leave the archive unchanged, and exit with status 1.
7. If a `messages.csv` lacks the conversation id, sender, date or content column, then the LinkedIn Importer shall name each missing column, leave the archive unchanged, and exit with status 1.
8. If a `messages.csv` cannot be read to its end as a valid table, then the LinkedIn Importer shall say so, leave the archive unchanged, and exit with status 1.
9. When every `messages.csv` is valid but holds no message to import, the LinkedIn Importer shall print its counts and exit with status 0.
10. The LinkedIn Importer shall not change, move, delete or unpack the export files.

### Requirement 3: Recognising the owner
**Objective:** As a LinkedIn member, I want the messages I sent marked as mine, so that sender filters and conversation views are right.

#### Acceptance Criteria
1. Where `--me <profile-url>` is given, the LinkedIn Importer shall take the profile with that address as the owner.
2. If the `--me` address matches no profile in the input, then the LinkedIn Importer shall say so, leave the archive unchanged, and exit with status 1.
3. When `--me` is not given and the export holds the member's name in `Profile.csv`, the LinkedIn Importer shall take as the owner, among the profiles whose profile name is that name (ignoring letter case and surrounding spaces), the one that takes part in the most conversations, unless any other profile takes part in more or the profile is never among the recipient addresses.
4. When `--me` is not given and no usable member name is available, the LinkedIn Importer shall take as the owner the profile that takes part in at least twice as many conversations as any other profile and in more than half of all conversations that give a profile address, provided that the profile is among the recipient addresses.
5. If several `Profile.csv` files give different names, or a `Profile.csv` is unreadable or holds no name, then the LinkedIn Importer shall treat the member name as not available.
6. If the rule that applies does not lead to exactly one profile, then the LinkedIn Importer shall import the messages with none marked as sent by the owner, say that the owner was not recognised, tell the user to run the import again with `--me`, and exit with status 0.
7. While the owner is known, the LinkedIn Importer shall mark as sent by the owner exactly the messages whose sender has the owner's profile address, except as stated in criterion 8.
8. If identical messages (same conversation, time, subject and content) in the export come from both the owner and someone else, then the LinkedIn Importer shall mark none of them as sent by the owner.
9. When an export is imported again with the owner now known, the LinkedIn Importer shall add the missing sent marks to the messages already stored.
10. The LinkedIn Importer shall not remove a sent mark that an earlier import stored, and its usage shall warn that a wrong `--me` address cannot be corrected by importing again.

### Requirement 4: Message content
**Objective:** As a khipuchat user, I want imported messages to read as they were written, with the right sender and time, so that search results and summaries can be trusted.

#### Acceptance Criteria
1. The LinkedIn Importer shall store each message with its sender's name as shown in the export and, when the export gives one, the sender's profile address as the sender identity.
2. If the export gives no profile address for a sender, then the LinkedIn Importer shall store the message without a sender identity.
3. The LinkedIn Importer shall read message times as UTC, whatever the time zone of the machine.
4. When a message has a subject, the LinkedIn Importer shall place the subject on its own line above the text.
5. When a message's content is HTML, the LinkedIn Importer shall store it as plain text that keeps line breaks and list items on separate lines and shows each link as its text followed by its address.
6. When a message's content is not HTML, the LinkedIn Importer shall store it unchanged, including text in angle brackets such as `<name@example.com>`.
7. The LinkedIn Importer shall treat content as HTML only when it holds a line break tag, or a matching opening and closing pair of a paragraph, link, list, list item, emphasis or generic text container tag.
8. When a message has an attachment but no subject and no text, the LinkedIn Importer shall store it as a message of type `other`.
9. The LinkedIn Importer shall import inbox, archived, InMail and sponsored messages alike when they are in `messages.csv`.
10. When a row is marked as a draft, the LinkedIn Importer shall leave it out and count it.
11. If a row has an unreadable date, then the LinkedIn Importer shall skip it, count it, and continue.
12. If a row has no subject, no text and no attachment, then the LinkedIn Importer shall skip it, count it, and continue.

### Requirement 5: Conversations
**Objective:** As a khipuchat user, I want each LinkedIn conversation to appear as one chat with a recognisable name, so that I can find it by the person or group I talked to.

#### Acceptance Criteria
1. The LinkedIn Importer shall store one chat per LinkedIn conversation, also when its messages are spread over several `messages.csv` files.
2. While the owner is known, the LinkedIn Importer shall store a conversation as a group when it has more than one other participant, and as a private chat otherwise.
3. The LinkedIn Importer shall count each profile address once as a participant, all closed accounts of a conversation together as one, and a name without an address only when it differs from the owner's name and from the name of every profile address in that conversation.
4. When a chat is already stored as a group, the LinkedIn Importer shall keep it a group.
5. When the export gives a conversation title, the LinkedIn Importer shall use it as the chat name.
6. When there is no title and no other participant wrote, the LinkedIn Importer shall name the chat with the recipient text of the owner's newest message, unless that text is empty or only `LinkedIn Member`, or lists a closed account while the chat has a stored name that criterion 8 would keep and that lists none.
7. When neither criterion 5 nor criterion 6 gives a name, the LinkedIn Importer shall name the chat with the names of the other participants, each taken from that participant's newest message.
8. If criterion 7 applies and an other participant has no usable name, then the LinkedIn Importer shall keep the chat's stored name when there is one, unless that name is `LinkedIn Member` or lists the owner's name among its names.
9. If criterion 8 leaves no stored name to keep, then the LinkedIn Importer shall use the names that are known, or `LinkedIn Member` when none is known.
10. The LinkedIn Importer shall never split a recipient text into separate names, and shall never use an identifier as a chat name.
11. While the owner is unknown, the LinkedIn Importer shall give a new chat a type based on one participant fewer than the conversation has and, when it has no title, a name made of all known participant names.
12. While the owner is unknown, the LinkedIn Importer shall leave the type and name of chats that are already stored unchanged.
13. When a later import knows the owner, the LinkedIn Importer shall correct the names of chats that were stored while the owner was unknown.

### Requirement 6: Importing again
**Objective:** As a LinkedIn member, I want to import the same or a newer export at any time, so that I can keep the archive current without creating duplicates.

#### Acceptance Criteria
1. When the same export is imported again into the same account, the LinkedIn Importer shall add no message and no chat.
2. When a newer export is imported, the LinkedIn Importer shall add only the messages that are not yet stored.
3. When the same message is in more than one `messages.csv` of the input, the LinkedIn Importer shall store it once.
4. When one `messages.csv` holds several identical messages in one conversation at the same time, the LinkedIn Importer shall store each of them.
5. When a participant's name or profile address differs from an earlier export, the LinkedIn Importer shall not store that participant's earlier messages again.
6. When a message that is already stored is missing from a newer export, the LinkedIn Importer shall keep the stored message.
7. If a message's subject or content differs from the version stored by an earlier import, then the LinkedIn Importer shall store it as a new message and keep the earlier one.

### Requirement 7: Finding imported messages
**Objective:** As a khipuchat user, I want LinkedIn messages in every search surface, so that I can query them like any other platform's.

#### Acceptance Criteria
1. When an import has finished, the khipuchat system shall return LinkedIn chats and messages through MCP, the CLI and the web UI, with the same listing, search and filter options as other platforms.
2. The khipuchat system shall accept `linkedin` wherever a surface filters by platform.
3. Where a semantic index exists, the LinkedIn Importer shall add the imported messages and chats to it, so that semantic search finds them without another command. If a text cannot be added, then the LinkedIn Importer shall keep the messages, say once that the index is not complete, without the text of the error, and exit with status 0; it shall stop indexing when the model itself does not work.
4. If no semantic index exists, then the LinkedIn Importer shall finish the import without creating one.
5. The web UI shall show LinkedIn chats with the label `LinkedIn` and a platform icon or, when no icon is available, its usual letter fallback.
6. When LinkedIn messages are imported, the khipuchat system shall record them as past messages, so that they start no triage, notification or action.

### Requirement 8: A platform that is imported but not synced
**Objective:** As an operator, I want LinkedIn to stay out of every sync path, so that it causes no errors, noise or false health warnings.

#### Acceptance Criteria
1. When the user runs `khipu sync linkedin` or `khipu sync linkedin@<account>`, the khipuchat CLI shall print that LinkedIn is imported and not synced, together with the import command, and exit with status 1.
2. When all platforms are synced, by `khipu sync all`, `npm run sync` or the background daemon, the khipuchat system shall skip LinkedIn without starting a sync and without any output about it.
3. The khipuchat system shall leave LinkedIn out of the `khipu sync` status list.
4. The Doctor shall not report LinkedIn as stale, never synced, not configured or missing credentials, whether or not LinkedIn messages are in the archive.
5. If the account configuration lists a LinkedIn account, then the khipuchat system shall behave as stated in criteria 1 to 4.
6. If a plugin declares the platform name `linkedin`, then the khipuchat system shall refuse that plugin with its usual report of a conflict with a built-in platform.
7. The khipuchat system shall keep the sync, status and doctor behaviour of all other platforms unchanged.

### Requirement 9: Official route and privacy
**Objective:** As a LinkedIn member, I want the import to use only the file LinkedIn gave me and to keep its content private, so that my account and my contacts are not put at risk.

#### Acceptance Criteria
1. The LinkedIn Importer shall make no request to LinkedIn and shall not ask for or use any LinkedIn credential, cookie or session.
2. The LinkedIn Importer shall not download attachments and shall not store their addresses.
3. The LinkedIn Importer shall store nothing from the export other than conversations and their messages.
4. The LinkedIn Importer shall not show message text, participant names, profile addresses, or conversation or message ids in its output, errors or logs.
5. The khipuchat project shall use only synthetic data in the tests and examples of this feature, with nothing copied from a real export.

### Requirement 10: User documentation
**Objective:** As a LinkedIn member, I want clear steps and limits in the README, so that I request the right export and know what to expect.

#### Acceptance Criteria
1. The README shall give the direct address where the export is requested (https://www.linkedin.com/mypreferences/d/download-my-data) and say to choose "Download larger data archive", because the other option does not offer messages.
2. The README shall say that the first part of the export already holds the messages, that LinkedIn says an export can take up to 48 hours, and that the file can be downloaded for 72 hours.
3. The README shall show the import command with its `--account` and `--me` options and say when `--me` is needed and that a wrong address cannot be corrected by importing again.
4. The README shall say that new LinkedIn messages reach the archive only when a new export is imported, and that importing again creates no duplicates.
5. The README shall say that attachments are not imported, and that a message edited between two exports is kept in both versions.
6. The README shall list LinkedIn among the supported platforms as import-only.

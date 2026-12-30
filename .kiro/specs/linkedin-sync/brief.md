# Brief: linkedin-sync

Discovery date: 2026-12-29. **Import only.** This spec is built by tukuy without questions, so every open point below has a default to follow.

## Problem
LinkedIn messages are missing from the khipuchat archive, so MCP, CLI and web search cannot find professional conversations held there.

## Current State
khipuchat has no LinkedIn support: no platform name, no importer, no issue or earlier spec. The nearest precedent is the Facebook export importer (`src/platforms/facebook/export/`: source, parse, importer, cli).

LinkedIn offers ordinary members no API that reads their messages (checked 2026-12-29):

| Route | Why it is not used |
|---|---|
| Sign in with LinkedIn, Share on LinkedIn | Name, email, photo and posting only. No messages |
| Messages API | Approved partners only, and no read operation is documented |
| Compliance API | Closed to new requests |
| Member Data Portability API | Reads messages, but only for members in the EU/EEA or Switzerland. **Dropped by the owner** |
| **Data export ("Download your data")** | **Used.** Open to every member: messages sent, received and archived |

## Desired Outcome
1. `khipu import linkedin-export <folder-or-zip>` stores the member's LinkedIn message history, and MCP, CLI, web and semantic search find it like any other platform's.
2. Importing the same export twice adds nothing. Importing a newer export adds only what is new.
3. The import makes no request to LinkedIn and carries no account risk.

## Owner decisions (2026-12-29)
- Official routes only, read-only.
- Export import only. No portability API: it is limited to the EU/EEA and Switzerland, and the owner does not want it.
- One spec, built end to end by tukuy.
- Scraping and unofficial APIs are ruled out (see "Later").

## Approach
Follow the Facebook importer: read the files in place, parse them into neutral messages, store them through the shared helpers, print counts only. Register the command in `IMPORT_SCRIPTS` in `src/khipu.ts`, with `--account <name>`, `--me <profile-url>` and `--help`.

### Export format
**Status: CONFIRMED** on a real export, 2026-12-30. Only its structure was read.

The archive is a zip of CSV files. Messages are in one `messages.csv` at the top level:
- UTF-8 without a byte order mark. The header is the first line and rows end with LF, but text inside a quoted field can hold LF or CRLF line breaks.
- Columns: `CONVERSATION ID`, `CONVERSATION TITLE`, `FROM`, `SENDER PROFILE URL`, `TO`, `RECIPIENT PROFILE URLS`, `DATE`, `SUBJECT`, `CONTENT`, `FOLDER`, `ATTACHMENTS`, `IS MESSAGE DRAFT`. Older exports, according to public parsers: `RECIPIENT PROFILE URL`, and no `ATTACHMENTS` or `IS MESSAGE DRAFT`.
- `DATE` always has the form `YYYY-MM-DD HH:MM:SS UTC`. Rows of one conversation are together, usually newest first: do not rely on the order.
- `FOLDER` is `INBOX`, `ARCHIVE` or empty. **There is no `SENT` folder**, although public parsers mention one.
- `IS MESSAGE DRAFT` is `Yes` or `No`.
- `CONVERSATION TITLE` and `SUBJECT` are usually empty.
- No column holds a message id.
- A closed or hidden account has the name `LinkedIn Member` and no profile address, as sender or as recipient. A few other senders have a name but no address.
- `TO` joins several names with commas, and names can contain commas, so it cannot be split. `RECIPIENT PROFILE URLS` can be split on commas.
- `ATTACHMENTS` holds linkedin.com addresses.
- Some rows have no text and no attachment.
- A few recent messages hold HTML (`p`, `br`, `a`, `ul`, `li`, `strong`). Other messages hold plain text in angle brackets, such as `<name@example.com>`.

`Profile.csv`, in the same archive, holds the member's `First Name` and `Last Name`, but no profile address.

LinkedIn delivers the larger archive in two parts. The first, `Basic_LinkedInDataExport_<date>.zip`, already holds `messages.csv`. The second has not been seen: treat it like any other export, and say so plainly when a file holds no `messages.csv`.

### Defaults for the open points
- **Columns**: found by name, ignoring case and order. Skip any lines above the header row. If a required column is missing (conversation id, sender, date, content), stop with a message that names it, and store nothing.
- **Input**: exactly one folder or zip. Read every file named `messages.csv` in it, ignoring case and at any depth. Read and check all of them before storing anything. Find the owner, and each chat's type and name, from all the files together. Use any `Profile.csv` found; if two of them give different names, use none. Exports can hold similar files for AI coaching chats (such as `learning_coach_messages.csv`); those are not conversations with people. If there is no `messages.csv`, say so and store nothing.
- **Profile addresses**: compared without scheme, `www.`, query, trailing slash or letter case, and percent-decoded.
- **Which profile is the owner**, first rule that applies:
  1. `--me <profile-url>`. If it matches no profile in the input, stop and store nothing.
  2. With `Profile.csv`: among the profiles whose name matches it (trimmed, same Unicode form, ignoring case), the one in the most conversations. A profile's name is the `FROM` of its own rows, or the whole `TO` of a row with exactly one recipient address.
  3. Without `Profile.csv`: the profile in at least twice as many conversations as the next one.

  If the rule gives no single profile, the owner is unknown: import anyway, mark nothing as sent, and say how to re-run with `--me`.
- **Which messages the owner sent**: those whose sender address is the owner's. The shared insert can add the "sent" mark to a stored message but never remove it, so a re-run repairs a missing mark, while a wrong one would stay.
- **Sender**: `sender_id` is the profile address in its compared form, or null when there is none. `sender_name` is the `FROM` value. Create no other identity for a sender without an address.
- **Chat**: one per conversation id.
- **Chat type**: group when there is more than one other participant, otherwise private. Count each profile address once. Count a name without an address only when it differs from the owner's name and from the name of every profile address in the same conversation, each such name once. Count all `LinkedIn Member` together as one. A chat stored as a group stays a group.
- **Chat name**: the conversation title; else, when no other participant wrote, the whole `TO` value of the owner's newest message, unless it is empty or only `LinkedIn Member`; else the names of the other participants, each from their newest message. Never split `TO`. If one of the others has no usable name (`LinkedIn Member` or empty), keep the stored name when there is one, unless it is `LinkedIn Member` or has the owner's name among its joined names. Otherwise join the names that are known, or use `LinkedIn Member` when there are none. Never use an id as a name.
- **Chats while the owner is unknown**: the number of others is all participants minus one, and the name joins all known names. Never change the type or name of a chat that is already stored. A later run that knows the owner sets the right name.
- **Message identity**: a hash of conversation id, time, and the `SUBJECT` and `CONTENT` values as they are in the file (only CRLF read as LF, before any HTML conversion), plus a counter for true repeats. The counter restarts for each `messages.csv`, so a message present in two files is stored once. The sender is left out on purpose: a contact who changes name or profile address must not make old messages import twice. If repeats of one message come from both the owner and someone else, mark none of them as sent.
- **Text**: the subject, when there is one, goes on its own line above the text. Content is HTML only when it holds a `<br>` or a matching opening and closing pair of `p`, `a`, `ul`, `ol`, `li`, `strong`, `em`, `b`, `i`, `span` or `div`. Then remove only those tags, turn `br`, `p` and `li` into line breaks, write a link as its text followed by its address, and decode entities. Any other content is stored exactly as it is. A plain message that quotes such a pair is converted too: accepted.
- **Time**: read as UTC, never in the machine's time zone. A row with an unreadable date is skipped and counted.
- **Drafts**: never sent, so left out and counted.
- **Attachments**: not downloaded, because the links need a signed-in browser. A message with only an attachment is stored with type `other`. A row with no subject, text or attachment is skipped and counted.
- **InMail and sponsored messages**: imported like the others when they are in the file.
- **CSV parsing**: text contains commas, quotes and line breaks, and no CSV library is installed. Prefer a small, maintained, permissively licensed package over writing a parser.

## Scope
- **In**: the `linkedin` platform name with its label and icon; the export importer and its CLI command; README steps for requesting and importing the export; tests with synthetic data only.
- **Out**: any LinkedIn API; `khipu sync linkedin` and daemon sync; sending; every unofficial method; attachment downloads; other LinkedIn data (connections, posts, profile); requesting the export automatically.

## Boundary Candidates
- **Reading and parsing the export**: files in, neutral messages out. No database, no network.
- **Storing**: neutral messages to chat and message rows, through the shared helpers.
- **Platform registration**: see the constraint on import-only platforms below.

## Out of Boundary
- No change to the archive schema or the shared insert helpers. The daemon changes only as far as needed to leave out import-only platforms.
- The Facebook importer keeps its behaviour. Its zip and folder reading (`source.ts`) may be shared if that is a small, tested move.

## Upstream / Downstream
- **Upstream**: platform-abstraction, multi-account, khipu-cli, message-events.
- **Downstream**: none planned.

## Existing Spec Touchpoints
- **Extends**: none. New platform.
- **Adjacent**: facebook-direct (importer pattern), plugin-system (once `linkedin` is built in, a plugin can no longer use the name), khipu-doctor.

## Constraints
- **LinkedIn is the first platform that can be imported but not synced.** Today every name in `BUILTIN_PLATFORMS` must have a sync adapter (`ADAPTER_FACTORIES` in `src/watch.ts`) and appears in `khipu sync all`. LinkedIn must not start a sync, log a failure or a "not configured" line on each cycle, or be reported by `khipu doctor` as stale or missing credentials. `khipu sync linkedin` and `khipu sync linkedin@<account>` print the import command and exit 1. `khipu sync all`, `npm run sync` (`src/sync-all.ts` starts a `sync.ts` for every built-in name) and the daemon skip LinkedIn without output. Choose the smallest change that does this.
- Imported messages are recorded as `backfill`, so triage and notifications do not alert on old messages.
- `simple-icons` has no LinkedIn icon: use the web UI's letter fallback.
- TypeScript on Node 24, synchronous better-sqlite3, files under 200 lines.
- Output and logs never show message text, names, profile addresses or ids.
- This repo is public: no real export, and nothing copied from one, is ever committed.

## Limits to tell the user (README)
- The export is requested by hand at https://www.linkedin.com/mypreferences/d/download-my-data, with the option "Download larger data archive": the other option does not offer messages. The first part, which holds the messages, can be ready within minutes. LinkedIn says an export can take up to 48 hours, and that the file can be downloaded for 72 hours.
- New messages reach the archive only when a new export is imported.

## Later, not part of this spec: current messages
Owner decision (2026-12-29): no unofficial access to LinkedIn. No reverse-engineered client (`mautrix-linkedin` included), no session cookies, no scraping, no browser automation. LinkedIn's User Agreement forbids them (8.2, items 2 and 13) and allows restricting or closing the account (3.4). Research found no reported restriction caused by `mautrix-linkedin`, but the risk cannot be ruled out and is not accepted.

LinkedIn's own notification emails were checked on 2026-12-29 and are not a substitute: the email for an ordinary message names the sender but does not show the text. Only InMail emails show it.

## Sources
- LinkedIn: [data export](https://www.linkedin.com/help/linkedin/answer/a1339364), [portability eligibility](https://www.linkedin.com/help/linkedin/answer/a6214075), [User Agreement](https://www.linkedin.com/legal/user-agreement)
- Microsoft Learn: [permissions](https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access), [Messages API](https://learn.microsoft.com/en-us/linkedin/shared/integrations/communications/messages), [member portability](https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/member-data-portability-member/)
- Not official: [guide that describes HTML messages](https://takeoutday.org/guides/how-to-export-linkedin-data)
- Parsers read for the column names: `kenn-io/msgvault`, `thephm/linkedin_md`, `moritzWa/orbit`, `joy0349/panopticon`, `WireCatLabs/cli-core`
- Ruled out, kept for reference: [mautrix-linkedin](https://github.com/mautrix/linkedin), [its changelog](https://github.com/mautrix/linkedin/blob/main/CHANGELOG.md)

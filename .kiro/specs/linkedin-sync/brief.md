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
- One spec, built end to end by tukuy, after the export format below is confirmed.
- Scraping and unofficial APIs are ruled out (see "Later").

## Approach
Follow the Facebook importer: read the files in place, parse them into neutral messages, store them through the shared helpers, print counts only. Register the command in `IMPORT_SCRIPTS` in `src/khipu.ts`, with `--account <name>`, `--me <profile-url>` and `--help`.

### Export format
**Status: PENDING.** To be confirmed on a real export before tukuy runs. Sources disagree: most parsers read one `messages.csv`, one guide describes one HTML page per conversation.

Expected, from several independent public parsers (LinkedIn does not document it): `messages.csv` with the columns `CONVERSATION ID`, `CONVERSATION TITLE`, `FROM`, `SENDER PROFILE URL`, `TO`, `RECIPIENT PROFILE URLS` (older: `RECIPIENT PROFILE URL`), `DATE` (`2023-06-11 15:33:58 UTC`), `SUBJECT`, `CONTENT`, `FOLDER`, and in newer exports `ATTACHMENTS` and `IS MESSAGE DRAFT`. No column holds a message id.

### Defaults for the open points
- **Columns**: found by name, ignoring case and order. Skip any lines above the header row. If a required column is missing (conversation id, sender, date, content), stop with a message that names it, and store nothing.
- **Which file**: only `messages.csv`, ignoring case. Exports can hold similar files for AI coaching chats (such as `learning_coach_messages.csv`); those are not conversations with people.
- **Chat**: one per conversation id. Private when there is one other participant, otherwise group. Name: the conversation title, else the other participants' names. Never replace a stored name with an id or an empty value.
- **Message identity**: a hash of conversation id, time, subject and text, plus a counter for true repeats within one export. The sender is left out on purpose: a contact who changes name or profile address must not make old messages import twice.
- **Which messages the owner sent**: `--me <profile-url>` when given; else the sender of the messages in the `SENT` folder; else the one profile that takes part in the most conversations. If these are missing, tied or disagree, mark none as sent and say how to re-run with `--me`. The shared insert can add the "sent" mark to a stored message but never remove it, so a re-run repairs a missing mark, while a wrong guess would stay.
- **Text**: the subject, when there is one, goes on its own line above the text. If the content holds HTML, store plain text.
- **Time**: read as UTC, never in the machine's time zone. A row with an unreadable date is skipped and counted.
- **Drafts**: never sent, so left out and counted.
- **Attachments**: not downloaded, because the links need a signed-in browser. A message with only an attachment is stored with type `other`.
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
- No change to the archive schema, the shared insert helpers or the daemon.
- The Facebook importer keeps its behaviour. Its zip and folder reading (`source.ts`) may be shared if that is a small, tested move.

## Upstream / Downstream
- **Upstream**: platform-abstraction, multi-account, khipu-cli, message-events.
- **Downstream**: a later notification-email path could reuse the platform name and the chat and message mapping.

## Existing Spec Touchpoints
- **Extends**: none. New platform.
- **Adjacent**: facebook-direct (importer pattern), plugin-system (once `linkedin` is built in, a plugin can no longer use the name), khipu-doctor.

## Constraints
- **LinkedIn is the first platform that can be imported but not synced.** Today every name in `BUILTIN_PLATFORMS` must have a sync adapter (`ADAPTER_FACTORIES` in `src/watch.ts`) and appears in `khipu sync all`. LinkedIn must not start a sync, log a failure or a "not configured" line on each cycle, or be reported by `khipu doctor` as stale or missing credentials. `khipu sync linkedin` must point to the import command. Choose the smallest change that does this.
- Imported messages are recorded as `backfill`, so triage and notifications do not alert on old messages.
- `simple-icons` has no LinkedIn icon: use the web UI's letter fallback.
- TypeScript on Node 24, synchronous better-sqlite3, files under 200 lines.
- Output and logs never show message text, names, profile addresses or ids.
- This repo is public: no real export, and nothing copied from one, is ever committed.

## Limits to tell the user (README)
- The export is requested by hand on the desktop website: Settings & Privacy, Data Privacy, Download your data. LinkedIn says it takes from minutes up to 48 hours, and the file can be downloaded for 72 hours.
- New messages reach the archive only when a new export is imported.

## Later, not part of this spec: current messages
Owner decision (2026-12-29): no unofficial access to LinkedIn. No reverse-engineered client (`mautrix-linkedin` included), no session cookies, no scraping, no browser automation. LinkedIn's User Agreement forbids them (8.2, items 2 and 13) and allows restricting or closing the account (3.4). Research found no reported restriction caused by `mautrix-linkedin`, but the risk cannot be ruled out and is not accepted.

Only candidate left: read LinkedIn's own message notification emails from the owner's mailbox, which never contacts LinkedIn. Not started. To check first: whether the emails carry the full text, the sender and a conversation link. Known limit: sent messages would still come only from the export.

## Sources
- LinkedIn: [data export](https://www.linkedin.com/help/linkedin/answer/a1339364), [portability eligibility](https://www.linkedin.com/help/linkedin/answer/a6214075), [User Agreement](https://www.linkedin.com/legal/user-agreement)
- Microsoft Learn: [permissions](https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access), [Messages API](https://learn.microsoft.com/en-us/linkedin/shared/integrations/communications/messages), [member portability](https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/member-data-portability-member/)
- Not official: [guide that describes HTML messages](https://takeoutday.org/guides/how-to-export-linkedin-data)
- Parsers read for the column names: `kenn-io/msgvault`, `thephm/linkedin_md`, `moritzWa/orbit`, `joy0349/panopticon`, `WireCatLabs/cli-core`
- Ruled out, kept for reference: [mautrix-linkedin](https://github.com/mautrix/linkedin), [its changelog](https://github.com/mautrix/linkedin/blob/main/CHANGELOG.md)

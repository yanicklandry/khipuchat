# Design Document: linkedin-sync

## Overview

**Purpose**: This feature brings a member's LinkedIn message history into the khipuchat archive from LinkedIn's official data export, so MCP, CLI, web and semantic search find it like any other platform's.

**Users**: A LinkedIn member runs `khipu import linkedin-export <folder-or-zip>` after downloading the export by hand, and again whenever a newer export is available.

**Impact**: It adds a new importer under `src/platforms/linkedin/export/` and a new kind of built-in platform: one that is imported and never synced. The single built-in platform list is split into synced and import-only names, and every sync path uses the synced names. The archive schema and the insert helpers do not change.

### Goals
- One command stores the export's conversations and messages, prints counts only, and can be repeated without duplicates.
- Nothing is stored unless every `messages.csv` of the input was read and checked to its end.
- LinkedIn causes no output, error or health warning in any sync path, whatever the account configuration holds.
- A second import-only platform would need one list entry and one import command text; the compiler asks for the second.

### Non-Goals
- Any LinkedIn API, unofficial client, cookie, scraping or browser automation; syncing or sending.
- Attachments, connections, posts, profile data and AI coaching chats.
- Requesting or downloading the export.
- Removing messages or sent marks that an earlier import stored.
- Changing how the Facebook importer behaves.

## Boundary Commitments

### This Spec Owns
- The LinkedIn export reader: file selection, column rules, validity checks and row mapping.
- The LinkedIn rules for owner, participants, chat type, chat name, message text and message identity.
- The `khipu import linkedin-export` command: arguments, output and exit codes.
- The distinction between synced and import-only built-in platforms (`src/platforms/types.ts`) and its use in the sync commands, daemon, sync status, account registry and doctor.
- The table of platform display names (`src/platform-labels.ts`).
- The rows it writes: chats and messages with platform `linkedin`.

### Out of Boundary
- The archive schema, `insertMessage`, `upsertChat`, the event log and the embedding helpers. They are used as they are; `src/vec-db.ts` only gains `deleteChatVector`.
- The Facebook importer's parsing and storing. Only the location of its file reader changes.
- The plugin loader. It refuses the name `linkedin` as soon as the name is built in.
- Triage, notification and action logic. Imported messages are recorded as `backfill`, which these features already ignore.

### Allowed Dependencies
- `src/db.ts` exports, `src/index-embeddings.ts`, `src/embeddings.ts` (only to tell a model that does not work from a bad text), `src/vec-db.ts` (`isIndexed`, `deleteChatVector`), `src/db-path.ts`, `src/cli-exit.ts`.
- `src/export-source.ts`, the shared export file reader.
- New npm packages: `csv-parse` (used only by `table.ts`) and `entities` (used only by `html-text.ts`).
- The importer must not import another platform's folder, the account registry, or any network client.
- The modules that decide (everything except `store.ts` and `cli.ts`) must not import the database at run time; a type-only import, such as `ChatType`, is allowed.

### Revalidation Triggers
- A change to the bytes hashed into the message id: every message would be stored a second time.
- A change to the compared form of a profile address: stored `sender_id` values would no longer match.
- Moving a platform between the synced and the import-only list.
- A change to `openExport`, which the Facebook and LinkedIn importers share.
- A change to the insert helper's rule that a stored message only gains the sent mark.

## Architecture

### Existing Architecture Analysis
- One-shot importers have four layers: read files, pure parsing, storing, thin `cli.ts` with injected ports. This design keeps them.
- `PLATFORMS` in `src/sync-all.ts` equals `BUILTIN_PLATFORMS` and means both "exists" and "is synced". This design separates the two meanings.
- `platform-registry.ts#allPlatforms()` feeds the sync status and the doctor, so changing `PLATFORMS` alone would not reach them.
- `loadRegistry` resolves every `$VAR` in `khipu.config.json`, so an unset variable in a LinkedIn entry would stop every sync.
- `unzipper` does not verify zip checksums, so damaged data can be read without an error.

### Architecture Pattern & Boundary Map

```mermaid
graph TB
    Router[khipu router] --> Cli[linkedin cli]
    Cli --> Source[export source]
    Cli --> Reader[read export]
    Reader --> Table[table]
    Reader --> Rows[rows]
    Cli --> Plan[plan]
    Plan --> Owner[owner]
    Plan --> People[people]
    Plan --> Html[html text]
    Cli --> Store[store]
    Store --> ChatRules[chat rules]
    Store --> Archive[db helpers]
    Store --> Index[embedding helpers]
    Facebook[facebook importer] --> Source
```

**Architecture Integration**:
- **Pattern**: functional core with a thin shell. All decisions are pure functions over plain data; only `store.ts` touches the database and only `cli.ts` wires real ports.
- **Dependency direction** (imports only go left): `names` => `table`, `html-text` => `rows` => `read-export` => `people`, `owner` => `plan-messages` => `plan`, `chat-rules` => `store` => `cli`.
- **Order guarantee**: `cli.ts` reads, checks and plans everything before it opens the archive, because `initDb` creates and migrates the file.
- **Preserved patterns**: zips read in place, counts-only output, content hash as message id, embedding only when an index exists.
- **Steering compliance**: strict types, files under 200 lines, no import from another platform's folder, synthetic test data.

### Technology Stack

| Layer | Choice / Version | Role in Feature | Notes |
|-------|------------------|-----------------|-------|
| CLI | TypeScript 5 on Node 24, `tsx` | Import command | Same as the other importers |
| CSV | `csv-parse` ^7.0.3 (new, MIT, no dependencies) | Strict table parsing | Refuses unclosed quotes and rows of the wrong length by default |
| HTML entities | `entities` ^9.0.0 (new, BSD-2-Clause, no dependencies) | Entity decoding | Must be declared: the copy in `node_modules` today is version 2, brought in by `telegram` |
| Zip | `unzipper` ^0.12.5 (existing) and `zlib.crc32` of Node 24 | Read in place, verify checksum | `src/types/unzipper.d.ts` gains the `crc32` field |
| Storage | better-sqlite3 (existing) | Chats and messages | No schema change |

## File Structure Plan

### New Files
```
src/
├── export-source.ts             # Moved from platforms/facebook/export/source.ts; adds the optional checksum check
├── platform-labels.ts           # Display name of every built-in platform
└── platforms/linkedin/export/
    ├── names.ts                 # Compared forms: name key, profile key, closed account, usable name
    ├── table.ts                 # Bytes to checked rows: UTF-8, header search, strict CSV
    ├── html-text.ts             # HTML detection and conversion to plain text
    ├── rows.ts                  # Column names and aliases; messages.csv row and Profile.csv name mapping
    ├── read-export.ts           # Finds and reads all files; returns the export or one failure
    ├── people.ts                # Profile index over the input; participants of one conversation
    ├── owner.ts                 # The three owner rules
    ├── plan-messages.ts         # Rows to messages: outcomes, identity, repeats, text, counts
    ├── plan.ts                  # Conversations, owner and sent marks: the import plan
    ├── chat-rules.ts            # Chat type and name from participants, owner and stored chat
    ├── store.ts                 # Writes the plan through db.ts; updates the semantic index
    └── cli.ts                   # Arguments, usage, output, exit codes, port wiring
tests/
├── helpers/linkedin-export.ts   # Synthetic CSV, folder and zip builder (valid checksums)
├── export-source.test.ts
├── import-only-platform.test.ts # Router, sync all, daemon, status, registry and doctor with LinkedIn
├── linkedin-export-table.test.ts
├── linkedin-export-rows.test.ts
├── linkedin-export-html.test.ts
├── linkedin-export-owner.test.ts
├── linkedin-export-plan.test.ts
├── linkedin-export-chats.test.ts
├── linkedin-export-store.test.ts
└── linkedin-export-cli.test.ts
```

### Modified Files
- `src/platforms/types.ts`: `SYNCED_PLATFORMS`, `IMPORT_ONLY_PLATFORMS`, their types, `isImportOnlyPlatform`, `withoutImportOnlyKeys`.
- `src/sync-all.ts`: `PLATFORMS` becomes the synced names, typed `SyncedPlatform`.
- `src/watch.ts`: `ADAPTER_FACTORIES` keyed by `SyncedPlatform`.
- `src/platform-capabilities.ts`: tables keyed by `SyncedPlatform`; an import-only name is refused before the plugin lookup.
- `src/plugins/platform-registry.ts`: new `syncedPlatforms()` (synced built-ins, then plugins). `allPlatforms()` keeps its meaning: every platform that exists.
- `src/khipu-sync-status.ts`, `src/doctor.ts`: use `syncedPlatforms()` instead of `allPlatforms()`.
- `src/account-registry.ts`, `src/doctor/environment-checks.ts`, `src/doctor/archive-checks.ts`: drop import-only keys right after parsing `khipu.config.json`.
- `src/khipu.ts`: `linkedin-export` in `IMPORT_SCRIPTS` and both help texts; the import-only answer for `sync`; the `search --platform` help lists all built-in names.
- `src/cli-filters.ts`: accepts and lists `BUILTIN_PLATFORMS`.
- `src/tool-registry.ts`: the `platform` description of `list_chats` lists `BUILTIN_PLATFORMS`.
- `src/db.ts`: new read-only helper `getStoredChat`.
- `src/vec-db.ts`: new helper `deleteChatVector(id)`: the delete that `upsertChatVector` already does, on its own.
- `src/notify/redact.ts`: takes its names from `platform-labels.ts`.
- `src/web/ui.ts`, `src/web/ui-chats.ts`: platform names in badges and tooltips.
- `src/platforms/facebook/export/cli.ts`, `src/platforms/facebook/export/importer.ts`, `tests/facebook-export-import.test.ts`: import path of `openExport`.
- `src/types/unzipper.d.ts`: `crc32` on `ZipEntry`.
- `package.json`, `package-lock.json`: the two packages.
- `README.md`, `docs/DEPLOYMENT.md`: user documentation.
- `tests/khipu.test.ts`, `tests/platform-registry.test.ts`, `tests/account-registry.test.ts`, `tests/doctor-environment-checks.test.ts`, `tests/doctor-archive-checks.test.ts`, `tests/web-icons.test.ts`: cases for the changes above.

## System Flows

```mermaid
sequenceDiagram
    participant U as User
    participant C as cli
    participant R as read export
    participant P as plan
    participant S as store
    U->>C: khipu import linkedin-export input
    C->>C: parse arguments, open input
    C->>R: read every messages.csv and Profile.csv
    alt no file, missing column or damaged file
        R-->>C: failure
        C-->>U: reason, status 1, archive not opened
    end
    C->>P: rows, member name, me address
    alt me address matches no profile
        P-->>C: failure
        C-->>U: reason, status 1, archive not opened
    end
    P-->>C: plan with counts
    opt plan holds messages
        C->>S: open archive, store plan
        loop each conversation, one transaction
            S->>S: chat, then messages
        end
        S->>S: update index if one exists
    end
    C-->>U: counts, owner note, status 0
```

- An import with nothing to store never opens the archive.
- A failure after the archive was opened keeps the conversations already committed. The next run continues, because identities do not depend on the run.

## Requirements Traceability

| Requirement | Summary | Components | Interfaces |
|---|---|---|---|
| 1.1 | Import and exit 0 | cli, store | `run`, `storePlan` |
| 1.2 | `--account`, default `default` | cli, store | `parseArgs` |
| 1.3 | No configuration or credential | cli (does not load the account registry) | `CliIo` |
| 1.4 | Printed counts | plan, store, cli | `PlanCounts`, `StoreResult`, `summaryLines` |
| 1.5 | `--help` without opening the archive | cli | `USAGE` |
| 1.6 | Argument errors | cli | `parseArgs` |
| 1.7 | Input missing or unreadable | cli, export-source | `openExport` |
| 1.8 | Interrupted import message | cli | `run` |
| 1.9 | Listed import target | khipu router | `IMPORT_SCRIPTS`, help texts |
| 2.1 | Every `messages.csv`, nothing else | read-export | `readExport` |
| 2.2 | Columns by name, lines above the header | table | `readTable` |
| 2.3 | Older column sets | rows | column table |
| 2.4 | Quoted fields | table | `readTable` |
| 2.5 | Read and check all first | read-export, cli | order guarantee |
| 2.6 | No `messages.csv` | read-export, cli | `ReadFailure` |
| 2.7 | Missing columns named | table, cli | `ReadFailure` |
| 2.8 | Damaged table | table, export-source, cli | `ReadFailure`, `verify` |
| 2.9 | Nothing to import | plan, cli | `run` |
| 2.10 | Export left untouched | export-source | `openExport` |
| 3.1 | `--me` | owner | `findOwner` |
| 3.2 | `--me` matches nothing | owner, cli | `OwnerResult` |
| 3.3 | Owner by `Profile.csv` name | owner, rows | `findOwner` |
| 3.4 | Owner by conversation counts | owner | `findOwner` |
| 3.5 | Member name not available | read-export | `memberName` |
| 3.6 | Owner not recognised | owner, plan, cli | `OwnerResult`, `summaryLines` |
| 3.7 | Sent marks | plan | `PlannedMessage.sent` |
| 3.8 | Identical messages from two people | plan | `buildPlan` |
| 3.9 | Marks added later | store | `insertMessage` |
| 3.10 | Marks never removed, usage warning | store, cli | `USAGE` |
| 4.1 | Sender name and identity | rows, plan | `ExportRow` |
| 4.2 | Sender without address | rows, plan | `ExportRow` |
| 4.3 | Times in UTC | rows | date rule |
| 4.4 | Subject line | plan | text rule |
| 4.5 | HTML to text | html-text | `contentToText` |
| 4.6 | Other content unchanged | html-text | `contentToText` |
| 4.7 | When content is HTML | html-text | `contentToText` |
| 4.8 | Attachment only | plan | type rule |
| 4.9 | All folders and kinds | rows (`FOLDER` is not read) | column table |
| 4.10 | Drafts | plan | `PlanCounts` |
| 4.11 | Unreadable date | rows, plan | `PlanCounts` |
| 4.12 | Empty row | plan | `PlanCounts` |
| 5.1 | One chat per conversation | plan, store | `PlannedConversation` |
| 5.2 | Group or private | chat-rules | `decideChat` |
| 5.3 | Counting participants | people | `participantsOf` |
| 5.4 | A stored group stays | chat-rules | `decideChat` |
| 5.5 | Title as name | chat-rules | `decideChat` |
| 5.6 | Recipient text as name | chat-rules | `decideChat` |
| 5.7 | Names of the others | chat-rules | `decideChat` |
| 5.8 | Keep a stored name | chat-rules | `decideChat` |
| 5.9 | Known names or `LinkedIn Member` | chat-rules | `decideChat` |
| 5.10 | No split, no identifier | people, chat-rules | naming rules |
| 5.11 | New chat, owner unknown | chat-rules | `decideChat` |
| 5.12 | Stored chat, owner unknown | chat-rules, store | `decideChat` |
| 5.13 | Names corrected later | chat-rules, store | `decideChat` |
| 6.1 | Same export again | plan, store | `messageId` |
| 6.2 | Newer export | plan, store | `messageId` |
| 6.3 | Message in two files | plan | `buildPlan` |
| 6.4 | True repeats | plan | repeat counter |
| 6.5 | Changed name or address | plan | `messageId` omits the sender |
| 6.6 | Missing from a newer export | store | insert only |
| 6.7 | Edited message | plan | `messageId` includes the content |
| 7.1 | All surfaces | store | existing queries |
| 7.2 | Platform filter | platform types, cli-filters, tool-registry | `BUILTIN_PLATFORMS` |
| 7.3 | Semantic index updated | store | embedding helpers |
| 7.4 | No index created | store | `isIndexed` |
| 7.5 | Label and letter | platform-labels, web UI | `PLATFORM_LABELS` |
| 7.6 | Recorded as past messages | store | default `backfill` origin |
| 8.1 | `khipu sync linkedin` | khipu router | `resolveCommand` |
| 8.2 | Skipped in every full sync | platform types, sync-all, watch | `SYNCED_PLATFORMS` |
| 8.3 | Not in the status | platform-registry, sync status | `syncedPlatforms` |
| 8.4 | Not in the doctor | platform-registry, doctor | `syncedPlatforms` |
| 8.5 | LinkedIn in the configuration | account-registry, doctor | `withoutImportOnlyKeys` |
| 8.6 | Plugin name conflict | platform types | existing loader check |
| 8.7 | Other platforms unchanged | platform types | existing tests |
| 9.1 | No request to LinkedIn | allowed dependencies | none |
| 9.2 | No attachment addresses | rows | `hasAttachment` |
| 9.3 | Only conversations and messages | store | none |
| 9.4 | Private output | table, cli, store | fixed texts, error codes |
| 9.5 | Synthetic data | test helper | none |
| 10.1 | Where to request the export | README | none |
| 10.2 | Parts and delays | README | none |
| 10.3 | Command and options | README | none |
| 10.4 | New exports, no duplicates | README | none |
| 10.5 | Attachments and edits | README | none |
| 10.6 | Listed as import-only | README, DEPLOYMENT | none |

## Components and Interfaces

| Component | Layer | Intent | Req Coverage | Key Dependencies | Contracts |
|---|---|---|---|---|---|
| export-source | Shared reading | Read-only files of a folder or zip | 1.7, 2.8, 2.10 | unzipper (P0) | Service |
| names | LinkedIn pure | Compared forms of names and addresses | 3.1, 3.3, 5.3, 5.8 | none | Service |
| table | LinkedIn pure | Bytes to checked rows | 2.2, 2.4, 2.7, 2.8 | csv-parse (P0) | Service |
| html-text | LinkedIn pure | Message content to plain text | 4.5, 4.6, 4.7 | entities (P0) | Service |
| rows | LinkedIn pure | Typed rows from both files | 2.3, 3.3, 4.1, 4.2, 4.3, 4.9, 4.11, 9.2 | table, names (P0) | Service |
| read-export | LinkedIn reading | All files or one failure | 2.1, 2.5, 2.6, 3.5 | export-source, rows (P0) | Service |
| people | LinkedIn pure | Profiles and participants | 5.3, 5.10 | names (P0) | Service |
| owner | LinkedIn pure | Who the member is | 3.1 to 3.4, 3.6 | people (P0) | Service |
| plan | LinkedIn pure | What will be stored | 1.4, 2.9, 3.7, 3.8, 4.x, 5.1, 6.x | owner, people, html-text (P0) | Service |
| chat-rules | LinkedIn pure | Chat type and name | 5.2, 5.4 to 5.13 | people (P0) | Service |
| store | LinkedIn storing | Plan to archive and index | 1.1, 3.9, 5.x, 6.x, 7.x | db, index-embeddings (P0) | Batch |
| cli | LinkedIn command | Arguments, output, exit codes | 1.x, 9.4 | all above (P0) | Service |
| platform types | Shared platform | Synced and import-only names | 7.2, 8.x | none | State |
| platform-labels | Shared platform | Display names | 7.5 | platform types (P1) | State |

### Shared reading

#### export-source

| Field | Detail |
|---|---|
| Intent | Read-only access to an export given as folders or zip files |
| Requirements | 1.7, 2.8, 2.10 |

**Responsibilities & Constraints**
- The file moves unchanged from the Facebook folder, so no platform imports another platform's folder. The Facebook-specific rule for JSON files at the top stays; it does not affect one input.
- New option `verify`: after reading a zip entry, compare its length and CRC-32 with the values in the zip directory and throw on a difference. LinkedIn turns it on. Facebook does not, so its behaviour stays the same.

```typescript
export interface OpenOptions { readonly verify?: boolean }
export function openExport(inputs: readonly string[], options?: OpenOptions): Promise<ExportSource>
```

### LinkedIn pure modules

#### names

```typescript
/** Trimmed, inner white space collapsed, lower case, NFC. For comparison only, never stored. */
export function nameKey(name: string): string
/** Compared form of a profile address, for example "linkedin.com/in/jane-doe"; null when blank. */
export function profileKey(address: string): string | null
/** The trimmed name, or null when it is blank or "LinkedIn Member". */
export function usableName(name: string | null): string | null
export const CLOSED_ACCOUNT = 'LinkedIn Member'
```
- `profileKey` steps, in this order: trim; remove `http://` or `https://`; remove `www.`; cut at the first `?` or `#`; percent-decode (kept as it is when the encoding is invalid); lower case; NFC; remove trailing slashes. NFC comes after lower case, because some letters only have a composed form in lower case.

#### table

| Field | Detail |
|---|---|
| Intent | Turn the bytes of one CSV file into rows, or say why they are not a valid table |
| Requirements | 2.2, 2.4, 2.7, 2.8, 9.4 |

```typescript
export interface ColumnSpec<K extends string> {
  /** Accepted header names per column, lower case. */
  readonly names: Readonly<Record<K, readonly string[]>>
  readonly required: readonly K[]
}
export type TableResult<K extends string> =
  | { readonly kind: 'ok'; readonly rows: ReadonlyArray<Readonly<Record<K, string | null>>> }
  | { readonly kind: 'missing-columns'; readonly columns: readonly K[] }
  | { readonly kind: 'damaged' }
export function readTable<K extends string>(data: Buffer, spec: ColumnSpec<K>): TableResult<K>
```
- **Decoding**: strict UTF-8 (`fatal`), byte order mark removed. Invalid bytes give `damaged`: replacement characters would change message ids.
- **Header search**: done on the text before parsing. The header is the first line that holds at least two known column names, comparing trimmed, unquoted, lower-case cells. Parsing starts at that line, so a stray quote above it does no harm. Without such a line, all required columns are reported as missing.
- **Parsing**: `csv-parse` in strict mode with `record_delimiter: ['\r\n', '\n']` and `skip_empty_lines`. It refuses an unclosed quote, text after a closing quote, a quote inside an unquoted field, and a row whose length differs from the header. Every parser error becomes `damaged`; the error object is dropped, because it holds the raw row.
- A column absent from the header gives `null`; an empty cell gives `''`.

#### html-text

```typescript
/** Plain text of a message's content. Content that is not HTML is returned unchanged. */
export function contentToText(content: string): string
```
- **Known tags**: `br`, `p`, `a`, `ul`, `ol`, `li`, `strong`, `em`, `b`, `i`, `span`, `div`. A tag is recognised only when its name is followed by white space, `/` or `>`, so `<b@example.com>` is not a tag.
- **Is it HTML**: yes when it holds a `br` tag, or an opening known tag followed later by the closing tag of the same name.
- **Conversion**: one pass over the known tags. `br` gives a line break. `p`, `li`, `ul`, `ol` and `div`, opening or closing, start a new line unless the output is already at the start of one. A link gives its text, then its address in parentheses; the address alone when the text is empty or equal to it. The other known tags are removed. Unknown tags stay as text.
- Entities are decoded in the text between tags and in link addresses, after tags are recognised, so `&lt;p&gt;` never becomes a tag. CRLF becomes LF, and line breaks at both ends are removed.
- One pass with a pattern that cannot backtrack keeps the time linear in the length of the content.

#### rows

```typescript
export interface ExportRow {
  readonly conversationId: string          // trimmed; '' when the cell is blank
  readonly title: string | null
  readonly senderName: string | null       // FROM as shown; null when blank
  readonly senderProfile: string | null    // compared form
  readonly recipientText: string | null    // TO, never split
  readonly recipientProfiles: readonly string[]
  readonly timestamp: number | null        // Unix seconds; null when unreadable
  readonly subject: string                 // as in the file
  readonly content: string                 // as in the file
  readonly hasAttachment: boolean
  readonly draft: boolean
}
export type MessagesResult =
  | { readonly kind: 'ok'; readonly rows: readonly ExportRow[] }
  | Exclude<TableResult<MessageColumn>, { kind: 'ok' }>
export function readMessages(data: Buffer): MessagesResult
/** "First Last" of Profile.csv's first row; null when unreadable or blank. */
export function readMemberName(data: Buffer): string | null
```

| Column | Accepted header | Required |
|---|---|---|
| conversation id, sender, date, content | `CONVERSATION ID`, `FROM`, `DATE`, `CONTENT` | yes |
| title, sender address, recipient text, subject | `CONVERSATION TITLE`, `SENDER PROFILE URL`, `TO`, `SUBJECT` | no |
| recipient addresses | `RECIPIENT PROFILE URLS`, `RECIPIENT PROFILE URL` | no |
| attachments, draft | `ATTACHMENTS`, `IS MESSAGE DRAFT` | no |

- `FOLDER` is not read, so every folder is imported alike.
- **Date**: exactly `YYYY-MM-DD HH:MM:SS UTC`, computed with `Date.UTC`; a date that does not exist, such as 30 February, is unreadable. The text is never given to `new Date(text)`.
- Recipient addresses are split on commas before `profileKey` is applied.
- `draft` is true only for `Yes`, ignoring case. Attachment addresses are reduced to `hasAttachment` here and go no further.

#### people and owner

```typescript
// people.ts
export interface Owner { readonly profile: string; readonly names: ReadonlySet<string> }
export interface Participant {
  /** Profile key, or null for a name without an address and for closed accounts. */
  readonly profile: string | null
  /** Name to show, or null when the participant has no usable name. */
  readonly name: string | null
  readonly wrote: boolean
}
export interface ProfileInfo {
  readonly names: ReadonlySet<string>          // name keys seen for this address
  readonly displayName: string | null
  readonly conversations: ReadonlySet<string>
}
export type ProfileIndex = ReadonlyMap<string, ProfileInfo>
export function indexProfiles(rows: readonly ExportRow[]): ProfileIndex
export function participantsOf(rows: readonly ExportRow[], profiles: ProfileIndex, owner: Owner | null): readonly Participant[]

// owner.ts
export type OwnerResult =
  | { readonly kind: 'known'; readonly owner: Owner }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'me-not-found' }
export function findOwner(profiles: ProfileIndex, memberName: string | null, me: string | null): OwnerResult
```

**Evidence rows**: profiles, participants and names come from every row that has a conversation id and is not a draft, in all files together. Rows skipped for their date or for being empty still show who takes part; an unreadable date counts as older than any readable one.

**Profile index**
- A profile's names are the `FROM` of its own rows and the whole `TO` of rows with exactly one recipient address.
- A row with one recipient address whose `TO` also lists `LinkedIn Member` between commas is not used for names: a closed account has no address, so that `TO` holds more than one name. `TO` is only refused, never split.
- `displayName` is the usable `FROM` of its newest own row, else the usable `TO` of its newest single-recipient row.

**Participants of a conversation**, in order of first appearance (oldest row first, sender before recipients). `participantsOf` returns all of them, the owner included when present:
1. Each profile address once. Its name is the usable `FROM` of its newest row in this conversation, else `displayName`.
2. All senders without an address that are blank or `LinkedIn Member`, together as one participant without a name.
3. Each other sender name without an address once, unless its key is one of the owner's names or one of the names of a profile in this conversation.
4. Only when steps 1 to 3 give fewer than two participants: the whole `TO` of the newest row without any recipient address, as one participant, under the rules of steps 2 and 3. This covers one-to-one conversations with a closed account that never wrote. A blank or missing `TO` adds nobody: unlike a blank sender, it does not show that anybody is there.

When two rows have the same time, the one that comes first in the input counts as newer, with files in path order.

**Owner**, first rule that applies:

| Rule | Applies when | Owner |
|---|---|---|
| 1 | `--me` given | The profile with that key; none gives `me-not-found` |
| 2 | Member name available | Among profiles with that name, the one in the most conversations; a tie, no match, any other profile in more conversations, or a profile that is never a recipient gives `unknown` |
| 3 | Otherwise | The profile in at least twice as many conversations as every other one and in more than half of all; none, or a profile that is never a recipient, gives `unknown` |

- Rule 3 needs at least one other profile to compare with. When the whole input holds a single profile, the owner is `unknown`: it may be the contact, and a wrong sent mark cannot be undone.
- The owner's names are the names of that profile plus, under rule 2, the member name.
- Rule 2 never falls back to rule 3: a wrong sent mark cannot be undone.

#### plan

```typescript
export interface PlannedMessage {
  readonly externalId: string
  readonly senderId: string | null
  readonly senderName: string | null
  readonly text: string | null
  readonly type: 'text' | 'other'
  readonly timestamp: number
  readonly sent: boolean
}
export interface PlannedConversation {
  readonly externalId: string                    // LinkedIn's conversation id
  readonly title: string | null                  // newest title that is not blank
  readonly participants: readonly Participant[]
  /** Recipient text of the owner's newest row; null when unknown. */
  readonly ownerRecipientText: string | null
  readonly messages: readonly PlannedMessage[]   // oldest first, never empty
}
export interface PlanCounts {
  readonly conversations: number
  readonly drafts: number
  readonly badDates: number
  readonly empty: number
  readonly noConversation: number
}
export interface ImportPlan {
  readonly owner: Owner | null
  readonly conversations: readonly PlannedConversation[]
  readonly counts: PlanCounts
}
export type PlanResult = { readonly ok: true; readonly plan: ImportPlan } | { readonly ok: false; readonly reason: 'me-not-found' }
export function buildPlan(files: readonly (readonly ExportRow[])[], memberName: string | null, me: string | null): PlanResult
export function messageId(conversationId: string, timestamp: number, subject: string, content: string, repeat: number): string
```

- Two modules: `plan-messages` holds `messageId`, `PlannedMessage`, `PlanCounts` and the rows to messages step; `plan` holds the rest. This keeps both files short.
- **Row outcome**, first that applies: draft; no conversation id; unreadable date; no subject, text or attachment; otherwise a message. Each skipped row is counted once.
- **Conversations read** counts the distinct conversation ids of all rows. A conversation without any message to store is counted and creates no chat.
- **Text**: the content through `contentToText`; a result of only white space counts as no text. A subject that is not blank goes on its own line above the text. A message with neither has type `other` and text `null`.
- **Identity**: see Data Models. The repeat counter restarts for each file; messages with the same id in several files become one.
- **Sent mark**: true only when the owner is known and every row with the same conversation, time, subject and content, over all files, has the owner's address as sender.
- **`--me` without a match** fails only when the plan holds a message. With nothing to import, requirement 2.9 applies and the counts are printed.

#### chat-rules

```typescript
export interface StoredChat { readonly id: number; readonly name: string; readonly type: ChatType }
export interface ChatDecision { readonly name: string; readonly type: ChatType }
export function decideChat(conv: PlannedConversation, owner: Owner | null, stored: StoredChat | null): ChatDecision
```

**Type**: "others" is the participants without the owner when the owner is known, else the number of participants minus one. More than one gives `group`, otherwise `private`. A stored `group` stays `group`.

**Name**, first line that applies:

| Owner | Condition | Name |
|---|---|---|
| unknown | Chat is stored | Stored name and stored type, unchanged |
| any | Title | Title |
| unknown | New chat | Known names of all participants, joined with `, `; else `LinkedIn Member` |
| known | No other participant wrote, and `ownerRecipientText` is a usable name | `ownerRecipientText` |
| known | There are others and all have a name | Their names, joined with `, ` |
| known | Stored name is neither `LinkedIn Member` nor lists the owner | Stored name |
| known | Otherwise | Known names of the others, joined; else `LinkedIn Member` |

- "Lists the owner": the stored name's key equals an owner name key, or holds it as a whole part between `, ` separators, at the start, in the middle or at the end. The stored name is not split, because names can hold commas.
- "Others" being empty is treated like an other participant without a name.
- An identifier is never a candidate, so none can become a name.

### LinkedIn storing and command

#### store

| Field | Detail |
|---|---|
| Intent | Write the plan through the shared helpers and update the semantic index |
| Requirements | 1.1, 1.2, 3.9, 3.10, 5.1, 5.12, 5.13, 6.1, 6.2, 6.6, 7.1, 7.3, 7.4, 7.6, 9.3 |

```typescript
export interface StoreResult { readonly added: number; readonly present: number }
export function storePlan(plan: ImportPlan, account: string): Promise<StoreResult>

// src/db.ts, read-only
export function getStoredChat(platform: Platform, account: string, externalId: string): { id: number; name: string; type: ChatType } | null
```

##### Batch / Job Contract
- **Trigger**: `cli.ts`, after the whole input was checked and the archive opened.
- **Per conversation, in one transaction**: `getStoredChat`, `decideChat`, `upsertChat`, then `insertMessage` for each message, oldest first. When the name of a stored chat changes, `deleteChatVector` runs in the same transaction, so a vector under the old name never outlives the rename. `inserted` counts as added; `updated` and `unchanged` count as already present.
- **Origin**: no ingest scope is opened, so every event is recorded as `backfill`.
- **Index, after all conversations**: when `isIndexed('messages')`, `embedNewMessages`. When `isIndexed('chats')`, `embedNewChats`, which gives new and renamed chats a vector, because both have none. Both helpers receive all chats of the plan, so a run interrupted before or during indexing is completed by the next one, renamed chats included. Chat ids are passed in groups of 500.
- **Idempotency**: chats are keyed by conversation id and account, messages by content hash.
- No `sync_state` row is written: an import is not a sync.

**Implementation Notes**
- The embedding helpers log the archive's own row number when one text fails. These are local numbers, not LinkedIn ids, so requirement 9.4 holds.
- A model that is not yet on the machine is downloaded from its usual host, as for every platform. No request goes to LinkedIn.

#### cli

```typescript
export interface CliArgs { readonly input: string | null; readonly account: string; readonly me: string | null; readonly help: boolean }
export function parseArgs(argv: readonly string[]): CliArgs | { readonly error: string }
export function summaryLines(counts: PlanCounts, result: StoreResult, ownerKnown: boolean): readonly string[]
export interface CliIo {
  out(line: string): void
  err(line: string): void
  exists(path: string): boolean
  open(path: string): Promise<ExportSource>   // wired to openExport([path], { verify: true })
  openArchive(): void
  store(plan: ImportPlan, account: string): Promise<StoreResult>
}
export function run(argv: readonly string[], io: CliIo): Promise<number>
```

```typescript
// read-export.ts
export type ReadFailure =
  | { readonly kind: 'no-messages-file'; readonly zips: boolean }
  | { readonly kind: 'missing-columns'; readonly file: number; readonly files: number; readonly columns: readonly string[] }
  | { readonly kind: 'damaged'; readonly file: number; readonly files: number }
export type ReadResult =
  | { readonly ok: true; readonly files: readonly (readonly ExportRow[])[]; readonly memberName: string | null }
  | { readonly ok: false; readonly failure: ReadFailure }
export function readExport(source: ExportSource): Promise<ReadResult>
```

- `readExport` takes the files whose base name is `messages.csv` or `profile.csv`, ignoring case, in path order. A `messages.csv` that cannot be read is `damaged`. The member name is available only when every `Profile.csv` gives a name and all names have the same key.
- `--account` takes 1 to 64 letters, digits, `.`, `_` or `-`, as in the other importers. Options accept `--name value` and `--name=value`.
- The entry imports `LAUNCH_ENV` before `dotenv/config` and ends through `runCli`, as the Signal importer does.
- **Output**:
  - `Done: <n> conversations read, <n> messages added, <n> already present.`
  - `Left out: <n> drafts, <n> rows with an unreadable date, <n> empty rows.`
  - Only when above zero: `Skipped: <n> rows without a conversation id.`
  - Only when the owner is unknown and there are messages: the owner was not recognised, no message is marked as sent, run again with `--me <your profile address>`; nothing is duplicated.
- **Usage** names the request address, says to choose "Download larger data archive", lists the options, and warns that a wrong `--me` address leaves marks that a later import cannot remove.

### Import-only platforms

#### platform types

| Field | Detail |
|---|---|
| Intent | One source for which built-in platforms exist, sync, or are only imported |
| Requirements | 7.2, 8.1 to 8.7 |

```typescript
export const SYNCED_PLATFORMS = ['telegram', 'imessage', 'discord', 'slack', 'email', 'whatsapp', 'signal', 'facebook', 'zalo'] as const
export const IMPORT_ONLY_PLATFORMS = ['linkedin'] as const
export const BUILTIN_PLATFORMS = [...SYNCED_PLATFORMS, ...IMPORT_ONLY_PLATFORMS] as const
export type SyncedPlatform = (typeof SYNCED_PLATFORMS)[number]
export type ImportOnlyPlatform = (typeof IMPORT_ONLY_PLATFORMS)[number]
export function isImportOnlyPlatform(name: string): name is ImportOnlyPlatform
/** The configuration object without the keys of import-only platforms. */
export function withoutImportOnlyKeys<T>(raw: Readonly<Record<string, T>>): Record<string, T>
```

| Consumer | Uses | Effect |
|---|---|---|
| `sync-all.ts`, `watch.ts` | `SYNCED_PLATFORMS` | No child process, adapter or log line for LinkedIn |
| `platform-capabilities.ts` | `SyncedPlatform` | The compiler asks for a requirement for synced platforms only |
| Sync status, doctor | `syncedPlatforms()` | LinkedIn is not listed or checked |
| `cli-filters.ts`, `tool-registry.ts`, search help | `BUILTIN_PLATFORMS` | `linkedin` is accepted and shown |
| Triage rules, notify settings, plugin loader | `BUILTIN_PLATFORMS` (as today) | `linkedin` is accepted; a plugin cannot take it |

- **Capabilities**: `requirementFor` and `isConfigured` throw for an import-only name. No user path reaches this; it turns a future mistake into a clear error instead of "unknown platform".
- **Router**: for `khipu sync <name>` and `khipu sync <name>@<account>`, an import-only name is answered before the account lookup and before plugins are loaded: `LinkedIn is imported, not synced. Run: khipu import linkedin-export <folder-or-zip>`, status 1. The command text comes from a table keyed by `ImportOnlyPlatform` in `khipu.ts`. "Known platforms" and `sync --help` list synced names.
- **Configuration**: `loadRegistry`, `checkCredentials` and `listConfiguredAccounts` each apply `withoutImportOnlyKeys` before anything else, including the test "does the file list any platform". A LinkedIn entry therefore resolves no variable, is not reported as unknown, and does not stop the `.env` setup of other platforms when it is the only entry.

#### platform-labels and web UI

```typescript
export const PLATFORM_LABELS: Readonly<Record<BuiltinPlatform, string>>
/** Display name; the id itself for a plugin platform. */
export function platformLabel(platform: string): string
```
- `src/notify/redact.ts` keeps its function for a missing platform and reads the names from this table. Its output does not change.
- The web UI embeds the table beside the icon map. The tooltips of the platform filter, chat list and search results show the display name instead of the id, for every platform.
- A platform without an icon shows its letter followed by its name in chat list and search badges, for example `L LinkedIn`. This also applies to Slack and Signal, which today both show only `S`. Filter buttons keep the letter alone, with the name as tooltip and accessible name.
- Names are HTML-escaped, because a plugin id can appear in the same place.

### Documentation
- `README.md`: a section "LinkedIn history import" with the content of 10.1 to 10.5, LinkedIn as import-only in the opening platform list, and a note in the account configuration section that LinkedIn needs no entry.
- `docs/DEPLOYMENT.md`: a row in the platform table: LinkedIn, import only, never started by a sync.

## Data Models

No table, column or index changes.

| Archive field | Value |
|---|---|
| `chats.platform`, `account`, `external_id` | `linkedin`, `--account`, conversation id |
| `chats.name`, `type` | From `decideChat` |
| `chats.username` | null |
| `messages.external_id` | `messageId(...)` |
| `messages.sender_id` | Profile key, or null without an address |
| `messages.sender_name` | `FROM` as shown, or null when blank |
| `messages.text`, `type` | Plan text with `text`, or null with `other` |
| `messages.timestamp` | Unix seconds, UTC |
| `messages.is_sender` | 1 when `sent` |

**Message identity** (permanent once released):
- Input: the JSON text of the array `[conversationId, timestamp, subject, content, repeat]`, encoded as UTF-8. `conversationId` is trimmed, `timestamp` and `repeat` are numbers, `repeat` starts at 0. `subject` and `content` are the file's values with CRLF read as LF, before any HTML conversion.
- Output: `export:` followed by the first 32 hexadecimal digits of the SHA-256 of that text.
- JSON is used so that no choice of field contents can make two different messages hash the same bytes.
- The sender is left out, so a contact's new name or address does not import old messages again. Changes to the HTML conversion do not change ids either.
- A test pins the id of one fixed synthetic message.

## Error Handling

| Situation | Message (fixed text plus counts or column names) | Archive | Status |
|---|---|---|---|
| Argument error | Reason and usage; an unknown option is named without its value | not opened | 1 |
| Input missing, or not a folder or zip | Says which of the two | not opened | 1 |
| No `messages.csv` | This file holds no messages; LinkedIn may deliver the export in several parts. For a folder of zip files: give one of them instead | not opened | 1 |
| Missing columns | Names each missing column | not opened | 1 |
| Damaged `messages.csv` | It cannot be read to its end as a table; download the export again | not opened | 1 |
| `--me` matches nothing | No profile in this export has that address | not opened | 1 |
| Archive cannot be opened | Error code only | unchanged | 1 |
| Failure while storing or indexing | Import stopped; running it again continues without duplicates | committed conversations stay | 1 |
| Owner unknown | Note about `--me` after the counts | stored | 0 |

- With several `messages.csv` files, a message says "file 2 of 3", never the path inside the export.
- Caught errors are reduced to a code matching `^[A-Z0-9_]+$`, or `unknown`. Error texts are never printed, because parser and file errors can hold message text or paths.

## Testing Strategy

All data is built in the tests by `tests/helpers/linkedin-export.ts`; names and addresses are invented and nothing is copied from a real export (9.5).

### Unit Tests
- **table**: quoted commas, quotes and line breaks (2.4); lines above the header, one with a stray quote (2.2); each missing column named (2.7); file cut inside a quote and inside a row, invalid UTF-8 (2.8).
- **rows**: older column sets and both recipient headers (2.3); time read as UTC with `TZ` set to another zone, 30 February unreadable (4.3, 4.11); attachment address absent from the row (9.2).
- **html-text**: lists, paragraphs, links and entities (4.5); `<name@example.com>`, `<b@example.com>` and a lone `<p>` unchanged (4.6, 4.7); 1 MB of unclosed tags converted in linear time.
- **owner**: the three rules, a tie, two different `Profile.csv` names, a name match that must not fall back to counts, a single profile without a member name stays unknown (3.1 to 3.6).
- **plan**: pinned message id; repeats in one file kept and across files merged (6.3, 6.4); renamed contact and changed address keep the id (6.5); identical messages from owner and contact unmarked (3.8); each skip reason counted once (4.10 to 4.12).
- **chat-rules**: one case per line of the name table, with names that hold commas (5.2 to 5.13).

### Integration Tests (`:memory:` archive)
- Same export twice adds nothing; a newer export adds only new messages and keeps missing ones (6.1, 6.2, 6.6, 6.7).
- Import with an unknown owner, then with `--me`: marks added, names corrected, no message added (3.9, 5.12, 5.13).
- All events are `backfill` (7.6). With an index, new messages are embedded and a renamed chat gets a new vector; without one, none is created (7.3, 7.4). A run that stops after a rename and before indexing is completed by the next run: the chat has a vector under its new name. The embedder is replaced by a stub.
- Imported chats are returned by the MCP handlers and CLI filters with `platform=linkedin`, and by the web routes, whose platform filter works in the page (7.1, 7.2).
- Import-only behaviour: `sync linkedin` and `sync linkedin@x` answered without loading accounts or plugins (8.1); `sync all`, daemon, status and doctor silent about LinkedIn, also with a LinkedIn entry that names an unset variable and when it is the only entry (8.2 to 8.5); a plugin named `linkedin` refused (8.6); existing sync, watch, status and doctor tests unchanged (8.7).
- `export-source`: a zip with altered bytes is refused with `verify` and read as before without it; the Facebook import tests pass unchanged.

### Command Tests (injected ports)
- Folder and zip give the same counts and status 0 (1.1, 1.4); every failure in the error table leaves `openArchive` uncalled (1.6, 1.7, 2.5 to 2.8, 3.2).
- `--help` opens nothing (1.5); a store that fails part way prints the re-run text and status 1 (1.8); an export with only drafts prints counts and status 0 (2.9).
- The combined output of all runs holds no synthetic name, address, id or message text (9.4).

## Security Considerations
- **Untrusted file**: entries are read in place, `..` paths and symbolic links are refused, and one file is limited to 256 MB. These rules exist in `openExport` and stay.
- **Privacy**: only counts, column names, option names and error codes are printed.
- **Web UI**: chat names and message text from the export pass through the existing escaping; links are stored as text, never as HTML.
- **Dependencies**: both new packages are permissively licensed, have no dependencies of their own, and run no install script.

## Open Questions / Risks
- **Quotes inside unquoted fields** were not confirmed for real exports. The strict parser refuses such a file and stores nothing. If this happens, accepting them later does not change the ids of messages already stored.
- **A folder export cut exactly at the end of a full row** cannot be recognised as incomplete. A later import of the complete file adds what is missing. In zips the checksum catches it.
- **Owner gates after implementation**: the first import of the real export is done by the owner, ideally after `khipu backup`, because message ids and sent marks are permanent.

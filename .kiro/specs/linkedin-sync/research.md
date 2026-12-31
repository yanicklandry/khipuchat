# Gap Analysis: linkedin-sync

- **Date**: 2026-12-30
- **Compared**: `requirements.md` (generated, not yet approved) and `brief.md` against the code at commit `d81ca70`
- **How facts were checked**: by reading the code, plus small experiments on synthetic data outside the repo. No real export was opened. Items marked "tested" were run.

## 1. Summary

- The feature has two separate parts: a new importer, which has a close precedent in `src/platforms/facebook/export/`, and a new kind of platform (imported, never synced), which has none.
- Storage, search, events and the semantic index need no change. Zip and folder reading exists and can be reused.
- The main design risk is the platform list. One constant (`PLATFORMS`, equal to `BUILTIN_PLATFORMS`) means both "platforms that exist" and "platforms that sync", and the compiler catches only 2 of the source places that must tell them apart.
- Nothing in the repo parses CSV or converts HTML to text. `csv-parse` meets the strictness the requirements ask for.
- Five findings would break a requirement if the Facebook importer were simply copied: corrupt zips are read without an error, the archive is opened too early, parser errors can quote message text, renamed chats keep their old search vector, and a `$VAR` in a LinkedIn account entry can stop every sync.

## 2. Current state

### Reusable as is

| Asset | Where | Use |
|---|---|---|
| Zip and folder reading, zips read in place, no symlinks, `..` refused, 256 MB per file | `src/platforms/facebook/export/source.ts` (`openExport`) | Req 1.7, 2.1, 2.10. Only its header comment and top-level JSON rule are Facebook specific |
| Command shape: arguments, injected ports, summary, exit codes | `src/platforms/facebook/export/cli.ts`, `src/platforms/signal/log-import/cli.ts` | Req 1 |
| `upsertChat`, `getChatName`, `renameChat`, `insertMessage` | `src/db.ts`, `src/message-insert.ts` | Req 4, 5, 6. Insert ignores a known `external_id` and only ever adds the sent mark, which is what Req 3.9, 3.10 and 6.1 need |
| Content hash with a repeat counter as message id | `exportMessageId` in `facebook/export/parse.ts` | Pattern for Req 6. The hashed fields differ, so it is not shared code |
| `backfill` origin by default when no sync scope is open | `src/ingest-context.ts`; `src/event-bus.ts` returns only `live` events to triage | Req 7.6 is met without new code |
| `embedNewMessages`, `embedNewChats`, `reembedChats`, `isIndexed` | `src/index-embeddings.ts`, `src/vec-db.ts` | Req 7.3, 7.4 |
| Plugin name conflict check | `src/plugins/loader.ts` | Req 8.6 is met once the name is built in |
| Letter fallback for platforms without an icon | `src/web/ui-chats.ts` | Req 7.5, icon part. `simple-icons` has no LinkedIn icon (tested) |

### Conventions to follow
- Four layers: read files, pure parsing, storing, thin `cli.ts`. Files under 200 lines. Tests in `tests/`, with synthetic data built in the test.
- Output holds counts only. Facebook's importer logs an error code instead of an error message, because messages can hold paths and names.
- `LAUNCH_ENV` is imported before `dotenv/config` in every entry that opens the archive.
- The Facebook entry ends with `process.exit`; the newer Signal one uses `runCli` (`src/cli-exit.ts`), which closes the archive and lets the embedding runtime end cleanly. `runCli` is the better model.

## 3. Requirement to asset map

Tags: **Exists**, **Missing**, **Constraint** (existing behaviour that gets in the way), **Unknown**.

| Requirement | State | Gap |
|---|---|---|
| 1 Import command | Missing, close pattern | New `cli.ts`; an `IMPORT_SCRIPTS` entry and two help texts in `src/khipu.ts`. Differences from Facebook: exactly one input, `--me` takes an address |
| 1.6, 1.7, 2.5 to 2.8, 3.2 "leave the archive unchanged" | Constraint | `initDb` creates and migrates the file, and the Facebook entry calls it before parsing. LinkedIn must read, check and find the owner first, then open the archive |
| 2.1 to 2.4 CSV reading | Missing | No CSV library (see 5.1). Header search, columns by name, old column names |
| 2.8 damaged file | Constraint | `unzipper` does not check the zip checksum (see 4.1) |
| 3 Owner | Missing | New pure logic: address comparison, `Profile.csv`, conversation counts |
| 4.1 to 4.4, 4.8 to 4.12 | Missing, simple | New pure mapping. The time must be parsed by its exact form, not with `new Date(text)` |
| 4.5 to 4.7 HTML | Missing | No HTML to text helper in `src/` (see 5.2) |
| 5 Conversations | Missing | Largest piece of new logic. `upsertChat` always overwrites name and type, and `db.ts` has no way to read a stored type (see 4.3) |
| 6 Importing again | Exists plus new identity | Hash over conversation id, time, subject and content; counter restarts per `messages.csv` |
| 7.1 Listing, search, filters | Exists | The surfaces read any platform found in the archive |
| 7.2 Accept `linkedin` in filters | Constraint | `src/cli-filters.ts` uses the synced list (see 4.2). Triage rules and notify settings use `BUILTIN_PLATFORMS`, so they accept the name at once |
| 7.3 Semantic index | Exists, one gap | Renamed chats keep their old vector (see 4.4) |
| 7.5 Label `LinkedIn` | Missing | The web UI has no names for platforms: it shows an icon or letter, with the raw id as tooltip. The only label table is in `src/notify/redact.ts` |
| 8 Import-only platform | Missing | No such concept (see 4.2) |
| 9.1 to 9.3 Official route | Exists as a pattern | The importer needs no network code. A model may be downloaded for embeddings on first use, from its usual host, as today |
| 9.4 Private output | Constraint | See 4.5 |
| 10 README | Missing | New section, plus the opening platform list. The platform table in `docs/DEPLOYMENT.md` also lists every platform |

## 4. Constraints found in the code

### 4.1 A corrupt zip is read without an error (tested)
A zip with 20 altered bytes was opened and read by `openExport` with no error, and the bytes returned were wrong (923,198 instead of 923,188). A truncated zip and a non-zip file are refused (`FILE_ENDED`). Without a check, damaged text could be stored, and a later import of a good copy would add the same messages again under other ids.

`unzipper` exposes the stored size and checksum of each entry, and Node 24 has `zlib.crc32`; comparing them told the two files apart. `src/types/unzipper.d.ts` lacks the `crc32` field.

### 4.2 One list with two meanings
`PLATFORMS` in `src/sync-all.ts` is `BUILTIN_PLATFORMS`. Its users split like this once `linkedin` is built in:

| Must leave LinkedIn out | Must include LinkedIn |
|---|---|
| `src/sync-all.ts` (one child process per name) | `src/cli-filters.ts` (accepted names and the error text) |
| `src/watch.ts` (daemon loop, `ADAPTER_FACTORIES`) | `src/khipu.ts` help text for `--platform` |
| `src/khipu.ts` routing of `sync <platform>`, "Known platforms" and `sync --help` | Triage rules, notify settings, plugin loader (already on `BUILTIN_PLATFORMS`) |
| `src/khipu-sync-status.ts` | |
| `src/doctor/archive-checks.ts` | |

- The status list and the doctor receive their names from `allPlatforms()` in `src/plugins/platform-registry.ts`, not from `PLATFORMS`. Those two are its only users in `src/`, so changing `PLATFORMS` alone does not fix them.
- Adding the name in a scratch copy gave compile errors in only two source files, `src/platform-capabilities.ts` and `src/watch.ts`, and one test (tested). All other places fail silently: `sync-all` would start a missing script and report a failure.
- `khipu sync linkedin@x` currently ends in "Account is not configured". The import-only answer has to come before the account lookup and before plugins are loaded.

### 4.3 LinkedIn entries in `khipu.config.json` (Req 8.5)
- `checkCredentials` in `src/doctor/environment-checks.ts` takes its known names from `PLATFORM_REQUIREMENTS`. If LinkedIn is left out of that table, the doctor warns that `linkedin` "is not a known platform".
- A `$VAR` that is not set makes `loadRegistry` throw, which stops the daemon and every one-shot sync, and makes the doctor report a missing variable. The account registry would have to ignore entries of import-only platforms.
- A file that lists only LinkedIn still counts as "the file lists accounts", so platforms configured in `.env` stop syncing. This is the documented rule, but the user would be surprised. Skipping import-only entries before that test avoids it.

### 4.4 Chat names, types and the index
- "A stored group stays a group" and "leave stored chats unchanged while the owner is unknown" both need the stored type. A read-only helper in `db.ts`, or a query in the importer as Facebook does, covers it. Neither changes the schema or the insert helpers.
- `embedNewChats` skips chats that already have a vector. When a later import corrects a name (Req 5.13), semantic contact search keeps the old name. `reembedChats`, used for Zalo renames, is the existing answer.
- The check "the stored name lists the owner's name" must not split the stored name on commas, since names can contain commas ("Doe, Jane"). It has to compare whole delimited parts.

### 4.5 Private output (Req 9.4)
- `csv-parse` errors carry the raw row, and one message quotes the field value (tested: `INVALID_OPENING_QUOTE`). Only the error code may be used.
- Facebook's entry prints `err.message` for any failure. LinkedIn needs fixed texts.
- `embedNewMessages` and `embedNewChats` log the archive's own row number on a failure. These are local numbers, not LinkedIn ids. Design should state that this is accepted.

## 5. Dependencies

### 5.1 CSV parser
Compared on synthetic files. All four candidates are MIT licensed; the last two were only looked up, not run.

| | `csv-parse` 7.0.3 | `papaparse` 5.7.2 | `@fast-csv/parse` 6.2.3, `csv-parser` 3.2.1 |
|---|---|---|---|
| Quotes, commas, line breaks, BOM, lines above the header | Correct | Correct | Not run |
| Unterminated quote | Throws | Returns the row and lists an error | Not run |
| LF and CRLF row ends in one file | Fails by default, works with `record_delimiter: ['\r\n', '\n']` | Works | Not run |
| Rows of the wrong length, with lines above the header allowed | Our own check needed | Our own check needed | Not run |
| Dependencies, types | None, types included and accepted by this repo's compiler settings | None, types in a separate package | |
| 100,000 rows (8.4 MB) | 147 ms | 34 ms | |

`csv-parse` fits best: it is strict by default. A file cut in the middle of an unquoted row is caught only by comparing each row's length with the header, whichever library is used.

### 5.2 HTML to text
The brief fixes its own rule (listed tags only, other text untouched), which general converters do not follow. A small pure module is needed either way. For entities:
- `entities` 9 (BSD-2-Clause, no dependencies): works with this repo's compiler and `tsx` (tested). The copy at the top of `node_modules` is 2.2.0, brought in by `telegram`, so it must not be relied on without declaring it.
- A hand-written table: no dependency, but incomplete.

Matching "an opening and closing pair" with a lazy regular expression can become slow on long text with many unclosed tags. A single pass over the tags avoids it.

## 6. Implementation options

### Option A: extend existing components
Add LinkedIn as a second format of the Facebook importer, and add `if (platform === 'linkedin')` at each place in 4.2.
- ✅ Fewest new files
- ❌ The Facebook importer is 331 lines and tied to photos, live capture and JSON
- ❌ Scattered exceptions, silent when one is missed; the next import-only platform repeats them

### Option B: all new components
A self-contained `src/platforms/linkedin/export/` with its own zip and folder reading, and a separate registry for import-only platforms.
- ✅ No risk for Facebook
- ❌ Duplicates about 70 lines of security-relevant file reading
- ❌ A second registry is more than one platform needs

### Option C: new importer on shared parts, one split list (recommended)
- **New**: `src/platforms/linkedin/export/` with separate modules for reading and columns, HTML, participants and owner, conversations, storing, and the command.
- **Shared**: use `openExport` for the files, with an added checksum check.
- **Split**: keep `linkedin` in `BUILTIN_PLATFORMS`, add an import-only subset and a derived `SyncedPlatform` type in `src/platforms/types.ts`, and let `PLATFORMS` mean the synced ones. `ADAPTER_FACTORIES` and `PLATFORM_REQUIREMENTS` are keyed by `SyncedPlatform`, so the compiler asks for a table entry for synced platforms only. Status and doctor get the synced names; the query filters move to `BUILTIN_PLATFORMS`.
- ✅ Existing sync tests that count 9 platforms stay valid, which also proves Req 8.7
- ✅ A second import-only platform needs one line
- ❌ Touches about 8 shared files with small edits, each needing a test

**Where the file reading lives** is a choice inside option C:
1. Import it from the Facebook folder: no move, but one platform depends on another.
2. Move it to a shared place, with a re-export or updated imports: cleaner, allowed by the brief as "a small, tested move". Preferred.

**Checksum check**: in the shared reader it also protects Facebook imports, but a photo that is read today could then be refused. The brief says that Facebook keeps its behaviour, so it should be an option that only LinkedIn turns on.

## 7. Effort and risk

- **Effort: M.** Known patterns for the command and storage, but new CSV, HTML, owner and naming logic, plus small edits across the sync, status and doctor code.
- **Risk: Medium.** No network, credentials or schema change, and an import can be repeated safely. Two things cannot be undone by importing again: a wrong sent mark, and message ids. Changing the identity rule after the first real import would duplicate every message, so it must be right in the first release.

## 8. For the design phase

### Decisions to make
1. Confirm option C and where the shared file reading lives.
2. How the account registry and the doctor treat LinkedIn entries (4.3). Recommended: the registry skips them, and the doctor treats the name as known without checking its variables.
3. Where the `LinkedIn` label lives. Recommended: one shared label table for notify and the web UI, used for the tooltip and beside the fallback letter. Whether other platforms' tooltips change from ids to names has to be stated.
4. Whether a conversation with only drafts or skipped rows creates a chat. Requirements do not say. Recommended: no, as the Facebook importer does for empty chats, but still count it as read.
5. The exact bytes that go into the message id, with a test that pins one known value.
6. One transaction per chat (as Facebook) or one for the whole import. Per chat matches Req 1.8.
7. Whether the MCP `list_chats` description, which names five platforms, should name LinkedIn too.

### Research needed
- **Quotes inside unquoted fields**: `csv-parse` refuses them by default. The brief describes the format but does not say whether they occur. If they do, `relax_quotes` accepts them and still detects an unterminated quote, but also accepts a badly closed field (both tested).
- **Lines above the header in `messages.csv`**: only allowed for by the brief, not seen. A line holding a stray quote would stop a strict parser before the header is reached.
- **Second part of the export**: not seen by anyone yet. The message for "no `messages.csv`" covers it.

### Tests that need attention
- Unchanged under option C, and useful as proof: `sync-all`, `watch`, `watch-gating`, `platform-capabilities`.
- `platform-registry` needs an update if `allPlatforms()` changes meaning.
- New: `khipu sync linkedin` with and without an account, status and doctor with and without a LinkedIn entry, `--platform linkedin` on an archive without LinkedIn chats, a corrupt zip, and output that holds no names, addresses or text.

---

# Design Discovery and Decisions

## Summary
- **Date**: 2026-12-30, on top of the gap analysis above.
- **Discovery Scope**: Extension (light discovery): a new importer that follows an existing pattern, and a split of the built-in platform list.
- **Key Findings**:
  - Starting the CSV parse at the header line lets `csv-parse` run fully strict, so no row length check of our own is needed.
  - Splitting the platform list makes the compiler point at exactly one more file, `src/platform-capabilities.ts`, where an import-only name must be refused.
  - Three places read `khipu.config.json` and each tests whether the file lists anything. All three must ignore LinkedIn before that test.
- **Skills consulted**: only `kiro-spec-design` and its rules. No domain skill in the list covers a local file importer; the web UI change is a label and a tooltip.

## Research Log

### Strict CSV parsing from the header line (tested)
- **Context**: section 5.1 noted that lines above the header force a row length check of our own.
- **Method**: `csv-parse` 7.0.3 on Node 24.15 with `record_delimiter: ['\r\n', '\n']` and `skip_empty_lines`, synthetic data.
- **Findings**: with the header as first record, a short or long row, an unclosed quote, a quote inside an unquoted field and text after a closing quote are all refused. Mixed row ends, quoted headers and an empty body work.
- **Implications**: find the header in the text first, then parse from there. Lines above the header are never parsed, so a stray quote in them does no harm.

### Text decoding (tested)
- `TextDecoder('utf-8', { fatal: true })` refuses a cut character and removes a byte order mark. `Buffer.toString` would put replacement characters into the text and so into the message id.

### Entities (tested)
- `entities` 9.0.0: `decodeHTML` decodes named and numeric entities and leaves unknown ones and a plain `AT&T` as they are.

### Platform type split (tested in a scratch copy)
- With `SYNCED_PLATFORMS`, `IMPORT_ONLY_PLATFORMS` and the synced tables in place, `tsc` reports two errors, both in `src/platform-capabilities.ts` where a name that is not synced goes to the plugin lookup. A guard for import-only names is needed there.

### Code read for the design
- `allPlatforms()` has two callers in `src/`: the sync status and the doctor.
- `listConfiguredAccounts` and `checkCredentials` parse the configuration themselves and do not go through `loadRegistry`.
- Slack and Signal have no icon either: the web UI shows `S` for both.
- `upsertChat` with the stored name and type changes nothing visible, so "leave a stored chat unchanged" needs no second code path.

## Design Synthesis
- **Generalization**: requirements 8.1 to 8.5 are one rule, "an import-only platform is not a synced platform", expressed once in `types.ts`. Requirements 6.3, 6.4 and 3.8 are one grouping of rows by conversation, time, subject and content. `messages.csv` and `Profile.csv` use the same table reader.
- **Build or adopt**: adopt `csv-parse` and `entities`; reuse `openExport`, `runCli` and the embedding helpers. Build the HTML conversion, because the brief fixes a rule (listed tags only) that general converters do not follow.
- **Simplification**: no separate registry for import-only platforms, no new table, no dry-run option, no progress output, no sync-state row. The plan is one plain object between the pure part and the storing part.

## Design Decisions

### Decision: option C, with the file reader moved to `src/export-source.ts`
- **Alternatives**: import it from the Facebook folder; copy it.
- **Rationale**: the structure rules forbid importing from another platform's folder, and a copy would duplicate security-relevant code.
- **Trade-off**: three import paths change. The checksum check is an option that only LinkedIn turns on, so Facebook imports behave as before.

### Decision: strict CSV, stop on any irregularity
- **Alternatives**: `relax_quotes`; importing the readable rows.
- **Rationale**: a wrongly read row would get a permanent wrong id. Refusing stores nothing, and the rule can be relaxed later without changing ids.

### Decision: message id is SHA-256 over a JSON array, 32 digits
- **Alternatives**: fields joined with a NUL character and SHA-1, as the Facebook importer does.
- **Rationale**: JSON leaves no ambiguity between fields. The value is permanent after the first real import.

### Decision: names of silent participants come from the whole export
- **Context**: requirement 5.7 takes a name from the participant's newest message, and a group member may have written only in another conversation.
- **Rationale**: a profile address identifies the person, so the name is right, and fewer groups lack a name.

### Decision: recipient text counts as a participant only as a last resort
- **Context**: a row can have a recipient text and no recipient address, and the text can hold several names.
- **Rationale**: counting it always could turn a private chat into a group. It is used only when a conversation would otherwise have a single participant.

### Decision: visible platform name beside the letter in the web UI
- **Context**: requirement 7.5 asks for the label `LinkedIn`; the UI has only icons, letters and an id as tooltip.
- **Trade-off**: Slack, Signal and plugin platforms also show their name. This separates Slack from Signal, which look the same today.

## Risks & Mitigations
- Message ids and sent marks are permanent: pinned id test, no fallback between owner rules, usage and README warnings, backup advice before the first real import.
- The real format may hold quotes in unquoted fields: the import stops and stores nothing.
- A future platform added to the wrong list: tables keyed by `SyncedPlatform` or `ImportOnlyPlatform` make the compiler ask for the missing entry.

## References
- [csv-parse](https://csv.js.org/parse/), 7.0.3, MIT
- [entities](https://github.com/fb55/entities), 9.0.0, BSD-2-Clause

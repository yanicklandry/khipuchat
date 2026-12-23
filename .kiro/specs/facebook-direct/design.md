# Design Document: facebook-direct

## Overview

Two Beeper-free paths for Facebook Messenger, next to the unchanged Beeper backend:

- **Export importer** (`khipu import facebook-export <folder|zip>`): pure TypeScript, no network. Parses the Download Your Information (DYI) JSON export and the secure-storage (E2EE) export and writes through the shared helpers.
- **Direct backend** (`FACEBOOK_BACKEND=direct`): a Go sidecar, `fbbridge` (`tools/fbbridge/`, AGPL-3.0), built on mautrix-meta's `messagix` and `whatsmeow`, holds one read-only Messenger web session and appends NDJSON records to a spool file per account. The TypeScript adapter reads the spool from a stored byte offset on each sync and ingests through the shared helpers.

### Goals
- Full history (import) and live capture (direct), E2EE chats included, under `platform: 'facebook'`.
- Beeper path byte-for-byte unchanged and still the default.
- Ban-risk constraints enforced in the sidecar (Requirement 7).

### Non-Goals
- Sending, reactions/edits as rows, video/audio/file content, Instagram, the secure-storage PIN restore API, automatic Go install or LaunchAgent install.

## Boundary Commitments

### This Spec Owns
- `src/platforms/facebook/backend-select.ts`, `backend.ts`, `direct/*`, `export/*`.
- `tools/fbbridge/` (Go source, tests, build script, LICENSE, README).
- Facebook-specific wiring in `src/watch.ts`, `src/platform-capabilities.ts`, `src/account-registry.ts`, `src/khipu.ts`, `src/doctor.ts`, `.env.example`, README, steering `tech.md`.

### Out of Boundary
- Shared schema, `db.ts` functions, media storage, OCR, sync runner, chat quarantine: used as they are.
- The Beeper Facebook adapter files (`client.ts`, `sync.ts`, `image-sync.ts`) stay unchanged except the entry point choosing the factory.

### Allowed Dependencies
- `unzipper` for reading zip exports in place: already installed (optional transitive dependency of whatsapp-web.js), now a direct dependency at the same version, with local typings in `src/types/unzipper.d.ts`. No other new npm dependency.
- Go modules: `go.mau.fi/mautrix-meta` (pinned commit), `go.mau.fi/whatsmeow`, `github.com/mattn/go-sqlite3`.

### Revalidation Triggers
- A spool format change (bump `SpoolVersion` in Go and `SPOOL_VERSION` in TS together).
- A mautrix-meta update that changes `messagix` or the E2EE registration API.
- A Facebook export layout change (new folder names or field names).

## Architecture

### Existing Architecture Analysis
Adapters implement `PlatformAdapter` and go through `runSyncEntrypoint` / `runPlatformSync`. Signal shows the two-backend pattern: an import-free `backend-select.ts` read by the capability gate, a `backend.ts` returning an `AdapterFactory`, and an external process (signal-cli) kept at arm's length. One-shot importers live in a subdirectory and run via `khipu import <target>` (Zalo).

### Architecture Pattern & Boundary Map

```text
owner's browser (facebook.com)   == cookie file, once ==>  fbbridge login  ==>  state dir (cookies.json, e2ee-device.db, 0600)
fbbridge run (launchd, read-only)  <== lightspeed socket + E2EE socket ==  Meta servers
fbbridge run  ==>  spool.ndjson, media/, contacts.json, status.json
direct adapter (each daemon poll)  reads spool from offset  ==>  khipuchat.db (upsertChat, insertMessage, storeMedia)
DYI export + secure-storage export (folder or zip)  ==>  khipu import facebook-export  ==>  khipuchat.db
khipu doctor  reads status.json, cookies.json presence, bridge binary presence
```

The AGPL boundary is the file system: khipuchat reads files `fbbridge` writes and runs it only as a separate process (`khipu facebook login` spawns it). No AGPL code is linked into khipuchat, the same arm's-length rule as signal-cli (GPLv3).

### Technology Stack
| Layer | Choice | Why |
|---|---|---|
| Live protocol | Go, `messagix` (mautrix-meta, AGPL-3.0, Dec 2026) | Only maintained client that handles Messenger E2EE (via whatsmeow) |
| E2EE device store | whatsmeow `sqlstore` + `mattn/go-sqlite3` | What mautrix-meta uses; keys persist so the device registers once |
| IPC | NDJSON spool, append-only segments, rotated | Survives restarts of either side; offset makes reads incremental and retry-safe |
| Import | TypeScript, `unzipper` (existing) | Reads zip entries in place, no extraction, no zip-slip surface |

## File Structure Plan

### Directory Structure
```
tools/fbbridge/            Go sidecar (AGPL-3.0): main.go, bridge.go, convert.go, cookies.go, contacts.go, spool.go, fbbridge_test.go, build.sh, LICENSE, README.md
src/platforms/facebook/
  backend-select.ts        FACEBOOK_BACKEND => 'beeper' | 'direct' (no imports)
  backend.ts               resolveFacebookFactory()
  direct/paths.ts          state dir per account, bridge binary path, status file reading
  direct/spool.ts          read complete lines from an offset; offset file load/save
  direct/mapping.ts        pure: spool record => Chat / Message / image items
  direct/sync.ts           createFacebookDirectAdapter
  direct/cli.ts            `khipu facebook login|status|agent-plist` (spawns fbbridge for login)
  export/source.ts         folder or zip reader (list + read)
  export/parse.ts          pure: DYI and secure-storage JSON => conversations, mojibake fix
  export/importer.ts       writes conversations, photos; counts
  export/cli.ts            `khipu import facebook-export`
src/doctor/facebook-checks.ts  pure checks for the direct backend
src/types/unzipper.d.ts        minimal typings for unzipper
```

### Modified Files
- `src/platforms/facebook/sync.ts`: `main()` uses `resolveFacebookFactory()`.
- `src/watch.ts`: `facebook: (a, c) => resolveFacebookFactory()(a, c)`.
- `src/platform-capabilities.ts`: facebook requirement `local-session` in both backends; configured without a Beeper token when direct.
- `src/platforms/facebook/live-links.ts` (tables in `src/platforms/facebook/schema.ts`: `facebook_live_links`, `facebook_imports`): live capture continues an exported 1:1 chat when the person's name is certain, and does not store again a message the export holds; it waits while an export import runs.
- `src/account-registry.ts`: synthesize a `default` facebook account when `FACEBOOK_BACKEND=direct`, with no fields: `FB_DIRECT_STATE_DIR` is a base folder that `stateDirFor` joins with the account, so the folder is the same whether or not a Beeper token also defines the account.
- `src/khipu.ts`: `import facebook-export`, `facebook login|status` routes and help.
- `src/doctor.ts`: add facebook direct findings.
- `.env.example`, `README.md`, `.kiro/steering/tech.md`.

## System Flows

1. **Sign-in**: owner exports `c_user`, `xs`, `datr` cookies from facebook.com => `khipu facebook login --cookies FILE` => spawns `fbbridge login` => `LoadMessagesPage` validates => cookies saved 0600 => `RegisterE2EE` (ICDC) once => `status.json` = `logged_in`.
2. **Live**: launchd keeps `fbbridge run` alive => initial inbox table => lightspeed socket => `ConnectedEvent` => E2EE socket => every table and `FBMessage` becomes spool records at once, in event order; images go to a bounded download queue (4 workers, 4096 waiting jobs, 2 min per download; a job that does not fit is dropped with a warning) that appends a `media` record when they are ready, so the event handlers never wait on a download => on `PermanentErrorEvent`, logged-out or checkpoint: status written, exit code 3, launchd `KeepAlive.SuccessfulExit=false` plus the exit-code rule keeps it down.
3. **Sync**: daemon poll => direct adapter reads the segments from the saved position => complete lines only => map, upsert chats, insert messages, store images (from a message record or a later media record) => position saved only after all writes succeed => segments before the saved position deleted.
4. **Import**: open folder or zip => find conversation JSON files => parse (DYI or secure-storage shape) => upsert chat, insert messages atomically per conversation, store photos => print counts.

## Requirements Traceability
| Req | Components |
|---|---|
| 1.1 to 1.5 | backend-select, backend, platform-capabilities, account-registry, watch |
| 2.1 to 2.9 | export/source, export/parse, export/importer, export/cli |
| 3.1 to 3.5 | fbbridge login, direct/login |
| 4.1 to 4.7 | fbbridge run, direct/spool, direct/mapping, direct/sync |
| 5.1, 5.2 | direct/paths, direct/sync |
| 6.1 to 6.4 | doctor/facebook-checks, doctor |
| 7.1 to 7.6 | fbbridge (bridge.go), direct/sync (no network) |
| 8.1 to 8.3 | README, .env.example, tools/fbbridge/README.md |

## Components and Interfaces

### Spool contract (Go writes, TS reads), version 1
One JSON object per line, `"v": 1`:
- `{"kind":"thread","thread_id","thread_type":"private|group","name"}`
- `{"kind":"contact","contact_id","name"}`
- `{"kind":"message","thread_id","thread_type?","message_id","sender_id","sender_name?","is_from_me?","text?","timestamp_ms","reply_to?","e2ee?","images?":[{"path","mime","width","height"}],"images_pending?","other?"}`
- `{"kind":"media","thread_id","message_id","images":[{"path","mime","width","height"}]}` (added 2026-12-18): the images of a message written earlier with `images_pending`, once downloaded.

Files (rotation, 2026-12-18): segments `<stateDir>/spool/00000001.ndjson`, ... fbbridge appends to the newest and creates the next (O_EXCL) before a write that would pass 8 MiB; it never writes to a segment once a newer one exists and never deletes one. The pre-rotation single file `<stateDir>/spool.ndjson` reads as segment 0, before the numbered ones; the new bridge never writes to it. On start, fbbridge ends a half line left by a crash with a newline. Full contract: `tools/fbbridge/README.md`.

`thread_id` is the lightspeed thread key, or the chat JID user for E2EE chats (for a 1:1 chat both are the other person's id, so the two map to one chat). Unknown `v` or `kind` lines are skipped.

### direct/spool.ts
```ts
export interface SpoolRead { records: SpoolRecord[]; nextOffset: number; skipped: number; restarted: boolean; more: boolean; size: number }
export function readSpool(file: string, offset: number, maxBytes?: number): SpoolRead
export interface SpoolPosition { segment: number; offset: number }   // segment 0 = legacy spool.ndjson
export function listSegments(stateDir: string): number[]
export function readSegments(stateDir: string, pos: SpoolPosition, maxBytes?: number): SegmentRead   // { records, next, skipped, restarted, more }
export function pruneSegments(stateDir: string, pos: SpoolPosition): number
export function pendingBytes(stateDir: string): number
export function loadPosition(stateDir: string): SpoolPosition   // a bare {"offset"} from before rotation => segment 0
export function savePosition(stateDir: string, pos: SpoolPosition): void
```
`readSpool` reads one file from `offset` to the last `\n`; a trailing partial line is left for next time. If the file is shorter than the offset (replaced), reads from 0 (dedupe keeps it safe). `readSegments` reads within one segment per call; it decides a segment is complete (a newer one exists) before reading it, so a line written during the read is never lost, and moves `next` to the start of the following segment once a complete one is read to its end (half a line left there is skipped and counted). A saved segment that is gone moves to the next one present; when none at or after it exists, the spool was replaced and reading starts over from the lowest. `pruneSegments` deletes segments before the saved position, and nothing when no segment at or after it exists; the legacy file only in the sync that read past it. The position file is `{"segment":0,"offset"}` in the legacy file and `{"segment","segment_offset"}` in a numbered segment, so a rolled-back adapter reads a legacy file from 0 instead of skipping bytes. fbbridge locks `spool/.lock` (one bridge per folder) and writes images through a temporary file and rename.

### direct/mapping.ts (pure)
`toChat(rec, account, storedName)`, `toMessage(rec, chatId)`, chat-name rule: a real name wins; else the stored real name; else the contact name for a 1:1 thread; else the id only when nothing is stored.

### direct/sync.ts
`createFacebookDirectAdapter(account, credentials): PlatformAdapter`. `runBackfill` re-reads from 0; `syncIncremental` reads from the saved offset. Not signed in (no `cookies.json`) => one log line, nothing written. Status `logged_out`/`checkpoint` => one warning line naming `khipu facebook login`, spool still ingested.

### export/parse.ts (pure)
`parseConversation(json, relPath): ParsedConversation | null`, `fixMojibake(s)`. DYI shape: `participants[].name`, `messages[].sender_name|timestamp_ms|content|photos[].uri|is_unsent`, `title`, `thread_path`. Secure-storage shape, confirmed on a real export (2026-12-23): one `<name>_<n>.json` per chat plus `export_report.json` (ignored); `participants[]` (strings), `threadName` (the file name), `messages[].messageId|senderName|timestamp|text|type|media[].uri|isUnsent`, plain UTF-8. There is no thread id and `<n>` is only a position in that download, so message ids are `export:<messageId>` and the chat is found by a message already stored, else by `onlyChatWith` (one private chat of that name, one such conversation in the export), else created as `export:e2ee/<first messageId>`. Snake_case names stay accepted. Owner detection: the export has no "is me" flag; the importer takes the owner's name from `--me <name>` or, when absent, the participant present in every conversation.

## Data Models
No schema change. Chat `external_id`: direct backend uses `thread_id`; the importer uses the numeric suffix of `thread_path` (`inbox/name_1234567890` => `1234567890`), which is the same thread id Messenger uses, so import and live rows meet in one chat when the ids agree; otherwise `export:<thread_path>`. Message `external_id`: direct uses `message_id`; the importer uses `export:<sha1(chat, sender, timestamp_ms, text, photo file names, occurrence)>` (exports carry no message ids), stable across re-imports and across export layouts. A row holds one photo: further photos of the same message are extra image rows with the id `<message id>:p2`, `:p3`, and so on. Because the two id schemes never match, the importer skips a message when the chat already holds a non-export row with the same second and text (live capture stored it first). The first spool read and full re-reads run in a backfill ingest scope, so fbbridge's first snapshot does not count as new live messages.

## Error Handling
- Sidecar: permanent session errors => status + exit 3 (exit 0 with `--launchd`, which the generated launchd agent uses so KeepAlive leaves it stopped), never auto-retried; a 10-minute status heartbeat while running; transient socket errors => messagix backoff (1 s doubling, 5 min cap).
- Adapter: unreadable line => skipped and counted; DB error => throw, offset unchanged.
- Importer: bad file => skipped and counted; summary without content.

## Testing Strategy
- Go: cookie parsing, table and E2EE conversion, spool lines, contact cache (`go test`).
- TS unit: backend selection, spool reader (partial line, bad line, shrink), mapping and name rule, mojibake, both export shapes, doctor checks.
- TS integration: direct adapter against a fixture spool and `:memory:` DB (incremental, idempotent, failure keeps offset, images with OCR stubbed); importer against a synthetic folder and a synthetic zip.

## Security Considerations
- Cookies, device keys and spool are private data: written 0600 in `~/.local/share/khipuchat/facebook/<account>/`, never in the repo, never logged. Errors name cookies, not values.
- The repository and fixtures hold synthetic data only.

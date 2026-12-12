# Design Document: sync-status-env-accounts

## Overview

**Purpose**: The sync status command (`khipu sync` with no argument, `src/khipu-sync-status.ts`) lists every configured account with a truthful freshness value, so a CLI user can tell how current the archive is for each platform.

**Users**: khipuchat CLI users checking archive freshness by eye or from scripts, in particular users whose accounts are configured only through `.env`.

**Impact**: The command loads `.env` from the run directory like `khipu sync all`, reads the archive through a new read-only connection instead of `initDb`, falls back to the newest archived message time when no sync time is recorded, and reports sanitized errors with a non-zero exit instead of crashing or printing "never".

### Goals
- The listed accounts match what `khipu sync all` treats as configured under the same directory and environment.
- Each account shows its recorded sync time, else its newest archived message time with a label, else "never".
- The command never modifies or creates the archive and keeps its current output layout.

### Non-Goals
- Recording sync times from the daemon, or backfilling missing records (including iMessage).
- `.env` loading in the per-platform sync scripts or in the `sync <platform>@<account>` router path.
- Listing unconfigured platforms or accounts that hold archived data.
- New commands, options, MCP tools or web UI exposure.

## Boundary Commitments

### This Spec Owns
- Environment loading for the status command: `.env` from the run directory, process environment wins.
- The freshness rule per account (recorded, newest message, never) and its label text.
- The status command output: layout, label placement, error line format, exit codes.
- Read-only access to the archive for freshness: the new `src/db-readonly.ts` module (open, key, two queries, error mapping).

### Out of Boundary
- How and when sync commands write `sync_state` (`setPlatformLastSyncedAt`, `src/watch.ts`, `src/sync-runner.ts`).
- Account configuration rules (`src/account-registry.ts`): used as is, not changed.
- `initDb`, the schema and migrations in `src/db.ts` and `src/db-migrations.ts`: not changed.
- The router (`src/khipu.ts`): it already spawns the status script in the user's working directory.
- The archive location: stays `<project>/khipuchat.db`.

### Allowed Dependencies
- `src/khipu-sync-status.ts` may import `dotenv`, `fs`, `path`, `src/account-registry.ts` (`loadRegistry`, `AccountRegistry`), `src/sync-all.ts` (`PLATFORMS`), `src/db-readonly.ts`, and the `Platform` type.
- `src/db-readonly.ts` may import only `better-sqlite3-multiple-ciphers`, `fs`, and the `Platform` type. It must not import `src/db.ts` runtime code (no `initDb`, no singleton) and must not load the vector extension.
- Dependency direction: types, then `db-readonly.ts` (data access), then `khipu-sync-status.ts` (command). `db-readonly.ts` never imports the command.

### Revalidation Triggers
- Changes to columns read here: `sync_state(platform, account, last_synced_at)`, `chats(id, platform, account)`, `messages(chat_id, timestamp)`, or the indexes `ux_chats_identity` and `idx_messages_chat_timestamp`.
- Changes to `initDb` key handling or cipher settings (the read-only open repeats the key pragma rule).
- Changes to `loadRegistry` configuration rules or `LEGACY_ENV_VARS`, or to how `khipu sync all` loads `.env`.
- A follow-up that makes the daemon record sync times: the shown values shift from the fallback to recorded times.
- Any change to the status output layout or label: scripts parse it.

## Architecture

### Existing Architecture Analysis
- The status script calls `initDb` at import time, which writes (WAL mode, schema creation, migrations, full FTS rebuild) and is triggered even by the unit test import.
- It does not load `.env`, so `loadRegistry` in legacy env mode misses env-only accounts.
- Conventions kept: script entrypoint guarded by `require.main === module`, exported functions with injected dependencies, `PLATFORMS` order from `src/sync-all.ts`, Vitest tests in `tests/`.

### Architecture Pattern & Boundary Map

```mermaid
graph TB
    User[User shell] ==> Router[khipu router]
    Router ==> Command[Sync status command]
    Command ==> Dotenv[dotenv]
    Command ==> Registry[Account registry]
    Command ==> Reader[Read only archive reader]
    Reader ==> Archive[khipuchat db file]
    Dotenv ==> EnvFile[run directory env file]
    Registry ==> ConfigFile[run directory config file]
```

**Architecture Integration**:
- Selected pattern: thin command plus a read-only data module beside `db.ts` (research.md, option C).
- Boundaries: the command owns environment, registry use, freshness rule, rendering and errors; the reader owns the connection and SQL.
- Existing patterns preserved: entrypoint guard, injected dependencies, platform order, synchronous database access.
- New component rationale: `db-readonly.ts` exists because `initDb` and the `db.ts` singleton are write-capable by design.
- Steering compliance: local-only, no network, SQL stays in the database layer, no `any`.

### Technology Stack

| Layer | Choice / Version | Role in Feature | Notes |
|-------|------------------|-----------------|-------|
| CLI | TypeScript 5 strict, `tsx`, Node.js 24 | Status command entrypoint | Unchanged runtime |
| Config | `dotenv` 16.6.1 | Parse the run directory `.env`; keys already set stay | Already a dependency; `parse` prints nothing |
| Data | `better-sqlite3-multiple-ciphers` | Read-only connection, optional `DB_KEY` | Options `readonly: true`, `fileMustExist: true` |

## File Structure Plan

### Directory Structure
```
src/
├── db-readonly.ts            # New: read-only archive reader (open, key, two freshness queries, error mapping)
└── khipu-sync-status.ts      # Modified: env loading, freshness rule, rendering, sanitized errors, entrypoint
tests/
├── db-readonly.test.ts       # New: reader against temporary database files
└── khipu-sync-status.test.ts # Modified: render, freshness, run function with temp directories
```

### Modified Files
- `src/khipu-sync-status.ts`: remove the import-time `initDb`; add `resolveFreshness`, `renderSyncStatus` (replaces `printSyncStatus`), `describeConfigError`, `runSyncStatus`; the entrypoint calls `runSyncStatus` with real paths and exits with its code.
- `tests/khipu-sync-status.test.ts`: rewrite the existing cases against `renderSyncStatus` and add the run function cases listed in Testing Strategy.
- `tests/khipu-e2e.test.ts`: the `khipu sync` smoke test also asserts empty stderr; a new case spawns the status script with a temporary working directory holding a `.env`.

## System Flows

```mermaid
graph TB
    Start[Run status command] ==> LoadEnv[Load env file from run directory]
    LoadEnv ==> LoadReg[Load account registry]
    LoadReg ==>|invalid| ConfigErr[stderr config error exit 1]
    LoadReg ==>|ok| Stat[Stat archive path]
    Stat ==>|ENOENT| EmptyReader[Empty reader]
    Stat ==>|other error| ArchiveErr[stderr archive error exit 1]
    Stat ==>|exists| Open[Open read only and prepare queries]
    Open ==>|fails| ArchiveErr
    Open ==>|ok| Collect[Resolve freshness for every account]
    EmptyReader ==> Collect
    Collect ==>|query fails| ArchiveErr
    Collect ==>|ok| Print[Write all lines to stdout exit 0]
```

Key decisions:
- All lines are rendered before any write, so an error never follows a partial listing on stdout.
- Statements are prepared at open, so a wrong key, a non-database file or an outdated schema fail before collection.
- The reader is closed in every path after collection.

## Requirements Traceability

| Requirement | Summary | Components | Interfaces | Flows |
|-------------|---------|------------|------------|-------|
| 1.1 | Load run directory `.env` like `sync all` | SyncStatusCommand | `runSyncStatus` (`cwd`, `env`) | LoadEnv |
| 1.2 | Process environment wins | SyncStatusCommand | `dotenv.parse`, copy only keys absent from `env` | LoadEnv |
| 1.3 | Same accounts as sync commands | SyncStatusCommand | `loadRegistry(join(cwd, 'khipu.config.json'), env)` after env load | LoadReg |
| 1.4 | Env-only accounts listed | SyncStatusCommand | same as 1.3, legacy env mode | LoadReg |
| 1.5 | Omit platforms without accounts | SyncStatusCommand | `renderSyncStatus` | Print |
| 1.6 | No `.env`: no error | SyncStatusCommand | read error on `.env` ignored | LoadEnv |
| 1.7 | Invalid config: error, non-zero | SyncStatusCommand | `describeConfigError`, exit 1 | ConfigErr |
| 2.1 | Recorded time wins | SyncStatusCommand, ArchiveReader | `resolveFreshness`, `recordedSyncAt` | Collect |
| 2.2 | Newest message fallback | SyncStatusCommand, ArchiveReader | `newestMessageAt` | Collect |
| 2.3 | Label the fallback | SyncStatusCommand | `formatFreshness`, `NEWEST_MESSAGE_LABEL` | Print |
| 2.4 | "never" when nothing | SyncStatusCommand | `Freshness.kind === 'never'` | Collect |
| 2.5 | Same platform and account only | ArchiveReader | queries keyed on `(platform, account)` | Collect |
| 2.6 | Same date format | SyncStatusCommand | one `formatTime` for both kinds | Print |
| 3.1 | Layout and platform order | SyncStatusCommand | `renderSyncStatus` over `PLATFORMS` | Print |
| 3.2 | Recorded and "never" lines unchanged | SyncStatusCommand | `formatFreshness` | Print |
| 3.3 | Label appended after time | SyncStatusCommand | `formatFreshness` | Print |
| 3.4 | Exit 0 on completion | SyncStatusCommand | `runSyncStatus` returns 0 | Print |
| 3.5 | No credential values printed | SyncStatusCommand, ArchiveReader | fixed error texts, `ArchiveReadError` | ConfigErr, ArchiveErr |
| 4.1 | No modification | ArchiveReader | `readonly: true` connection, no `initDb` | Open |
| 4.2 | Missing archive: "never", no creation | ArchiveReader | `ENOENT` gives empty reader; `fileMustExist` | EmptyReader |
| 4.3 | Works during a sync | ArchiveReader | WAL snapshot read, driver busy timeout | Collect |
| 4.4 | Unreadable archive: error | ArchiveReader, SyncStatusCommand | `ArchiveReadError`, exit 1 | ArchiveErr |

## Components and Interfaces

| Component | Domain/Layer | Intent | Req Coverage | Key Dependencies (P0/P1) | Contracts |
|-----------|--------------|--------|--------------|--------------------------|-----------|
| ArchiveReader | Data (`src/db-readonly.ts`) | Read-only freshness queries on the archive | 2.1, 2.2, 2.5, 3.5, 4.1, 4.2, 4.3, 4.4 | better-sqlite3-multiple-ciphers (P0) | Service |
| SyncStatusCommand | CLI (`src/khipu-sync-status.ts`) | Env loading, account listing, freshness rule, output, exit code | 1.1 to 1.7, 2.1 to 2.4, 2.6, 3.1 to 3.5, 4.4 | dotenv (P0), loadRegistry (P0), ArchiveReader (P0), PLATFORMS (P1) | Service |

### Data Layer

#### ArchiveReader

| Field | Detail |
|-------|--------|
| Intent | Open the archive without writing and answer the two freshness questions per platform and account |
| Requirements | 2.1, 2.2, 2.5, 3.5, 4.1, 4.2, 4.3, 4.4 |

**Responsibilities & Constraints**
- Decide "missing" only from `fs.statSync(dbPath)` failing with `ENOENT`; any other stat error is an unreadable archive.
- Open with `{ readonly: true, fileMustExist: true }`; apply `DB_KEY` when non-empty using the same rule as `initDb` (double quotes stripped, `key="..."`); no `journal_mode`, `foreign_keys`, extension load, schema, migration or FTS statement.
- Prepare both statements at open; any failure closes the connection and throws `ArchiveReadError`.
- Owns its own connection; never touches the `db.ts` singleton.

**Dependencies**
- Inbound: SyncStatusCommand: freshness lookups (P0)
- External: `better-sqlite3-multiple-ciphers`: read-only connection (P0); `fs`: existence check (P0)

**Contracts**: Service [x]

##### Service Interface
```typescript
import type { Platform } from './platforms/types'

export interface ArchiveFreshnessReader {
  /** sync_state.last_synced_at for exactly (platform, account), in Unix seconds, or null. */
  recordedSyncAt(platform: Platform, account: string): number | null
  /** MAX(messages.timestamp) over chats with exactly (platform, account), in Unix seconds, or null. */
  newestMessageAt(platform: Platform, account: string): number | null
  close(): void
}

export type ArchiveReadFailure =
  | 'unreadable_file'        // stat error other than ENOENT, or SQLITE_CANTOPEN / SQLITE_PERM
  | 'readonly_directory'     // SQLITE_READONLY_DIRECTORY: WAL archive, directory not writable, no -shm
  | 'not_database_or_key'    // SQLITE_NOTADB: not a database, or DB_KEY missing or wrong
  | 'schema_outdated'        // SQLITE_ERROR from a missing table or column at prepare time
  | 'query_failed'           // any other error

export class ArchiveReadError extends Error {
  readonly reason: ArchiveReadFailure
  // message: fixed text per reason; never includes DB_KEY, file content or driver text
}

/** Missing archive: returns a reader whose lookups all return null and that creates nothing. */
export function openArchiveReadOnly(dbPath: string, dbKey: string | undefined): ArchiveFreshnessReader
```
- Preconditions: `dbPath` is absolute.
- Postconditions: the archive's content and schema are unchanged; no file is created when the archive is missing. A read-only open of an existing WAL archive may leave `-shm` and `-wal` files beside it (accepted under 4.1, see ledger).
- Invariants: every lookup is keyed on both platform and account; lookups wrap driver errors into `ArchiveReadError('query_failed')`.

**Implementation Notes**
- Integration: queries are `SELECT last_synced_at FROM sync_state WHERE platform = ? AND account = ?` and `SELECT MAX(m.timestamp) FROM chats c JOIN messages m ON m.chat_id = c.id WHERE c.platform = ? AND c.account = ?`; both use existing indexes (0.06 s together on the 1.2 GB archive).
- Validation: tests use temporary files, not `:memory:`, because read-only and missing-file behaviour depends on a real path.
- Risks: duplicated key rule (revalidation trigger); `readonly_directory` blocks the listing until permissions are fixed.

### CLI Layer

#### SyncStatusCommand

| Field | Detail |
|-------|--------|
| Intent | Produce the status listing for the configured accounts, or one sanitized error line |
| Requirements | 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 2.1, 2.2, 2.3, 2.4, 2.6, 3.1, 3.2, 3.3, 3.4, 3.5, 4.4 |

**Responsibilities & Constraints**
- Load `<cwd>/.env` with `dotenv.parse` on the file text and copy each parsed key into `env` only when `env` has no own property of that name (the dotenv default without override, so the process environment wins, empty values included). A missing or unreadable `.env` behaves as absent, like `sync all`. Reading and parsing directly avoids an unsafe cast of `NodeJS.ProcessEnv` to dotenv's `processEnv` type.
- Load the registry from `<cwd>/khipu.config.json` with the loaded `env`, then open the archive with `env.DB_KEY`.
- Resolve freshness for every listed account and render all lines before writing.
- No module-level side effects: importing the module opens nothing and loads no `.env`.

**Dependencies**
- Outbound: ArchiveReader: freshness lookups (P0); `loadRegistry`: configured accounts (P0); `PLATFORMS`: order (P1)
- External: `dotenv` 16.6.1: `.env` parsing (P0); `fs`: reading `.env` (P0)

**Contracts**: Service [x]

##### Service Interface
```typescript
import type { Platform } from './platforms/types'
import type { AccountRegistry } from './account-registry'
import type { ArchiveFreshnessReader } from './db-readonly'

export type Freshness =
  | { kind: 'recorded'; at: number }        // Unix seconds
  | { kind: 'newest_message'; at: number }  // Unix seconds
  | { kind: 'never' }

export const NEWEST_MESSAGE_LABEL = '(newest message, no sync recorded)'

/** recorded wins; else newest message; else never. */
export function resolveFreshness(
  reader: ArchiveFreshnessReader, platform: Platform, account: string,
): Freshness

/** "never" | "<local time>" | "<local time> (newest message, no sync recorded)" */
export function formatFreshness(freshness: Freshness): string

/** Pure: lines in output order, '' before each platform heading, no trailing newline. */
export function renderSyncStatus(
  registry: AccountRegistry,
  getFreshness: (platform: Platform, account: string) => Freshness,
): string[]

/**
 * Value-free description of a registry load failure. A `missing_env` "variable" is the
 * config value minus its leading `$`, so it may be a literal secret: name it only when it
 * matches /^[A-Z_][A-Z0-9_]*$/.
 */
export function describeConfigError(err: unknown): string

export interface SyncStatusOptions {
  cwd: string                       // run directory: .env and khipu.config.json
  dbPath: string                    // archive path
  env: NodeJS.ProcessEnv            // mutated by .env loading (missing keys only)
  out: (text: string) => void       // stdout writer
  err: (text: string) => void       // stderr writer
}

/** Returns the exit code: 0 on a complete listing, 1 on a config or archive error. */
export function runSyncStatus(options: SyncStatusOptions): number
```
- Preconditions: none beyond valid paths.
- Postconditions: exit 0 writes exactly the rendered lines joined with `\n` plus a final `\n` to `out` (nothing at all when there are no lines, as today) and nothing to `err`; exit 1 writes one line to `err` and nothing to `out`.
- Invariants: output bytes for recorded and "never" lines equal today's (`\n<platform>:` heading, `  <account>: <value>` line); times use `new Date(at * 1000).toLocaleString()` for both kinds.

**Implementation Notes**
- Integration: the entrypoint calls `runSyncStatus({ cwd: process.cwd(), dbPath: path.join(__dirname, '..', 'khipuchat.db'), env: process.env, out: s => process.stdout.write(s), err: s => process.stderr.write(s) })` and passes the result to `process.exit`.
- Validation: see Testing Strategy.
- Risks: the existing `printSyncStatus` export is removed; only its test file imports it.

## Data Models

No schema change. Read-only use of existing tables:

| Table | Columns read | Key | Index used |
|-------|--------------|-----|------------|
| `sync_state` | `platform`, `account`, `last_synced_at` | primary key `(platform, account)` | primary key |
| `chats` | `id`, `platform`, `account` | `(platform, account, external_id)` unique | `ux_chats_identity` |
| `messages` | `chat_id`, `timestamp` (Unix seconds) | `id` | `idx_messages_chat_timestamp` |

## Error Handling

### Error Strategy
Fail before output with one line on stderr, prefixed `khipu sync: `, and exit 1. No stack trace, no driver or parser text, no setting values.

### Error Categories and Responses

| Situation | Message (after the prefix) | Exit |
|-----------|----------------------------|------|
| Registry `duplicate_name` or `empty_name` | the registry message as is (names only) | 1 |
| Registry `missing_env`, variable matches `^[A-Z_][A-Z0-9_]*$` | the registry message as is | 1 |
| Registry `missing_env`, any other variable text (may be a literal secret starting with `$`) | `a "$" value for account "<account>" on platform "<platform>" does not name a set variable` | 1 |
| `khipu.config.json` not valid JSON | `khipu.config.json is not valid JSON` | 1 |
| `khipu.config.json` unreadable | `cannot read khipu.config.json (<error code>)` | 1 |
| Other config failure | `invalid account configuration in khipu.config.json` | 1 |
| `unreadable_file` | `cannot read the archive at <dbPath>: file cannot be opened` | 1 |
| `readonly_directory` | `cannot read the archive at <dbPath>: its directory is not writable and no shared-memory file exists` | 1 |
| `not_database_or_key` | `cannot read the archive at <dbPath>: not a database, or DB_KEY is missing or wrong` | 1 |
| `schema_outdated` | `cannot read the archive at <dbPath>: schema is missing or outdated, run a sync first` | 1 |
| `query_failed` | `cannot read the archive at <dbPath>: query failed` | 1 |
| Missing `.env` | none, listing continues | 0 |
| Missing archive | none, accounts show "never" | 0 |

### Monitoring
None beyond the exit code and stderr line; the command is interactive and short-lived.

## Testing Strategy

### Unit Tests (`tests/khipu-sync-status.test.ts`)
- `resolveFreshness` with a fake reader: recorded present wins over a newer message (2.1); no record but messages gives `newest_message` (2.2); neither gives `never` (2.4).
- `formatFreshness` and `renderSyncStatus`: recorded and "never" lines are byte-identical to the current format; the fallback line is `  <account>: <time> (newest message, no sync recorded)`; recorded and fallback times use the same formatter (2.3, 2.6, 3.2, 3.3).
- `renderSyncStatus` keeps `PLATFORMS` order, omits platforms without accounts, and prints one line per account (1.5, 3.1).
- `describeConfigError`: a `SyntaxError` whose text contains a fake secret yields a message without it; a registry `duplicate_name` error is passed through (1.7, 3.5).
- `describeConfigError` on real `loadRegistry` errors: `$SLACK_USER_TOKEN` unset names the variable; a literal value such as `$FAKEsecretValue` yields a message without `FAKEsecretValue` (1.7, 3.5).
- A registry with no accounts makes `runSyncStatus` write nothing to `out` (3.1).

### Integration Tests (`tests/db-readonly.test.ts`, temporary files)
- Reader on an archive built with the real schema: per `(platform, account)` values only, a sibling account's messages are ignored (2.5).
- Read-only guarantee: main file hash (fixture closed and checkpointed first) and `sqlite_master` contents identical after opening and querying through the reader; a missing path creates no `.db`, `-wal` or `-shm` file and returns nulls (4.1, 4.2).
- Concurrent writer: with a second connection holding an open write transaction in WAL mode, the reader returns the last committed values (4.3).
- Unreadable cases throw `ArchiveReadError` with the expected reason: random-bytes file (`not_database_or_key`), encrypted archive with wrong key (`not_database_or_key`), empty database (`schema_outdated`), mode `000` file (`unreadable_file`, skipped when running as root) (4.4).
- Encrypted archive with the right `DB_KEY` reads correctly (4.1).

### Command Tests (`runSyncStatus` with temporary `cwd`)
- `.env` with Telegram and Slack variables and no config file: `telegram:` and `slack:` headings each list `default`, plus `imessage`, `whatsapp`, `zalo` (1.1, 1.4).
- `env` already holding `TELEGRAM_API_ID` keeps its value after the run while `.env` holds another (1.2).
- Listed accounts equal `loadRegistry` over the same loaded env for every platform (1.3).
- No `.env`: exit 0, empty `err` (1.6).
- Invalid `khipu.config.json` with a fake secret: exit 1, one `err` line without the secret, empty `out` (1.7, 3.5).
- No stdout or stderr text contains any variable value from `.env` (3.5).
- Accounts showing "never" still give exit 0 (3.4); an unreadable archive gives exit 1 and no "never" on `out` (4.4).

### E2E (`tests/khipu-e2e.test.ts`)
- `khipu sync` exits 0 with empty stderr.
- The status script spawned with a temporary working directory holding a `.env` with a fake `TELEGRAM_API_ID` lists `telegram:` (1.1, end to end through the real entrypoint). The child environment has every `TELEGRAM_*` key removed: other tests and the developer shell can leave them in `process.env`, which would let the case pass without `.env` loading.

## Security Considerations
- Credentials live in `.env`, `khipu.config.json` and `DB_KEY`; no message path prints them (3.5).
- Loading `.env` into `process.env` stays inside the short-lived status process.

## Performance & Scalability
- Two indexed lookups per configured account; the whole command stays under one second on the 1.2 GB archive. The previous full FTS rebuild on every run is gone.

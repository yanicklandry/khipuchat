# Gap Analysis: sync-status-env-accounts

## Analysis Summary
- The change is small and local to `src/khipu-sync-status.ts`, plus its tests. The registry, platform order and recorded-time lookup are reusable as they are.
- The largest gap is read-only operation: the command currently calls `initDb`, which sets WAL, creates and migrates the schema, and rebuilds the full FTS index on a 1.2 GB archive.
- "The same way as the sync commands" is not uniform: only `sync all`, `sync slack`, `sync telegram` and `import zalo-history` load `.env`.
- `sync all` (the daemon) never records a sync time. This explains the missing iMessage record and means recorded times can be stale.
- Recommended: extend the existing script with a read-only open and a newest-message lookup. Effort S, risk Low.

## 1. Current State

| Asset | Role | Notes |
|---|---|---|
| `src/khipu-sync-status.ts` | The status command | Calls `initDb(<project>/khipuchat.db)` at import time; no dotenv; `printSyncStatus(registry, getLastSynced)` is exported and tested |
| `src/account-registry.ts` `loadRegistry` | Configured accounts | Reads `khipu.config.json` from the run directory, else env. `imessage`, `whatsapp`, `zalo` always get `default` in env mode |
| `src/sync-all.ts` `PLATFORMS` | Platform order | Reuse |
| `src/db.ts` | `initDb`, `getPlatformLastSyncedAt` | No read-only open; no newest-message-per-account query |
| `src/watch.ts` | Daemon | `import 'dotenv/config'`; `pollCycle` reads sync times but never writes them |
| `src/khipu.ts` | Router | `khipu sync` with no argument runs the status script; no change needed |
| `tests/khipu-sync-status.test.ts` | Unit tests | Cover `printSyncStatus` with a fake registry and lookup |
| `tests/khipu-e2e.test.ts` | Smoke test | Spawns `khipu sync` against the real project database |

Conventions: script entrypoints guarded by `require.main === module`, exported functions with injected dependencies, vitest tests in `tests/`, dependencies pointing from entrypoints to `db.ts`.

## 2. Requirement-to-Asset Map

| Req | Need | Existing asset | Gap |
|---|---|---|---|
| 1.1, 1.2 | Load `.env` from run directory, process env wins | `dotenv/config` pattern (dotenv 16.6.1, no override, silent by default) | **Missing** |
| 1.3 to 1.6 | Same account set as sync commands | `loadRegistry`, `PLATFORMS` | Covered once env is loaded. **Constraint**: see 3.1 |
| 1.7 | Clear error on invalid config, non-zero exit | `loadRegistry` throws | Partly covered: uncaught, prints a stack trace. See 3.3 |
| 2.1, 2.4, 2.5 | Recorded time, per platform and account | `getPlatformLastSyncedAt` | Covered. See 3.2 |
| 2.2 | Newest archived message time | `chats(platform, account)` joined to `messages(chat_id, timestamp)` | **Missing** query |
| 2.3, 3.3 | Label on the same line | `printSyncStatus` | **Missing**: the injected lookup returns only `number \| null`, so the source of the time cannot be told apart |
| 2.6, 3.1, 3.2, 3.4 | Same format and layout, exit 0 | `formatTimestamp`, existing loop | Covered |
| 3.5 | No credential values printed | Registry errors name variables only | **Gap** for malformed JSON. See 3.3 |
| 4.1 | No modification | none | **Missing**: current `initDb` writes |
| 4.2 | Missing database: "never", create nothing | none | **Missing** |
| 4.3 | Works during a sync | WAL mode, driver default busy timeout | Covered by a read-only connection |
| 4.4 | Unreadable archive: error | none | **Missing** |

## 3. Findings and Constraints

### 3.1 Sync commands do not load `.env` uniformly
- Load it: `watch.ts` (`sync all`), `platforms/slack/sync.ts`, `platforms/telegram/sync.ts` (through `src/config.ts`), `platforms/zalo/history/cli.ts`.
- Do not: the `discord`, `email`, `signal`, `facebook`, `whatsapp`, `imessage` and `zalo` sync scripts. No import found in them or their shared modules, and `khipu.ts` does not load it either.
- Consequence: for an env-only Discord account, `sync all` and the status command (after this change) see it, while `khipu sync discord` does not read `.env`. The natural reference for Requirement 1.3 is `sync all`.
- Related: the router loads the registry without `.env` for `sync <platform>@<account>`. Both are adjacent defects, out of scope here.
- `watch.ts` also has its own `isConfigured`, but it then iterates `registry.listAccounts`, so the resulting account set matches the registry.

### 3.2 The daemon never records sync times
- `setPlatformLastSyncedAt` has two callers: `sync-runner.ts` (`runPlatformSync`) and `telegram/sync.ts` (`runSync`). `watch.ts` `pollCycle` calls neither path.
- An account synced only by the daemon has no record, so it gets the newest-message fallback. An account synced once by hand and then by the daemon keeps showing that old time, even with newer messages (Requirement 2.1).
- The requirements put recording changes out of scope. This is a good candidate for a follow-up spec.

### 3.3 A malformed config can leak credentials
- `JSON.parse` errors on Node 24 can quote the source text, for example `Unexpected token 'F', "{"t": FAKESECRET}" is not valid JSON`.
- `khipu.config.json` may hold literal credentials, so printing the parser message (or the uncaught error) can violate Requirement 3.5.
- The command needs its own error message that names the file without echoing the parser text. Missing-variable, duplicate-name and empty-name errors carry no values.
- The same care applies to `.env` and `DB_KEY` in database errors.

### 3.4 Read-only open
- Probe on a temporary WAL database: a `{ readonly: true }` connection reads correctly with or without a writer. After a cold read-only open, `-shm` and `-wal` files remain beside the database. Content and structure are unchanged.
- `initDb` must not be used. The `DB_KEY` pragma still has to be applied, and a wrong key only surfaces on the first query. Loading `.env` means a `DB_KEY` set only there now applies to this command.
- "Missing" must be distinguished from "unreadable": `fs.existsSync` returns false on permission errors as well, which would show "never" against Requirement 4.4. Check for `ENOENT` specifically.
- An empty or pre-migration database makes the queries fail, which gives the required error without extra work. The message should suggest running a sync.
- No vector extension is needed for these two queries.

### 3.5 Newest-message query
- The plan uses covering indexes (`ux_chats_identity`, `idx_messages_chat_timestamp`). Two such lookups on the real 1.2 GB archive took 0.06 s in total. No new index needed.
- On the real archive, `messages.platform` never disagrees with `chats.platform`, and no timestamp is zero, in the future or in milliseconds.

### 3.6 Testability
- Importing the module opens and writes the real database today, including from the existing unit test. The open has to move inside the entrypoint.
- A top-level `import 'dotenv/config'` would load the developer's real `.env` into the test process. Loading it inside the entrypoint avoids that, provided it happens before `loadRegistry` and the database open.
- The database path is fixed to the project directory, so a spawned process cannot be pointed at a fixture. An exported run function that takes the database path (and config path, env) gives a seam for the missing, unreadable and read-only cases.
- `.env` loading from the run directory needs a test that either spawns with a temporary working directory or tests the loader separately. A spawned run still reads the real project database.

### 3.7 Real archive snapshot (read-only, aggregates only)
- Records: `telegram`, `signal`, `slack`, `zalo` (all `default`). None for `imessage` or `whatsapp`.
- `imessage` has messages, so it would show the fallback. `whatsapp` has none, so it stays "never".
- `signal` has a record and chats but no messages: recorded time shown.
- `wechat` has data but is not a listed platform: omitted.
- No `khipu.config.json` is present, so legacy env mode applies.

## 4. Implementation Options

### Option A: Extend in place
Keep everything in `src/khipu-sync-status.ts`: dotenv load, read-only connection, two queries, wider lookup result, error handling.
- ✅ Smallest change, no new files, matches the spec boundary.
- ❌ SQL and `DB_KEY` handling live outside `db.ts`, duplicating a few lines of `initDb`.

### Option B: New status module
A new module owning the data (read-only open, per-account freshness), with the script only formatting.
- ✅ Clean seam for tests and for a later MCP or web exposure.
- ❌ More structure than two queries justify, and that exposure is out of scope.

### Option C: Hybrid (suggested)
Add a read-only open and a newest-message query to `src/db.ts` next to `getPlatformLastSyncedAt`. Keep env loading, error handling and formatting in the script.
- ✅ Database access and encryption key handling stay in one place; the script stays thin.
- ❌ Touches the shared `db.ts`, so the existing `initDb` behaviour must stay unchanged.

## 5. Effort and Risk
- **Effort: S** (about 1 day): one script, up to two small functions, tests.
- **Risk: Low**: established patterns, no new dependency, no schema change. The care points are 3.3, 3.4 and 3.6.

## 6. Recommendations for Design
- Prefer Option C.
- Load `.env` with dotenv defaults from the run directory, inside the entrypoint.
- Have the freshness lookup return the time together with its source (recorded, newest message, none); update the existing tests accordingly.
- Fix the label wording (for example `(newest message, no sync recorded)`).
- Print sanitized one-line errors to stderr and exit non-zero.
- Decide whether errors are detected before any output, so a failure never leaves a partial listing.

### Research Needed
- Behaviour of a read-only open when the database or its directory is not writable and no `-shm` file exists (the temporary probe succeeded, but did not cover every permission combination).
- Behaviour of a read-only open with `DB_KEY` set against an encrypted fixture.

---

# Design Phase Research (kiro-spec-design)

## Summary
- **Feature**: `sync-status-env-accounts`
- **Discovery Scope**: Extension (light discovery). One CLI script, one new read-only database module, tests. No new dependency.
- **Key Findings**:
  - A read-only connection (`{ readonly: true, fileMustExist: true }`) of `better-sqlite3-multiple-ciphers` reads WAL archives, encrypted archives (with the right key) and refuses writes (`SQLITE_READONLY`). It never creates a file when the database is missing.
  - A missing file and an unreadable file both fail with `SQLITE_CANTOPEN`, so "missing" must be decided by `fs.statSync` reporting `ENOENT` before the open.
  - A WAL archive in a directory that is not writable, with no `-shm` file present, fails with `SQLITE_READONLY_DIRECTORY`. This is reported as an unreadable archive (Requirement 4.4), not as "never".
  - dotenv 16.6.1 is quiet by default and never overrides keys already present. Its `processEnv` option is typed `{ [name: string]: string }`, which `NodeJS.ProcessEnv` does not satisfy without a cast, so the design reads the file and uses `dotenv.parse`, copying only keys absent from the target env (same precedence, typed test seam).

## Skills and guidance consulted
- `kiro-spec-design` rules: `design-principles.md` (boundary first, typed errors as discriminants, Mermaid label rules), `design-discovery-light.md` (extension discovery), `design-synthesis.md` (generalize, build vs adopt, simplify), `design-review-gate.md` (mechanical and judgment checks).
- No UI, accessibility or web skill applies: the change is a terminal command with fixed text output.

## Research Log

### Read-only open probe (temporary databases, 2026-12-04)
- **Context**: Open questions left by the gap analysis (non-writable directory, encrypted archive).
- **Sources Consulted**: Local probe script against `better-sqlite3-multiple-ciphers` under Node 24.15.0, on throwaway databases in `/tmp` (deleted afterwards).
- **Findings**:
  - Non-writable directory, WAL database, no `-shm`: `SQLITE_READONLY_DIRECTORY` at first query.
  - File mode `000`: `SQLITE_CANTOPEN`; `fs.statSync` still succeeds.
  - Missing file with `fileMustExist`: `SQLITE_CANTOPEN`, nothing created.
  - Encrypted database: right key reads; wrong key and no key both give `SQLITE_NOTADB` at first statement. `-shm` and `-wal` appear beside the file after a read-only open.
  - Database with no tables: `SQLITE_ERROR` "no such table" at prepare time.
  - Write through a read-only connection: `SQLITE_READONLY`.
- **Implications**: Statements are prepared eagerly at open so every failure mode surfaces before any output. Error reasons are mapped from SQLite codes to fixed, value-free messages.

### Router and working directory
- **Context**: Requirement 1.1 reads `.env` from the run directory.
- **Findings**: `src/khipu.ts` `spawnScript` spawns the status script with `stdio: 'inherit'` and no `cwd`, so the child inherits the user's working directory. `loadRegistry` already defaults to a relative `khipu.config.json`.
- **Implications**: The script resolves `.env` and `khipu.config.json` against `process.cwd()`; the router stays unchanged.

### Existing test coupling
- **Context**: `tests/khipu-sync-status.test.ts` imports the module, which today runs `initDb` on the real archive at import time.
- **Implications**: Moving the open inside the entrypoint removes the side effect. `printSyncStatus` changes signature, so its tests are rewritten against the new render function.

## Architecture Pattern Evaluation

| Option | Description | Strengths | Risks / Limitations | Notes |
|--------|-------------|-----------|---------------------|-------|
| A: all in script | dotenv, open, SQL in `khipu-sync-status.ts` | Fewest files | SQL outside the database layer | Rejected: steering keeps SQL in the db layer |
| B: status service module | Separate data module plus thin script | Clean seam for future MCP or web | More structure than two queries need; exposure out of scope | Rejected (YAGNI) |
| C: read-only module beside `db.ts` | New `src/db-readonly.ts` for open and two queries; script owns env, registry, formatting, errors | SQL stays in the db layer; `db.ts` (already over 200 lines) is untouched; no singleton coupling | Repeats the one-line key pragma rule of `initDb` | Selected (variant of the gap analysis Option C) |

## Design Decisions

### Decision: Read-only module as a sibling of `db.ts`
- **Context**: Requirement 4 forbids `initDb`; the gap analysis suggested adding functions to `db.ts`.
- **Alternatives Considered**:
  1. Add functions to `db.ts` next to `getPlatformLastSyncedAt`.
  2. New sibling module `src/db-readonly.ts`, like `src/db-migrations.ts`.
- **Selected Approach**: Option 2. The module owns its own connection handle (no use of the `db.ts` singleton), applies `DB_KEY`, prepares two statements, and exposes a small reader.
- **Rationale**: `db.ts` is already over the 200-line target and its API is built around a write-capable singleton. A separate handle keeps read-only use from leaking into that singleton.
- **Trade-offs**: The key pragma rule (strip double quotes, `key="..."`) exists in two places. Recorded as a revalidation trigger.
- **Follow-up**: If `initDb` changes cipher settings, update `db-readonly.ts` in the same change.

### Decision: Freshness as a discriminated union
- **Context**: Requirements 2.3 and 3.3 need the source of the time; the current lookup returns only `number | null`.
- **Selected Approach**: `Freshness = recorded | newest_message | never`, resolved per account in the script from the reader.
- **Rationale**: Generalizes the lookup without new behaviour; the renderer stays a pure function.

### Decision: Collect, then print
- **Context**: Gap analysis asked whether errors can leave a partial listing.
- **Selected Approach**: Render all lines into an array before writing anything; on any error, write only one line to stderr and exit 1.
- **Rationale**: Scripts never see a half listing followed by an error.

### Decision: Label wording
- **Selected Approach**: ` (newest message, no sync recorded)` appended after the time on the account line.

### Decision: Sanitized errors
- **Context**: Requirement 3.5 and gap finding 3.3 (JSON parser text can quote secrets).
- **Selected Approach**: Fixed messages per error kind. Registry errors with a `kind` (missing variable, duplicate or empty name) carry only names and are passed through. JSON syntax errors print only "is not valid JSON". File system errors print only the error code. SQLite errors map to a fixed reason per code.

### Synthesis outcomes
- **Generalization**: Recorded time, newest message time and "never" are one concept (freshness with a source); one union covers 2.1 to 2.4 and 3.2, 3.3.
- **Build vs adopt**: Adopt dotenv (already a dependency, same as the daemon) and the driver's native read-only mode. Nothing new to build beyond two queries.
- **Simplification**: No status service, no new command or option, no change to `db.ts`, the router or the registry. A missing archive is modelled as a reader that returns no data, so the command has one code path.

## Risks & Mitigations
- Non-writable archive directory without `-shm` gives an error instead of a listing: acceptable under 4.4; the message names the reason so the user can fix permissions.
- File permission tests behave differently when run as root: tests skip the `chmod` cases when `process.getuid()` is 0.
- An unreadable `.env` is ignored like in the daemon (`sync all`), which could hide env-only accounts: parity with the reference command wins; noted in the ledger.
- Recorded times can be older than the archive because the daemon never records them: out of scope, follow-up spec candidate.

## References
- dotenv 16.6.1 `lib/main.d.ts` (`path`, `processEnv`, `quiet`, `override` options) in `node_modules/dotenv`.
- `better-sqlite3` API: `new Database(path, { readonly, fileMustExist })`.

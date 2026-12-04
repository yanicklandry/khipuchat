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

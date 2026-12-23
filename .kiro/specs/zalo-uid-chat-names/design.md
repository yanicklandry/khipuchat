# Design Document: zalo-uid-chat-names

## Overview
**Purpose**: Zalo sync gives a contact's name to every Zalo direct-message chat that is still named by its own numeric uid, so that the archive owner can recognise and find these conversations by name.

**Users**: The khipuchat user whose archive holds Zalo history. They run Zalo sync as before (`khipu sync zalo`, the watch daemon, or `npm run sync`); name lookup happens inside that run with no new command, login or setting.

**Impact**: The Zalo adapter gains a name maintenance step after its bounded capture window, a guard on chat names during capture, and one lookup method on its `ZaloClient` port. Two small chat helpers are added to `src/db.ts` and one re-embed helper to `src/index-embeddings.ts`. No schema change, no new dependency.

### Goals
- Every uid-named Zalo DM of the synced account is looked up on every sync until Zalo returns a name for it.
- A real chat name is never replaced by a uid or by the logged-in user's own name during live capture.
- Lookup is gentle (sequential batches of at most 20, paused) and never fails the sync.
- Renamed chats are visible under the new name on MCP, CLI and web, and in the chat search index when it is enabled.

### Non-Goals
- Groups, Official Account channels, other platforms.
- Refreshing or correcting chats whose name is anything other than their own uid (including chats already misnamed with the user's own name).
- Rewriting `sender_name` on stored messages.
- Any change to the history importer (`src/platforms/zalo/history/`).
- A separate command, MCP tool or setting for name lookup.
- Fixing the pre-existing `message_count` reset done by `upsertChat` during friend seeding.

## Boundary Commitments

### This Spec Owns
- Detection of uid-named chats: Zalo, account being synced, `type = 'private'`, `name = external_id`.
- The `lookupProfiles` method on the `ZaloClient` port and the parsing of the zca-js `getUserInfo` response into `ZaloUserProfile` values.
- The name selection rule: display name, else Zalo profile name; blank or uid values are no name. Since 2026-12-23 the user's own nickname for the contact comes first (`nicknames.ts`, `chooseContactName`); when the nickname list cannot be read, a stored real name stays, because it may be a nickname.
- The name guard used when live capture creates or updates a chat row.
- Batching, pausing, per-batch timeout and failure isolation of lookups.
- The rename write (name column only) and the re-embedding of renamed chats.
- The per-run report line for name resolution.

### Out of Boundary
- The history importer and its `chatName` rule (already meets 2.3 and 2.4; covered by existing tests in `tests/zalo-history-importer.test.ts`).
- `upsertChat` semantics for other platforms: unchanged.
- Query surfaces (`src/query-handlers.ts`, `src/tool-registry.ts`, `src/web/`, `src/cli.ts`): they read `chats.name` and need no change.
- `sync-runner.ts` sync position handling and `--force` rebuild behaviour.
- Session creation, QR login and session file handling.

### Allowed Dependencies
- `zca-js` 2.2.0 `api.getUserInfo`, reached only through `src/platforms/zalo/client.ts`.
- `src/db.ts` exports (existing and the two new chat helpers); no direct SQL from the Zalo adapter files.
- `src/index-embeddings.ts` and `src/vec-db.ts` exports, as `sync.ts` already does.
- Dependency direction inside the adapter: `user-info.ts` => `client.ts` => `names.ts` => `sync.ts`. `names.ts` must not import `sync.ts` or `mapping.ts`; `src/db.ts` must not import any adapter file.

### Revalidation Triggers
- A zca-js upgrade that changes the `getUserInfo` request or response shape.
- Any change to the `ZaloClient` port (test fakes and `wrapApi` must follow).
- A schema change to `chats` (name, external_id, type, account columns) or to `vec_chats`.
- Adding an Official Account flag to chats (detection query should then exclude them).
- Changing the chat embedding input format in `src/index-embeddings.ts`.

## Architecture

### Existing Architecture Analysis
- `captureSession` in `src/platforms/zalo/sync.ts` is the single path for full and incremental Zalo sync; `watch.ts`, `sync-all.ts` and `sync-runner.ts` all reach it through `createZaloAdapter`. A step added there covers every entry point (5.2).
- `ZaloClient` is a narrow port over dynamically imported zca-js; tests replace it with `makeMockClient` in `tests/zalo.test.ts`.
- Live capture currently writes chat names through `upsertChat`, which always overwrites `name`. Friend seeding falls back to the uid, and a chat first seen through a message takes `senderName`, which is the user's own name for outgoing messages. These are the defects behind 2.1 and 2.2.
- `embedNewChats` skips chats already present in `vec_chats`, so a rename needs an explicit re-embed.
- `sync.ts` (196 lines) and `client.ts` (189 lines) are at the project's 200-line file limit; the design extracts code so neither grows past it.

### Architecture Pattern & Boundary Map
Pattern: ports and adapters, as already used by the Zalo adapter. Name maintenance is a separate module that depends on a one-method slice of the port, so it is testable without a capture run.

```mermaid
graph TB
    SyncRunner[sync runner] --> Capture[captureSession in sync]
    Capture --> Guard[chooseChatName in names]
    Capture --> Resolver[resolveUidChatNames in names]
    Capture --> Reembed[reembedChats in index embeddings]
    Guard --> Db[db chat helpers]
    Resolver --> Db
    Resolver --> Port[ZaloClient lookupProfiles]
    Port --> Parser[parseUserInfo in user info]
    Port --> Zca[zca-js getUserInfo]
    Reembed --> Vec[vec db and local embeddings]
```

**Architecture Integration**:
- Selected pattern: hybrid of gap-analysis option C. The port hides the zca-js response; `names.ts` owns detection, selection, batching and renaming; `sync.ts` only wires the step in.
- Domain boundaries: zca-js shapes stay in `client.ts` and `user-info.ts`; naming rules stay in `names.ts`; SQL stays in `db.ts`; vectors stay in `index-embeddings.ts`.
- Existing patterns preserved: dynamic zca-js import, `[zalo]` log prefix, per-item try/catch, adapters calling `db.ts` exports only, tests on `:memory:` SQLite.
- New components rationale: `names.ts` keeps naming logic out of the capture loop and testable alone; `user-info.ts` isolates the unverified response shape in one pure function; `mapping.ts` keeps `sync.ts` under the line limit.
- Steering compliance: local-only (uids go only to Zalo through the saved session), no new command or config, no new dependency.

### Technology Stack

| Layer | Choice / Version | Role in Feature | Notes |
|-------|------------------|-----------------|-------|
| Platform client | zca-js 2.2.0 (installed) | `getUserInfo(userIds)` profile lookup | Unofficial; no request timeout; no documented batch limit |
| Data / Storage | better-sqlite3-multiple-ciphers, `chats` table | Detection query and name-only update | No schema change |
| Search index | sqlite-vec `vec_chats`, local ONNX via `embedOne` | Re-embed renamed chats | Only when `isIndexed('chats')` |
| Runtime | Node.js 24, tsx | Unchanged | |

## File Structure Plan

### Directory Structure
```
src/platforms/zalo/
├── user-info.ts   # NEW: ZaloUserProfile type, raw getUserInfo response type, parseUserInfo (pure)
├── names.ts       # NEW: name rules (isRealName, pickProfileName, chooseChatName) and resolveUidChatNames
├── mapping.ts     # NEW: mapChat and mapMessage moved out of sync.ts unchanged
├── client.ts      # MODIFIED: lookupProfiles on the port, getUserInfo on RawApi
└── sync.ts        # MODIFIED: name guard on chat writes, resolver step, re-embed, report
tests/
├── zalo-uid-names.test.ts   # NEW: names.ts and user-info.ts behaviour
└── zalo.test.ts             # MODIFIED: fake gains lookupProfiles; capture-level guard and resolution tests
```

### Modified Files
- `src/platforms/zalo/client.ts`: adds `lookupProfiles(uids)` to `ZaloClient`, `getUserInfo` to `RawApi`, and its implementation in `wrapApi` delegating parsing to `parseUserInfo`. Must stay at or under 200 lines; if the addition exceeds it, move `loginWithQr` and the QR event constants into a new `src/platforms/zalo/login.ts`.
- `src/platforms/zalo/sync.ts`: removes `mapChat`/`mapMessage` bodies and re-exports them from `./mapping` (the importer and tests import them from `sync.ts`); routes both chat writes through `chooseChatName`; after `client.stop()` calls `resolveUidChatNames`, re-embeds renamed chats, then runs the existing touched-chat embedding loop; logs the report. `runBackfillImpl` and `runIncrementalImpl` gain an optional `names?: NameResolutionOptions` argument so tests can disable pauses.
- `src/db.ts`: adds `getChatName`, `listChatsNamedByExternalId` and `renameChat` (see Components). No change to `upsertChat` or the schema.
- `src/index-embeddings.ts`: adds `reembedChats(chatIds)`, sharing the existing chat input format (`[name, ...snippets].join('. ')`) with `embedNewChats` through one private helper.
- `tests/zalo.test.ts`: `makeMockClient` gains `lookupProfiles` (default: returns `[]`, records calls).

## System Flows

```mermaid
sequenceDiagram
    participant Capture as captureSession
    participant Names as names
    participant Db as db
    participant Port as ZaloClient
    participant Vec as index embeddings
    Capture->>Names: uidNamedChatIds before friend seeding
    Capture->>Port: seed friends, listen, stop listener
    Capture->>Names: uidNamedChatIds to find chats named by capture
    Capture->>Names: resolveUidChatNames account options
    Names->>Db: listChatsNamedByExternalId zalo account private
    alt no candidates
        Names-->>Capture: report with zero candidates
    else candidates
        loop each batch of at most 20, sequential
            Names->>Port: lookupProfiles uids with timeout
            alt success
                Names->>Db: renameChat for each real name
            else failure or timeout
                Names->>Names: record failed batch, keep uid names
            end
            Names->>Names: pause before next batch
        end
        Names-->>Capture: report
    end
    Capture->>Vec: reembedChats capture and lookup renames when chats indexed
    Capture->>Vec: existing touched chat embedding
    Capture->>Capture: log capture summary and name report
```

Flow decisions:
- The step runs after `client.stop()`: the listener is closed but the logged-in HTTP API still works, and chats created during the window are included, so a new chat is never embedded under its uid.
- Capture itself can name a uid-named chat before the resolver runs (friend seeding with a real name, or an incoming message's sender name). Those chats are no longer candidates, so `captureSession` snapshots the uid-named chat ids before friend seeding and compares them after `client.stop()`. They count as renamed and are re-embedded like lookup renames (4.1, 4.3).
- No retry inside a run (3.2). A chat whose lookup failed or returned no name is still uid-named, so the next run's detection picks it up again (3.5).
- The pause follows every batch except the last; with one batch there is no pause.

## Requirements Traceability

| Requirement | Summary | Components | Interfaces | Flows |
|-------------|---------|------------|------------|-------|
| 1.1 | Detect every uid-named DM of the account, touched or not | NameResolver, ChatNameStore | `listChatsNamedByExternalId` | Resolution sequence |
| 1.2 | Request user info with the account's own session | NameResolver, ZaloClient port | `lookupProfiles` | Resolution sequence |
| 1.3 | Store display name, else profile name | NameRules, NameResolver | `pickProfileName`, `renameChat` | Resolution sequence |
| 1.4 | No name, blank or uid leaves the chat unchanged | NameRules, UserInfoParser | `isRealName`, `parseUserInfo` | Resolution sequence |
| 1.5 | No request when nothing is uid-named | NameResolver | `resolveUidChatNames` | "no candidates" branch |
| 1.6 | Keep id, messages and account on rename | ChatNameStore | `renameChat` (name column only) | |
| 1.7 | Rename only chats of the synced account | NameResolver, ChatNameStore | account parameter on detection | |
| 2.1 | Never replace a real name with a uid | NameRules, CaptureIntegration | `chooseChatName` | |
| 2.2 | Never use the user's own name for the contact's chat | CaptureIntegration, NameRules | `chooseChatName` with `null` candidate for own messages | |
| 2.3 | Importer replaces a uid with a real Zalo PC name | Existing importer (out of boundary) | `chatName` in `history/paging.ts` | Covered by existing importer tests |
| 2.4 | Importer keeps an existing real name | Existing importer (out of boundary) | `chatName` in `history/paging.ts` | Covered by existing importer tests |
| 3.1 | Sequential batches of at most 20 with pauses | NameResolver | `NameResolutionOptions` | Resolution loop |
| 3.2 | At most one request per chat per run | NameResolver | deduplicated candidate list, no retry | |
| 3.3 | Failed request: keep uid, report, continue | NameResolver | `NameResolutionReport.failedBatches` | failure branch |
| 3.4 | Lookup failure never fails the sync | NameResolver, CaptureIntegration | resolver never throws; outer guard in `captureSession` | |
| 3.5 | Look up again on a later sync | NameResolver | state-based detection | |
| 4.1 | Report renamed and remaining counts | CaptureIntegration | `formatNameReport` | final log |
| 4.2 | New name on MCP, CLI and web | ChatNameStore | `chats.name` read by all surfaces | |
| 4.3 | Update chat index entry on rename | ChatReembedder, CaptureIntegration | `reembedChats` | re-embed step |
| 4.4 | Index failure keeps the name, reports, sync completes | ChatReembedder, CaptureIntegration | `ReembedResult.failed` | re-embed step |
| 5.1 | uids go only to Zalo via the saved session | ZaloClient port | `lookupProfiles` on the logged-in API | |
| 5.2 | No new command, login or configuration | CaptureIntegration | placement in `captureSession` | |
| 6.1 | Simulated Zalo responses only | Test suites | `makeMockClient`, `parseUserInfo` fixtures | Testing Strategy |

## Components and Interfaces

| Component | Domain/Layer | Intent | Req Coverage | Key Dependencies (P0/P1) | Contracts |
|-----------|--------------|--------|--------------|--------------------------|-----------|
| UserInfoParser | Zalo client | Turn a raw `getUserInfo` response into profiles for the requested uids | 1.4, 6.1 | none (pure) | Service |
| ZaloClient port (`lookupProfiles`) | Zalo client | Request profiles for a uid batch on the logged-in session | 1.2, 5.1 | zca-js `getUserInfo` (P0), UserInfoParser (P0) | Service |
| NameRules | Zalo names | Decide what counts as a real name and which name to store | 1.3, 1.4, 2.1, 2.2 | ChatNameStore (P1) | Service |
| NameResolver | Zalo names | Detect, batch, look up and rename uid-named chats | 1.1 to 1.7, 3.1 to 3.5 | ZaloClient port (P0), ChatNameStore (P0) | Service, Batch |
| ChatNameStore | Shared DB | Read a chat name, list uid-named chats, rename one chat | 1.1, 1.6, 1.7, 4.2 | SQLite `chats` (P0) | Service |
| ChatReembedder | Shared index | Overwrite chat vectors for renamed chats | 4.3, 4.4 | `embedOne`, `upsertChatVector` (P0) | Service |
| CaptureIntegration | Zalo sync | Apply the guard, run the resolver, re-embed, report | 2.1, 2.2, 3.4, 4.1, 4.3, 4.4, 5.2 | NameResolver (P0), ChatReembedder (P1) | Service |
| ZaloMapping | Zalo sync | Hold `mapChat` and `mapMessage` (moved, unchanged) | none (line-limit extraction) | none | Service |

### Zalo client

#### UserInfoParser (`src/platforms/zalo/user-info.ts`)

| Field | Detail |
|-------|--------|
| Intent | Convert the zca-js `getUserInfo` response into `ZaloUserProfile` values for the uids that were asked for |
| Requirements | 1.4, 6.1 |

**Responsibilities & Constraints**
- The only place that knows the response shape. Keys of `changed_profiles` may be a bare uid or `uid_<n>`. Both `profile.userId` and the key are normalised by removing any `_<suffix>`; the entry's uid is `userId` if it is in the requested set, else the key if that is in the set. The live shape is unverified, so one unexpected identifier must not drop the profile.
- Returns only profiles whose uid is in the requested set; extra or unknown entries are dropped.
- `unchanged_profiles` is ignored (it carries no name fields). A missing or malformed `changed_profiles` yields an empty list.
- Name fields are passed through as strings or `null` (non-string values become `null`); no trimming or selection here.

**Contracts**: Service [x]

##### Service Interface
```typescript
export interface ZaloUserProfile {
  uid: string
  displayName: string | null
  zaloName: string | null
}

/** Subset of zca-js UserInfoResponse that this adapter reads. */
export interface RawUserInfoResponse {
  changed_profiles?: Record<string, { userId?: unknown; displayName?: unknown; zaloName?: unknown }>
  unchanged_profiles?: Record<string, unknown>
}

export function parseUserInfo(raw: unknown, requested: readonly string[]): ZaloUserProfile[]
```
- Preconditions: none; any input is accepted.
- Postconditions: every returned `uid` is a member of `requested`; at most one profile per uid.

#### ZaloClient port: `lookupProfiles` (`src/platforms/zalo/client.ts`)

| Field | Detail |
|-------|--------|
| Intent | Fetch profiles for one batch of uids through the account's logged-in zca-js API |
| Requirements | 1.2, 5.1 |

**Responsibilities & Constraints**
- Calls `api.getUserInfo(uids)` once per invocation and returns `parseUserInfo(response, uids)`.
- Rejects when zca-js rejects; does not catch, retry or time out (policy lives in NameResolver).
- Sends uids only to Zalo through the session already created by `createZaloClient`; no new login (5.1, 5.2).

**Dependencies**
- External: zca-js 2.2.0 `getUserInfo(userId: string | string[], avatarSize?)` posting to Zalo's `/api/social/friend/getprofiles/v2` (P0). zca-js appends `_0` to each uid and has no request timeout.

**Contracts**: Service [x]

##### Service Interface
```typescript
export interface ZaloClient {
  getFriends(): Promise<ZaloThread[]>
  /** Look up profiles for at most one batch of uids. Rejects on transport or API error. */
  lookupProfiles(uids: readonly string[]): Promise<ZaloUserProfile[]>
  onMessage(handler: (msg: ZaloMessage) => void): void
  start(): void
  stop(): Promise<void>
}

interface RawApi {
  listener: RawListener
  getAllFriends(count?: number, page?: number): Promise<RawUser[]>
  getUserInfo(userId: string | string[]): Promise<unknown>
}
```
- Preconditions: `uids` is non-empty; the client is logged in.
- Postconditions: as `parseUserInfo`.

### Zalo names (`src/platforms/zalo/names.ts`)

#### NameRules

| Field | Detail |
|-------|--------|
| Intent | Single definition of "real name" and of which name a chat row receives |
| Requirements | 1.3, 1.4, 2.1, 2.2 |

**Responsibilities & Constraints**
- `isRealName(value, uid)`: true when `value` is a string whose trimmed form is non-empty and differs from `uid`.
- `pickProfileName(profile)`: trimmed `displayName` if real, else trimmed `zaloName` if real, else `null`.
- `chooseChatName(account, uid, candidate)`: used by live capture before every `upsertChat`. Returns the trimmed candidate when it is a real name; otherwise the stored name from `getChatName('zalo', account, uid)` when one exists; otherwise `uid` (placeholder for a new chat, picked up by the resolver in the same run).
- Callers pass `candidate = null` for an outgoing message, so the user's own name never reaches a contact's chat (2.2).

**Contracts**: Service [x]

##### Service Interface
```typescript
export function isRealName(value: string | null | undefined, uid: string): value is string
export function pickProfileName(profile: ZaloUserProfile): string | null
export function chooseChatName(account: string, uid: string, candidate: string | null): string
```
- Invariant: `chooseChatName` never returns a uid when a real name is stored for the chat.

#### NameResolver

| Field | Detail |
|-------|--------|
| Intent | Resolve names for all uid-named DMs of one account in one sync run |
| Requirements | 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 3.1, 3.2, 3.3, 3.4, 3.5 |

**Responsibilities & Constraints**
- Detection reads the whole archive for the account (`listChatsNamedByExternalId('zalo', account, 'private')`), not only chats touched in the run (1.1, 1.7).
- No candidates: returns immediately without calling the port (1.5).
- Splits candidates into consecutive batches of `batchSize` (default and maximum 20; values above 20 or below 1 are clamped). Batches run strictly sequentially, with `sleep(pauseMs)` between consecutive batches (3.1).
- Each candidate appears in exactly one batch and is never retried within the run (3.2).
- Each batch call is raced against `requestTimeoutMs`; a rejection or timeout marks the batch failed, keeps its chats unchanged, and continues with the next batch (3.3).
- For each returned profile with `pickProfileName` non-null, calls `renameChat(chatId, name)` (1.3, 1.6). Profiles without a real name and uids missing from the response are left unchanged (1.4).
- A batch that succeeds but yields no profile for any requested uid is not a failure, but is logged as `[zalo] Name lookup batch k of n returned no matching profiles (m contacts).` so that a response shape mismatch is distinguishable from contacts without a name.
- `uidNamedChatIds(account)` returns the ids from the same detection query, for the capture snapshot. It never throws (logs and returns `[]`).
- Never throws: any unexpected error (including a DB error) is caught, counted as a failure and reflected in the report (3.4).
- Retry on the next sync is a consequence of state-based detection (3.5).

**Dependencies**
- Inbound: CaptureIntegration: runs it once per capture (P0).
- Outbound: ZaloClient `lookupProfiles` (P0); ChatNameStore (P0).

**Contracts**: Service [x] / Batch [x]

##### Service Interface
```typescript
export type NameLookup = Pick<ZaloClient, 'lookupProfiles'>

export interface NameResolutionOptions {
  /** Contacts per request; default 20, clamped to 1..20. */
  batchSize?: number
  /** Pause between consecutive batches; default 1500 ms. */
  pauseMs?: number
  /** Per-request timeout; default 15000 ms. */
  requestTimeoutMs?: number
  /** Injectable sleep for tests; default setTimeout-based. */
  sleep?: (ms: number) => Promise<void>
}

export interface RenamedChat {
  chatId: number
  uid: string
  name: string
}

export interface NameResolutionReport {
  /** uid-named chats found at the start of the step. */
  candidates: number
  renamed: RenamedChat[]
  /** candidates minus renamed. */
  remaining: number
  /** Batches that rejected or timed out. */
  failedBatches: number
  /** Total batches attempted. */
  batches: number
}

export async function resolveUidChatNames(
  lookup: NameLookup,
  account: string,
  options?: NameResolutionOptions,
): Promise<NameResolutionReport>

/** Ids of the account's uid-named DMs; never throws. */
export function uidNamedChatIds(account: string): number[]

/**
 * One-line summary for the sync log. The renamed count is
 * namedByCapture + report.renamed.length; null when namedByCapture and candidates are both 0.
 */
export function formatNameReport(report: NameResolutionReport, namedByCapture?: number): string | null
```

##### Batch / Job Contract
- Trigger: once per `captureSession`, after `client.stop()`.
- Input / validation: candidate rows `{ id, external_id }` for the account; uids passed unchanged to the port.
- Output / destination: `chats.name` updated per renamed chat; report returned to the caller.
- Idempotency & recovery: a renamed chat is no longer a candidate; a failed or unnamed chat stays a candidate for the next run.

**Implementation Notes**
- Integration: `names.ts` imports `db.ts` and types from `client.ts` and `user-info.ts` only, avoiding an import cycle with `sync.ts`.
- Validation: report counts are checked in tests for every branch (all renamed, partial, all failed, none).
- Risks: the timeout abandons but does not cancel the underlying zca-js request; the sync process exits at the end of the run and the watch daemon tolerates the dangling promise.

### Shared DB (`src/db.ts`)

#### ChatNameStore

| Field | Detail |
|-------|--------|
| Intent | Minimal chat name reads and a name-only write, generic over platform |
| Requirements | 1.1, 1.6, 1.7, 4.2 |

**Contracts**: Service [x]

##### Service Interface
```typescript
export function getChatName(platform: Platform, account: string, externalId: string): string | null

export function listChatsNamedByExternalId(
  platform: Platform,
  account: string,
  type: Chat['type'],
): Array<{ id: number; external_id: string }>

/** Updates only chats.name; id, account, external_id, message_count and messages are untouched. */
export function renameChat(chatId: number, name: string): void
```
- `listChatsNamedByExternalId` selects `WHERE platform = ? AND account = ? AND type = ? AND name = external_id`, ordered by `id` for deterministic batching.
- `renameChat` runs `UPDATE chats SET name = ? WHERE id = ?`; it is the reason 1.6 holds (`upsertChat` would reset `message_count`).
- Query surfaces already read `chats.name`, so a rename is visible on MCP, CLI and web without change (4.2).

### Shared index (`src/index-embeddings.ts`)

#### ChatReembedder

| Field | Detail |
|-------|--------|
| Intent | Rebuild the chat vector of given chats under their current name |
| Requirements | 4.3, 4.4 |

**Responsibilities & Constraints**
- For each chat id, builds the same input as `embedNewChats` (`[name, ...getChatSnippets(id)]` joined with `'. '`), embeds it with `embedOne`, and writes it with `upsertChatVector` (delete then insert), whether or not a vector existed.
- A failure for one chat leaves its previous vector in place, records the id, and continues.
- Called only when `isIndexed('chats')` is true.

**Contracts**: Service [x]

##### Service Interface
```typescript
export interface ReembedResult {
  reembedded: number
  failed: number[]
}

export async function reembedChats(chatIds: readonly number[]): Promise<ReembedResult>
```

### Zalo sync

#### CaptureIntegration (`src/platforms/zalo/sync.ts`)

| Field | Detail |
|-------|--------|
| Intent | Wire the guard and the resolver into the existing capture run |
| Requirements | 2.1, 2.2, 3.4, 4.1, 4.3, 4.4, 5.2 |

**Responsibilities & Constraints**
- Friend seeding: `upsertChat(mapChat({ threadId, name: chooseChatName(account, threadId, friend.name) }, account))`. `getFriends` keeps returning `displayName || zaloName || userId`; the uid fallback is neutralised by the guard (2.1).
- First message of an unseen thread: candidate is `msg.isSelf ? null : msg.senderName` (2.2), passed through `chooseChatName`.
- Before friend seeding: `before = uidNamedChatIds(account)`.
- After `client.stop()`: `namedByCapture` = ids in `before` that are not in a fresh `uidNamedChatIds(account)`. Then `report = await resolveUidChatNames(client, account, names)`, wrapped in a try/catch that logs and continues (3.4). The two sets are disjoint, since a chat named by capture is no longer a candidate.
- `renamedIds` = `namedByCapture` plus the ids in `report.renamed`. When non-empty and `isIndexed('chats')`: `reembedChats(renamedIds)`; each failed id is logged as `[zalo] Search index update failed for chat <id>`; the rename stays (4.3, 4.4).
- Then the existing touched-chat embedding loop runs unchanged.
- Logs `formatNameReport(report, namedByCapture.length)` when non-null, e.g. `[zalo] Chat names: 20 renamed, 6 still named by uid (1 of 2 lookups failed).` (4.1).
- Signature change: `runBackfillImpl(client, account?, windowMs?, names?)` and `runIncrementalImpl(client, since, account?, windowMs?, names?)`; production callers pass nothing.

**Contracts**: Service [x]

**Implementation Notes**
- Integration: `mapChat` and `mapMessage` move to `mapping.ts`; `sync.ts` re-exports them so `history/paging.ts`, `history/importer` code and tests keep importing from `sync.ts`.
- Validation: capture-level tests in `tests/zalo.test.ts` (see Testing Strategy).
- Risks: none beyond NameResolver's.

## Data Models

### Domain Model
- Chat (existing): identified by `(platform, account, external_id)`; for a Zalo DM, `external_id` is the contact uid.
- uid-named chat: a Zalo chat of the account with `type = 'private'` and `name = external_id`. This is a derived state, not stored.
- Invariant: once a Zalo chat holds a real name, live capture never writes the uid or the user's own name over it.

### Logical Data Model
- No new tables, columns or indexes. The detection query filters on the existing `(platform, account, external_id)` unique key prefix plus `type` and `name`; with roughly 117 Zalo chats a table scan of that slice is negligible.
- `vec_chats` row for a renamed chat is replaced (delete then insert) under the same rowid.

### Data Contracts & Integration
- zca-js `getUserInfo` request: list of uids (zca-js appends `_0`); response fields read: `changed_profiles[key].userId`, `.displayName`, `.zaloName`. Everything else is ignored.

## Error Handling

### Error Strategy
Name maintenance is best effort and isolated from capture: nothing in it can fail the sync or block the sync position update in `sync-runner.ts`.

| Failure | Handling | Visible result |
|---------|----------|----------------|
| `getUserInfo` rejects (network, API error, rate limit, bad session) | Batch counted as failed; chats keep uid; next batch runs after the pause | Report shows failed lookups; `[zalo] Name lookup failed for batch k of n (m contacts): <message>` |
| Request hangs | `requestTimeoutMs` race rejects | Same as above, message `timed out` |
| Response lacks a uid or has blank/uid names | Chat unchanged | Counted in "still named by uid" |
| DB error during detection or rename | Caught inside the resolver | Logged; report reflects what was done; sync completes |
| Re-embed of a chat fails | Previous vector kept | `[zalo] Search index update failed for chat <id>`; sync completes |

### Monitoring
- Log lines use the `[zalo]` prefix and contain counts and chat ids only; no names or uids are logged.

## Testing Strategy

All tests use `:memory:` SQLite and simulated Zalo responses; zca-js is never loaded or contacted (6.1).

### Unit Tests (`tests/zalo-uid-names.test.ts`)
- `parseUserInfo`: keys as bare uid and as `uid_0`; `userId` field preferred over key; key used when `userId` is missing or not a requested uid; entries matching neither are dropped; `unchanged_profiles`-only and malformed responses yield `[]` (1.4).
- `pickProfileName` and `isRealName`: display name wins; profile name used when display name is blank or equals the uid; whitespace-only and uid-only profiles give `null` (1.3, 1.4).
- `resolveUidChatNames` detection: only chats of the given account, `type = 'private'`, `name = external_id` are requested, including chats with no messages in the run; groups, other accounts, other platforms and already named chats are not requested (1.1, 1.7).
- `resolveUidChatNames` batching: 45 candidates give batches of 20, 20, 5 in order, never concurrent, `sleep` called twice with `pauseMs`, each uid requested once (3.1, 3.2); zero candidates make no port call and `formatNameReport` returns `null` (1.5).
- `resolveUidChatNames` failures: second of three batches rejects and another times out (fake timers or a never-resolving promise with a short timeout); other batches still rename; affected chats keep the uid; report counts renamed, remaining and failed batches; the function resolves rather than rejects (3.3, 3.4).

### Integration Tests (`tests/zalo.test.ts`, through `runBackfillImpl` / `runIncrementalImpl`)
- A pre-seeded uid-named chat with messages is renamed during an incremental run that captures no message for it; its `id`, `account`, `message_count` and messages are unchanged (1.1, 1.6, 3.5).
- A second run after a failed lookup requests the same uid again and renames it when the fake now answers (3.5).
- Guard: a friend returned with the uid as name does not overwrite a stored real name; an outgoing message (`isSelf: true`, `senderName: 'Me'`) for an unseen thread creates the chat under the uid, not "Me", and the resolver then names it in the same run; an incoming message with a real `senderName` still names a new chat (2.1, 2.2).
- Lookup rejection for every batch: capture still stores all messages and the run resolves (3.4).
- The run logs `renamed` and `remaining` counts when at least one candidate exists, and logs nothing about names when none exist (4.1).
- A pre-seeded, already indexed uid-named chat that capture itself names (once through a friend with a real name, once through an incoming `senderName`) is counted as renamed, is re-embedded, and is not looked up (4.1, 4.3).
- A successful lookup with no matching profile logs the batch line and leaves the chats unchanged (1.4).

### Index Tests
- With `vec_chats` enabled and an existing vector for a uid-named chat, a rename replaces the vector (embedding input contains the new name; `embedOne` mocked) (4.3).
- `embedOne` throwing for one renamed chat: the chat keeps its new name, the failure is logged, the run resolves, other renamed chats are re-embedded (4.4).

### Surface Check
- After a rename, `handleListChats` returns the chat under the new name and `handleFindChatByName` finds it by that name; both handlers are shared by MCP, CLI and web (4.2).

### Live Verification (manual, owner-run)
- The `getUserInfo` response shape cannot be proven by simulated tests. After implementation, the archive owner runs one real sync and checks the report line and any "no matching profiles" line. This is not an automated task and agents do not run it.

### Existing Coverage Kept
- `tests/zalo-history-importer.test.ts` already verifies 2.3 and 2.4; it must pass unchanged.

## Security Considerations
- Contact uids are sent only to Zalo, in the same zca-js session the sync already uses; no other host is contacted and no new credential, file or setting is created (5.1, 5.2).
- Stored names come from Zalo and are written through a parameterised `UPDATE`; they are rendered by existing surfaces, which already treat chat names as untrusted text.
- Logs exclude names and uids.

## Performance & Scalability
- Current archive: 26 candidates, so two requests and one 1.5 s pause per sync until resolved; afterwards only unresolved chats are requested.
- Worst case per run is `ceil(n / 20)` requests, each bounded by the 15 s timeout, plus pauses; this adds to the sync duration but never blocks capture, which has already finished.
- Contacts for whom Zalo never returns a name are re-requested on every sync (accepted by 3.5); at the default watch interval of 5 minutes this is about 24 small requests per hour (two per run) for the current archive in the worst case.

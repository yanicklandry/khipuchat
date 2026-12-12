# Gap Analysis: zalo-uid-chat-names

## Summary
- The feature fits inside the existing Zalo adapter. No schema change and no new dependency: zca-js 2.2.0 (installed) already exposes `getUserInfo`.
- A read-only count of the local archive confirms the problem: 117 Zalo DMs (account `default`), 26 named by their own uid, all 26 with messages. The chat search index is enabled.
- Live capture can today overwrite a real name with the uid or with the logged-in user's own name. This must be fixed for Requirement 2.
- The chat index helper skips chats that already have a vector, so a rename needs an explicit re-embed.
- Main unknown: the live response of `getUserInfo` for contacts who are not friends.

## 1. Current state

| Asset | What it does today |
|---|---|
| `src/platforms/zalo/client.ts` | `ZaloClient` port: `getFriends`, `onMessage`, `start`, `stop`. `RawApi` declares only `listener` and `getAllFriends`. zca-js is imported dynamically. |
| `src/platforms/zalo/sync.ts` | `captureSession` is the single path for backfill and incremental: seed friends, listen for a bounded window, stop, embed touched chats, log a summary. |
| `src/db.ts` `upsertChat` | Always sets `name = excluded.name` on conflict. It also overwrites `message_count` with 0 when the caller passes none. |
| `src/platforms/zalo/history/paging.ts` `chatName` | Keeps an existing real name; replaces a uid placeholder only with a Zalo PC name. |
| `src/index-embeddings.ts` `embedNewChats` | Embeds only chats absent from `vec_chats`; catches and logs failures per chat. |
| `src/vec-db.ts` | `upsertChatVector` (delete then insert), `isIndexed('chats')`, `getChatSnippets`. No single-chat re-embed helper. |
| `src/query-handlers.ts` | Reads `chats.name` directly, so a stored rename is visible on query surfaces. |
| `src/watch.ts`, `src/sync-all.ts`, `src/sync-runner.ts` | All reach Zalo through `createZaloAdapter`, so a change in `captureSession` covers every entry point. |
| `tests/zalo.test.ts` | Mocks `createZaloClient`; builds `ZaloClient` fakes with `makeMockClient`. |

Conventions: platform code stays under `src/platforms/zalo/`; external libraries sit behind a narrow mockable port; failures are logged with a `[zalo]` prefix; tests live flat in `tests/`.

## 2. Requirement to asset map

| Req | Need | Existing asset | Gap |
|---|---|---|---|
| 1.1, 1.5, 1.7 | Query chats where `platform='zalo' AND account=? AND type='private' AND name=external_id` | `getDb()` | Missing: no such query |
| 1.2, 5.1, 5.2 | User info request on the saved session | Session login in `createZaloClient` | Missing: no `getUserInfo` on the port or `RawApi` |
| 1.3, 1.4 | Pick display name, else profile name; reject blank or uid | `getFriends` uses `displayName \|\| zaloName \|\| userId` | Missing: trimming and uid rejection |
| 1.6 | Rename without touching identity or other columns | none | Missing: a targeted `UPDATE chats SET name` (`upsertChat` would also reset `message_count`) |
| 2.1 | Never replace a real name with a uid | none in live sync | Missing: see defects below |
| 2.2 | Never use own name for the contact's chat | `ZaloMessage.isSelf` | Missing: see defects below |
| 2.3, 2.4 | Importer rule | `chatName` in `paging.ts` | Already met. No code change; confirm test coverage |
| 3.1, 3.2 | Sequential batches of at most 20, with pauses | `delay` in `sync.ts` | Missing: batching; pause must be injectable for fast tests |
| 3.3, 3.4 | Per-batch failure isolation | Per-event try/catch pattern | Missing: an error escaping `captureSession` would fail the sync and block the sync position update |
| 3.5 | Retry next run | Detection is state based | Met by design once 1.1 exists |
| 4.1 | Report renamed and remaining counts | Final `console.log` | Missing |
| 4.2 | New name on MCP, CLI, web | `chats.name` | Met once the row is updated |
| 4.3, 4.4 | Re-index renamed chats | `upsertChatVector`, `embedOne`, `getChatSnippets` | Missing: forced re-embed of one chat; failure must be reported |
| 5.2 | No new command or config | `captureSession` | Met by placement |
| 6.1 | Simulated responses | `makeMockClient` | Constraint: a required new port method means updating the fake. No test exercises `wrapApi` against a mocked `zca-js` |

### Defects in live capture that affect Requirement 2
1. Friend seeding: a friend with no `displayName` or `zaloName` is upserted with the uid as name, replacing any stored real name.
2. Non-friend chats: the first message of a thread upserts `msg.senderName ?? msg.threadId`. For an own message (`selfListen: true`), `senderName` is the logged-in user's name, which replaces the contact's name. For a missing `senderName`, the uid replaces it.
3. A chat renamed by this feature is typically a non-friend, so defect 2 would undo the rename on the next message. A chat renamed to the user's own name would also no longer be detected as uid named.

A name guard is needed at chat creation in `captureSession`. It should stay Zalo specific: changing `upsertChat` globally would affect other platforms.

## 3. Implementation options

### Option A: extend `sync.ts` and `client.ts`
Add `getUserInfo` to the port, and put detection, batching, rename, re-index and reporting in `sync.ts`.
- Pros: fewest files; matches the current layout.
- Cons: `sync.ts` mixes capture and name maintenance; batching is tested only through the capture run.

### Option B: new `src/platforms/zalo/names.ts`
A resolver that takes a client (or only its lookup method), an account and a pause setting, and returns counts. Name selection and the guard live there.
- Pros: testable in isolation; keeps `captureSession` readable.
- Cons: one more file; still needs edits to `client.ts` and `sync.ts`; take care to avoid an import cycle with `sync.ts`.

### Option C: hybrid (suggested starting point)
`client.ts` gains the lookup method, which returns a plain uid to name map and hides the zca-js response shape. `names.ts` holds detection, batching and rename. `sync.ts` calls it once and applies the creation guard. A small re-embed helper goes in `index-embeddings.ts`.
- Pros: clear boundaries; response parsing is isolated in one place.
- Cons: slightly more interface design.

### Placement inside a run
After `client.stop()` (listener only; HTTP calls still use the logged-in API) and before the touched-chat embedding loop. This covers chats created during the window and avoids embedding a new chat under its uid.

### Re-index choices
- Overwrite the vector with `upsertChatVector` after a successful `embedOne`. On failure the old vector stays, and nothing retries it until a forced reindex.
- Delete the vector first, then call `embedNewChats`. On failure the chat is missing from the semantic index until a later run embeds it.
- `--force` runs already rebuild all vectors for the platform.

## 4. Effort and risk
- Effort: S (1 to 3 days). Existing patterns, no schema or dependency change.
- Risk: Low to Medium. Code risk is low; the unofficial API's response shape and rate limits cannot be verified without a live account.

## 5. Research needed in design
1. `getUserInfo` response: key format of `changed_profiles` (bare uid or `uid_0`; the request appends `_0`). Matching on `profile.userId` with the suffix stripped is a defensive choice.
2. Whether `unchanged_profiles` can appear for a version 0 request. Its type carries no name fields.
3. Whether non-friends, blocked or deactivated accounts are returned or omitted, and whether one bad uid fails a whole batch.
4. Server batch limit. The requirement caps at 20; a web search found no documented limit.
5. Pause length between batches. 26 chats means two requests.
6. Request timeout: confirm whether zca-js has one. A hung request would stall the sync despite per-batch error handling.
7. Official Accounts: `chats` has no OA flag. The importer filters them out, but live capture only filters on thread type. Check whether an OA can arrive as a user thread and whether the profile response (`oaInfo`, `type`) identifies it.

## 6. Observations outside scope
- Chats already misnamed with the user's own name by defect 2 are not uid named, so this feature will not correct them.
- Stored `sender_name` values equal to a uid (imported history) stay unchanged.
- A later history import that renames a uid chat leaves its chat vector stale.

---

# Design Discovery and Synthesis (design phase)

## Summary
- **Feature**: `zalo-uid-chat-names`
- **Discovery Scope**: Extension (light discovery: integration points in the Zalo adapter, zca-js source read locally, no web research needed)
- **Key Findings**:
  - zca-js 2.2.0 `getUserInfo(userId | userId[])` posts one request for the whole list, appends `_0` to each uid, and returns `{ changed_profiles, unchanged_profiles, phonebook_version }`. `changed_profiles` values are full `User` objects with `userId`, `displayName`, `zaloName`.
  - zca-js `request()` has no timeout or abort signal, so the design adds a per-batch timeout in the resolver.
  - `sync.ts` (196 lines) and `client.ts` (189 lines) sit at the 200-line limit, so the design extracts `mapChat`/`mapMessage` into `mapping.ts` and response parsing into `user-info.ts`.

## Research Log

### zca-js getUserInfo contract
- **Context**: Gap analysis items 1, 2, 4 and 6.
- **Sources Consulted**: `node_modules/zca-js/dist/apis/getUserInfo.{js,d.ts}`, `node_modules/zca-js/dist/models/User.d.ts`, `node_modules/zca-js/dist/utils.js` (`request`).
- **Findings**:
  - Endpoint `profile/api/social/friend/getprofiles/v2`; request carries `friend_pversion_map` with `uid_0` entries and the current phonebook version.
  - The key format of `changed_profiles` cannot be confirmed offline; `User.userId` is present in the typed model.
  - `unchanged_profiles` is typed `Partial<UnchangedProfileInfo>` and carries no name fields; with a version-0 request it is expected to be empty, but it is ignored either way.
  - No server batch limit is documented; the requirement's cap of 20 stands.
  - `request` awaits `ctx.options.polyfill(url, options)` with no timeout.
- **Implications**: Parsing keys on `profile.userId`, falling back to the key, stripping any `_<n>` suffix, and filtering to the requested set. Timeout policy lives in `names.ts`.

### Behaviour for non-friends, blocked or deactivated accounts
- **Context**: Gap analysis item 3.
- **Findings**: Not verifiable without a live account. The design treats a missing uid in the response as "no name" and a rejected request as a failed batch, which covers both possibilities (one bad uid omitted, or the whole batch rejected).
- **Implications**: No per-uid fallback request inside a run (3.2 forbids repeats); a batch that fails because of one uid is retried on the next sync.

### Official Accounts
- **Context**: Gap analysis item 7.
- **Findings**: The `User` model carries `oaInfo` and `type`, but the meaning of their values is undocumented, and `chats` has no OA flag. The importer already filters OAs out.
- **Implications**: Detection relies on `type = 'private'`; profile OA fields are not parsed. Recorded as a revalidation trigger if an OA flag is ever added.

### Re-index path
- **Context**: Gap analysis section 3, re-index choices.
- **Findings**: `upsertChatVector` deletes then inserts; `embedNewChats` skips indexed chats; `sync-runner.ts` rebuilds embeddings only on `--force`.
- **Implications**: New `reembedChats` overwrites after a successful embed, so a failure keeps the old vector instead of leaving a gap.

## Architecture Pattern Evaluation

| Option | Description | Strengths | Risks / Limitations | Notes |
|--------|-------------|-----------|---------------------|-------|
| A: extend sync.ts and client.ts | All logic in existing files | Fewest files | Breaks the 200-line limit; batching only testable through a capture run | Rejected |
| B: names.ts with full ownership | Resolver and guard in a new module | Testable alone | Still needs port and sync edits | Close to selected |
| C: hybrid (selected) | Port method + `user-info.ts` parser + `names.ts` rules and resolver + thin wiring in `sync.ts` | Response shape isolated; rules in one place; no import cycle | Two new small files plus a mapping extraction | Matches existing ports-and-adapters style |

## Design Decisions

### Decision: Port returns profiles, not chosen names
- **Context**: 1.3 and 1.4 define a naming rule; the response shape is unverified.
- **Alternatives Considered**:
  1. Port returns a `uid => name` map (rule inside the client).
  2. Port returns `ZaloUserProfile[]`; rule in `names.ts`.
- **Selected Approach**: 2.
- **Rationale**: Keeps the naming rule in one module shared with the capture guard, and keeps the client a thin transport.
- **Trade-offs**: One extra type.
- **Follow-up**: Confirm the live key format on first real run (log counts only).

### Decision: Name guard in names.ts, not in upsertChat
- **Context**: 2.1 and 2.2; `upsertChat` is shared by all platforms.
- **Selected Approach**: `chooseChatName(account, uid, candidate)` reads the stored name via a new `getChatName` and is applied before both Zalo chat writes; own messages pass `null`.
- **Rationale**: No behaviour change for other platforms; one rule for capture and resolution.
- **Trade-offs**: One extra read per seeded friend (about 100 synchronous SQLite reads).

### Decision: Batch pacing defaults
- **Context**: 3.1 leaves pause length and timeout to design.
- **Selected Approach**: batch size 20 (clamped 1..20), pause 1500 ms, timeout 15000 ms, all overridable only through the internal options argument (no user setting, per 5.2).
- **Rationale**: Two requests for the current 26 chats; conservative pacing well below normal client traffic.

### Decision: Line-limit extractions
- **Selected Approach**: `mapChat`/`mapMessage` move to `mapping.ts` and are re-exported from `sync.ts`; zca-js response parsing goes to `user-info.ts`; `loginWithQr` moves to `login.ts` only if `client.ts` still exceeds 200 lines.
- **Rationale**: Project rule; re-export keeps importer and test imports unchanged.
- **Trade-offs**: Small diff noise outside the feature's core.

## Synthesis Outcomes
- **Generalization**: The capture guard and the resolver are two uses of one rule ("what is a real name for this uid"), so both live in `names.ts`. The DB helpers are generic over platform (`listChatsNamedByExternalId(platform, account, type)`), while their only caller is Zalo.
- **Build vs. adopt**: Adopt zca-js `getUserInfo` (already installed); build only the parser, batching and timeout, which are a few lines and need no library. No new dependency.
- **Simplification**: No configuration, no retry loop, no per-uid fallback request, no OA detection, no new table or column, no change to `upsertChat` or query surfaces.

## Risks & Mitigations
- Live response key format differs from the assumption: parser accepts both bare and suffixed keys and prefers `profile.userId`.
- Zalo rate-limits or locks the account: at most two requests per run for the current archive, paced and timed out; failures never retried within a run.
- A hung request stalls the sync: 15 s timeout per batch.
- Chats renamed earlier to the user's own name are not corrected: out of scope, noted for a follow-up.

## Skills and guidance consulted
- `kiro-spec-design` rules: design-principles, design-discovery-light, design-synthesis, design-review-gate; templates `specs/design.md` and `specs/research.md`.
- Steering: `product.md` (via phase context), `tech.md`, `structure.md` (200-line rule, `db.ts` as the only adapter entry point, flat `tests/` naming).

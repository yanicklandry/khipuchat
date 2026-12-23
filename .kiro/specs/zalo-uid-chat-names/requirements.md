# Requirements Document

## Introduction
Some Zalo direct-message chats in the user's archive are named by the contact's bare numeric uid, because Zalo PC had no profile for those contacts when their history was imported. Zalo sync will look up those names from Zalo and update the chats, so that the user can recognise and find these conversations by name.

## Project Description (Input)
Resolve Zalo chats still named by uid.

**Who has the problem**: the khipuchat user whose archive holds Zalo history.

**Current situation**: 26 Zalo DMs are named by their bare numeric uid instead of the contact's name, because Zalo PC never loaded those contacts' profiles when `khipu import zalo-history` ran (zalo-full-history, PR #8). The history importer replaces a uid placeholder only when Zalo PC has a real name. zalo-sync (zca-js, `src/platforms/zalo/`) owns chat names but does not look up missing ones.

**What should change**: zalo-sync resolves names for uid-named chats through zca-js user info and updates them, so that no Zalo chat in the archive is named by a bare uid when Zalo can return a name.

### Scope
- zalo-sync: detect uid-named chats, fetch user info in small batches, update the chat name.
- The importer keeps its rule: replace a uid placeholder only with a real name, never overwrite a real name with a uid.
- Tests with mocked zca-js responses.

### Constraints
- Zalo is LOCAL_ONLY (macOS, QR session); no cloud path.
- Respect Zalo rate limits; a failed lookup leaves the uid name in place and is retried on the next sync.

## Boundary Context
- **In scope**: finding Zalo direct-message chats named by their own uid; looking up and storing their names during Zalo sync; keeping stored names from being replaced by a placeholder; making renamed chats findable by the new name.
- **Out of scope**: groups and Official Account channels; sender names already stored on individual messages; refreshing or correcting chats that already have a name other than their uid (since 2026-12-23 every sync also applies the user's Zalo nicknames to them, see zalo-sync); chat names on other platforms; a separate command or on-demand tool for name lookup; any change to how history is imported.
- **Adjacent expectations**: Zalo sync owns Zalo chat names. The history importer (zalo-full-history) keeps its existing rule. Name lookup depends on Zalo returning a name for the contact: a chat for which Zalo returns none stays named by its uid. All query surfaces show the stored chat name, with no surface-specific change.

## Requirements

### Requirement 1: Detecting and resolving uid-named chats
**Objective:** As an archive owner, I want Zalo sync to give uid-named chats their contact's name, so that I can recognise who each conversation is with.

#### Acceptance Criteria
1. When a Zalo sync runs, whether full or incremental, the Zalo sync shall identify every Zalo direct-message chat of the synced account whose stored name is exactly its own uid, including chats that received no new messages in that run.
2. When uid-named chats are identified, the Zalo sync shall request user info for them from Zalo using the session of the account that owns them.
3. When Zalo returns a name for a uid-named chat, the Zalo sync shall store that name as the chat name, preferring the display name and otherwise using the Zalo profile name.
4. If Zalo returns no name for a chat, or returns only a blank value or the uid itself, then the Zalo sync shall leave the chat name unchanged.
5. While no chat of the synced account is named by its uid, the Zalo sync shall make no user info request.
6. When a chat is renamed, the Zalo sync shall keep the chat's identity, messages and account unchanged.
7. The Zalo sync shall rename only chats of the account being synced.

### Requirement 2: Preserving real names
**Objective:** As an archive owner, I want a real chat name to stay in place, so that a later sync or import does not undo the resolution.

#### Acceptance Criteria
1. If a Zalo sync has only the uid as the name for a chat that already has a real name, then the Zalo sync shall keep the real name.
2. If a Zalo sync processes a message authored by the logged-in user, then the Zalo sync shall not use the logged-in user's name as the name of the other contact's chat.
3. When a history import processes a uid-named chat and Zalo PC has a real name for it, the Zalo History Importer shall replace the uid with that name.
4. If a history import has no real name for a chat that already has one, then the Zalo History Importer shall keep the existing name.

### Requirement 3: Rate limits and failure handling
**Objective:** As an archive owner, I want name lookup to be gentle and fault tolerant, so that it neither endangers my Zalo account nor breaks my sync.

#### Acceptance Criteria
1. The Zalo sync shall request user info in sequential batches of at most 20 contacts, with a pause between consecutive batches.
2. The Zalo sync shall request each uid-named chat's user info at most once per sync run.
3. If a user info request fails, then the Zalo sync shall leave the affected chats named by their uid, report the failure, and continue with the remaining batches.
4. If name lookup fails partly or entirely, then the Zalo sync shall still keep the captured messages and complete the sync successfully.
5. When a later Zalo sync runs, the Zalo sync shall look up again every chat that is still named by its uid.

### Requirement 4: Reporting and search
**Objective:** As an archive owner, I want to know what was resolved and to find those chats by name, so that the new names are useful.

#### Acceptance Criteria
1. When a sync run had at least one uid-named chat, the Zalo sync shall report how many chats were renamed and how many remain named by uid.
2. When a chat is renamed, the KhipuChat archive shall return it under the new name on the MCP, CLI and web surfaces.
3. Where the chat search index is enabled, when a chat is renamed, the Zalo sync shall update that chat's index entry to reflect the new name.
4. If updating a search index entry fails, then the Zalo sync shall keep the new chat name, report the failure and complete the sync successfully.

### Requirement 5: Local-only operation
**Objective:** As an archive owner, I want name lookup to stay within my existing Zalo session, so that my data does not go anywhere new.

#### Acceptance Criteria
1. The Zalo sync shall send contact uids only to Zalo, through the user's own saved session, and to no other service.
2. The Zalo sync shall perform name lookup as part of the existing Zalo sync, requiring no additional command, login or configuration.

### Requirement 6: Verification without a live account
**Objective:** As a maintainer, I want the behaviour verified against simulated Zalo responses, so that tests never log into or contact a real account.

#### Acceptance Criteria
1. The automated tests shall verify name resolution, name preservation, batching and failure handling with simulated Zalo responses and no connection to Zalo.

# Requirements Document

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

## Requirements
<!-- Will be generated in /kiro-spec-requirements phase -->

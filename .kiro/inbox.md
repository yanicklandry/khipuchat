# Inbox

  Add new ideas and bugs as bare bullets (`- my idea`); tukuy turns each into a spec on the next run. A bullet with a checkbox (`- [ ]` or `- [x]`) already has a spec and is skipped.

## Bugs

- [ ] setup-sync-stale-path: background sync agent runs the deleted `src/sync.ts` and crash-loops (275 MB log, archive about 3 weeks stale)
- [ ] sync-status-env-accounts: `khipu sync-status` misses env-configured accounts (Telegram, Slack) and shows iMessage as "never"
- [ ] zalo-uid-chat-names: 26 Zalo chats still named by bare uid
- [ ] zalo-history-probe-window: zalo-history import gives up too early on the first launch after a Zalo PC update

## Features

- [ ] khipu-doctor: `khipu doctor` health check for the sync daemon, staleness, log size, Node ABI and credentials
- [ ] remote-mcp-followups: GitHub issue #11 (allowlist trailing comma, duplicated helpers)

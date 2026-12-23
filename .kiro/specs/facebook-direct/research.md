# Research & Design Decisions

## Summary
- **Feature**: `facebook-direct`
- **Updated**: 2026-12-17 (supersedes the 2026-11-11 "not recommended" evaluation; the owner decided to build and accept the ToS and ban risk)
- **Key findings**:
  - Messenger personal chats are end-to-end encrypted by default (rollout started December 2023, spread through 2024). A client that only speaks the unencrypted "lightspeed" protocol misses most 1:1 messages.
  - mautrix-meta (Go, AGPL-3.0) is maintained and current (last commit 2026-12-16; v26.08 dropped Instagram and focuses on Messenger). Its `pkg/messagix` package does cookie login, the lightspeed socket and E2EE device registration; E2EE messages flow through `go.mau.fi/whatsmeow`. It needs no Matrix homeserver. A standalone probe program importing `messagix`, `whatsmeow/store/sqlstore` and `mattn/go-sqlite3` built on this Mac (Go 1.27.5) in seconds once mautrix-meta's `replace github.com/imroc/req/v3 => github.com/beeper/req/v3` directive was copied (replace directives are not inherited).
  - No TypeScript or Node library handles Messenger E2EE on its own; the ones that claim it wrap the same Go code.
  - The official DYI export has full non-encrypted history as JSON; encrypted chats need the separate secure-storage export (desktop only), whose JSON field names are not publicly documented.

## Research Log

### Option a: Go sidecar on mautrix-meta's protocol code (chosen for live sync)
- **Sources**: `github.com/mautrix/meta` at commit `b137452d84a9` (2026-12-16): `pkg/messagix/client.go` (`NewClient`, `LoadMessagesPage`, `Connect`, `SetEventHandler`), `pkg/messagix/e2ee-register.go` (`SetDevice`, `RegisterE2EE` over the ICDC endpoint), `pkg/messagix/e2ee-client.go` (`PrepareE2EEClient` returns a `whatsmeow.Client` configured for Messenger), `pkg/messagix/cookies/cookies.go` (`FBRequiredCookies = xs, c_user, datr`), `pkg/connector/client.go` (`connectE2EE`: device created once with `DeviceStore.NewDevice()`, registered, saved, then reused by JID), `pkg/connector/handlemeta.go` and `handlewhatsapp.go` (event types: `*table.LSTable`, `ConnectedEvent`, `PermanentErrorEvent`, `*events.FBMessage`), `pkg/msgconv/from-whatsapp.go` (text and image accessors, `DownloadFB` for encrypted media), releases page (v26.02, v26.08 notes).
- **Findings**:
  - Login is cookie based: `c_user`, `xs`, `datr` from a signed-in browser session (messenger.com when this was written; Meta closed it to web chat in April 2026, so fbbridge uses facebook.com, which needs the same cookies). `LoadMessagesPage` validates them and returns the current user and an initial table of threads, contacts and recent messages.
  - E2EE: the client registers as a new Messenger web device (ICDC). The device's Signal-protocol keys live in a whatsmeow SQL store; registering once and reusing the device is what the official bridge does, and is what a browser does once per profile.
  - Session problems surface as typed errors: `ErrCheckpointRequired`, `ErrChallengeRequired`, `ErrConsentRequired`, `ErrAccountSuspended`, `ErrTokenInvalidated`. The bridge maps them to a stopped state that needs the owner.
  - The reconnect loop is built in: 1 s doubling, capped at 5 minutes (`MaxConnectBackoff`).
  - mautrix-meta also supports encrypted history restore from Messenger's secure storage with the owner's PIN (`pkg/messagix/securehistory`). Not used: the export covers history, and PIN handling widens the attack surface.
- **License**: AGPL-3.0. The sidecar is a separate program under AGPL-3.0 with its source in this public repo. khipuchat never links it; it reads files the sidecar writes (same rule as signal-cli, GPLv3).
- **Implications**: chosen. Fragility is shared with Beeper's own Messenger bridge (same code), and updates come from upstream by bumping one pinned version.

### Option b: maintained TypeScript or Node library
- **Findings**: the `fca-unofficial` family (archived May 2026) speaks only the unencrypted protocol. `meta-messenger.js` calls the mautrix-meta Go library through FFI, and the Python `fbchat-v2` runs a Go subprocess for 1:1 E2EE. Both carry the same upstream code plus a prebuilt native binary.
- **Implications**: rejected. A prebuilt binary from a third party is less auditable than building the same upstream code from source, and FFI would link AGPL code into the khipuchat process.

### Option c: Puppeteer on messenger.com
- **Findings**: the browser decrypts E2EE, so the data is reachable in principle. But messenger.com is a heavily obfuscated React app whose DOM and IndexedDB layout change without notice; E2EE message stores in the web client are encrypted at rest with keys held in memory; headless Chrome is the automation Meta detects most easily; and it would hold a full browser in memory for every poll.
- **Implications**: rejected as the most fragile option.

### Option d: official exports (chosen for history)
- **Findings**: Accounts Center > Your information and permissions (https://accountscenter.facebook.com/info_and_permissions) > Download your information gives a JSON export. Messages are under `your_facebook_activity/messages/` (older exports: `messages/`) in `inbox`, `archived_threads`, `filtered_threads`, `message_requests` and `e2ee_cutover`, one folder per thread with `message_1.json`, `message_2.json`, ... and `photos/`. Text is double-encoded (UTF-8 bytes written as `\u00XX` code points) and needs a latin1 => utf8 repair. Encrypted chats are not in that export; Messenger > Privacy & safety > End-to-end encrypted chats > Message storage > Download secure storage data gives them as JSON, from a computer only. Its field names are not publicly documented; community reports describe camelCase keys (`threadName`, `senderName`, `text`, `timestamp`, `media`).
- **Implications**: chosen. Zero network and zero ban risk. The secure-storage parser is tolerant (accepts snake_case and camelCase, skips and counts what it does not recognise); confirming it against a real export is an owner step.

## Architecture Pattern Evaluation

| Option | Gets E2EE | Fragility | Ban risk | Decision |
|---|---|---|---|---|
| a. Go sidecar on messagix + whatsmeow | Yes (live, from login on) | Medium: same code Beeper runs, pinned | Medium: one web session, read-only | Chosen (live) |
| b. Node library | Only via the same Go code | Medium to high | Same as a | Rejected |
| c. Puppeteer on messenger.com | In principle | High | Highest | Rejected |
| d. DYI + secure-storage export | Yes (secure-storage export) | Low (format changes rarely) | None | Chosen (history) |
| Stay on Beeper | Yes | n/a | n/a | Rejected by the owner, 2026-12-17 |

## Design Decisions

### Decision: spool file instead of a socket or a per-poll process
- **Context**: the watch daemon polls every few minutes; signal-cli uses a JSON-RPC socket and a bounded drain.
- **Selected**: `fbbridge run` stays connected under launchd and appends NDJSON to a spool file; the adapter reads from a saved byte offset.
- **Rationale**: starting a Messenger session per poll would look like repeated logins (higher ban risk). A file survives restarts of either side, makes reads retry-safe (offset saved only after DB writes), and keeps the AGPL boundary at the file system.
- **Trade-off**: the spool grows (text only, small); no rotation in v1.

### Decision: cookies from a browser, not a password
- **Rationale**: entering a Facebook password into a tool triggers more checkpoints than reusing an existing browser session, and khipuchat never handles the password. Owner copies three cookies once.

### Decision: thread id as chat external id
- **Rationale**: for 1:1 chats the lightspeed thread key and the E2EE chat JID user are both the other person's id, so live messages from both protocols land in one chat. The export's `thread_path` ends with the same id, so imported history meets live data when the ids agree.

### Decision: ban-risk constraints in requirements
- Read-only (no send, typing, read receipts, presence), one long-lived connection, upstream backoff, hard stop with exit code 3 on a permanent session error, no bulk history paging, first login by the owner.

## Sources
- mautrix-meta source and releases: https://github.com/mautrix/meta
- Meta, default E2EE on Messenger (Dec 2023): https://about.fb.com/news/2023/12/default-end-to-end-encryption-on-messenger/
- Meta, E2EE on Messenger explained (Mar 2024): https://about.fb.com/news/2024/03/end-to-end-encryption-on-messenger-explained/
- Messenger help, end-to-end encryption: https://www.messenger.com/help/1084673321594605/
- Missing newer Messenger messages in the export (secure storage export steps): https://deciphertools.com/support/knowledge-base/missing-newer-facebook-messages/
- fbchat-v2 (Go subprocess for E2EE): https://pypi.org/project/fbchat-v2/

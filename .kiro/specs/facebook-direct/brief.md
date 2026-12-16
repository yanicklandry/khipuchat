# Brief: facebook-direct

## Problem
Facebook Messenger is the last khipuchat platform that still needs Beeper Desktop (`@beeper/desktop-api`, `BEEPER_ACCESS_TOKEN`). The project's goal is to replace Beeper fully. Signal already has a Beeper-free backend (`signal-direct`); Facebook does not.

## Owner decision (2026-12-17)
The first discovery (2026-11-11) concluded "NOT RECOMMENDED" because of Facebook's Terms of Service and the risk of an account ban. On 2026-12-17 the owner rejected that conclusion: **build a Beeper-free Facebook Messenger path, accepting the ToS and account-ban risk.** Staying on Beeper is not an option for this spec. The risk is handled as a requirement-level constraint (read-only, one long-lived human-like connection, no sending, stop on a checkpoint), not as a reason to stop.

## Current State
`src/platforms/facebook/` implements `PlatformAdapter` over Beeper's local API. `'facebook'` is in the `Platform` union. The schema, media pipeline (`storeMedia`, `extractText`) and ingestion helpers (`upsertChat`, `insertMessage`) are platform-agnostic. Signal shows the pattern for a second backend: `SIGNAL_BACKEND=beeper|cli`, a backend selector module with no imports, an external process driven over IPC, and a link command.

## Findings (December 2026, details in research.md)
- Personal Messenger chats have been end-to-end encrypted by default since the December 2023 to 2024 rollout. A client that only speaks the old GraphQL/MQTT ("lightspeed") protocol, such as the archived `fca-unofficial` family, does not see most 1:1 messages.
- **mautrix-meta** (Go, AGPL-3.0, last commit 2026-12-16) is the best-maintained reverse-engineered Messenger client. Its `pkg/messagix` package handles cookie login, the lightspeed socket (unencrypted threads, group chats, thread names, contacts) and E2EE device registration (`RegisterE2EE`, ICDC). E2EE messages then flow through `go.mau.fi/whatsmeow` (`PrepareE2EEClient`), because Messenger E2EE is built on the WhatsApp Signal-protocol stack. `messagix` imports the mautrix Go library only for shared error types and needs no Matrix homeserver, so a small standalone Go program can use it with no Beeper. A probe build of such a program on 2026-12-17 (Go 1.27.5) succeeded.
- No maintained TypeScript or Node library handles Messenger E2EE in 2026. The ones that do (`meta-messenger.js`, the Python `fbchat-v2`) call the same mautrix-meta Go code through FFI or a subprocess.
- Puppeteer on messenger.com would work in principle (the browser decrypts), but reading the DOM or IndexedDB of a heavily obfuscated, frequently changing web app is the most fragile option, and a headless browser is the easiest automation for Meta to detect.
- Facebook's official "Download Your Information" export (JSON) gives full history of non-encrypted chats with zero ban risk. End-to-end encrypted chats are **not** in that export: they need the separate "Download secure storage data" export (Messenger > Privacy & safety > End-to-end encrypted chats > Message storage), desktop only, also JSON.

## Chosen approach
1. **History: export importer** (`khipu import facebook-export <folder-or-zip>`). Reads the DYI JSON export (`messages/inbox`, `e2ee_cutover`, `archived_threads`, `filtered_threads`, `message_requests`) and the secure-storage E2EE export, fixes Facebook's double-encoded UTF-8, stores text and photos. Zero network, zero ban risk.
2. **Live: `fbbridge` Go sidecar** (`tools/fbbridge/`, AGPL-3.0) built on `messagix` + `whatsmeow`. `fbbridge login` takes browser cookies from a file and registers one E2EE device once. `fbbridge run` keeps one long-lived, read-only connection (like an open Messenger tab) and appends threads and messages, E2EE included, as NDJSON to a spool file, with images saved to disk. khipuchat never links the AGPL code: it reads the spool file, like signal-cli stays a separate GPLv3 process.
3. **Backend selector** `FACEBOOK_BACKEND=beeper|direct` (default `beeper`, unchanged). The `direct` backend's adapter reads new spool lines on each daemon poll and writes them through the existing ingestion helpers under `platform: 'facebook'`, multi-account aware.

## Ban-risk constraints (requirement level)
Read-only (no send, no typing, no read receipts sent on purpose, no presence), one persistent connection per account rather than a login per poll, exponential backoff with a ceiling, a hard stop on a permanent error or checkpoint with a clear message for `khipu doctor`, no bulk thread-history paging, and the first live login done by the owner by hand.

## Scope
- **In**: export importer (DYI + secure storage), `fbbridge` sidecar source plus build script (no binary), spool reader adapter, `FACEBOOK_BACKEND` selector, CLI entry points (`khipu import facebook-export`, `khipu facebook login|status`), daemon wiring, `khipu doctor` checks, `.env.example`, README steps, tests with synthetic fixtures.
- **Out**: sending messages, reactions and edits as separate rows, E2EE history restore through the secure-storage PIN API (mautrix-meta supports it; the export covers history), voice and video media, Instagram.

## Status
Owner decision recorded 2026-12-17. Requirements, design and tasks generated in fast-track mode (pre-approved by the owner for this run). First live login is an owner gate.

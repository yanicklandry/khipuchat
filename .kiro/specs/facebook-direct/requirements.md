# Requirements Document

## Introduction

facebook-direct removes khipuchat's last dependency on Beeper Desktop: Facebook Messenger. It adds two Beeper-free ways to archive Messenger into the same chats and messages archive every other platform uses:

1. a one-shot **export importer** for Facebook's official "Download Your Information" export and Messenger's separate end-to-end encrypted ("secure storage") export, which together give the full history with no account risk; and
2. a **direct live backend**: a local read-only companion program signs in to the owner's Messenger web session once, receives new messages (end-to-end encrypted chats included) and hands them to khipuchat, which archives them on each sync.

The owner decided on 2026-12-17 to build this and accept Facebook's Terms of Service and account-ban risk. That risk is managed as a requirement (Requirement 7), not a reason to stop. The existing Beeper backend stays and remains the default.

## Boundary Context

- **In scope**: selecting the Facebook backend; importing the Download Your Information export and the secure-storage export (text and photos); signing the companion in with browser cookies and registering it as one encrypted-chat device; archiving live text and image messages from both normal and end-to-end encrypted chats; incremental, duplicate-free sync per account; health reporting in `khipu doctor`; operator documentation; tests that use synthetic data only.
- **Out of scope**: sending messages, reactions or read receipts; reactions and edits as separate rows; video, audio and file content (recorded as "other"); restoring encrypted history through Messenger's PIN-protected secure storage API (the export covers history); Instagram; installing Go or launch agents automatically; any automated test against a real Facebook account.
- **Adjacent expectations**: the shared archive helpers, media storage and OCR pipeline, the account registry, the sync runner and the watch daemon are used unchanged. The companion program is an external process the owner builds and runs; khipuchat reads what it writes and never links its code.

## Requirements

### Requirement 1: Backend selection

**Objective:** As the owner, I want to choose between the Beeper backend and the direct backend for Facebook, so that I can stop running Beeper without breaking the current setup.

#### Acceptance Criteria
1. The Facebook Sync Service shall support two backends: the existing Beeper backend and the direct backend.
2. Where no backend is selected, the Facebook Sync Service shall use the Beeper backend exactly as it does today.
3. When the direct backend is selected, the Facebook Sync Service shall not require a Beeper access token.
4. The Facebook Sync Service shall store chats and messages from either backend under the same `facebook` platform, so query surfaces cannot tell the backends apart.
5. When the direct backend is selected, the sync daemon shall treat Facebook as configured without any Beeper credential.

### Requirement 2: Export import

**Objective:** As the owner, I want to import Facebook's official exports, so that my full Messenger history is archived without any risk to my account.

#### Acceptance Criteria
1. When the owner runs the export import with a folder or zip file, the Export Importer shall find every Messenger conversation file in the Download Your Information layout (inbox, archived, filtered, message request and encrypted-cutover folders) and in the secure-storage export.
2. The Export Importer shall store each conversation as a chat (private for two participants, group otherwise) and each message with its sender, text, time and whether the owner sent it.
3. The Export Importer shall repair Facebook's double-encoded text so that accented letters and emoji are stored correctly.
4. When a message references a photo that exists in the export, the Export Importer shall store every photo of the message through the shared media pipeline, one image row per photo, and store a photo again when its stored file is missing.
5. When the same export is imported twice, the Export Importer shall not create duplicate chats or messages.
6. If a file in the export cannot be read or does not look like a conversation, then the Export Importer shall skip it, count it, and continue.
7. When the import finishes, the Export Importer shall print counts of conversations, messages, photos and skipped files, and shall not print message text, names or ids.
8. The Export Importer shall make no request to any Facebook or Meta server. (The shared OCR engine may fetch its language file once, as it does for every platform.)
9. Where the owner names an account, the Export Importer shall store the conversations under that account; otherwise under `default`.

### Requirement 3: Direct backend sign-in

**Objective:** As the owner, I want one guided sign-in step, so that the direct backend can read my Messenger chats, including encrypted ones.

#### Acceptance Criteria
1. When the owner runs the sign-in command with a cookie file copied from a signed-in messenger.com browser session, the Messenger Bridge shall check the session, store it in a private state folder, and register itself once as an encrypted-chat device.
2. If a required cookie is missing, then the Messenger Bridge shall name the missing cookie and stop without contacting Facebook.
3. If Facebook rejects the session or asks for a checkpoint, challenge or consent, then the Messenger Bridge shall stop, record that state, and tell the owner to sign in again in a browser.
4. The Messenger Bridge shall store its session and device keys with owner-only file permissions, outside the repository.
5. When the bridge program is not built, the sign-in command shall say how to build it instead of failing with a stack trace.

### Requirement 4: Live message capture

**Objective:** As the owner, I want new Messenger messages archived automatically, so that the archive stays current without Beeper.

#### Acceptance Criteria
1. While the Messenger Bridge is running, it shall record new text and image messages from normal and end-to-end encrypted chats, together with chat names and contact names it learns.
2. When a sync of the direct backend runs, the Facebook Sync Service shall archive every message recorded since the previous sync for that account and then remember how far it read.
3. If a sync fails part way, then the Facebook Sync Service shall not advance its read position, so the next sync retries the same messages without creating duplicates.
4. The Facebook Sync Service shall never replace a stored chat name with a bare id.
5. When a recorded image file exists, the Facebook Sync Service shall store it through the shared media pipeline with OCR; if it is missing, the message shall be archived without the image.
6. If a recorded line is incomplete, unreadable or of an unknown format version, then the Facebook Sync Service shall skip it without stopping the sync.
7. While the bridge has recorded nothing new, a sync shall finish without writing to the archive.

### Requirement 5: Multiple accounts

**Objective:** As the owner, I want each Facebook account kept separate, so that two accounts never mix.

#### Acceptance Criteria
1. Where several Facebook accounts are configured, the Facebook Sync Service shall keep a separate state folder and read position per account.
2. The Facebook Sync Service shall store each account's chats and messages under that account's name.

### Requirement 6: Health checks

**Objective:** As the owner, I want `khipu doctor` to tell me when the direct backend needs me, so that a stopped bridge does not go unnoticed.

#### Acceptance Criteria
1. Where the direct backend is selected, `khipu doctor` shall report, per account, whether the bridge program is built, whether the account is signed in, and the bridge's last recorded state.
2. If the bridge recorded a logged-out or checkpoint state, then `khipu doctor` shall report an error with the command that fixes it.
3. If the bridge has not updated its state for longer than a set time while it should be running, then `khipu doctor` shall report a warning.
4. `khipu doctor` shall not print cookies, message text, names or ids.

### Requirement 7: Account-risk constraints

**Objective:** As the owner, I want the direct backend to behave like one quiet open Messenger tab, so that the risk of an account restriction stays as low as possible.

#### Acceptance Criteria
1. The Messenger Bridge shall only read: it shall not send messages, reactions, typing indicators, read receipts or presence.
2. The Messenger Bridge shall keep one long-lived connection per account rather than signing in again on every sync.
3. If the connection drops, then the Messenger Bridge shall reconnect with growing delays capped at a few minutes.
4. If Facebook ends the session or asks for a checkpoint, then the Messenger Bridge shall stop and stay stopped until the owner signs in again, and shall exit with a distinct status so a supervisor does not restart it.
5. The Messenger Bridge shall not page through old history in bulk; history comes from the export importer.
6. The Facebook Sync Service shall never contact Facebook itself in the direct backend; only the Messenger Bridge does.

### Requirement 8: Operator documentation and configuration

**Objective:** As the owner, I want exact steps, so that I can switch to the direct backend myself.

#### Acceptance Criteria
1. The project documentation shall give copy-paste steps for building the bridge, exporting cookies, signing in, running the bridge in the background, switching the backend, and importing both exports.
2. The example environment file shall list every new setting with its default.
3. The project documentation shall state the account-ban risk and the read-only constraints.

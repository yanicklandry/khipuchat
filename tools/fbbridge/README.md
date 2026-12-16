# fbbridge

A small read-only Facebook Messenger bridge for khipuchat's direct Facebook backend (`FACEBOOK_BACKEND=direct`). It is built on [mautrix-meta](https://github.com/mautrix/meta)'s `messagix` package and [whatsmeow](https://github.com/tulir/whatsmeow), the same protocol code Beeper's Messenger bridge runs, so it sees end-to-end encrypted chats too. It needs no Matrix homeserver and no Beeper.

License: **AGPL-3.0** (see `LICENSE`), because it uses mautrix-meta. khipuchat itself does not link this code: it reads the files `fbbridge` writes.

## What it does

- `fbbridge login --state-dir DIR --cookies FILE`: checks a messenger.com browser session (cookies `c_user`, `xs`, `datr`), stores it in `DIR/cookies.json` (mode 0600), and registers one end-to-end encrypted-chat device once (keys in `DIR/e2ee-device.db`).
- `fbbridge run --state-dir DIR [--max-seconds N]`: keeps one connection open, like an open Messenger tab, and appends threads, contacts and messages (text, images) to `DIR/spool.ndjson`. Images go to `DIR/media/`. `DIR/status.json` says `running`, `stopped`, `logged_out` or `checkpoint`.
- `fbbridge status --state-dir DIR`: prints `status.json`.

It only reads. It never sends messages, reactions, typing indicators, read receipts or presence. (Like every Messenger device, its protocol library acknowledges delivery of encrypted messages it receives.) It does not page through old history: import that with `khipu import facebook-export`.

Exit codes: `0` stopped normally, `1` error, `2` usage, `3` the session needs you (logged out, checkpoint, challenge, consent or suspended). After `3`, sign in to messenger.com in a browser, then run `login` again. Do not restart it in a loop. With `--launchd` (used by `khipu facebook agent-plist`) that case exits `0` instead, so a KeepAlive agent leaves it stopped; `status.json` still says why.

## Build

Needs Go 1.27 or newer (mautrix-meta uses `encoding/json/v2`; an older `go` downloads 1.27 itself through the `toolchain` line) and a C compiler (SQLite driver). On macOS:

```bash
brew install go
tools/fbbridge/build.sh
```

The binary is `tools/fbbridge/bin/fbbridge` (not committed). Tests: `cd tools/fbbridge && go test ./...`.

## Spool format (version 1)

One JSON object per line, always with `"v": 1`:

```json
{"v":1,"kind":"contact","contact_id":"200","name":"Example Friend"}
{"v":1,"kind":"thread","thread_id":"200","thread_type":"private","name":"Example Friend"}
{"v":1,"kind":"message","thread_id":"200","message_id":"mid.$example","sender_id":"200","sender_name":"Example Friend","text":"hello","timestamp_ms":1700000000000}
{"v":1,"kind":"message","thread_id":"200","thread_type":"private","message_id":"3EB0EXAMPLE","sender_id":"100","is_from_me":true,"timestamp_ms":1700000005000,"e2ee":true,"images":[{"path":"/abs/media/3EB0EXAMPLE_0.jpg","mime":"image/jpeg","width":640,"height":480}]}
```

A change to this format needs a new version number here and in `src/platforms/facebook/direct/spool.ts`.

## Updating upstream

`go.mod` pins mautrix-meta to one commit. To update: `go get go.mau.fi/mautrix-meta@<commit>`, copy any `replace` lines from mautrix-meta's own `go.mod` (they are not inherited), `go mod tidy`, `go test ./...`, `./build.sh`.

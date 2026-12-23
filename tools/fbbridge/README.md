# fbbridge

A small read-only Facebook Messenger bridge for khipuchat's direct Facebook backend (`FACEBOOK_BACKEND=direct`). It is built on [mautrix-meta](https://github.com/mautrix/meta)'s `messagix` package and [whatsmeow](https://github.com/tulir/whatsmeow), the same protocol code Beeper's Messenger bridge runs, so it sees end-to-end encrypted chats too. It needs no Matrix homeserver and no Beeper.

License: **AGPL-3.0** (see `LICENSE`), because it uses mautrix-meta. khipuchat itself does not link this code: it reads the files `fbbridge` writes.

## What it does

- `fbbridge login --state-dir DIR --cookies FILE`: checks a facebook.com browser session (cookies `c_user`, `xs`, `datr`), stores it in `DIR/cookies.json` (mode 0600, refreshed while running with the values Facebook last set), and registers one end-to-end encrypted-chat device once (keys in `DIR/e2ee-device.db`).
- `fbbridge run --state-dir DIR [--max-seconds N]`: keeps one connection open, like an open Messenger tab, and appends threads, contacts and messages (text, images) to the spool in `DIR/spool/`. Images go to `DIR/media/`, downloaded by a small worker pool after their message is written, so a slow download never holds up the next message. `DIR/status.json` says `running`, `stopped`, `logged_out` or `checkpoint`.
- `fbbridge status --state-dir DIR`: prints `status.json`.

It only reads. It never sends messages, reactions, typing indicators, read receipts or presence. (Like every Messenger device, its protocol library acknowledges delivery of encrypted messages it receives.) It does not page through old history: import that with `khipu import facebook-export`.

Exit codes: `0` stopped normally, `1` error, `2` usage, `3` the session needs you (logged out, checkpoint, challenge, consent or suspended). After `3`, sign in to facebook.com in a browser, then run `login` again. Do not restart it in a loop. With `--launchd` (used by `khipu facebook agent-plist`) that case exits `0` instead, so a KeepAlive agent leaves it stopped; `status.json` still says why.

## Build

Needs Go 1.27 or newer (mautrix-meta uses `encoding/json/v2`; an older `go` downloads 1.27 itself through the `toolchain` line) and a C compiler (SQLite driver). On macOS:

```bash
brew install go
tools/fbbridge/build.sh
```

The binary is `tools/fbbridge/bin/fbbridge` (not committed). Tests: `cd tools/fbbridge && go test ./...`.

## Spool format (version 1)

### Segments and rotation

The spool is a folder of numbered segment files, `DIR/spool/00000001.ndjson`, `00000002.ndjson`, and so on (mode 0600, folder 0700). fbbridge appends to the newest segment. Before a write that would take it past 8 MiB, it creates the next segment and writes there from then on.

- fbbridge never writes to a segment again once a newer one exists, and never deletes one. A newer segment existing is how a reader knows a segment is complete.
- khipuchat reads the segments in order from its saved position (`DIR/khipu-offset.json`: `{"segment":N,"segment_offset":BYTES}`, or `{"segment":0,"offset":BYTES}` in the legacy file), saves the new position only after the archive writes succeed, and only then deletes the segments before that position. A crash at any step re-reads some lines (the archive ignores a message it already holds, by chat and message id) and never skips one.
- `khipu sync --force` re-reads only the segments still on disk: older ones were deleted once archived.
- A write cut short by a crash leaves half a line at the end of the newest segment. On the next start fbbridge ends it with a newline, so the next record starts on its own line and only the cut record is lost; a reader counts the half line as skipped.
- Upgrade: bridges before segments wrote one file, `DIR/spool.ndjson`. The new fbbridge leaves it alone; khipuchat reads it as segment 0 (from the old bare `{"offset":BYTES}`), before every numbered segment, and deletes it once a sync has read it to its end and moved on to a numbered segment (only if it did not grow since). A `spool.ndjson` behind the read position (an older fbbridge started again, or a crash between saving the position and deleting it) is kept, counted as pending by `khipu facebook status`, and named in a warning on each sync; `khipu sync --force` reads it, then it goes. fbbridge holds a lock on `DIR/spool/.lock`: a second bridge on the same folder refuses to start.
- Delete `DIR/spool/` only together with `DIR/khipu-offset.json`: a new segment 1 under an old saved position of segment 1 or more would be read from that position.

### Lines

One JSON object per line, always with `"v": 1`:

```json
{"v":1,"kind":"contact","contact_id":"200","name":"Example Friend"}
{"v":1,"kind":"thread","thread_id":"200","thread_type":"private","name":"Example Friend"}
{"v":1,"kind":"message","thread_id":"200","message_id":"mid.$example","sender_id":"200","sender_name":"Example Friend","text":"hello","timestamp_ms":1700000000000}
{"v":1,"kind":"message","thread_id":"200","thread_type":"private","message_id":"3EB0EXAMPLE","sender_id":"100","is_from_me":true,"timestamp_ms":1700000005000,"e2ee":true,"images_pending":1}
{"v":1,"kind":"media","thread_id":"200","message_id":"3EB0EXAMPLE","images":[{"path":"/abs/media/3EB0EXAMPLE_0.jpg","mime":"image/jpeg","width":640,"height":480}]}
```

A message with images is written at once with `images_pending` (how many images are downloading). A `media` record with the same `thread_id` and `message_id` follows, later in the spool, with the images that downloaded (each image is written to a temporary file and renamed, so a file in `media/` is always whole); none follows when every download failed (the message is kept without its image). Messages stay in event order; media records only add images to a message already written.

A change old readers would misread needs a new version number here and in `src/platforms/facebook/direct/spool.ts`. Added fields and kinds that old readers skip keep version 1 (`images_pending` and `media` were added this way).

## Updating upstream

`go.mod` pins mautrix-meta to one commit. To update: `go get go.mau.fi/mautrix-meta@<commit>`, copy any `replace` lines from mautrix-meta's own `go.mod` (they are not inherited), `go mod tidy`, `go test ./...`, `./build.sh`.

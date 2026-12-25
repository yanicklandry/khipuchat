# Lanes status

The control session keeps this page current (see `parallel-lanes.md` section 5). Updated 2026-12-25 (UTC+8). Waves 1 to 4 are done; PRs #34 to #47 are summarized below.

## The 7 queued items and their lanes

`tukuy status` listed 7 `ready` items. A lane starts only when the items it depends on are merged, and at most 4 lanes run at once, so the last three wait their turn. Two more lanes (A and B) handled work that was not in that list.

| Item | Lane | State | Waits for |
|---|---|---|---|
| message-events | C | done: PRs #15, #23 (failed chat keeps the sync time), #17 (daemon records the sync time) | none |
| khipu-doctor | E | done: PR #18, `node bin/khipu doctor` | none |
| slack-all-workspaces | F | done: PR #21; live token check left for the owner (`khipu slack login`, see `docs/SLACK.md`) | none |
| presence-context | G | done: PR #20, validation GO | none |
| triage-agent | H | done: PR #22; needs the owner's `khipu.triage.json` to do anything | none |
| notifier | I | done: PR #24, validation GO; live delivery test left for the owner | none |
| action-runner | J | done: PR #25, validation GO; the real ADV command is the owner's | none |

Outside the 7:

| Item | Lane | State |
|---|---|---|
| setup-sync-stale-path (background sync) | A | done: PR #13, agent reinstalled without WhatsApp, validation GO |
| cloud-deployment re-validation | B | done: PR #14, validation GO |
| search fix (issue #9) | B | done: PR #12 |
| dependency alerts | B | done: PR #19, 0 critical alerts; `tar` 7 and the pinned WhatsApp stack left (reasons in the PR) |
| llm-provider | D | done: PR #16 |

## Wave 3 (started 2026-12-15)

| Item | Lane | State | Waits for |
|---|---|---|---|
| plugin-system (approved spec, 19 tasks) | K | done: PR #29 (owner picked it over `claude/plugin-system-alt`) | none |
| slack thread replies posted after the parent was read (slack-all-workspaces req 5.2) | L | done: PR #26 | none |
| quarantine a chat that fails on every sync (message-events follow-up, PR #23) | M | done: PR #28 | none |
| action runner: commands left running when the daemon crashes | N | done: PR #27 | none |
| daemon SIGABRT (`mutex lock failed`) when it stops | O | done: PR #30 (the daemon no longer calls `process.exit()` once onnxruntime is loaded) | none |

Wave 4:

- done: Q `facebook-direct`, PR #33 (1faf86c). `FACEBOOK_BACKEND=direct` (Beeper stays the default until the owner switches): `khipu import facebook-export` for the official export, plus `tools/fbbridge`, a read-only Go sidecar on mautrix-meta (messagix + whatsmeow for E2EE chats) that the TS adapter reads through a spool. Deployed to the main checkout 2026-12-17; fbbridge built there (Go 1.27.5); doctor Healthy.
- Owner: the first live sign-in and the export import (README "Facebook Messenger without Beeper"), both done 2026-12-23.
- Known limits: export and live chats may not merge when their ids differ. Fixed by S `fbbridge-limits` (2026-12-18): the spool rotates (segments, pruned after ingest) and image downloads no longer block the event handler.
- done: P `deps-security`, PR #32 (c6e1621). Dependabot alerts 33 => 2. `@huggingface/transformers` ^4.3.2 (onnxruntime-node 1.30, no tar; embeddings match within 2e-7, no re-index), scoped overrides for unzipper, basic-ftp, glob/minimatch and zod (+ `patches/chromium-bidi+14.0.0.patch`), `ONNXRUNTIME_NODE_INSTALL=skip` in CI and Docker.
- done (2026-12-24): `domutils` alerts 164 to 168. Only path is telegram => htmlparser2 6.1.0, and no newer `telegram` fixes it, so a scoped override gives htmlparser2 `domutils` ^4.1.0 (ESM only, loaded through Node 24 `require()`). htmlparser2 stays at 6.1.0: telegram uses only its `Parser`, which never calls domutils. `tests/telegram-html-parser.test.ts` loads the real packages. Drop the override once telegram moves to a newer htmlparser2.
- Left: extract-zip (2 alerts), no patched release; dropping it needs puppeteer 25+ under whatsapp-web.js, so a real WhatsApp QR pairing test (owner).
- done (Lane T `exit-workaround`, 2026-12-18): on onnxruntime-node 1.30, `process.exit()` no longer aborts on macOS: 35 runs (after `embed()`, during an inference, after the OCR worker, OCR + embed, the `khipu index` work, and `khipu index` through runCli) all exited 0 with no `mutex lock failed`. Nothing in `src/daemon-exit.ts` or `src/cli-exit.ts` existed only for the abort: the natural end, OCR stop, archive close, refusal of late embeds and the logged forced exit each keep a reason of their own, so the code stays and its comments now say so. `tests/watch-exit.test.ts` forces a `process.exit()` after the model ran; it skips without the cached model (so in CI), hence run it on the Mac after any onnxruntime or transformers upgrade.

PRs #34 to #47 (all merged; dates in UTC+8):

- #34 (2026-12-18): onnxruntime 1.30 no longer aborts on `process.exit()`; the exit path stays and its comments say why.
- #35 (2026-12-23): fbbridge rotates its spool and downloads images off the event handlers.
- #36 (2026-12-18): a hand-run Discord, email or Facebook sync reads `.env`; test for remote-mcp task 7.
- #37 (2026-12-23): triage `platform:` rules and notify `open_links` accept plugin platform ids.
- #38 (2026-12-23): the Facebook export import keeps every photo, restores lost ones, uses one media folder.
- #39 (2026-12-23): fbbridge signs in through facebook.com and keeps refreshed cookies.
- #40 (2026-12-23): each Zalo sync asks for the messages sent since the last one.
- #41 (2026-12-23): live Messenger messages continue the imported chats and are not stored twice.
- #42 (2026-12-23): Zalo chats are named by nickname; lists show chat names.
- #43 (2026-12-23): a one-shot plugin sync embeds what it stores.
- #44 (2026-12-23): encrypted Messenger chats import from Facebook's real download format.
- #45 (2026-12-23): hono and klauspost/compress updated for two security alerts.
- #46 (2026-12-24): htmlparser2 gets a patched `domutils`.
- #47 (2026-12-25): a Slack conversation that was empty at its first read syncs again.

Wave 3 follow-ups:

- done: PR #31. Commands that load the embedding model end without `process.exit()`; the Discord, email, Facebook and Signal adapters no longer stop the daemon on a missing token; the sync agent's launchd `ExitTimeOut` is 60 s. The installed agent was reinstalled with `khipu setup-sync` on 2026-12-16 (owner OK), so it has 60 s too.
- done: 5a999bb. During PR #31 a test imported `src/watch.ts` unmocked, so the real daemon ran inside vitest (copied 18 real iMessages into the lane's worktree archive, opened a Zalo QR login that was never scanned). The worktree is removed. `src/watch-guard.ts` now makes the daemon refuse to start under vitest unless the test opts in with `KHIPU_ALLOW_DAEMON_IN_TESTS=1` after mocking.
- Plugin contract v1 reports failures per account, so plugin chats can never be quarantined.

## What the owner needs to do

Decisions lanes are waiting on:
- [x] facebook-direct: owner chose on 2026-12-17 to build it (no Beeper, ban risk accepted); merged in PR #33.
- [x] facebook-direct: export import done and checked on 2026-12-23 (120,046 messages, 4,116 photos). PR #38 fixed photos stored outside the project, messages that kept only one of several photos, and OCR crashes.
- [x] facebook-direct: fbbridge moved from messenger.com (closed by Meta) to facebook.com, refreshed cookies kept, doctor warns when khipu.config.json does not list facebook (PR #39, 2026-12-23).
- [x] facebook-direct: first live sign-in done on 2026-12-23, fbbridge runs as a LaunchAgent with encrypted chats on. PR #41: live messages continue the imported one-to-one chats and are not stored twice; the archive was repaired.
- [x] facebook-direct: encrypted chats download imported on 2026-12-23 (15,633 messages, PR #44, which adapts the importer to the real format).
- [x] facebook-direct: truly new live messages arrive (17 since 2026-12-24).
- [ ] facebook-direct, optional: download the encrypted chats again with Media ticked for their photos (README).
- [x] Search: whether to offer raw FTS5 syntax as an explicit option (PR #12): no, escaped search only (owner, 2026-12-18).
- [x] PR #17 (D1): owner chose (a) on 2026-12-13; merged.

Known gaps found by lanes:
- [x] slack-all-workspaces: late thread replies (requirement 5.2), fixed by PR #26.
- [x] Daemon event labels and sync time, fixed by PR #17.

Open owner questions from merged lanes:
- [x] triage-agent (PR #22): messages a `skip` rule drops are still sent to the model as context for a later message in the same chat. Owner decision 2026-12-13: keep showing them (documented in `docs/TRIAGE.md`).
- [x] message-events (PR #23): a chat that fails on every run is now quarantined (PR #28).

To turn on live triage on this Mac:
- [ ] Write `khipu.triage.json` from `khipu.triage.example.json` (see `docs/TRIAGE.md`).
- [x] Update dependencies in the main checkout (`npm ci` under Node 24) and restart the sync agent (done 2026-12-13).

Follow-ups noted by lanes (not started):
- [x] If the daemon crashes, a command the action runner started keeps running: fixed by PR #27.
- Laptop actions (action-runner group 9, optional) are not built.

Gates later lanes will raise (have them ready):
- [ ] slack-all-workspaces: Slack session tokens (`xoxc` and the `d` cookie) for a live check.
- [ ] presence-context: task 1.1 on this Mac (location permission prompt, the reporter firing after sleep and wake), the first OwnTracks post from the phone, then review finding 5 (use the fix time CoreLocationCLI reports).
- [ ] notifier: a live delivery test with a real ntfy topic, Pushover account or Telegram bot (steps in PR #24). Buttons on ntfy and Pushover also need `public_base_url` and `INGRESS_SIGNING_KEY`, which need the ingress exposed.
- [ ] action-runner: the real ADV report command (OQ-1). `adv-report` ships disabled with a placeholder in `khipu.actions.example.json`; then one live "Do it" round trip through a real notification. Restart the sync agent once after creating `khipu.actions.json`.
- [ ] llm-provider (optional): a live Muse Spark check with a real key; the command is in PR #16.

Hands-on, no lane can do these:
- [x] Zalo: QR relinked 2026-12-16; the daemon syncs Zalo again.
- [x] iMessage: Full Disk Access granted to the Node 24 binary 2026-12-16; `khipu doctor` reports 0 errors. The newest iMessage on this Mac is 163 days old: turn on Messages in iCloud if newer ones should arrive.
- [x] zalo-history-probe-window task 4: closed by owner decision 2026-12-25 without running it (**NOT performed**): Zalo PC 26.12.10 and later refuse the debugging port the import needs.
- [ ] WhatsApp: wait for a whatsapp-web.js release with the pairing fixes (see `patches/README.md`), then link again.
- [ ] Optional: publish the remote MCP endpoint (Tailscale Funnel), delete the old Zalo backup.

## How to continue

- **The control session is still open:** nothing to do but answer its grouped questions. It starts the next lane as soon as one merges.
- **After a break or a new day:** open Claude Code in the repo and say:
  > Follow `docs/agents/parallel-lanes.md`. Read `docs/agents/lanes-status.md` first and continue from there.
- **Do not run `tukuy` (the pipeline) while lanes are working.** It would build the same specs a second time. `tukuy status` and `tukuy progress` only read and are safe.

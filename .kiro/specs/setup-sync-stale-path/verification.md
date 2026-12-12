# Verification report: task 4.2 (Requirement 7)

Run on the maintainer's Mac on 2026-12-12, from the main checkout `/Users/yanick/Developer/2026/khipuchat` at `3225a23` (master, after PR #13), with Node 24.15.0. Times are UTC unless marked local (UTC+8).

## Configuration
WhatsApp was left out, as decided by the owner: linking fails upstream (whatsapp-web.js), so the daemon must not start it. `khipu.config.json` (git-ignored, every credential a `$VAR` resolved from `.env`, no literal secret) lists:

| Platform | Account | Fields |
|----------|---------|--------|
| telegram | default | `$TELEGRAM_API_ID`, `$TELEGRAM_API_HASH`, `$TELEGRAM_SESSION_STRING` |
| slack | default | `$SLACK_USER_TOKEN`, `$SLACK_COOKIE` |
| zalo | default | none (saved `.zalo_session.json`) |
| signal | default | none (`SIGNAL_BACKEND=cli`, signal-cli daemon LaunchAgent) |
| imessage | default | none |

QR check before install: WhatsApp is not started; Zalo has a saved session file, and a rejected session throws instead of starting a QR login (`src/platforms/zalo/client.ts`); Telegram only reconnects its string session; Slack and Signal (cli) have no login flow. The config was loaded with an empty environment before install: all `$VAR`s resolved, and `whatsapp`, `discord`, `email` and `facebook` had no account.

## Before (step 1)
Recorded at 03:42:37Z.

| Platform | Messages | Newest |
|----------|---------:|--------|
| imessage | 14 | 2026-06-12 17:34:59 |
| slack | 124456 | 2026-11-12 03:29:55 |
| telegram | 19788 | 2026-11-11 04:17:04 |
| zalo | 25701 | 2026-11-12 11:53:23 |
| whatsapp (not synced) | 1000 | 2026-12-06 10:54:46 |
| signal | 0 | none |

Old agent `com.khipuchat.sync`: no pid, last exit status 1 (crash loop on `src/sync.ts`). Sync log: 324445202 bytes.

## Install (steps 2 and 3, Requirement 7.1)
Reinstall marker: 2026-12-12T03:42:51Z. `node bin/khipu setup-sync` exited 0:

```
Background sync is installed and running.
  Node:          /Users/yanick/.nvm/versions/node/v24.15.0/bin/node (version 24.15.0)
  Daemon script: /Users/yanick/Developer/2026/khipuchat/src/watch.ts (process 38053)
  Definition:    /Users/yanick/Library/LaunchAgents/com.khipuchat.sync.plist
  Sync log:      /Users/yanick/Library/Logs/khipuchat-sync.log
  Follow it:     tail -f /Users/yanick/Library/Logs/khipuchat-sync.log
The previous Sync log was archived to: /Users/yanick/Library/Logs/khipuchat-sync.log.20261212-114252.gz
Found a broken sync agent (missing: /Users/yanick/Developer/2026/khipuchat/src/sync.ts); it was replaced.
```

The 324 MB log was preserved in the archive (2823972 bytes compressed, mostly repeated stack traces) and a fresh log started. Supervisor pid 37799 (`launchctl print`: state running), daemon pid 38053, child of 37799.

The daemon logged `[discord|email|whatsapp|facebook] skipped: not configured` and started polling telegram, imessage, slack, signal and zalo every 300000 ms.

## Stability (step 4, Requirement 7.2): PASS
| Check | Time | Supervisor | Daemon |
|-------|------|-----------|--------|
| Start | 03:43:53Z | 37799 | 38053 |
| +12 min | 03:54:59Z | 37799 (etime 12:03) | 38053 (etime 12:02) |
| +2 h 22 min | 06:05:14Z | 37799 (etime 02:22:18) | 38053 (etime 02:22:17) |

`launchctl print`: last exit code "(never exited)". The log holds exactly one `[sync-agent] started daemon` line and no other `[sync-agent]` line, so there was no restart.

## New messages (step 5, Requirement 7.3): PASS
Recorded at 06:05:23Z.

| Platform | Messages | Newest | Change |
|----------|---------:|--------|--------|
| slack | 127174 | 2026-12-12 06:00:01 | +2718 |
| telegram | 22363 | 2026-12-12 05:17:04 | +2575 |
| zalo | 25701 | 2026-11-12 11:53:23 | none (error below) |
| imessage | 14 | 2026-06-12 17:34:59 | none (error below) |
| signal | 0 | none | none, every cycle `up to date` |

## Platform errors (step 6, Requirement 7.4)
- **zalo/default**, every cycle: `Saved Zalo session at .../.zalo_session.json was rejected (Đăng nhập thất bại). Remove that file and re-run to scan a new QR code.` The saved session (2026-11-12) is no longer accepted. No QR login was started. Fix (owner, attended): move the session file aside and run `node bin/khipu sync zalo` to scan a new QR code.
- **imessage/default**, every cycle: `unable to open database file` (`Failed to open chat.db`). The agent's Node binary has no Full Disk Access. Fix (owner): grant Full Disk Access to `/Users/yanick/.nvm/versions/node/v24.15.0/bin/node`, or remove iMessage from `khipu.config.json`.
- signal/default: no error; nothing was queued in signal-cli during the run.
- No other `error:` line after the marker.

## Log (step 7, Requirement 7.5): PASS
At 06:05Z the active log is 1164794 bytes and no rotated `.log.1` exists yet (total far below 20 MB). Lines matching `ERR_MODULE_NOT_FOUND` or `src/sync.ts` in the new log: 0.

## Observations (not failures)
- Overlapping poll cycles, the risk recorded in design ("Overlapping poll cycles"): the first Slack and Telegram catch-up passes took longer than the 5 minute interval, so two cycles ran at once. Their logged counts overlap (Slack 2717 + 1577 + 175 + 1, Telegram 336 + 2569 + 1638 + ...) while the archive grew by 2718 and 2575: duplicates are ignored on insert, only the logged counts are inflated.
- Slack logs `Incremental sync complete: 165 channels, 2717 messages imported.` every cycle: the daemon's incremental window does not advance (decision D1, owned by message-events), so each cycle re-reads the same window and inserts nothing new.
- The log grows about 0.5 MB per hour, well within the 10 MB rotation threshold.

## Result
Requirements 7.1, 7.2, 7.3 and 7.5 pass. For 7.4, the two failing platforms (Zalo, iMessage) are named above with their errors; both need an owner action outside this spec.

## Feature validation (`/kiro-validate-impl setup-sync-stale-path`)
Run on 2026-12-12 on master `e482eb1` (worktree, Node 24.15.0, fresh `npm ci` with patches applied).

- DECISION: GO
- Tests: PASS. `npm run typecheck` exit 0; `npm test` exit 0, 124 files passed, 1 skipped (`tests/llm-live-smoke.test.ts`, another spec's live test), 2962 tests passed.
- TBD/TODO grep over `src/setup-sync.ts` and `src/sync-agent/*.ts`: clean. Secrets grep: clean.
- Smoke boot: PASS. `node bin/khipu setup-sync --help` prints the usage and exits 0; the real agent installed above has run its daemon for over 2 hours with no restart.
- Cross-task contracts: the live install exercised preflight, broken-agent detection, log archive, plist, guard, launchctl, supervisor and the readiness markers together. The installed plist lints and matches the design (`RunAtLoad` true, `KeepAlive` false, `ExitTimeOut` 40, project working directory, both streams to the Sync log, mode 644). `READY_MARKERS` match the lines `src/watch.ts` prints.
- Boundary audit: `src/sync-agent/*` imports only its own modules and Node built-ins; nothing in `src/` imports the supervisor; the Zalo and WhatsApp adapters exit only in their one-shot `main()`.
- Coverage: requirement sections 1 to 7 each map to completed tasks (7 of 7).
- Design: the File Structure Plan matches the files in `src/sync-agent/`, `tests/` and `tests/fixtures/`.
- Ownership: LOCAL. Blocked tasks: none.
- Not in this spec: Zalo needs a new attended QR login; iMessage needs Full Disk Access for the agent's Node binary; the daemon's non-advancing incremental window belongs to message-events (D1); overlapping poll cycles stay a recorded risk.

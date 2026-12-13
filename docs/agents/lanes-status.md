# Lanes status

The control session keeps this page current (see `parallel-lanes.md` section 5). Updated 2026-12-13 (UTC+8).

## The 7 queued items and their lanes

`tukuy status` listed 7 `ready` items. A lane starts only when the items it depends on are merged, and at most 4 lanes run at once, so the last three wait their turn. Two more lanes (A and B) handled work that was not in that list.

| Item | Lane | State | Waits for |
|---|---|---|---|
| message-events | C | PR #15 merged. Follow-up PR #17 (daemon sync time, D1): option (a) in progress | none |
| khipu-doctor | E | done: PR #18, `node bin/khipu doctor` | none |
| slack-all-workspaces | F | done: PR #21; live token check left for the owner (`khipu slack login`, see `docs/SLACK.md`) | none |
| presence-context | G | done: PR #20, validation GO | none |
| triage-agent | H | tasks 1 to 6 on `feat/triage-agent`, no PR yet; stopped on the usage limit, resumed | none |
| notifier | none yet | not started | triage-agent |
| action-runner | none yet | not started | notifier |

Outside the 7:

| Item | Lane | State |
|---|---|---|
| setup-sync-stale-path (background sync) | A | done: PR #13, agent reinstalled without WhatsApp, validation GO |
| cloud-deployment re-validation | B | done: PR #14, validation GO |
| search fix (issue #9) | B | done: PR #12 |
| dependency alerts | B | done: PR #19, 0 critical alerts; `tar` 7 and the pinned WhatsApp stack left (reasons in the PR) |
| llm-provider | D | done: PR #16 |

## What the owner needs to do

Decisions lanes are waiting on:
- [x] PR #17: how to land the daemon sync-time write (D1). Owner chose (a) on 2026-12-13: Telegram, Signal and Facebook syncs first report a failure when a chat fails, then #17 merges. Lane C is on it.

Known gaps found by lanes (to fix in a later PR):
- slack-all-workspaces: a thread reply posted after its parent was first read is never fetched (requirement 5.2 needs a design change).
- Until PR #17 merges, the daemon labels every event `backfill` and `khipu doctor` shows an old "last sync" for accounts the daemon syncs every minute.
- Search: whether to offer raw FTS5 syntax as an explicit option (PR #12).

Gates later lanes will raise (have them ready):
- [ ] slack-all-workspaces: Slack session tokens (`xoxc` and the `d` cookie) for a live check.
- [ ] presence-context: task 1.1 on this Mac (location permission prompt, the reporter firing after sleep and wake), the first OwnTracks post from the phone, then review finding 5 (use the fix time CoreLocationCLI reports).
- [ ] notifier: an ntfy topic, a Pushover account or a Telegram bot.
- [ ] action-runner: the command that generates the ADV report.
- [ ] llm-provider (optional): a live Muse Spark check with a real key; the command is in PR #16.

Hands-on, no lane can do these:
- [ ] Zalo: the saved session was rejected. Remove `.zalo_session.json`, run `node bin/khipu sync zalo` (Node 24) and scan the QR code.
- [ ] iMessage: give Full Disk Access to the Node 24 binary (`$HOME/.nvm/versions/node/v24.15.0/bin/node`), then restart the agent: `launchctl kickstart -k gui/$(id -u)/com.khipuchat.sync`.
- [ ] zalo-history-probe-window task 4: run `node bin/khipu import zalo-history` on Zalo PC once logged in and once logged out.
- [ ] WhatsApp: wait for a whatsapp-web.js release with the pairing fixes (see `patches/README.md`), then link again.
- [ ] Optional: publish the remote MCP endpoint (Tailscale Funnel), delete the old Zalo backup.

## How to continue

- **The control session is still open:** nothing to do but answer its grouped questions. It starts the next lane as soon as one merges.
- **After a break or a new day:** open Claude Code in the repo and say:
  > Follow `docs/agents/parallel-lanes.md`. Read `docs/agents/lanes-status.md` first and continue from there.
- **Do not run `tukuy` (the pipeline) while lanes are working.** It would build the same specs a second time. `tukuy status` and `tukuy progress` only read and are safe.
